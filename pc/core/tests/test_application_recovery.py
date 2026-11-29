"""Explicit same-session mock recovery; no hardware, user data or listening ports."""
from pathlib import Path
import tempfile
import unittest

from core.application.__main__ import compose
from core.application.execution import demo_registry
from core.gateway.server import Caller, Gateway


class Watch:
    def alive(self):
        return True

    def request(self):
        return None


class Spawner:
    def __init__(self):
        self.started = []
        self.stopped = []

    def spawn(self, run):
        self.started.append(run["run_id"])

    def stop(self, run_id):
        self.stopped.append(run_id)


class ApplicationRecoveryTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.spawner = Spawner()
        self.runtime, _, source = compose(data_dir=Path(temporary.name), demo=True,
            execution={"registry": demo_registry(), "watch": Watch(), "spawner": self.spawner})
        self.addCleanup(self.runtime.close)
        source.tick()
        self.manager = self.runtime.scenarios
        self.admin = Caller("gui", "mock-inspector", frozenset({"observe", "drive", "admin"}))
        self.run = self.start()

    def request(self, body, caller=None):
        answers = []
        self.manager.handlers()["scenario/request"](body, lambda *answer: answers.append(answer), caller or self.admin)
        self.assertTrue(answers)
        return answers[-1]

    def start(self):
        answer = self.request({"action": "start", "scenario_id": "hold-v1", "args": {},
            "devices": {"gripper": "gripper:gripper0"}, "context": "mock"})
        self.assertEqual(answer[0], "accepted")
        run = self.manager._runs[answer[2]["run_id"]]
        # Handshake/child startup is covered by test_managed_application. These
        # fixtures enter the execution phase to inspect failure bookkeeping.
        run.state, run.start_permitted = "running", True
        run.hb_confirmed, run.hb_last_valid = True, self.manager._now()
        self.manager.handover.grip("gripper:gripper0", run.run_id)
        return run

    def attention(self, exited=True):
        self.manager._begin_stop(self.run, "disconnect")
        if exited:
            self.manager.child_exited(self.run.run_id, 1)
        else:
            self.manager._finish(self.run, "attention_required", False)
        self.assertEqual(self.run.state, "attention_required")

    def recovery_body(self):
        return {"action": "recover", "run_id": self.run.run_id,
                "expected_generations": {"gripper:gripper0": self.runtime.control.status("gripper0")["generation"]},
                "confirmation": "mock_equipment_stopped"}

    def test_success_releases_fault_and_reservations_without_publication_or_resume(self):
        self.attention()
        before = self.runtime.control.status("gripper0")
        commands = len(self.runtime.control._devices["gripper0"].adapter.commands)
        started = list(self.spawner.started)
        answer = self.request(self.recovery_body())
        self.assertEqual(answer[0], "applied")
        self.assertTrue(answer[2]["recovered"])
        self.assertEqual((answer[2]["state"], answer[2]["resources"]), ("failed", {"gripper:gripper0": "released"}))
        after = self.runtime.control.status("gripper0")
        self.assertIsNone(after["fault"])
        self.assertIsNone(after["reserved_by"])
        self.assertIsNone(after["owner"])
        self.assertIsNone(after["correction"])
        self.assertEqual(after["generation"], before["generation"] + 1)
        self.assertIsNone(self.manager.holder("gripper:gripper0"))
        self.assertEqual(self.spawner.started, started)
        self.assertEqual(len(self.runtime.control._devices["gripper0"].adapter.commands), commands)
        self.assertEqual(self.request(self.recovery_body())[0], "rejected")
        self.assertEqual(self.runtime.control.status("gripper0")["generation"], after["generation"])

    def test_gui_reset_cannot_clear_a_scenario_hold(self):
        # 리셋 (-333) goes through the runtime gate: a running or attention-required scenario keeps the gripper, and
        # only the confirmed scenario recover clears it.
        def reset():
            answers = []
            self.runtime.handlers()["control/request"]({"action": "reset", "device_key": "gripper0"},
                                                       lambda *answer: answers.append(answer), self.admin)
            return answers[-1]
        for hold in ("running", "attention"):
            if hold == "attention":
                self.attention()
            before = self.runtime.control.status("gripper0")
            self.assertEqual(reset()[:2], ("rejected", "Gripper is reserved by a scenario or requires attention"))
            self.assertEqual(self.runtime.control.status("gripper0"), before)
            self.assertEqual(self.manager.holder("gripper:gripper0"), self.run.run_id)
        self.assertEqual(self.request(self.recovery_body())[0], "applied")

    def test_admin_confirmation_and_exact_generation_are_all_required(self):
        self.attention()
        before = self.runtime.control.status("gripper0")
        observer = Caller("gui", "observer", frozenset({"observe", "drive"}))
        self.assertEqual(self.request(self.recovery_body(), observer)[0], "rejected")
        for change in ({"confirmation": False}, {"confirmation": "equipment_stopped"},
                       {"expected_generations": {}}, {"expected_generations": {"gripper:gripper0": before["generation"] - 1}}):
            self.assertEqual(self.request({**self.recovery_body(), **change})[0], "rejected")
            self.assertEqual(self.runtime.control.status("gripper0"), before)
            self.assertEqual(self.manager.holder("gripper:gripper0"), self.run.run_id)
        self.assertEqual(Gateway.required_grant("scenario/request", {"action": "recover"}), "admin")

    def test_active_child_live_context_and_missing_robot_observation_are_rejected(self):
        self.attention(exited=False)
        self.assertEqual(self.request(self.recovery_body())[0], "rejected")
        self.run.child_exited = True
        self.runtime.mode = "live"
        self.assertEqual(self.request(self.recovery_body())[0], "rejected")
        self.runtime.mode = "mock"
        self.run.devices["robot"] = "robot:a"
        self.run.resources["robot:a"] = "attention_required"
        self.manager._held["robot:a"] = self.run.run_id
        self.assertEqual(self.request(self.recovery_body())[0], "rejected")
        self.run.arm_evidence = {"requested": True, "acknowledged": True,
                                 "observed_stopped": True, "observation_ref": "synthetic-stop"}
        self.assertEqual(self.request(self.recovery_body())[0], "applied")

    def test_changed_resource_holder_and_caller_scope_cannot_be_overridden(self):
        self.attention()
        scoped = Caller("gui", "scoped-admin", frozenset({"admin"}), targets=frozenset({"gripper:other"}))
        self.assertEqual(self.request(self.recovery_body(), scoped)[0], "rejected")
        before = self.runtime.control.status("gripper0")
        self.manager._held["gripper:gripper0"] = "another-run"
        self.assertEqual(self.request(self.recovery_body())[0], "rejected")
        self.assertEqual(self.runtime.control.status("gripper0"), before)


if __name__ == "__main__":
    unittest.main()
