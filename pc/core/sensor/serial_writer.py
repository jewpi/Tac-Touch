"""One bounded writer per open port; never retry an uncertain command."""
from __future__ import annotations

from collections import deque
from dataclasses import dataclass, field
import threading
import time


@dataclass
class WriteReceipt:
    data: bytes
    deadline: float
    done: threading.Event = field(default_factory=threading.Event)
    written: int = 0
    error: str | None = None


class SerialWriter:
    """Only this worker calls serial.write. The opener must bound each write.

    A partial or failed command closes the writer so the next command cannot
    be appended to an unterminated line. The connection owner handles reopening.
    """
    def __init__(self, conn, capacity=16, clock=time.monotonic):
        if capacity < 1 or capacity > 16:
            raise ValueError("writer capacity must be 1..16")
        self.conn, self.capacity, self.clock = conn, capacity, clock
        self._queue = deque()
        self._condition = threading.Condition()
        self._closing = False
        self.error = None
        self._thread = threading.Thread(target=self._run, name="serial-writer", daemon=True)
        self._thread.start()

    def submit(self, data: bytes, ttl=0.5) -> WriteReceipt:
        if not isinstance(data, bytes) or not data or len(data) > 97 or not 0 < ttl <= 0.5:
            raise ValueError("bounded bytes and 0 < ttl <= 0.5 required")
        with self._condition:
            if self._closing or self.error:
                raise RuntimeError(self.error or "writer closed")
            if len(self._queue) >= self.capacity:
                raise RuntimeError("transmit queue full")
            receipt = WriteReceipt(data, self.clock() + ttl)
            self._queue.append(receipt)
            self._condition.notify()
            return receipt

    def send(self, data, ttl=0.5):
        receipt = self.submit(data, ttl)
        if not receipt.done.wait(ttl + 0.1):
            raise TimeoutError("serial write did not return within its bound")
        if receipt.error:
            raise OSError(receipt.error)
        return receipt

    def close(self, timeout=0.7):
        with self._condition:
            self._closing = True
            while self._queue:
                receipt = self._queue.popleft()
                receipt.error = "writer closed before transmission"
                receipt.done.set()
            self._condition.notify_all()
        self._thread.join(timeout)
        if self._thread.is_alive():
            self.error = "serial write exceeded shutdown bound"

    def _run(self):
        while True:
            with self._condition:
                while not self._queue and not self._closing:
                    self._condition.wait()
                if self._closing:
                    return
                receipt = self._queue.popleft()
            try:
                while receipt.written < len(receipt.data):
                    if self._closing:
                        raise OSError("writer closed during transmission")
                    if self.clock() >= receipt.deadline:
                        raise TimeoutError("transmit deadline exceeded")
                    chunk = receipt.data[receipt.written:]
                    count = self.conn.write(chunk)
                    if type(count) is not int or not 0 <= count <= len(chunk):
                        raise OSError("invalid serial write count")
                    receipt.written += count
                    if self.clock() >= receipt.deadline:
                        raise TimeoutError("transmit deadline exceeded; delivery uncertain")
                    if count == 0:
                        time.sleep(0.001)
            except Exception as exc:
                receipt.error = f"{type(exc).__name__}: {exc}"
                # No following command may enter a possibly partial MCU line.
                with self._condition:
                    self.error = receipt.error
                    self._closing = True
                    while self._queue:
                        queued = self._queue.popleft()
                        queued.error = "writer failed before transmission"
                        queued.done.set()
            finally:
                receipt.done.set()
