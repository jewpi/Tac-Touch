"""런처가 띄우는 모의 백엔드: Gateway + 실행 관리자 + 런처 관리 채널 (런처·시나리오 계약 1·2·6절).

    python -m core.launcher.backend --registry scenarios.json --tokens tokens.json   # 런처가 TACTILE_* 환경으로 띄운다

관리 채널(stdin/stdout UTF-8 JSON 줄, 런처가 연 파이프). 런처 쪽 짝은 launcher.py와 bridge.py다.
- 백엔드 → 런처: mgmt_hb(생존 확인), ready(첫 관리 응답 확인 뒤, Gateway 포트·session 포함), spawn(실행 스냅샷),
  stop_scenario, token_ok(실행 토큰 등록 완료)
- 런처 → 백엔드: mgmt_hb_res, token(시나리오 실행 토큰 등록), revoke(토큰 폐기), child_exit(자식 종료), stop

실행 토큰은 런처가 발급해 여기로 등록하고, 시나리오 자식은 그 토큰으로 client/hello한 연결만 그 run에 결합한다(계약 1절).
그리퍼 명령권·보정은 모의(MockGripper)다: control/request의 grip이 파지 ID를 발급하고 인계를 바로 처리한다.
센서·감지는 붙이지 않는다(-113 통합). 실물 장비를 쓰지 않으므로 mock 문맥 시나리오만 등록한다.
"""

from __future__ import annotations

import argparse
import asyncio
import json
import os
import sys
import threading
import time
from pathlib import Path

from core.gateway.server import Caller, Gateway, Stamper, load_tokens

from .events import Reject, text
from .liveness import ManagementWatch, Timing
from .mock import MockArm, MockGripper
from .registry import check_mounts, load_registry
from .runs import RunManager


class Pipe:
    """관리 채널 송신. 여러 스레드가 써도 줄이 섞이지 않게 잠근다."""

    def __init__(self, stream=sys.stdout) -> None:
        self._stream, self._lock = stream, threading.Lock()

    def __call__(self, obj: dict) -> None:
        with self._lock:
            self._stream.write(json.dumps(obj, ensure_ascii=False, separators=(",", ":")) + "\n")
            self._stream.flush()


class PipeSpawner:
    """RunManager의 spawner 포트: 런처에 시나리오 기동·종료를 요청한다. 기다리지 않으며 결과는 child_exit로 돌아온다."""

    def __init__(self, out: Pipe, timing: Timing) -> None:
        self.out = out
        self.timing = {"heartbeat_ms": round(timing.heartbeat_s * 1000), "expiry_ms": round(timing.expiry_s * 1000)}

    def spawn(self, run: dict) -> None:
        run = {k: v for k, v in run.items() if k != "entrypoint"}  # 실행 파일은 런처가 자기 등록 목록에서 정한다
        self.out({"type": "spawn", "run": {**run, "timing": self.timing}})

    def stop(self, run_id: str) -> None:
        self.out({"type": "stop_scenario", "run_id": run_id})


def grip_handler(gripper: MockGripper, manager: RunManager):
    """control/request의 모의 grip(앱 그리퍼 API 자리, 코어 인터페이스 4절 body.target_source).
    명령권 검사와 파지는 RunManager.grip_for가 같은 잠금에서 한다."""
    def handle(body: dict, reply, caller) -> None:
        target = body.get("target_source")
        if body.get("action") != "grip" or not text(target):
            return reply("rejected", "모의 그리퍼 API는 action grip·target_source만 받음", {"error_code": "BAD_REQUEST"})
        if not caller.allows(target):
            return reply("rejected", "허용 범위 밖의 그리퍼", {"error_code": "CALLER_SCOPE"})
        try:
            grasp_id, gen = manager.grip_for(caller, target, gripper.grip)
        except Reject as e:
            return reply("rejected", e.detail, {"error_code": e.code, **e.extra})
        reply("applied", "모의 파지: 실물 그리퍼 명령 없음", {"grasp_id": grasp_id, "handover_gen": gen})
    return handle


