"""초기 위치 복귀의 모의 실행·가짜 ROS 계약 검사. 장비·ROS 네트워크에 연결하지 않는다."""
import copy
from dataclasses import replace
import threading
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from core.launcher.bridge import live_scenario_command
from core.launcher.events import Reject, check_event_shape
from core.launcher.mock import Caller, MockArm
from core.launcher.mock_hold import answer_launcher, build
from core.launcher.processes import wait_until
from core.launcher.registry import ScenarioSpec
from core.launcher.scenario import Blocked, EventRejected
from core.ros2.config import revision, validate_config
from scenarios import return_home
from scenarios.hold import RosArmAdapter

GUI = Caller("gui", "gui-home", frozenset({"observe", "drive"}))
DEVICES = {"robot": "robot:arm_a", "gripper": "gripper:arm_a"}
HB, EXPIRY = .05, .4


class ReturnHomeFlowTest(unittest.TestCase):
    def setUp(self):
        self.openings = []
        def open_gripper(position, force):
            self.openings.append((position, force, list(self.arm.started)))
        fake_gripper = SimpleNamespace(prepare=lambda: {"open_force": 20}, open=open_gripper)
        self.manager, self.spawner, self.arm, self.gripper, self.events = build(
            HB, EXPIRY, spec=return_home.SPEC,
            scenario=lambda runner, gripper, run: return_home.run_return_home(runner, fake_gripper))
        self.preparations, self.moves_before_ready = [], []
        self.arm.prepare = lambda check: self.preparations.append((check(), list(self.arm.started)))
        make_link = self.spawner.make_link

        def checked_link(run):
            link = make_link(run)
            send = link.send
            def checked(kind, body):
                if kind == "scenario/request" and body.get("action") == "ready":
                    self.moves_before_ready.append(list(self.arm.started))
                return send(kind, body)
            link.send = checked
            return link
        self.spawner.make_link = checked_link
        stop = threading.Event()
        self.addCleanup(stop.set)
        threading.Thread(target=answer_launcher, args=(self.manager, stop, HB), daemon=True).start()
        self.assertTrue(wait_until(self.manager.launcher.alive, 2))

    def request(self, body):
        replies = []
        self.manager.handlers()["scenario/request"](body, lambda *r: replies.append(r), GUI)
        return replies[-1]

    def start(self):
        status, detail, result = self.request({"action": "start", "scenario_id": "return-home-v1",
                                               "args": {}, "devices": DEVICES, "context": "mock"})
        self.assertNotEqual(status, "rejected", detail)
        return result["run_id"]

    def payloads(self):
        return [event["payload"] for event in self.events]

    def wait_state(self, run_id, *states):
        self.assertTrue(wait_until(lambda: self.manager.run(run_id)["state"] in states, 5),
                        self.manager.run(run_id))

    def test_gripper_opens_before_one_arm_move_and_releases_after_observed_stop(self):
        run_id = self.start()
        self.wait_state(run_id, "succeeded", "failed", "attention_required")
        view = self.manager.run(run_id)
        self.assertEqual(view["state"], "succeeded")
        self.assertEqual(set(view["resources"].values()), {"released"})
        self.assertEqual(self.moves_before_ready, [[]])
        self.assertEqual(self.preparations, [(False, [])])
        self.assertEqual(self.openings, [(1000, 20, [])])
        self.assertEqual(self.arm.started, ["pose:home"])
        self.assertEqual(self.arm.arrived, ["pose:home"])
        events = self.payloads()
        self.assertEqual([event["name"] for event in events],
                         ["phase_changed", "phase_changed", "move_started", "move_arrived", "phase_changed", "run_stopped"])
        self.assertEqual([event["event_seq"] for event in events], list(range(6)))
        self.assertEqual([event["data"]["to_phase"] for event in events if event["name"] == "phase_changed"],
                         ["OPEN_GRIPPER", "RETURN_HOME", "HOME_REACHED"])
        self.assertTrue(all(event["target_source"] == DEVICES["gripper"] and event["robot_source"] == DEVICES["robot"]
                            and event["grasp_id"] is None and event["handover_gen"] is None for event in events))
        self.assertEqual(events[-1]["data"]["reason"], "completed")
        self.assertTrue(events[-1]["data"]["stop_evidence"][DEVICES["robot"]]["observed_stopped"])
        self.assertEqual(self.gripper.grasps, {})
        self.assertEqual(self.gripper.handover_requests, [])

    def test_user_stop_during_return_sends_no_followup_move_or_gripper_command(self):
        self.arm.steps, self.arm.step_s = 200, .01
        run_id = self.start()
        self.assertTrue(wait_until(lambda: bool(self.arm.started), 2))
        self.request({"action": "stop", "run_id": run_id})
        self.wait_state(run_id, "cancelled", "attention_required")
        self.assertEqual(self.manager.run(run_id)["state"], "cancelled")
        self.assertEqual(self.arm.started, ["pose:home"])
        self.assertEqual(self.arm.arrived, [])
        self.assertGreaterEqual(self.arm.stops, 1)
        self.assertEqual([event["data"]["to_phase"] for event in self.payloads()
                          if event["name"] == "phase_changed"], ["OPEN_GRIPPER", "RETURN_HOME"])
        self.assertEqual(self.payloads()[-1]["data"]["reason"], "cancelled")
        self.assertEqual(self.gripper.handover_requests, [])

    def test_backend_loss_stops_locally_and_reconnect_does_not_resume(self):
        self.arm.steps, self.arm.step_s = 200, .01
        self.spawner.stop = lambda _: None
        run_id = self.start()
        self.assertTrue(wait_until(lambda: bool(self.arm.started), 2))
        self.spawner.links[run_id].connected = False
        self.spawner.threads[run_id].join(3)
        self.assertFalse(self.spawner.threads[run_id].is_alive())
        self.assertEqual(self.spawner.runners[run_id].block_reason, "backend_lost")
        self.assertGreaterEqual(self.arm.stops, 1)
        self.assertEqual(self.arm.arrived, [])
        self.spawner.links[run_id].connected = True
        self.wait_state(run_id, "attention_required")
        self.assertEqual(self.arm.started, ["pose:home"])
        self.assertEqual(self.gripper.grasps, {})


