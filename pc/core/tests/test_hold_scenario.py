"""등록 Hold 시나리오(scenarios/hold.py)의 관리형 실행 회귀 시험 (S15P31C105-326).

RunManager·ScenarioRunner·모의 팔/그리퍼를 스레드로 함께 돌린다. 실물 팔·그리퍼·ROS·Gateway는 쓰지 않는다.
RosArmAdapter는 가짜 ROS 서비스로 정지 잠금·정지 근거 형식만 본다(실물 서비스 응답·정지 시간은 미검증).
"""

from contextlib import redirect_stderr
import io
import threading
from types import SimpleNamespace
import time
import unittest
from unittest.mock import patch

from core.launcher.mock import Caller, MockArm
from core.launcher.mock_hold import answer_launcher, build
from core.launcher.processes import wait_until
from core.launcher.run_state import (ARM_IDLE_OFF_HOME, ARM_STATIONARY, AUTO_HOME_REACHED, AUTO_OPEN_GRIPPER,
                                     AUTO_RETURN_HOME, LOWER_TO_PICK, LOWER_TO_PICK_PATH)
from core.launcher.scenario import Blocked, EventRejected
from core.launcher.scenario_client import AppGripper
from core.launcher.scenario_steps import STOP_RESULT_WAIT_S
from scenarios.home import ARM_HOME_JOINTS
from scenarios.hold import CORRECTION_DEFAULTS, POSES, SPEC, STOP_BUDGET_S, HoldPlan, RosArmAdapter, make_arm, run_hold
from scenarios.pick_place_1cycle import PickPlacePlan

GUI = Caller("gui", "gui-1", frozenset({"observe", "drive"}))
DEVICES = {"robot": "robot:arm_a", "gripper": "gripper:arm_a"}
HB, EXPIRY = 0.05, 0.4
NORMAL = ["phase_changed", "phase_changed", "move_started", "move_arrived", "phase_changed", "initial_grasp", "grasp_ready",
          "phase_changed", "move_started", "move_arrived", "phase_changed", "release_requested", "run_stopped"]


class MockAppLink:
    """Only the app control API is synthetic; RunManager still checks the actual event sequence."""
    def __init__(self, gripper, requests):
        self.gripper, self.requests = gripper, requests

    def send(self, topic, body):
        if topic != "control/request":
            raise AssertionError(topic)
        self.requests.append(dict(body))
        result = {"context": "mock", "observed": False, "observation_ref": "mock-" + body["action"]}
        if body["action"] == "prepare":
            result["ready"] = True
        elif body["action"] == "grip":
            grasp, generation = self.gripper.grip(body["target_source"])
            result.update(grasp_id=grasp, handover_gen=generation)
        elif body["action"] != "open":
            raise AssertionError(body)
        return "applied", "", result


