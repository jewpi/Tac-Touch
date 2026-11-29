"""실행 하나의 상태 기록 (런처·시나리오 계약 3절). 상태 전이는 runs.RunManager가 관리자 잠금 안에서만 바꾼다."""

from __future__ import annotations

import copy
from dataclasses import dataclass, field
import math
import time
from typing import Callable

from .registry import ScenarioSpec

FINAL = ("succeeded", "cancelled", "failed", "attention_required")
GRASP_EVENTS = ("initial_grasp", "grasp_ready", "release_requested")
HANDOVER_EVENTS = ("grasp_ready", "release_requested")
ARM_HOME_VERIFIED = "arm-home-verified"
ARM_IDLE_OFF_HOME = "arm-idle-off-home"
ARM_STATIONARY = "arm-stationary"
AUTO_OPEN_GRIPPER = "AUTO_OPEN_GRIPPER"
AUTO_RETURN_HOME = "AUTO_RETURN_HOME"
AUTO_HOME_REACHED = "AUTO_HOME_REACHED"
HOME_PREP_PHASES = (AUTO_OPEN_GRIPPER, AUTO_RETURN_HOME, AUTO_HOME_REACHED)
LOWER_TO_PICK = "LOWER_TO_PICK"
LOWER_TO_PICK_PATH = "pose:lower_to_pick"
# 정상 절차로 끝난 원인 → 최종 상태. 팔 정지 관측·보정 종료가 확인돼야 이 상태로 반환한다
CLEAN_CAUSES = {"user": "cancelled", "shutdown": "cancelled", "cancelled": "cancelled", "completed": "succeeded",
                "error": "failed"}
# 독립 정지를 시도하고 확인 대기로 둔다. forced_exit: 런처가 응답 없는 자식을 강제 종료함
ABNORMAL_CAUSES = ("child_exit", "forced_exit", "disconnect", "launcher_lost")


def hold_has_timed_release(spec, args):
    return spec.scenario_id == "hold-arm-v1" and args.get("release_after_hold") is True


def hold_lower_target(lift_waypoints, lower_at_lift_speed=False):
    return LOWER_TO_PICK_PATH if lift_waypoints or lower_at_lift_speed else "pose:pick"


def scenario_phases(spec, args, *, auto_open_active=False, auto_home_active=False):
    phases = spec.phases
    if spec.scenario_id == "pick-place-1cycle-v1" and args.get("finish_at_place_above") is True:
        phases = tuple(phase for phase in phases if phase != "FINAL_RETURN_PICK_ABOVE1")
    if hold_has_timed_release(spec, args):
        phases += (LOWER_TO_PICK, "RELEASE", "FINISHED")
    if args.get("start_from_current") is True:
        return phases
    enabled = (auto_open_active, auto_home_active, auto_open_active or auto_home_active)
    return tuple(phase for phase, needed in zip(HOME_PREP_PHASES, enabled) if needed) + phases


@dataclass
class Run:
    run_id: str
    spec: ScenarioSpec
    args: dict
    devices: dict  # 역할 → source. 시작 전에 고정하고 실행 중 바꾸지 않는다
    context: str
    owner: str
    created: float
    state: str = "starting"  # starting·ready·running·stopping + FINAL
    phase: str | None = None
    start_permitted: bool = False
    auto_home_needed: bool = False
    auto_home_open_force: int | None = None
    hold_deadline: float | None = None
    hold_placement_ref: str | None = None
    resources: dict = field(default_factory=dict)  # source → reserved·releasing·attention_required·released
    next_seq: int = 0
    last_event: dict | None = None
    last_status: tuple | None = None
    open_move: str | None = None
    grasped: str | None = None  # initial_grasp를 받은 grasp_id
    handed_over: str | None = None  # grasp_ready 인계가 applied된 grasp_id
    pending: dict | None = None  # 진행 중 인계 {name, event_seq, grasp_id, gen, replies}
    hb_seq: int | None = None
    hb_challenge: str | None = None
    hb_res: tuple | None = None
    hb_backend_challenge: str | None = None
    hb_confirmed: bool = False
    hb_last_valid: float | None = None
    child_exited: bool = False
    returncode: int | None = None
    port_ended: bool = False
    stop_cause: str | None = None
    operator_stop_requested: bool = False
    stop_began: float | None = None
    failure: dict | None = None  # First failure, independent of the stop confirmation.
    grasp_lost: bool = False  # A permitted grasp loss observed after handover.
    sensor_wait: bool = False  # Stationary GRASP/HOLD only.
    stop_evidence: dict | None = None
    arm_evidence: dict | None = None
    start_reply: Callable | None = None
    stop_replies: list = field(default_factory=list)
    recovered_by: str | None = None
    correction: dict | None = None  # GUI/API에서 선택한 백엔드 보정 설정. 시나리오 알고리즘과 분리한다.
    saved_scenario: dict | None = None  # 등록 시점의 이름·파일·리비전. 실행 중 편집과 독립된 사본.
    arm_binding: dict | None = None  # 시작 시 검증한 예약 팔·ROS namespace·설정 사본.

    @property
    def requires_home(self) -> bool:
        return self.spec.scenario_id in ("hold-arm-v1", "pick-place-1cycle-v1") and self.args.get("require_home") is True

    @property
    def starts_from_current(self) -> bool:
        return self.spec.scenario_id in ("hold-arm-v1", "pick-place-1cycle-v1") and self.args.get("start_from_current") is True

    @property
    def phases(self):
        return scenario_phases(self.spec, self.args, auto_open_active=self.auto_home_open_force is not None,
                               auto_home_active=self.auto_home_needed)

    @property
    def hold_seconds(self):
        duration = self.args.get("hold_seconds", 0)
        return duration if self.spec.scenario_id == "hold-arm-v1" and duration > 0 else None

    def view(self, *, now=None) -> dict:
        remaining = None
        if self.state == "running" and self.phase == "HOLD" and self.hold_deadline is not None:
            remaining = math.ceil(max(0, self.hold_deadline - (time.monotonic() if now is None else now)))
        return {"run_id": self.run_id, "scenario_id": self.spec.scenario_id, "version": self.spec.version,
                "state": self.state, "phase": self.phase, "context": self.context, "devices": dict(self.devices),
                "hold_seconds": self.hold_seconds, "hold_remaining_seconds": remaining,
                "resources": dict(self.resources), "start_permitted": self.start_permitted,
                "next_event_seq": self.next_seq, "handover_pending": self.pending is not None,
                "stop_cause": self.stop_cause, "stop_evidence": copy.deepcopy(self.stop_evidence),
                "failure": copy.deepcopy(self.failure), "grasp_lost": self.grasp_lost,
                "sensor_wait": self.sensor_wait,
                "arm_evidence": copy.deepcopy(self.arm_evidence), "returncode": self.returncode,
                "recovered": self.recovered_by is not None, "recovered_by": self.recovered_by,
                "correction": copy.deepcopy(self.correction),
                "saved_scenario": copy.deepcopy(self.saved_scenario),
                "display_name": self.saved_scenario.get("display_name") if self.saved_scenario else None}
