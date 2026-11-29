"""시나리오 단계 동작: 이벤트 전송·단계 전환·이동·대기·종료 보고 (런처·시나리오 계약 4·5절).

ScenarioRunner(scenario.py)가 상속해 쓰는 부분이다. self.run_id·gripper·robot·arm·phase·event_seq·blocked·check·
progress·block·close·_send·_now·_should_abort·_stop_done·stop_evidence를 쓴다.
"""

from __future__ import annotations

import json
import sys
import threading
import time
from typing import Callable

from .events import MAX_TEXT

RETRY_S = 0.05
STOP_RESULT_WAIT_S = 4.0  # 팔 정지 요청 응답 1s + 정지 관측 3s (계약 6절 추정 후보)
CLOSING_EVENTS = ("run_stopped", "error")


class LinkError(Exception):
    """백엔드 연결이 없음."""


class EventRejected(Exception):
    def __init__(self, code: str | None, detail: str, result: dict | None) -> None:
        super().__init__(f"{code}: {detail}")
        self.code, self.detail, self.result = code, detail, result


class ArmStatusError(RuntimeError):
    def __init__(self, code, detail):
        super().__init__(detail)
        self.code = code


class ArmTimeout(TimeoutError):
    def __init__(self, code, detail):
        super().__init__(detail)
        self.code = code


def record_scenario_failure(runner, error):
    """Keep a short diagnostic for the existing stop report and the child log."""
    if getattr(runner, "failure", None) is not None:
        return
    if isinstance(error, EventRejected):
        code, detail = error.code or "SCENARIO_REJECTED", error.detail
    elif isinstance(error, (ArmStatusError, ArmTimeout)):
        code, detail = error.code, str(error)
    else:
        code, detail = "SCENARIO_ERROR", "시나리오 실행 중 예외가 발생했습니다"
    failure = {"code": code[:MAX_TEXT], "detail": " ".join(detail.split())[:MAX_TEXT] or code[:MAX_TEXT]}
    runner.failure = failure
    print("scenario failure: " + json.dumps({"phase": getattr(runner, "phase", None), **failure},
                                           ensure_ascii=False), file=sys.stderr, flush=True)


class Steps:
    def event(self, name: str, data: dict, grasp: tuple | None = None, phase: str | None = None) -> dict:
        """이벤트를 보내고 applied까지 기다린다. accepted·timeout이면 같은 본문으로 조회만 한다(새 번호로 재발행하지 않음).
        차단되면 run_stopped·error 말고는 보내지 않는다."""
        if name not in CLOSING_EVENTS:
            self.check()
        body = {"run_id": self.run_id, "event_seq": self.event_seq, "name": name,
                "phase": self.phase if phase is None else phase, "target_source": self.gripper,
                "robot_source": self.robot, "grasp_id": grasp[0] if grasp else None,
                "handover_gen": grasp[1] if grasp else None,
                "occurred_mono_us": int(self._now() * 1_000_000), "data": data}
        consumed = False
        while True:
            # 차단 뒤에는 종료 보고(run_stopped·error)만 보낸다. _send가 매 전송 직전에 검사한다
            status, detail, result = self._send("scenario/event", body, closing=name in CLOSING_EVENTS)
            if status in ("accepted", "timeout", "applied") and not consumed:
                consumed = True
                self.event_seq += 1  # 백엔드가 번호를 접수했다
            if status == "applied":
                return result
            if status == "rejected":
                raise EventRejected((result or {}).get("error_code"), detail, result)
            if name not in CLOSING_EVENTS:
                self.check()
            time.sleep(RETRY_S)

    def change_phase(self, to_phase: str, wait_barrier_s: float = 10.0) -> None:
        """단계 전환을 보고한다. 장벽(BARRIER)이면 해제될 때까지 기다렸다 다시 보고한다. 허용 전에는 움직이지 않는다."""
        deadline = self._now() + wait_barrier_s
        while True:
            try:
                self.event("phase_changed", {"from_phase": self.phase, "to_phase": to_phase}, phase=to_phase)
                self.phase = to_phase
                return
            except EventRejected as e:
                if e.code != "BARRIER":
                    raise
                if self._now() > deadline:
                    raise EventRejected("LIFT_PREPARATION_TIMEOUT", e.detail, e.result) from e
            self.check()
            time.sleep(RETRY_S)

    def move(self, target_ref: str, grasp: tuple | None = None) -> str:
        """매 이동 직전 차단 여부를 검사하고, 관측 기준 도착 뒤에만 move_arrived를 보낸다."""
        self.check()
        self._move_n += 1
        move_id = f"m{self._move_n}"
        self.event("move_started", {"move_id": move_id, "target_ref": target_ref}, grasp)
        self.check()  # 응답을 기다리는 사이 차단됐으면 이동을 보내지 않는다
        # 남은 경합(검사 직후 차단)은 팔 어댑터가 막는다: move()는 매 명령 직전 should_abort()를 stop()과 같은 잠금 안에서 본다
        observation = self.arm.move(target_ref, self._should_abort)
        self.check()
        self.event("move_arrived", {"move_id": move_id, "observation_ref": observation}, grasp)
        return observation

    def wait(self, seconds: float | None, until: Callable[[], bool] = lambda: False) -> None:
        """대기 중에도 progress를 갱신하고 차단을 확인한다. seconds가 None이면 차단·until까지."""
        end = None if seconds is None else self._now() + seconds
        while (end is None or self._now() < end) and not until():
            self.check()
            time.sleep(RETRY_S)

    def finish(self, reason: str) -> None:
        """run_stopped 보고. 차단되지 않았으면 먼저 팔 정지를 요청한다. 정지 결과가 정해질 때까지(최대 STOP_RESULT_WAIT_S)
        기다린 뒤 보고한다. 연결이 없으면 보고를 포기한다(런처가 자식 종료를 따로 알린다)."""
        # 팔 정지가 멈춰도 제한 시간 안에 보고하도록 정지 요청은 따로 돌린다(이미 차단됐으면 block은 바로 끝난다)
        threading.Thread(target=self.block, args=(reason,), name=f"finish-{self.run_id}", daemon=True).start()
        if self._stop_done.wait(STOP_RESULT_WAIT_S):
            evidence = self.stop_evidence
        else:
            evidence = {"requested": True, "acknowledged": False, "observed_stopped": False,
                        "observation_ref": None, "error": "정지 결과 대기 시간 초과"}
        report = {"reason": reason, "stop_evidence": {self.robot: evidence} if self.robot else {}}
        if reason == "error" and getattr(self, "failure", None) is not None:
            report["failure"] = self.failure
        try:
            self.event("run_stopped", report)
        except (LinkError, EventRejected):
            pass
        finally:
            self.close()
