"""모의 Hold 흐름 통합 시험 (S15P31C105-290). 실행 관리자·시나리오 실행기·모의 팔/그리퍼를 스레드로 함께 돌린다.

모의 입력 시험이다. Gateway·런처 프로세스·실물 팔/그리퍼 정지는 쓰지 않는다. 주기 50ms·만료 400ms로 줄여 돌린다.
"""

import threading
import time
import unittest

from core.launcher.mock import Caller, DirectLink, MockArm, ThreadSpawner
from core.launcher.mock_hold import answer_launcher, build, run_hold
from core.launcher.processes import wait_until

GUI = Caller("gui", "gui-1", frozenset({"observe", "drive"}))
DEVICES = {"robot": "robot:arm_a", "gripper": "gripper:arm_a"}
HB, EXPIRY = 0.05, 0.4


class HoldFlowTest(unittest.TestCase):
    def setUp(self):
        self.manager, self.spawner, self.arm, self.gripper, self.events = build(HB, EXPIRY, handover_polls=2)
        self.stop_launcher = threading.Event()
        self.addCleanup(self.stop_launcher.set)
        threading.Thread(target=answer_launcher, args=(self.manager, self.stop_launcher, HB), daemon=True).start()
        self.assertTrue(wait_until(self.manager.launcher.alive, 2))

    def request(self, body):
        out = []
        self.manager.handlers()["scenario/request"](body, lambda *r: out.append(r), GUI)
        return out

    def start(self, args=None):
        replies = self.request({"action": "start", "scenario_id": "hold-v1", "args": args or {},
                                "devices": DEVICES, "context": "mock"})
        self.assertNotEqual(replies[-1][0], "rejected", replies)
        return replies[-1][2]["run_id"]

    def state(self, run_id):
        return self.manager.run(run_id)

    def names(self):
        return [e["payload"]["name"] for e in self.events]

    def wait_state(self, run_id, *states, timeout=10):
        self.assertTrue(wait_until(lambda: self.state(run_id)["state"] in states, timeout), self.state(run_id))

    def test_normal_flow_then_user_stop_releases_after_observed_stop(self):
        run_id = self.start()
        self.assertTrue(wait_until(lambda: self.state(run_id)["phase"] == "HOLD", 10), self.state(run_id))
        self.assertEqual(self.arm.arrived, ["pose:pick", "pose:lift"])
        self.assertEqual(len(self.gripper.handover_requests), 1)  # 인계는 한 번만
        self.request({"action": "stop", "run_id": run_id})
        self.wait_state(run_id, "cancelled", "attention_required")
        view = self.state(run_id)
        self.assertEqual(view["state"], "cancelled")
        self.assertEqual(set(view["resources"].values()), {"released"})
        self.assertEqual(self.names(), ["phase_changed", "move_started", "move_arrived", "phase_changed",
                                        "initial_grasp", "grasp_ready", "phase_changed", "move_started",
                                        "move_arrived", "phase_changed", "run_stopped"])
        self.assertEqual([e["payload"]["event_seq"] for e in self.events], list(range(11)))

    def test_lift_does_not_start_before_detection_ready(self):
        self.gripper.ready = False
        run_id = self.start()
        self.assertTrue(wait_until(lambda: self.state(run_id)["phase"] == "GRASP" and
                                   not self.state(run_id)["handover_pending"] and len(self.events) >= 6, 10))
        time.sleep(0.3)
        self.assertEqual(self.arm.started, ["pose:pick"])  # 인계 applied 뒤에도 감지 준비 전에는 LIFT 0
        self.gripper.ready = True
        self.assertTrue(wait_until(lambda: self.state(run_id)["phase"] == "HOLD", 10))
        self.request({"action": "stop", "run_id": run_id})
        self.wait_state(run_id, "cancelled")

    def test_backend_loss_during_move_blocks_and_stops_arm_without_resume(self):
        self.arm.steps, self.arm.step_s = 200, 0.01  # 2초짜리 이동
        self.spawner.stop = lambda run_id: None  # 백엔드 쪽 중지 요청도 닿지 않는다: 시나리오 감시만으로 멈춰야 한다
        run_id = self.start()
        self.assertTrue(wait_until(lambda: self.arm.started, 10))
        link = self.spawner.links[run_id]
        link.connected = False  # 이동 중 백엔드 단절(응답 없음)
        self.spawner.threads[run_id].join(5)
        runner = self.spawner.runners[run_id]
        self.assertEqual(runner.block_reason, "backend_lost")
        self.assertGreaterEqual(self.arm.stops, 1)  # 백엔드를 거치지 않은 팔 정지 요청
        self.assertEqual(self.arm.arrived, [])  # 이동이 중단됐다
        self.assertEqual(runner.stop_evidence["observed_stopped"], True)
        link.connected = True  # 재연결
        time.sleep(0.5)
        self.assertEqual(self.arm.started, ["pose:pick"])  # 자동 재개 없음
        self.wait_state(run_id, "attention_required")
        self.assertEqual(self.request({"action": "start", "scenario_id": "hold-v1", "args": {}, "devices": DEVICES,
                                       "context": "mock"})[-1][2]["error_code"], "RESOURCE_CONFLICT")

    def test_scenario_crash_after_lift_leaves_resources_waiting_for_check(self):
        def crash(runner, run):
            runner.connect()
            runner.change_phase("PICK")
            runner.move("pose:pick")
            raise RuntimeError("시나리오 비정상 종료 모의")

        self.spawner.scenario = crash
        run_id = self.start()
        self.wait_state(run_id, "attention_required")
        view = self.state(run_id)
        self.assertEqual(view["stop_cause"], "child_exit")
        self.assertTrue(view["arm_evidence"]["observed_stopped"])  # 런처/팔 독립 정지 경로 시도
        self.assertEqual(view["returncode"], 1)

    def test_stalled_control_loop_stops_heartbeat_even_if_watch_thread_lives(self):
        def stall(runner, run):
            runner.connect()
            runner.change_phase("PICK")
            time.sleep(EXPIRY * 4)  # 제어 작업만 멈춤(progress 갱신 없음)
            runner.finish("error")

        self.spawner.scenario = stall
        run_id = self.start()
        self.assertTrue(wait_until(lambda: self.state(run_id)["state"] != "running"
                                   and self.state(run_id)["phase"] == "PICK", 10))
        self.spawner.threads[run_id].join(5)
        self.assertEqual(self.spawner.runners[run_id].block_reason, "control_stalled")
        self.wait_state(run_id, "attention_required")
        self.assertEqual(self.state(run_id)["stop_cause"], "disconnect")

    def test_wrong_run_link_cannot_join_another_run(self):
        run_id = self.start()
        self.assertTrue(wait_until(lambda: self.state(run_id)["phase"] == "HOLD", 10))
        intruder = DirectLink(self.manager.handlers(),
                              Caller("scenario", "other", frozenset({"observe", "drive"}), "r-other"))
        status, _, result = intruder.send("scenario/event", {"run_id": run_id})
        self.assertEqual((status, result["error_code"]), ("rejected", "RUN_MISMATCH"))
        status, _, result = intruder.send("scenario/request", {"action": "stop", "run_id": run_id})
        self.assertEqual((status, result["error_code"]), ("rejected", "CALLER_SCOPE"))
        self.request({"action": "stop", "run_id": run_id})
        self.wait_state(run_id, "cancelled")


