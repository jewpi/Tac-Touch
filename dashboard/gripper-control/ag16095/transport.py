"""Bounded Modbus RTU transactions; opening a real serial port is explicit.

One client owns one serial connection. Calls on that client are serialized. A
timeout, I/O error, or malformed response makes the connection unusable because
the outcome of a write may be unknown. Close it and open a new connection before
issuing another command. A valid Modbus exception is an explicit rejection and
does not poison the connection. No request is retried automatically.
"""

from __future__ import annotations

import math
import struct
import threading
import time
from typing import Callable, Protocol


class TransportError(Exception):
    """A transaction failed; a sent write may already have taken effect."""


class RequestExpired(Exception):
    """A pre-send guard cancelled a request before any bytes were written."""


class RegisterClient(Protocol):
    def read_registers(self, address: int, count: int) -> list[int]: ...

    def write_register(
        self, address: int, value: int, *, before_send: Callable[[], None] | None = None
    ) -> None: ...

    def close(self) -> None: ...


class _DeviceException(TransportError):
    """A correctly framed Modbus exception response."""


def _integer(value: int, name: str, minimum: int, maximum: int) -> int:
    if isinstance(value, bool) or not isinstance(value, int):
        raise ValueError(f"{name} must be an integer")
    if not minimum <= value <= maximum:
        raise ValueError(f"{name} must be in {minimum}..{maximum}")
    return value


def _timeout(value: float) -> float:
    if isinstance(value, bool) or not isinstance(value, (float, int)):
        raise ValueError("timeout_s must be a finite positive number")
    if not math.isfinite(value) or value <= 0:
        raise ValueError("timeout_s must be a finite positive number")
    return float(value)


def crc16_modbus(data: bytes) -> int:
    """Return the Modbus CRC; the wire stores its low byte first."""
    crc = 0xFFFF
    for byte in data:
        crc ^= byte
        for _ in range(8):
            crc = (crc >> 1) ^ (0xA001 if crc & 1 else 0)
    return crc


def _frame(data: bytes) -> bytes:
    return data + struct.pack("<H", crc16_modbus(data))


