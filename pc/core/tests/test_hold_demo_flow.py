"""Thirty virtual seconds through the managed Hold API; no ROS, ports or wall waits.

The existing launcher tests cover user cancellation and physical-stop evidence
handling. This joins the actual scenario/client to the live command state
machines, using synthetic arm arrivals and gripper/sensor observations only.
"""
import copy
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from core.application.execution import ApplicationRuns
from core.launcher.scenario import EventRejected
from core.launcher.scenario_client import AppGripper
from scenarios.hold import HoldPlan, run_hold
from . import test_hold_policy as policy_fixture
from . import test_live_scenario_commands as live_fixture


class HoldDemoFlowTest(unittest.TestCase):
    def test_thirty_second_hold_uses_observed_anchor_and_keeps_backend_correction_alive(self):
        rig = live_fixture.LiveScenarioCommandTest()
        rig.setUp()
        target = live_fixture.TARGET
        trace, held_samples = [], []
        sensor_seq = 12
        hold_started = None
        manager = SimpleNamespace(handover=rig.port, runtime=rig.runtime,
            _runs={rig.run.run_id: rig.run}, _need=lambda *_: None,
            grip_for=lambda caller, source, operation: operation(source))
        caller = SimpleNamespace(run_id=rig.run.run_id, allows=lambda source: source == target)

        def advance(seconds):
            nonlocal sensor_seq
            command = rig.adapter.commands[-1] if rig.adapter.commands else {"position": 1000, "force": 20}
            # A real fixed-position grasp may settle within the original +/-3
            # tolerance. The backend must anchor to 361, not its requested 363.
            actual = 361 if command["position"] == 363 else command["position"]
            rig.sample(command["position"], command["force"], actual=actual, advance=seconds)
            sensor_seq += 1
            rig.ready.update(seq=sensor_seq, device_seq=sensor_seq)
            elapsed = 0 if hold_started is None else rig.now - hold_started
            score = 1.0 if hold_started is not None and 2 <= elapsed < 2.3 else 0.0
            rig.control.on_motion("sensor:giga", policy_fixture.sample(sensor_seq, rig.now, score),
                                  connection_generation=3, execution_context="live")
            rig.port.renew_run(rig.run.run_id)
            rig.control.tick()
            if hold_started is not None and rig.run.phase == "HOLD":
                held_samples.append((elapsed, rig.control.status("gripper0")["correction"]))

        class Runner:
            gripper, block_reason = target, None
            arm = SimpleNamespace(prepare=lambda _: trace.append(("arm_ready",)),
                                  verify_stationary=lambda _: trace.append(("stationary",)))

            def check(self):
                return None

            def _should_abort(self):
                return False

            def connect(self):
                trace.append(("connected",))

            def change_phase(self, phase):
                nonlocal hold_started
                rig.run.phase = phase
                trace.append(("phase", phase))
                if phase == "HOLD":
                    hold_started = rig.now

            def move(self, pose, grasp=None):
                if pose == "pose:lift":
                    self_test.assertTrue(rig.port.detect_ready(target))
                    self_test.assertIsNotNone(rig.control.status("gripper0")["correction"])
                trace.append(("move", pose))
                return "synthetic-arrival:" + pose

            def wait(self, seconds, *, until=None):
                self_test.assertIsNotNone(seconds)  # this test's bounded 30-second demonstration
                end = rig.now + seconds
                while rig.now < end - 1e-9:
                    if until:
                        until()
                    advance(min(.05, end - rig.now))

            def event(self, name, data, grasp=None):
                if name != "initial_grasp":
                    status = rig.port.request(rig.run.run_id, name, target, *grasp, data)
                    for _ in range(100):
                        if status != "accepted":
                            break
                        advance(.05)
                        status = rig.port.status(rig.run.run_id, name, *grasp)
                    if status != "applied":
                        raise EventRejected("HANDOVER", status, {})
                    rig.run.handed_over = grasp[0] if name == "grasp_ready" else None
                trace.append(("event", name, copy.deepcopy(data)))

            def finish(self, reason):
                trace.append(("synthetic_arm_stop",))
                self_test.assertTrue(rig.port.end_run(rig.run.run_id))
                trace.append(("finished", reason))

        class Link:
            def send(self, topic, body):
                self_test.assertEqual(topic, "control/request")
                replies = []
                ApplicationRuns.grip_handler(manager, body, lambda *answer: replies.append(answer), caller)
                status, detail, *result = replies[-1]
                return status, detail, result[0] if result else None

        self_test = self
        runner = Runner()
        gripper = AppGripper(runner, Link(), "live", clock=lambda: rig.now, sleep=advance)
        with patch("scenarios.hold.time.monotonic", lambda: rig.now):
            self.assertEqual(run_hold(runner, gripper, HoldPlan(hold_seconds=30)), "completed")

        commands = [(command["position"], command["force"]) for command in rig.adapter.commands]
        self.assertEqual(commands[:4], [(1000, 20), (363, 20), (361, 20), (361, 100)])
        self.assertTrue(any(345 <= position < 361 and force == 100 for position, force in commands[4:]))
        self.assertTrue(all(345 <= position <= 361 and force == 100 for position, force in commands[4:]))
        self.assertAlmostEqual(held_samples[-1][0], 30)
        self.assertTrue(all(correction is not None for _, correction in held_samples))
        self.assertEqual([row[1] for row in trace if row[0] == "phase"],
                         ["OPEN_BEFORE_PICK", "PICK", "GRASP", "LIFT", "HOLD"])
        self.assertEqual([row[1] for row in trace if row[0] == "move"], ["pose:pick", "pose:lift"])
        self.assertLess(next(i for i, row in enumerate(trace) if row[:2] == ("event", "grasp_ready")),
                        trace.index(("move", "pose:lift")))
        self.assertGreater(sum(row[0] == "stationary" for row in trace), 100)
        self.assertEqual(trace[-2:], [("synthetic_arm_stop",), ("finished", "completed")])
        self.assertIsNone(rig.control.status("gripper0")["correction"])
        self.assertEqual(rig.authorizations[-1], ("scenario:r-live", "gripper0", False))


if __name__ == "__main__":
    unittest.main()
