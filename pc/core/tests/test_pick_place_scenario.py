"""Managed pick/place and API ownership boundaries; synthetic equipment only."""
import copy
from contextlib import redirect_stderr
import io
from types import SimpleNamespace
import unittest

from core.application.execution import ControlHandover
from core.control import ControlService, MockGripperAdapter
from core.launcher.scenario import Blocked, EventRejected
from core.launcher.scenario_client import AppGripper
from scenarios.pick_place_1cycle import CORRECTION_DEFAULTS, PHASES, PICK1, PLACE1, PickPlacePlan, make_arm, play, run_pick_place


class BackendHandoverTest(unittest.TestCase):
    def setUp(self):
        self.adapter = MockGripperAdapter()
        self.ready = {"ready": True, "input_format": "csv", "seq": 12, "connection_generation": 1,
                      "assignment_revision": "fixture-1"}
        self.runtime = SimpleNamespace(mode="mock", source_ready=lambda _: dict(self.ready),
            correction_sources=lambda gripper: ["sensor:demo"] if gripper == "gripper0" else [])
        self.runtime.control = ControlService(lambda *a: None, self.adapter, context="mock",
                                              source_ready=self.runtime.source_ready)
        self.port = ControlHandover(self.runtime)
        self.run = SimpleNamespace(run_id="r-test", phase=None, correction={"source": "sensor:demo", "force": 100,
                                  "max_close_delta": 16}, resources={"gripper:gripper0": "reserved"},
                                  devices={"gripper": "gripper:gripper0"})
        self.port.reserve(self.run)

    def test_grip_handover_return_and_open_use_one_backend_command_owner(self):
        self.port.prepare("gripper:gripper0", self.run.run_id)
        grasp = self.port.grip("gripper:gripper0", self.run.run_id, position=355, force=20, command_id="initial")
        body = {"observation_ref": "mock-initial", "inputs": []}
        self.assertEqual(self.port.request(self.run.run_id, "grasp_ready", "gripper:gripper0", *grasp, body), "applied")
        state = self.runtime.control.status("gripper0")
        self.assertEqual((state["owner"], state["correction"]["anchor_position"], state["correction"]["force"]),
                         ("correction:gripper0", 355, 100))
        before = len(self.adapter.commands)
        with self.assertRaises(ValueError):
            self.port.open("gripper:gripper0", self.run.run_id)
        self.assertEqual(len(self.adapter.commands), before)
        self.assertEqual(self.port.request(self.run.run_id, "release_requested", "gripper:gripper0", *grasp,
                                          {"observation_ref": "placed"}), "applied")
        self.port.open("gripper:gripper0", self.run.run_id, command_id="open")
        self.assertIsNone(self.runtime.control.status("gripper0")["correction"])
        self.assertEqual([(c["position"], c["force"]) for c in self.adapter.commands], [(355, 20), (355, 100), (1000, 20)])

    def test_command_retry_cannot_regrasp_or_reuse_an_old_open(self):
        first = self.port.grip("gripper:gripper0", self.run.run_id, command_id="grip")
        self.assertEqual(self.port.grip("gripper:gripper0", self.run.run_id, command_id="grip"), first)
        self.assertEqual(len(self.adapter.commands), 1)
        with self.assertRaises(ValueError):
            self.port.grip("gripper:gripper0", self.run.run_id, position=400, command_id="grip")
        self.port.open("gripper:gripper0", self.run.run_id, command_id="open")
        current = self.port.grip("gripper:gripper0", self.run.run_id, command_id="new-grip")
        with self.assertRaises(ValueError):
            self.port.open("gripper:gripper0", self.run.run_id, command_id="open")
        self.assertEqual(self.port.current_grasp("gripper:gripper0"), current)
        self.assertEqual(len(self.adapter.commands), 3)

    def test_motion_policy_is_selected_by_backend_and_reconnect_blocks_handover(self):
        self.ready["input_format"] = "motion"
        self.assertEqual(self.port.prepare("gripper:gripper0", self.run.run_id)["correction"]["policy"], "hold_motion")
        grasp = self.port.grip("gripper:gripper0", self.run.run_id)
        self.ready["connection_generation"] = 2
        self.assertEqual(self.port.request(self.run.run_id, "grasp_ready", "gripper:gripper0", *grasp,
                                          {"observation_ref": "mock", "inputs": []}), "rejected")
        self.assertIsNone(self.runtime.control.status("gripper0")["correction"])

    def test_live_and_missing_sensor_never_publish_or_claim(self):
        self.runtime.mode = "live"
        with self.assertRaises(ValueError):
            self.port.grip("gripper:gripper0", self.run.run_id)
        self.runtime.mode = "mock"
        self.ready["ready"] = False
        with self.assertRaises(ValueError):
            self.port.prepare("gripper:gripper0", self.run.run_id)
        self.assertEqual(self.adapter.commands, [])
        self.assertIsNone(self.runtime.control.status("gripper0")["owner"])

    def test_changed_sensor_assignment_blocks_prepared_handover(self):
        self.port.prepare("gripper:gripper0", self.run.run_id)
        grasp = self.port.grip("gripper:gripper0", self.run.run_id)
        self.ready["assignment_revision"] = "fixture-2"
        self.assertEqual(self.port.request(self.run.run_id, "grasp_ready", "gripper:gripper0", *grasp,
                                          {"observation_ref": "mock", "inputs": []}), "rejected")
        self.assertIsNone(self.runtime.control.status("gripper0")["correction"])

    def test_scenario_uses_the_selected_motion_slip_threshold(self):
        self.ready["input_format"] = "motion"
        self.run.correction["settings"] = {"slip_trigger_score": .35, "slip_release_score": .35,
                                           "position_relax_score_threshold": .35}
        self.port.prepare("gripper:gripper0", self.run.run_id)
        grasp = self.port.grip("gripper:gripper0", self.run.run_id)
        self.assertEqual(self.port.request(self.run.run_id, "grasp_ready", "gripper:gripper0", *grasp,
                                          {"observation_ref": "mock", "inputs": []}), "applied")
        self.assertEqual(self.runtime.control.status("gripper0")["correction"]["slip_trigger_score"], .35)