class RunnerEdgeTest(unittest.TestCase):
    """백엔드 없이 시나리오 실행기만 본다. 가짜 연결이 응답을 정한다."""

    class Link:
        def __init__(self, on_send=None):
            self.on_send, self.sent = on_send, []

        def send(self, kind, body):
            self.sent.append((kind, body.get("name")))
            if self.on_send:
                self.on_send(kind, body)
            return "applied", "", {"run_id": body.get("run_id"), "event_seq": body.get("event_seq")}

    def test_stop_during_move_started_response_sends_no_arm_command(self):
        from core.launcher.scenario import Blocked, ScenarioRunner
        arm = MockArm()
        holder = {}

        def on_send(kind, body):
            if body.get("name") == "move_started":
                holder["runner"].block("stop_requested")  # 응답이 오기 전에 중지가 끝났다

        runner = holder["runner"] = ScenarioRunner(self.Link(on_send), "r-1", DEVICES, arm)
        with self.assertRaises(Blocked):
            runner.move("pose:pick")
        self.assertEqual((arm.started, arm.stops), ([], 1))

    def test_finish_reports_within_timeout_when_arm_stop_hangs(self):
        from core.launcher import scenario_steps
        from core.launcher.scenario import ScenarioRunner

        class HangingArm(MockArm):
            def stop(self):
                time.sleep(5)
                return super().stop()

        link = self.Link()
        runner = ScenarioRunner(link, "r-2", DEVICES, HangingArm())
        old = scenario_steps.STOP_RESULT_WAIT_S
        scenario_steps.STOP_RESULT_WAIT_S = 0.2
        self.addCleanup(setattr, scenario_steps, "STOP_RESULT_WAIT_S", old)
        started = time.monotonic()
        runner.finish("completed")
        self.assertLess(time.monotonic() - started, 2)
        self.assertEqual(link.sent, [("scenario/event", "run_stopped")])


if __name__ == "__main__":
    unittest.main()
