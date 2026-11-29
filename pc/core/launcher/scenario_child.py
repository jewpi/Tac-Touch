"""시나리오 자식 프로세스 진입점: Gateway에 실행 토큰으로 붙어 모의 Hold를 돌린다 (런처·시나리오 계약 1·5·6절).

    python -m core.launcher.scenario_child --run <실행 스냅샷 JSON>   # 런처(bridge.py)가 띄운다. 직접 실행하지 않는다

- 환경: TACTILE_RUN_TOKEN(일회성 실행 토큰, 읽은 뒤 환경에서 지운다), TACTILE_GATEWAY_URL(ws://127.0.0.1:<포트>).
- 생존 주기·만료는 스냅샷의 timing(백엔드 값)을 쓰고, heartbeat 응답으로 같은지 다시 확인한다.
- stdin(런처 관리 파이프)의 {"type":"stop"}이면 진행을 차단하고 팔 정지를 요청한 뒤 run_stopped를 보고하고 끝난다.
  파이프가 닫히면(런처 종료) 같은 차단을 한다. 팔은 모의(MockArm), 그리퍼는 앱 API(control/request grip)를 쓴다.
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import threading
import time

from .mock import MockArm
from .mock_hold import run_hold
from .scenario import EventRejected, LinkError, ScenarioRunner
from .ws_client import WsLink


class RemoteGripper:
    """앱 그리퍼 API로 파지한다(코어 인터페이스 4절 control/request, body.target_source). 모의 백엔드는 실물 명령이 없다."""

    def __init__(self, link: WsLink, check=None, *, wait_s: float = 5.0, interval_s: float = 0.1,
                 sleep=time.sleep, clock=time.monotonic) -> None:
        # check: runner.check(진행 알림 + 차단 시 Blocked). 없으면 관측 대기 없이 pending을 바로 거절한다.
        self.link, self.check = link, check
        self.wait_s, self.interval_s, self.sleep, self.clock = wait_s, interval_s, sleep, clock

    def grip(self, target: str) -> tuple:
        """실물(live)은 명령 뒤 관측 확인 전까지 accepted(pending)로 답한다. 같은 요청은 조회만 하고 다시 명령하지 않는다."""
        deadline = self.clock() + (self.wait_s if self.check is not None else 0)
        while True:
            if self.check is not None:
                self.check()
            status, detail, result = self.link.send("control/request", {"target_source": target, "action": "grip"})
            pending = status == "accepted" and isinstance(result, dict) and result.get("pending") is True
            if pending and self.clock() < deadline:
                self.sleep(self.interval_s)
                continue
            if status != "applied" or not isinstance(result, dict):
                raise EventRejected((result or {}).get("error_code") if isinstance(result, dict) else None,
                                    "관측된 초기 파지 확인 시간 초과" if pending else detail, result)
            return result["grasp_id"], result["handover_gen"]


def watch_launcher(runner: ScenarioRunner) -> None:
    """런처의 stop 메시지·파이프 닫힘을 진행 차단으로 바꾼다."""
    for line in sys.stdin:
        try:
            msg = json.loads(line)
        except ValueError:
            continue
        if isinstance(msg, dict) and msg.get("type") == "stop":
            return runner.block("stop_requested")
    runner.block("launcher_lost")


def mock_hold(runner: ScenarioRunner, link: WsLink, run: dict) -> str:
    return run_hold(runner, RemoteGripper(link, runner.check), run.get("args", {}).get("hold_s"))


def main(argv: list[str] | None = None, make_arm=lambda run: MockArm(), play=mock_hold) -> int:
    """make_arm(run)은 실행 문맥에 맞는 팔 어댑터, play(runner, link, run)은 run_stopped 사유를 돌려주는 시나리오 본문이다."""
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--run", required=True, help="런처가 넘긴 실행 스냅샷 JSON")
    args = ap.parse_args(argv)
    sys.stdin.reconfigure(encoding="utf-8")
    token = os.environ.pop("TACTILE_RUN_TOKEN", None)
    url = os.environ.get("TACTILE_GATEWAY_URL")
    try:
        run = json.loads(args.run)
        timing = run["timing"]
        heartbeat_s, expiry_s = timing["heartbeat_ms"] / 1000, timing["expiry_ms"] / 1000
        run_id, devices = run["run_id"], run["devices"]
    except (ValueError, KeyError, TypeError) as e:
        print(f"실행 스냅샷 형식 오류: {e}", file=sys.stderr)
        return 2
    if not token or not url:
        print("실행 토큰·Gateway 주소 없음: 런처가 띄운 자식이 아님", file=sys.stderr)
        return 2
    try:
        arm = make_arm(run)  # 시작 장벽 전이라 실패해도 구동한 적 없다
    except Exception as e:
        print(f"팔 어댑터 준비 실패: {e}", file=sys.stderr)
        return 3
    try:
        link = WsLink(url, timeout_s=max(expiry_s, 1.0))
        link.hello(token, run_id)
    except (OSError, ValueError, LinkError) as e:
        print(f"Gateway 등록 실패: {e}", file=sys.stderr)  # 토큰 값은 남기지 않는다
        getattr(arm, "close", lambda: None)()
        return 3
    finally:
        token = None
    runner = ScenarioRunner(link, run_id, devices, arm, heartbeat_s=heartbeat_s, expiry_s=expiry_s)
    threading.Thread(target=watch_launcher, args=(runner,), name="launcher-stdin", daemon=True).start()
    try:
        reason = play(runner, link, run)
    finally:
        link.close()
        getattr(arm, "close", lambda: None)()
    print(f"run_stopped: {reason}", file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main())
