"""Existing GUI sensor assignments drive correction, with no product profile or hardware."""
import copy
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from core.application.firmware_upload import GIGA_BOARD
from core.application.runtime import ApplicationRuntime
from core.control import ControlLimits, MockGripperAdapter
from core.control.hold_policy import MotionSample
from core.gateway import Caller


def workspace():
    return {"mechanisms": [{"id": "mech2", "name": "gripper0", "model": "AG-160-95", "links": []}],
            "groups": [{"id": name, "name": name, "board": "mcu0", "rows": 2, "cols": 2,
                        "channels": list(channels), "kinds": {str(c): "shear" for c in channels},
                        "mechanismId": "mech2", "link": link,
                        "mount": {"link": link, "face": "-X", "position": [0, 0, 0], "rotation": [180, -90, 0]}}
                       for name, channels, link in (("S1", range(4), "finger1"), ("S2", range(4, 8), "finger2"))]}


class FakeLiveAdapter(MockGripperAdapter):
    is_live = True
    def observation(self): return {"actual_position_raw": 500, "grip_state": 2, "init_state": 1}


class WorkspaceCorrectionTest(unittest.TestCase):
    def setUp(self):
        self.clock = 10.0
        timer = patch("core.application.runtime.now_us", side_effect=lambda: int(self.clock * 1e6))
        timer.start(); self.addCleanup(timer.stop)
        self.caller = Caller("gui", "test-gui", frozenset({"observe", "edit", "drive"}))

    def create(self, mode="mock"):
        temporary = tempfile.TemporaryDirectory(); self.addCleanup(temporary.cleanup)
        self.directory = Path(temporary.name)
        self.adapter = FakeLiveAdapter() if mode == "live" else MockGripperAdapter()
        self.events = []
        self.runtime = ApplicationRuntime(self.events.append, data_dir=self.directory, mode=mode,
            gripper_adapter=self.adapter, ports=lambda: [], opener=lambda _: self.fail("No serial device may open"))
        self.addCleanup(self.runtime.close)
        self.runtime.control.clock = lambda: self.clock
        if mode == "live":
            self.runtime.control._devices["gripper0"].limits = ControlLimits(300, 1000, 20, 100, True)
        self.assertEqual(self.call("app/workspace", {"action": "save", "workspace": workspace()})[0], "applied")
        self.runtime.devices.connections["mcu0"] = SimpleNamespace(hold_compatible=True, port=None,
            state="connected", requested_format="motion", close=lambda: None, poll=lambda: 0)
        self.link("connecting"); self.link("connected")
        self.sequence = 0
        self.frame()

    def call(self, kind, body, caller=None):
        answers = []
        self.runtime.handlers()[kind](body, lambda *a: answers.append(a), caller or self.caller)
        self.assertTrue(answers)
        return answers[-1]

    def link(self, state):
        self.runtime.devices.connections["mcu0"].state = state
        self.runtime.emit("sensor/link", "sensor:mcu0", {"state": state, "port": "mock:mcu0",
            "channels": list(range(8)), "profile_unknown": False, "input_format": "motion"})

    def frame(self, *, bad=(), wire_version=None):
        self.clock += .01; self.sequence += 1
        payload = {"source_profile": "motion", "schema_version": 2, "sequence": self.sequence,
            "channels": [{"channel_id": i, "dx": 2, "dy": 3, "tip_dx": 100, "tip_dy": -50,
                          "read_ok": i not in bad, "suspect_fail": False} for i in range(8)]}
        if wire_version is not None: payload["motion_wire_version"] = wire_version
        self.runtime.emit("sensor/frame", "sensor:mcu0", payload, int(self.clock * 1e6))

    def start(self, caller=None, threshold=None):
        claimed = self.call("control/request", {"action": "claim", "device_key": "gripper0"}, caller)
        self.assertEqual(claimed[0], "applied", claimed)
        body = {"action": "start", "device_key": "gripper0",
            "generation": claimed[2]["generation"], "source": "sensor:mcu0", "policy": "hold_motion",
            "anchor_position": 500, "force": 30, "max_close_delta": 16}
        if threshold is not None:
            body["settings"] = {"slip_trigger_score": threshold, "slip_release_score": threshold,
                                "position_relax_score_threshold": threshold}
        return self.call("control/correction", body, caller)

    def motion(self, when, score=1):
        self.clock = when; self.frame()
        row = {"slip_score": score, "sample_period_ms": 10, "overflow_count": 0,
               "slip_valid": 1, "slip_detected": 1, "valid_count": 8,
               "left_fit_valid": 0, "right_fit_valid": 0}
        self.runtime._motion_sample("sensor:mcu0", MotionSample(row, self.clock, self.clock, self.sequence, 1, .01))

    def test_live_api_uses_existing_assignment_and_feeds_hold_policy_without_profile(self):
        self.create("live")
        self.assertEqual(self.runtime.profiles.list(), [])
        self.assertEqual(self.runtime.profiles.installations(), [])
        self.assertFalse((self.directory / "installations.json").exists())
        self.assertTrue(self.runtime.source_ready("sensor:mcu0")["ready"])
        binding = self.runtime.snapshot()["correction_inputs"]["mcu0"]
        self.assertEqual((binding["origin"], binding["gripper_id"], binding["groups"]),
                         ("workspace", "gripper0", ["S1", "S2"]))
        frame = [e for e in self.events if e["topic"] == "sensor/frame"][-1]["payload"]
        self.assertEqual((frame["channels"][0]["tip_dx"], frame["channels"][0]["tip_dy"]), (100, -50))
        self.assertEqual(self.start()[0], "applied")
        for when in (10.1, 10.11, 10.12): self.motion(when)
        self.assertEqual([(c["position"], c["force"]) for c in self.adapter.commands], [(484, 30)])

    def test_unassignment_stops_correction_and_cannot_fall_back_to_a_profile(self):
        self.create(); self.assertEqual(self.start()[0], "applied")
        changed = copy.deepcopy(self.runtime.workspace)
        changed["groups"][0].update(mechanismId=None, link=None, mount=None)
        self.assertEqual(self.call("app/workspace", {"action": "save", "workspace": changed})[0], "applied")
        self.assertIsNone(self.runtime.control.status("gripper0")["correction"])
        self.assertFalse(self.runtime.source_ready("sensor:mcu0")["ready"])
        for when in (10.1, 10.11, 10.12): self.motion(when)
        self.assertEqual(self.adapter.commands, [])

    def test_assignment_change_fences_previous_frames_and_mcp_approval(self):
        self.create(); self.assertEqual(self.start()[0], "applied")
        approved = self.runtime.mcp_action_binding("control/correction", {"action": "start", "source": "sensor:mcu0"})
        changed = copy.deepcopy(self.runtime.workspace); changed["groups"][0]["mount"]["position"][0] = 1
        self.assertEqual(self.call("app/workspace", {"action": "save", "workspace": changed})[0], "applied")
        self.assertFalse(self.runtime.source_ready("sensor:mcu0")["ready"])
        answers = []
        self.runtime.run_mcp_action("control/correction", {"action": "start", "source": "sensor:mcu0"}, True, approved,
            lambda: self.fail("Old assignment approval dispatched"), lambda *a: answers.append(a))
        self.assertEqual(answers[0][0], "rejected")
        self.frame(); self.assertTrue(self.runtime.source_ready("sensor:mcu0")["ready"])
        self.assertIsNone(self.runtime.control.status("gripper0")["correction"])

    def test_failed_workspace_write_preserves_assignment_and_active_correction(self):
        self.create(); self.assertEqual(self.start()[0], "applied")
        before = copy.deepcopy(self.runtime.workspace); changed = copy.deepcopy(before)
        changed["groups"][0]["mount"]["position"][0] = 1
        with patch("core.application.runtime.atomic_json", side_effect=OSError("synthetic write failure")):
            result = self.call("app/workspace", {"action": "save", "workspace": changed})
        self.assertEqual(result[0], "rejected")
        self.assertEqual(self.runtime.workspace, before)
        self.assertIsNotNone(self.runtime.control.status("gripper0")["correction"])

    def test_giga_layout_hint_is_consumed_only_after_assignment_save_succeeds(self):
        self.create()
        self.assertEqual(self.start()[0], "applied")
        original = copy.deepcopy(self.runtime.workspace)
        changed = copy.deepcopy(original)
        changed["groups"][0]["mount"]["position"][0] = 1
        target = SimpleNamespace(device_key="mcu0", image=SimpleNamespace(board=GIGA_BOARD))
        self.runtime.firmware.verified_display_upload = (target, "test-upload")
        self.runtime._display_layout_images["mcu0"] = (target.image, None, "test-upload")
        request = {"action": "save", "workspace": changed}

        with patch("core.application.runtime.atomic_json", side_effect=OSError("synthetic write failure")):
            self.assertEqual(self.call("app/workspace", request)[0], "rejected")
        self.assertEqual(self.runtime.workspace, original)
        self.assertIsNotNone(self.runtime.control.status("gripper0")["correction"])
        self.assertIsNotNone(self.runtime.firmware.verified_display_upload)
        self.assertIn("mcu0", self.runtime._display_layout_images)

        self.assertEqual(self.call("app/workspace", request)[0], "applied")
        self.assertIsNone(self.runtime.control.status("gripper0")["correction"])
        self.assertFalse(self.runtime.source_ready("sensor:mcu0")["ready"])
        self.assertIsNone(self.runtime.firmware.verified_display_upload)
        self.assertNotIn("mcu0", self.runtime._display_layout_images)

    def test_missing_non_shear_split_and_ambiguous_assignments_are_rejected(self):
        self.create()
        original = copy.deepcopy(self.runtime.workspace)
        for problem in ("non_shear", "missing_kind", "split", "ambiguous"):
            with self.subTest(problem=problem):
                changed = copy.deepcopy(original)
                if problem == "non_shear": changed["groups"][0]["kinds"]["0"] = "temperature"
                elif problem == "missing_kind": changed["groups"][0]["kinds"].pop("0")
                else:
                    changed["mechanisms"][0]["name"] = "first"
                    changed["mechanisms"].append({"id": "other", "name": "second", "model": "AG-160-95", "links": []})
                    if problem == "split": changed["groups"][1]["mechanismId"] = "other"
                self.assertEqual(self.call("app/workspace", {"action": "save", "workspace": changed})[0], "applied")
                self.frame()
                self.assertEqual(self.runtime.correction_binding("sensor:mcu0")["status"], "blocked")
                self.assertFalse(self.runtime.source_ready("sensor:mcu0")["ready"])

    def test_stale_invalid_partial_board_and_incompatible_motion_never_become_ready(self):
        self.create()
        self.clock += .3
        stale = self.runtime.source_ready("sensor:mcu0")
        self.assertFalse(stale["ready"])
        self.assertTrue(stale["freshness_only"])
        self.assertGreater(stale["sample_age_us"], 200_000)
        self.frame(bad=(0, 1, 2))
        self.assertTrue(self.runtime.source_ready("sensor:mcu0")["ready"])
        self.frame(bad=(0, 1, 2, 3))
        self.assertFalse(self.runtime.source_ready("sensor:mcu0")["ready"])
        self.frame(wire_version=1); self.assertFalse(self.runtime.source_ready("sensor:mcu0")["ready"])
        self.frame(); self.assertTrue(self.runtime.source_ready("sensor:mcu0")["ready"])
        self.clock += .3
        self.runtime._links["sensor:mcu0"]["channels"] = list(range(7))
        misassigned = self.runtime.source_ready("sensor:mcu0")
        self.assertFalse(misassigned["ready"])
        self.assertFalse(misassigned["freshness_only"])

    def test_scenario_source_resolution_uses_workspace_and_restart_retains_assignment(self):
        self.create()
        self.assertEqual(self.runtime.scenarios.handover._source("gripper:gripper0"), "sensor:mcu0")
        self.runtime.scenarios.handover.runs["fixture"] = SimpleNamespace(correction=None)
        prepared = self.runtime.scenarios.handover.prepare("gripper:gripper0", "fixture")
        self.assertEqual(prepared["correction"]["source"], "sensor:mcu0")
        self.assertEqual(prepared["correction"]["assignment_revision"], self.runtime.correction_binding("sensor:mcu0")["revision"])
        self.assertEqual(self.adapter.commands, [])
        restored = ApplicationRuntime(lambda _: None, data_dir=self.directory, mode="mock", gripper_adapter=MockGripperAdapter(), ports=lambda: [])
        self.addCleanup(restored.close)
        self.assertEqual(restored.correction_sources("gripper0"), ["sensor:mcu0"])
        self.assertEqual(restored.profiles.installations(), [])

    def test_disconnect_and_unauthorized_caller_cannot_send_new_targets(self):
        self.create("live")
        viewer = Caller("gui", "viewer", frozenset({"observe", "edit"}))
        self.assertEqual(self.call("control/request", {"action": "claim"}, viewer)[0], "rejected")
        self.assertEqual(self.start()[0], "applied")
        self.link("disconnected")
        for when in (10.1, 10.11, 10.12): self.motion(when)
        self.assertIsNone(self.runtime.control.status("gripper0")["correction"])
        self.assertEqual(self.adapter.commands, [])

    def test_selected_threshold_changes_confirmation_and_is_reported_in_active_state(self):
        self.create()
        started = self.start()
        self.assertEqual(started[2]["correction"]["slip_trigger_score"], .2)
        for when in (10.1, 10.11, 10.12): self.motion(when, .15)
        self.assertEqual(self.adapter.commands, [])
        self.assertEqual(self.call("control/correction", {"action": "stop", "device_key": "gripper0",
            "generation": started[2]["generation"]})[0], "applied")
        selected = self.start(threshold=.1)
        self.assertEqual(selected[0], "applied", selected)
        self.assertEqual(selected[2]["correction"]["slip_trigger_score"], .1)
        for when in (10.3, 10.31): self.motion(when, .15)
        self.assertEqual(self.adapter.commands, [])  # Confirmation still needs three samples.
        self.motion(10.32, .15)
        self.assertEqual([(c["position"], c["force"]) for c in self.adapter.commands], [(499, 30)])


if __name__ == "__main__": unittest.main()
