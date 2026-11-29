"""시나리오 자식 쪽 실행기: 진행 차단과 팔 직접 정지 (런처·시나리오 계약 6절).

생존 감시는 scenario_watch.py, 단계 동작(이벤트·이동·대기·종료 보고)은 scenario_steps.py에 있다(같은 객체).
차단은 한 번 세우면 풀리지 않는다(재연결만으로 재개하지 않음). 차단 때 배정된 팔의 정지를 백엔드를 거치지 않고 직접 요청한다.

link.send(kind, body) → (status, detail, result). 연결이 없으면 LinkError. -289 병합 뒤 Gateway WebSocket 연결로 바꾼다.
arm: move(target_ref, should_abort) → observation_ref(중단되면 Blocked), stop() → {requested, acknowledged, observed_stopped,
observation_ref, error}. 어댑터는 매 명령 직전 should_abort()를 stop()과 같은 잠금 안에서 확인해야 한다(정지 뒤 새 명령 0). 정지 결과는 요청·응답·관측을 따로 담는다. 요청 성공만으로 observed_stopped를 만들지 않는다.
"""

from __future__ import annotations

import threading
import time
from typing import Callable

from .scenario_steps import RETRY_S, EventRejected, LinkError, Steps
from .scenario_watch import Watch

__all__ = ["Blocked", "EventRejected", "LinkError", "ScenarioRunner"]


class Blocked(Exception):
    """진행 차단됨. 새 단계·이동·그리퍼 요청을 하지 않는다."""


class ScenarioRunner(Watch, Steps):
    def __init__(self, link, run_id: str, devices: dict, arm, *, heartbeat_s: float = 0.25, expiry_s: float = 1.5,
                 now: Callable[[], float] = time.monotonic) -> None:
        self.link, self.run_id, self.arm = link, run_id, arm
        self.robot, self.gripper = devices.get("robot"), devices.get("gripper")
        self.heartbeat_s, self.expiry_s = heartbeat_s, expiry_s
        self._now = now
        self._lock = threading.Lock()
        self._blocked = threading.Event()
        self._stop_done = threading.Event()  # 차단 때 요청한 팔 정지 결과가 정해짐
        self._closing = threading.Event()
        self.block_reason: str | None = None
        self.stop_evidence: dict | None = None
        self.peer_state: str | None = None
        self._confirmed = 0  # 유효 heartbeat 응답 수
        self._last_valid: float | None = None
        self._progress = self._started = now()
        self._exchange: dict | None = None
        self._hb_seq = -1
        self._backend_challenge: str | None = None
        self.event_seq = 0
        self.phase: str | None = None
        self._move_n = 0
        self._threads = [threading.Thread(target=self._watch_loop, name=f"watch-{run_id}", daemon=True),
                         threading.Thread(target=self._beat_loop, name=f"beat-{run_id}", daemon=True)]

    @property
    def blocked(self) -> bool:
        return self._blocked.is_set()

    def block(self, reason: str) -> None:
        """한 번만 차단하고 팔 정지를 직접 요청한다. 감시·제어·런처 stop 어느 쪽에서 불러도 된다."""
        with self._lock:
            if self._blocked.is_set():
                return
            self.block_reason = reason
            self._blocked.set()
        evidence = {"requested": False, "acknowledged": False, "observed_stopped": False,
                    "observation_ref": None, "error": "팔 없음"}
        if self.robot is not None:
            try:
                evidence = self.arm.stop()
            except Exception as e:  # 정지 실패도 그대로 보고한다
                evidence = {"requested": True, "acknowledged": False, "observed_stopped": False,
                            "observation_ref": None, "error": str(e)}
        self.stop_evidence = evidence
        self._stop_done.set()

    def check(self) -> None:
        self.progress()
        if self.blocked:
            raise Blocked(self.block_reason)

    def progress(self) -> None:
        """제어 작업이 살아 있음을 감시 작업에 알린다. 이동·대기 루프에서 자주 부른다."""
        self._progress = self._now()

    def _should_abort(self) -> bool:
        """팔 이동 루프가 부른다. 진행을 알리고 차단 여부를 돌려준다."""
        self.progress()
        return self.blocked

    def start(self) -> None:
        for thread in self._threads:
            thread.start()

    def close(self) -> None:
        self._closing.set()
        for thread in self._threads:
            if thread.is_alive() and threading.current_thread() is not thread:
                thread.join(2.0)

    def _send(self, kind: str, body: dict, closing: bool = False) -> tuple:
        """매 전송 직전에 차단을 검사한다. 차단 뒤에는 종료 보고(closing)만 보내고, 그것도 연결이 없으면 LinkError로 포기한다."""
        while True:
            if self.blocked and not closing:
                raise Blocked(self.block_reason)
            try:
                return self.link.send(kind, body)
            except LinkError:
                if self.blocked:
                    raise
                self.progress()
                time.sleep(RETRY_S)
