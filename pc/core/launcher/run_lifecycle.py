"""실행 중지·종료·예약 반환과 주기 감시 (런처·시나리오 계약 3·6절).

RunManager(runs.py)가 상속해 쓰는 부분이다. 관리자 잠금(self._lock, RLock) 안에서 불리며 self._runs·_held·handover·spawner·
arm_stop·launcher·timing·_now·_poll_pending을 쓴다.

예약 반환 규칙: 구동 시작 장벽 전에 끝난 실행은 반환한다. 장벽을 넘은 실행은 자식 종료 + 보정·명령권 종료 확인 +
팔 정지 관측(run_stopped의 stop_evidence[팔].observed_stopped)이 모두 있고 원인이 정상 절차일 때만 반환한다.
단절·강제 종료·중지 시간 초과·관측 없음은 attention_required로 두고 재연결·시간 경과로 풀지 않는다.
"""

from __future__ import annotations

import copy
import logging

from .run_events import answer_pending
from .run_state import ABNORMAL_CAUSES, CLEAN_CAUSES, FINAL, Run


log = logging.getLogger(__name__)
STOP_FAILURES = {
    "launcher_lost": ("LAUNCHER_LOST", "Launcher management heartbeat expired"),
    "ready_timeout": ("SCENARIO_READY_TIMEOUT", "Scenario did not report readiness before the deadline"),
    "disconnect": ("SCENARIO_CONNECTION_LOST", "The scenario or backend connection was lost"),
    "home_not_reached": ("HOME_NOT_REACHED", "The required arm and gripper home state was not confirmed"),
    "start_state_unconfirmed": ("START_STATE_UNCONFIRMED", "The required arm and gripper start state was not confirmed"),
    "child_exit": ("SCENARIO_PROCESS_EXIT", "The scenario process exited without a clean stop"),
    "forced_exit": ("SCENARIO_PROCESS_FORCED_EXIT", "The launcher forced the scenario process to exit"),
    "error": ("SCENARIO_ERROR", "The scenario stopped with an unspecified error"),
}