class ModbusRtuClient:
    """FC03/FC06 over an already opened, exclusively owned serial object.

    The serial object supplies read, write, reset_input_buffer, and close.
    Pyserial-compatible timeout/write_timeout attributes, when present, are
    adjusted to the remaining transaction deadline. Injected test transports
    must likewise return from their I/O calls within the configured timeout.
    """

    def __init__(self, serial_port, unit_id: int = 1, timeout_s: float = 0.05):
        self._unit_id = _integer(unit_id, "unit_id", 1, 247)
        self._timeout_s = _timeout(timeout_s)
        self._port = serial_port
        self._lock = threading.Lock()
        self._closed = False
        self._poisoned = False
        self._last_activity: float | None = None
        baudrate = getattr(serial_port, "baudrate", 115200)
        _integer(baudrate, "baudrate", 1, 4_000_000)
        for name, expected in (("bytesize", 8), ("parity", "N"), ("stopbits", 1)):
            if hasattr(serial_port, name):
                actual = getattr(serial_port, name)
                if isinstance(actual, bool) or actual != expected:
                    raise ValueError(f"serial {name} must be {expected!r} (8N1 required)")
        # At >19200 baud Modbus RTU specifies a fixed 1.75 ms frame gap.
        self._frame_gap_s = 0.00175 if baudrate > 19200 else 3.5 * 10 / baudrate

    def read_registers(self, address: int, count: int) -> list[int]:
        address = _integer(address, "address", 0, 0xFFFF)
        count = _integer(count, "count", 1, 125)
        if address + count > 0x10000:
            raise ValueError("register range exceeds 0xFFFF")
        request = _frame(struct.pack(">BBHH", self._unit_id, 0x03, address, count))
        response = self._exchange(request, 0x03, count)
        return list(struct.unpack(f">{count}H", response[3:-2]))

    def write_register(
        self, address: int, value: int, *, before_send: Callable[[], None] | None = None
    ) -> None:
        address = _integer(address, "address", 0, 0xFFFF)
        value = _integer(value, "value", 0, 0xFFFF)
        request = _frame(struct.pack(">BBHH", self._unit_id, 0x06, address, value))
        self._exchange(request, 0x06, 1, before_send=before_send)

    def close(self) -> None:
        with self._lock:
            if self._closed:
                return
            self._closed = True
            try:
                self._port.close()
            except Exception as exc:
                raise TransportError("failed to close serial connection") from exc

    def _remaining(self, deadline: float) -> float:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise TransportError("Modbus transaction timed out")
        return remaining

    def _read_exact(self, count: int, deadline: float) -> bytes:
        result = bytearray()
        while len(result) < count:
            remaining = self._remaining(deadline)
            if hasattr(self._port, "timeout"):
                self._port.timeout = remaining
            chunk = self._port.read(count - len(result))
            self._last_activity = time.monotonic()
            self._remaining(deadline)
            if not isinstance(chunk, bytes):
                raise TransportError("serial read did not return bytes")
            if not chunk:
                raise TransportError("Modbus response timed out or was truncated")
            if len(chunk) > count - len(result):
                raise TransportError("Modbus response exceeded requested length")
            result.extend(chunk)
        return bytes(result)

    def _check_no_trailing_bytes(self, deadline: float) -> None:
        self._remaining(deadline)
        if hasattr(self._port, "timeout"):
            self._port.timeout = 0
            extra = self._port.read(1)
            self._remaining(deadline)
            if not isinstance(extra, bytes) or extra:
                raise TransportError("Modbus response has trailing bytes")
        elif getattr(self._port, "in_waiting", 0):
            raise TransportError("Modbus response has trailing bytes")

    def _exchange(
        self, request: bytes, function: int, count: int,
        *, before_send: Callable[[], None] | None = None
    ) -> bytes:
        with self._lock:
            if self._closed:
                raise TransportError("serial connection is closed")
            if self._poisoned:
                raise TransportError("serial connection requires close and reopen")
            if self._last_activity is not None:
                delay = self._frame_gap_s - (time.monotonic() - self._last_activity)
                if delay > 0:
                    time.sleep(delay)
            saved_timeouts = {}
            try:
                for name in ("timeout", "write_timeout"):
                    if hasattr(self._port, name):
                        saved_timeouts[name] = getattr(self._port, name)
                self._port.reset_input_buffer()
                deadline = time.monotonic() + self._timeout_s
                if "write_timeout" in saved_timeouts:
                    self._port.write_timeout = self._remaining(deadline)
                # Revalidate after all transport waits, immediately before write.
                if before_send is not None:
                    before_send()
                written = self._port.write(request)
                self._last_activity = time.monotonic()
                self._remaining(deadline)
                if type(written) is not int or written != len(request):
                    raise TransportError("serial write was incomplete; request not retried")
                response = self._read_exact(2, deadline)
                if response[0] != self._unit_id:
                    raise TransportError("Modbus response has wrong unit ID")
                if response[1] == (function | 0x80):
                    response += self._read_exact(3, deadline)
                    self._validate_crc(response)
                    self._check_no_trailing_bytes(deadline)
                    if response[2] == 0:
                        raise TransportError("invalid Modbus exception code 0")
                    raise _DeviceException(
                        f"Modbus function 0x{function:02X} rejected: "
                        f"exception 0x{response[2]:02X}"
                    )
                if response[1] != function:
                    raise TransportError("Modbus response has wrong function")
                if function == 0x03:
                    response += self._read_exact(1, deadline)
                    if response[2] != 2 * count:
                        raise TransportError("Modbus response has wrong byte count")
                    response += self._read_exact(2 * count + 2, deadline)
                else:
                    response += self._read_exact(6, deadline)
                self._validate_crc(response)
                self._check_no_trailing_bytes(deadline)
                if function == 0x06 and response != request:
                    raise TransportError("Modbus write echo does not match request")
                return response
            except RequestExpired:
                # No request was sent; expiration alone leaves the port usable.
                raise
            except _DeviceException:
                raise
            except TransportError:
                self._poisoned = True
                raise
            except Exception as exc:
                self._poisoned = True
                raise TransportError("serial I/O failed; request not retried") from exc
            finally:
                self._last_activity = time.monotonic()
                restoration_error = None
                for name, value in saved_timeouts.items():
                    try:
                        setattr(self._port, name, value)
                    except Exception as exc:
                        self._poisoned = True
                        restoration_error = exc
                if restoration_error is not None:
                    raise TransportError(
                        "serial timeout settings could not be restored; close and reopen"
                    ) from restoration_error

    @staticmethod
    def _validate_crc(response: bytes) -> None:
        expected = struct.unpack("<H", response[-2:])[0]
        if crc16_modbus(response[:-2]) != expected:
            raise TransportError("Modbus response CRC mismatch")


def open_serial(
    port: str, baudrate: int = 115200, timeout_s: float = 0.05, unit_id: int = 1
) -> ModbusRtuClient:
    """Explicitly open 8N1 using optional pyserial (tested dependency: 3.5).

    Importing this module, constructing a driver with a fake RegisterClient,
    or running the unit tests never opens or enumerates serial ports.
    """
    if not isinstance(port, str) or not port.strip():
        raise ValueError("port must be a nonempty device path or COM name")
    _integer(baudrate, "baudrate", 1, 4_000_000)
    timeout_s = _timeout(timeout_s)
    unit_id = _integer(unit_id, "unit_id", 1, 247)
    try:
        import serial
    except ImportError as exc:
        raise TransportError("real serial use requires pyserial==3.5") from exc
    try:
        connection = serial.Serial(
            port=port,
            baudrate=baudrate,
            bytesize=8,
            parity="N",
            stopbits=1,
            timeout=timeout_s,
            write_timeout=timeout_s,
        )
    except Exception as exc:
        raise TransportError("could not open requested serial port") from exc
    return ModbusRtuClient(connection, unit_id=unit_id, timeout_s=timeout_s)
