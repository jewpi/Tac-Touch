"""모의 Hold 시나리오: 기준 Hold의 PICK → GRASP → LIFT → HOLD 순서만 흉내 낸다 (런처·시나리오 계약 5절).

기업 원본 Hold 스크립트를 가져오거나 실행하지 않는다. 팔·그리퍼는 모의(mock.py)이며 LIFT 앞에 인계 완료·감지 준비 장벽을 둔다.
내려놓기·반환·해제·복귀는 후속 확장이라 넣지 않는다(기준 Hold도 무한 유지 뒤 해제 없이 끝난다).

데모: `pc/`에서 `python -m core.launcher.mock_hold` — 프로세스 안에서 실행 관리자·모의 시나리오·모의 장비로
시작 → 준비 → PICK·GRASP·인계·LIFT·HOLD → 사용자 중지 → 자원 반환까지 돌리고 이벤트를 출력한다.
"""

from __future__ import annotations

import json
import threading
import time

from .liveness import ManagementWatch, Timing
from .mock import Caller, DirectLink, MockArm, MockGripper, ThreadSpawner
from .registry import ScenarioSpec
from .runs import RunManager
from .scenario import Blocked, EventRejected, LinkError, ScenarioRunner

PHASES = ["PICK", "GRASP", "LIFT", "HOLD"]
# 프로세스로 띄울 때의 진입점은 scenario_child(Gateway 연결)다. 이 모듈의 main은 프로세스 안 데모다
SPEC = {"scenario_id": "hold-v1", "version": "1", "entrypoint": ["{python}", "-m", "core.launcher.scenario_child"],
        "args_schema": {"hold_s": {"type": "number", "min": 0, "max": 3600}},
        "required_roles": ["robot", "gripper"], "contexts": ["mock", "replay"], "phases": PHASES,
        "barrier_phase": "LIFT"}
BLOCK_REASONS = {"peer_stopping": "cancelled", "stop_requested": "cancelled", "backend_lost": "backend_lost"}


def run_hold(runner: ScenarioRunner, gripper: MockGripper, hold_s: float | None = None) -> str:
    """Hold 흐름을 돌리고 run_stopped 사유를 돌려준다. 차단되면 그 자리에서 멈추고 자동 재개하지 않는다."""
    reason = "error"
    try:
        runner.connect()
        runner.change_phase("PICK")
        runner.move("pose:pick")
        runner.change_phase("GRASP")
        grasp = gripper.grip(runner.gripper)  # 앱 그리퍼 API(모의). 실물에서는 대상 지정 앱 API
        runner.event("initial_grasp", {"observation_ref": "obs-grip", "approved_target_ref": "grip:default"}, grasp)
        runner.event("grasp_ready", {"observation_ref": "obs-grip", "inputs": []}, grasp)  # 인계 applied까지 대기
        runner.change_phase("LIFT")  # 인계 완료·감지 준비 전에는 BARRIER로 기다린다
        runner.move("pose:lift", grasp)
        runner.change_phase("HOLD")
        runner.wait(hold_s)
        reason = "completed"
    except (Blocked, LinkError):
        reason = BLOCK_REASONS.get(runner.block_reason, "error")
    except EventRejected:
        reason = "error"
    finally:
        runner.finish(reason)
    return reason


def build(heartbeat_s: float = 0.05, expiry_s: float = 0.3, handover_polls: int = 2, spec: dict = SPEC,
          scenario=lambda runner, gripper, run: run_hold(runner, gripper, run["args"].get("hold_s"))):
    """프로세스 안 모의 구성: (manager, spawner, arm, gripper, events). 런처 관리 응답은 스레드가 대신한다.
    spec·scenario(runner, gripper, run)로 다른 등록 시나리오(예: scenarios.hold)를 같은 모의 장비로 돌린다."""
    timing = Timing(heartbeat_s=heartbeat_s, expiry_s=expiry_s, scenario_ready_s=5.0, stop_s=5.0,
                    mgmt_period_s=heartbeat_s, mgmt_expiry_s=expiry_s)
    arm, gripper, events = MockArm(), MockGripper(handover_polls=handover_polls), []
    spec = ScenarioSpec.from_dict(spec)
    spawner = ThreadSpawner(lambda runner, run: scenario(runner, gripper, run),
                            lambda run: DirectLink(manager.handlers(), Caller(
                                "scenario", f"scenario-{run['run_id']}", frozenset({"observe", "drive"}),
                                run["run_id"])),
                            arm, heartbeat_s, expiry_s)
    watch = ManagementWatch("l-demo", "b-demo", timing)
    manager = RunManager({spec.scenario_id: spec}, spawner=spawner, handover=gripper, launcher=watch,
                         emit=events.append, arm_stop=arm.stop_async, timing=timing)
    spawner.manager = manager
    return manager, spawner, arm, gripper, events


def answer_launcher(manager: RunManager, stop: threading.Event, period_s: float) -> None:
    """런처 감시 루프 대신 관리 생존 요청에 답한다(데모·시험용)."""
    while not stop.wait(period_s / 2):
        request = manager.launcher_request()
        if request is not None:
            manager.launcher_answer({**request, "type": "mgmt_hb_res", "state": "ok"})
        manager.tick()


def main() -> None:
    manager, spawner, arm, gripper, events = build()
    stop = threading.Event()
    threading.Thread(target=answer_launcher, args=(manager, stop, 0.05), daemon=True).start()
    time.sleep(0.2)  # 첫 런처 관리 응답
    gui = Caller("gui", "demo-gui", frozenset({"observe", "drive"}))
    replies = []
    request = manager.handlers()["scenario/request"]
    request({"action": "start", "scenario_id": "hold-v1", "args": {},
             "devices": {"robot": "robot:arm_a", "gripper": "gripper:arm_a"}, "context": "mock"},
            lambda *res: replies.append(res), gui)
    run_id = replies[0][2]["run_id"]
    deadline = time.monotonic() + 10
    while manager.run(run_id)["phase"] != "HOLD" and time.monotonic() < deadline:
        time.sleep(0.05)
    request({"action": "stop", "run_id": run_id}, lambda *res: replies.append(res), gui)
    spawner.threads[run_id].join(10)
    time.sleep(0.2)
    stop.set()
    for message in events:
        print(json.dumps(message["payload"], ensure_ascii=False))
    print(json.dumps(manager.run(run_id), ensure_ascii=False, indent=1))
    print(f"팔 이동 {arm.arrived}, 팔 정지 요청 {arm.stops}회, 인계 요청 {len(gripper.handover_requests)}회")


if __name__ == "__main__":
    main()
