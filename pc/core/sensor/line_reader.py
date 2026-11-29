"""시리얼 바이트를 줄로 나누고 수신 큐에 쌓는다 (S15P31C105-115).

필드 파싱은 csv_parser(-116)가 맡는다. 여기서는 줄 경계·버림·통계만 다룬다.
"""

from __future__ import annotations

import threading
import time
from collections import deque
from dataclasses import dataclass

MAX_LINE_BYTES = 1024  # 8채널 CSV 한 줄은 약 300바이트(추정)


def now_us() -> int:
    return time.monotonic_ns() // 1000


class LineSplitter:
    """CRLF·LF 줄 분리. 너무 긴 줄과 ASCII가 아닌 줄은 버린다.

    연결 직후 첫 줄은 반쪽일 수 있지만 버리지 않는다. 헤더가 첫 줄로 올 수 있고,
    반쪽 줄은 파서가 무효 행으로 거른다(데이터 형식 2절).
    """

    def __init__(self, max_line_bytes: int = MAX_LINE_BYTES) -> None:
        self.max_line_bytes = max_line_bytes
        self.dropped = 0
        self.reset()

    def reset(self) -> None:
        """연결·재연결 때 부른다. 이전 연결의 남은 바이트를 버린다."""
        self._buf = bytearray()
        self._skip = False

    def feed(self, data: bytes) -> list[str]:
        lines = []
        self._buf += data
        *parts, self._buf = self._buf.split(b"\n")
        for part in parts:
            if self._skip:
                self._skip = False
                self.dropped += 1
                continue
            if len(part) > self.max_line_bytes:
                self.dropped += 1
                continue
            try:
                lines.append(part.rstrip(b"\r").decode("ascii"))
            except UnicodeDecodeError:
                self.dropped += 1
        if len(self._buf) > self.max_line_bytes:
            # 줄바꿈 없이 계속 오면 메모리가 늘지 않게 비우고, 남은 꼬리는 다음 줄바꿈에서 1줄로 센다.
            self._buf = bytearray()
            self._skip = True
        return lines


@dataclass(frozen=True)
class ReceivedLine:
    rx_seq: int
    t_host_us: int
    line: str


class SerialLineReader:
    """읽기 스레드가 `(t_host_us, line)`을 큐에 넣고, 판단 스레드가 `drain()`으로 꺼낸다.

    `conn`은 `read(n) -> bytes`(타임아웃 시 b"")만 있으면 된다. 실물은 open_serial()로 만든다.
    큐가 차면 가장 오래된 줄을 버린다. 감지는 최신 값이 중요해서다.
    센서에는 아무것도 쓰지 않는다(수신 전용). -181 v2 스케치는 PC 입력을 읽지 않아, 쓰면 보드 버퍼가 차서
    쓰기 시간 초과로 끊긴다(10/30 실물). 헤더는 DTR이 켜진 연결 때 보드가 스스로 보낸다(데이터 형식 2절).
    """

    def __init__(self, conn, max_queue: int = 1000, max_line_bytes: int = MAX_LINE_BYTES, *,
                 priority_line=None, max_control=128) -> None:
        self.conn = conn
        self._priority_line, self._max_control = priority_line, max_control
        self._control = deque()
        self._rx_seq = 0
        self.splitter = LineSplitter(max_line_bytes)
        self._queue: deque[tuple[int, str] | ReceivedLine] = deque()
        self.max_queue = max_queue
        self.queue_dropped = 0
        self.lines = 0
        self.last_rx_us: int | None = None
        self._lock = threading.Lock()
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None
        self._rate_mark = (now_us(), 0)
        self.error: str | None = None  # 읽기가 실패해 스레드가 멈춘 이유. None이면 정상

    def poll(self) -> None:
        """한 번 읽어 큐에 넣는다. 스레드 없이 시험할 때 직접 부른다."""
        data = self.conn.read(4096)
        if not data:
            return
        t = now_us()
        lines = self.splitter.feed(data)
        with self._lock:
            self.last_rx_us = t
            self.lines += len(lines)
            for line in lines:
                record = (t, line)
                if self._priority_line is not None:
                    self._rx_seq += 1
                    record = ReceivedLine(self._rx_seq, t, line)
                    if self._priority_line(line):
                        if len(self._control) >= self._max_control:
                            raise OSError("priority serial queue full; control delivery uncertain")
                        self._control.append(record)
                        continue
                if len(self._queue) >= self.max_queue:
                    self._queue.popleft()
                    self.queue_dropped += 1
                self._queue.append(record)

    def drain(self, limit: int | None = None) -> list[tuple[int, str]]:
        """쌓인 줄을 꺼낸다. limit으로 한 번에 처리할 양을 제한한다(코어 인터페이스 3절)."""
        with self._lock:
            n = len(self._queue) if limit is None else min(limit, len(self._queue))
            return [self._queue.popleft() for _ in range(n)]

    def drain_ordered(self, limit):
        with self._lock:
            control = list(self._control)
            self._control.clear()
            measurements = [self._queue.popleft() for _ in range(min(limit, len(self._queue)))]
            return control, measurements

    def stats(self) -> dict:
        """누적 통계와 지난 호출 이후의 초당 줄 수."""
        t = now_us()
        with self._lock:
            mark_t, mark_lines = self._rate_mark
            self._rate_mark = (t, self.lines)
            elapsed = (t - mark_t) / 1e6
            return {
                "lines": self.lines,
                "lines_per_s": (self.lines - mark_lines) / elapsed if elapsed > 0 else 0.0,
                "dropped_lines": self.splitter.dropped,
                "queue_dropped": self.queue_dropped,
                "queued": len(self._queue),
                "last_rx_us": self.last_rx_us,
                "error": self.error,
            }

    def start(self) -> None:
        """연결·재연결 때 부른다."""
        self.splitter.reset()
        self.error = None
        self._stop.clear()
        self._thread = threading.Thread(target=self._run, name="serial-line-reader", daemon=True)
        self._thread.start()

    def stop(self, timeout_s: float = 1.0) -> None:
        self._stop.set()
        if self._thread:
            self._thread.join(timeout_s)

    def _run(self) -> None:
        # USB가 빠지면 pyserial이 예외를 던진다. 조용히 죽지 않고 원인을 남긴 뒤 멈춘다.
        # 다시 열기는 연결 관리(-113·-119)가 맡는다.
        while not self._stop.is_set():
            try:
                self.poll()
            except Exception as exc:
                self.error = f"{type(exc).__name__}: {exc}"
                return


def open_serial(port: str, baudrate: int = 115200, timeout_s: float = 0.05):
    """pyserial(선택 의존성)로 포트를 연다. 그리퍼 open_serial과 같은 방식."""
    try:
        import serial
    except ImportError as exc:
        raise RuntimeError("실물 시리얼 수신에는 pyserial이 필요하다") from exc
    conn = serial.Serial(port=None, baudrate=baudrate, timeout=timeout_s, write_timeout=timeout_s)
    conn.dtr = True  # -181 v2 스케치는 DTR이 켜져야 연결로 보고 헤더를 보낸다. 기본값에 기대지 않고 열기 전에 켠다
    conn.port = port
    conn.open()
    return conn
