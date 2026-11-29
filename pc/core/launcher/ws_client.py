"""시나리오 자식이 Gateway에 붙는 동기식 WebSocket 연결 (표준 라이브러리만). ScenarioRunner의 link 구현이다.

client/hello로 런처가 준 실행 토큰을 등록한 뒤, send(kind, body)가 같은 req_id의 응답을 기다려 (status, detail, result)를 돌려준다.
여러 스레드(감시·제어)가 동시에 불러도 된다. 소켓은 비차단이며 잠금·전송·응답 대기를 한 요청 마감 시간으로 묶는다(넘으면 LinkError).
같은 (kind, body)를 다시 보내면 최종 응답(applied·rejected·unknown)을 받을 때까지 같은 req_id를 쓴다. accepted·timeout 재조회가
Gateway의 요청 보관 공간을 채우지 않고 원래 요청의 갱신된 결과를 받는다(계약 4절). 같은 req_id를 기다리는 호출은 모두 응답을 받는다.
토큰은 로그·예외 메시지에 넣지 않는다.
"""

from __future__ import annotations

import base64
import json
import os
import select
import socket
import struct
import threading
import time
import uuid
from urllib.parse import urlsplit

from .scenario_steps import LinkError

REPLY_TIMEOUT_S = 2.0
MAX_FRAME = 4 * 1024 * 1024
FINAL = ("applied", "rejected", "unknown")
REUSE_KINDS = ("scenario/event",)  # 최종 응답 전까지 같은 본문이면 같은 req_id로 재조회하는 kind
READ_POLL_S = 0.5  # 읽기 스레드가 닫힘을 확인하는 주기


