"""Sensor firmware ownership, bootloader selection and reception confirmation."""

from __future__ import annotations

import hashlib
import hmac
import json
import os
import re
import secrets
import sys
import threading
import time
import uuid
from concurrent.futures import Future, ThreadPoolExecutor
from dataclasses import astuple, dataclass

from core.sensor.headers import SensorHeader
from core.sensor.ports import ARDUINO_VID, usb_physical_identity

from .firmware_upload import FirmwareImage, FirmwareUploadError, GIGA_BOARD, NANO_BOARD, NANO_BOOTLOADER_PID
from .giga_dfu import GigaDfuTarget, find_giga_dfu

BOOTLOADER_TIMEOUT_S = 10
RECEPTION_TIMEOUT_S = 75  # Eight-channel Nano startup can spend about 40 seconds on qualification.
SCAN_INTERVAL_S = 0.15


def usb_location(port: dict) -> str:
    # pyserial includes the USB configuration/interface suffix on Linux.
    return (port.get("location") or "").partition(":")[0]


def usb_identity(port):
    return (port.get("vid"), port.get("pid"), usb_location(port), port.get("serial_number"))


def same_port(left: str | None, right: str | None) -> bool:
    return bool(left and right and (left == right or os.path.realpath(left) == os.path.realpath(right)))


@dataclass(frozen=True)
class FirmwareTarget:
    port: str
    location: str
    serial_number: str
    usb_id: tuple[int, int]
    image: FirmwareImage
    device_key: str | None

    @property
    def physical_id(self) -> str | None:
        return usb_physical_identity(*self.usb_id, self.serial_number)

    def matches_board(self, port: dict) -> bool:
        return ((port.get("vid"), port.get("pid")) == self.usb_id
                and port.get("serial_number") == self.serial_number)

    def matches(self, port: dict) -> bool:
        return self.matches_board(port) and usb_location(port) == self.location

    def matches_bootloader(self, port: dict) -> bool:
        return (port.get("vid") == ARDUINO_VID and port.get("pid") == NANO_BOOTLOADER_PID
                and usb_location(port) == self.location
                and port.get("serial_number") in (None, "", self.serial_number))


def _usable_channel(channel, input_format):
    if input_format == "csv":
        # Legacy CSV has no read_ok bit, but the parser flags suspicious rows.
        return channel.get("read_ok") is None and channel.get("suspect_fail") is False
    return channel.get("read_ok") is True


def has_usable_sample(payload, input_format):
    return any(_usable_channel(channel, input_format) for channel in payload.get("channels", ()))


def _channel_reception(channel_ids, observed=None):
    observed = {} if observed is None else observed
    return [{"channel_id": channel, "state": observed.get(channel, "unobserved")} for channel in channel_ids]


def _layout_identity(layout, revision):
    return {"layout": layout, "layout_rev": revision} if layout is not None and revision is not None else None


def _runtime_port_matches(target, ports):
    matches = [port for port in ports if usb_location(port) == target.location]
    return len(matches) == 1 and matches[0]["path"] == target.port and target.matches(matches[0])


def _bootloader_port(target, ports) -> str | None:
    matches = [port["path"] for port in ports() if target.matches_bootloader(port)]
    if len(matches) > 1:
        raise FirmwareUploadError("같은 USB 위치에서 업로드 포트를 하나로 식별할 수 없습니다.")
    return matches[0] if matches else None


def _touch_runtime_port(target, ports, stopping, *, initial_baudrate):
    if sys.platform != "linux":
        raise FirmwareUploadError("펌웨어 업로드는 Linux 로컬 앱에서 지원합니다.")
    if re.fullmatch(r"/dev/ttyACM[0-9]+", target.port) is None:
        raise FirmwareUploadError("보드의 USB 시리얼 포트가 올바르지 않습니다.")
    try:
        import serial
    except ImportError as exc:
        raise FirmwareUploadError("펌웨어 업로드에 pyserial이 필요합니다.") from exc
    if stopping.is_set():
        raise FirmwareUploadError("앱이 종료 중입니다.")
    with serial.Serial(port=None, baudrate=initial_baudrate, exclusive=True) as connection:
        connection.dtr = True
        connection.port = target.port
        connection.open()
        if not _runtime_port_matches(target, ports()):
            raise FirmwareUploadError("선택한 보드가 연결된 포트에서 바뀌었습니다.")
        if stopping.is_set():
            raise FirmwareUploadError("앱이 종료 중입니다.")
        # GIGA schedules its reset as soon as the line coding becomes 1200.
        if initial_baudrate != 1200:
            connection.baudrate = 1200
        connection.dtr = False