class HoldScenarioFlowTest(unittest.TestCase):
    def setUp(self):
        self.control_requests = []
        self.manager, self.spawner, self.arm, self.gripper, self.events = build(
            HB, EXPIRY, handover_polls=2, spec=SPEC,
            scenario=lambda runner, gripper, run: run_hold(runner,
                AppGripper(runner, MockAppLink(gripper, self.control_requests), run["context"]),
                HoldPlan(**run["args"])))
        self.moves_before_ready = []
        make_link = self.spawner.make_link

        def recording_link(run):  # 시작 장벽(ready) 요청 시점의 팔 이동 수를 남긴다
            link = make_link(run)
            send = link.send

            def checked(kind, body):
                if kind == "scenario/request" and body.get("action") == "ready":
                    self.moves_before_ready.append(list(self.arm.started))
                return send(kind, body)
            link.send = checked
            return link
        self.spawner.make_link = recording_link
        stop = threading.Event()
        self.addCleanup(stop.set)
        threading.Thread(target=answer_launcher, args=(self.manager, stop, HB), daemon=True).start()
        self.assertTrue(wait_until(self.manager.launcher.alive, 2))

    def request(self, body):
        out = []
        self.manager.handlers()["scenario/request"](body, lambda *r: out.append(r), GUI)
        return out[-1]

    def start(self, hold_seconds, *, release_after_hold=False, **args):
        status, detail, result = self.request({"action": "start", "scenario_id": "hold-arm-v1",
                                               "args": {"hold_seconds": hold_seconds,
                                                        "release_after_hold": release_after_hold, **args},
                                               "devices": DEVICES,
                                               "context": "mock"})
        self.assertNotEqual(status, "rejected", detail)
        return result["run_id"]

    def state(self, run_id):
        return self.manager.run(run_id)

    def wait_state(self, run_id, *states):
        self.assertTrue(wait_until(lambda: self.state(run_id)["state"] in states, 10), self.state(run_id))

    def payloads(self):
        return [e["payload"] for e in self.events]

    def test_normal_flow_follows_event_contract_and_releases_after_observed_stop(self):
        run_id = self.start(0.1)
        self.wait_state(run_id, "succeeded", "failed", "attention_required")
        view = self.state(run_id)
        self.assertEqual(view["state"], "succeeded")
        self.assertEqual(set(view["resources"].values()), {"released"})
        self.assertEqual(self.moves_before_ready, [[]])  # 시작 장벽 전 팔 구동 0건
        events = self.payloads()
        self.assertEqual([e["name"] for e in events], NORMAL)
        self.assertEqual([e["event_seq"] for e in events], list(range(len(NORMAL))))
        self.assertEqual([e["data"]["to_phase"] for e in events if e["name"] == "phase_changed"],
                         ["OPEN_BEFORE_PICK", "PICK", "GRASP", "LIFT", "HOLD"])
        moves = [(e["name"], e["data"]["move_id"], e["data"].get("target_ref")) for e in events
                 if e["name"].startswith("move_")]
        self.assertEqual(moves, [("move_started", "m1", "pose:pick"), ("move_arrived", "m1", None),
                                 ("move_started", "m2", "pose:lift"), ("move_arrived", "m2", None)])
        self.assertTrue(all(e["robot_source"] == "robot:arm_a" and e["target_source"] == "gripper:arm_a"
                            for e in events))
        grasp = self.gripper.grasps["gripper:arm_a"]
        for event in events[5:12]:  # initial_grasp부터 release_requested까지 현재 파지·인계 세대를 싣는다
            if event["name"] != "phase_changed":
                self.assertEqual((event["grasp_id"], event["handover_gen"]), grasp)
        self.assertEqual([r[1] for r in self.gripper.handover_requests], ["grasp_ready", "release_requested"])
        self.assertEqual(self.arm.arrived, ["pose:pick", "pose:lift"])
        self.assertEqual(events[-1]["data"]["reason"], "completed")
        self.assertTrue(events[-1]["data"]["stop_evidence"]["robot:arm_a"]["observed_stopped"])
        self.assertEqual([r["action"] for r in self.control_requests], ["prepare", "open", "grip"])
        self.assertEqual([(r["position"], r["force"]) for r in self.control_requests if "position" in r],
                         [(1000, 20), (363, 20)])

    def test_timed_cylinder_lowers_with_the_grasp_then_returns_control_and_opens(self):
        duration = .4
        run_id = self.start(duration, release_after_hold=True)
        self.assertTrue(wait_until(lambda: self.state(run_id)["phase"] == "HOLD", 5))
        hold_state = self.state(run_id)
        self.assertEqual(hold_state["hold_seconds"], duration)
        self.assertEqual(hold_state["hold_remaining_seconds"], 1)
        self.wait_state(run_id, "succeeded", "failed", "attention_required")
        view = self.state(run_id)
        self.assertEqual((view["state"], view["phase"]), ("succeeded", "FINISHED"))
        self.assertEqual(set(view["resources"].values()), {"released"})
        self.assertIsNone(view["hold_remaining_seconds"])
        self.assertEqual(self.arm.arrived, ["pose:pick", "pose:lift", "pose:pick"])
        by_phase = {e["payload"]["phase"]: e["t_host_us"] for e in self.events
                    if e["payload"]["name"] == "phase_changed"}
        self.assertGreaterEqual(by_phase[LOWER_TO_PICK] - by_phase["HOLD"], int(duration * 1_000_000))
        self.assertEqual(list(by_phase)[-4:], ["HOLD", LOWER_TO_PICK, "RELEASE", "FINISHED"])
        arrived = next(e for e in self.payloads() if e["name"] == "move_arrived" and e["phase"] == LOWER_TO_PICK)
        handback = next(e for e in self.payloads() if e["name"] == "release_requested")
        self.assertEqual(handback["data"]["observation_ref"], arrived["data"]["observation_ref"])
        self.assertEqual([r["action"] for r in self.control_requests], ["prepare", "open", "grip", "open"])
        self.assertEqual([(r["position"], r["force"]) for r in self.control_requests if r["action"] == "open"],
                         [(1000, 20), (1000, 100)])

    def test_timed_release_accepts_the_slow_target_and_opens_after_arrival(self):
        run_id = self.start(.1, release_after_hold=True, lower_at_lift_speed=True)
        self.wait_state(run_id, "succeeded", "failed", "attention_required")
        view = self.state(run_id)
        self.assertEqual((view["state"], view["phase"]), ("succeeded", "FINISHED"))
        self.assertEqual(self.arm.arrived, ["pose:pick", "pose:lift", LOWER_TO_PICK_PATH])
        lower = next(e for e in self.payloads() if e["name"] == "move_arrived" and e["phase"] == LOWER_TO_PICK)
        release = next(e for e in self.payloads() if e["name"] == "release_requested")
        self.assertEqual(release["data"]["observation_ref"], lower["data"]["observation_ref"])
        self.assertEqual([r["action"] for r in self.control_requests], ["prepare", "open", "grip", "open"])

    def test_stopping_during_cylinder_lower_does_not_open_the_gripper(self):
        self.arm.step_s = .08
        run_id = self.start(.1, release_after_hold=True)
        self.assertTrue(wait_until(lambda: self.arm.started == ["pose:pick", "pose:lift", "pose:pick"], 6))
        self.request({"action": "stop", "run_id": run_id})
        self.wait_state(run_id, "cancelled", "attention_required")
        self.assertEqual(self.state(run_id)["state"], "cancelled")
        self.assertEqual(self.arm.arrived, ["pose:pick", "pose:lift"])
        self.assertEqual([r["action"] for r in self.control_requests], ["prepare", "open", "grip"])
        self.assertNotIn("release_requested", [e["name"] for e in self.payloads()])

    def start_requiring_home(self, *, auto_return_home=False):
        replies = []
        self.manager.handlers()["scenario/request"](
            {"action": "start", "scenario_id": "hold-arm-v1",
             "args": {"hold_seconds": .05, "require_home": True, "auto_return_home": auto_return_home},
             "devices": DEVICES, "context": "mock"}, lambda *response: replies.append(response), GUI)
        return replies[0][2]["run_id"], replies

    def start_from_current(self):
        replies = []
        self.manager.handlers()["scenario/request"](
            {"action": "start", "scenario_id": "hold-arm-v1", "devices": DEVICES, "context": "mock",
             "args": {"start_from_current": True, "hold_seconds": .05,
                      "pause_seconds": .01, "grasp_settle_seconds": .01}},
            lambda *response: replies.append(response), GUI)
        return replies[0][2]["run_id"], replies

    def test_direct_start_from_off_home_opens_before_first_pick_move(self):
        self.arm.pose = "pose:lift"
        self.gripper.auto_home_open_force = lambda *_: 23
        move = self.arm.move
        commands_at_move = []

        def observe_move(target, should_abort):
            commands_at_move.append((target, [request["action"] for request in self.control_requests]))
            return move(target, should_abort)

        with patch.object(self.arm, "move", side_effect=observe_move):
            run_id, replies = self.start_from_current()
            self.wait_state(run_id, "succeeded", "failed", "attention_required")

        self.assertEqual(self.state(run_id)["state"], "succeeded")
        self.assertEqual(replies[-1][0], "applied")
        self.assertEqual(replies[-1][2]["state"], "running")
        self.assertEqual(self.moves_before_ready, [[]])
        self.assertEqual(self.arm.started, ["pose:pick", "pose:lift"])
        self.assertEqual(commands_at_move[0], ("pose:pick", ["prepare", "open"]))
        self.assertEqual([(r["position"], r["force"]) for r in self.control_requests if r["action"] == "open"],
                         [(1000, 23)])
        self.assertEqual([e["data"]["to_phase"] for e in self.payloads() if e["name"] == "phase_changed"],
                         ["OPEN_BEFORE_PICK", "PICK", "GRASP", "LIFT", "HOLD"])

    def test_direct_start_rejects_unconfirmed_stationary_arm_before_commands(self):
        self.arm.pose = None  # MockArm's in-motion posture has no confirmed joint target.
        run_id, replies = self.start_from_current()
        self.wait_state(run_id, "failed", "attention_required")

        self.assertEqual(self.state(run_id)["state"], "failed")
        self.assertFalse(self.state(run_id)["start_permitted"])
        self.assertEqual(set(self.state(run_id)["resources"].values()), {"released"})
        self.assertEqual(replies[-1][0], "rejected")
        self.assertEqual(replies[-1][2]["error_code"], "START_STATE_UNCONFIRMED")
        self.assertEqual(self.arm.started, [])
        self.assertEqual(self.control_requests, [])

    def test_required_home_checks_the_gripper_before_allowing_any_motion(self):
        checked = []

        def verify_gripper(target, run_id):
            checked.append((target, run_id, self.state(run_id)["state"]))
            self.assertEqual(self.arm.started, [])
            self.assertEqual(self.control_requests, [])

        self.gripper.verify_home = verify_gripper
        run_id, replies = self.start_requiring_home()
        self.wait_state(run_id, "succeeded")
        self.assertEqual(checked, [(DEVICES["gripper"], run_id, "ready")])
        self.assertEqual(replies[-1][0], "applied")

    def test_home_mismatch_rejects_the_start_and_releases_without_motion(self):
        def reject_gripper(_target, _run_id):
            raise ValueError("그리퍼 홈 위치 미확인")

        for pose in ("pose:pick", "pose:home"):
            with self.subTest(pose=pose):
                self.arm.pose = pose
                self.gripper.verify_home = reject_gripper
                run_id, replies = self.start_requiring_home()
                self.wait_state(run_id, "failed")
                self.assertEqual(replies[-1][0], "rejected")
                self.assertEqual(replies[-1][2]["error_code"], "HOME_NOT_REACHED")
                self.assertIn("로봇암" if pose == "pose:pick" else "그리퍼", replies[-1][1])
                self.assertFalse(self.state(run_id)["start_permitted"])
                self.assertEqual(set(self.state(run_id)["resources"].values()), {"released"})
                self.assertEqual(self.arm.started, [])
                self.assertEqual(self.control_requests, [])

    def test_auto_home_uses_same_run_and_skips_move_when_already_home(self):
        self.gripper.verify_home = lambda target, run_id: self.assertEqual(target, DEVICES["gripper"])
        for start_pose, expected_moves, expected_prefix in (
                ("pose:pick", ["pose:home", "pose:pick", "pose:lift"], [AUTO_RETURN_HOME, AUTO_HOME_REACHED]),
                ("pose:home", ["pose:pick", "pose:lift"], [])):
            with self.subTest(start_pose=start_pose):
                self.arm.pose = start_pose
                self.arm.started.clear()
                self.arm.arrived.clear()
                self.events.clear()
                run_id, replies = self.start_requiring_home(auto_return_home=True)
                self.wait_state(run_id, "succeeded")
                self.assertEqual(replies[-1][0], "applied")
                self.assertEqual(self.moves_before_ready[-1], [])
                self.assertEqual(self.arm.arrived, expected_moves)
                self.assertEqual({event["run_id"] for event in self.events}, {run_id})
                self.assertEqual([e["data"]["to_phase"] for e in self.payloads() if e["name"] == "phase_changed"],
                                 expected_prefix + ["OPEN_BEFORE_PICK", "PICK", "GRASP", "LIFT", "HOLD"])
                self.assertEqual(set(self.state(run_id)["resources"].values()), {"released"})

    def test_auto_home_opens_empty_gripper_without_redundant_home_move(self):
        self.gripper.auto_home_open_force = lambda *_: 21
        run_id, replies = self.start_requiring_home(auto_return_home=True)
        self.wait_state(run_id, "succeeded")
        self.assertEqual(replies[-1][0], "applied")
        self.assertEqual(self.moves_before_ready[-1], [])
        self.assertEqual(self.arm.arrived, ["pose:pick", "pose:lift"])
        self.assertEqual([e["data"]["to_phase"] for e in self.payloads() if e["name"] == "phase_changed"][:3],
                         [AUTO_OPEN_GRIPPER, AUTO_HOME_REACHED, "OPEN_BEFORE_PICK"])
        self.assertEqual([(r["position"], r["force"]) for r in self.control_requests if r["action"] == "open"],
                         [(1000, 21), (1000, 20)])

    def test_auto_home_refuses_movement_when_open_gripper_is_not_confirmed(self):
        def not_open(target, run_id):
            raise ValueError("그리퍼가 물체를 파지 중입니다")

        self.arm.pose = "pose:pick"
        self.gripper.verify_home = not_open
        run_id, replies = self.start_requiring_home(auto_return_home=True)
        self.wait_state(run_id, "failed")
        self.assertEqual(replies[-1][2]["error_code"], "HOME_NOT_REACHED")
        self.assertFalse(self.state(run_id)["start_permitted"])
        self.assertEqual(self.arm.started, [])
        self.assertEqual(self.control_requests, [])

    def test_stop_during_auto_home_does_not_start_pick_or_grasp(self):
        self.arm.pose = "pose:pick"
        self.arm.step_s = .1
        self.gripper.verify_home = lambda *_: None
        run_id, _ = self.start_requiring_home(auto_return_home=True)
        self.assertTrue(wait_until(lambda: self.arm.started == ["pose:home"], 5), self.state(run_id))
        self.request({"action": "stop", "run_id": run_id})
        self.wait_state(run_id, "cancelled", "attention_required")
        self.assertEqual(self.state(run_id)["state"], "cancelled")
        self.assertEqual(self.arm.started, ["pose:home"])
        self.assertEqual(self.control_requests, [])
        self.assertEqual(set(self.state(run_id)["resources"].values()), {"released"})

    def test_user_stop_during_hold_blocks_without_release_or_new_motion(self):
        run_id = self.start(0)
        self.assertTrue(wait_until(lambda: self.state(run_id)["phase"] == "HOLD", 10), self.state(run_id))
        time.sleep(.1)
        self.assertEqual(self.state(run_id)["state"], "running")  # 0 means user stop, not immediate completion
        self.request({"action": "stop", "run_id": run_id})
        self.wait_state(run_id, "cancelled", "attention_required")
        self.assertEqual(self.state(run_id)["state"], "cancelled")
        self.assertEqual(set(self.state(run_id)["resources"].values()), {"released"})
        names = [e["name"] for e in self.payloads()]
        self.assertNotIn("release_requested", names)
        self.assertEqual(names[-1], "run_stopped")
        self.assertEqual(self.payloads()[-1]["data"]["reason"], "cancelled")
        self.assertGreaterEqual(self.arm.stops, 1)
        self.assertEqual(self.arm.started, ["pose:pick", "pose:lift"])
        self.assertEqual(sum(r["action"] == "open" for r in self.control_requests), 1)  # only startup opening

    def test_backend_loss_during_move_stops_arm_directly_and_never_resumes(self):
        self.arm.steps, self.arm.step_s = 200, 0.01  # 2초짜리 이동
        self.spawner.stop = lambda run_id: None  # 백엔드의 중지 요청도 닿지 않는다: 시나리오 감시만으로 멈춘다
        run_id = self.start(30)
        self.assertTrue(wait_until(lambda: self.arm.started, 10))
        link = self.spawner.links[run_id]
        link.connected = False
        self.spawner.threads[run_id].join(5)
        runner = self.spawner.runners[run_id]
        self.assertEqual(runner.block_reason, "backend_lost")
        self.assertGreaterEqual(self.arm.stops, 1)  # 백엔드를 거치지 않은 팔 정지 요청
        self.assertTrue(runner.stop_evidence["observed_stopped"])
        self.assertEqual(self.arm.arrived, [])
        link.connected = True  # 재연결만으로 재개하지 않는다
        time.sleep(0.5)
        self.assertEqual(self.arm.started, ["pose:pick"])
        self.assertEqual(self.gripper.grasps, {})  # 다음 단계(파지) 요청 0
        self.wait_state(run_id, "attention_required")

    def test_rejected_handover_stops_before_lift(self):
        accept = self.gripper.request
        self.gripper.request = lambda run_id, name, *rest: (
            "rejected" if name == "grasp_ready" else accept(run_id, name, *rest))
        run_id = self.start(30)
        self.wait_state(run_id, "failed", "attention_required")
        self.assertEqual(self.state(run_id)["state"], "failed")
        self.assertEqual(self.arm.started, ["pose:pick"])  # LIFT 0
        names = [e["name"] for e in self.payloads()]
        self.assertNotIn("grasp_ready", names)  # 거절된 이벤트는 번호를 진행하지 않는다
        self.assertEqual([e["data"]["to_phase"] for e in self.payloads() if e["name"] == "phase_changed"],
                         ["OPEN_BEFORE_PICK", "PICK", "GRASP"])
        self.assertEqual(self.payloads()[-1]["data"]["reason"], "error")
        self.assertGreaterEqual(self.arm.stops, 1)

    def test_original_defaults_and_invalid_plan_are_checked_without_hardware(self):
        plan = HoldPlan()
        self.assertEqual((plan.hold_seconds, plan.grasp_position, plan.initial_force, plan.open_position),
                         (0, 363, 20, 1000))
        self.assertEqual((CORRECTION_DEFAULTS["force"], CORRECTION_DEFAULTS["max_close_delta"]), (100, 16))
        settings = CORRECTION_DEFAULTS["settings"]
        self.assertEqual((settings["min_grip_position"], settings["slip_trigger_score"],
                          settings["slip_confirm_sample_count"], settings["enable_position_relaxation"]),
                         (50, .2, 3, False))
        for args in ({"hold_seconds": True}, {"hold_seconds": -1}, {"hold_seconds": float("inf")},
                     {"hold_seconds": 3601}, {"grasp_position": 49}, {"open_position": 363},
                     {"initial_force": 19}, {"pause_seconds": float("nan")},
                     {"lower_at_lift_speed": "true"}, {"allow_grasp_loss": 1}):
            with self.assertRaises(ValueError):
                HoldPlan(**args)