class ReturnHomeContractTest(unittest.TestCase):
    def live_run(self):
        config = validate_config({})
        return {"context": "live", "devices": DEVICES,
                "arm_binding": {"robot_source": DEVICES["robot"], "namespace": "/selected/srv",
                                "config_revision": revision(config), "ros_config": config,
                                "arm_route": {"namespace": "/selected/srv"}}}

    def test_plan_requires_both_devices_and_defaults_to_existing_home(self):
        spec = ScenarioSpec.from_dict(return_home.SPEC)
        self.assertEqual(spec.required_roles, ("robot", "gripper"))
        self.assertEqual(spec.phases, ("OPEN_GRIPPER", "RETURN_HOME", "HOME_REACHED"))
        self.assertIsNone(spec.barrier_phase)
        self.assertEqual(spec.check_args({}), {})
        self.assertEqual(return_home.ReturnHomePlan().arm_poses(), return_home.POSES)
        self.assertEqual(return_home.CORRECTION_DEFAULTS, {})
        with self.assertRaises(ValueError):
            spec.check_args({"joints": "other-pose"})
        with self.assertRaises(TypeError):
            return_home.ReturnHomePlan(timeout=1)

    def test_custom_home_uses_frozen_angles_without_changing_the_default(self):
        spec = ScenarioSpec.from_dict(return_home.SPEC)
        args = spec.check_args({"home_joints": "10, -20, 100, -15, 45, 5"})
        run = {**self.live_run(), "args": args}
        with patch.object(return_home, "RosArmAdapter") as adapter:
            return_home.make_arm(run)
            adapter.assert_called_once_with("/selected/srv", poses={
                "pose:home": ((10.0, -20.0, 100.0, -15.0, 45.0, 5.0), None, 60),
            })
        self.assertEqual(return_home.POSES, {"pose:home": ((90, 0, 90, 0, -90, 0), None, 60)})

    def test_invalid_home_angles_are_rejected_before_creating_ros_adapter(self):
        for value in ("", "1, 2, 3, 4, 5", "1, 2, 3, 4, 5, NaN", "1, 2, 3, 4, 5, inf",
                      "0, 181, 0, 0, 0, 0", "0, 0, -161, 0, 0, 0", "0, 0, 0, 0, 0, 360"):
            with self.subTest(value=value), patch.object(return_home, "RosArmAdapter") as adapter:
                with self.assertRaises(ValueError):
                    return_home.make_arm({**self.live_run(), "args": {"home_joints": value}})
                adapter.assert_not_called()

    def test_live_arm_reuses_frozen_namespace_and_home_pose_without_ros_initialization(self):
        with patch.object(return_home, "RosArmAdapter") as adapter:
            return_home.make_arm(self.live_run())
            adapter.assert_called_once_with("/selected/srv", poses=return_home.POSES)
        self.assertIsInstance(return_home.make_arm({"context": "mock"}), MockArm)
        bad = copy.deepcopy(self.live_run())
        bad["arm_binding"]["robot_source"] = "robot:other"
        with patch.object(return_home, "RosArmAdapter") as adapter:
            with self.assertRaises(ValueError):
                return_home.make_arm(bad)
            adapter.assert_not_called()

    def test_home_movj_preserves_joint_mode_empty_parameters_and_observes_actual_angles(self):
        for home_joints, target in ((None, (90, 0, 90, 0, -90, 0)),
                                    ("10, -20, 100, -15, 45, 5", (10, -20, 100, -15, 45, 5))):
            with self.subTest(home_joints=home_joints):
                arm = RosArmAdapter.__new__(RosArmAdapter)
                arm.poses = return_home.ReturnHomePlan(home_joints).arm_poses()
                arm._srv = SimpleNamespace(**{name: SimpleNamespace(Request=lambda: SimpleNamespace(param_value=[]))
                                            for name in ("MovJ", "RobotMode", "GetAngle")})
                calls = []

                def call(name, request, check):
                    check()
                    calls.append((name, request))
                    if name == "RobotMode":
                        return SimpleNamespace(robot_return="0,{5},RobotMode();")
                    if name == "GetAngle":
                        angles = ",".join(map(str, target))
                        return SimpleNamespace(robot_return="0,{" + angles + "},GetAngle();")
                    return SimpleNamespace(res=0)

                arm._call = call
                observed = ",".join(f"{angle:.1f}" for angle in target)
                self.assertEqual(arm.move("pose:home", lambda: False), f"GetAngle:{observed}")
                request = calls[0][1]
                self.assertEqual(calls[0][0], "MovJ")
                self.assertIs(request.mode, True)
                self.assertEqual(tuple(getattr(request, key) for key in "abcdef"), target)
                self.assertEqual(request.param_value, [])
                self.assertEqual([name for name, _ in calls].count("GetAngle"), 3)
                self.assertEqual(arm.poses["pose:home"][2], 60)

    def test_preparation_cancellation_finishes_without_moving(self):
        trace = []
        def prepare(check):
            trace.append("prepared")
            raise Blocked("operator stop")
        runner = SimpleNamespace(connect=lambda: trace.append("connected"), block_reason="stop_requested",
                                 arm=SimpleNamespace(prepare=prepare), _should_abort=lambda: True,
                                 change_phase=lambda phase: trace.append(phase),
                                 move=lambda target: trace.append(target),
                                 finish=lambda reason: trace.append(reason))
        self.assertEqual(return_home.run_return_home(runner, None), "cancelled")
        self.assertEqual(trace, ["connected", "prepared", "cancelled"])

    def test_live_publication_without_opening_observation_prevents_arm_movement(self):
        trace = []
        runner = SimpleNamespace(connect=lambda: None, arm=SimpleNamespace(), gripper=DEVICES["gripper"],
                                 check=lambda: None, change_phase=trace.append, move=trace.append, finish=trace.append)
        def send(kind, body):
            self.assertEqual(kind, "control/request")
            if body["action"] == "prepare":
                return "applied", "", {"context": "live", "ready": True, "open_force": 20}
            self.assertEqual((body["action"], body["position"], body["force"]), ("open", 1000, 20))
            return "applied", "", {"context": "live", "observed": False, "observation_ref": "publication-only"}
        self.assertEqual(return_home.play(runner, SimpleNamespace(send=send), self.live_run()), "error")
        self.assertEqual(trace, ["OPEN_GRIPPER", "error"])

    def test_cancelled_opening_prevents_arm_movement(self):
        trace = []
        def open_gripper(position, force):
            raise Blocked("operator stop")
        runner = SimpleNamespace(connect=lambda: None, arm=SimpleNamespace(), block_reason="stop_requested",
                                 change_phase=trace.append, move=trace.append, finish=trace.append)
        gripper = SimpleNamespace(prepare=lambda: {"open_force": 20}, open=open_gripper)
        self.assertEqual(return_home.run_return_home(runner, gripper), "cancelled")
        self.assertEqual(trace, ["OPEN_GRIPPER", "cancelled"])

    def test_unobserved_arrival_cannot_report_home_reached_or_completed(self):
        trace = []
        def move(target):
            trace.append(target)
            raise TimeoutError("actual arrival timeout")
        runner = SimpleNamespace(connect=lambda: None, arm=SimpleNamespace(),
                                 change_phase=lambda phase: trace.append(phase), move=move,
                                 finish=lambda reason: trace.append(reason))
        gripper = SimpleNamespace(prepare=lambda: {"open_force": 20}, open=lambda *_: None)
        with self.assertRaisesRegex(TimeoutError, "actual arrival"):
            return_home.run_return_home(runner, gripper)
        self.assertEqual(trace, ["OPEN_GRIPPER", "RETURN_HOME", "pose:home", "error"])

    def test_launcher_allows_only_the_fixed_home_module_with_the_trusted_ros_environment(self):
        spec = ScenarioSpec.from_dict(return_home.SPEC)
        command = ["/usr/bin/python3", "-u", "-m", "core.ros2.worker"]
        clean = {"PATH": "/usr/bin:/bin"}
        with patch("core.ros2.config.worker_command", return_value=(command, clean)):
            argv, environment = live_scenario_command(spec, self.live_run())
        self.assertEqual(argv, command[:-2] + ["-m", "scenarios.return_home"])
        self.assertEqual(environment, clean)
        with patch("core.ros2.config.worker_command") as prepare:
            with self.assertRaises(ValueError):
                live_scenario_command(replace(spec, entrypoint=(spec.entrypoint[0], "-m", "untrusted")), self.live_run())
            prepare.assert_not_called()


