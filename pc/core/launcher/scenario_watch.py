"""시나리오 쪽 백엔드 생존 감시 (런처·시나리오 계약 6절).

ScenarioRunner(scenario.py)가 상속해 쓰는 부분이다. 두 스레드로 돈다: 송신 스레드(_beat_loop)가 heartbeat를 주고받고,
감시 스레드(_watch_loop)는 송신이 응답을 기다리며 멈춰 있어도 만료를 검사해 차단·팔 정지를 요청한다(self.block).
제어 작업이 progress()를 멈추면 heartbeat를 보내지 않고 차단한다. 만료 기준은 응답을 받은 로컬 단조 시각이다.
"""

from __future__ import annotations

import secrets
import time

from .scenario_steps import RETRY_S, EventRejected, LinkError
from .run_state import ARM_HOME_VERIFIED, ARM_IDLE_OFF_HOME, ARM_STATIONARY

DRIVABLE = ("starting", "ready", "running")


class Watch:
    def _expired(self) -> bool:
        base = self._last_valid if self._last_valid is not None else self._started
        return self._now() - base > self.expiry_s

    def _stalled(self) -> bool:
        return self._now() - self._progress > self.expiry_s

    def _watch_loop(self) -> None:
        while not self._closing.wait(min(self.heartbeat_s, self.expiry_s / 4)):
            if self._stalled():
                self.block("control_stalled")
            elif self._expired():
                self.block("backend_lost")

    def _beat_loop(self) -> None:
        while not self._closing.wait(self.heartbeat_s):
            if not self._stalled():  # 제어 작업이 멈췄으면 정상 heartbeat를 보내지 않는다
                self._beat()

    def _beat(self) -> None:
        """응답을 받을 때까지 같은 교환(번호·도전값·reply_to)을 재전송한다. 유효 응답 뒤에만 새 교환을 만든다."""
        if self._exchange is None:
            self._hb_seq += 1
            self._exchange = {"run_id": self.run_id, "heartbeat_seq": self._hb_seq,
                              "challenge": secrets.token_hex(8), "reply_to": self._backend_challenge,
                              "state": "blocked" if self.blocked else "running"}
        ex = self._exchange
        try:
            status, _, result = self.link.send("scenario/heartbeat", dict(ex))
        except LinkError:
            return
        if self._expired():
            return self.block("backend_lost")  # 만료 뒤 온 지연·재전송 응답은 생존을 되살리지 않는다
        if status != "applied" or not isinstance(result, dict) or result.get("run_id") != self.run_id or \
                result.get("heartbeat_seq") != ex["heartbeat_seq"] or result.get("challenge") != ex["challenge"]:
            return  # 다른 교환·세대·임의 응답은 만료를 연장하지 않는다
        if result.get("heartbeat_ms") != round(self.heartbeat_s * 1000) or \
                result.get("expiry_ms") != round(self.expiry_s * 1000):
            return self.block("timing_mismatch")  # 시작 때 양쪽 주기·만료가 같아야 한다
        self._exchange = None
        self._backend_challenge = result.get("backend_challenge")
        self._last_valid = self._now()
        self._confirmed += 1
        self.peer_state = result.get("peer_state")
        if self.peer_state not in DRIVABLE:
            self.block(f"peer_{self.peer_state}")  # 연결이 살아 있어도 구동 불가 상태면 새 동작을 막는다

    def connect(self, timeout_s: float = 15.0, *, before_ready=None) -> dict:
        """양방향 생존 확인(유효 응답 2회, 백엔드 ready) 뒤 ready 요청으로 실행 시작 장벽을 연다. 허용 전에는 움직이지 않는다."""
        self.start()
        deadline = self._now() + timeout_s
        while not (self._confirmed >= 2 and self.peer_state == "ready"):
            self.check()
            if self._now() > deadline:
                self.block("ready_timeout")
                self.check()
            time.sleep(RETRY_S)
        readiness_ref = "mock-ready"
        if before_ready is not None:
            try:
                observed = before_ready()
            except (RuntimeError, TimeoutError, ValueError):
                readiness_ref = "arm-home-unconfirmed"
            else:
                readiness_ref = observed if observed in (ARM_IDLE_OFF_HOME, ARM_STATIONARY) else ARM_HOME_VERIFIED
        status, detail, result = self._send("scenario/request", {"action": "ready", "run_id": self.run_id,
                                                                  "readiness_ref": readiness_ref})
        if status != "applied" or not (result or {}).get("start_permitted"):
            self.block("ready_rejected")
            raise EventRejected((result or {}).get("error_code"), detail, result)
        return result