class Runner:
    def __init__(self):
        self.gripper = "gripper:gripper0"
        self.phase, self.block_reason = None, None
        self.trace = []
        self.arm = SimpleNamespace()

    def check(self):
        if self.block_reason:
            raise Blocked(self.block_reason)

    def connect(self): self.trace.append(("connect",))
    def change_phase(self, phase): self.phase = phase; self.trace.append(("phase", phase))
    def move(self, pose, grasp=None): self.trace.append(("move", pose)); return "mock-arrival:" + pose
    def wait(self, seconds): self.check(); self.trace.append(("wait", seconds))
    def event(self, name, data, grasp=None): self.trace.append(("event", name, copy.deepcopy(data))); return {}
    def finish(self, reason): self.trace.append(("finish", reason))


class Link:
    def __init__(self, runner):
        self.runner, self.observed, self.context = runner, False, "mock"
        self.requests = []
    def send(self, kind, body):
        self.requests.append(copy.deepcopy(body))
        self.runner.trace.append(("api", body["action"]))
        return "applied", "", {"context": self.context, "ready": True, "grasp_id": "g1", "handover_gen": 0,
                               "observation_ref": "mock-gripper", "observed": self.observed}


class PickPlaceFlowTest(unittest.TestCase):
    def test_prepare_rejection_logs_the_reason_without_response_body_or_motion(self):
        runner = Runner()
        link = SimpleNamespace(send=lambda *_: ("rejected", "센서 수집을 먼저 연결하세요",
                                                {"error_code": "SENSOR_NOT_READY", "token": "private-response-body"}))
        log = io.StringIO()
        with redirect_stderr(log):
            self.assertEqual(run_pick_place(runner, AppGripper(runner, link, "mock")), "error")
        self.assertEqual(runner.trace, [("connect",), ("finish", "error")])
        self.assertIn("SENSOR_NOT_READY: 센서 수집을 먼저 연결하세요", log.getvalue())
        self.assertNotIn("private-response-body", log.getvalue())

    def test_complete_sequence_keeps_arm_order_and_uses_api_for_every_gripper_action(self):
        runner = Runner()
        link = Link(runner)
        self.assertEqual(run_pick_place(runner, AppGripper(runner, link, "mock")), "completed")
        self.assertEqual([row[1] for row in runner.trace if row[0] == "phase"], PHASES)
        self.assertEqual([row[1] for row in runner.trace if row[0] == "move"],
                         ["pose:pick_above", "pose:pick", "pose:lift", "pose:place_above", "pose:place",
                          "pose:place_above", "pose:pick_above"])
        self.assertEqual([row[1] for row in runner.trace if row[0] == "api"], ["prepare", "open", "grip", "open"])
        self.assertLess(runner.trace.index(next(row for row in runner.trace if row[:2] == ("event", "grasp_ready"))),
                        runner.trace.index(("move", "pose:lift")))
        self.assertLess(runner.trace.index(next(row for row in runner.trace if row[:2] == ("event", "release_requested"))),
                        max(i for i, row in enumerate(runner.trace) if row == ("api", "open")))
        self.assertEqual(PICK1, (36.57, 6.525, 146.84, -62.65, -88.55, -9.26))
        self.assertEqual(PLACE1[0], 90)
        self.assertEqual([(r["position"], r["force"]) for r in link.requests if "position" in r],
                         [(1000, 20), (355, 20), (1000, 100)])
        self.assertEqual([row[1] for row in runner.trace if row[0] == "wait"], [.2, .2, .5, .2, .2, .2, .2, .2])

    def test_saved_correction_force_is_kept_when_releasing_the_object(self):
        runner = Runner(); link = Link(runner)
        self.assertEqual(play(runner, link, {"context": "mock", "correction": {"force": 75}}), "completed")
        opened = [r for r in link.requests if r["action"] == "open"]
        self.assertEqual([r["force"] for r in opened], [20, 75])

    def test_egg_finishes_above_placement_after_confirmed_release(self):
        runner = Runner()
        link = Link(runner)
        args = {"finish_at_place_above": True, "grasp_position": 350}
        self.assertEqual(play(runner, link, {"context": "mock", "args": args}), "completed")
        self.assertEqual([item for item in runner.trace if item[0] == "phase"][-3:],
                         [("phase", "RELEASE"), ("phase", "RETURN_PLACE_ABOVE"), ("phase", "FINISHED")])
        self.assertEqual([row[1] for row in runner.trace if row[0] == "move"][-2:],
                         ["pose:place", "pose:place_above"])
        self.assertEqual(link.requests[-1]["position"], 1000)
        self.assertEqual(runner.trace[-1], ("finish", "completed"))

    def test_original_pick_place_policy_defaults_are_preserved(self):
        self.assertEqual((CORRECTION_DEFAULTS["force"], CORRECTION_DEFAULTS["max_close_delta"]), (100, 32))
        settings = CORRECTION_DEFAULTS["settings"]
        self.assertEqual((settings["min_grip_position"], settings["position_feedback_max_close_delta"],
                          settings["slip_trigger_score"], settings["slip_confirm_sample_count"],
                          settings["enable_position_relaxation"]), (300, 32, .2, 3, False))

    def test_return_failure_does_not_open_or_return_the_arm(self):
        runner = Runner()
        event = runner.event
        def reject(name, *args):
            if name == "release_requested": raise EventRejected("FAILED", "return failed", {})
            return event(name, *args)
        runner.event = reject
        self.assertEqual(run_pick_place(runner, AppGripper(runner, Link(runner), "mock")), "error")
        self.assertEqual(runner.trace.count(("api", "open")), 1)
        self.assertNotIn(("phase", "RETURN_PLACE_ABOVE"), runner.trace)
        self.assertEqual(runner.trace[-1], ("finish", "error"))

    def test_cancellation_during_transfer_never_releases_the_object_or_returns(self):
        runner = Runner(); move = runner.move
        def cancelled(pose, grasp=None):
            if pose == "pose:place_above":
                runner.block_reason = "stop_requested"
                raise Blocked("stop_requested")
            return move(pose, grasp)
        runner.move = cancelled
        self.assertEqual(run_pick_place(runner, AppGripper(runner, Link(runner), "mock")), "cancelled")
        self.assertEqual(runner.trace.count(("api", "open")), 1)
        self.assertNotIn(("phase", "RELEASE"), runner.trace)
        self.assertEqual(runner.trace[-1], ("finish", "cancelled"))

    def test_live_publication_without_observation_cannot_authorize_grasp_or_lift(self):
        runner = Runner(); link = Link(runner); link.context = "live"
        with self.assertRaises(EventRejected):
            AppGripper(runner, link, "live").grip(355, 20)
        self.assertFalse(any(row[:2] == ("event", "initial_grasp") for row in runner.trace))
        with self.assertRaises(ValueError): make_arm({"context": "live"})


if __name__ == "__main__":
    unittest.main()
