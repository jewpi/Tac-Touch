"""메인 런처: 단일 인스턴스, 백엔드·시나리오 자식의 기동·준비 확인·종료·재기동 (런처·시나리오 계약 1·2·6절).

백엔드와의 관리 채널은 자식 파이프의 JSON 한 줄이다(processes.py).
- 백엔드 → 런처 `{"type":"ready","launch_gen","backend_gen"}`: 같은 세대의 준비 보고. 프로세스 생성만으로 준비 완료로 보지 않는다.
- 백엔드 → 런처 `{"type":"mgmt_hb","seq","challenge","launch_gen","backend_gen"}`: 런처 관리 작업의 생존 확인.
  런처는 감시 루프(자식 종료 감지를 하는 같은 작업)에서만 답한다. 그 루프가 멈추면 응답도 멈춘다.
  백엔드가 최초 확인 뒤 ready를 보낼 수 있게 기동 중(starting)에도, 시나리오를 먼저 멈추는 동안(stopping)에도 같은 세대면 답한다.
- 런처 → 백엔드 `{"type":"mgmt_hb_res",...같은 값..., "state":"ok"}`, `{"type":"stop"}`.

실행 토큰 발급·등록·폐기와 시나리오 기동 요청 처리는 bridge.py가 이 관리 채널 위에서 한다(on_backend_message).
미구현: 런처 로컬 창구의 전송·발견. 지금 handle()은 Gateway 처리기와
같은 (body, reply, caller) 모양만 맞춰 둔다. 시나리오 자식의 API 연결은 Gateway가 맡으므로 그 stdout은 읽지 않는다.
"""

from __future__ import annotations

import json
import logging
import os
from pathlib import Path
import queue
import threading
import time
import uuid
import weakref
from typing import Callable, Mapping

from .processes import Child, ProcessError, ProcessSupervisor

log = logging.getLogger(__name__)

BACKEND = "backend"
SCENARIO_PREFIX = "scenario-"
READY_TIMEOUT_S = 10.0  # 백엔드 준비 (계약 6절 추정 후보)
BACKEND_STOP_GRACE_S = 35.0  # ROS 워커 종료와 기록 마무리를 기다린다.
POLL_S = 0.05
MAX_CHALLENGE = 128
JSON_SAFE_INT = 2**53 - 1


class LaunchError(RuntimeError):
    """백엔드·시나리오를 기동하거나 준비 확인하지 못함."""