class RobotOnlyEventShapeTest(unittest.TestCase):
    def event(self, name="phase_changed", data=None, **changes):
        return {"run_id": "r-home", "event_seq": 0, "occurred_mono_us": 1, "name": name,
                "phase": "RETURN_HOME", "target_source": None, "robot_source": DEVICES["robot"],
                "grasp_id": None, "handover_gen": None,
                "data": data if data is not None else {"from_phase": None, "to_phase": "RETURN_HOME"}, **changes}

    def test_robot_only_general_events_allow_null_gripper(self):
        for event in (self.event(), self.event("move_started", {"move_id": "m1", "target_ref": "pose:home"}),
                      self.event("move_arrived", {"move_id": "m1", "observation_ref": "actual-angles"}),
                      self.event("run_stopped", {"reason": "completed", "stop_evidence": {}}),
                      self.event("error", {"code": "MOVE_FAILED", "detail": "failed", "related_event_seq": None})):
            with self.subTest(name=event["name"]):
                check_event_shape(event)

    def test_gripper_events_and_grasp_metadata_still_require_a_gripper_target(self):
        for name, data in (("initial_grasp", {"observation_ref": "obs", "approved_target_ref": "grip"}),
                           ("grasp_ready", {"observation_ref": "obs", "inputs": []}),
                           ("release_requested", {"observation_ref": "obs"})):
            with self.subTest(name=name), self.assertRaises(Reject):
                check_event_shape(self.event(name, data))
            check_event_shape(self.event(name, data, target_source="gripper:gripper0"))
        for change in ({"robot_source": None}, {"grasp_id": "g1"}, {"handover_gen": 0}, {"target_source": ""}):
            with self.subTest(change=change), self.assertRaises(Reject):
                check_event_shape(self.event(**change))


if __name__ == "__main__":
    unittest.main()
