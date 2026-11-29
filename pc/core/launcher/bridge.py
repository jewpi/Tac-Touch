"""런처 ↔ 백엔드 관리 채널 중계: 실행 토큰 발급·등록, 시나리오 기동·종료 요청 처리, 자식 종료·토큰 폐기 통지 (계약 1·2절).

    bridge = BackendBridge(registry)
    launcher = Launcher(..., on_scenario_exit=bridge.on_scenario_exit, on_backend_message=bridge.on_backend_message)
    bridge.attach(launcher)

- spawn: 백엔드가 보낸 실행 스냅샷은 scenario_id·version을 런처 자신의 등록 목록과 대조하고, 실행 파일은 등록 목록에서만 정한다.
  일회성 토큰을 발급해 백엔드에 등록하고 등록 확인(token_ok)을 받은 뒤에만 자식 환경(TACTILE_RUN_TOKEN)으로 넘긴다.
  요청을 보낸 백엔드 세대가 기동 시점에도 같아야 한다(Launcher.start_scenario의 backend_gen).
- stop_scenario는 받는 즉시 중지 표식을 남긴다. 기동 스레드는 토큰 확인 뒤 자식을 만들기 직전에 표식을 다시 본다.
  같은 실행의 중지 처리는 실행별 잠금으로 기동 뒤에 돌아, 기동한 자식이면 멈춘다.
- 자식이 끝나면(정상·강제 모두) child_exit를 알리고 토큰을 폐기한다. 기동에 실패해도 child_exit로 알려 예약을 되돌리게 한다.
  같은 실행의 child_exit가 두 번 갈 수 있으며 실행 관리자는 처음 것만 쓴다.
"""

from __future__ import annotations

import json
import logging
import re
import secrets
import threading

from .launcher import BACKEND, Launcher, LaunchError
from .processes import Child

log = logging.getLogger(__name__)
RUN_ID_RE = re.compile(r"r[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")
TOKEN_ACK_S = 2.0
LIVE_MODULES = {"hold-arm-v1": "scenarios.hold", "pick-place-1cycle-v1": "scenarios.pick_place_1cycle",
                "return-home-v1": "scenarios.return_home"}


def live_scenario_command(spec, run):
    """Reuse the ROS worker's trusted setup/overlay and clean Python environment.

    The backend may freeze settings but cannot supply a shell program or an
    arbitrary live executable. Only installed template modules in LIVE_MODULES run.
    """
    from core.ros2.config import worker_command
    from scenarios.hold import live_arm_namespace
    module = LIVE_MODULES.get(spec.scenario_id)
    if (module is None or len(spec.entrypoint) != 3
            or tuple(spec.entrypoint[1:]) != ("-m", module)):
        raise ValueError("Live execution requires an installed managed scenario template")
    live_arm_namespace(run)
    command, environment = worker_command(run["arm_binding"]["ros_config"])
    # worker_command ends with system Python, -u, -m, core.ros2.worker.
    if command[-2:] != ["-m", "core.ros2.worker"]:
        raise ValueError("Unsupported ROS child environment")
    return command[:-2] + ["-m", module], environment


