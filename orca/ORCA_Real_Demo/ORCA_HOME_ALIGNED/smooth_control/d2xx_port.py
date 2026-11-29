"""Wrist-only D2XX byte transport under the unchanged Dynamixel Protocol2 SDK.

Install wrist_backend BEFORE home_control.port_aliases. No adapters open at import.
The finger factories remain VCP. No registry/admin/driver changes are performed.
"""

import contextlib
import ctypes as ct
import time

from dynamixel_sdk.port_handler import PortHandler as NativePortHandler
from ftdi_latency import D2XX, adapter_config


class D2XXDriver(D2XX):
    def __init__(self):
        super().__init__()
        signatures = {
            "FT_SetBaudRate": [ct.c_void_p, ct.c_uint32],
            "FT_SetDataCharacteristics": [ct.c_void_p, ct.c_ubyte, ct.c_ubyte, ct.c_ubyte],
            "FT_SetFlowControl": [ct.c_void_p, ct.c_ushort, ct.c_ubyte, ct.c_ubyte],
            "FT_SetTimeouts": [ct.c_void_p, ct.c_uint32, ct.c_uint32],
            "FT_Purge": [ct.c_void_p, ct.c_uint32],
            "FT_GetQueueStatus": [ct.c_void_p, ct.POINTER(ct.c_uint32)],
            "FT_GetStatus": [ct.c_void_p, ct.POINTER(ct.c_uint32), ct.POINTER(ct.c_uint32), ct.POINTER(ct.c_uint32)],
            "FT_Read": [ct.c_void_p, ct.c_void_p, ct.c_uint32, ct.POINTER(ct.c_uint32)],
            "FT_Write": [ct.c_void_p, ct.c_void_p, ct.c_uint32, ct.POINTER(ct.c_uint32)],
        }
        for name, args in signatures.items():
            function = getattr(self.dll, name)
            function.argtypes, function.restype = args, ct.c_uint32

    def configure(self, handle, config):
        for name, args in (
            ("FT_SetBaudRate", (config["baudrate"],)),
            ("FT_SetDataCharacteristics", (8, 0, 0)),  # 8data,1stop,no parity.
            ("FT_SetFlowControl", (0, 0, 0)),
            ("FT_SetTimeouts", (config["read_timeout_ms"], config["write_timeout_ms"])),
        ):
            self.check(getattr(self.dll, name)(handle, *args), name)
        self.set_latency(handle, config["latency_ms"])
        if self.latency(handle) != config["latency_ms"]:
            raise RuntimeError("D2XX latency differs from the configured value")
        self.purge(handle, 3)

    def queue(self, handle):
        value = ct.c_uint32()
        self.check(self.dll.FT_GetQueueStatus(handle, ct.byref(value)), "queue status")
        return value.value

    def read(self, handle, length):
        if not length:
            return b""
        buffer, count = ct.create_string_buffer(length), ct.c_uint32()
        self.check(self.dll.FT_Read(handle, buffer, length, ct.byref(count)), "read queued bytes")
        if count.value > length:
            raise RuntimeError("D2XX returned more bytes than requested")
        return buffer.raw[: count.value]

    def write(self, handle, payload):
        payload = bytes(payload)
        if not payload:
            return 0
        buffer, count = ct.create_string_buffer(payload), ct.c_uint32()
        self.check(self.dll.FT_Write(handle, buffer, len(payload), ct.byref(count)), "write bytes")
        return count.value

    def tx_queue(self, handle):
        rx, tx, events = ct.c_uint32(), ct.c_uint32(), ct.c_uint32()
        self.check(self.dll.FT_GetStatus(handle, ct.byref(rx), ct.byref(tx), ct.byref(events)), "TX status")
        return tx.value

    def purge(self, handle, flags):
        self.check(self.dll.FT_Purge(handle, flags), "purge")


