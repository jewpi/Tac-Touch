"""생존 확인 주기·만료와 백엔드 → 런처 관리 작업 확인 (런처·시나리오 계약 6절)."""

from __future__ import annotations

from dataclasses import dataclass
import math
import secrets
import threading
import time
from typing import Callable


@dataclass(frozen=True)
class Timing:
    """계약 6절 추정 초기 후보(실측·장비 안전 기준 아님). 런처 관리 주기·만료는 미정이라 시나리오 값을 임시로 쓴다."""
    heartbeat_s: float = 0.25
    expiry_s: float = 1.5
    scenario_ready_s: float = 15.0
    stop_s: float = 5.0
    mgmt_period_s: float = 0.25
    mgmt_expiry_s: float = 1.5

    def __post_init__(self) -> None:
        for name, value in self.__dict__.items():
            if type(value) not in (int, float) or not math.isfinite(value) or value <= 0:
                raise ValueError(f"{name}는 유한한 양수")
        if self.expiry_s <= self.heartbeat_s or self.mgmt_expiry_s <= self.mgmt_period_s:
            raise ValueError("만료는 주기보다 길어야 함")


class ManagementWatch:
    """백엔드 → 런처 관리 작업 생존 확인. 교환은 하나씩: 응답을 받거나 만료 시간이 지날 때까지 같은 요청을 유지하고,
    유효 응답 뒤 주기가 지나면 새 순번·도전값을 낸다. 현재 요청에, 만료 전에 온 응답만 만료를 연장한다.

    만료는 백엔드의 로컬 단조 시각으로 계산한다(런처 시계와 빼지 않는다). 최초 확인 전에는 alive()가 False."""

    def __init__(self, launch_gen: str, backend_gen: str, timing: Timing, now: Callable[[], float] = time.monotonic):
        self.launch_gen, self.backend_gen = launch_gen, backend_gen
        self.timing = timing
        self._now = now
        self._seq = -1
        self._challenge: str | None = None  # 응답을 기다리는 도전값
        self._sent: float | None = None
        self._last_valid: float | None = None
        self._lock = threading.Lock()

    def request(self) -> dict | None:
        """새로 보낼 요청이 있으면 돌려준다. 응답 대기 중이면 만료 시간이 지나기 전에는 None."""
        with self._lock:
            now = self._now()
            if self._sent is not None:
                wait = self.timing.mgmt_expiry_s if self._challenge is not None else self.timing.mgmt_period_s
                if now - self._sent < wait:
                    return None
            # 응답 없이 만료된 이전 요청은 버린다. 그 늦은 응답은 순번이 달라 만료를 연장하지 않는다
            self._seq += 1
            self._challenge, self._sent = secrets.token_hex(8), now
            return {"type": "mgmt_hb", "seq": self._seq, "challenge": self._challenge,
                    "launch_gen": self.launch_gen, "backend_gen": self.backend_gen}

    def answer(self, res: dict) -> bool:
        with self._lock:
            if self._challenge is None:
                return False
            if self._now() - self._sent > self.timing.mgmt_expiry_s:
                self._challenge = None  # 만료된 요청의 지연 응답: 받지 않고 요청도 무효로 한다
                return False
            ok = isinstance(res, dict) and res.get("type") == "mgmt_hb_res" and res.get("seq") == self._seq and \
                res.get("challenge") == self._challenge and res.get("launch_gen") == self.launch_gen and \
                res.get("backend_gen") == self.backend_gen and res.get("state") == "ok"
            if ok:
                self._last_valid = self._now()
                self._challenge = None  # 같은 응답을 두 번 세지 않는다
            return ok

    def alive(self) -> bool:
        with self._lock:
            return self._last_valid is not None and self._now() - self._last_valid <= self.timing.mgmt_expiry_s
