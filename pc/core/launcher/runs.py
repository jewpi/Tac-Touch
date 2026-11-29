"""백엔드 실행 관리자: 시나리오 시작·예약·조회·준비·중지 요청 (런처·시나리오 계약 2·3절).

같은 객체·같은 잠금으로 이벤트는 run_events.py, 생존 확인은 run_heartbeat.py, 중지·종료·주기 감시는 run_lifecycle.py가 맡는다.

Gateway 처리기 모양 (body, reply, caller)으로 `scenario/request`·`scenario/event`·`scenario/heartbeat`를 받는다(handlers()).
caller는 Gateway가 토큰으로 찾은 호출자(-289 Caller: client, caller_id, grants, run_id, allows)다. 실행 연결은 caller.run_id로만
결합한다. 본문의 run_id·이름으로 다른 실행에 합류할 수 없다. 응답은 모두 관리자 잠금 안에서 보내 순서가 뒤집히지 않는다.

연결 지점(포트). 관리자 잠금 안에서 부르므로 빨리 돌아와야 한다(시나리오 기동만 잠금 밖).
- spawner.spawn(run: dict): 시나리오 자식 생성(런처). 실패하면 예외. spawner.stop(run_id): 종료 요청, 기다리지 않는다.
  자식 종료는 child_exited(run_id, returncode, forced)로 받는다.
- handover: 그리퍼 명령·제어권 모듈(이 작업에서는 모의). current_grasp(target) → (grasp_id, handover_gen) | None,
  request(...)·status(...) → "accepted"·"timeout"·"applied"·"rejected", detect_ready(target) → bool(LIFT 장벽의 감지 준비),
  end_run(run_id) → bool(보정·명령권·미발행 요청 종료 확인).
- arm_stop(robot_source, done): 시나리오가 죽었을 때 쓰는 독립 팔 정지 경로. done(evidence)로 결과를 알린다. 없으면 None.
- emit(msg): 정본 기록기·scenario/event 토픽 발행. msg에는 seq가 없다(코어가 토픽·출처별로 붙인다).

Gateway 등록은 backend.py(모의 백엔드)가 한다. 미구현: 실제 코어와의 결합, 재기동 때 이전 예약 기록 복원,
attention_required 자원의 확인·해제 절차(계약 8절 미정). live 실행은 준비 조건을 확인하지 못해 거절한다.
"""

from __future__ import annotations

import copy
import threading
import time
from typing import Callable

from .events import Reject, text
from .liveness import ManagementWatch, Timing
from .registry import ScenarioSpec, check_mounts, new_run_id
from .run_events import EventHandling
from .run_heartbeat import Heartbeat
from .run_lifecycle import Lifecycle
from .run_state import ARM_HOME_VERIFIED, ARM_IDLE_OFF_HOME, ARM_STATIONARY, FINAL, Run


