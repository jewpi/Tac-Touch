"""GUI의 장치 요청(`device/ports`·`device/connect`·`device/disconnect`)을 센서 연결로 처리한다 (S15P31C105-229).

요청 이름·본문은 GUI 시제품의 임시 형식(mockCore.ts)을 따른다: `role`, `port`, `device_key`, 포트 목록 결과 `{path, info}[]`.
게이트웨이 이벤트 루프 스레드에서만 부른다. 무수신(-77)·자동 재연결(-119)·그리퍼(-121)는 여기서 하지 않는다.
"""

from __future__ import annotations

import hashlib
import os

from core.sensor.connection import Emit, SensorConnection
from core.sensor.line_reader import open_serial
from core.sensor.ports import list_ports, usb_physical_identity
from core.sensor.motion_connection import MotionConnection, open_motion_serial
from core.profiles.service import key as device_key


class Devices:
    def __init__(self, emit: Emit, forget=lambda topic, source: None, ports=list_ports, opener=open_serial,
                 motion_opener=open_motion_serial, on_motion=lambda source, sample: None,
                 on_fault=lambda source, reason: None, on_full=lambda source, event: None,
                 *, mock_full_enabled=False, live_full_enabled=False) -> None:
        if mock_full_enabled and (not callable(motion_opener) or motion_opener is open_motion_serial):
            raise ValueError("Mock FULL requires an injected Motion opener")
        self.emit = emit
        self.forget = forget  # 게이트웨이 forget. 해제한 장치의 마지막 프레임이 새 GUI에 가지 않게 지운다
        self._ports = ports
        self.opener = opener
        self.motion_opener, self.on_motion, self.on_fault = motion_opener, on_motion, on_fault
        self.on_full, self.mock_full_enabled = on_full, mock_full_enabled
        self.live_full_enabled = live_full_enabled
        self.connections: dict[str, SensorConnection | MotionConnection] = {}

    def handlers(self) -> dict:
        return {"device/ports": self.ports, "device/connect": self.connect, "device/disconnect": self.disconnect}

    def available_ports(self) -> list[dict]:
        return self._ports()

    def ports(self, body: dict, reply, caller=None) -> None:
        reply("applied", "", [{"path": p["path"], "info": p["info"]} for p in self.available_ports()])

    def open_probe(self, port, input_format, observe_frame, *, aliases=None, verify_header=None):
        """Verify an unregistered USB board without adding it to the workspace."""
        def emit(topic, _source, payload, *_timestamps):
            if topic == "sensor/frame":
                observe_frame(payload)

        if input_format == "motion":
            conn = MotionConnection(emit, opener=self.motion_opener)
        else:
            conn = SensorConnection(emit, opener=self.opener)
        if not _open(conn, port, aliases, verify_header):
            raise OSError(conn.detail)
        return conn

    def physical_identity(self, port: str) -> str | None:
        """Identify a single USB endpoint from the trusted port inventory."""
        canonical = _canonical_port(port)
        if canonical is None:
            return None
        mock_identity = _mock_identity(port) if self.mock_full_enabled else None
        if self._ports is list_ports and (
                self.motion_opener is not open_motion_serial or self.opener is not open_serial):
            # Injected serial endpoints are outside the host's port inventory.
            return mock_identity

        endpoints = {}
        try:
            for entry in self._ports():
                path = _canonical_port(entry.get("path"))
                if path is None:
                    continue
                usb = entry.get("vid"), entry.get("pid"), entry.get("serial_number")
                endpoints.setdefault(path, set()).add(usb_physical_identity(*usb))
        except (AttributeError, OSError, RuntimeError, TypeError, ValueError):
            return None
        candidates = endpoints.get(canonical)
        if not candidates or candidates == {None}:
            return mock_identity
        if len(candidates) != 1:
            return None
        identity = next(iter(candidates))
        if any(path != canonical and identity in ids for path, ids in endpoints.items()):
            return None
        return identity

    def connect(self, body: dict, reply, caller=None, *, aliases=None, verify_header=None, accept_alias_header=None) -> None:
        if body.get("role") != "collector":
            return reply("rejected", "센서 수집 보드만 연결한다. 그리퍼 연결은 -121")
        key, port = body.get("device_key"), body.get("port")
        try:
            device_key(key, "device_key")
        except ValueError:
            return reply("rejected", "device_key·port가 올바르지 않음")
        error = _target_error(body, key, caller)
        if error:
            return reply("rejected", error)
        if port is None:
            return reply("rejected", "port를 골라야 함", [{"path": p["path"], "info": p["info"]} for p in self._ports()])
        canonical = _canonical_port(port)
        if canonical is None:
            return reply("rejected", "device_key·port가 올바르지 않음")
        input_format = body.get("input_format", "csv")
        if input_format not in ("csv", "csv_v2", "motion"):
            return reply("rejected", "지원하지 않는 입력 형식")
        motion = input_format == "motion"
        identify = motion and (self.mock_full_enabled or self.live_full_enabled)
        physical_id = self.physical_identity(port) if identify else None
        if any(k != key and c.state != "disconnected" and (
                _canonical_port(c.port) == canonical
                or physical_id is not None and getattr(c, "physical_id", None) == physical_id)
               for k, c in self.connections.items()):
            return reply("rejected", f"{port}는 다른 장치가 쓰는 중")
        conn = self.connections.get(key)
        if conn is not None and isinstance(conn, MotionConnection) != motion:
            conn.close()
            conn = None
        if conn is None:
            conn = (MotionConnection(self.emit, f"sensor:{key}", self.motion_opener, self.on_motion, self.on_fault,
                                     on_full=self.on_full,
                                     input_context="fake" if self.mock_full_enabled else "live")
                    if motion else SensorConnection(self.emit, f"sensor:{key}", self.opener))
            self.connections[key] = conn
        conn.requested_format = input_format
        reply("accepted", "연결 요청 접수")
        self.forget("sensor/frame", conn.source)  # 다시 연결하거나 열기에 실패하면 이전 연결의 값이 남지 않게
        # shortcut: 포트 열기를 이벤트 루프에서 바로 한다(보통 수 ms). 열기가 오래 걸리는 장치가 생기면 스레드로 옮긴다
        if _open(conn, port, aliases, verify_header, accept_alias_header, physical_id=physical_id):
            reply("applied", f"{port} 열림")
        else:
            reply("rejected", conn.detail or "포트를 열 수 없음")

    def disconnect(self, body: dict, reply, caller=None) -> None:
        key = body.get("device_key")
        if body.get("role") == "collector":
            try:
                device_key(key, "device_key")
            except ValueError:
                return reply("rejected", "device_key가 올바르지 않음")
            error = _target_error(body, key, caller)
            if error:
                return reply("rejected", error)
        conn = self.connections.pop(key, None) if body.get("role") == "collector" else None
        if conn:
            conn.close()
            self.forget("sensor/frame", conn.source)
        reply("applied", "연결 해제" if conn else "연결된 장치 없음")

    def poll(self) -> None:
        for conn in list(self.connections.values()):
            was = conn.state
            conn.poll()
            if was != "disconnected" and conn.state == "disconnected":  # USB 분리 등 수신 오류로 끊김 (!94 리뷰)
                self.forget("sensor/frame", conn.source)

    def close(self) -> None:
        for conn in self.connections.values():
            conn.close()
        self.connections.clear()


def _open(connection, port, aliases, verify_header, accept_alias_header=None, *, physical_id=None):
    settings = {}
    if verify_header is not None:
        settings["verify_header"] = verify_header
    if isinstance(connection, MotionConnection):
        settings.update(physical_id=physical_id, check_enabled=physical_id is not None)
    elif aliases:
        settings["aliases"] = aliases
        if accept_alias_header is not None:
            settings["accept_alias_header"] = accept_alias_header
    return connection.open(port, **settings)


def _canonical_port(port):
    if not isinstance(port, str) or not port or "\0" in port:
        return None
    try:
        if os.name == "nt" and port.upper().startswith("\\\\.\\COM"):
            port = port[4:]
        return os.path.normcase(os.path.realpath(port) if os.path.isabs(port) else port)
    except (OSError, ValueError):
        return None


def _mock_identity(port):
    return "mock:" + hashlib.sha256(port.encode("utf-8", errors="surrogatepass")).hexdigest()


def _target_error(body, key, caller):
    source = "sensor:" + key
    if "target_source" in body and body["target_source"] != source:
        return "target_source가 device_key와 다름: " + source + " 필요"
    if caller is not None and not caller.allows(source):
        return "허용되지 않은 장비: " + source
    return None
