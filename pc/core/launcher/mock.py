"""모의 장비와 프로세스 안 연결 (시험·데모용). 실물 팔·그리퍼·ROS·Gateway를 쓰지 않는다.

- MockArm: 이동은 단계마다 중단 여부를 확인하고, stop()은 요청·응답·관측을 모두 True로 돌려준다(모의 관측).
- MockGripper: 앱 그리퍼 API(grip)와 RunManager의 handover 포트를 겸한다. 파지 ID·인계 세대를 발급하고 인계 횟수를 센다.
- DirectLink: Gateway 대신 RunManager 처리기를 직접 부른다. Caller는 -289 Caller와 같은 필드만 흉내 낸다.
- ThreadSpawner: 런처 대신 시나리오를 스레드로 띄우고, 끝나면 child_exited를 알린다.
"""

from __future__ import annotations

from dataclasses import dataclass
import threading
import time
from typing import Callable

from .run_state import ARM_HOME_VERIFIED, ARM_IDLE_OFF_HOME, ARM_STATIONARY
from .scenario import Blocked, LinkError, ScenarioRunner


@dataclass(frozen=True)
class Caller:
    """-289 Caller와 같은 필드. 병합 뒤에는 Gateway의 Caller를 쓴다."""
    client: str
    caller_id: str
    grants: frozenset
    run_id: str | None = None
    targets: frozenset | None = None

    def allows(self, source: str) -> bool:
        return self.targets is None or source in self.targets


class MockArm:
    def __init__(self, steps: int = 5, step_s: float = 0.01) -> None:
        self.steps, self.step_s = steps, step_s
        self.started: list[str] = []  # 이동 요청을 받은 목표
        self.arrived: list[str] = []
        self.stops = 0
        self.pose = "pose:home"
        self._lock = threading.Lock()

    def move(self, target_ref: str, should_abort: Callable[[], bool]) -> str:
        """매 명령 직전 should_abort()를 stop()과 같은 잠금 안에서 본다. 차단이 정지보다 먼저 서므로 정지 뒤 새 명령은 없다."""
        for step in range(self.steps):
            with self._lock:
                if should_abort():
                    raise Blocked("이동 중 차단")
                if step == 0:
                    self.pose = None
                    self.started.append(target_ref)  # 첫 명령을 보낸 것으로 센다
            time.sleep(self.step_s)
        with self._lock:
            if should_abort():
                raise Blocked("도착 확인 중 차단")
            self.pose = target_ref
            self.arrived.append(target_ref)
            return f"obs-{target_ref}-{len(self.arrived)}"

    def home_readiness(self, should_abort):
        with self._lock:
            if should_abort():
                raise Blocked("홈 관측 중 차단")
            if self.pose is None:
                raise ValueError("모의 로봇암의 정지 자세를 확인하지 못했습니다")
            return ARM_HOME_VERIFIED if self.pose == "pose:home" else ARM_IDLE_OFF_HOME

    def verify_home(self, should_abort):
        if self.home_readiness(should_abort) != ARM_HOME_VERIFIED:
            raise ValueError("모의 로봇암이 홈 자세에 있지 않습니다")

    def stationary_readiness(self, should_abort):
        self.home_readiness(should_abort)
        return ARM_STATIONARY

    def stop(self) -> dict:
        with self._lock:
            self.stops += 1
            return {"requested": True, "acknowledged": True, "observed_stopped": True,
                    "observation_ref": f"mock-stop-{self.stops}", "error": None}

    def stop_async(self, robot_source: str, done: Callable[[dict], None]) -> None:
        """RunManager의 arm_stop 포트(시나리오가 죽었을 때 쓰는 독립 정지 경로) 모의."""
        done(self.stop())


