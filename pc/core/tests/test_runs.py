"""실행 관리자 시험 (S15P31C105-290). 가짜 시계·모의 그리퍼·가짜 자식 생성기로 계약 7절의 이상 흐름을 재생한다.

모의 입력 시험이다. 실물 팔·그리퍼 정지나 실제 지연은 확인하지 않는다.
"""

import unittest

from core.launcher.liveness import ManagementWatch, Timing
from core.launcher.mock import Caller, MockGripper
from core.launcher.mock_hold import SPEC
from core.launcher.registry import ScenarioSpec
from core.launcher.runs import RunManager

TIMING = Timing(heartbeat_s=0.25, expiry_s=1.5, scenario_ready_s=15, stop_s=5, mgmt_period_s=0.25, mgmt_expiry_s=1.5)
GUI = Caller("gui", "gui-1", frozenset({"observe", "drive"}))
DEVICES = {"robot": "robot:arm_a", "gripper": "gripper:arm_a"}
MOUNTS = {"gripper:arm_a": "robot:arm_a", "gripper:arm_b": "robot:arm_b"}  # 설치 매핑의 장착 관계
OBSERVED = {"requested": True, "acknowledged": True, "observed_stopped": True, "observation_ref": "o", "error": None}


class Clock:
    def __init__(self):
        self.t = 100.0

    def __call__(self):
        return self.t


class Spawner:
    def __init__(self, fail=False):
        self.spawned, self.stopped, self.fail = [], [], fail

    def spawn(self, run):
        if self.fail:
            raise OSError("기동 실패 모의")
        self.spawned.append(run)

    def stop(self, run_id):
        self.stopped.append(run_id)


