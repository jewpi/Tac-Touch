"""Use fake USB inventory and serial endpoints to exercise shared admission."""

import hashlib
import tempfile
import time
import unittest
from dataclasses import replace
from pathlib import Path
from unittest.mock import patch

from core.application.firmware_upload import FirmwareImage, FirmwareUploadError
from core.application.runtime import ApplicationRuntime
from core.control import MockGripperAdapter
from core.gateway import Caller
from core.gateway.server import DESKTOP_CALLER
from core.sensor.motion_parser import EXPECTED_HEADER as LEGACY_HEADER
from .test_firmware_lifecycle import BOOT, LEGACY, PORT, RETURN, FakeSerial, FakeUploader, port
from .test_motion_connection import line, motion_row
from .test_motion_full_admission import DisconnectableMotionSerial
from .test_motion_v1 import HEADER, INITIAL, PRODUCT_IDENTITY


ADMIN = Caller("gui", "firmware-full-admin", frozenset({"admin", "observe"}))
MOVED = port(RETURN, location="3-1:1.0")
OTHER = port("/dev/ttyACM5", location="4-1:1.0", serial="different-nano")


class FirmwareFullInterlockTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        data = Path(directory.name)
        image_path = data / "sensor.bin"
        image_path.write_bytes(b"test firmware")
        image = FirmwareImage("nano33iot", "Arduino Nano 33 IoT", "1", "motion", image_path,
                              hashlib.sha256(b"test firmware").hexdigest())
        self.uploader = FakeUploader((image,))
        self.ports = [port(PORT)]
        self.serials = {}
        self.events = []
        self.lines = [PRODUCT_IDENTITY, HEADER, INITIAL]
        self.runtime = ApplicationRuntime(
            self.events.append, data_dir=data, ports=lambda: list(self.ports), motion_opener=self.open_serial,
            firmware_uploader=self.uploader, firmware_prepare=self.prepare, gripper_adapter=MockGripperAdapter(),
        )
        self.addCleanup(self.runtime.close)
        self.addCleanup(self.uploader.proceed.set)
        self.handlers = self.runtime.handlers()

    def prepare(self, target, _ports, _stopping):
        self.ports[:] = [port(BOOT, location=f"{target.location}:2.0", pid=0x0057, serial=None),
                         *(candidate for candidate in self.ports if candidate["path"] != target.port)]
        return BOOT

    def open_serial(self, path):
        connection = DisconnectableMotionSerial(self.lines)
        self.serials[path] = connection
        return connection

    def call(self, kind, body=None, *, request_id="full-start"):
        responses = []

        def reply(status, detail="", result=None):
            responses.append((status, detail, result))

        if kind == "diagnostic/request":
            self.handlers[kind](body, reply, ADMIN, request_id)
        else:
            self.handlers[kind](body or {}, reply, DESKTOP_CALLER)
        return responses[-1]

    def wait_for(self, condition):
        deadline = time.monotonic() + 1
        while time.monotonic() < deadline:
            self.runtime.poll()
            if condition():
                return
            time.sleep(0.002)
        self.fail("expected firmware/FULL state was not reached")

    def connect(self, path, device="motion", *, bypass_admission=False):
        body = {"role": "collector", "port": path, "device_key": device, "input_format": "motion"}
        if bypass_admission:
            self.runtime.devices.connect(body, lambda *_: None)
        else:
            status, detail, _ = self.call("device/connect", body)
            self.assertEqual(status, "applied", detail)
        connection = self.runtime.devices.connections[device]
        self.wait_for(lambda: connection.state == "connected" and connection.sensor_header is not None)
        return connection

    def install_profile(self, *devices, input_format="motion", channel_ids=(0, 1)):
        profile = {"schema_version": 1, "id": "fixture", "version": "1", "name": "Fixture", "input_format": input_format,
                   "coordinate_frame": "tip", "length_unit": "mm", "rotation_unit": "deg",
                   "sensors": [{"sensor_id": f"sensor{channel}", "channel_id": channel, "group": "left",
                                "row": 0, "col": channel, "x_sign": 1, "y_sign": 1,
                                "position": [0, 0, 0], "rotation": [0, 0, 0]} for channel in channel_ids]}
        status, detail, _ = self.call("profile/request", {"action": "save", "profile": profile})
        self.assertEqual(status, "applied", detail)
        for device in devices:
            status, detail, _ = self.call("profile/request", {"action": "apply", "device_key": device,
                                             "profile_id": "fixture", "version": "1", "gripper_id": "gripper0"})
            self.assertEqual(status, "applied", detail)

    def feed_legacy_motion(self, path, sequence):
        self.serials[path].chunks.append((line(motion_row(seq=sequence, ms=10 * sequence)) + "\n").encode("ascii"))

    def received(self, topic, source):
        return [event for event in self.events if event["topic"] == topic and event["source"] == source]

    def upload(self, path):
        options = self.call("firmware/options")[2]["options"]
        target = next(row for row in options if row["port"] == path)
        return self.call("firmware/upload", {"port": path, "target_id": target["target_id"]})

    def full(self, action, device="motion", *, request_id="full-start", **fields):
        return self.call("diagnostic/request", {"action": action, "device_key": device, **fields},
                         request_id=request_id)

    def full_commands(self, path):
        return [line for line in b"".join(self.serials[path].writes).splitlines() if line.startswith(b"FULL ")]

    def test_active_and_unrecovered_full_hold_moved_board_until_recovery(self):
        connection = self.connect(PORT)
        status, detail, job = self.full("start")
        self.assertEqual(status, "applied", detail)
        self.wait_for(lambda: self.full_commands(PORT))

        for path in (PORT, RETURN):
            with self.subTest(path=path):
                self.ports[:] = [port(PORT) if path == PORT else MOVED]
                status, detail, _ = self.upload(path)
                self.assertEqual(status, "rejected")
                self.assertIn("Motion FULL", detail)

        self.serials[PORT].unplugged.set()
        self.wait_for(lambda: connection.state == "disconnected")
        job_id = job["job_id"]
        self.assertEqual(self.full("status", job_id=job_id)[2]["state"], "unknown")
        status, detail, _ = self.upload(RETURN)
        self.assertEqual(status, "rejected")
        self.assertIn("Motion FULL", detail)
        self.assertEqual(self.uploader.calls, [])

        self.connect(RETURN, "recovery")
        status, detail, recovered = self.full("recover", "recovery", job_id=job_id, power_cycle_confirmed=True)
        self.assertEqual(status, "applied", detail)
        self.assertTrue(recovered["recovered"])
        self.assertEqual(self.full_commands(RETURN), [])
        self.call("device/disconnect", {"role": "collector", "device_key": "recovery"})
        status, detail, _ = self.upload(RETURN)
        self.assertEqual(status, "applied", detail)
        self.assertTrue(self.uploader.entered.wait(timeout=1))

    def test_upload_reservation_blocks_full_and_recovery_for_same_board(self):
        self.uploader.proceed.clear()
        status, detail, _ = self.upload(PORT)
        self.assertEqual(status, "applied", detail)
        self.assertTrue(self.uploader.entered.wait(timeout=1))
        self.ports.extend([MOVED, OTHER])

        for path in (BOOT, RETURN):
            with self.subTest(path=path):
                status, detail, _ = self.call("device/connect", {"role": "collector", "port": path,
                                              "device_key": "motion", "input_format": "motion"})
                self.assertEqual(status, "rejected")
                self.assertIn("펌웨어 작업", detail)
                self.assertNotIn(path, self.serials)

        # Simulate a link that escaped the connect guard to exercise FULL's own admission.
        self.connect(RETURN, bypass_admission=True)
        status, detail, _ = self.full("start")
        self.assertEqual(status, "rejected")
        self.assertIn("firmware upload", detail)
        status, detail, _ = self.full("recover", job_id="old-job", power_cycle_confirmed=True)
        self.assertEqual(status, "rejected")
        self.assertIn("firmware upload", detail)
        self.assertEqual(self.full_commands(RETURN), [])

        self.connect(OTHER["path"], "other")
        status, detail, _ = self.full("start", "other", request_id="different-board-full")
        self.assertEqual(status, "applied", detail)
        self.wait_for(lambda: self.full_commands(OTHER["path"]))

    def test_full_protection_is_rechecked_before_probe_and_connection_restore(self):
        self.connect(PORT)
        status, detail, _ = self.full("start")
        self.assertEqual(status, "applied", detail)
        self.ports[:] = [MOVED]
        target, = self.runtime.firmware.targets(self.runtime._firmware_device_for_port).values()
        with (patch.object(self.runtime.devices, "open_probe") as probe,
              patch.object(self.runtime.devices, "connect") as connect):
            for device_key in (None, "motion"):
                with self.subTest(device_key=device_key), self.assertRaisesRegex(FirmwareUploadError, "Motion FULL"):
                    self.runtime._open_firmware_receiver(replace(target, device_key=device_key), RETURN)
            probe.assert_not_called()
            connect.assert_not_called()

    def test_moved_board_keeps_open_source_and_operation_protections(self):
        self.runtime.devices.opener = lambda _: FakeSerial(LEGACY)
        status, detail, _ = self.call("device/connect", {"role": "collector", "port": PORT,
                                      "device_key": "legacy", "input_format": "csv"})
        self.assertEqual(status, "applied", detail)
        self.wait_for(lambda: self.received("sensor/frame", "sensor:legacy"))
        self.install_profile("legacy", input_format="csv", channel_ids=(0,))
        self.ports[:] = [MOVED]
        option, = self.call("firmware/options")[2]["options"]
        self.assertIsNone(option["device_key"])
        status, detail, _ = self.upload(RETURN)
        self.assertEqual(status, "rejected")
        self.assertIn("포트를 반환", detail)

        self.call("device/disconnect", {"role": "collector", "device_key": "legacy"})
        with patch.object(self.runtime.scenarios, "holder", side_effect=lambda source: source == "gripper:gripper0"):
            status, detail, _ = self.upload(RETURN)
        self.assertEqual(status, "rejected")
        self.assertIn("시나리오", detail)
        correction = {"gripper0": {"correction": {"source": "sensor:legacy"}}}
        with patch.object(self.runtime.control, "status", return_value=correction):
            status, detail, _ = self.upload(RETURN)
        self.assertEqual(status, "rejected")
        self.assertIn("보정", detail)
        status, detail, _ = self.upload(RETURN)
        self.assertEqual(status, "rejected")
        self.assertIn("수신 형식", detail)
        self.assertEqual(self.uploader.calls, [])

    def test_only_reserved_source_pauses_detection_and_correction_input_until_fresh_frame(self):
        self.lines = [",".join(LEGACY_HEADER), line(motion_row())]
        self.ports.append(OTHER)
        self.connect(PORT)
        self.connect(OTHER["path"], "other")
        self.install_profile("motion", "other")
        self.call("device/disconnect", {"role": "collector", "device_key": "motion"})
        self.events.clear()

        self.lines = [",".join(LEGACY_HEADER)]
        self.uploader.finish = lambda: self.ports.__setitem__(slice(None), [port(RETURN), OTHER])
        status, detail, _ = self.upload(PORT)
        self.assertEqual(status, "applied", detail)
        self.wait_for(lambda: RETURN in self.serials)
        self.assertEqual(self.call("firmware/status")[2]["reception"], "checking")

        other_results = len(self.received("detect/result", "detect:other"))
        self.feed_legacy_motion(OTHER["path"], 2)
        self.wait_for(lambda: len(self.received("detect/result", "detect:other")) > other_results)
        self.assertEqual(self.call("firmware/status")[2]["reception"], "checking")
        self.assertEqual(self.received("detect/result", "detect:motion"), [])
        status, detail, claim = self.call("control/request", {"action": "claim", "device_key": "gripper0"})
        self.assertEqual(status, "applied", detail)
        correction = {"action": "start", "device_key": "gripper0", "generation": claim["generation"],
                      "source": "sensor:motion", "policy": "hold_motion", "anchor_position": 500, "force": 20}
        status, detail, _ = self.call("control/correction", correction)
        self.assertEqual(status, "rejected")
        readiness = self.runtime.source_ready("sensor:motion")
        self.assertFalse(readiness["ready"])
        self.assertEqual(detail, readiness["detail"])

        with patch.object(self.runtime.control, "on_motion", wraps=self.runtime.control.on_motion) as on_motion:
            self.feed_legacy_motion(RETURN, 1)
            self.wait_for(lambda: self.call("firmware/status")[2]["reception"] == "confirmed")
            self.assertTrue(self.received("sensor/frame", "sensor:motion"))
            self.assertEqual(self.received("detect/result", "detect:motion"), [])
            self.assertNotIn("sensor:motion", [call.args[0] for call in on_motion.call_args_list])
            self.assertFalse(self.runtime.source_ready("sensor:motion")["ready"])

            self.feed_legacy_motion(RETURN, 2)
            self.wait_for(lambda: self.received("detect/result", "detect:motion"))
            self.assertIn("sensor:motion", [call.args[0] for call in on_motion.call_args_list])
            self.assertTrue(self.runtime.source_ready("sensor:motion")["ready"])

        status, detail, state = self.call("control/correction", correction)
        self.assertEqual(status, "applied", detail)
        self.assertEqual(state["correction"]["source"], "sensor:motion")

    def test_uno_test_layout_never_dispatches_full(self):
        self.ports[:] = [port(PORT, serial="test-uno", pid=0x0043)]
        fields = ("raw_dx", "raw_dy", "iqa", "status")
        channels = range(8)
        self.lines = [
            "#MOTION v=1 layout=uno_r3_demo layout_rev=1 algo=none algo_rev=0 status_v=1 channels=0,1,2,3,4,5,6,7",
            ",".join(["time_ms", "frame_seq", *(f"ch{ch}_{field}" for ch in channels for field in fields)]),
            ",".join(["1000,1", *("12,-3,81,7" for _ in channels)]),
        ]
        self.connect(PORT, "uno")
        status, detail, _ = self.full("start", "uno")
        self.assertEqual(status, "rejected")
        self.assertIn("Uno R3 test firmware", detail)
        self.assertEqual(self.full_commands(PORT), [])
        self.assertFalse(self.runtime.motion_full_jobs.interlocked(all_devices=True))
