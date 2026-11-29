"""Read controller status and launch existing exhibition commands for the GUI."""

from dataclasses import dataclass, field
import json
import math
import os
from pathlib import Path
from queue import Empty, SimpleQueue
import re
import subprocess
import threading
import time
from types import MappingProxyType
from typing import Mapping

from exhibit import HAND, HAND_PYTHON, ROOT, SHOWCASE_SPECS, request_macro


SHOWCASE_ACTIONS = frozenset(SHOWCASE_SPECS)
START_ACTIONS = frozenset({"verify", "check", "wrap", "home", "adaptive", "recover"}) | SHOWCASE_ACTIONS
MOTION_ACTIONS = frozenset({"wrap", "home", "adaptive", "recover"}) | SHOWCASE_ACTIONS
MACRO_PHASES = {
    "grasp": frozenset({"READY"}),
    "release": frozenset({"ADAPTIVE_HOLD", "LIMIT_HOLD"}),
    "finish": frozenset({"READY"}),
}
INTERACTIVE_KINDS = {"exhibition_wrap17": "wrap", "exhibition_policy147": "policy147"}
ACTIVE_KINDS = {**INTERACTIVE_KINDS, "exhibition_home17": "home", "exhibition_showcase17": "showcase"}
DIGITS = ("thumb", "index", "middle", "ring", "pinky")
LIVE_MAX_AGE_S = 2.5


def _empty():
    return MappingProxyType({})


@dataclass(frozen=True)
class Event:
    action: str
    kind: str
    text: str = ""
    returncode: int | None = None


@dataclass(frozen=True)
class Snapshot:
    active_kind: str | None = None
    state: str = "IDLE"
    cycle: int | None = None
    currents_ma: Mapping[int, float] = field(default_factory=_empty)
    wrist_load_percent: float | None = None
    temperature_c: float | None = None
    temperatures_c: Mapping[int, float] = field(default_factory=_empty)
    collision_blocks: int | None = None
    progress: Mapping[str, float] = field(default_factory=_empty)
    contacts: Mapping[str, bool] = field(default_factory=_empty)
    blocked: Mapping[str, bool] = field(default_factory=_empty)
    global_collision_block: bool = False
    fresh: bool = False
    folder: Path | None = None
    motion_action: str | None = None
    owns_motion: bool = False
    allowed_actions: frozenset[str] = frozenset({"stop"})
    message: str = ""
    all17_off_confirmed: bool | None = None
    result_status: str | None = None


@dataclass
class _Run:
    action: str
    folder: Path | None = None
    expected_folder: Path | None = None
    expected_kind: str | None = None
    running: bool = True
    stop_requested: bool = False
    returncode: int | None = None


def _object(path):
    try:
        value = json.loads(path.read_text(encoding="utf-8-sig"))
    except FileNotFoundError:
        return None
    if not isinstance(value, dict):
        raise ValueError("JSON object required")
    return value


def _number(value):
    return type(value) in (float, int) and math.isfinite(value)


def _nonnegative_int(value):
    return type(value) is int and value >= 0


def _motor_values(value, expected_ids):
    if value is None:
        return _empty()
    if not isinstance(value, dict) or set(value) != {str(i) for i in expected_ids}:
        raise ValueError("Unexpected motor telemetry IDs")
    if not all(_number(item) for item in value.values()):
        raise ValueError("Invalid motor telemetry value")
    return MappingProxyType({i: value[str(i)] for i in expected_ids})


def _digit_values(value, validator):
    if value is None:
        return _empty()
    if (not isinstance(value, dict) or set(value) != set(DIGITS)
            or not all(validator(item) for item in value.values())):
        raise ValueError("Invalid digit telemetry")
    return MappingProxyType({digit: value[digit] for digit in DIGITS})


def _live_fields(data, kind, now):
    """Decode a frame from the current session or reject stale/mismatched data."""
    stamp = data.get("monotonic_s")
    if not _number(stamp) or not 0 <= now - stamp <= LIVE_MAX_AGE_S:
        raise ValueError("상태 갱신이 지연됐습니다")
    state, cycle, blocks = data.get("state"), data.get("cycle"), data.get("collision_blocks")
    if (state not in {"READY", "ADAPTIVE_HOLD", "LIMIT_HOLD"}
            or not _nonnegative_int(cycle) or not _nonnegative_int(blocks)
            or data.get("controller") != INTERACTIVE_KINDS.get(kind)):
        raise ValueError("상태 파일이 현재 세션과 일치하지 않습니다")
    load = data.get("wrist_load_percent")
    if load is not None and not _number(load):
        raise ValueError("Invalid wrist load value")
    temperatures = _motor_values(data.get("temperatures_c"), range(1, 18))
    global_block = data.get("global_collision_block", state == "LIMIT_HOLD")
    if type(global_block) is not bool:
        raise ValueError("Invalid global collision status")
    return dict(
        state=state, cycle=cycle, collision_blocks=blocks, fresh=True,
        currents_ma=_motor_values(data.get("finger_input_current_ma"), range(2, 18)),
        wrist_load_percent=load, temperatures_c=temperatures,
        temperature_c=max(temperatures.values(), default=None),
        progress=_digit_values(data.get("group_progress"), lambda item: _number(item) and 0 <= item <= 1),
        contacts=_digit_values(data.get("group_contact_candidates"), lambda item: type(item) is bool),
        blocked=_digit_values(data.get("group_collision_blocks"), lambda item: type(item) is bool),
        global_collision_block=global_block,
    )


