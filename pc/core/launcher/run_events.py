"""scenario/event 처리: 순번·중복·단계·파지/인계 세대 검사와 인계 대기 (런처·시나리오 계약 4·5절).

RunManager(runs.py)가 상속해 쓰는 부분이다. 관리자 잠금 안에서 불리며 self.handover·emit·_now·_need·_bound_run·
_begin_stop·_try_finish를 쓴다. 거절(Reject)은 실행 상태를 바꾸지 않는다.
진행 중 인계(run.pending)는 {name, event_seq, grasp_id, gen, replies}이며, 같은 이벤트를 재전송한 요청마다 reply를 모아
완료 때 모두에게 최종 결과를 보낸다. 담당 모듈의 accepted·timeout은 미확정이라 대기로 두고 조회만 한다(재요청하지 않음).
"""

from __future__ import annotations

import copy

from .events import Reject, check_event_shape
from .run_state import (
    AUTO_HOME_REACHED, AUTO_RETURN_HOME, GRASP_EVENTS, HANDOVER_EVENTS, HOME_PREP_PHASES,
    LOWER_TO_PICK, Run, hold_has_timed_release, hold_lower_target,
)

UNSETTLED = ("accepted", "timeout")


def answer_pending(pending: dict, status: tuple) -> None:
    """진행 중 인계를 기다린 모든 요청에 최종 결과를 보낸다."""
    for reply in pending["replies"]:
        reply(*status)
    pending["replies"].clear()