class DirectStartPlanTest(unittest.TestCase):
    def test_direct_start_rejects_home_options_and_requires_full_open(self):
        for plan in (HoldPlan, PickPlacePlan):
            for options in ({"require_home": True}, {"require_home": True, "auto_return_home": True},
                            {"open_position": 900}):
                with self.subTest(plan=plan.__name__, options=options):
                    with self.assertRaisesRegex(ValueError, "start_from_current"):
                        plan(start_from_current=True, **options)
            with self.subTest(plan=plan.__name__, start_from_current="true"):
                with self.assertRaisesRegex(ValueError, "start_from_current must be a boolean"):
                    plan(start_from_current="true")


class HoldRejectionLoggingTest(unittest.TestCase):
    def test_prepare_rejection_logs_the_reason_without_response_body_or_motion(self):
        trace = []
        runner = SimpleNamespace(connect=lambda: trace.append("connected"),
                                 finish=lambda reason: trace.append(("finished", reason)),
                                 block_reason=None, arm=SimpleNamespace())
        def reject():
            raise EventRejected("SENSOR_NOT_READY", "센서 수집을 먼저 연결하세요", {"token": "private-response-body"})
        log = io.StringIO()
        with redirect_stderr(log):
            self.assertEqual(run_hold(runner, SimpleNamespace(prepare=reject)), "error")
        self.assertEqual(trace, ["connected", ("finished", "error")])
        self.assertIn("SENSOR_NOT_READY: 센서 수집을 먼저 연결하세요", log.getvalue())
        self.assertNotIn("private-response-body", log.getvalue())


