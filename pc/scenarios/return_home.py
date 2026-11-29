"""사용자가 별도로 선택하는 초기 위치 복귀 관리형 시나리오.

그리퍼 개방을 관측한 뒤 팔을 목표 관절 자세로 이동하고 GetAngle·RobotMode로 도착을 확인한다.
"""
from __future__ import annotations

from dataclasses import dataclass
import math
import sys

from core.launcher.scenario import Blocked, EventRejected, LinkError, ScenarioRunner
from core.launcher.scenario_client import AppGripper
from core.launcher.scenario_steps import record_scenario_failure
from .hold import BLOCK_REASONS, RosArmAdapter, live_arm_namespace, parse_joint_angles
from .home import GRIPPER_HOME_POSITION, HOME_POSE

PHASES = ["OPEN_GRIPPER", "RETURN_HOME", "HOME_REACHED"]
SPEC = {"scenario_id": "return-home-v1", "version": "1",
        "entrypoint": ["{python}", "-m", "scenarios.return_home"],
        "args_schema": {"home_joints": {"type": "string"}},
        "required_roles": ["robot", "gripper"], "contexts": ["mock", "live"],
        "phases": PHASES, "listed": True}
CORRECTION_DEFAULTS = {}
# mode=True인 MovJ의 a~f 관절각(deg). 속도 인자를 추가하지 않아 param_value=[]를 유지한다.
POSES = {"pose:home": HOME_POSE}
# Symmetric position limits of joints 1–6 in the packaged nova2_robot.urdf.
NOVA2_JOINT_LIMITS_RAD = (6.28, 3.14, 2.79, 6.28, 6.28, 6.28)


@dataclass(frozen=True)
class ReturnHomePlan:
    """개별 실행에서 선택한 홈 관절각. 생략 시 기존 초기 자세를 사용한다."""

    home_joints: str | None = None

    def __post_init__(self):
        if self.home_joints is None:
            return
        angles = parse_joint_angles(self.home_joints)
        for joint, (angle, limit) in enumerate(zip(angles, NOVA2_JOINT_LIMITS_RAD), start=1):
            if abs(math.radians(angle)) > limit:
                raise ValueError(f"home_joints: Q{joint} is outside the Nova 2 joint position limit")

    def arm_poses(self):
        if self.home_joints is None:
            return dict(POSES)
        _, velocity, timeout = HOME_POSE
        return {"pose:home": (parse_joint_angles(self.home_joints), velocity, timeout)}


def run_return_home(runner: ScenarioRunner, gripper: AppGripper) -> str:
    """그리퍼 개방과 팔 도착을 순서대로 확인한다."""
    reason = "error"
    try:
        runner.connect()
        if hasattr(runner.arm, "prepare"):
            runner.arm.prepare(runner._should_abort)
        runner.change_phase("OPEN_GRIPPER")
        ready = gripper.prepare()
        gripper.open(GRIPPER_HOME_POSITION, ready["open_force"])
        runner.change_phase("RETURN_HOME")
        runner.move("pose:home")
        runner.change_phase("HOME_REACHED")
        reason = "completed"
    except (Blocked, LinkError):
        reason = BLOCK_REASONS.get(runner.block_reason, "error")
    except EventRejected as exc:
        print(f"Return-home request rejected: {exc}", file=sys.stderr, flush=True)
        record_scenario_failure(runner, exc)
    except (TimeoutError, RuntimeError, ValueError) as exc:
        record_scenario_failure(runner, exc)
        raise
    finally:
        runner.finish(reason)
    return reason


def make_arm(run):
    plan = ReturnHomePlan(**run.get("args", {}))
    if run.get("context") == "mock":
        from core.launcher.mock import MockArm
        return MockArm()
    return RosArmAdapter(live_arm_namespace(run), poses=plan.arm_poses())


def play(runner, link, run):
    ReturnHomePlan(**run.get("args", {}))
    return run_return_home(runner, AppGripper(runner, link, run["context"]))


if __name__ == "__main__":
    from core.launcher.scenario_child import main
    raise SystemExit(main(make_arm=make_arm, play=play))