class WsLink:
    def __init__(self, url: str, timeout_s: float = REPLY_TIMEOUT_S) -> None:
        parts = urlsplit(url)
        if parts.scheme != "ws" or parts.hostname not in ("127.0.0.1", "localhost", "::1"):
            raise ValueError("로컬 ws:// 주소만 쓴다")
        self.timeout_s = timeout_s
        self.session: str | None = None
        self._scenario = False
        self._sock = socket.create_connection((parts.hostname, parts.port or 80), timeout=timeout_s)
        self._send_lock = threading.Lock()
        self._lock = threading.Lock()
        self._waiting: dict[str, list[tuple[threading.Event, list]]] = {}  # req_id → 기다리는 호출들
        self._ids: dict[str, str] = {}  # (kind, body) → 최종 응답 전까지 다시 쓸 req_id
        self._closed = threading.Event()
        self._handshake(parts.hostname, parts.port or 80, parts.path or "/")
        self._sock.setblocking(False)
        threading.Thread(target=self._read_loop, name="ws-read", daemon=True).start()

    # 연결

    def _handshake(self, host: str, port: int, path: str) -> None:
        key = base64.b64encode(os.urandom(16)).decode()
        request = (f"GET {path} HTTP/1.1\r\nHost: {host}:{port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
                   f"Sec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n\r\n")  # Origin 없음: 브라우저가 아닌 클라이언트
        self._sock.sendall(request.encode())
        head = b""
        while b"\r\n\r\n" not in head:
            chunk = self._sock.recv(1)  # 헤더 뒤의 프레임을 먹지 않도록 한 바이트씩
            if not chunk or len(head) > 8192:
                raise LinkError("WebSocket 핸드셰이크 실패")
            head += chunk
        if not head.startswith(b"HTTP/1.1 101"):
            raise LinkError("WebSocket 업그레이드 거절")

    def hello(self, token: str, run_id: str | None, client: str = "scenario") -> dict:
        """토큰으로 이 연결을 등록한다(시나리오는 run에 결합, GUI·CLI는 run_id None). 응답의 session을 이후 요청에 쓴다."""
        status, detail, result = self._request("client/hello", {"client": client, "token": token, "run_id": run_id},
                                               session=None)
        if status != "applied":
            raise LinkError(f"호출자 등록 거절: {detail}")
        self._scenario = client == "scenario" and run_id is not None
        return result

    def close(self) -> None:
        self._closed.set()
        try:
            self._sock.close()
        except OSError:
            pass
        with self._lock:
            waiters = [w for group in self._waiting.values() for w in group]
        for event, _ in waiters:
            event.set()  # box가 비어 있으면 요청자가 LinkError를 올린다

    # 요청·응답

    def send(self, kind: str, body: dict, req_id: str | None = None) -> tuple:
        """req_id를 주면 그대로 쓴다(미확정 start·stop 재조회는 호출자가 같은 값을 다시 준다).
        scenario/event와 시나리오의 command_id가 있는 open/grip은 최종 응답 전까지 같은 req_id를 쓴다."""
        if self.session is None:
            raise LinkError("등록 전")
        return self._request(kind, body, self.session, req_id)

    def _request(self, kind: str, body: dict, session, req_id: str | None = None) -> tuple:
        if self._closed.is_set():
            raise LinkError("연결 끊김")
        deadline = time.monotonic() + self.timeout_s
        key = json.dumps([kind, body], sort_keys=True, ensure_ascii=False)
        waiter = (threading.Event(), [])
        with self._lock:
            if req_id is None:
                # 이벤트 본문에는 event_seq가 있어 다른 이벤트와 섞이지 않는다. 같은 본문의 새 start 등은 새 req_id
                reuse = kind in REUSE_KINDS or (self._scenario and kind == "control/request"
                    and body.get("action") in ("open", "grip")
                    and isinstance(body.get("command_id"), str) and bool(body["command_id"]))
                req_id = self._ids.setdefault(key, uuid.uuid4().hex) if reuse else uuid.uuid4().hex
            self._waiting.setdefault(req_id, []).append(waiter)
        msg = {"type": "req", "req_id": req_id, "kind": kind, "body": body}
        if session is not None:
            msg["session"] = session
        try:
            self._send_frame(json.dumps(msg, ensure_ascii=False).encode(), deadline)
            if not waiter[0].wait(max(0.0, deadline - time.monotonic())) or not waiter[1]:
                raise LinkError("응답 없음")  # req_id는 남겨 다음 재시도가 같은 요청을 조회한다
        finally:
            with self._lock:
                group = self._waiting.get(req_id, [])
                if waiter in group:
                    group.remove(waiter)
                if not group:
                    self._waiting.pop(req_id, None)
        res = waiter[1][0]
        if res.get("session"):
            self.session = res["session"]
        if res.get("status") in FINAL:
            with self._lock:
                if self._ids.get(key) == req_id:
                    del self._ids[key]
        return res.get("status"), res.get("detail", ""), res.get("result")

    def _send_frame(self, data: bytes, deadline: float, opcode: int = 1) -> None:
        mask = os.urandom(4)
        n = len(data)
        head = bytes([0x80 | opcode])
        if n < 126:
            head += bytes([0x80 | n])
        elif n < 65536:
            head += bytes([0x80 | 126]) + struct.pack(">H", n)
        else:
            head += bytes([0x80 | 127]) + struct.pack(">Q", n)
        frame = head + mask + bytes(b ^ mask[i % 4] for i, b in enumerate(data))
        if not self._send_lock.acquire(timeout=max(0.0, deadline - time.monotonic())):
            raise LinkError("전송 대기 시간 초과")
        try:
            view = memoryview(frame)
            while view:
                remaining = deadline - time.monotonic()  # 부분 전송이 이어져도 매 시도 전에 마감 시간을 본다
                if remaining <= 0:
                    raise LinkError("전송 시간 초과")
                try:
                    view = view[self._sock.send(view):]
                except BlockingIOError:
                    select.select([], [self._sock], [], remaining)
        except (OSError, ValueError, LinkError) as e:  # ValueError: 다른 스레드가 닫은 소켓을 select에 넘김
            self.close()  # 프레임 중간에 멈춘 연결은 다시 쓰지 않는다
            raise LinkError("전송 실패") from e
        finally:
            self._send_lock.release()

    def _recv_exact(self, n: int) -> bytes:
        data = b""
        while len(data) < n:
            if self._closed.is_set():
                raise ConnectionError
            try:
                chunk = self._sock.recv(n - len(data))
            except BlockingIOError:
                select.select([self._sock], [], [], READ_POLL_S)
                continue
            if not chunk:
                raise ConnectionError
            data += chunk
        return data

    def _read_loop(self) -> None:
        try:
            while not self._closed.is_set():
                b0, b1 = self._recv_exact(2)
                opcode, n = b0 & 0x0F, b1 & 0x7F
                if n == 126:
                    n = struct.unpack(">H", self._recv_exact(2))[0]
                elif n == 127:
                    n = struct.unpack(">Q", self._recv_exact(8))[0]
                if n > MAX_FRAME:
                    break
                payload = self._recv_exact(n)
                if opcode == 8:
                    break
                if opcode == 9:
                    self._send_frame(payload, time.monotonic() + self.timeout_s, 10)
                    continue
                if opcode != 1:
                    continue  # 조각 프레임은 Gateway가 보내지 않는다
                try:
                    msg = json.loads(payload)
                except ValueError:
                    continue
                if isinstance(msg, dict) and msg.get("type") == "res":
                    with self._lock:
                        group = list(self._waiting.get(msg.get("req_id"), []))
                    for event, box in group:
                        box.append(msg)
                        event.set()
        except (OSError, ConnectionError, LinkError, ValueError):
            pass
        finally:
            self.close()
