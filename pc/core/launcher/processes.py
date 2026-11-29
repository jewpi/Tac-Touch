"""런처가 연 자식 프로세스 트리만 소유·정리한다 (런처·시나리오 계약 1·2절).

demo/roboworld의 ProcessSupervisor 정책(셸 없는 argv, 기존 로그를 덮지 않는 xb 열기, 단계별 종료,
역순 정지)을 따르되 Windows 개발 PC에서도 시험할 수 있게 Windows는 Job 객체, POSIX는 새 프로세스 그룹으로
자식과 그 자손을 묶는다. ROS·시리얼·팔 명령은 보내지 않는다. 프로세스 종료는 물리 정지를 뜻하지 않는다.

관리 채널: 자식의 stdin/stdout을 JSON 한 줄씩 주고받는 파이프로 쓴다. 런처가 연 파이프이므로 다른 프로세스가
끼어들 수 없다. stderr는 로그 파일로 보낸다.
"""

from __future__ import annotations

import json
import os
from pathlib import Path
import queue
import re
import signal
import subprocess
import threading
import time
from typing import Callable, Mapping

STOP_GRACE_S = 5.0  # 정상 종료 단계 (계약 6절 추정 후보)
KILL_WAIT_S = 2.0
SEND_QUEUE = 64  # 자식이 stdin을 읽지 않으면 이만큼 쌓인 뒤 send()가 False를 돌려준다
NAME_RE = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.-]*")


class ProcessError(RuntimeError):
    """런처 소유 자식을 시작하거나 멈추지 못함."""


class _WinJob:
    """KILL_ON_JOB_CLOSE Job 객체. 정지 상태로 만든 자식을 배정한 뒤 재개해 자손이 빠지지 않게 한다."""

    def __init__(self, process: subprocess.Popen) -> None:
        import ctypes
        from ctypes import wintypes

        class _Basic(ctypes.Structure):
            _fields_ = [("PerProcessUserTimeLimit", ctypes.c_int64), ("PerJobUserTimeLimit", ctypes.c_int64),
                        ("LimitFlags", wintypes.DWORD), ("MinimumWorkingSetSize", ctypes.c_size_t),
                        ("MaximumWorkingSetSize", ctypes.c_size_t), ("ActiveProcessLimit", wintypes.DWORD),
                        ("Affinity", ctypes.c_size_t), ("PriorityClass", wintypes.DWORD),
                        ("SchedulingClass", wintypes.DWORD)]

        class _Io(ctypes.Structure):
            _fields_ = [(n, ctypes.c_uint64) for n in ("r", "w", "o", "rb", "wb", "ob")]

        class _Extended(ctypes.Structure):
            _fields_ = [("Basic", _Basic), ("Io", _Io), ("ProcessMemoryLimit", ctypes.c_size_t),
                        ("JobMemoryLimit", ctypes.c_size_t), ("PeakProcessMemoryUsed", ctypes.c_size_t),
                        ("PeakJobMemoryUsed", ctypes.c_size_t)]

        k32 = ctypes.WinDLL("kernel32", use_last_error=True)
        ntdll = ctypes.WinDLL("ntdll")
        k32.CreateJobObjectW.restype = wintypes.HANDLE
        k32.SetInformationJobObject.argtypes = (wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p, wintypes.DWORD)
        k32.AssignProcessToJobObject.argtypes = (wintypes.HANDLE, wintypes.HANDLE)
        k32.TerminateJobObject.argtypes = (wintypes.HANDLE, wintypes.UINT)
        k32.CloseHandle.argtypes = (wintypes.HANDLE,)
        ntdll.NtResumeProcess.argtypes = (wintypes.HANDLE,)
        self._k32 = k32
        self._handle = k32.CreateJobObjectW(None, None)
        if not self._handle:
            raise ProcessError(f"Job 객체 생성 실패: {ctypes.get_last_error()}")
        info = _Extended()
        info.Basic.LimitFlags = 0x2000  # JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
        ok = k32.SetInformationJobObject(self._handle, 9, ctypes.byref(info), ctypes.sizeof(info)) and \
            k32.AssignProcessToJobObject(self._handle, int(process._handle))
        # Popen은 주 스레드 핸들을 닫으므로 프로세스 단위로 재개한다. 배정에 실패하면 재개하지 않는다
        if not ok or ntdll.NtResumeProcess(int(process._handle)) != 0:
            error = ctypes.get_last_error()
            k32.CloseHandle(self._handle)
            self._handle = None
            raise ProcessError(f"자식을 Job 객체에 넣거나 재개하지 못함: {error}")

    def kill(self) -> None:
        if self._handle:
            self._k32.TerminateJobObject(self._handle, 1)
            self._k32.CloseHandle(self._handle)
            self._handle = None