def _prepare_nano(target, ports, stopping) -> str:
    _touch_runtime_port(target, ports, stopping, initial_baudrate=1200)
    deadline = time.monotonic() + BOOTLOADER_TIMEOUT_S
    while not stopping.wait(SCAN_INTERVAL_S):
        if (port := _bootloader_port(target, ports)) is not None:
            return port
        if time.monotonic() >= deadline:
            break
    raise FirmwareUploadError("선택한 보드의 업로드 포트를 찾을 수 없습니다.")


def _prepare_giga(target, ports, stopping) -> GigaDfuTarget:
    _touch_runtime_port(target, ports, stopping, initial_baudrate=921600)
    deadline = time.monotonic() + BOOTLOADER_TIMEOUT_S
    while not stopping.wait(SCAN_INTERVAL_S):
        dfu = find_giga_dfu(target.location)
        if dfu is not None:
            if dfu.serial_number != target.serial_number:
                raise FirmwareUploadError("선택한 GIGA와 DFU 장치의 USB 시리얼 번호가 다릅니다.")
            return dfu
        if time.monotonic() >= deadline:
            break
    raise FirmwareUploadError("선택한 GIGA의 DFU 장치를 찾을 수 없습니다.")


class FirmwareJobs:
    def __init__(self, uploader, ports, *, prepare=None, clock=time.monotonic):
        self.uploader, self.ports, self.prepare, self.clock = uploader, ports, prepare, clock
        self._secret = secrets.token_bytes(32)
        self._stopping = threading.Event()
        self._worker = ThreadPoolExecutor(max_workers=1, thread_name_prefix="firmware-upload")
        self._future: Future | None = None
        self.target: FirmwareTarget | None = None
        self.confirmed_target: FirmwareTarget | None = None
        self.verified_display_upload: tuple[FirmwareTarget, SensorHeader] | None = None
        self.latest: dict | None = None
        self._receiver = None
        self._confirmed = False
        self._matched_header = None
        self._deadline = self._next_scan = 0.0

    def _id(self, target):
        fields = (target.port, target.location, target.serial_number, target.usb_id, target.image.board,
                  target.image.version, target.image.sha256, target.device_key, target.image.input_format,
                  astuple(target.image.expected_protocol) if target.image.expected_protocol else None)
        return hmac.new(self._secret, json.dumps(fields).encode(), hashlib.sha256).hexdigest()

    def targets(self, device_key_for_port):
        if self.uploader.reason:
            return {}
        images = self.uploader.ready_images
        if not images:
            return {}
        ports = self.ports()
        targets = {}
        for port in ports:
            image = next((image for image in images if image.matches_port(port)), None)
            location, serial_number = usb_location(port), port.get("serial_number")
            if image is None or not location or not serial_number:
                continue
            if sum(usb_location(other) == location for other in ports) != 1:
                continue
            path = port["path"]
            target = FirmwareTarget(path, location, serial_number, (port["vid"], port["pid"]), image,
                                    device_key_for_port(port))
            targets[self._id(target)] = target
        return targets

    def options(self, device_key_for_port):
        return [{"target_id": key, "port": target.port, "board": target.image.board,
                 "model": target.image.model, "version": target.image.version, "device_key": target.device_key,
                 "expected_protocol": target.image.expected_protocol.id if target.image.expected_protocol else None}
                for key, target in self.targets(device_key_for_port).items()]

    def reserved_ports(self) -> tuple[str, ...]:
        target = self.target
        if target is None:
            return ()
        return (target.port, *(port["path"] for port in self.ports()
                               if usb_location(port) == target.location or target.matches_board(port)))

    def holds(self, device_key=None, port=None, *, physical_id=None) -> bool:
        return (self.target is not None
                and ((device_key is not None and self.target.device_key == device_key)
                     or (physical_id is not None and self.target.physical_id == physical_id)
                     or (port is not None and any(same_port(port, held) for held in self.reserved_ports()))))

    def start(self, target):
        if self.target is not None:
            raise FirmwareUploadError("펌웨어 업로드 작업이 이미 진행 중입니다.")
        self.target = target
        try:
            self._future = self._worker.submit(self._upload, target)
        except RuntimeError:
            self.target = None
            raise
        self.confirmed_target = None
        self.verified_display_upload = None
        expected = target.image.expected_protocol
        display = target.image.display_layout
        self.latest = {"id": uuid.uuid4().hex, "port": target.port, "board": target.image.board,
                       "model": target.image.model, "version": target.image.version,
                       "upload": "running", "reception": "pending", "detail": "",
                       "device_key": target.device_key, "connection_generation": None,
                       "expected_protocol": expected.id if expected else None, "detected_protocol": None,
                       "header_status": "waiting" if expected else "not_configured", "header_detail": "",
                       "verified_layout": None,
                       "expected_layout": _layout_identity(expected.layout, expected.layout_rev) if expected else None,
                       "detected_layout": None, "display_layout": display.as_payload() if display else None,
                       "channel_reception": _channel_reception(expected.channel_ids or ()) if expected else []}
        return dict(self.latest)

    def view_port(self, job_id):
        target = self.confirmed_target
        if target is None or self.latest["id"] != job_id or self.latest["reception"] != "confirmed":
            raise FirmwareUploadError("현재 작업의 센서 수신을 다시 확인해 주세요.")
        ports = [port for port in self.ports() if usb_location(port) == target.location]
        if len(ports) != 1 or not target.matches(ports[0]):
            raise FirmwareUploadError("수신을 확인한 USB 보드를 찾을 수 없습니다.")
        return target, ports[0]

    def _upload(self, target):
        board = target.image.board
        if board not in (NANO_BOARD, GIGA_BOARD):
            raise FirmwareUploadError("지원하지 않는 업로드 보드입니다.")
        target.image.read_verified()
        if not _runtime_port_matches(target, self.ports()):
            raise FirmwareUploadError("선택한 보드가 연결된 포트에서 바뀌었습니다.")
        if self._stopping.is_set():
            raise FirmwareUploadError("앱이 종료 중입니다.")
        prepare = self.prepare or (_prepare_giga if board == GIGA_BOARD else _prepare_nano)
        bootloader = prepare(target, self.ports, self._stopping)
        if board == GIGA_BOARD:
            if (not isinstance(bootloader, GigaDfuTarget)
                    or bootloader.location != target.location or bootloader.serial_number != target.serial_number
                    or find_giga_dfu(target.location) != bootloader):
                raise FirmwareUploadError("선택한 GIGA의 DFU 장치가 바뀌었습니다.")
        elif bootloader is None or _bootloader_port(target, self.ports) != bootloader:
            raise FirmwareUploadError("선택한 보드의 업로드 포트가 바뀌었습니다.")
        if self._stopping.is_set():
            raise FirmwareUploadError("앱이 종료 중입니다.")
        self.uploader.upload(target.image, bootloader, stopping=self._stopping)

    def header_validator(self):
        expected = self.target.image.expected_protocol
        if expected is None:
            return None
        job = self.latest
        accepted = None

        def validate(header):
            nonlocal accepted
            if header is not None:
                job["detected_protocol"] = header.protocol_id
            job["detected_layout"] = _layout_identity(header.layout, header.layout_rev) if header else None
            mismatch = expected.mismatch(header)
            if accepted is not None and header != accepted:
                mismatch = "수신 중 펌웨어 헤더 또는 식별 정보가 바뀌었습니다."
            if mismatch:
                job.update(header_status="mismatch", header_detail=mismatch, verified_layout=None,
                           channel_reception=_channel_reception(expected.channel_ids or (header.channel_ids if header else ())))
                if job["reception"] == "confirmed":
                    job.update(reception="unverified", detail=mismatch)
                    if self.latest is job:
                        self.confirmed_target = None
                        self.verified_display_upload = None
                raise FirmwareUploadError(mismatch)
            if accepted is None:
                job["channel_reception"] = _channel_reception(header.channel_ids)
            accepted = header
            job.update(header_status="matched", header_detail="")
            if self.latest is job:
                self._matched_header = header

        return validate

    def bind_generation(self, generation):
        self.latest["connection_generation"] = generation

    def observe_frame(self, payload, generation=None):
        if self.target is None or self.latest["reception"] != "checking" or self._confirmed:
            return
        if self.target.device_key is not None and (
            self.latest["connection_generation"] is None or generation != self.latest["connection_generation"]
        ):
            return
        if self.target.image.expected_protocol and self.latest["header_status"] != "matched":
            return
        expected = self.target.image.input_format
        if payload.get("source_profile") != expected:
            return
        observed = {channel["channel_id"]: "valid" if _usable_channel(channel, expected) else "invalid"
                    for channel in payload.get("channels", ())}
        channel_ids = self._matched_header.channel_ids if self._matched_header else sorted(observed)
        self.latest["channel_reception"] = _channel_reception(channel_ids, observed)
        if self.target.image.expected_protocol is None and payload.get("motion_wire_version") == 1:
            self.latest["detected_layout"] = _layout_identity(payload.get("layout"), payload.get("layout_rev"))
        self._confirmed = "valid" in observed.values()

    def poll(self, open_receiver):
        if self.target is None:
            return
        now = self.clock()
        if self._future is not None:
            if not self._future.done():
                return
            try:
                self._future.result()
            except Exception as exc:
                detail = str(exc) if isinstance(exc, FirmwareUploadError) else "펌웨어 업로더를 실행하지 못했습니다."
                self.latest.update(upload="failed", reception="unverified", detail=detail)
                self._finish()
                return
            self._future = None
            self._deadline = now + RECEPTION_TIMEOUT_S
            self._next_scan = now
            self.latest.update(upload="succeeded", reception="checking")

        if self._receiver is None and now >= self._next_scan:
            self._next_scan = now + SCAN_INTERVAL_S
            try:
                ports = [port for port in self.ports() if usb_location(port) == self.target.location]
                if len(ports) == 1 and self.target.matches(ports[0]):
                    path = ports[0]["path"]
                    self.latest["port"] = path
                    self._receiver = open_receiver(self.target, path)
            except (OSError, ValueError, RuntimeError):
                self._unverified("같은 보드의 센서 포트를 다시 열지 못했습니다.")
                return

        if self._receiver is not None:
            if self.target.device_key is None and self._receiver.state != "disconnected":
                self._receiver.poll()
            if self.latest["header_status"] == "mismatch":
                self._unverified(self.latest["header_detail"])
                return
            if self._receiver.state == "disconnected":
                self._unverified("수신을 확인하는 동안 센서 연결이 끊겼습니다.")
                return
            if self._confirmed:
                layout = self._matched_header.as_layout() if self._matched_header else None
                self.latest.update(reception="confirmed", detail="예상 형식의 센서 수신을 확인했습니다.",
                                   verified_layout=layout)
                self.confirmed_target = self.target
                if self._matched_header is not None and self.target.image.display_layout is not None:
                    self.verified_display_upload = self.target, self._matched_header
                self._finish(keep_receiver=self.target.device_key is not None)
                return

        if now >= self._deadline:
            self._unverified("같은 보드에서 예상 형식의 센서 수신을 확인하지 못했습니다.")

    def _unverified(self, detail):
        if self.latest["header_status"] == "waiting":
            self.latest["header_detail"] = "예상한 펌웨어 헤더를 확인하지 못했습니다."
        self.latest.update(reception="unverified", detail=detail)
        self._finish()

    def _finish(self, *, keep_receiver=False):
        try:
            if self._receiver is not None and not keep_receiver:
                self._receiver.close()
        finally:
            self._receiver, self._future, self.target = None, None, None
            self._confirmed = False
            self._matched_header = None

    def close(self):
        self._stopping.set()
        self._worker.shutdown(wait=True, cancel_futures=True)
        self._finish()
