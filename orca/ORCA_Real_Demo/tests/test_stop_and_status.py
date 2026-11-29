"""Windows STOP and live status regressions without hardware access."""

import contextlib
import io
import os
from pathlib import Path
import subprocess
import sys
import tempfile
from threading import RLock
from types import SimpleNamespace
import unittest
from unittest import mock

from adaptive_demo import BufferedTelemetry, replace_live_status, save
from exhibit import HAND
from exhibit_gui_backend import _object

sys.path.insert(0, str(HAND))
import control
import home_control
import manual_endpoint_ui


class SplitFingerFeedbackTests(unittest.TestCase):
    def test_reads_live_ram_and_reuses_mode_only_with_confirmed_torque(self):
        from ORCA_HOME_ALIGNED.smooth_control.parallel_sample_health import SplitFingerHealthRead

        clock = [10.0]
        sdk = SimpleNamespace(COMM_SUCCESS=0, routes={2: "bus"}, _read_gate=RLock(), clock=lambda: clock[0])
        port = SimpleNamespace(sdk=sdk, abort=mock.Mock(side_effect=RuntimeError("incomplete compact read")))
        source = SimpleNamespace(port=port, packet=object(), ids={2})
        events, readers = [], {}

        def reader(_port, _packet, address, length):
            payload = bytearray(length)
            child = SimpleNamespace(data_dict={2: payload})
            block = SimpleNamespace(address=address, length=length, children={"bus": child}, addParam=mock.Mock(return_value=True),
                                    isAvailable=lambda mid, addr, size: mid == 2 and address <= addr <= address + length - size,
                                    getData=lambda _mid, addr, size: int.from_bytes(payload[addr-address:addr-address+size], "little"))
            block.txRxPacket = mock.Mock(side_effect=lambda: events.append(address) or 0)
            readers[address] = block, payload
            return block

        joined = SplitFingerHealthRead(source, reader)
        mode, config = readers[10]
        ram, telemetry = readers[60]
        config[1] = 5
        telemetry[64 - 60] = 1
        telemetry[132 - 60] = 42
        self.assertFalse(joined.isAvailable(2, 132, 4))
        self.assertEqual(joined.txRxPacket(), 0)
        self.assertEqual(events, [10, 60])
        self.assertEqual(joined.getData(2, 11, 1), 5)
        self.assertEqual(joined.getData(2, 132, 4), 42)
        self.assertFalse(joined.isAvailable(2, 12, 1))
        clock[0] += .02
        telemetry[132 - 60] = 44
        self.assertEqual(joined.txRxPacket(), 0)
        self.assertEqual(events[-1:], [60])
        self.assertEqual(joined.getData(2, 132, 4), 44)
        clock[0] += .081
        self.assertEqual(joined.txRxPacket(), 0)
        self.assertEqual(events[-2:], [10, 60])
        telemetry[0] = 1
        self.assertEqual(joined.txRxPacket(), 0)
        self.assertEqual(events[-2:], [60, 10])
        self.assertIsNone(joined.mode_started)
        ram.txRxPacket.side_effect = RuntimeError("RX failed")
        with self.assertRaisesRegex(RuntimeError, "RX failed"):
            joined.txRxPacket()
        self.assertFalse(joined.isAvailable(2, 11, 1))
        self.assertFalse(joined.isAvailable(2, 132, 4))
        ram.txRxPacket.side_effect = None
        ram.txRxPacket.return_value = 0
        telemetry.pop()
        with self.assertRaisesRegex(RuntimeError, "incomplete compact read"):
            joined.txRxPacket()
        self.assertFalse(joined.valid)
        telemetry.append(0)
        config[1] = 4
        telemetry[132 - 60] = 63
        self.assertEqual(joined.txRxPacket(), 0)
        self.assertEqual(joined.getData(2, 11, 1), 4)
        self.assertEqual(joined.getData(2, 132, 4), 63)
        mode.addParam.assert_called_once_with(2)
        ram.addParam.assert_called_once_with(2)


