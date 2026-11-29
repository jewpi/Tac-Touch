"""Protocol tests use only memory-backed serial doubles; no device access."""

import concurrent.futures
import importlib.util
import struct
import sys
import threading
import time
import types
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from ag16095 import transport


def frame(payload):
    return payload + struct.pack("<H", transport.crc16_modbus(payload))


class FakeSerial:
    def __init__(self, responses=(), *, fragment=100, write_count=None, clock=None):
        self.responses = list(responses)
        self.fragment = fragment
        self.write_count = write_count
        self.clock = clock
        self.rx = bytearray()
        self.writes = []
        self.read_timeouts = []
        self.timeout = 0.05
        self.write_timeout = 0.05
        self.baudrate = 115200
        self.closed = False
        self.read_delay_s = 0
        self.read_error = None
        self.write_error = None

    @property
    def in_waiting(self):
        return len(self.rx)

    def reset_input_buffer(self):
        self.rx.clear()

    def write(self, data):
        self.writes.append(data)
        if self.write_error is not None:
            raise self.write_error
        if self.responses:
            response = self.responses.pop(0)
            self.rx.extend(response(data) if callable(response) else response)
        return len(data) if self.write_count is None else self.write_count

    def read(self, size):
        self.read_timeouts.append(self.timeout)
        if self.read_error is not None:
            raise self.read_error
        if self.clock is not None and self.timeout:
            self.clock.now += self.read_delay_s
        elif self.read_delay_s:
            time.sleep(self.read_delay_s)
        size = min(size, self.fragment)
        result = bytes(self.rx[:size])
        del self.rx[:size]
        return result

    def close(self):
        self.closed = True


class Clock:
    def __init__(self):
        self.now = 1.0
        self.sleeps = []

    def monotonic(self):
        return self.now

    def sleep(self, seconds):
        self.sleeps.append(seconds)
        self.now += seconds


