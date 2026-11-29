"""scenario/heartbeat 처리: 시나리오 ↔ 백엔드 양방향 생존 확인 (런처·시나리오 계약 6절).

RunManager(runs.py)가 상속해 쓰는 부분이다. 관리자 잠금 안에서 불리며 self.timing·launcher·_now·_last_tick·_need·_bound_run·
_begin_stop을 쓴다.

교환: 자식이 heartbeat_seq(증가)·새 challenge·reply_to(직전 응답의 backend_challenge, 첫 요청만 null)를 보낸다.
백엔드는 reply_to가 자신이 발급한 현재 도전값일 때만 자식 생존을 갱신하고, 자식의 번호·도전값을 그대로 돌려주며 다음
backend_challenge를 낸다. 같은 마지막 교환의 재전송은 원래 응답을 돌려주되 생존으로 세지 않는다. 마지막 교환만 보관한다.
이미 만료된 뒤 도착한 heartbeat는 생존을 되살리지 않는다: 그 자리에서 단절 처리로 넘긴다.
"""

from __future__ import annotations

import secrets

from .events import Reject, text, uint
from .run_state import Run

LIVE_STATES = ("starting", "ready", "running")


class Heartbeat:
    def _child_alive(self, run: Run) -> bool:
        return run.hb_confirmed and self._now() - run.hb_last_valid <= self.timing.expiry_s

    def _heartbeat(self, body, reply, caller):
        self._need(caller, "observe")
        run = self._bound_run(caller, body)
        if self._now() - self._last_tick > self.timing.expiry_s:
            # 실행 관리 작업(tick)이 멈췄으면 정상 생존 응답을 만들지 않는다
            raise Reject("BACKEND_UNHEALTHY", "실행 관리 작업 응답 없음")
        seq, challenge, reply_to = body.get("heartbeat_seq"), body.get("challenge"), body.get("reply_to")
        if not uint(seq) or not text(challenge) or not (reply_to is None or text(reply_to)):
            raise Reject("BAD_HEARTBEAT", "heartbeat_seq(0 이상 정수)·challenge·reply_to 형식")
        if run.hb_seq is not None and seq == run.hb_seq and challenge == run.hb_challenge:
            return run.hb_res  # 같은 마지막 교환의 재전송: 원래 응답, 생존 갱신 없음
        if run.hb_seq is not None and seq <= run.hb_seq:
            raise Reject("HEARTBEAT_SEQUENCE", "이전 heartbeat_seq", last_heartbeat_seq=run.hb_seq)
        if reply_to != run.hb_backend_challenge:
            raise Reject("STALE_HEARTBEAT", "현재 백엔드 도전값과 다른 reply_to")
        if run.hb_confirmed and run.state in LIVE_STATES and not self._child_alive(run):
            self._begin_stop(run, "disconnect")  # tick보다 먼저 온 지연 요청: 만료를 되돌리지 않는다
        if reply_to is not None and run.state in LIVE_STATES:  # 자신이 발급한 현재 도전값을 돌려받았다
            run.hb_confirmed, run.hb_last_valid = True, self._now()
        run.hb_seq, run.hb_challenge = seq, challenge
        run.hb_backend_challenge = secrets.token_hex(8)
        if run.state == "starting" and run.hb_confirmed and self.launcher.alive():
            run.state = "ready"  # 시작 상태를 확인해야 하는 실행은 준비 결과까지 응답을 기다린다.
            if run.start_reply is not None and not (run.requires_home or run.starts_from_current):
                run.start_reply("applied", "준비·양방향 생존 확인", {"run_id": run.run_id, "state": "ready"})
                run.start_reply = None
        # peer_state가 구동 불가(stopping·FINAL)면 연결이 살아 있어도 자식은 새 동작을 막는다
        run.hb_res = ("applied", "", {"run_id": run.run_id, "heartbeat_seq": seq, "challenge": challenge,
                                      "backend_challenge": run.hb_backend_challenge, "peer_state": run.state,
                                      "heartbeat_ms": round(self.timing.heartbeat_s * 1000),
                                      "expiry_ms": round(self.timing.expiry_s * 1000)})
        return run.hb_res