class FakeService:
    def __init__(self, log, name, reply, delay=0.0):
        self.log, self.name, self.reply, self.delay = log, name, reply, delay

    def service_is_ready(self):
        return True

    def call_async(self, request):
        self.log.append(self.name)
        ready = time.monotonic() + self.delay
        return SimpleNamespace(done=lambda: time.monotonic() >= ready, cancel=lambda: None,
                               result=lambda: self.reply())


class RosArmAdapterTest(unittest.TestCase):
    """rclpy 없이 서비스 호출 순서만 본다."""

    def adapter(self, mode=5, stop_delays=None):
        """stop_delays: {"Stop": s, "RobotMode": s} 정지 노드 서비스의 응답 지연."""
        arm = RosArmAdapter.__new__(RosArmAdapter)
        arm.calls, arm.mode = [], mode
        pose = POSES["pose:pick"][0]
        replies = {"MovJ": lambda: SimpleNamespace(res=0), "Stop": lambda: SimpleNamespace(res=0),
                   "RobotMode": lambda: SimpleNamespace(res=0, robot_return=f"0,{{{arm.mode}}},RobotMode();"),
                   "GetAngle": lambda: SimpleNamespace(res=0, robot_return="0,{%s},GetAngle();" % ",".join(map(str, pose)))}
        delays = stop_delays or {}
        arm._clients = {n: FakeService(arm.calls, n, replies[n]) for n in ("MovJ", "GetAngle", "RobotMode")}
        arm._stop_clients = {n: FakeService(arm.calls, "stop:" + n, replies[n], delays.get(n, 0.0))
                             for n in ("Stop", "RobotMode")}
        arm._executor = arm._stop_executor = SimpleNamespace(spin_once=lambda timeout_sec: time.sleep(timeout_sec),
                                                             shutdown=lambda timeout_sec: arm.calls.append("close"))
        arm._node = arm._stop_node = SimpleNamespace(destroy_node=lambda: None)
        arm._rclpy, arm._context = SimpleNamespace(shutdown=lambda context: None), None
        request = lambda: SimpleNamespace(param_value=[])
        arm._srv = SimpleNamespace(**{n: SimpleNamespace(Request=request) for n in ("MovJ", "GetAngle", "RobotMode", "Stop")})
        arm._stop_lock, arm.commanded, arm._closed = threading.Lock(), False, False
        return arm

    def test_move_observes_arrival_and_stop_reports_requested_acknowledged_observed(self):
        arm = self.adapter()
        self.assertTrue(arm.move("pose:pick", lambda: False).startswith("GetAngle:90.0,24.5"))
        self.assertEqual(arm.calls[0], "MovJ")
        evidence = arm.stop()
        self.assertEqual((evidence["requested"], evidence["acknowledged"], evidence["observed_stopped"]),
                         (True, True, True))
        self.assertIn("stop:Stop", arm.calls)

    def test_startup_and_hold_monitor_only_query_arm_state_and_reject_unexpected_motion(self):
        arm = self.adapter()
        arm.prepare(lambda: False)
        arm.verify_stationary(lambda: False)
        self.assertEqual(arm.calls, ["RobotMode", "RobotMode"])
        self.assertFalse(arm.commanded)
        arm.mode = 7
        with self.assertRaisesRegex(RuntimeError, "Unexpected arm motion"):
            arm.verify_stationary(lambda: False)
        with self.assertRaisesRegex(RuntimeError, "already be enabled and idle"):
            arm.prepare(lambda: False)

    def test_home_preflight_only_reads_stationary_home_joint_observations(self):
        arm = self.adapter()
        with self.assertRaisesRegex(ValueError, "홈 자세"):
            arm.verify_home(lambda: False)
        self.assertFalse(arm.commanded)
        arm.calls.clear()
        arm._clients["GetAngle"].reply = lambda: SimpleNamespace(
            res=0, robot_return="0,{%s},GetAngle();" % ",".join(map(str, ARM_HOME_JOINTS)))
        arm.verify_home(lambda: False)
        self.assertEqual(arm.calls, ["RobotMode", "GetAngle"] * 3)
        self.assertFalse(arm.commanded)
        arm.calls.clear()
        with self.assertRaises(Blocked):
            arm.verify_home(lambda: True)
        self.assertEqual(arm.calls, [])

    def test_auto_home_preflight_distinguishes_stationary_off_home_from_unknown(self):
        arm = self.adapter()
        self.assertEqual(arm.home_readiness(lambda: False), ARM_IDLE_OFF_HOME)
        self.assertEqual(arm.calls, ["RobotMode", "GetAngle"] * 3)
        arm.calls.clear()
        arm.mode = 7
        with self.assertRaisesRegex(ValueError, "정지"):
            arm.home_readiness(lambda: False)
        self.assertEqual(arm.calls, ["RobotMode"])
        self.assertFalse(arm.commanded)

    def test_direct_preflight_rejects_motion_or_changing_angles_without_commands(self):
        arm = self.adapter()
        self.assertEqual(arm.stationary_readiness(lambda: False), ARM_STATIONARY)
        self.assertEqual(arm.calls, ["RobotMode", "GetAngle"] * 3)

        arm.calls.clear()
        arm.mode = 7
        with self.assertRaisesRegex(ValueError, "정지"):
            arm.stationary_readiness(lambda: False)
        self.assertEqual(arm.calls, ["RobotMode"])

        arm.calls.clear()
        arm.mode = 5
        drift = iter([90, 91, 92])
        arm._clients["GetAngle"].reply = lambda: SimpleNamespace(
            res=0, robot_return=f"0,{{{next(drift)},24.5,120,-55,-150,0}},GetAngle();")
        with self.assertRaisesRegex(ValueError, "자세가 변하고"):
            arm.stationary_readiness(lambda: False)
        self.assertEqual(arm.calls, ["RobotMode", "GetAngle"] * 3)
        self.assertFalse(arm.commanded)

    def test_home_preflight_shares_one_bounded_budget_across_ros_services(self):
        arm = self.adapter()
        now = 0.0
        budgets = []

        def advance(seconds):
            nonlocal now
            now += seconds

        def call(name, request, check, *, timeout):
            budgets.append(timeout)
            advance(2.4 if timeout > 2.4 else timeout + .01)
            check()
            return SimpleNamespace(robot_return="5" if name == "RobotMode"
                                   else ",".join(map(str, ARM_HOME_JOINTS)))

        arm._call = call
        with patch("scenarios.hold.time", SimpleNamespace(monotonic=lambda: now, sleep=advance)):
            with self.assertRaisesRegex(TimeoutError, "Arm home observation timed out"):
                arm.verify_home(lambda: False)
        self.assertEqual(budgets[:2], [3.0, 3.0])
        self.assertTrue(0 < budgets[2] < 2.0)
        self.assertEqual(len(budgets), 3)

    def test_blocked_before_command_sends_no_motion_and_observes_without_stop(self):
        arm = self.adapter()
        with self.assertRaises(Blocked):
            arm.move("pose:pick", lambda: True)
        self.assertNotIn("MovJ", arm.calls)
        evidence = arm.stop()
        self.assertEqual((evidence["requested"], evidence["observed_stopped"]), (False, True))
        self.assertNotIn("stop:Stop", arm.calls)

    def test_stop_without_idle_observation_is_not_reported_as_stopped(self):
        arm = self.adapter(mode=7)
        arm.commanded = True
        evidence = arm.stop()
        self.assertEqual((evidence["requested"], evidence["acknowledged"], evidence["observed_stopped"]),
                         (True, True, False))
        self.assertTrue(evidence["error"])

    def test_slow_stop_replies_settle_evidence_before_the_run_stopped_deadline(self):
        # 리뷰 재현값: Stop 1.9 s, RobotMode 0.9 s. 관측 3회는 기한 안에 못 끝나도 응답 확인은 보고 전에 정해진다.
        arm = self.adapter(stop_delays={"Stop": 1.9, "RobotMode": 0.9})
        arm.commanded = True
        started = time.monotonic()
        evidence = arm.stop()
        self.assertLess(time.monotonic() - started, STOP_RESULT_WAIT_S)
        self.assertEqual((evidence["requested"], evidence["acknowledged"], evidence["observed_stopped"]),
                         (True, True, False))
        self.assertTrue(evidence["error"])

    def test_slow_stop_replies_within_the_budget_are_confirmed(self):
        arm = self.adapter(stop_delays={"Stop": 0.3, "RobotMode": 0.3})
        arm.commanded = True
        evidence = arm.stop()
        self.assertEqual((evidence["acknowledged"], evidence["observed_stopped"], evidence["error"]),
                         (True, True, None))

    def test_a_reply_that_lands_after_the_deadline_is_not_accepted(self):
        # 리뷰 재현: spin_once 대기 중 마감이 지나고 그 사이 준비된 응답도 시간 초과로 본다.
        arm, landed = self.adapter(), []
        arm._stop_clients["Stop"].call_async = lambda request: SimpleNamespace(
            done=lambda: bool(landed), cancel=lambda: None, result=lambda: SimpleNamespace(res=0))
        arm._stop_executor = SimpleNamespace(spin_once=lambda timeout_sec: (time.sleep(.2), landed.append(1)))
        with self.assertRaises(TimeoutError):
            arm._call("Stop", arm._srv.Stop.Request(), lambda: None, stop=True, timeout=.1)
        self.assertTrue(landed)

    def test_close_waits_for_an_in_flight_stop_and_later_stops_send_nothing(self):
        arm = self.adapter(stop_delays={"Stop": 0.3, "RobotMode": 0.1})
        arm.commanded = True
        result = {}
        stopper = threading.Thread(target=lambda: result.update(arm.stop()))
        stopper.start()
        self.assertTrue(wait_until(lambda: "stop:Stop" in arm.calls, 1.0))
        arm.close()
        stopper.join(STOP_BUDGET_S + 1)
        self.assertTrue(result["observed_stopped"])
        self.assertEqual(arm.calls[-2:], ["close", "close"])  # 두 executor 정리는 정지 관측이 끝난 뒤
        calls = list(arm.calls)
        self.assertIn("closed", arm.stop()["error"])
        self.assertEqual(arm.calls, calls)

    def test_mock_context_never_builds_the_ros_adapter(self):
        self.assertIsInstance(make_arm({"context": "mock"}), MockArm)
        with self.assertRaises(ValueError):
            make_arm({"context": "replay"})

    def test_live_requires_the_reserved_arm_to_map_to_a_ros_namespace(self):
        self.assertEqual(SPEC["contexts"], ["mock", "live"])
        for robot in ("robot:arm_a", "robot:arm_b"):
            with self.assertRaises(ValueError):
                make_arm({"context": "live", "devices": {"robot": robot, "gripper": "gripper:arm_a"}})


if __name__ == "__main__":
    unittest.main()