class _InstanceLock:
    """상태 폴더의 잠금 파일. 프로세스가 죽으면 OS가 푼다."""

    def __init__(self, path: Path) -> None:
        path.parent.mkdir(parents=True, exist_ok=True)
        self._file = open(path, "a+b")
        try:
            if os.name == "nt":
                import msvcrt
                self._file.seek(0)
                msvcrt.locking(self._file.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                import fcntl
                fcntl.flock(self._file.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError as exc:
            self._file.close()
            raise LaunchError(f"다른 런처가 실행 중: {path}") from exc

    def release(self) -> None:
        self._file.close()  # 닫으면 잠금이 풀린다


class Launcher:
    """on_scenario_exit(run_id, returncode, forced): 시나리오 자식 종료를 백엔드 실행 관리자(RunManager.child_exited)에
    알린다. 자식마다 정확히 한 번, 스스로 끝났든(감시 루프) 런처가 멈췄든(stop_scenario·stop) 부른다. forced는 강제 종료.

    _life 잠금이 기동(백엔드·시나리오)과 전체 종료·close를 직렬화한다. 종료 장벽이 자식 목록을 잡은 뒤 새 자식이 생기지 않고,
    close가 시작되면 새 기동을 거절한다. 감시 루프는 _life를 잡지 않고 자식 정리가 끝날 때까지 돈다
    (관리 생존 응답이 기동·종료 대기에 묶이지 않게)."""

    def __init__(self, state_dir: Path, backend_argv: list[str], cwd: Path, env: Mapping[str, str] | None = None, *,
                 ready_timeout_s: float = READY_TIMEOUT_S, poll_s: float = POLL_S,
                 on_scenario_exit: Callable[[str, int | None, bool], None] | None = None,
                 on_backend_message: Callable[[Child, dict], None] | None = None) -> None:
        # on_backend_message(child, obj): 백엔드 관리 채널의 모든 메시지(ready 포함)를 _on_line의 기본 처리 뒤에 받는다
        self.on_backend_message = on_backend_message
        self.state_dir = Path(state_dir)
        self.backend_argv = list(backend_argv)
        self.cwd = Path(cwd)
        self.env = dict(os.environ if env is None else env)
        self.ready_timeout_s = ready_timeout_s
        self.poll_s = poll_s
        self.on_scenario_exit = on_scenario_exit
        self.launch_gen = "l" + uuid.uuid4().hex  # 런처 실행 세대
        self.backend_gen: str | None = None
        self.backend_state = "stopped"  # stopped·starting·ready·stopping·exited·failed
        self.exits: list[dict] = []  # 최근 자식 종료 기록 (상태 조회용)
        self.loop_beat = time.monotonic()  # 감시 루프가 마지막으로 돈 시각
        self._sup = ProcessSupervisor(self.state_dir / "logs" / self.launch_gen)  # 실행마다 새 로그 폴더
        self._reported: weakref.WeakSet = weakref.WeakSet()  # 종료를 알린 자식
        self._gens: weakref.WeakKeyDictionary = weakref.WeakKeyDictionary()  # 백엔드 자식 → 기동 세대
        self._lock = threading.Lock()  # 상태 값
        self._life = threading.Lock()  # 기동·종료 순서
        self._ready = threading.Event()
        self._mgmt: queue.Queue = queue.Queue(256)
        self._shutting_down = False  # close가 시작됨: 새 기동 거절
        self._loop_stop = threading.Event()  # 자식 정리를 마친 뒤 감시 루프 종료
        self._instance: _InstanceLock | None = None
        self._loop: threading.Thread | None = None

    # 수명

    def open(self) -> Launcher:
        """단일 인스턴스를 확보하고 감시 루프를 시작한다. 장치 포트를 여는 자식보다 먼저 부른다."""
        self._instance = _InstanceLock(self.state_dir / "launcher.lock")
        self._loop = threading.Thread(target=self._run_loop, name="launcher-loop", daemon=True)
        self._loop.start()
        return self

    def close(self) -> dict:
        """새 기동을 막고 모든 자식을 멈춘 뒤 감시 루프·잠금을 놓는다. stop()의 결과를 돌려준다.

        정리하지 못한 자식이 남으면(error) 감시 루프·단일 인스턴스 잠금을 유지한다. close()를 다시 불러 재시도한다."""
        with self._life:
            self._shutting_down = True
            result = self._stop()
            if result["error"] is None:
                self._loop_stop.set()
                if self._loop is not None:
                    self._loop.join(2.0)
                if self._instance is not None:
                    self._instance.release()
                    self._instance = None
            return result

    def __enter__(self) -> Launcher:
        return self.open()

    def __exit__(self, *exc) -> None:
        self.close()

    def _check_open(self) -> None:
        if self._instance is None or self._shutting_down:
            raise LaunchError("열려 있지 않거나 종료 중인 런처는 기동하지 않음")

    # 백엔드

    def start_backend(self) -> dict:
        """백엔드 자식을 새 세대로 띄우고 같은 세대의 준비 보고를 기다린다. 실패하면 자식을 정리하고 LaunchError."""
        with self._life:
            return self._start_backend()

    def _start_backend(self) -> dict:
        self._check_open()
        with self._lock:
            if self.backend_state in ("starting", "ready", "stopping"):
                raise LaunchError(f"백엔드가 이미 {self.backend_state}")
            gen = "b" + uuid.uuid4().hex
            self.backend_gen, self.backend_state = gen, "starting"
            self._ready.clear()
        env = {**self.env, "TACTILE_LAUNCH_GEN": self.launch_gen, "TACTILE_BACKEND_GEN": gen}
        try:
            child = self._sup.start(BACKEND, self.backend_argv, self.cwd, env, self._on_line)
        except ProcessError as exc:
            with self._lock:
                self.backend_state = "failed"
            raise LaunchError(str(exc)) from exc
        with self._lock:
            self._gens[child] = gen
        # 준비 보고·종료 감지는 start()가 반환되기 전에 와도 상태에 반영된다. 여기서는 상태만 본다
        self._ready.wait(self.ready_timeout_s)
        with self._lock:
            ready = self.backend_state == "ready" and self.backend_gen == gen
            if not ready:
                self.backend_state = "failed"
        if ready:
            return self.status()
        detail = f"백엔드 준비 응답 없음({self.ready_timeout_s:g}s) 또는 준비 전 종료. 로그: {child.log_path}"
        try:
            self._stop_child(BACKEND)
        except ProcessError as exc:
            raise LaunchError(f"{detail}. 정리도 실패(자식이 남아 있을 수 있음): {exc}") from exc
        raise LaunchError(detail)

    def stop(self) -> dict:
        """시나리오 → 백엔드 역순으로 stop 메시지 → 대기 → 강제 종료. 강제 종료는 물리 정지·예약 반환으로 보지 않는다."""
        with self._life:
            return self._stop()

    def _stop(self) -> dict:
        with self._lock:
            if self.backend_state in ("starting", "ready"):
                self.backend_state = "stopping"
        results, failures = {}, []
        for name in reversed(self._sup.names()):  # 늦게 시작한 것부터
            try:
                results[name] = self._stop_child(name, BACKEND_STOP_GRACE_S if name == BACKEND else None)
            except ProcessError as exc:
                failures.append(str(exc))
        error = "; ".join(failures) or None
        with self._lock:
            self.backend_state = "stopped" if error is None else "failed"
        forced = sorted(name for name, graceful in results.items() if graceful is False)
        return {"stopped": sorted(results), "forced": forced, "error": error,
                "attention_required": bool(forced or error)}

    def restart(self) -> dict:
        """이전 자식의 정상 종료를 확인한 뒤 새 세대로 백엔드를 띄운다. 이전 run은 재개하지 않는다(새 백엔드에 run이 없음).
        강제 종료·정리 실패가 있으면 장비 확인이 필요하므로 재기동하지 않는다."""
        with self._life:
            self._check_open()
            stopped = self._stop()
            if stopped["attention_required"]:
                raise LaunchError(f"이전 자식이 정상 종료되지 않아 재기동하지 않음(장비 확인 필요): {stopped}")
            return {"stop": stopped, "start": self._start_backend()}

    # 시나리오

    def start_scenario(self, run_id: str, argv: list[str], extra_env: dict[str, str] | None = None,
                       backend_gen: str | None = None, *, environment: Mapping[str, str] | None = None) -> Child:
        """등록 목록에서 검증한 argv로 시나리오 자식을 띄운다. 백엔드가 준비된 세대에서만.

        extra_env: 실행 토큰·Gateway 주소처럼 인자·로그에 남기지 않을 값(bridge.py). 런처 세대 변수는 덮어쓰지 못한다.
        backend_gen: 요청을 보낸 백엔드 세대. 기다리는 사이 재기동됐으면 이전 세대의 요청으로 기동하지 않는다."""
        with self._life:
            self._check_open()
            with self._lock:
                if self.backend_state != "ready":
                    raise LaunchError(f"백엔드가 준비되지 않음: {self.backend_state}")
                if backend_gen is not None and backend_gen != self.backend_gen:
                    raise LaunchError("이전 백엔드 세대의 기동 요청")
                env = {**(self.env if environment is None else environment), **(extra_env or {}), "TACTILE_LAUNCH_GEN": self.launch_gen,
                       "TACTILE_BACKEND_GEN": self.backend_gen, "TACTILE_RUN_ID": run_id}
            try:
                return self._sup.start(SCENARIO_PREFIX + run_id, list(argv), self.cwd, env, self._on_line)
            except ProcessError as exc:
                raise LaunchError(str(exc)) from exc

    def stop_scenario(self, run_id: str, grace_s: float | None = None) -> bool | None:
        """스스로 끝났으면 True, 강제 종료했으면 False, 관리 중이 아니면 None."""
        return self._stop_child(SCENARIO_PREFIX + run_id, grace_s)

    def _stop_child(self, name: str, grace_s: float | None = None) -> bool | None:
        child = self._sup.get(name)
        if child is None:
            return None
        graceful = self._sup.stop(name) if grace_s is None else self._sup.stop(name, grace_s)
        self._child_exited(child, forced=graceful is False)
        return graceful

    # 상태·API

    def status(self) -> dict:
        with self._lock:
            return {"service": "launcher", "launch_gen": self.launch_gen, "backend_gen": self.backend_gen,
                    "backend_state": self.backend_state, "children": self._sup.names(), "exits": self.exits[-16:]}

    def handle(self, body: dict, reply: Callable, caller) -> None:
        """launcher/request 처리기. Gateway 처리기 모양 (body, reply, caller). caller.grants로 권한을 본다.

        status는 observe, start·stop·restart는 admin. 클라이언트가 보낸 등급 문자열은 믿지 않는다."""
        action = body.get("action")
        need = {"status": "observe", "start": "admin", "stop": "admin", "restart": "admin"}.get(action)
        if need is None:
            return reply("rejected", f"지원하지 않는 action: {action!r}", {"error_code": "BAD_REQUEST"})
        if need not in caller.grants:
            return reply("rejected", f"권한 없음: {need} 필요", {"error_code": "CALLER_SCOPE"})
        if action == "status":
            return reply("applied", "", self.status())
        reply("accepted", "처리 중")
        threading.Thread(target=self._run_action, args=(action, reply), daemon=True).start()

    def _run_action(self, action: str, reply: Callable) -> None:
        try:
            if action == "start":
                return reply("applied", "백엔드 준비 확인", self.start_backend())
            if action == "restart":
                return reply("applied", "백엔드 재기동·준비 확인", self.restart())
            result = self.stop()
            if result["attention_required"]:
                return reply("rejected", "강제 종료·정리 실패: 장비 상태 확인 필요", {"error_code": "STOP_UNCONFIRMED", **result})
            reply("applied", "자식 종료 확인", result)
        except (LaunchError, ProcessError) as exc:
            reply("rejected", str(exc), {"error_code": "LAUNCH_FAILED", **self.status()})

    # 감시 루프

    def _on_line(self, child: Child, obj: dict) -> None:
        if child.name != BACKEND:
            return  # 시나리오의 API는 Gateway로 간다. 관리 채널로 받지 않는다
        kind = obj.get("type")
        if kind == "ready":
            # 세대 값은 이번 기동의 환경으로만 전달했으므로 일치하면 현재 백엔드다
            with self._lock:
                if self.backend_state == "starting" and \
                        obj.get("launch_gen") == self.launch_gen and obj.get("backend_gen") == self.backend_gen:
                    self.backend_state = "ready"
                    self._ready.set()
        elif kind == "mgmt_hb":
            try:
                self._mgmt.put_nowait((child, obj))
            except queue.Full:
                pass  # 밀린 요청은 버린다. 백엔드는 응답 만료로 판단한다
        hook = getattr(self, "on_backend_message", None)  # 기본 처리 뒤 bridge.py로 넘긴다
        if hook is not None:
            try:
                hook(child, obj)
            except Exception:  # 수신 스레드를 멈추지 않는다
                log.exception("백엔드 메시지 처리 실패: %s", kind)

    def _run_loop(self) -> None:
        while not self._loop_stop.is_set():
            self.loop_beat = time.monotonic()
            try:  # 한 자식·통지의 오류로 다른 자식 감시와 관리 응답을 멈추지 않는다
                for child in self._sup.exited():
                    self._child_exited(child)
                while True:
                    try:
                        child, req = self._mgmt.get_nowait()
                    except queue.Empty:
                        break
                    self._answer(child, req)
            except Exception:
                log.exception("런처 감시 루프 오류: 다음 주기에 다시 시도")
            self._loop_stop.wait(self.poll_s)

    def _answer(self, child: Child, req: dict) -> None:
        seq, challenge = req.get("seq"), req.get("challenge")
        with self._lock:
            current = child.name == BACKEND and child.alive() and \
                self.backend_state in ("starting", "ready", "stopping") and \
                req.get("launch_gen") == self.launch_gen and req.get("backend_gen") == self.backend_gen
        if not current or type(seq) is not int or not 0 <= seq <= JSON_SAFE_INT or \
                not isinstance(challenge, str) or not 0 < len(challenge) <= MAX_CHALLENGE:
            return  # 이전 세대·형식 오류에는 답하지 않는다
        child.send({"type": "mgmt_hb_res", "seq": seq, "challenge": challenge, "launch_gen": self.launch_gen,
                    "backend_gen": req["backend_gen"], "state": "ok"})

    def _child_exited(self, child: Child, forced: bool = False) -> None:
        """자식 종료를 정확히 한 번 기록한다. forced: stop 대기 뒤 강제 종료함. 백엔드는 그 자식의 기동 세대가 현재
        세대일 때만 상태를 바꾼다. 세대가 아직 없으면 start()가 반환되기 전(_life 보유 중)이라 현재 기동의 자식이다."""
        with self._lock:
            if child in self._reported:
                return
            self._reported.add(child)
            self.exits.append({"name": child.name, "returncode": child.returncode, "forced": forced})
            del self.exits[:-64]
            if child.name == BACKEND and self._gens.get(child, self.backend_gen) == self.backend_gen \
                    and self.backend_state in ("starting", "ready"):
                self.backend_state = "exited"  # 예상치 못한 종료. 자동 재기동하지 않는다
                self._ready.set()  # 준비 대기를 깨운다
        if child.name.startswith(SCENARIO_PREFIX) and self.on_scenario_exit is not None:
            try:
                self.on_scenario_exit(child.name[len(SCENARIO_PREFIX):], child.returncode, forced)
            except Exception:
                log.exception("시나리오 종료 통지 실패: %s", child.name)


class LauncherSpawner:
    """RunManager의 spawner 포트를 런처에 잇는다. 연결: Launcher(on_scenario_exit=manager.child_exited).

    실행 스냅샷(등록 버전·검증한 인자·장비 배정·문맥)은 `--run <JSON>` 인자로 넘긴다. 비밀이 아니다.
    실행 관리자가 런처와 같은 프로세스에 있을 때만 쓴다(토큰 없음). 백엔드가 별도 프로세스이면 bridge.py가 실행 토큰과 함께 띄운다."""

    def __init__(self, launcher: Launcher) -> None:
        self.launcher = launcher

    def spawn(self, run: dict) -> None:
        snapshot = {key: run[key] for key in ("run_id", "scenario_id", "version", "args", "devices", "context")}
        self.launcher.start_scenario(run["run_id"], list(run["entrypoint"]) +
                                     ["--run", json.dumps(snapshot, ensure_ascii=False, separators=(",", ":"))])

    def stop(self, run_id: str) -> None:
        """기다리지 않는다(실행 관리자 잠금 안에서 불린다). 종료·강제 종료 결과는 on_scenario_exit로 돌아온다."""
        threading.Thread(target=self.launcher.stop_scenario, args=(run_id,), daemon=True).start()