class RunManagerTest(unittest.TestCase):
    def setUp(self):
        self.clock = Clock()
        self.spawner = Spawner()
        self.gripper = MockGripper()
        self.events, self.arm_stops = [], []
        self.watch = ManagementWatch("l1", "b1", TIMING, self.clock)
        spec = ScenarioSpec.from_dict(SPEC)
        grip_only = ScenarioSpec.from_dict({**SPEC, "scenario_id": "grip-v1", "required_roles": ["gripper"],
                                            "phases": ["GRASP"], "barrier_phase": None, "listed": False})
        self.rm = RunManager({spec.scenario_id: spec, grip_only.scenario_id: grip_only}, spawner=self.spawner,
                             handover=self.gripper, launcher=self.watch, emit=self.events.append,
                             arm_stop=self.arm_stop, timing=TIMING, now=self.clock, mounts=MOUNTS)
        self.h = self.rm.handlers()
        self.seq = {}

    def arm_stop(self, robot, done):
        self.arm_stops.append(robot)
        done(OBSERVED)

    def launcher_ok(self):
        request = self.rm.launcher_request()
        if request is not None:
            self.assertTrue(self.watch.answer({**request, "type": "mgmt_hb_res", "state": "ok"}))
        self.rm.tick()

    def advance(self, seconds):
        self.clock.t += seconds

    def call(self, kind, body, caller):
        out = []
        self.h[kind](body, lambda *r: out.append(r), caller)
        return out

    def start(self, devices=DEVICES, caller=GUI):
        return self.call("scenario/request", {"action": "start", "scenario_id": "hold-v1", "args": {},
                                              "devices": devices, "context": "mock"}, caller)

    def child(self, run_id):
        return Caller("scenario", f"s-{run_id}", frozenset({"observe", "drive"}), run_id)

    def beat(self, run_id, seq, challenge, reply_to):
        return self.call("scenario/heartbeat", {"run_id": run_id, "heartbeat_seq": seq, "challenge": challenge,
                                                "reply_to": reply_to, "state": "running"}, self.child(run_id))[-1]

    def running(self):
        """시작 → 양방향 heartbeat → ready로 running까지 간 run_id."""
        self.launcher_ok()
        replies = self.start()
        run_id = replies[-1][2]["run_id"]
        first = self.beat(run_id, 0, "c0", None)
        self.beat(run_id, 1, "c1", first[2]["backend_challenge"])
        self.assertEqual(replies[-1][:1], ("applied",))  # 준비 확인 뒤에 시작 요청을 마친다
        ready = self.call("scenario/request", {"action": "ready", "run_id": run_id, "readiness_ref": "x"},
                          self.child(run_id))[-1]
        self.assertEqual(ready[2]["start_permitted"], True)
        return run_id

    def event(self, run_id, name, data, phase=None, grasp=None, seq=None, caller=None):
        n = self.seq.get(run_id, 0) if seq is None else seq
        body = {"run_id": run_id, "event_seq": n, "name": name,
                "phase": phase if phase is not None else self.rm.run(run_id)["phase"],
                "target_source": DEVICES["gripper"], "robot_source": DEVICES["robot"],
                "grasp_id": grasp[0] if grasp else None, "handover_gen": grasp[1] if grasp else None,
                "occurred_mono_us": 1, "data": data}
        res = self.call("scenario/event", body, caller or self.child(run_id))[-1]
        if seq is None and res[0] != "rejected":
            self.seq[run_id] = n + 1
        return res, body

    def phase(self, run_id, to):
        return self.event(run_id, "phase_changed", {"from_phase": self.rm.run(run_id)["phase"], "to_phase": to}, to)[0]

    def grasped(self, run_id):
        """PICK → GRASP → initial_grasp → grasp_ready 인계 요청까지."""
        self.phase(run_id, "PICK")
        self.phase(run_id, "GRASP")
        grasp = self.gripper.grip(DEVICES["gripper"])
        self.event(run_id, "initial_grasp", {"observation_ref": "o", "approved_target_ref": "t"}, grasp=grasp)
        res, body = self.event(run_id, "grasp_ready", {"observation_ref": "o", "inputs": []}, grasp=grasp)
        return grasp, res, body

    # 시작·예약

    def test_start_needs_launcher_liveness_and_drive_grant(self):
        self.assertEqual(self.start()[-1][2]["error_code"], "LAUNCHER_UNAVAILABLE")
        self.launcher_ok()
        observer = Caller("gui", "viewer", frozenset({"observe"}))
        self.assertEqual(self.start(caller=observer)[-1][2]["error_code"], "CALLER_SCOPE")
        self.assertEqual(self.start(caller=self.child("r-x"))[-1][2]["error_code"], "CALLER_SCOPE")
        self.assertEqual(self.spawner.spawned, [])

    def test_start_rejects_unregistered_args_context_and_live(self):
        self.launcher_ok()
        cases = [({"scenario_id": "nope"}, "UNKNOWN_SCENARIO"), ({"args": {"cmd": "rm"}}, "BAD_ARGS"),
                 ({"context": "other"}, "BAD_CONTEXT"), ({"devices": {"robot": "robot:arm_a"}}, "BAD_DEVICES")]
        for change, code in cases:
            body = {"action": "start", "scenario_id": "hold-v1", "args": {}, "devices": DEVICES, "context": "mock",
                    **change}
            self.assertEqual(self.call("scenario/request", body, GUI)[-1][2]["error_code"], code)
        self.assertEqual(self.spawner.spawned, [])

    def test_same_arm_with_other_gripper_is_rejected_without_partial_reservation(self):
        run_id = self.running()
        replies = self.start({"robot": "robot:arm_a", "gripper": "gripper:arm_b"})
        self.assertEqual(replies[-1][2]["error_code"], "RESOURCE_CONFLICT")
        self.assertEqual(replies[-1][2]["conflicts"], [run_id])
        self.assertEqual(len(self.spawner.spawned), 1)
        self.assertNotIn("gripper:arm_b", self.rm._held)

    def grip_only(self, gripper):
        return self.call("scenario/request", {"action": "start", "scenario_id": "grip-v1", "args": {},
                                              "devices": {"gripper": gripper}, "context": "mock"}, GUI)[-1]

    def test_mounted_gripper_only_scenario_conflicts_with_running_arm_scenario(self):
        run_id = self.running()  # robot:arm_a + gripper:arm_a 이동 시나리오
        reply = self.grip_only("gripper:arm_a")
        self.assertEqual((reply[2]["error_code"], reply[2]["conflicts"]), ("RESOURCE_CONFLICT", [run_id]))
        self.assertEqual(len(self.spawner.spawned), 1)

    def test_arm_scenario_conflicts_with_running_scenario_on_its_mounted_gripper(self):
        self.launcher_ok()
        first = self.grip_only("gripper:arm_a")[2]["run_id"]
        self.assertEqual(self.rm.run(first)["resources"], {"gripper:arm_a": "reserved", "robot:arm_a": "reserved"})
        reply = self.start({"robot": "robot:arm_a", "gripper": "gripper:arm_b"})[-1]
        self.assertEqual((reply[2]["error_code"], reply[2]["conflicts"]), ("RESOURCE_CONFLICT", [first]))
        self.assertNotIn("gripper:arm_b", self.rm._held)  # 부분 예약 없음

    def test_unrelated_hardware_starts_alongside(self):
        self.running()
        self.assertEqual(self.grip_only("gripper:arm_b")[0], "accepted")
        self.assertEqual(self.grip_only("gripper:free")[0], "accepted")  # 장착 관계가 없는 그리퍼

    def test_attention_required_bundle_rejects_gripper_only_scenario(self):
        run_id = self.running()
        self.advance(1.6)
        self.launcher_ok()
        self.rm.child_exited(run_id, 0)
        self.assertEqual(self.rm.run(run_id)["state"], "attention_required")
        self.assertEqual(self.grip_only("gripper:arm_a")[2]["error_code"], "RESOURCE_CONFLICT")

    def test_unlisted_scenario_is_listed_with_flag_and_still_startable(self):
        self.launcher_ok()
        listing = self.call("scenario/request", {"action": "list"}, GUI)[-1][2]["scenarios"]
        self.assertEqual({s["scenario_id"]: s["listed"] for s in listing}, {"hold-v1": True, "grip-v1": False})
        self.assertEqual(self.grip_only("gripper:arm_b")[0], "accepted")  # 숨김이 실행 권한을 막지 않는다

    def test_spawn_failure_returns_reservation(self):
        self.launcher_ok()
        self.spawner.fail = True
        reply = self.start()[-1]
        self.assertEqual(reply[2]["error_code"], "SPAWN_FAILED")
        self.assertEqual(self.rm.run(reply[2]["run_id"])["resources"], {s: "released" for s in DEVICES.values()})
        self.spawner.fail = False
        self.assertEqual(self.start()[-1][0], "accepted")

    # 생존 확인

    def test_ready_needs_both_directions_confirmed(self):
        self.launcher_ok()
        run_id = self.start()[-1][2]["run_id"]
        first = self.beat(run_id, 0, "c0", None)
        self.assertEqual(first[2]["peer_state"], "starting")  # 첫 교환만으로는 자식 생존을 세지 않는다
        ready = self.call("scenario/request", {"action": "ready", "run_id": run_id, "readiness_ref": "x"},
                          self.child(run_id))[-1]
        self.assertEqual(ready[2]["error_code"], "NOT_READY")
        self.assertEqual(self.beat(run_id, 1, "c1", first[2]["backend_challenge"])[2]["peer_state"], "ready")

    def test_stale_or_repeated_heartbeat_does_not_extend_liveness(self):
        run_id = self.running()
        self.assertEqual(self.beat(run_id, 2, "c2", "old")[2]["error_code"], "STALE_HEARTBEAT")
        last = self.rm._runs[run_id].hb_last_valid
        self.advance(1.0)
        repeated = self.beat(run_id, 1, "c1", None)  # 마지막 교환 재전송: 원래 응답
        self.assertEqual(repeated[0], "applied")
        self.assertEqual(self.rm._runs[run_id].hb_last_valid, last)
        self.assertEqual(self.beat(run_id, 0, "c0", None)[2]["error_code"], "HEARTBEAT_SEQUENCE")

    def test_late_heartbeat_after_expiry_does_not_revive(self):
        run_id = self.running()
        self.advance(1.6)
        self.launcher_ok_without_tick()
        challenge = self.rm._runs[run_id].hb_backend_challenge
        res = self.beat(run_id, 2, "c2", challenge)
        self.assertEqual(res[2]["peer_state"], "stopping")
        self.assertEqual(self.rm.run(run_id)["stop_cause"], "disconnect")

    def launcher_ok_without_tick(self):
        request = self.rm.launcher_request()
        if request is not None:
            self.watch.answer({**request, "type": "mgmt_hb_res", "state": "ok"})
        self.rm._last_tick = self.clock.t  # 관리 작업은 살아 있다(tick의 만료 처리 전 상황을 만든다)

    def test_stalled_manager_does_not_answer_heartbeat(self):
        run_id = self.running()
        self.advance(1.6)  # tick이 돌지 않음
        res = self.beat(run_id, 2, "c2", self.rm._runs[run_id].hb_backend_challenge)
        self.assertEqual(res[2]["error_code"], "BACKEND_UNHEALTHY")

    # 이벤트

    def test_event_from_other_run_or_body_mismatch_is_rejected(self):
        run_id = self.running()
        res, _ = self.event(run_id, "phase_changed", {"from_phase": None, "to_phase": "PICK"}, "PICK",
                            caller=self.child("r-other"))
        self.assertEqual(res[2]["error_code"], "RUN_MISMATCH")
        gui = self.call("scenario/event", {"run_id": run_id}, GUI)[-1]
        self.assertEqual(gui[2]["error_code"], "CALLER_SCOPE")
        self.assertEqual(self.rm.run(run_id)["next_event_seq"], 0)

    def test_sequence_gap_and_reversal_are_rejected_without_state_change(self):
        run_id = self.running()
        res, _ = self.event(run_id, "phase_changed", {"from_phase": None, "to_phase": "PICK"}, "PICK", seq=1)
        self.assertEqual((res[2]["error_code"], res[2]["expected_event_seq"]), ("EVENT_SEQUENCE", 0))
        self.phase(run_id, "PICK")
        res, _ = self.event(run_id, "phase_changed", {"from_phase": "PICK", "to_phase": "GRASP"}, "GRASP", seq=0)
        self.assertEqual(res[2]["error_code"], "EVENT_SEQUENCE")
        self.assertEqual(self.rm.run(run_id)["phase"], "PICK")
        self.assertEqual(len(self.events), 1)

    def test_phase_skip_is_rejected(self):
        run_id = self.running()
        self.phase(run_id, "PICK")
        res, _ = self.event(run_id, "phase_changed", {"from_phase": "PICK", "to_phase": "LIFT"}, "LIFT")
        self.assertEqual(res[2]["error_code"], "PHASE")

    def test_repeated_handover_event_only_queries_and_never_hands_over_twice(self):
        self.gripper.handover_polls = 2
        run_id = self.running()
        grasp, res, body = self.grasped(run_id)
        self.assertEqual(res[0], "accepted")
        again = self.call("scenario/event", body, self.child(run_id))  # 다른 req_id로 같은 마지막 이벤트
        self.assertEqual(again[-1][0], "accepted")
        self.assertEqual(len(self.gripper.handover_requests), 1)
        self.assertEqual(self.phase(run_id, "LIFT")[2]["error_code"], "HANDOVER_PENDING")
        self.rm.tick()  # 모의 모듈이 applied가 된다
        done = self.call("scenario/event", body, self.child(run_id))[-1]
        self.assertEqual(done[0], "applied")
        self.assertEqual(len(self.gripper.handover_requests), 1)

    def test_pending_handover_reply_completes_original_request(self):
        self.gripper.handover_polls = 1
        run_id = self.running()
        replies = []
        self.phase(run_id, "PICK")
        self.phase(run_id, "GRASP")
        grasp = self.gripper.grip(DEVICES["gripper"])
        self.event(run_id, "initial_grasp", {"observation_ref": "o", "approved_target_ref": "t"}, grasp=grasp)
        body = {"run_id": run_id, "event_seq": self.seq[run_id], "name": "grasp_ready", "phase": "GRASP",
                "target_source": DEVICES["gripper"], "robot_source": DEVICES["robot"], "grasp_id": grasp[0],
                "handover_gen": grasp[1], "occurred_mono_us": 1, "data": {"observation_ref": "o", "inputs": []}}
        self.h["scenario/event"](body, lambda *r: replies.append(r), self.child(run_id))
        self.rm.tick()
        self.assertEqual([r[0] for r in replies], ["accepted", "applied"])

    def test_stale_grasp_and_handover_generation_are_rejected(self):
        run_id = self.running()
        self.phase(run_id, "PICK")
        self.phase(run_id, "GRASP")
        grasp = self.gripper.grip(DEVICES["gripper"])
        res, _ = self.event(run_id, "initial_grasp", {"observation_ref": "o", "approved_target_ref": "t"},
                            grasp=("g-old", 0))
        self.assertEqual(res[2]["error_code"], "STALE_GRASP")
        res, _ = self.event(run_id, "initial_grasp", {"observation_ref": "o", "approved_target_ref": "t"},
                            grasp=(grasp[0], 7))
        self.assertEqual(res[2]["error_code"], "STALE_HANDOVER")
        self.assertEqual(self.gripper.handover_requests, [])

    def test_lift_waits_for_handover_and_detection_ready(self):
        self.gripper.ready = False
        run_id = self.running()
        self.phase(run_id, "PICK")
        self.phase(run_id, "GRASP")
        self.assertEqual(self.phase(run_id, "LIFT")[2]["error_code"], "BARRIER")  # 인계 전
        grasp = self.gripper.grip(DEVICES["gripper"])
        self.event(run_id, "initial_grasp", {"observation_ref": "o", "approved_target_ref": "t"}, grasp=grasp)
        self.event(run_id, "grasp_ready", {"observation_ref": "o", "inputs": []}, grasp=grasp)
        self.assertEqual(self.phase(run_id, "LIFT")[2]["error_code"], "BARRIER")  # 감지 준비 전
        self.gripper.ready = True
        self.assertEqual(self.phase(run_id, "LIFT")[0], "applied")

    # 중지·단절

    def test_user_stop_releases_only_after_observed_stop_and_child_exit(self):
        run_id = self.running()
        stop = self.call("scenario/request", {"action": "stop", "run_id": run_id}, GUI)
        self.assertEqual(stop[-1][0], "accepted")
        self.assertEqual(self.spawner.stopped, [run_id])
        self.assertEqual(self.gripper.ended, [run_id])
        self.event(run_id, "run_stopped", {"reason": "cancelled", "stop_evidence": {DEVICES["robot"]: OBSERVED}})
        self.assertEqual(self.rm.run(run_id)["state"], "stopping")  # 자식 종료 전
        self.rm.child_exited(run_id, 0)
        view = self.rm.run(run_id)
        self.assertEqual((view["state"], set(view["resources"].values())), ("cancelled", {"released"}))
        self.assertEqual(self.start()[-1][0], "accepted")

    def test_stop_without_observed_arm_stop_waits_for_attention(self):
        run_id = self.running()
        self.call("scenario/request", {"action": "stop", "run_id": run_id}, GUI)
        self.event(run_id, "run_stopped", {"reason": "cancelled", "stop_evidence": {
            DEVICES["robot"]: {**OBSERVED, "observed_stopped": False}}})
        self.rm.child_exited(run_id, 0)
        self.assertEqual(self.rm.run(run_id)["state"], "attention_required")
        self.assertEqual(self.start()[-1][2]["error_code"], "RESOURCE_CONFLICT")

    def test_forced_exit_during_stop_is_attention_even_with_evidence(self):
        run_id = self.running()
        self.call("scenario/request", {"action": "stop", "run_id": run_id}, GUI)
        self.event(run_id, "run_stopped", {"reason": "cancelled", "stop_evidence": {DEVICES["robot"]: OBSERVED}})
        self.rm.child_exited(run_id, 1, forced=True)
        self.assertEqual(self.rm.run(run_id)["state"], "attention_required")
        self.assertEqual(self.arm_stops, [DEVICES["robot"]])

    def test_child_reported_backend_loss_is_not_a_clean_stop(self):
        run_id = self.running()
        self.event(run_id, "run_stopped", {"reason": "backend_lost", "stop_evidence": {DEVICES["robot"]: OBSERVED}})
        self.rm.child_exited(run_id, 0)
        view = self.rm.run(run_id)
        self.assertEqual((view["state"], view["stop_cause"]), ("attention_required", "disconnect"))
        self.assertEqual(self.arm_stops, [DEVICES["robot"]])

    def test_nonzero_exit_after_completed_report_is_attention(self):
        run_id = self.running()
        self.event(run_id, "run_stopped", {"reason": "completed", "stop_evidence": {DEVICES["robot"]: OBSERVED}})
        self.rm.child_exited(run_id, 1)  # 보고 뒤 정리 중 비정상 종료
        self.assertEqual(self.rm.run(run_id)["state"], "attention_required")

    def test_child_disconnect_stops_run_and_requests_independent_arm_stop(self):
        run_id = self.running()
        self.advance(1.6)
        self.launcher_ok()
        view = self.rm.run(run_id)
        self.assertEqual((view["state"], view["stop_cause"]), ("stopping", "disconnect"))
        self.assertEqual(self.arm_stops, [DEVICES["robot"]])
        self.assertEqual(self.gripper.ended, [run_id])
        self.rm.child_exited(run_id, 0)
        view = self.rm.run(run_id)
        self.assertEqual(view["state"], "attention_required")  # 독립 정지가 관측돼도 단절은 확인 대기
        self.assertTrue(view["arm_evidence"]["observed_stopped"])
        self.assertEqual(set(view["resources"].values()), {"attention_required"})

    def test_child_exit_before_start_barrier_releases(self):
        self.launcher_ok()
        run_id = self.start()[-1][2]["run_id"]
        self.rm.child_exited(run_id, 1)
        self.assertEqual(self.rm.run(run_id)["state"], "failed")
        self.assertEqual(self.arm_stops, [])
        self.assertEqual(self.start()[-1][0], "accepted")

    def test_launcher_loss_stops_runs_and_recovery_does_not_resume(self):
        run_id = self.running()
        self.advance(1.6)
        self.rm._runs[run_id].hb_last_valid = self.clock.t  # 시나리오 heartbeat는 정상
        self.rm.tick()
        self.assertEqual(self.rm.run(run_id)["stop_cause"], "launcher_lost")
        self.assertEqual(self.start({"robot": "robot:b", "gripper": "gripper:b"})[-1][2]["error_code"],
                         "LAUNCHER_UNAVAILABLE")
        self.launcher_ok()  # 런처 응답 복구
        self.assertEqual(self.rm.run(run_id)["state"], "stopping")
        ready = self.call("scenario/request", {"action": "ready", "run_id": run_id, "readiness_ref": "x"},
                          self.child(run_id))[-1]
        self.assertEqual(ready[2]["error_code"], "NOT_READY")

    def test_stop_timeout_without_child_exit_is_attention(self):
        run_id = self.running()
        self.call("scenario/request", {"action": "stop", "run_id": run_id}, GUI)
        self.advance(5.1)
        self.launcher_ok()
        self.assertEqual(self.rm.run(run_id)["state"], "attention_required")
        self.assertEqual(self.arm_stops, [DEVICES["robot"]])


if __name__ == "__main__":
    unittest.main()