class Child:
    """런처가 연 자식 하나. on_line(child, obj)은 읽기 스레드에서 불린다.

    POSIX에서는 그룹을 정리하기 전에 자식(그룹 리더)을 회수하지 않는다. 회수 전에는 좀비라도 그 PID·그룹 번호가
    다른 프로세스에 재사용되지 않으므로 killpg가 런처 소유 그룹에만 간다. 그래서 종료 감지는 WNOWAIT로 한다.
    """

    def __init__(self, name: str, process: subprocess.Popen, log_path: Path,
                 on_line: Callable[[Child, dict], None]) -> None:
        self.name = name
        self.process = process
        self.log_path = log_path
        self._job = _WinJob(process) if os.name == "nt" else None
        self._outbox: queue.Queue = queue.Queue(SEND_QUEUE)
        self._stop_lock = threading.Lock()
        self._graceful: bool | None = None
        self.stopping = False
        threading.Thread(target=self._read, args=(on_line,), name=f"child-{name}-r", daemon=True).start()
        threading.Thread(target=self._write, name=f"child-{name}-w", daemon=True).start()

    @property
    def returncode(self) -> int | None:
        """회수한 뒤의 종료 코드. 끝났는지는 alive()로 본다."""
        return self.process.returncode

    def alive(self) -> bool:
        if self.process.returncode is not None:
            return False
        if os.name == "nt":
            return self.process.poll() is None
        try:  # 회수하지 않고 끝났는지만 본다
            return os.waitid(os.P_PID, self.process.pid, os.WEXITED | os.WNOHANG | os.WNOWAIT) is None
        except ChildProcessError:
            return False

    def send(self, obj: dict) -> bool:
        """관리 채널로 JSON 한 줄을 보낸다. 기다리지 않는다. 자식이 끝났거나 읽지 않아 쌓였으면 False."""
        if not self.alive():
            return False
        line = json.dumps(obj, ensure_ascii=False, separators=(",", ":")) + "\n"
        try:
            self._outbox.put_nowait(line.encode("utf-8"))
            return True
        except queue.Full:
            return False

    def _write(self) -> None:
        while (data := self._outbox.get()) is not None:
            try:
                self.process.stdin.write(data)
                self.process.stdin.flush()
            except (OSError, ValueError):
                return

    def _read(self, on_line) -> None:
        for raw in self.process.stdout:
            try:
                obj = json.loads(raw)
            except ValueError:
                continue  # 관리 채널 형식이 아닌 줄은 버린다(로그는 stderr로 쓴다)
            if isinstance(obj, dict):
                on_line(self, obj)

    def _kill_tree(self) -> None:
        if self._job is not None:
            self._job.kill()
        elif self.process.returncode is None:  # 아직 회수 전이라 그룹 번호가 런처 소유임이 보장된다
            try:  # start_new_session이라 그룹 ID = 자식 PID
                os.killpg(self.process.pid, signal.SIGKILL)
            except (ProcessLookupError, PermissionError):
                pass

    def stop(self, grace_s: float = STOP_GRACE_S) -> bool:
        """stop 메시지 → grace_s 대기 → 트리 강제 종료 → 회수. 스스로 끝났으면 True, 강제 종료했으면 False.

        여러 스레드가 불러도 한 번만 정리한다. 뒤에 부른 쪽은 앞의 결과를 받는다."""
        self.stopping = True
        with self._stop_lock:
            try:
                if self._graceful is None:
                    self._graceful = self._stop(grace_s)
                return self._graceful
            finally:
                if self._graceful is None:
                    self.stopping = False  # 정리 실패: 종료 감지가 다시 시도할 수 있게 한다

    def _stop(self, grace_s: float) -> bool:
        if grace_s > 0 and self.alive():
            self.send({"type": "stop"})
            wait_until(lambda: not self.alive(), grace_s)
        graceful = not self.alive()
        self._kill_tree()  # 자식이 스스로 끝나도 남은 자손·Job 핸들을 정리한다
        try:
            self.process.wait(KILL_WAIT_S)
        except subprocess.TimeoutExpired as exc:
            raise ProcessError(f"{self.name}이 강제 종료 뒤에도 끝나지 않음") from exc
        try:
            self._outbox.put_nowait(None)  # 쓰기 스레드 종료
        except queue.Full:
            pass  # 쓰기 스레드는 닫힌 stdin에서 오류로 끝난다
        for stream in (self.process.stdin, self.process.stdout):
            try:
                stream.close()
            except OSError:
                pass
        return graceful