class EventHandling:
    def _event(self, body, reply, caller):
        self._need(caller, "drive")
        run = self._bound_run(caller, body)
        check_event_shape(body)
        seq, name = body["event_seq"], body["name"]
        if run.last_event is not None and seq == run.last_event["event_seq"]:
            if body != run.last_event:
                raise Reject("EVENT_SEQUENCE", "같은 번호에 다른 내용", expected_event_seq=run.next_seq)
            return self._replay_last(run, reply)
        if seq != run.next_seq:
            raise Reject("EVENT_SEQUENCE", "누락·역전된 event_seq", expected_event_seq=run.next_seq)
        if run.state != "running" and not (run.state == "stopping" and name in ("error", "run_stopped")):
            raise Reject("RUN_STATE", f"이벤트를 받을 수 없는 실행 상태: {run.state}", state=run.state)
        if run.pending is not None and name not in ("error", "run_stopped"):
            raise Reject("HANDOVER_PENDING", "진행 중인 인계/반환이 끝나기 전", pending_event_seq=run.pending["event_seq"])
        self._check_event_context(run, body)

        status = "applied"
        if name in HANDOVER_EVENTS:  # 담당 모듈이 거절하면 번호를 진행하지 않는다
            status = self.handover.request(run.run_id, name, body["target_source"], body["grasp_id"],
                                           body["handover_gen"], copy.deepcopy(body["data"]))
            if status not in UNSETTLED + ("applied",):
                failure = run.failure or {"code": "HANDOVER_REJECTED", "detail": "그리퍼 명령권 모듈이 인계/반환을 거절"}
                raise Reject(failure["code"], failure["detail"])
        run.next_seq += 1
        run.last_event = copy.deepcopy(body)
        run.last_status = (status, "인계 처리 중" if status in UNSETTLED else "",
                           {"run_id": run.run_id, "event_seq": seq})
        self.emit({"topic": "scenario/event", "source": f"scenario:{run.run_id}", "run_id": run.run_id,
                   "context": run.context, "t_host_us": int(self._now() * 1_000_000), "t_device_ms": None,
                   "link_gen": None, "payload": copy.deepcopy(body)})
        data = body["data"]
        if name == "phase_changed":
            run.phase = data["to_phase"]
            if run.phase == "HOLD" and run.hold_seconds is not None:
                run.hold_deadline = self._now() + run.hold_seconds
            run.sensor_wait = False
        elif name == "move_started":
            run.open_move = data["move_id"]
        elif name == "move_arrived":
            run.open_move = None
            if run.phase == LOWER_TO_PICK:
                run.hold_placement_ref = data["observation_ref"]
        elif name == "initial_grasp":
            run.grasped = body["grasp_id"]
        elif name in HANDOVER_EVENTS:
            if status in UNSETTLED:
                run.pending = {"name": name, "event_seq": seq, "grasp_id": body["grasp_id"],
                               "gen": body["handover_gen"], "replies": [reply]}
            else:
                self._handover_done(run, name, body["grasp_id"])
        elif name == "run_stopped":
            run.stop_evidence = copy.deepcopy(data["stop_evidence"])
            if failure := data.get("failure"):
                self._record_failure(run, failure["code"], failure["detail"])
            # 자식이 먼저 알린 백엔드 단절은 비정상 원인으로 둔다(정상 반환·독립 정지 생략을 막는다)
            cause = {"completed": "completed", "cancelled": "cancelled", "backend_lost": "disconnect"}
            self._begin_stop(run, cause.get(data["reason"], "error"))
            self._try_finish(run)
        elif name == "error":
            self._record_failure(run, data["code"], data["detail"])
            self._begin_stop(run, "error")
        return run.last_status

    def _replay_last(self, run: Run, reply):
        """같은 마지막 이벤트의 재전송: 원래 처리 상태를 조회만 한다. 다시 인계하지 않는다."""
        pending = run.pending
        if pending is not None and pending["event_seq"] == run.last_event["event_seq"]:
            pending["replies"].append(reply)  # 원래 요청과 이 요청 모두 완료 결과를 받는다
            self._poll_pending(run)
            if run.pending is None:
                return None  # _poll_pending이 모든 요청에 최종 결과를 보냈다
        return run.last_status

    def _check_event_context(self, run: Run, body) -> None:
        """예약 자원·단계·파지 세대 대조."""
        name, data = body["name"], body["data"]
        target, robot = run.devices.get("gripper"), run.devices.get("robot")
        if body["target_source"] != target or body["robot_source"] != robot:
            raise Reject("RESOURCE_CONFLICT", "예약된 그리퍼·팔과 다른 source")
        phases = run.phases
        if name == "phase_changed":
            index = -1 if run.phase is None else phases.index(run.phase)
            nxt = phases[index + 1] if index + 1 < len(phases) else None
            if data["from_phase"] != run.phase or data["to_phase"] != nxt or body["phase"] != data["to_phase"]:
                raise Reject("PHASE", f"허용 전이 {run.phase} → {nxt}", phase=run.phase)
            if nxt == run.spec.barrier_phase and (run.handed_over is None or not self.handover.detect_ready(target)):
                raise Reject("BARRIER", f"{nxt} 전 인계 완료·감지 준비 필요", phase=run.phase)
        elif body["phase"] != run.phase:
            raise Reject("PHASE", "현재 단계와 다른 phase", phase=run.phase)
        self._check_demo_motion(run, name, data)
        if hold_has_timed_release(run.spec, run.args):
            self._check_timed_hold_release(run, name, data)
        if name == "move_started" and run.open_move is not None:
            raise Reject("BAD_EVENT", "도착 전 다른 이동 시작", open_move=run.open_move)
        if name == "move_arrived" and data["move_id"] != run.open_move:
            raise Reject("BAD_EVENT", "시작하지 않은 move_id의 도착", open_move=run.open_move)
        if name in GRASP_EVENTS or body["grasp_id"] is not None or body["handover_gen"] is not None:
            current = self.handover.current_grasp(target)
            if current is None or body["grasp_id"] != current[0]:
                raise Reject("STALE_GRASP", "현재 파지 ID와 다름")
            if body["handover_gen"] != current[1]:
                raise Reject("STALE_HANDOVER", "현재 인계 세대와 다름")
        if name == "grasp_ready" and run.grasped != body["grasp_id"]:
            raise Reject("BAD_EVENT", "initial_grasp 전의 인계 요청")
        if name == "release_requested" and run.handed_over != body["grasp_id"]:
            raise Reject("BAD_EVENT", "인계 완료 전의 반환 요청")

    @staticmethod
    def _check_demo_motion(run: Run, name, data) -> None:
        if run.phase in HOME_PREP_PHASES:
            last = (run.last_event or {}).get("name")
            if name in GRASP_EVENTS:
                raise Reject("PHASE", "홈 복귀 중에는 파지할 수 없습니다", phase=run.phase)
            if name == "move_started" and (run.phase != AUTO_RETURN_HOME
                    or data["target_ref"] != "pose:home" or last != "phase_changed"):
                raise Reject("BAD_EVENT", "자동 복귀 단계에서는 지정된 홈으로 한 번만 이동할 수 있습니다")
            if name == "run_stopped" and data["reason"] == "completed":
                raise Reject("BAD_EVENT", "자동 복귀는 본 시나리오 완료가 아닙니다")
            if (name == "phase_changed" and data["to_phase"] == AUTO_HOME_REACHED
                    and run.auto_home_needed and last != "move_arrived"):
                raise Reject("BAD_EVENT", "팔의 홈 도착이 확인되지 않았습니다")

        if run.spec.scenario_id == "pick-place-1cycle-v1" and run.args.get("finish_at_place_above") is True:
            last = (run.last_event or {}).get("name")
            if name == "move_started" and run.phase == "RETURN_PLACE_ABOVE" and (
                    data["target_ref"] != "pose:place_above" or last != "phase_changed"):
                raise Reject("BAD_EVENT", "내려놓은 위치 상공으로의 유효한 상승이 필요합니다")
            if name == "phase_changed" and data["to_phase"] == "FINISHED" and last != "move_arrived":
                raise Reject("BAD_EVENT", "내려놓은 위치 상공 도착이 확인되지 않았습니다")
            if name == "run_stopped" and data["reason"] == "completed" and run.phase != "FINISHED":
                raise Reject("BAD_EVENT", "내려놓은 위치 상공에 도착한 뒤 완료를 보고할 수 있습니다")

    @staticmethod
    def _handover_done(run: Run, name: str, grasp_id: str) -> None:
        run.handed_over = grasp_id if name == "grasp_ready" else None
        if name == "release_requested":
            run.sensor_wait = False

    def _check_timed_hold_release(self, run: Run, name, data) -> None:
        last = (run.last_event or {}).get("name")
        if name == "phase_changed":
            if data["to_phase"] == LOWER_TO_PICK:
                if run.hold_deadline is None or self._now() < run.hold_deadline:
                    raise Reject("HOLD_NOT_ELAPSED", "유지 시간이 끝난 뒤에만 내려놓을 수 있습니다")
                if run.handed_over is None:
                    raise Reject("HANDOVER_REQUIRED", "보정 인계를 유지한 상태에서만 내려놓을 수 있습니다")
            elif data["to_phase"] == "RELEASE" and (last != "move_arrived" or not run.hold_placement_ref):
                raise Reject("BAD_EVENT", "집은 위치에 도착한 뒤에만 파지를 해제할 수 있습니다")
        if name == "move_started":
            placement_target = hold_lower_target(run.args.get("lift_waypoints"),
                                                run.args.get("lower_at_lift_speed"))
            if run.phase == LOWER_TO_PICK and (last != "phase_changed" or data["target_ref"] != placement_target):
                raise Reject("BAD_EVENT", "내려놓기에서는 집은 위치로 한 번만 이동할 수 있습니다")
            if run.phase in ("RELEASE", "FINISHED"):
                raise Reject("PHASE", "파지 해제 단계에서는 팔을 이동할 수 없습니다")
        if name == "release_requested" and (
                run.phase != "RELEASE" or data["observation_ref"] != run.hold_placement_ref):
            raise Reject("BAD_EVENT", "내려놓기 도착을 확인한 뒤에만 보정 명령권을 반환할 수 있습니다")
        if name == "run_stopped" and data["reason"] == "completed" and run.phase != "FINISHED":
            raise Reject("BAD_EVENT", "내려놓기와 그리퍼 개방을 확인한 뒤에만 완료할 수 있습니다")

    def _poll_pending(self, run: Run) -> None:
        """진행 중 인계를 담당 모듈에 조회한다. 끝났으면 기다린 모든 요청에 최종 결과를 보낸다."""
        pending = run.pending
        status = self.handover.status(run.run_id, pending["name"], pending["grasp_id"], pending["gen"])
        if status in UNSETTLED:
            return
        run.pending = None
        result = {"run_id": run.run_id, "event_seq": pending["event_seq"]}
        if status == "applied":
            self._handover_done(run, pending["name"], pending["grasp_id"])
            run.last_status = ("applied", "", result)
            answer_pending(pending, run.last_status)
        else:  # 접수 뒤 실패: 다음 단계로 가지 않고 중지 절차
            self._record_failure(run, "HANDOVER_FAILED", "그리퍼 명령권 인계/반환 실패")
            run.last_status = ("rejected", run.failure["detail"], {**result, "error_code": run.failure["code"]})
            answer_pending(pending, run.last_status)
            self._begin_stop(run, "error")