class BackendBridge:
    def __init__(self, registry: dict) -> None:
        self.registry = dict(registry)
        self.launcher: Launcher | None = None
        self.gateway_url: str | None = None
        self._backend: Child | None = None
        self._tokens: dict[str, str] = {}  # run_id → 토큰 (폐기 통지용)
        self._acks: dict[str, threading.Event] = {}  # run_id → 백엔드의 토큰 등록 확인
        self._run_locks: dict[str, threading.Lock] = {}
        self._stopped: set[str] = set()  # 중지 요청을 받았거나 끝난 실행. 이후 spawn은 기동하지 않는다
        self._lock = threading.Lock()

    def attach(self, launcher: Launcher) -> None:
        self.launcher = launcher

    def _run_lock(self, run_id: str) -> threading.Lock:
        with self._lock:
            return self._run_locks.setdefault(run_id, threading.Lock())

    # 백엔드 → 런처

    def on_backend_message(self, child: Child, obj: dict) -> None:
        kind = obj.get("type")
        status = self.launcher.status()
        if kind == "ready":
            port = obj.get("port")
            if (status["backend_state"] == "ready" and obj.get("backend_gen") == status["backend_gen"]
                    and type(port) is int and 0 < port < 65536):
                with self._lock:
                    self._backend, self.gateway_url = child, f"ws://127.0.0.1:{port}"
            return
        with self._lock:
            current = child is self._backend and child.name == BACKEND
        if not current or status["backend_state"] != "ready" or kind not in ("spawn", "stop_scenario", "token_ok"):
            return  # 이전 세대·준비 전 백엔드의 요청, 런처가 따로 처리하는 mgmt_hb 등은 여기서 다루지 않는다
        run = obj.get("run") if kind == "spawn" else None
        run_id = run.get("run_id") if isinstance(run, dict) else obj.get("run_id")
        if not isinstance(run_id, str) or not RUN_ID_RE.fullmatch(run_id):
            return log.warning("형식이 틀린 실행 ID의 관리 메시지를 버림")
        if kind == "token_ok":
            with self._lock:
                ack = self._acks.get(run_id)
            if ack is not None:
                ack.set()
        elif kind == "spawn":
            threading.Thread(target=self._spawn, args=(run_id, run, status["backend_gen"]), daemon=True).start()
        elif kind == "stop_scenario":
            with self._lock:
                self._stopped.add(run_id)  # 받은 순서를 보존한다: 뒤에 처리될 spawn도 이 표식을 본다
            threading.Thread(target=self._stop, args=(run_id,), daemon=True).start()

    def _spawn(self, run_id: str, run: dict, backend_gen: str) -> None:
        with self._run_lock(run_id):
            with self._lock:
                if run_id in self._tokens or run_id in self._stopped:
                    return  # 중복 요청이거나 이미 중지 요청을 받았다(중지 쪽이 종료를 알린다)
                token = self._tokens[run_id] = secrets.token_urlsafe(32)
                ack = self._acks[run_id] = threading.Event()
                url = self.gateway_url
            try:
                spec = self.registry.get(run.get("scenario_id"))
                devices = run.get("devices")
                if spec is None or run.get("version") != spec.version or url is None:
                    raise ValueError("등록 목록·버전이 다르거나 Gateway 주소를 모름")
                if not isinstance(devices, dict) or not all(isinstance(s, str) and s for s in devices.values()):
                    raise ValueError("장비 배정 형식")
                caller = {"client": "scenario", "caller_id": f"scenario-{run_id}", "grants": ["observe", "drive"],
                          "run_id": run_id, "targets": sorted(devices.values())}
                if not self._send({"type": "token", "token": token, "caller": caller}) or not ack.wait(TOKEN_ACK_S):
                    raise ValueError("토큰을 백엔드에 등록하지 못함")  # 등록 안 된 토큰으로 자식을 띄우지 않는다
                with self._lock:
                    if run_id in self._stopped:
                        raise ValueError("기동 전에 중지 요청을 받음")
                environment = None
                argv = list(spec.entrypoint)
                if run.get("context") == "live":
                    argv, environment = live_scenario_command(spec, run)
                argv += ["--run", json.dumps(run, ensure_ascii=False, separators=(",", ":"))]
                options = {"environment": environment} if environment is not None else {}
                self.launcher.start_scenario(run_id, argv, {"TACTILE_RUN_TOKEN": token, "TACTILE_GATEWAY_URL": url},
                                             backend_gen=backend_gen, **options)
            except (LaunchError, ValueError, TypeError) as e:
                log.warning("시나리오 기동 안 함 %s: %s", run_id, e)
                self.on_scenario_exit(run_id, None, False)  # 자식이 없으므로 백엔드가 예약을 되돌린다
            finally:
                with self._lock:
                    self._acks.pop(run_id, None)

    def _stop(self, run_id: str) -> None:
        with self._run_lock(run_id):
            with self._lock:
                started = run_id in self._tokens
            if started:
                self.launcher.stop_scenario(run_id)  # 종료 통지는 on_scenario_exit로 간다
            else:
                self.on_scenario_exit(run_id, None, False)  # 기동 전 중지: 자식이 생기지 않았다

    # 런처 → 백엔드

    def on_scenario_exit(self, run_id: str, returncode: int | None, forced: bool) -> None:
        with self._lock:
            token = self._tokens.pop(run_id, None)
            self._stopped.add(run_id)  # 끝난 실행은 다시 띄우지 않는다
        self._send({"type": "child_exit", "run_id": run_id, "returncode": returncode, "forced": forced})
        if token is not None:
            self._send({"type": "revoke", "token": token})

    def _send(self, obj: dict) -> bool:
        with self._lock:
            backend = self._backend
        if backend is None or not backend.send(obj):
            log.warning("백엔드에 관리 메시지를 보내지 못함: %s", obj.get("type"))
            return False
        return True