class ProcessSupervisor:
    """이름별 자식을 시작하고 역순으로 멈춘다. 같은 이름은 정리한 뒤에만 다시 쓴다.

    여러 스레드에서 불러도 된다. 목록만 잠그고 자식 정리(최대 grace_s)는 잠금 밖에서 한다."""

    def __init__(self, log_dir: Path) -> None:
        self.log_dir = Path(log_dir)
        self.children: dict[str, Child] = {}
        self._starts = 0
        self._starting: set[str] = set()
        self._lock = threading.Lock()

    def names(self) -> list[str]:
        with self._lock:
            return list(self.children)

    def get(self, name: str) -> Child | None:
        with self._lock:
            return self.children.get(name)

    def start(self, name: str, argv: list[str], cwd: Path, env: Mapping[str, str],
              on_line: Callable[[Child, dict], None]) -> Child:
        if not NAME_RE.fullmatch(name):
            raise ProcessError("자식 이름은 영문·숫자·'_'·'-'·'.'만")
        if not argv or not all(isinstance(a, str) and a for a in argv):
            raise ProcessError("argv는 비어 있지 않은 문자열 목록")
        with self._lock:  # 같은 이름의 동시 시작을 막는다. 시작 중인 이름은 children이 아니라 _starting에 둔다
            if name in self.children or name in self._starting:
                raise ProcessError(f"이미 관리 중: {name}")
            self._starting.add(name)
            self._starts += 1
            log_path = self.log_dir / f"{self._starts:03d}-{name}.log"
        try:
            child = self._spawn(name, argv, cwd, env, on_line, log_path)
            with self._lock:
                self.children[name] = child
            return child
        finally:
            with self._lock:
                self._starting.discard(name)

    def _spawn(self, name, argv, cwd, env, on_line, log_path: Path) -> Child:
        # Windows: 정지 상태로 만들어 Job 배정 뒤 재개한다(_WinJob)
        flags = subprocess.CREATE_NEW_PROCESS_GROUP | 0x4 if os.name == "nt" else 0  # 0x4 = CREATE_SUSPENDED
        try:
            self.log_dir.mkdir(parents=True, exist_ok=True)
            with log_path.open("xb") as log:  # 기존 로그를 덮거나 링크를 따라가지 않는다
                process = subprocess.Popen(argv, cwd=cwd, env=dict(env), stdin=subprocess.PIPE,
                                           stdout=subprocess.PIPE, stderr=log, close_fds=True,
                                           start_new_session=os.name != "nt", creationflags=flags)
        except (OSError, ValueError) as exc:
            raise ProcessError(f"{name} 시작 실패: {exc}") from exc
        try:
            return Child(name, process, log_path, on_line)
        except ProcessError:
            process.kill()
            process.wait(KILL_WAIT_S)
            raise

    def _remove(self, child: Child) -> None:
        with self._lock:
            if self.children.get(child.name) is child:
                del self.children[child.name]

    def exited(self) -> list[Child]:
        """스스로 끝난 자식의 남은 자손·파이프를 정리하고 목록에서 빼서 돌려준다 (자식 종료 감지).

        다른 스레드가 정리 중인 자식은 건너뛴다(그쪽이 목록에서 뺀다). 정리에 실패한 자식은 목록에 남겨 다음에 다시 시도한다."""
        with self._lock:
            candidates = [c for c in self.children.values() if not c.stopping and not c.alive()]
        done = []
        for child in candidates:
            try:
                child.stop(0)
            except ProcessError:
                continue
            self._remove(child)
            done.append(child)
        return done

    def stop(self, name: str, grace_s: float = STOP_GRACE_S) -> bool | None:
        child = self.get(name)
        if child is None:
            return None
        graceful = child.stop(grace_s)  # 정리에 실패하면(ProcessError) 목록에 남겨 다시 멈출 수 있게 한다
        self._remove(child)
        return graceful

    def stop_all(self, grace_s: float = STOP_GRACE_S) -> dict[str, bool]:
        """늦게 시작한 것부터 멈춘다. {이름: 스스로 끝났는지}. 실패해도 나머지를 계속 멈춘다."""
        results, failures = {}, []
        for name in reversed(self.names()):
            try:
                results[name] = self.stop(name, grace_s)
            except ProcessError as exc:
                failures.append(str(exc))
        if failures:
            raise ProcessError("; ".join(failures))
        return results


def wait_until(check: Callable[[], object], timeout_s: float, interval_s: float = 0.01):
    """check()가 참이 될 때까지 기다린다. 제한 시간이 지나면 None."""
    deadline = time.monotonic() + timeout_s
    while True:
        value = check()
        if value or time.monotonic() >= deadline:
            return value or None
        time.sleep(interval_s)
