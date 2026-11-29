"""Stop diagnostics carry the cause separately from observed stop evidence."""

from contextlib import redirect_stderr
from io import StringIO
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

from core.launcher.events import Reject, check_event_shape
from core.launcher.mock import MockArm
from core.launcher.scenario import EventRejected, ScenarioRunner
from core.launcher.scenario_steps import ArmTimeout, record_scenario_failure
from scenarios.hold import RosArmAdapter


class ScenarioFailureTest(unittest.TestCase):
    def runner(self):
        link = SimpleNamespace(send=Mock(return_value=("applied", "", {})))
        return ScenarioRunner(link, "run-test", {"robot": "robot:arm0", "gripper": "gripper:gripper0"}, MockArm())

    def test_first_error_is_logged_and_sent_with_stop_evidence(self):
        runner = self.runner()
        runner.phase = "PICK"
        detail = "pose:pick actual arrival timeout (12.02/12s, RobotMode 7, 최대 관절 오차 0.75°)"
        log = StringIO()
        with redirect_stderr(log):
            record_scenario_failure(runner, ArmTimeout("ARM_ARRIVAL_TIMEOUT", detail))
            record_scenario_failure(runner, ArmTimeout("ROS_SERVICE_TIMEOUT", "Stop service timeout"))
        runner.finish("error")

        topic, event = runner.link.send.call_args.args
        self.assertEqual(topic, "scenario/event")
        check_event_shape(event)
        self.assertEqual(event["phase"], "PICK")
        self.assertEqual(event["data"]["failure"], {"code": "ARM_ARRIVAL_TIMEOUT", "detail": detail})
        self.assertTrue(event["data"]["stop_evidence"]["robot:arm0"]["observed_stopped"])
        self.assertIn(detail, log.getvalue())
        self.assertNotIn("Stop service timeout", log.getvalue())

        event["data"]["reason"] = "cancelled"
        with self.assertRaises(Reject):
            check_event_shape(event)

    def test_barrier_rejection_is_reported_as_timeout_only_at_deadline(self):
        runner = self.runner()
        runner._now = Mock(side_effect=[0, 0.1, 0.3])
        runner.check = Mock()
        runner.event = Mock(side_effect=EventRejected("BARRIER", "LIFT 전 감지 준비 필요", {}))

        with patch("core.launcher.scenario_steps.time.sleep"):
            with self.assertRaises(EventRejected) as error:
                runner.change_phase("LIFT", wait_barrier_s=0.2)
        self.assertEqual(error.exception.code, "LIFT_PREPARATION_TIMEOUT")
        self.assertEqual(runner.event.call_count, 2)
        self.assertIsNone(runner.phase)

    def test_arm_arrival_timeout_includes_last_mode_and_joint_error(self):
        arm = RosArmAdapter.__new__(RosArmAdapter)
        arm.poses = {"pose:pick": ((0,) * 6, None, 0.15)}
        arm._srv = SimpleNamespace(**{name: SimpleNamespace(Request=SimpleNamespace)
                                     for name in ("MovJ", "RobotMode", "GetAngle")})
        responses = {"MovJ": "", "RobotMode": "7", "GetAngle": "0.75,0,0,0,0,0"}
        arm._call = lambda name, request, check: SimpleNamespace(robot_return=responses[name])
        now = 0.0

        def advance(seconds):
            nonlocal now
            now += seconds

        with patch("scenarios.hold.time", SimpleNamespace(monotonic=lambda: now, sleep=advance)):
            with self.assertRaises(ArmTimeout) as error:
                arm.move("pose:pick", lambda: False)
        self.assertEqual(error.exception.code, "ARM_ARRIVAL_TIMEOUT")
        self.assertIn("RobotMode 7.0", str(error.exception))
        self.assertIn("0.75°", str(error.exception))