class TransportTests(unittest.TestCase):
    def assert_poisoned(self, client, serial):
        count = len(serial.writes)
        with self.assertRaisesRegex(transport.TransportError, "close and reopen"):
            client.write_register(0x0100, 1)
        self.assertEqual(len(serial.writes), count)

    def test_official_write_golden_frames(self):
        samples = (
            (0x0100, 1, "01 06 01 00 00 01 49 F6"),
            (0x0101, 30, "01 06 01 01 00 1E 59 FE"),
            (0x0103, 500, "01 06 01 03 01 F4 78 21"),
        )
        for address, value, expected in samples:
            with self.subTest(address=address):
                serial = FakeSerial([lambda request: request], fragment=1)
                client = transport.ModbusRtuClient(serial)
                client.write_register(address, value)
                self.assertEqual(serial.writes, [bytes.fromhex(expected)])

    def test_official_position_read_request_and_fragmented_response(self):
        serial = FakeSerial([frame(bytes.fromhex("01 03 02 01 F4"))], fragment=1)
        client = transport.ModbusRtuClient(serial)
        self.assertEqual(client.read_registers(0x0202, 1), [500])
        self.assertEqual(serial.writes, [bytes.fromhex("01 03 02 02 00 01 24 72")])
        self.assertEqual(serial.timeout, 0.05)
        self.assertEqual(serial.write_timeout, 0.05)

    def test_multiple_registers_and_unit_id(self):
        serial = FakeSerial([frame(bytes.fromhex("07 03 06 00 01 00 02 03 E8"))])
        client = transport.ModbusRtuClient(serial, unit_id=7)
        self.assertEqual(client.read_registers(0x0200, 3), [1, 2, 1000])
        self.assertEqual(serial.writes[0][0], 7)

    def test_invalid_constructor_arguments(self):
        for value in (0, 248, True, 1.5):
            with self.subTest(unit=value), self.assertRaises(ValueError):
                transport.ModbusRtuClient(FakeSerial(), unit_id=value)
        for value in (0, -1, float("inf"), float("nan"), True, "0.05"):
            with self.subTest(timeout=value), self.assertRaises(ValueError):
                transport.ModbusRtuClient(FakeSerial(), timeout_s=value)

    def test_injected_serial_settings_require_8n1_when_present(self):
        for name, bad_value in (("bytesize", 7), ("parity", "E"), ("stopbits", 2),
                                ("stopbits", True)):
            with self.subTest(setting=name, value=bad_value):
                serial = FakeSerial()
                setattr(serial, name, bad_value)
                with self.assertRaisesRegex(ValueError, "8N1 required"):
                    transport.ModbusRtuClient(serial)
                self.assertEqual(serial.writes, [])
        serial = FakeSerial()
        serial.bytesize, serial.parity, serial.stopbits = 8, "N", 1
        transport.ModbusRtuClient(serial)

    def test_invalid_request_arguments_do_not_transmit_or_poison(self):
        serial = FakeSerial([lambda request: request])
        client = transport.ModbusRtuClient(serial)
        bad_calls = (
            lambda: client.read_registers(-1, 1),
            lambda: client.read_registers(65535, 2),
            lambda: client.read_registers(0, 0),
            lambda: client.read_registers(0, 126),
            lambda: client.read_registers(True, 1),
            lambda: client.write_register(0, 65536),
            lambda: client.write_register(0, False),
        )
        for call in bad_calls:
            with self.assertRaises(ValueError):
                call()
        self.assertEqual(serial.writes, [])
        client.write_register(0x0100, 1)
        self.assertEqual(len(serial.writes), 1)

    def test_crc_unit_function_count_truncation_and_trailing_rejected(self):
        valid = frame(bytes.fromhex("01 03 02 01 F4"))
        cases = {
            "CRC": valid[:-1] + bytes([valid[-1] ^ 1]),
            "unit": frame(bytes.fromhex("02 03 02 01 F4")),
            "function": frame(bytes.fromhex("01 04 02 01 F4")),
            "count": frame(bytes.fromhex("01 03 04 00 01 00 02")),
            "truncated": valid[:-1],
            "trailing": valid + b"\x00",
        }
        for reason, response in cases.items():
            with self.subTest(reason=reason):
                serial = FakeSerial([response])
                client = transport.ModbusRtuClient(serial)
                with self.assertRaises(transport.TransportError):
                    client.read_registers(0x0202, 1)
                self.assert_poisoned(client, serial)

    def test_wrong_write_echo_is_not_success(self):
        serial = FakeSerial([frame(bytes.fromhex("01 06 01 03 00 00"))])
        client = transport.ModbusRtuClient(serial)
        with self.assertRaisesRegex(transport.TransportError, "echo"):
            client.write_register(0x0103, 500)
        self.assert_poisoned(client, serial)

    def test_valid_modbus_exception_is_rejection_but_connection_remains_usable(self):
        serial = FakeSerial([
            frame(bytes.fromhex("01 86 02")), lambda request: request
        ])
        client = transport.ModbusRtuClient(serial)
        with self.assertRaisesRegex(transport.TransportError, "exception 0x02"):
            client.write_register(0x0103, 500)
        client.write_register(0x0100, 1)
        self.assertEqual(len(serial.writes), 2)

    def test_bad_exception_crc_length_or_zero_code_poison(self):
        valid = frame(bytes.fromhex("01 83 02"))
        for response in (valid[:-1], valid + b"\x00", valid[:-1] + b"\x00",
                         frame(bytes.fromhex("01 83 00"))):
            with self.subTest(response=response.hex()):
                serial = FakeSerial([response])
                client = transport.ModbusRtuClient(serial)
                with self.assertRaises(transport.TransportError):
                    client.read_registers(0x0200, 1)
                self.assert_poisoned(client, serial)

    def test_partial_write_is_not_retried(self):
        serial = FakeSerial(write_count=4)
        client = transport.ModbusRtuClient(serial)
        with self.assertRaisesRegex(transport.TransportError, "incomplete"):
            client.write_register(0x0100, 1)
        self.assertEqual(len(serial.writes), 1)
        self.assert_poisoned(client, serial)

    def test_io_errors_are_wrapped_and_poison(self):
        for source in ("read", "write"):
            with self.subTest(source=source):
                serial = FakeSerial([lambda request: request])
                setattr(serial, f"{source}_error", OSError("test failure"))
                client = transport.ModbusRtuClient(serial)
                with self.assertRaises(transport.TransportError) as caught:
                    client.write_register(0x0100, 1)
                self.assertIsInstance(caught.exception.__cause__, OSError)
                self.assert_poisoned(client, serial)

    def test_empty_response_times_out_without_retry(self):
        serial = FakeSerial()
        client = transport.ModbusRtuClient(serial)
        with self.assertRaisesRegex(transport.TransportError, "timed out"):
            client.read_registers(0x0200, 1)
        self.assertEqual(len(serial.writes), 1)
        self.assert_poisoned(client, serial)

    def test_fragment_deadline_is_total_and_read_timeouts_decrease(self):
        clock = Clock()
        serial = FakeSerial([lambda request: request], fragment=1, clock=clock)
        serial.read_delay_s = 0.01
        client = transport.ModbusRtuClient(serial, timeout_s=0.035)
        with patch.object(transport.time, "monotonic", clock.monotonic):
            with self.assertRaisesRegex(transport.TransportError, "timed out"):
                client.write_register(0x0100, 1)
        self.assertGreater(serial.read_timeouts[0], serial.read_timeouts[-1])
        self.assertLessEqual(clock.now, 1.041)
        self.assertEqual(serial.timeout, 0.05)
        self.assert_poisoned(client, serial)

    def test_frame_gap_at_115200_and_lower_baud(self):
        for baudrate, expected in ((115200, 0.00175), (9600, 3.5 * 10 / 9600)):
            with self.subTest(baudrate=baudrate):
                clock = Clock()
                serial = FakeSerial([lambda request: request] * 2)
                serial.baudrate = baudrate
                client = transport.ModbusRtuClient(serial)
                with patch.object(transport.time, "monotonic", clock.monotonic), \
                        patch.object(transport.time, "sleep", clock.sleep):
                    client.write_register(0x0100, 1)
                    client.write_register(0x0100, 1)
                self.assertEqual(len(clock.sleeps), 1)
                self.assertAlmostEqual(clock.sleeps[0], expected)

    def test_expired_guard_sends_nothing_restores_timeouts_and_allows_next_write(self):
        serial = FakeSerial([lambda request: request])
        client = transport.ModbusRtuClient(serial)

        def expired():
            self.assertTrue(client._lock.locked())
            raise transport.RequestExpired("sensor expired")

        with self.assertRaisesRegex(transport.RequestExpired, "sensor expired"):
            client.write_register(0x0103, 795, before_send=expired)
        self.assertEqual(serial.writes, [])
        self.assertEqual(serial.timeout, 0.05)
        self.assertEqual(serial.write_timeout, 0.05)
        client.write_register(0x0103, 790, before_send=lambda: None)
        self.assertEqual(len(serial.writes), 1)

    def test_guard_rechecks_after_frame_gap(self):
        clock = Clock()
        serial = FakeSerial([lambda request: request] * 2)
        client = transport.ModbusRtuClient(serial)

        def guard():
            if clock.monotonic() > 1.001:
                raise transport.RequestExpired("expired during frame gap")

        with patch.object(transport.time, "monotonic", clock.monotonic), \
                patch.object(transport.time, "sleep", clock.sleep):
            client.write_register(0x0101, 30)
            with self.assertRaisesRegex(transport.RequestExpired, "frame gap"):
                client.write_register(0x0103, 795, before_send=guard)
            self.assertEqual(len(serial.writes), 1)
            self.assertAlmostEqual(clock.now, 1.00175)
            client.write_register(0x0103, 790)
        self.assertEqual(len(serial.writes), 2)

    def test_guard_rechecks_after_waiting_for_transaction_lock(self):
        clock = Clock()
        serial = FakeSerial([lambda request: request])
        client = transport.ModbusRtuClient(serial)
        started = threading.Event()

        def attempt():
            started.set()

            def guard():
                if clock.monotonic() > 1.010:
                    raise transport.RequestExpired("expired waiting for lock")

            client.write_register(0x0103, 795, before_send=guard)

        with patch.object(transport.time, "monotonic", clock.monotonic), \
                patch.object(transport.time, "sleep", clock.sleep):
            with concurrent.futures.ThreadPoolExecutor(max_workers=1) as pool:
                client._lock.acquire()
                try:
                    future = pool.submit(attempt)
                    self.assertTrue(started.wait(timeout=1))
                    self.assertFalse(future.done())
                    clock.now += 0.011
                finally:
                    client._lock.release()
                with self.assertRaisesRegex(transport.RequestExpired, "waiting for lock"):
                    future.result(timeout=1)
            self.assertEqual(serial.writes, [])
            client.write_register(0x0103, 790)
        self.assertEqual(len(serial.writes), 1)

    def test_guard_rechecks_after_input_buffer_reset(self):
        clock = Clock()

        class SlowResetSerial(FakeSerial):
            def reset_input_buffer(self):
                super().reset_input_buffer()
                clock.now += 0.011

        serial = SlowResetSerial([lambda request: request])
        client = transport.ModbusRtuClient(serial)

        def guard():
            if clock.monotonic() > 1.010:
                raise transport.RequestExpired("expired during buffer reset")

        with patch.object(transport.time, "monotonic", clock.monotonic):
            with self.assertRaisesRegex(transport.RequestExpired, "buffer reset"):
                client.write_register(0x0103, 795, before_send=guard)
        self.assertEqual(serial.writes, [])
        self.assertEqual(len(serial.responses), 1)

    def test_guard_runs_after_write_timeout_is_configured(self):
        clock = Clock()

        class SlowTimeoutSerial(FakeSerial):
            def __setattr__(self, name, value):
                if name == "write_timeout" and getattr(self, "delay_configuration", False):
                    clock.now += 0.011
                    self.delay_configuration = False
                super().__setattr__(name, value)

        serial = SlowTimeoutSerial([lambda request: request])
        serial.delay_configuration = True
        client = transport.ModbusRtuClient(serial)

        def guard():
            if clock.monotonic() > 1.010:
                raise transport.RequestExpired("expired during timeout configuration")

        with patch.object(transport.time, "monotonic", clock.monotonic):
            with self.assertRaisesRegex(transport.RequestExpired, "timeout configuration"):
                client.write_register(0x0103, 795, before_send=guard)
        self.assertEqual(serial.writes, [])
        self.assertEqual(serial.write_timeout, 0.05)

    def test_unexpected_guard_exception_keeps_conservative_failure_handling(self):
        serial = FakeSerial([lambda request: request])
        client = transport.ModbusRtuClient(serial)

        def failed():
            raise RuntimeError("guard failed unexpectedly")

        with self.assertRaises(transport.TransportError) as caught:
            client.write_register(0x0103, 795, before_send=failed)
        self.assertIsInstance(caught.exception.__cause__, RuntimeError)
        self.assertEqual(serial.writes, [])
        self.assert_poisoned(client, serial)

    def test_concurrent_calls_are_serialized(self):
        serial = FakeSerial([lambda request: request] * 2, fragment=1)
        serial.read_delay_s = 0.001
        client = transport.ModbusRtuClient(serial, timeout_s=0.1)
        with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
            results = list(pool.map(lambda value: client.write_register(0x0103, value),
                                    (100, 200)))
        self.assertEqual(results, [None, None])
        self.assertEqual(len(serial.writes), 2)

    def test_close_is_idempotent_and_blocks_further_io(self):
        serial = FakeSerial()
        client = transport.ModbusRtuClient(serial)
        client.close()
        client.close()
        self.assertTrue(serial.closed)
        with self.assertRaisesRegex(transport.TransportError, "closed"):
            client.read_registers(0x0200, 1)
        self.assertEqual(serial.writes, [])

    def test_timeout_restore_failure_is_reported_and_poisoned(self):
        class BrokenRestoreSerial(FakeSerial):
            def __setattr__(self, name, value):
                if (name == "timeout" and value == 0.05
                        and getattr(self, "writes", None)):
                    raise OSError("cannot restore timeout")
                super().__setattr__(name, value)

        serial = BrokenRestoreSerial([lambda request: request])
        client = transport.ModbusRtuClient(serial)
        with self.assertRaisesRegex(transport.TransportError, "could not be restored"):
            client.write_register(0x0100, 1)
        self.assert_poisoned(client, serial)

    def test_expiration_does_not_mask_timeout_restore_failure(self):
        class BrokenRestoreSerial(FakeSerial):
            def __setattr__(self, name, value):
                if (name == "timeout" and value == 0.05
                        and getattr(self, "fail_restore", False)):
                    raise OSError("cannot restore timeout after expiration")
                super().__setattr__(name, value)

        serial = BrokenRestoreSerial([lambda request: request])
        client = transport.ModbusRtuClient(serial)

        def expired():
            serial.fail_restore = True
            raise transport.RequestExpired("sensor expired")

        with self.assertRaisesRegex(transport.TransportError, "could not be restored") as caught:
            client.write_register(0x0103, 795, before_send=expired)
        self.assertIsInstance(caught.exception.__cause__, OSError)
        self.assertIsInstance(caught.exception.__context__, transport.RequestExpired)
        self.assertEqual(serial.writes, [])
        self.assert_poisoned(client, serial)

    def test_import_does_not_import_optional_pyserial(self):
        spec = importlib.util.spec_from_file_location("isolated_transport", transport.__file__)
        module = importlib.util.module_from_spec(spec)
        with patch.dict(sys.modules, {"serial": None}):
            spec.loader.exec_module(module)

    def test_explicit_open_uses_optional_pyserial_8n1_bounded_io(self):
        opened = []
        serial = FakeSerial()

        def create(**kwargs):
            opened.append(kwargs)
            return serial

        with patch.dict(sys.modules, {"serial": types.SimpleNamespace(Serial=create)}):
            client = transport.open_serial("TEST-PORT", timeout_s=0.2)
        self.assertEqual(opened, [{
            "port": "TEST-PORT", "baudrate": 115200, "bytesize": 8,
            "parity": "N", "stopbits": 1, "timeout": 0.2, "write_timeout": 0.2
        }])
        client.close()

    def test_missing_pyserial_is_actionable_without_device_access(self):
        with patch.dict(sys.modules, {"serial": None}):
            with self.assertRaisesRegex(transport.TransportError, "pyserial==3.5"):
                transport.open_serial("TEST-PORT")

    def test_explicit_open_forwards_unit_id_to_wire_requests(self):
        serial = FakeSerial([lambda request: request])
        with patch.dict(sys.modules, {"serial": types.SimpleNamespace(Serial=lambda **_: serial)}):
            client = transport.open_serial("TEST-PORT", unit_id=7)
        client.write_register(0x0100, 1)
        self.assertEqual(serial.writes, [frame(bytes.fromhex("07 06 01 00 00 01"))])
        client.close()

    def test_invalid_unit_does_not_import_or_open_pyserial(self):
        opened = []
        fake_module = types.SimpleNamespace(Serial=lambda **kwargs: opened.append(kwargs))
        for unit_id in (0, 248, True, 1.5):
            with self.subTest(unit_id=unit_id):
                with patch.dict(sys.modules, {"serial": fake_module}):
                    with self.assertRaises(ValueError):
                        transport.open_serial("TEST-PORT", unit_id=unit_id)
                with patch.dict(sys.modules, {"serial": None}):
                    with self.assertRaises(ValueError):
                        transport.open_serial("TEST-PORT", unit_id=unit_id)
        self.assertEqual(opened, [])


if __name__ == "__main__":
    unittest.main()
