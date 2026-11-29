"""WebSocket(RFC 6455) 서버 쪽 최소 구현. 외부 패키지 없이 표준 라이브러리만 쓴다(pc/README 실행 환경).

압축 확장·subprotocol은 받지 않는다. 시나리오 파일을 보낼 때 브라우저가 나누는 텍스트 조각은 합계 크기를 제한해 합친다.
"""

from __future__ import annotations

import asyncio
import base64
import hashlib
import struct
from collections.abc import Callable

_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
MAX_HEADER_BYTES = 8192
MAX_MESSAGE_BYTES = 256 * 1024  # 128 KiB 시나리오 파일의 JSON 포장 포함. 일반 요청은 Gateway에서 64 KiB.

TEXT, BINARY, CLOSE, PING, PONG = 0x1, 0x2, 0x8, 0x9, 0xA


class HandshakeError(Exception):
    pass


class Closed(Exception):
    """상대가 닫았거나 규약 위반. code는 보낼 닫기 코드다."""

    def __init__(self, code: int) -> None:
        super().__init__(code)
        self.code = code


def accept_key(key: str) -> str:
    return base64.b64encode(hashlib.sha1((key + _GUID).encode()).digest()).decode()


async def accept(reader: asyncio.StreamReader, writer: asyncio.StreamWriter,
                 origin_ok: Callable[[str | None], bool]) -> None:
    """HTTP Upgrade 요청을 읽고 101로 답한다. 거절하면 HTTP 오류를 쓰고 HandshakeError를 낸다."""
    try:
        head = await reader.readuntil(b"\r\n\r\n")
    except (asyncio.IncompleteReadError, asyncio.LimitOverrunError) as e:
        raise HandshakeError("요청 헤더를 읽지 못함") from e
    if len(head) > MAX_HEADER_BYTES:
        _refuse(writer, "431 Request Header Fields Too Large")
    lines = head.decode("latin-1").split("\r\n")
    headers = {}
    for line in lines[1:]:
        name, _, value = line.partition(":")
        headers[name.strip().lower()] = value.strip()
    key = headers.get("sec-websocket-key", "")
    if (not lines[0].startswith("GET ") or headers.get("upgrade", "").lower() != "websocket"
            or "upgrade" not in headers.get("connection", "").lower()
            or headers.get("sec-websocket-version") != "13" or len(key) != 24):
        _refuse(writer, "400 Bad Request")
    if not origin_ok(headers.get("origin")):
        _refuse(writer, "403 Forbidden")
    writer.write(("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
                  f"Sec-WebSocket-Accept: {accept_key(key)}\r\n\r\n").encode())


def _refuse(writer: asyncio.StreamWriter, status: str) -> None:
    writer.write(f"HTTP/1.1 {status}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".encode())
    raise HandshakeError(status)


def frame(opcode: int, data: bytes = b"") -> bytes:
    """서버가 보내는 프레임(마스크 없음, 조각내지 않음)."""
    n = len(data)
    if n < 126:
        head = struct.pack("!BB", 0x80 | opcode, n)
    elif n < 1 << 16:
        head = struct.pack("!BBH", 0x80 | opcode, 126, n)
    else:
        head = struct.pack("!BBQ", 0x80 | opcode, 127, n)
    return head + data


def text_frame(text: str) -> bytes:
    return frame(TEXT, text.encode("utf-8"))


def close_frame(code: int) -> bytes:
    return frame(CLOSE, struct.pack("!H", code))


async def read_text(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> str:
    """텍스트 메시지 하나를 돌려준다. ping에는 pong으로 답하고 계속 읽는다."""
    fragments = None
    while True:
        b1, b2 = await reader.readexactly(2)
        fin, opcode, n = b1 & 0x80, b1 & 0x0F, b2 & 0x7F
        if b1 & 0x70 or not b2 & 0x80:  # 확장 비트 사용, 클라이언트 프레임에 마스크 없음
            raise Closed(1002)
        if n == 126:
            (n,) = struct.unpack("!H", await reader.readexactly(2))
        elif n == 127:
            (n,) = struct.unpack("!Q", await reader.readexactly(8))
        if opcode >= CLOSE and (n > 125 or not fin):
            raise Closed(1002)
        if n > MAX_MESSAGE_BYTES or (opcode < CLOSE and fragments is not None and len(fragments) + n > MAX_MESSAGE_BYTES):
            raise Closed(1009)
        mask = await reader.readexactly(4)
        data = bytes(b ^ mask[i % 4] for i, b in enumerate(await reader.readexactly(n)))
        if opcode in (TEXT, 0):
            if opcode == TEXT:
                if fragments is not None:
                    raise Closed(1002)
                fragments = bytearray(data)
            else:
                if fragments is None:
                    raise Closed(1002)
                fragments.extend(data)
            if not fin:
                continue
            try:
                return fragments.decode("utf-8")
            except UnicodeDecodeError:
                raise Closed(1007) from None
        if opcode == CLOSE:
            raise Closed(1000)
        if opcode == PING:
            writer.write(frame(PONG, data))
        elif opcode != PONG:  # BINARY, 이어지는 조각(0), 정의되지 않은 opcode
            raise Closed(1003 if opcode == BINARY else 1002)
