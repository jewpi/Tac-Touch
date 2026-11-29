"""Service integration without a GUI, hardware or listening network socket."""

import tempfile
import copy
import json
import os
import threading
import time
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from core.application.__main__ import compose, demo_lines
from core.application.runtime import ApplicationRuntime
from core.application.workspace import validate_workspace
from core.control import MockGripperAdapter
from core.gateway.server import Caller, DESKTOP_MCP_OPERATE, Gateway
from core.launcher.processes import ProcessError
from .test_profiles import profile


class ApplicationTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.sent = []
        self.runtime = ApplicationRuntime(self.sent.append, data_dir=Path(self.tmp.name),
                                          ports=lambda: [], opener=lambda port: self.fail("hardware must not open"))
        self.runtime.start()

    def tearDown(self):
        self.runtime.close()
        self.tmp.cleanup()

    def call(self, kind, **body):
        results = []
        done = threading.Event()
        def reply(status, detail="", result=None):
            results.append((status, detail, result))
            if status != "accepted":
                done.set()
        self.runtime.handlers()[kind](body, reply, Caller("gui", "test-gui", frozenset({"observe", "edit", "policy", "drive"})))
        self.assertTrue(done.wait(2), "request did not finish")
        self.runtime.poll()
        return results[-1]

    def link(self, key="a", state="connected", channels=(0,)):
        self.runtime.emit("sensor/link", f"sensor:{key}", {"state": state, "port": f"mock:{key}",
                          "channels": list(channels), "profile_unknown": False, "invalid_lines": 0, "lost": 0, "detail": None}, 100)

    def frame(self, key="a", *, input_format="csv", t=200, dx=2, tip=100):
        self.runtime.emit("sensor/frame", f"sensor:{key}", {"source_profile": input_format, "time_ms": 10,
                          "channels": [{"channel_id": 0, "dx": dx, "dy": 3, "tip_dx": tip, "tip_dy": 200,
                                        "read_ok": True, "suspect_fail": False}]}, t, 10)

    def install(self, key="a", format="csv"):
        value = profile(format)
        self.assertEqual(self.call("profile/request", action="save", profile=value)[0], "applied")
        self.link(key)
        self.frame(key, input_format=format)
        result = self.call("profile/request", action="apply", profile_id="tip-a", version="1.0", device_key=key)
        self.assertEqual(result[0], "applied", result)

    def test_limited_mcp_can_only_observe_existing_ros_driver(self):
        reply = lambda *args: None
        with patch.object(self.runtime.ros, 'request') as request:
            self.runtime._ros_request({'action': 'observe_discovered'}, reply, DESKTOP_MCP_OPERATE)
            request.assert_called_once()
            request.reset_mock()
            for action in ('connect', 'start', 'disconnect', 'save'):
                self.runtime._ros_request({'action': action}, reply, DESKTOP_MCP_OPERATE)
            request.assert_not_called()
            fake = Caller('mcp', 'desktop-mcp-operations', frozenset({'observe', 'edit'}))
            self.runtime._ros_request({'action': 'observe_discovered'}, reply, fake)
            request.assert_not_called()

    def test_mcp_approval_does_not_follow_a_reconnected_sensor(self):
        self.link()
        operations = [
            ("device/disconnect", {"role": "collector", "device_key": "a"}),
            ("profile/request", {"action": "unapply", "device_key": "a"}),
        ]
        bindings = [self.runtime.mcp_action_binding(kind, body) for kind, body in operations]
        self.link(state="connecting")
        self.link()
        for (kind, body), binding in zip(operations, bindings):
            answers = []
            self.runtime.run_mcp_action(kind, body, True, binding,
                                        lambda: self.fail("stale approval dispatched"),
                                        lambda *reply: answers.append(reply))
            self.assertEqual(answers[0][2]["code"], "APPROVAL_TARGET_CHANGED")

    def test_ros_opt_in_allows_only_unscoped_registered_mcp(self):
        reply = lambda *args: None
        self.runtime.allow_mcp_ros = True
        trusted = Caller('mcp', 'mcp-ros-test', frozenset({'observe', 'edit', 'drive'}))
        scoped = Caller('mcp', 'scoped-test', frozenset({'edit'}), targets=frozenset({'gripper:gripper0'}))
        with patch.object(self.runtime.ros, 'request') as request:
            self.runtime._ros_request({'action': 'save', 'config': {'gripper_driver': 'ag95'}}, reply, trusted)
            request.assert_called_once()
            request.reset_mock()
            for caller in (DESKTOP_MCP_OPERATE, scoped, Caller('mcp', 'dev-open', frozenset({'edit'}))):
                self.runtime._ros_request({'action': 'save'}, reply, caller)
            self.runtime._ros_request({'action': 'future_action'}, reply, trusted)
            request.assert_not_called()

    def test_profile_normalization_once_and_device_independent(self):
        self.install("a")
        self.install("b")
        self.frame("a")
        normalized = [m for m in self.sent if m["topic"] == "sensor/frame"][-1]
        self.assertEqual(normalized["payload"]["channels"][0]["tip_dx"], -2)
        detector_b = self.runtime._detectors["sensor:b"]
        self.link("a", "disconnected")
        self.assertIs(self.runtime._detectors["sensor:b"], detector_b)
        self.assertEqual(self.runtime.snapshot()["devices"][1]["state"], "connected")

    def test_link_keeps_requested_input_format_without_a_frame(self):
        link = {"state": "connecting", "port": "mock:a", "channels": [], "profile_unknown": True,
                "invalid_lines": 0, "lost": 0, "detail": None}
        self.runtime.emit("sensor/link", "sensor:a", {**link, "input_format": "motion"}, 100)
        self.runtime.emit("sensor/link", "sensor:a", {**link, "state": "disconnected"}, 101)
        self.assertEqual(self.runtime.snapshot()["devices"][0]["input_format"], "motion")

    def test_unconfigured_csv_emits_null_tip_axes(self):
        self.runtime.emit("sensor/frame", "sensor:a", {"source_profile": "csv", "time_ms": 10,
                          "channels": [{"channel_id": 0, "dx": 2, "dy": -3, "read_ok": None,
                                        "suspect_fail": False, "frame_avg": 130, "shutter": 30, "iqa": 70}]}, 200, 10)
        payload = [m["payload"] for m in self.sent if m["topic"] == "sensor/frame"][-1]
        self.assertEqual(payload["normalization_status"], "unconfigured")
        channel = payload["channels"][0]
        self.assertEqual((channel["dx"], channel["dy"], channel["tip_dx"], channel["tip_dy"]), (2, -3, None, None))

    def test_motion_tip_is_not_rotated_again(self):
        self.install(format="motion")
        self.frame(input_format="motion", tip=2048, dx=-2048)
        frame = [m for m in self.sent if m["topic"] == "sensor/frame"][-1]
        self.assertEqual(frame["payload"]["channels"][0]["tip_dx"], 2048)

    def test_wrong_profile_and_apply_during_record_preserve_old_mapping(self):
        self.install()
        before = self.runtime.profiles.installations()
        changed = profile()
        changed["version"] = "2"
        changed["sensors"][0]["channel_id"] = 9
        self.call("profile/request", action="save", profile=changed)
        self.assertEqual(self.call("profile/request", action="apply", profile_id="tip-a", version="2", device_key="a")[0], "rejected")
        self.assertEqual(self.runtime.profiles.installations(), before)
        self.call("record/request", action="start")
        self.assertEqual(self.call("profile/request", action="apply", profile_id="tip-a", version="1.0", device_key="a")[0], "rejected")
        self.call("record/request", action="stop")

    def test_unapply_preserves_saved_version_and_other_installations(self):
        self.install("a")
        self.install("b")
        self.call("record/request", action="start")
        self.assertEqual(self.call("profile/request", action="unapply", device_key="a")[0], "rejected")
        self.call("record/request", action="stop")
        self.assertEqual(self.call("profile/request", action="unapply", device_key="a")[0], "applied")
        self.assertEqual([i["device_key"] for i in self.runtime.profiles.installations()], ["b"])
        self.assertEqual(self.runtime.profiles.get("tip-a", "1.0"), profile())
        self.assertNotIn("sensor:a", self.runtime._detectors)
        self.assertIn("sensor:b", self.runtime._detectors)

    def test_profile_changes_cannot_race_recording_file_preparation(self):
        self.install()
        entered, proceed, finished = threading.Event(), threading.Event(), threading.Event()
        start = self.runtime.recording.start
        def prepare(snapshot):
            entered.set()
            if not proceed.wait(2):
                raise ValueError("test preparation timeout")
            return start(snapshot)
        def reply(status, detail="", result=None):
            if status != "accepted":
                finished.set()
        with patch.object(self.runtime.recording, "start", side_effect=prepare):
            self.runtime.handlers()["record/request"]({"action": "start"}, reply)
            try:
                self.assertTrue(entered.wait(1))
                self.assertFalse(self.runtime.recording.state()["active"])
                self.assertEqual(self.call("profile/request", action="unapply", device_key="a")[0], "rejected")
                self.assertEqual(self.call("profile/request", action="apply", profile_id="tip-a", version="1.0", device_key="a")[0], "rejected")
            finally:
                proceed.set()
            self.assertTrue(finished.wait(1))
        self.call("record/request", action="stop")

    def test_ros_cleanup_failure_still_finalizes_active_recording(self):
        self.call("record/request", action="start")
        identity = self.runtime.recording.state()["recording_id"]
        with patch.object(self.runtime.ros, "close", side_effect=ProcessError("ROS shutdown incomplete")):
            with self.assertRaisesRegex(ProcessError, "ROS shutdown incomplete"):
                self.runtime.close()
        metadata = json.loads((Path(self.tmp.name) / "recordings" / identity / "session.json").read_text())
        self.assertTrue(metadata["complete"])

    def test_original_events_recorded_before_gui_coalescing(self):
        gateway = Gateway(self.runtime.session)
        self.runtime._publish = gateway.publish
        identity = self.call("record/request", action="start")[2]["recording_id"]
        for i in range(30):
            self.frame(t=1000 + i)
        self.call("record/request", action="stop")
        page = self.call("record/request", action="get", recording_id=identity)[2]
        frames = [m for m in page["events"] if m["topic"] == "sensor/frame"]
        self.assertEqual(len(frames), 30)
        self.assertEqual([m["t_host_us"] for m in frames], list(range(1000, 1030)))
        self.assertEqual(len([key for key in gateway._latest if key[0] == "sensor/frame"]), 1)

    def test_automatic_recording_start_failure_reports_error_without_blocking_launch(self):
        launched = threading.Event()
        run = SimpleNamespace(run_id="test-run", state="starting", saved_scenario=None,
                              spec=SimpleNamespace(scenario_id="hold-v1"))
        with patch("core.recording.service.atomic_json", side_effect=OSError("synthetic disk error")):
            self.runtime.prepare_scenario_recording(run, launched.set)
            self.runtime.poll()
            self.assertTrue(launched.wait(2))
        self.runtime.poll()
        self.assertFalse(self.runtime.recording.state()["active"])
        self.assertTrue(any(message["topic"] == "app/error" and "synthetic disk error" in message["payload"]["detail"]
                            for message in self.sent))
        self.assertEqual(self.call("record/request", action="start")[0], "applied")

    def test_auto_recording_rejects_manual_stop_and_drains_terminal_boundary_under_ingestion(self):
        run = {"run_id": "test-run", "scenario_id": "hold-v1", "display_name": "Hold"}
        identity = self.runtime.recording.start(self.runtime.snapshot(), scenario_run=run)["recording_id"]
        self.assertEqual(self.call("record/request", action="stop")[0], "rejected")

        def queue_events(first, last):
            for i in range(first, last):
                self.runtime._pending_events.put_nowait(("test/marker", "core", {"index": i}, i, None, None))

        queue_events(0, 250)
        self.runtime.finish_scenario_recording(run["run_id"], "cancelled")
        self.runtime.poll()
        self.assertTrue(self.runtime.recording.state()["active"])
        queue_events(250, 500)
        self.runtime.poll()
        self.assertFalse(self.runtime._pending_events.empty())
        closed = self.call("record/request", action="status")[2]
        self.assertFalse(closed["active"])
        self.assertEqual(closed["scenario_runs"], [{**run, "state": "cancelled"}])
        events = self.runtime.recording.get(identity)["events"]
        indices = [event["payload"]["index"] for event in events if event["topic"] == "test/marker"]
        self.assertEqual(indices[:250], list(range(250)))

    def test_recording_lifecycle_does_not_wait_for_history_search(self):
        closed = self.call("record/request", action="start")[2]["recording_id"]
        self.call("record/request", action="stop")
        entered, resume, finished = threading.Event(), threading.Event(), threading.Event()
        search = self.runtime.recording.search

        def blocked_search(*args, **kwargs):
            entered.set()
            if not resume.wait(5):
                raise ValueError("test search timeout")
            return search(*args, **kwargs)

        def reply(status, *_):
            if status != "accepted":
                finished.set()

        with patch.object(self.runtime.recording, "search", side_effect=blocked_search):
            self.runtime.handlers()["record/request"]({"action": "search", "recording_id": closed}, reply)
            try:
                self.assertTrue(entered.wait(2))
                self.assertEqual(self.call("record/request", action="start")[0], "applied")
                self.assertEqual(self.call("record/request", action="stop")[0], "applied")
                self.assertFalse(finished.is_set())
            finally:
                resume.set()
            self.assertTrue(finished.wait(2))

    def test_workspace_and_profiles_survive_runtime_restart(self):
        workspace = {"mechanisms": [{"id": "g0", "name": "test", "model": "AG-160-95", "links": [], "control": {"state": "none", "port": None}}], "groups": []}
        self.call("app/workspace", action="save", workspace=workspace)
        self.call("profile/request", action="save", profile=profile())
        restored = ApplicationRuntime(lambda message: None, data_dir=Path(self.tmp.name))
        try:
            self.assertEqual(restored.snapshot()["workspace"], workspace)
            self.assertEqual(restored.snapshot()["profiles"], [profile()])
            self.assertEqual(restored.snapshot()["devices"], [])  # no auto-opening remembered hardware
            self.assertEqual(restored.snapshot()["recording_dir"], str((Path(self.tmp.name) / "recordings").resolve()))
        finally:
            restored.close()

    def test_relative_data_dir_reports_absolute_recording_dir(self):
        # The GUI opens this folder only by an absolute path (open-folder, load-recording defaultPath).
        cwd = os.getcwd()
        os.chdir(self.tmp.name)
        try:
            relative = ApplicationRuntime(lambda message: None, data_dir=Path("data"))
            try:
                recording_dir = Path(relative.snapshot()["recording_dir"])
            finally:
                relative.close()
        finally:
            os.chdir(cwd)
        self.assertTrue(recording_dir.is_absolute())
        self.assertEqual(recording_dir, (Path(self.tmp.name) / "data" / "recordings").resolve())

    def test_workspace_rejects_malformed_mount_and_preserves_previous_file(self):
        mechanism = {"id": "g", "name": "gripper", "model": "AG-160-95", "links": ["finger"]}
        group = {"id": "s", "name": "sensor", "board": "a", "rows": 1, "cols": 1, "channels": [0],
                 "kinds": {}, "mechanismId": "g", "link": "finger"}
        valid = {"mechanisms": [mechanism], "groups": [group]}
        self.assertEqual(self.call("app/workspace", action="save", workspace=valid)[0], "applied")
        previous = self.runtime.snapshot()["workspace"]
        invalid = copy.deepcopy(valid)
        invalid["groups"][0]["mount"] = {}
        self.assertEqual(self.call("app/workspace", action="save", workspace=invalid)[0], "rejected")
        self.assertEqual(self.runtime.snapshot()["workspace"], previous)
        invalid = copy.deepcopy(valid)
        invalid["mechanisms"][0]["parent"] = {"id": "g", "link": "finger"}
        with self.assertRaises(ValueError):
            validate_workspace(invalid)

    def test_workspace_restores_independent_my_ros_sources_and_rejects_invalid_assignments(self):
        sources = {"joint1": "robot:nova2", "my_AG_160_95_2x2_gripper_finger1_joint": "gripper:ag95"}
        mechanism = {"id": "my0", "name": "roboworld", "model": "my:roboworld", "links": [], "myFeedbackSources": sources}
        workspace = {"mechanisms": [mechanism], "groups": []}
        self.assertEqual(self.call("app/workspace", action="save", workspace=workspace)[0], "applied")
        restored = ApplicationRuntime(lambda message: None, data_dir=Path(self.tmp.name))
        try:
            self.assertEqual(restored.snapshot()["workspace"]["mechanisms"][0]["myFeedbackSources"], sources)
        finally:
            restored.close()
        invalid_sources = (None, [], {"joint 1": "robot:nova2"}, {"joint1": "sensor:mcu0"},
                           {"joint1": "robot:nova2", "another_joint1": "robot:nova2"})
        for invalid in invalid_sources:
            with self.subTest(sources=invalid):
                candidate = {"mechanisms": [{**mechanism, "myFeedbackSources": invalid}], "groups": []}
                self.assertEqual(self.call("app/workspace", action="save", workspace=candidate)[0], "rejected")
        with self.assertRaisesRegex(ValueError, "myFeedbackSources"):
            validate_workspace({"mechanisms": [{**mechanism, "model": "Nova 2"}], "groups": []})
        self.assertEqual(self.runtime.snapshot()["workspace"]["mechanisms"][0]["myFeedbackSources"], sources)

    def test_live_unconfigured_control_does_not_report_fake_success(self):
        self.assertEqual(self.call("control/request", action="move", position=500, force=20)[0], "rejected")
        self.assertEqual(self.call("config/request", action="apply", values={})[0], "rejected")

    def test_standalone_mock_requires_manager_and_cannot_open_hardware(self):
        with tempfile.TemporaryDirectory() as tmp:
            runtime, gateway, source = compose(data_dir=Path(tmp), source_lines=demo_lines(), demo=True)
            try:
                source.tick()
                self.assertTrue(runtime.source_ready("sensor:demo")["ready"])
                outcomes = []
                caller = Caller("gui", "test-gui", frozenset({"observe", "edit", "drive"}))
                gateway._handlers["device/connect"]({"role": "collector", "port": "/dev/ttyUSB0", "device_key": "actual"},
                    lambda status, *rest: outcomes.append(status), caller)
                self.assertEqual(outcomes, ["rejected"])
                # The listed replay port names the only device_key it accepts; the GUI's default name is refused.
                listed = []
                gateway._handlers["device/ports"]({}, lambda status, detail, result=None: listed.append(result), caller)
                port = listed[0][0]
                self.assertEqual(port["device_key"], "demo")
                for key, expected in (("mcu0", ["rejected"]), (port["device_key"], ["accepted", "applied"])):
                    outcomes = []
                    gateway._handlers["device/connect"]({"role": "collector", "port": port["path"], "device_key": key},
                        lambda status, *rest: outcomes.append(status), caller)
                    self.assertEqual(outcomes, expected)
                runtime.handlers()["scenario/request"]({"action": "start", "scenario_id": "hold-v1",
                    "args": {}, "devices": {"gripper": "gripper:gripper0"}, "context": "mock"},
                    lambda status, *rest: outcomes.append(status), caller)
                self.assertEqual(outcomes[-1], "rejected")
                self.assertFalse(runtime.scenarios.active())
            finally:
                runtime.close()

    def test_demo_restart_preserves_saved_installation_mount(self):
        with tempfile.TemporaryDirectory() as tmp:
            runtime, _, _ = compose(data_dir=Path(tmp), mode="replay", source_lines=demo_lines(), demo=True)
            installation = {"device_key": "demo", "profile_id": "demo-tip", "version": "1",
                            "mechanism_id": "gripper", "mount": {"link": "finger", "position": [12, 3, 4], "rotation": [0, 0, 90]}}
            try:
                saved = runtime.profiles.install(installation)
            finally:
                runtime.close()
            restored, _, _ = compose(data_dir=Path(tmp), mode="replay", source_lines=demo_lines(), demo=True)
            try:
                self.assertEqual(restored.profiles.installations(), [{**saved, "gripper_id": "gripper0"}])
            finally:
                restored.close()

    def test_profile_start_boundary_is_not_retroactively_ready(self):
        self.link()
        self.frame()
        self.assertFalse(self.runtime.source_ready("sensor:a")["ready"])
        self.runtime.control.register_device("mock", MockGripperAdapter())
        owned = self.runtime.control.claim("mock", "test")
        with self.assertRaises(ValueError):
            self.runtime.control.start_correction("mock", "test", owned["generation"],
                {"source": "sensor:a", "anchor_position": 500, "force": 20})