class Bridge:
    """Own GUI launches and let the existing controller perform all motor I/O."""

    def __init__(self, root=ROOT, hand=HAND, python=HAND_PYTHON):
        self.root = Path(root).resolve()
        self.hand = Path(hand).resolve()
        self.python = Path(python)
        self.logs = (self.root / "logs").resolve()
        self._lock = threading.RLock()
        self._events = SimpleQueue()
        self._primary = None
        self._macro = None
        self._stop = None
        self._macro_stamp = None

    def _folder(self, value):
        if not isinstance(value, str) or not Path(value).is_absolute():
            raise ValueError("Invalid session folder")
        folder = Path(value).resolve()
        if folder.parent != self.logs or not re.fullmatch(r"adaptive_\d{8}T\d{6}_\d{6}Z", folder.name):
            raise ValueError("Session folder is outside the exhibition logs")
        return folder

    def _active(self):
        marker = _object(self.hand / "active_session.json")
        if marker is None:
            return None, None
        kind = marker.get("kind")
        if kind not in ACTIVE_KINDS:
            raise ValueError("다른 실물 제어 세션이 실행 중입니다")
        folder = self._folder(marker.get("folder"))
        execution = _object(folder / "execution.json")
        pid = marker.get("pid")
        stop_file = marker.get("stop_file")
        if (type(pid) is not int or pid <= 0 or execution is None or execution.get("pid") != pid
                or execution.get("controller") != ACTIVE_KINDS[kind]
                or not isinstance(stop_file, str) or Path(stop_file).resolve() != folder / "STOP"):
            raise ValueError("실물 세션 기록을 확인할 수 없습니다")
        return kind, folder

    def _signal_owned_stop(self, target):
        if target is None or not target.running or not target.stop_requested or target.folder is None:
            return
        expected = {
            "wrap": ("run", ("wrap",)),
            "adaptive": ("run", ("policy147",)),
            "home": ("home", ("home",)),
            "recover": ("recover", ("wrap", "policy147")),
            **{action: ("showcase", ("showcase",)) for action in SHOWCASE_ACTIONS},
        }[target.action]
        try:
            record = _object(target.folder / "execution.json")
            if (record is not None and record.get("command") == expected[0]
                    and record.get("controller") in expected[1]
                    and type(record.get("pid")) is int and record["pid"] > 0):
                (target.folder / "STOP").touch(exist_ok=False)
        except (OSError, ValueError):
            # The normal STOP command and active-marker relay still run.
            pass

    def _snapshot(self):
        primary = self._primary
        running = primary is not None and primary.running
        motion = primary.action if running and primary.action in MOTION_ACTIONS else None
        base = dict(motion_action=motion, owns_motion=motion is not None)
        macro_pending = self._macro is not None and self._macro.running
        stop_pending = self._stop is not None and self._stop.running
        allowed = {"stop"}
        try:
            kind, folder = self._active()
        except (OSError, ValueError, TypeError) as error:
            return Snapshot(**base, state="UNAVAILABLE", message=str(error))
        if kind is not None:
            owned = bool(motion and primary.folder == folder)
            session = dict(active_kind=kind, folder=folder)
            if kind not in INTERACTIVE_KINDS:
                message = "쇼케이스 데모 진행 중" if kind == "exhibition_showcase17" else "기준 복귀 진행 중"
                return Snapshot(**base, **session, state="WAITING_STATUS", message=message)
            try:
                data = _object(folder / "live_status.json")
                if data is None:
                    return Snapshot(**base, **session, state="WAITING_STATUS", message="첫 상태 갱신 대기 중")
                live = _live_fields(data, kind, time.monotonic())
            except (OSError, ValueError, TypeError, OverflowError):
                return Snapshot(**base, **session, state="STALE", message="최근 상태를 확인할 수 없습니다")
            if (not stop_pending and not (primary and primary.stop_requested) and not macro_pending
                    and not (folder / "STOP").exists()
                    and (folder, data["monotonic_s"]) != self._macro_stamp):
                allowed.update(action for action, phases in MACRO_PHASES.items() if live["state"] in phases)
            message = "" if owned else "외부 실행기 세션 연결됨"
            return Snapshot(**base, **session, **live, allowed_actions=frozenset(allowed), message=message)
        if running:
            message = "실행 중" if motion is None else "준비 또는 종료 확인 중"
            return Snapshot(**base, state="STARTING", folder=primary.folder, message=message)
        if not macro_pending and not stop_pending:
            allowed.update(START_ACTIONS)
        folder = primary.folder if primary is not None else None
        result = None
        try:
            if folder is not None:
                result = _object(folder / "result.json")
                if result is None and primary.action == "check":
                    result = _object(folder / "preflight_original.json")
        except (OSError, ValueError):
            pass
        status = result.get("status") if result is not None else None
        off = result.get("all17_off_confirmed") if result is not None else None
        return Snapshot(**base, folder=folder, allowed_actions=frozenset(allowed),
                        all17_off_confirmed=off if type(off) is bool else None,
                        result_status=status if isinstance(status, str) else None)

    def snapshot(self):
        with self._lock:
            return self._snapshot()

    def close_allowed(self):
        with self._lock:
            motion = self._primary is not None and self._primary.running and self._primary.action in MOTION_ACTIONS
            return not (motion or (self._stop is not None and self._stop.running))

    def poll_events(self):
        events = []
        while True:
            try:
                events.append(self._events.get_nowait())
            except Empty:
                return tuple(events)

    def launch(self, action):
        if action != "stop" and action not in START_ACTIONS and action not in MACRO_PHASES:
            raise ValueError(f"Unsupported exhibition action: {action}")
        with self._lock:
            snapshot = self._snapshot()
            if action not in snapshot.allowed_actions:
                raise RuntimeError(f"현재 상태에서 실행할 수 없습니다: {action}")
            run = _Run(action)
            target = self._primary
            expected_folder = None
            if action == "stop":
                if self._macro is not None and self._macro.running:
                    self._macro.stop_requested = True
                if target is not None and target.running and target.action in MOTION_ACTIONS:
                    target.stop_requested = True
                    self._signal_owned_stop(target)
                if self._stop is not None and self._stop.running:
                    return
                self._stop = run
            elif action in MACRO_PHASES:
                expected_folder = snapshot.folder
                frame = _object(expected_folder / "live_status.json")
                if frame is None:
                    raise RuntimeError("실물 상태가 갱신되지 않았습니다")
                _live_fields(frame, snapshot.active_kind, time.monotonic())
                if frame["state"] not in MACRO_PHASES[action]:
                    raise RuntimeError(f"현재 상태에서 실행할 수 없습니다: {action}")
                self._macro_stamp = (expected_folder, frame["monotonic_s"])
                run.expected_folder = expected_folder
                run.expected_kind = snapshot.active_kind
                self._macro = run
            else:
                self._primary = run
                self._macro_stamp = None
            try:
                threading.Thread(target=self._worker, args=(run, target), daemon=True).start()
            except RuntimeError:
                run.running = False
                raise

    def _run(self, run):
        env = {**os.environ, "PYTHONUTF8": "1", "PYTHONIOENCODING": "utf-8", "PYTHONUNBUFFERED": "1"}
        args = [str(self.python), "-X", "utf8", "-u", str(self.root / "exhibit.py"), run.action]
        with subprocess.Popen(args, cwd=self.root, env=env, stdin=subprocess.DEVNULL,
                              stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True,
                              encoding="utf-8", errors="replace", bufsize=1,
                              creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0)) as process:
            for line in process.stdout:
                text = line.rstrip("\r\n")
                if text.startswith("Logs: "):
                    try:
                        folder = self._folder(text.removeprefix("Logs: "))
                    except (OSError, ValueError):
                        pass
                    else:
                        with self._lock:
                            run.folder = folder
                            self._signal_owned_stop(run)
                self._events.put(Event(run.action, "stdout", text))
            return process.wait()

    def _relay_stop(self, run, target):
        # A STOP issued during preflight can precede creation of the controller's
        # marker. Deliver it again as soon as that same launch becomes active.
        while True:
            with self._lock:
                if target is None or not target.running or not target.stop_requested:
                    return
                try:
                    _, folder = self._active()
                except (OSError, ValueError, TypeError):
                    folder = None
                if folder is not None and target.folder == folder:
                    break
            time.sleep(.05)
        return self._run(run)

    def _worker(self, run, target):
        code = None
        try:
            with self._lock:
                if run.stop_requested:
                    self._events.put(Event(run.action, "stdout", "실물 명령 시작 전 정지 요청을 받았습니다"))
                    return
                if run.expected_folder is not None:
                    kind, folder = self._active()
                    if (folder != run.expected_folder or kind != run.expected_kind
                            or (folder / "STOP").exists()):
                        raise RuntimeError("실물 세션이 바뀌어 요청을 전달하지 않았습니다")
                    frame = _object(folder / "live_status.json")
                    if frame is None or _live_fields(frame, kind, time.monotonic())["state"] not in MACRO_PHASES[run.action]:
                        raise RuntimeError("실물 상태가 바뀌어 요청을 전달하지 않았습니다")
                    request_macro(run.action, root=self.root, hand=self.hand, expected_session=folder)
                    self._events.put(Event(run.action, "stdout", f"{run.action.upper()} 요청 전달"))
                    code = 0
                    return
            code = self._run(run)
            if run.action == "stop":
                relayed = self._relay_stop(run, target)
                if relayed is not None:
                    code = relayed
        except (OSError, ValueError, RuntimeError, TypeError, OverflowError) as error:
            self._events.put(Event(run.action, "error", str(error)))
        finally:
            with self._lock:
                run.running = False
                run.returncode = code
            self._events.put(Event(run.action, "exit", returncode=code))