class Lifecycle:
    def _record_failure(self, run: Run, code: str, detail: str) -> None:
        if run.failure is None and run.state not in FINAL:
            run.failure = {"phase": run.phase, "code": code, "detail": detail}
            log.warning("scenario failure run=%s phase=%s code=%s detail=%r", run.run_id, run.phase, code, detail)

    def child_exited(self, run_id: str, returncode: int | None, forced: bool = False) -> None:
        """런처가 알린 시나리오 자식 종료. forced(강제 종료)나 0이 아닌 종료 코드는 중지 중이어도 비정상으로 승격한다.
        앞서 받은 run_stopped(completed 등)가 실패한 종료를 정상 종료로 인증하지 않게 한다."""
        with self._lock:
            run = self._runs.get(run_id)
            if run is None or run.child_exited:
                return
            run.child_exited, run.returncode = True, returncode
            if forced:
                self._begin_stop(run, "forced_exit")
            elif returncode != 0 or run.state in ("starting", "ready", "running"):
                self._begin_stop(run, "child_exit")
            self._try_finish(run)

    def _begin_stop(self, run: Run, cause: str) -> None:
        """진행 차단 → 대기 중 인계 무효 → 보정·명령권 종료 → 자식 종료 요청 → (비정상이면) 독립 팔 정지 요청.
        이미 중지 중이면 비정상 원인만 반영한다(정상 원인으로 반환되지 않게 승격)."""
        if run.state in FINAL:
            return
        if cause in STOP_FAILURES:
            self._record_failure(run, *STOP_FAILURES[cause])
        run.sensor_wait = False
        if run.state == "stopping":
            if cause in ABNORMAL_CAUSES and run.stop_cause not in ABNORMAL_CAUSES:
                run.stop_cause = cause
                self._request_arm_stop(run)
            return
        run.state, run.stop_cause, run.stop_began = "stopping", cause, self._now()
        for source in run.resources:
            run.resources[source] = "releasing"
        if run.pending is not None:
            pending, run.pending = run.pending, None
            status = ("rejected", "실행 중지로 인계 무효",
                      {"run_id": run.run_id, "event_seq": pending["event_seq"], "error_code": "RUN_STOPPED"})
            if run.last_event is not None and run.last_event["event_seq"] == pending["event_seq"]:
                run.last_status = status  # 그 인계가 마지막 이벤트일 때만. 뒤에 온 종료 이벤트의 결과는 덮지 않는다
            answer_pending(pending, status)
        run.port_ended = bool(self.handover.end_run(run.run_id))
        if not run.child_exited:
            self.spawner.stop(run.run_id)
        if cause in ABNORMAL_CAUSES:
            self._request_arm_stop(run)

    def _request_arm_stop(self, run: Run) -> None:
        robot = run.devices.get("robot")
        if run.start_permitted and robot and self.arm_stop is not None:
            self.arm_stop(robot, lambda evidence, run=run: self._arm_stopped(run, evidence))

    def _arm_stopped(self, run: Run, evidence: dict) -> None:
        with self._lock:
            run.arm_evidence = copy.deepcopy(evidence)  # 기록만 한다. 비정상 종료의 확인 대기를 풀지 않는다

    def _try_finish(self, run: Run) -> None:
        if run.state != "stopping" or not run.child_exited:
            return
        if not run.start_permitted:  # 구동 시작 장벽 전: 움직이지 않았음이 확인된 자원
            return self._finish(run, "cancelled" if run.stop_cause in ("user", "shutdown") else "failed", True)
        robot = run.devices.get("robot")
        evidence = (run.stop_evidence or {}).get(robot) if robot else None
        observed = robot is None or isinstance(evidence, dict) and evidence.get("observed_stopped") is True
        final = CLEAN_CAUSES.get(run.stop_cause)
        if final is not None and observed and run.port_ended:
            return self._finish(run, final, True)
        if (final is not None and observed and not run.port_ended
                and self._now() - run.stop_began < self.timing.stop_s
                and getattr(self.handover, "end_pending", lambda _: False)(run.run_id)):
            return  # A bounded wait for the worker's generation-inhibition receipt.
        if not observed:
            self._record_failure(run, "ARM_STOP_UNCONFIRMED", "The arm's physical stop was not confirmed")
        elif not run.port_ended:
            self._record_failure(run, "GRIPPER_STOP_UNCONFIRMED", "Previous gripper commands were not confirmed inhibited")
        self._finish(run, "attention_required", False)

    def _finish(self, run: Run, state: str, release: bool) -> None:
        run.state = state
        if state == "attention_required":
            robot = run.devices.get("robot")
            evidence = (run.stop_evidence or {}).get(robot) if robot else None
            observed = evidence.get("observed_stopped") if isinstance(evidence, dict) else None
            log.warning("scenario stop unconfirmed run=%s cause=%s child_exited=%s arm_observed_stopped=%s gripper_inhibited=%s",
                        run.run_id, run.stop_cause, run.child_exited, observed, run.port_ended)
        for source in run.resources:
            run.resources[source] = "released" if release else "attention_required"
            if release and self._held.get(source) == run.run_id:
                del self._held[source]
        if run.start_reply is not None:  # 준비 전에 끝남
            run.start_reply("rejected", f"준비 전 종료: {run.stop_cause}",
                            {"run_id": run.run_id, "state": state, "error_code": "START_FAILED"})
            run.start_reply = None
        for reply in run.stop_replies:
            reply(*self._final_reply(run))
        run.stop_replies.clear()

    @staticmethod
    def _final_reply(run: Run) -> tuple:
        if run.state == "attention_required":
            return "rejected", "장비 정지·상태 미확인: 확인 대기", {**run.view(), "error_code": "STOP_UNCONFIRMED"}
        return "applied", "실행 종료·자원 반환 확인", run.view()

    def tick(self) -> None:
        """실행 관리 작업의 주기 처리. heartbeat_s 이하 주기로 부른다. 멈추면 heartbeat 응답도 멈춘다."""
        with self._lock:
            now = self._last_tick = self._now()
            alive = self.launcher.alive()
            if self._launcher_ok and not alive:  # 런처 단절: 끝나지 않은 run 모두. 복구해도 재개하지 않는다
                for run in list(self._runs.values()):
                    self._begin_stop(run, "launcher_lost")
            self._launcher_ok = alive
            for run in list(self._runs.values()):
                if run.state == "starting" and now - run.created > self.timing.scenario_ready_s:
                    self._begin_stop(run, "ready_timeout")
                elif run.state in ("ready", "running") and not self._child_alive(run):
                    self._begin_stop(run, "disconnect")
                elif run.pending is not None:
                    self._poll_pending(run)
                if run.state == "stopping":
                    self._try_finish(run)
                if run.state == "stopping" and not run.child_exited and now - run.stop_began > self.timing.stop_s:
                    # 자식 종료를 확인하지 못함: 확인 대기로 확정하기 전에 독립 팔 정지를 시도한다
                    if run.stop_cause not in ABNORMAL_CAUSES:
                        self._request_arm_stop(run)
                    self._record_failure(run, "SCENARIO_STOP_TIMEOUT", "The scenario process did not exit before the stop deadline")
                    self._finish(run, "attention_required", False)