class MockGripper:
    """handover_polls: 인계/반환이 applied가 되기까지 status 조회 횟수(0이면 바로 applied)."""

    def __init__(self, handover_polls: int = 0, detect_ready: bool = True) -> None:
        self.handover_polls = handover_polls
        self.ready = detect_ready
        self.grasps: dict[str, tuple] = {}
        self.handover_requests: list[tuple] = []
        self.ended: list[str] = []
        self._pending: dict[tuple, int] = {}
        self._n = 0
        self._lock = threading.Lock()

    def grip(self, target: str) -> tuple:
        with self._lock:
            self._n += 1
            self.grasps[target] = (f"g-{self._n}", 0)
            return self.grasps[target]

    def current_grasp(self, target: str):
        with self._lock:
            return self.grasps.get(target)

    def request(self, run_id, name, target, grasp_id, gen, data) -> str:
        with self._lock:
            self.handover_requests.append((run_id, name, grasp_id, gen))
            if self.handover_polls <= 0:
                return "applied"
            self._pending[run_id, name, grasp_id, gen] = self.handover_polls
            return "accepted"

    def status(self, run_id, name, grasp_id, gen) -> str:
        with self._lock:
            key = (run_id, name, grasp_id, gen)
            if key not in self._pending:
                return "applied"
            self._pending[key] -= 1
            if self._pending[key] > 0:
                return "accepted"
            del self._pending[key]
            return "applied"

    def detect_ready(self, target: str) -> bool:
        return self.ready

    def auto_home_open_force(self, target, run_id):
        self.verify_home(target, run_id)
        return None

    def end_run(self, run_id: str) -> bool:
        with self._lock:
            self.ended.append(run_id)
            self._pending = {k: v for k, v in self._pending.items() if k[0] != run_id}
            return True


class DirectLink:
    """RunManager 처리기를 같은 프로세스에서 부른다. connected=False면 LinkError(단절 모의)."""

    def __init__(self, handlers: dict, caller: Caller) -> None:
        self.handlers, self.caller = handlers, caller
        self.connected = True

    def send(self, kind: str, body: dict) -> tuple:
        if not self.connected:
            raise LinkError("모의 단절")
        out = []
        self.handlers[kind](body, lambda status, detail="", result=None: out.append((status, detail, result)),
                            self.caller)
        if not self.connected:
            raise LinkError("모의 단절")  # 처리 중 끊기면 응답을 받지 못한다
        return out[-1] if out else ("accepted", "", None)


class ThreadSpawner:
    """런처 대신 시나리오를 스레드로 띄운다. scenario(runner, run)이 끝나면 manager.child_exited를 부른다."""

    def __init__(self, scenario: Callable, make_link: Callable[[dict], DirectLink], arm: MockArm,
                 heartbeat_s: float, expiry_s: float) -> None:
        self.scenario, self.make_link, self.arm = scenario, make_link, arm
        self.heartbeat_s, self.expiry_s = heartbeat_s, expiry_s
        self.manager = None  # RunManager를 만든 뒤 넣는다
        self.runners: dict[str, ScenarioRunner] = {}
        self.links: dict[str, DirectLink] = {}
        self.threads: dict[str, threading.Thread] = {}

    def spawn(self, run: dict) -> None:
        link = self.links[run["run_id"]] = self.make_link(run)
        runner = ScenarioRunner(link, run["run_id"], run["devices"], self.arm,
                                heartbeat_s=self.heartbeat_s, expiry_s=self.expiry_s)
        self.runners[run["run_id"]] = runner
        thread = threading.Thread(target=self._run, args=(runner, run), daemon=True)
        self.threads[run["run_id"]] = thread
        thread.start()

    def _run(self, runner: ScenarioRunner, run: dict) -> None:
        code = 0
        try:
            self.scenario(runner, run)
        except Exception:
            code = 1
        finally:
            runner.close()
            self.manager.child_exited(run["run_id"], code)

    def stop(self, run_id: str) -> None:
        """런처의 {"type":"stop"}에 해당한다. 기다리지 않는다."""
        runner = self.runners.get(run_id)
        if runner is not None:
            threading.Thread(target=runner.block, args=("stop_requested",), daemon=True).start()
