"""Review regressions across sensor parsing, detection, policy and publication."""
import copy
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from core.application.runtime import ApplicationRuntime
from core.application.devices import Devices
from core.control import ControlError, ControlService, MockGripperAdapter
from core.gateway.server import Caller
from core.sensor.csv_parser import CsvParser
from core.sensor.motion_connection import frame_payload
from core.sensor.motion_parser import MotionParser, EXPECTED_HEADER, SENSOR_NAMES
from .test_motion_connection import motion_row, line
from .test_profiles import profile
from .test_devices import Conn, STREAM


class ReviewControlIntegrationTest(unittest.TestCase):
    def setUp(self):
        self.clock = 10.0
        self.events, self.forgot = [], []
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.time_patch = patch("core.application.runtime.now_us", side_effect=lambda: int(self.clock * 1e6))
        self.time_patch.start()
        self.addCleanup(self.time_patch.stop)
        self.adapter = MockGripperAdapter()
        self.runtime = ApplicationRuntime(self.events.append, lambda *key: self.forgot.append(key),
            data_dir=Path(self.tmp.name), gripper_adapter=self.adapter, mode="mock", ports=lambda: [],
            opener=lambda _: self.fail("hardware must not open"))
        self.addCleanup(self.runtime.close)
        self.runtime.control.clock = lambda: self.clock
        self.caller = Caller("gui", "review", frozenset({"observe", "edit", "drive"}))
        self.configure()

    def configure(self, fmt="csv", channels=4):
        value = profile(fmt)
        value["version"] = fmt + str(channels)
        template = value["sensors"][0]
        value["sensors"] = [{**copy.deepcopy(template), "sensor_id": "ch" + str(i), "channel_id": i,
            "x_sign": 1, "group": "left" if i < channels // 2 else "right", "col": i} for i in range(channels)]
        self.runtime.profiles.save(value)
        self.runtime.profiles.install({"device_key": "a", "profile_id": value["id"], "version": value["version"],
                                       "gripper_id": "gripper0"})
        self.runtime._rebuild_detectors()
        self.format, self.channels = fmt, channels
        self.link()
        self.frame(0)

    def link(self, state="connected", **values):
        self.runtime.emit("sensor/link", "sensor:a", {"state": state, "port": "mock:a",
            "channels": list(range(self.channels)), "profile_unknown": False,
            "missing_channels": [], "invalid_lines": 0, "lost": 0, "detail": None, **values})

    def frame(self, dx=40, statuses=None):
        self.clock += .01
        channels = [{"channel_id": i, "dx": dx, "dy": 0, "tip_dx": dx, "tip_dy": 0,
                     "read_ok": True, "suspect_fail": False, "status": statuses[i] if statuses else 1}
                    for i in range(self.channels)]
        self.runtime.emit("sensor/frame", "sensor:a", {"source_profile": self.format,
            "time_ms": round(self.clock * 1000), "channels": channels})

    def call(self, kind, **body):
        result = []
        self.runtime.handlers()[kind](body, lambda *r: result.append(r), self.caller)
        return result[-1]

    def start(self, **values):
        state = self.call("control/request", action="claim", device_key="gripper0")[2]
        return self.call("control/correction", action="start", device_key="gripper0", generation=state["generation"],
            source="sensor:a", anchor_position=500, force=20, **values)

    def test_sensor_detection_settle_one_step_per_onset_reassessment_and_stop(self):
        for _ in range(10):
            self.frame()
        self.assertEqual(self.adapter.commands, [])
        started = self.start()
        self.assertEqual(started[0], "applied")
        for _ in range(19):
            self.frame()
        self.assertEqual(self.adapter.commands, [])
        for _ in range(35):
            self.frame()
        self.assertEqual([c["position"] for c in self.adapter.commands], [499])
        # Fresh normal scans release the latched onset; a newly confirmed slip
        # can take the next step, instead of tightening every scan of one slip.
        for _ in range(6):
            self.frame(0)
        for _ in range(8):
            self.frame()
        self.assertEqual([c["position"] for c in self.adapter.commands], [499, 498])
        self.assertEqual(self.call("control/correction", action="stop", device_key="gripper0",
                                  generation=started[2]["generation"])[0], "applied")
        for _ in range(20):
            self.frame()
        self.assertEqual(len(self.adapter.commands), 2)

    def test_each_tip_needs_enough_valid_channels_and_csv_excluded_is_not_motion_overflow(self):
        self.configure("csv_v2", 6)
        self.frame(0, [257, 1, 1, 256, 256, 256])
        readiness = self.runtime.source_ready("sensor:a")
        self.assertEqual(readiness["valid_channels_by_tip"], {"left": 2, "right": 0})
        self.assertFalse(readiness["ready"])
        self.assertEqual(self.start()[0], "rejected")
        self.frame(0, [257, 1, 1, 256, 256, 1])
        readiness = self.runtime.source_ready("sensor:a")
        self.assertEqual(readiness["valid_channels_by_tip"], {"left": 2, "right": 1})
        self.assertTrue(readiness["ready"])
        self.assertEqual(self.start()[0], "applied")
        for _ in range(28):
            self.frame(40, [257, 1, 1, 256, 256, 1])
        self.assertEqual(len(self.adapter.commands), 1)  # excluded columns do not stall valid tips

    def test_motion_requires_explicit_policy_and_overflow_never_generates_a_command(self):
        self.configure("motion", 8)
        self.assertEqual(self.start()[0], "rejected")
        started = self.start(policy="hold_motion")
        self.assertEqual(started[0], "applied")
        parser = MotionParser()
        parser.parse(",".join(EXPECTED_HEADER), self.clock)
        for seq in range(1, 62):
            self.clock += .01
            row = motion_row(seq, seq * 10)
            row.update(overflow_count=8, left_overflow_count=4, right_overflow_count=4,
                       left_vector_count=0, right_vector_count=0)
            for name in SENSOR_NAMES:
                row[name + "_status"] = 8
            sample = parser.parse(line(row), self.clock)
            payload = frame_payload(sample)
            self.assertTrue(all(c["read_ok"] is False and c["motion_status"] == 8 for c in payload["channels"]))
            self.runtime.emit("sensor/frame", "sensor:a", payload)
            self.runtime._motion_sample("sensor:a", sample)
            if seq == 10:
                self.assertIsNotNone(self.runtime.control.status("gripper0")["correction"])
        self.assertEqual(self.adapter.commands, [])
        self.assertIsNone(self.runtime.control.status("gripper0")["correction"])
        self.assertFalse(self.runtime.source_ready("sensor:a")["ready"])
        frame = next(e for e in reversed(self.events) if e["topic"] == "sensor/frame")
        self.assertTrue(frame["payload"]["raw_motion"])

    def test_link_counters_keep_raw_link_events_without_full_app_snapshots(self):
        self.events.clear()
        for count in range(5):
            self.link(invalid_lines=count, lost=count)
        self.assertEqual(sum(e["topic"] == "app/state" for e in self.events), 0)
        self.assertEqual(sum(e["topic"] == "sensor/link" for e in self.events), 5)
        self.link("no_data", detail="input missing")
        self.assertEqual(sum(e["topic"] == "app/state" for e in self.events), 1)

    def test_forget_requires_disconnect_and_preserves_saved_configuration(self):
        saved = self.runtime.profiles.installations()
        self.assertEqual(self.call("device/forget", role="collector", device_key="a")[0], "rejected")
        self.link("disconnected")
        self.assertEqual(self.call("device/forget", role="collector", device_key="a")[0], "applied")
        self.assertEqual(self.runtime.snapshot()["devices"], [])
        self.assertEqual(self.runtime.profiles.installations(), saved)
        self.assertIn(("sensor/link", "sensor:a"), self.forgot)
        self.assertIn(("detect/result", "detect:a"), self.forgot)


class ReviewBoundaryTest(unittest.TestCase):
    def test_csv_excluded_bit_overrides_a_contradictory_valid_flag(self):
        parser = CsvParser()
        parser.feed("time_ms,ch0_dx,ch0_dy,ch0_frame_avg,ch0_shutter,ch0_iqa,ch0_status")
        self.assertIs(parser.feed("1,30,0,10,20,30,257")[1]["channels"][0]["read_ok"], False)

    def test_collector_keys_share_the_profile_64_character_limit(self):
        opened = []
        def opener(_):
            opened.append(True)
            return Conn(list(STREAM))
        devices = Devices(lambda *a: None, opener=opener)
        self.addCleanup(devices.close)
        result = []
        devices.connect({"role": "collector", "device_key": "a" * 64, "port": "mock:a"}, lambda *r: result.append(r))
        self.assertEqual(result[-1][0], "applied")
        devices.connect({"role": "collector", "device_key": "b" * 65, "port": "mock:b"}, lambda *r: result.append(r))
        self.assertEqual(result[-1][0], "rejected")
        self.assertEqual(len(opened), 1)

    def test_mock_reservation_recovery_validates_all_devices_before_releasing_any(self):
        adapter = MockGripperAdapter()
        control = ControlService(lambda *a: None, adapter, context="mock")
        control.register_device("second", MockGripperAdapter())
        expected = {}
        for name in ("gripper0", "second"):
            control.reserve(name, "scenario:run")
            control.unreserve(name, "scenario:run", confirmed=False)
            expected[name] = {"actor": "scenario:run", "generation": control.status(name)["generation"]}
        stale = copy.deepcopy(expected)
        stale["second"]["generation"] -= 1
        with self.assertRaises(ControlError):
            control.recover_reservations(stale)
        self.assertTrue(all(control.status(name)["reserved_by"] for name in expected))
        result = control.recover_reservations(expected)
        self.assertTrue(all(state["fault"] is None and state["reserved_by"] is None for state in result.values()))
        self.assertEqual(adapter.commands, [])


if __name__ == "__main__":
    unittest.main()