class BufferedTelemetryTests(unittest.TestCase):
    def test_controller_flush_and_close_leave_final_drain_to_telemetry(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "samples.jsonl"
            trace = path.with_name("trace.jsonl")
            telemetry = BufferedTelemetry()
            original = path.open("x", encoding="utf-8")
            stream = telemetry.buffer_samples(original)
            stream.write('{"position": 1}\n')
            stream.flush()
            stream.close()
            self.assertFalse(original.closed)
            telemetry.append(trace, {"goal": 2})
            telemetry.append(trace, {"goal": 3})
            telemetry.close()
            self.assertTrue(original.closed)
            self.assertEqual(path.read_text(encoding="utf-8").splitlines(), ['{"position": 1}'])
            self.assertEqual(trace.read_text(encoding="utf-8").splitlines(), ['{"goal": 2}', '{"goal": 3}'])
            telemetry.close()


class ReaderPortTests(unittest.TestCase):
    def test_reader_resolves_usb_identity_to_current_com_port(self):
        import dynamixel_sdk
        from serial.tools import list_ports

        settings = {"bus_routing": {"COM5": {"adapter_serial": "test-adapter"}}}
        events = mock.Mock()
        reader = manual_endpoint_ui.Reader(settings, Path("unused"), events)

        def check_mapping(sdk):
            self.assertEqual([p.device for p in list_ports.comports()], ["COM5"])
            sdk.PortHandler("COM5")

        with (mock.patch.object(list_ports, "comports", return_value=[
                  SimpleNamespace(device="COM3", serial_number="test-adapter")]),
              mock.patch.object(dynamixel_sdk, "PortHandler") as port,
              mock.patch.object(control, "session_lock", side_effect=contextlib.nullcontext),
              mock.patch.object(reader, "read_locked", side_effect=check_mapping) as read):
            reader.run()

        read.assert_called_once_with(dynamixel_sdk)
        port.assert_called_once_with("COM3")
        events.put.assert_called_once_with(("closed", None))


@unittest.skipUnless(sys.platform == "win32", "Windows session lock and file sharing")
class StopTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.marker = self.root / "active_session.json"
        self.stop = self.root / "STOP"
        self.settings = {"bus_routing": {}}
        home_control.save(self.root / "settings.json", self.settings)
        self.enterContext(mock.patch.object(home_control, "ROOT", self.root))
        self.enterContext(mock.patch.object(control, "ROOT", self.root))
        self.ports = self.enterContext(mock.patch.object(home_control, "port_aliases"))
        self.rows = [{"motor_id": i, "torque_enable": 0} for i in sorted(control.IDS)]
        self.bus = self.enterContext(mock.patch.object(control, "inspect_bus", return_value=(self.rows, [])))

    @contextlib.contextmanager
    def controller(self, *, marker_pid=None):
        code = """
import os, sys, time
from pathlib import Path
sys.path.insert(0, sys.argv[1])
import control
control.ROOT = Path(sys.argv[2])
with control.session_lock():
    control.save_json(control.ROOT / 'active_session.json',
                      dict(pid=int(sys.argv[3]) or os.getpid(), stop_file=str(control.ROOT / 'STOP')))
    print('ready', flush=True)
    time.sleep(10)
"""
        with subprocess.Popen(
            [str(Path(sys.base_prefix) / "python.exe"), "-B", "-c", code,
             str(HAND), str(self.root), str(marker_pid or 0)],
            stdout=subprocess.PIPE, text=True,
        ) as process:
            try:
                self.assertEqual(process.stdout.readline().strip(), "ready")
                yield
            finally:
                process.terminate()
                process.wait(timeout=5)

    def off(self):
        output = io.StringIO()
        with (mock.patch.object(sys, "argv", ["home_control.py", "off"]),
              contextlib.redirect_stdout(output), contextlib.redirect_stderr(output)):
            status = home_control.main()
        return status, output.getvalue()

    def test_live_owner_receives_stop_without_opening_ports(self):
        with self.controller():
            status, output = self.off()
            self.assertTrue(self.stop.is_file())
        self.assertEqual(status, 0)
        self.assertIn("STOP requested", output)
        self.assertNotIn('"all17_off_confirmed": true', output)
        self.ports.assert_not_called()
        self.bus.assert_not_called()

    def test_forcibly_ended_owner_uses_direct_off_under_lock(self):
        with self.controller():
            self.assertTrue(self.marker.is_file())

        def inspect(settings, *, release):
            with self.assertRaises(control.SessionBusy):
                with control.session_lock():
                    self.fail("Direct OFF must hold the session lock")
            return self.rows, []

        self.bus.side_effect = inspect
        status, output = self.off()
        self.assertEqual(status, 0)
        self.assertIn('"all17_off_confirmed": true', output)
        self.assertFalse(self.stop.exists())
        self.assertFalse(self.marker.exists())
        self.ports.assert_called_once_with({}, allow_missing=True)
        self.bus.assert_called_once_with(self.settings, release=True)

    def test_marker_pid_different_from_lock_owner_does_not_receive_stop(self):
        with self.controller(marker_pid=os.getpid()):
            status, output = self.off()
            self.assertFalse(self.stop.exists())
        self.assertEqual(status, 1)
        self.assertIn("OFF unconfirmed", output)
        self.ports.assert_not_called()
        self.bus.assert_not_called()

    def test_partial_readback_fails_direct_off_confirmation(self):
        self.rows.pop()
        status, output = self.off()
        self.assertEqual(status, 1)
        self.assertIn('"all17_off_confirmed": false', output)


@unittest.skipUnless(sys.platform == "win32", "Windows file sharing")
class LiveStatusTests(unittest.TestCase):
    def test_reader_conflict_keeps_last_frame_and_next_update_succeeds(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "live_status.json"
            save(path, {"frame": 1}, replace=replace_live_status)
            with path.open("r"):
                save(path, {"frame": 2}, replace=replace_live_status)
                self.assertEqual(_object(path), {"frame": 1})
            save(path, {"frame": 3}, replace=replace_live_status)
            self.assertEqual(_object(path), {"frame": 3})

    def test_readonly_destination_permission_error_propagates(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "live_status.json"
            save(path, {"frame": 1}, replace=replace_live_status)
            path.chmod(0o444)
            try:
                with self.assertRaises(PermissionError):
                    save(path, {"frame": 2}, replace=replace_live_status)
            finally:
                path.chmod(0o666)