class D2XXSerial:
    """Only the pyserial surface actually consumed by PortHandler/recovery."""

    def __init__(self, driver, physical_port, config, clock=time.perf_counter, sleep=time.sleep):
        self.driver, self.clock, self.sleep = driver, clock, sleep
        self.drain_timeout = config["drain_timeout_ms"] / 1000
        self.handle = driver.open(config["serial"])
        try:
            if driver.port(self.handle) != physical_port:
                raise ValueError("Pinned wrist D2XX/VCP port identity differs")
            driver.configure(self.handle, config)
        except BaseException:
            driver.close(self.handle)
            self.handle = None
            raise
        # Diagnostic identity only: this is an opaque FT_HANDLE, not a Win32 COM HANDLE.
        self._port_handle = getattr(self.handle, "value", self.handle)
        self.timeout = 0

    @property
    def is_open(self):
        return self.handle is not None

    @property
    def in_waiting(self):
        self.require_open()
        return self.driver.queue(self.handle)

    def require_open(self):
        if self.handle is None:
            raise RuntimeError("D2XX port is closed")

    def read(self, length):
        if type(length) is not int or length < 0:
            raise ValueError("Read length must be nonnegative")
        self.require_open()
        available = min(length, self.driver.queue(self.handle))
        return self.driver.read(self.handle, available) if available else b""

    def write(self, payload):
        self.require_open()
        return self.driver.write(self.handle, payload)

    def flush(self):
        self.require_open()
        deadline = self.clock() + self.drain_timeout
        while self.driver.tx_queue(self.handle):
            if self.clock() >= deadline:
                raise TimeoutError("D2XX TX drain exceeded the configured timeout")
            self.sleep(0.0002)

    def reset_input_buffer(self):
        self.require_open()
        self.driver.purge(self.handle, 1)

    def reset_output_buffer(self):
        self.require_open()
        self.driver.purge(self.handle, 2)

    def close(self):
        if self.handle is not None:
            self.driver.close(self.handle)
            self.handle = None


class D2XXPortHandler(NativePortHandler):
    def __init__(self, physical_port, config, driver_factory=D2XXDriver):
        super().__init__(physical_port)
        self.driver_factory = driver_factory
        self.config = config
        self.open_audit = []

    def setupPort(self, cflag_baud):
        if cflag_baud != self.config["baudrate"]:
            raise ValueError("SDK baud rate differs from the explicit D2XX configuration")
        if self.is_open:
            self.closePort()
        self.ser = D2XXSerial(self.driver_factory(), self.port_name, self.config)
        self.is_open = True
        self.tx_time_per_byte = 1000.0 / self.baudrate * 10.0
        self.open_audit.append(
            dict(
                physical_port=self.port_name,
                baudrate=self.baudrate,
                framing="8N1",
                latency_ms=self.config["latency_ms"],
                opened_monotonic_s=time.perf_counter(),
            )
        )
        return True


@contextlib.contextmanager
def wrist_backend(sdk, settings, *, inventory_function=None, driver_factory=D2XXDriver):
    """Temporarily select D2XX only for the serial-pinned physical wrist port.

    Rechecks inventory each factory call. Use inside the existing session lock;
    Install before resolving logical port aliases.
    """
    config = adapter_config(settings, "wrist")
    if inventory_function is None:
        from serial.tools import list_ports

        inventory_function = list_ports.comports
    original = sdk.PortHandler
    matches = [p for p in inventory_function() if p.serial_number == config["vcp_serial"]]
    if len(matches) != 1:
        raise ValueError("Need exactly one pinned wrist VCP inventory entry")
    physical = matches[0].device
    ports = []

    def factory(name):
        current = [p for p in inventory_function() if p.serial_number == config["vcp_serial"]]
        if len(current) != 1 or current[0].device != physical:
            raise ValueError("Pinned wrist USB inventory changed")
        if name != physical:
            return original(name)
        port = D2XXPortHandler(physical, config, driver_factory)
        ports.append(port)
        return port

    sdk.PortHandler = factory
    try:
        yield dict(
            physical_wrist=physical,
            ports=ports,
            framing_unchanged=True,
            protocol_handler_unchanged=True,
        )
    finally:
        sdk.PortHandler = original
        errors = []
        for port in ports:
            if port.ser is not None and port.ser.is_open:
                try:
                    port.closePort()
                except BaseException as exc:
                    errors.append(str(exc))
        if errors:
            raise RuntimeError("D2XX context could not close every wrist handle: " + "; ".join(errors))