class RunManager(EventHandling, Heartbeat, Lifecycle):
    def __init__(self, registry: dict[str, ScenarioSpec], *, spawner, handover, launcher: ManagementWatch,
                 emit: Callable[[dict], None], arm_stop: Callable | None = None, timing: Timing = Timing(),
                 now: Callable[[], float] = time.monotonic, mounts: dict | None = None,
                 admission_lock=None, live_admission=None) -> None:
        self.registry = dict(registry)
        self.mounts = check_mounts(mounts or {})  # 설치 매핑의 장착 관계 {그리퍼 source: 팔 source}
        self.spawner, self.handover, self.launcher = spawner, handover, launcher
        self.emit, self.arm_stop = emit, arm_stop
        self.live_admission = live_admission
        self.timing = timing
        self._now = now
        self._lock = admission_lock if admission_lock is not None else threading.RLock()
        self._runs: dict[str, Run] = {}
        self._held: dict[str, str] = {}  # 예약된 source → run_id (released가 아닌 동안)
        self._last_tick = now()
        self._launcher_ok = False
        self._accepting = True

    def handlers(self) -> dict:
        return {"scenario/request": self._on_request, "scenario/event": self._on_event,
                "scenario/heartbeat": self._on_heartbeat}

    def run(self, run_id: str) -> dict | None:
        with self._lock:
            run = self._runs.get(run_id)
            return None if run is None else run.view()

    def holder(self, source: str) -> str | None:
        """그 장비(장착 묶음 포함)를 예약 중이거나 확인 대기로 잡고 있는 run_id. 수동 명령의 예약 검사에 쓴다."""
        with self._lock:
            return next((self._held[s] for s in self._bundle([source]) if s in self._held), None)

    def grip_for(self, caller, target: str, grip: Callable[[str], tuple]) -> tuple:
        """모의 그리퍼 API의 명령권 검사와 파지를 같은 잠금에서 한다(그리퍼 명령·제어권 모듈이 오기 전의 자리, Reject).

        시나리오 연결: 자기 run이 running이고 배정된 그리퍼이며, 인계 진행 중·인계 뒤(명령권이 보정 쪽)가 아닐 때만.
        수동 호출자: 그 그리퍼(장착 묶음 포함)가 어느 run에도 예약·확인 대기로 잡혀 있지 않을 때만(계약 3절)."""
        with self._lock:
            if getattr(caller, "run_id", None):
                run = self._runs.get(caller.run_id)
                if run is None or run.devices.get("gripper") != target:
                    raise Reject("RUN_MISMATCH", "이 실행에 배정되지 않은 그리퍼")
                if run.state != "running":
                    raise Reject("RUN_STATE", f"구동할 수 없는 실행 상태: {run.state}", state=run.state)
                if run.pending is not None or run.handed_over is not None:
                    raise Reject("HANDOVER_ACTIVE", "인계 중이거나 명령권을 넘긴 뒤에는 시나리오가 다시 파지하지 않음")
            elif any(s in self._held for s in self._bundle([target])):
                raise Reject("RESOURCE_CONFLICT", "실행이 예약 중인 그리퍼")
            return grip(target)

    def active(self) -> bool:
        """끝나지 않은(starting·ready·running·stopping) 실행이 남았는지. 종료 장벽이 자식 종료 통지를 기다릴 때 쓴다."""
        with self._lock:
            return any(run.state not in FINAL for run in self._runs.values())

    def launcher_request(self) -> dict | None:
        """백엔드 주 루프가 관리 채널로 보낼 런처 생존 확인 요청."""
        return self.launcher.request()

    def launcher_answer(self, res: dict) -> None:
        self.launcher.answer(res)

    # 처리기 공통

    def _call(self, fn, body, reply, caller) -> None:
        with self._lock:  # 첫 응답도 잠금 안에서: 다른 스레드의 최종 응답보다 늦게 나가지 않게 한다
            try:
                out = fn(body if isinstance(body, dict) else {}, reply, caller)
            except Reject as e:
                return reply("rejected", e.detail, {"error_code": e.code, **e.extra})
            if out is not None:
                reply(*out)

    def _on_request(self, body, reply, caller) -> None:
        if isinstance(body, dict) and body.get("action") == "start":  # 자식 생성을 잠금 밖에서 하므로 따로
            try:
                return self._start(body, reply, caller)
            except Reject as e:
                return reply("rejected", e.detail, {"error_code": e.code, **e.extra})
        self._call(self._request, body, reply, caller)

    def _on_event(self, body, reply, caller) -> None:
        self._call(self._event, body, reply, caller)

    def _on_heartbeat(self, body, reply, caller) -> None:
        self._call(self._heartbeat, body, reply, caller)

    @staticmethod
    def _need(caller, grant: str) -> None:
        if grant not in caller.grants:
            raise Reject("CALLER_SCOPE", f"권한 없음: {grant} 필요")

    def _bound_run(self, caller, body) -> Run:
        """실행 연결 전용 요청. 연결에 묶인 run과 본문 run_id가 같아야 한다."""
        if getattr(caller, "client", None) != "scenario" or not caller.run_id:
            raise Reject("CALLER_SCOPE", "등록된 시나리오 연결만 보낼 수 있음")
        if body.get("run_id") != caller.run_id:
            raise Reject("RUN_MISMATCH", "연결된 실행과 다른 run_id")
        run = self._runs.get(caller.run_id)
        if run is None:
            raise Reject("RUN_MISMATCH", "이 백엔드 세대에 없는 실행")
        return run

    # 시작

    def _start(self, body, reply, caller) -> None:
        self._need(caller, "drive")
        if getattr(caller, "run_id", None):
            raise Reject("CALLER_SCOPE", "시나리오 연결은 새 실행을 시작할 수 없음")
        with self._lock:
            run, snapshot = self._reserve(body, reply, caller)
        self._launch(run, snapshot, reply)

    def _launch(self, run: Run, snapshot: dict, reply, *, announce=True) -> None:
        try:
            self.spawner.spawn(snapshot)
        except Exception as e:
            with self._lock:  # 자식이 생기지 않았으므로 예약을 되돌린다
                run.start_reply = None
                run.child_exited = True
                self._finish(run, "failed", True)
            raise Reject("SPAWN_FAILED", f"시나리오 자식 생성 실패: {e}", run_id=run.run_id) from None
        with self._lock:
            if run.state in ("starting", "ready") and run.start_reply is not None:
                if announce:
                    reply("accepted", "자식 생성, 준비·생존 확인 대기", {"run_id": run.run_id, "state": run.state})
            elif run.state not in ("ready", "running") and not run.child_exited:
                # 생성 중에 중지·종료가 시작되거나 확정됐다: 그때는 자식이 없어 종료 요청이 닿지 않았을 수 있으므로 다시 보낸다
                self.spawner.stop(run.run_id)
            # 시작 응답이 이미 전송됐다면 다시 보내지 않는다.

    def _bundle(self, sources) -> set[str]:
        """팔에 장착된 그리퍼는 그 팔과 한 묶음이다. 둘 중 하나를 쓰면 둘 다 예약한다."""
        bundle = set(sources)
        for gripper, robot in self.mounts.items():
            if gripper in bundle or robot in bundle:
                bundle |= {gripper, robot}
        return bundle

    def _reserve(self, body, reply, caller) -> tuple[Run, dict]:
        """인자·문맥·장비를 검사하고 필요한 자원을 한 번에 예약한다. 하나라도 충돌하면 전체 거절(부분 예약 없음)."""
        if not self._accepting:
            raise Reject("BACKEND_STOPPING", "종료 중: 새 실행을 받지 않음")
        if not self.launcher.alive():
            raise Reject("LAUNCHER_UNAVAILABLE", "런처 관리 응답이 확인되지 않음")
        sid = body.get("scenario_id")
        spec = self.registry.get(sid) if isinstance(sid, str) else None
        if spec is None:
            raise Reject("UNKNOWN_SCENARIO", f"등록되지 않은 scenario_id: {sid!r}")
        try:
            args = spec.check_args(body.get("args", {}))
        except ValueError as e:
            raise Reject("BAD_ARGS", str(e)) from None
        context = body.get("context")
        if not isinstance(context, str) or context not in spec.contexts:
            raise Reject("BAD_CONTEXT", f"허용하지 않은 context: {context!r}")
        devices = body.get("devices")
        if not isinstance(devices, dict) or set(devices) != set(spec.required_roles) or \
                not all(text(s) for s in devices.values()) or len(set(devices.values())) != len(devices):
            raise Reject("BAD_DEVICES", f"devices는 역할 {list(spec.required_roles)}마다 서로 다른 source 하나")
        allows = getattr(caller, "allows", lambda source: True)
        if not all(allows(s) for s in devices.values()):
            raise Reject("CALLER_SCOPE", "허용 범위 밖의 장비")
        bundle = self._bundle(devices.values())
        # 같은 하드웨어(장착 묶음 포함)를 예약 중이거나 확인 대기(attention_required)인 실행이 있으면 전체 거절
        busy = sorted({self._held[s] for s in bundle if s in self._held})
        if busy:
            raise Reject("RESOURCE_CONFLICT", "다른 실행이 예약 중이거나 확인 대기인 장비", conflicts=busy)
        arm_binding = None
        if context == "live":
            if self.live_admission is None:
                raise Reject("LIVE_NOT_SUPPORTED", "실물(live) 실행 준비 확인이 구성되지 않았습니다")
            try:
                arm_binding = self.live_admission(spec, dict(devices))
            except ValueError as exc:
                raise Reject("LIVE_NOT_READY", str(exc)) from None
            if not isinstance(arm_binding, dict) or arm_binding.get("robot_source") != devices.get("robot"):
                raise Reject("LIVE_NOT_READY", "예약된 로봇암의 ROS 연결을 확인할 수 없습니다")
        run = Run(new_run_id(), spec, args, dict(devices), context, caller.caller_id, self._now(),
                  resources={s: "reserved" for s in sorted(bundle)}, start_reply=reply,
                  arm_binding=copy.deepcopy(arm_binding))
        self._runs[run.run_id] = run
        self._held.update({s: run.run_id for s in bundle})
        return run, {"run_id": run.run_id, "scenario_id": spec.scenario_id, "version": spec.version,
                     "entrypoint": list(spec.entrypoint), "args": copy.deepcopy(args), "devices": dict(devices),
                     "context": context, **({"arm_binding": copy.deepcopy(arm_binding)} if arm_binding else {})}

    # 조회·준비·중지

    def _request(self, body, reply, caller):
        action = body.get("action")
        if action == "list":
            self._need(caller, "observe")
            return "applied", "", {"scenarios": [
                {"scenario_id": s.scenario_id, "version": s.version, "args_schema": copy.deepcopy(s.args_schema),
                 "required_roles": list(s.required_roles), "contexts": list(s.contexts), "phases": list(s.phases),
                 "listed": s.listed}  # 숨김 항목도 돌려준다. 표시 여부는 GUI가 정하고 실행은 막지 않는다
                for s in self.registry.values()]}
        if action == "status":
            self._need(caller, "observe")
            run_id = body.get("run_id")
            if getattr(caller, "run_id", None) and run_id != caller.run_id:
                raise Reject("CALLER_SCOPE", "시나리오 연결은 자기 실행만 조회")
            if run_id is None:
                return "applied", "", {"runs": [r.view() for r in self._runs.values()],
                                       "launcher_alive": self.launcher.alive()}
            run = self._runs.get(run_id) if isinstance(run_id, str) else None
            if run is None:
                raise Reject("RUN_MISMATCH", "없는 run_id")
            return "applied", "", run.view()
        if action == "ready":
            return self._ready(body, caller)
        if action == "stop":
            return self._stop(body, reply, caller)
        raise Reject("BAD_REQUEST", f"지원하지 않는 action: {action!r}")

    def _ready(self, body, caller):
        """실행 시작 장벽 해제. 재요청(running)도 매번 런처·자식 생존을 다시 확인한다."""
        self._need(caller, "drive")
        run = self._bound_run(caller, body)
        if not text(body.get("readiness_ref")):
            raise Reject("BAD_REQUEST", "readiness_ref 필요")
        if run.state not in ("ready", "running"):
            raise Reject("NOT_READY", f"양방향 생존 확인 전이거나 구동 불가 상태: {run.state}", state=run.state)
        if not self.launcher.alive() or not self._child_alive(run):
            # tick보다 먼저 만료를 확인했다: 응답이 다시 와도 이 실행을 재개하지 않도록 바로 중지 절차로 확정한다
            self._begin_stop(run, "launcher_lost" if not self.launcher.alive() else "disconnect")
            raise Reject("NOT_READY", "런처 관리 응답 또는 시나리오 생존 확인이 만료됨", state=run.state)
        if (run.requires_home or run.starts_from_current) and not run.start_permitted:
            direct = run.starts_from_current
            auto_return = run.args.get("auto_return_home") is True
            try:
                arm_status = body["readiness_ref"]
                auto_home = not direct and arm_status == ARM_IDLE_OFF_HOME and auto_return
                if direct and arm_status != ARM_STATIONARY:
                    raise ValueError("로봇암의 정지 상태를 확인하지 못했습니다")
                if not direct and arm_status != ARM_HOME_VERIFIED and not auto_home:
                    raise ValueError("로봇암의 홈 자세와 정지 상태를 확인하지 못했습니다")
                gripper = run.devices["gripper"]
                if direct or auto_return:
                    run.auto_home_open_force = self.handover.auto_home_open_force(gripper, run.run_id)
                else:
                    self.handover.verify_home(gripper, run.run_id)
            except ValueError as exc:
                instruction = ("팔의 정지 상태를 확인하고 물체를 받침에 내려놓거나 제거한 뒤 다시 시작하세요"
                               if direct or auto_return else "초기 위치 복귀를 먼저 실행하세요")
                detail = f"{exc}. {instruction}"
                code = "START_STATE_UNCONFIRMED" if direct else "HOME_NOT_REACHED"
                start_reply, run.start_reply = run.start_reply, None
                self._record_failure(run, code, detail)
                self._begin_stop(run, code.lower())
                result = {"run_id": run.run_id, "state": run.state, "error_code": code}
                if start_reply is not None:
                    start_reply("rejected", detail, result)
                raise Reject(code, detail, run_id=run.run_id, state=run.state) from None
            run.auto_home_needed = auto_home
        run.state, run.start_permitted = "running", True
        if run.start_reply is not None:
            start_reply, run.start_reply = run.start_reply, None
            detail = ("자동 홈 복귀를 시작합니다" if run.auto_home_needed or run.auto_home_open_force is not None
                      else "홈 확인·실행 시작")
            if run.starts_from_current:
                detail = "현재 자세에서 실행을 시작합니다"
            start_reply("applied", detail, {"run_id": run.run_id, "state": run.state})
        result = {"run_id": run.run_id, "start_permitted": True}
        if run.auto_home_needed:
            result["auto_home_needed"] = True
        if run.auto_home_open_force is not None:
            result["auto_home_open_force"] = run.auto_home_open_force
        return "applied", "실행 시작 장벽 해제", result

    def _stop(self, body, reply, caller):
        self._need(caller, "drive")
        run_id = body.get("run_id")
        run = self._runs.get(run_id) if isinstance(run_id, str) else None
        if run is None:
            raise Reject("RUN_MISMATCH", "없는 run_id")
        if getattr(caller, "run_id", None) and caller.run_id != run.run_id:
            raise Reject("CALLER_SCOPE", "시나리오 연결은 자기 실행만 중지")
        allows = getattr(caller, "allows", lambda source: True)
        if not all(allows(s) for s in run.devices.values()):
            raise Reject("CALLER_SCOPE", "허용 범위 밖의 장비를 쓰는 실행")
        if run.state in FINAL:
            return self._final_reply(run)
        if run.state != "stopping" and getattr(caller, "run_id", None) is None:
            run.operator_stop_requested = True
        run.stop_replies.append(reply)
        self._begin_stop(run, "user")
        self._try_finish(run)
        if run.state in FINAL:
            return None  # _finish가 이미 답했다
        return "accepted", "중지 절차 진행", {"run_id": run.run_id, "state": run.state}

    def shutdown(self) -> None:
        """종료 장벽 첫 단계: 새 시작을 막고 모든 실행을 중지 절차로 보낸다."""
        with self._lock:
            self._accepting = False
            for run in list(self._runs.values()):
                self._begin_stop(run, "shutdown")
                self._try_finish(run)