class Backend:
    def __init__(self, registry: dict, mounts: dict, tokens: dict, timing: Timing, launch_gen: str, backend_gen: str,
                 out: Pipe) -> None:
        self.out, self.timing, self.tokens = out, timing, tokens
        self.gripper, self.arm = MockGripper(), MockArm()
        self.stamp = Stamper("mock")
        self.watch = ManagementWatch(launch_gen, backend_gen, timing)
        self.manager = RunManager(registry, spawner=PipeSpawner(out, timing), handover=self.gripper,
                                  launcher=self.watch, emit=self._emit, arm_stop=self.arm.stop_async, timing=timing,
                                  mounts=mounts)
        self.gateway = Gateway(time.strftime("s%Y%m%d-%H%M%S"),
                               {**self.manager.handlers(), "control/request": grip_handler(self.gripper, self.manager)},
                               msg_ver="0.2", tokens=tokens)
        self.stopping = threading.Event()
        self._loop: asyncio.AbstractEventLoop | None = None

    def _emit(self, msg: dict) -> None:
        self.gateway.publish(self.stamp(msg["topic"], msg["source"], msg["payload"], msg["t_host_us"], None, None,
                                        msg["run_id"]))

    # 런처 → 백엔드

    def _register(self, token: str, caller: Caller) -> None:
        """이벤트 루프에서 토큰 표를 바꾸고, 바꾼 뒤에 등록 완료를 알린다(그 전에 자식이 hello하지 않게)."""
        self.tokens[token] = caller
        self.out({"type": "token_ok", "run_id": caller.run_id})

    def on_line(self, msg: dict) -> None:
        kind = msg.get("type")
        if kind == "mgmt_hb_res":
            self.manager.launcher_answer(msg)
        elif kind == "token":
            caller = Caller.from_dict(msg.get("caller"))
            if caller.client != "scenario" or not isinstance(msg.get("token"), str) or len(msg["token"]) < 32:
                raise ValueError("시나리오 실행 토큰만 등록한다")
            self._loop.call_soon_threadsafe(self._register, msg["token"], caller)
        elif kind == "revoke":
            self._loop.call_soon_threadsafe(self.tokens.pop, msg.get("token"), None)
        elif kind == "child_exit":
            self.manager.child_exited(msg.get("run_id"), msg.get("returncode"), bool(msg.get("forced")))
        elif kind == "stop":
            self.stopping.set()

    def read_stdin(self) -> None:
        for line in sys.stdin:
            try:
                msg = json.loads(line)
                if isinstance(msg, dict):
                    self.on_line(msg)
            except (ValueError, TypeError) as e:
                print(f"관리 채널 메시지 거절: {e}", file=sys.stderr, flush=True)
        self.stopping.set()  # 런처가 파이프를 닫았다

    # 주 루프

    async def run(self, port: int) -> None:
        self._loop = asyncio.get_running_loop()
        port = await self.gateway.start(port=port)
        threading.Thread(target=self.read_stdin, name="mgmt-read", daemon=True).start()
        ready = False
        period = min(self.timing.heartbeat_s, self.timing.mgmt_period_s) / 2
        try:
            while not self.stopping.is_set():
                self.manager.tick()
                request = self.manager.launcher_request()
                if request is not None:
                    self.out(request)
                if not ready and self.watch.alive():  # 런처 관리 응답을 확인한 뒤에만 준비 완료를 알린다
                    self.out({"type": "ready", "launch_gen": self.watch.launch_gen,
                              "backend_gen": self.watch.backend_gen, "port": port, "session": self.gateway.session})
                    ready = True
                await asyncio.sleep(period)
            # 종료 장벽: 새 시작을 막고 실행을 중지 절차로 보낸 뒤, 자식 종료 통지를 받을 때까지(최대 stop_s) 기다린다
            self.manager.shutdown()
            deadline = time.monotonic() + self.timing.stop_s
            while time.monotonic() < deadline and self.manager.active():
                self.manager.tick()
                await asyncio.sleep(period)
        finally:
            await self.gateway.close()


def main(argv: list[str] | None = None) -> None:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--registry", type=Path, required=True, help='{"scenarios": [...], "mounts": {그리퍼: 팔}}')
    ap.add_argument("--tokens", type=Path, help="GUI·CLI 호출자 등록 JSON (Gateway --tokens와 같은 형식)")
    ap.add_argument("--port", type=int, default=0, help="Gateway 포트. 0이면 빈 포트를 고르고 ready로 알린다")
    ap.add_argument("--heartbeat-ms", type=int, default=250, help="생존 주기(추정 후보). 시나리오에도 같은 값을 넘긴다")
    ap.add_argument("--expiry-ms", type=int, default=1500, help="생존 만료(추정 후보)")
    args = ap.parse_args(argv)
    # 관리 채널은 UTF-8 바이트로 주고받는다(런처 Child._read). Windows 기본 로캘(CP949)에 맡기지 않는다
    sys.stdin.reconfigure(encoding="utf-8")
    sys.stdout.reconfigure(encoding="utf-8")
    launch_gen, backend_gen = os.environ.get("TACTILE_LAUNCH_GEN"), os.environ.get("TACTILE_BACKEND_GEN")
    if not launch_gen or not backend_gen:
        ap.error("런처가 띄운 프로세스에서만 실행한다(TACTILE_LAUNCH_GEN·TACTILE_BACKEND_GEN 없음)")
    try:
        registry = load_registry(args.registry)
        mounts = check_mounts(json.loads(args.registry.read_text(encoding="utf-8")).get("mounts", {}))
        tokens = load_tokens(json.loads(args.tokens.read_text(encoding="utf-8"))) if args.tokens else {}
        hb, exp = args.heartbeat_ms / 1000, args.expiry_ms / 1000
        timing = Timing(heartbeat_s=hb, expiry_s=exp, mgmt_period_s=hb, mgmt_expiry_s=exp)
    except (OSError, ValueError) as e:
        ap.error(str(e))
    if any(spec.contexts != ("mock",) for spec in registry.values()):
        ap.error("모의 백엔드는 contexts가 [\"mock\"]인 시나리오만 등록한다")
    backend = Backend(registry, mounts, tokens, timing, launch_gen, backend_gen, Pipe())
    asyncio.run(backend.run(args.port))


if __name__ == "__main__":
    main()
