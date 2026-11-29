#!/usr/bin/env python3
"""Start or stop the managed Linux desktop backend via its local socket."""
from __future__ import annotations

import argparse
from contextlib import contextmanager
from datetime import datetime, timezone
import errno
import fcntl
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import socket
import stat
import struct
import subprocess
import sys
import tempfile
import time
import uuid

from core.gateway.server import DESKTOP_TOKEN

READY_SECONDS = 15.0
STOP_SECONDS = 45.0
MAX_LINE_BYTES = 1024 * 1024
STOP_ID = re.compile(r"[0-9a-f]{32}")
FIRMWARE_TOOL_BUNDLE_ID = re.compile(r"[0-9a-f]{64}")


class LaunchError(RuntimeError):
    pass


class IncompleteShutdown(LaunchError):
    def __init__(self):
        super().__init__("The managed launcher stopped but cleanup was incomplete")


def user_paths(demo=False):
    state = Path(os.environ.get("XDG_STATE_HOME") or Path.home() / ".local" / "state")
    data = Path(os.environ.get("XDG_DATA_HOME") or Path.home() / ".local" / "share")
    return state / "tactile-app", data / ("tactile-app-demo" if demo else "tactile-app")


def _private_dir(path):
    info = path.lstat()
    return stat.S_ISDIR(info.st_mode) and info.st_uid == os.getuid() and stat.S_IMODE(info.st_mode) == 0o700


def _cache_firmware_tools(bundle, state_dir):
    bundle_id = (bundle / "bundle-id").read_text(encoding="ascii").strip()
    if not FIRMWARE_TOOL_BUNDLE_ID.fullmatch(bundle_id):
        raise ValueError("Invalid firmware tool bundle ID")
    root = (state_dir / "firmware-tools").absolute()
    root.mkdir(parents=True, exist_ok=True, mode=0o700)
    if not _private_dir(root):
        raise ValueError("Firmware tool cache directory must be private")
    cache = root / bundle_id
    if not cache.exists():
        with tempfile.TemporaryDirectory(prefix=".stage-", dir=root) as temporary:
            staged = shutil.copytree(bundle, Path(temporary) / "tools")
            staged.chmod(0o700)
            if (staged / "nano" / "data").is_dir():
                # CLI writes its inventory to the data directory, even when uploading offline.
                (staged / "nano" / "data").chmod(0o700)
                nano = cache / "nano"
                config = {"directories": {key: str(nano / key) for key in ("data", "downloads", "user")}}
                (staged / "nano" / "arduino-cli.json").write_text(json.dumps(config), encoding="utf-8")
            staged.rename(cache)
    if not _private_dir(cache):
        raise ValueError("Firmware tool bundle cache must be private")
    # The desktop starts a new launcher only when the previous one is idle.
    for previous in root.iterdir():
        if previous != cache and FIRMWARE_TOOL_BUNDLE_ID.fullmatch(previous.name) and _private_dir(previous):
            shutil.rmtree(previous, ignore_errors=True)
    return cache


def _firmware_environment(pc_root, data_dir, state_dir, log):
    env = os.environ.copy()
    if "TACTILE_FIRMWARE_DIR" not in env:
        firmware = (data_dir / "firmware").absolute()
        try:
            firmware.mkdir(parents=True, exist_ok=True, mode=0o700)
        except OSError as exc:
            log(f"Could not create the firmware registration directory: {exc}")
        env["TACTILE_FIRMWARE_DIR"] = str(firmware)
    bundle = pc_root.parent / "firmware-tools"
    tools = {"TACTILE_ARDUINO_CLI": "nano/arduino-cli", "TACTILE_ARDUINO_CONFIG": "nano/arduino-cli.json",
             "TACTILE_DFU_UTIL": "giga/dfu-util"}
    if bundle.is_dir() and any(key not in env for key in tools):
        try:
            # Keep tools accessible after the AppImage mount disappears on GUI exit.
            cache = _cache_firmware_tools(bundle, state_dir)
            for key, relative in tools.items():
                path = cache / relative
                if path.is_file():
                    env.setdefault(key, str(path))
        except (OSError, ValueError) as exc:
            log(f"Could not prepare bundled firmware upload tools: {exc}")
    return env


def desktop_socket(demo):
    mode = "demo" if demo else "live"
    runtime = os.environ.get("XDG_RUNTIME_DIR")
    if runtime:
        base = Path(runtime)
        candidate = base / "tactile-app" / (mode + ".sock")
        try:
            if base.is_absolute() and len(os.fsencode(candidate)) <= 107 and _private_dir(base):
                candidate.parent.mkdir(mode=0o700, exist_ok=True)
                if not _private_dir(candidate.parent):
                    raise LaunchError("Desktop socket directory must be private and owned by the current user")
                return candidate
        except FileNotFoundError:
            pass
    tmp = Path("/tmp")
    info = tmp.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != 0 or not info.st_mode & stat.S_ISVTX:
        raise LaunchError("No secure directory for the desktop socket")
    directory = tmp / f"tactile-app-{os.getuid()}"
    directory.mkdir(mode=0o700, exist_ok=True)
    if not _private_dir(directory):
        raise LaunchError("Desktop socket directory must be private and owned by the current user")
    return directory / (mode + ".sock")


def _owned_fd(path, flags):
    fd = os.open(path, flags | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
    info = os.fstat(fd)
    if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid():
        os.close(fd)
        raise LaunchError("Desktop state must be a regular file owned by the current user")
    return fd


@contextmanager
def exclusive_lock(path, deadline):
    fd = _owned_fd(path, os.O_CREAT | os.O_RDWR)
    try:
        os.fchmod(fd, 0o600)
        while True:
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except BlockingIOError:
                if time.monotonic() >= deadline:
                    raise LaunchError("Another desktop startup or shutdown is in progress")
                time.sleep(.05)
        yield
    finally:
        os.close(fd)


@contextmanager
def _launcher_idle(state_dir):
    try:
        fd = _owned_fd(state_dir / "launcher.lock", os.O_RDONLY)
    except FileNotFoundError:
        yield True
        return
    try:
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            yield False
        else:
            yield True
    finally:
        os.close(fd)


def _socket_identity(path):
    try:
        info = path.lstat()
    except FileNotFoundError:
        return None
    if (not stat.S_ISSOCK(info.st_mode) or info.st_uid != os.getuid()
            or stat.S_IMODE(info.st_mode) != 0o600):
        raise LaunchError("The desktop socket path has an unexpected type, owner or permissions")
    return info.st_dev, info.st_ino


def _token_path(socket_path, role):
    return socket_path.with_name(socket_path.name + "." + role + ".auth")


def load_desktop_token(socket_path, role):
    path = _token_path(socket_path, role)
    try:
        with os.fdopen(_owned_fd(path, os.O_RDONLY), encoding="utf-8") as stream:
            if stat.S_IMODE(os.fstat(stream.fileno()).st_mode) != 0o600:
                raise LaunchError("Desktop credentials must use mode 0600")
            value = stream.read(130).removesuffix("\n")
    except (OSError, ValueError) as exc:
        raise LaunchError("Desktop credentials are unavailable; stop the previous app backend and reopen the app") from exc
    if not DESKTOP_TOKEN.fullmatch(value):
        raise LaunchError("Desktop credentials are invalid")
    return value


def _write_desktop_tokens(socket_path):
    for role in ("gui", "mcp"):
        fd, name = tempfile.mkstemp(prefix=".desktop-auth-", dir=socket_path.parent)
        temporary = Path(name)
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as stream:
                stream.write(secrets.token_urlsafe(32) + "\n")
                stream.flush()
                os.fsync(stream.fileno())
            os.replace(temporary, _token_path(socket_path, role))
        finally:
            temporary.unlink(missing_ok=True)


class _DesktopLink:
    def __init__(self, stream):
        self.stream = stream
        self.buffer = bytearray()
        self.session = ""

    def request(self, kind, body, deadline):
        request_id = uuid.uuid4().hex
        request = {"type": "req", "req_id": request_id, "session": self.session, "kind": kind, "body": body}
        self._timeout(deadline)
        self.stream.sendall((json.dumps(request, separators=(",", ":")) + "\n").encode("utf-8"))
        while True:
            self._timeout(deadline)
            end = self.buffer.find(b"\n")
            if end < 0:
                remaining = MAX_LINE_BYTES + 1 - len(self.buffer)
                if remaining <= 0:
                    raise LaunchError("Desktop response exceeded the size limit")
                chunk = self.stream.recv(min(65536, remaining))
                if not chunk:
                    raise LaunchError("Desktop backend closed the connection")
                self.buffer.extend(chunk)
                continue
            message = json.loads(self.buffer[:end])
            del self.buffer[:end + 1]
            if not isinstance(message, dict):
                raise LaunchError("Invalid desktop response")
            if message.get("type") == "res" and message.get("req_id") == request_id:
                session = message.get("session")
                if not isinstance(session, str) or not session or self.session and self.session != session:
                    raise LaunchError("Unexpected desktop session")
                self.session = session
                return message

    def _timeout(self, deadline):
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise TimeoutError("Desktop backend response timed out")
        self.stream.settimeout(remaining)


@contextmanager
def _connect(path, deadline):
    identity = _socket_identity(path)
    if identity is None:
        raise FileNotFoundError(errno.ENOENT, "Desktop socket has not been created")
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as stream:
        stream.settimeout(max(.001, deadline - time.monotonic()))
        stream.connect(str(path))
        credentials = struct.Struct("iII")
        _, uid, _ = credentials.unpack(stream.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, credentials.size))
        if uid != os.getuid() or _socket_identity(path) != identity:
            raise LaunchError("The desktop socket owner changed during connection")
        yield _DesktopLink(stream)


def _probe(link, demo, deadline, *, role, token):
    hello = link.request("client/hello", {"client": role, "token": token}, deadline)
    identity = hello.get("result")
    if (hello.get("status") != "applied" or not isinstance(identity, dict)
            or identity.get("client") != role):
        raise LaunchError("Desktop backend did not accept the local role")
    if link.request("subscribe", {}, deadline).get("status") != "applied":
        raise LaunchError("Desktop backend subscription was rejected")
    status = link.request("desktop/request", {"action": "status"}, deadline)
    result = status.get("result")
    if (status.get("status") != "applied" or not isinstance(result, dict)
            or result.get("service") != "desktop" or result.get("mode") != ("mock" if demo else "live")):
        raise LaunchError("The local socket is not a compatible managed desktop backend")


def _launch(pc_root, data_dir, state_dir, supervisor_dir, path, demo, log):
    command = [sys.executable, "-u", "-m", "core.launcher", "--port", "0",
               "--desktop-socket", str(path), "--data-dir", str(data_dir), "--state-dir", str(supervisor_dir)]
    mode = "demo" if demo else "live"
    if demo:
        command.append("--demo")
    env = None if demo else _firmware_environment(pc_root, data_dir, supervisor_dir, log)
    logfile = state_dir / ("backend-" + mode + ".log")
    with logfile.open("a", encoding="utf-8") as output:
        output.write("\n[" + datetime.now(timezone.utc).isoformat() + "] Starting managed " + mode + " backend\n")
        output.flush()
        child = subprocess.Popen(command, cwd=pc_root, env=env, stdin=subprocess.DEVNULL, stdout=output,
                                 stderr=subprocess.STDOUT, start_new_session=True, close_fds=True)
    log("Started managed launcher pid=" + str(child.pid) + "; log=" + str(logfile))
    return child


def ensure_backend(pc_root, data_dir, state_dir, demo, *, timeout=READY_SECONDS, log=lambda _message: None):
    state_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
    path = desktop_socket(demo)
    supervisor_dir = state_dir / ("managed-demo" if demo else "managed-live")
    deadline = time.monotonic() + timeout
    child = None
    previous_stop = None
    with exclusive_lock(state_dir / "backend-launch.lock", deadline):
        while time.monotonic() < deadline:
            attempt_deadline = min(deadline, time.monotonic() + 1)
            try:
                identity = _socket_identity(path)
                with _connect(path, attempt_deadline) as link:
                    _probe(link, demo, attempt_deadline, role="gui", token=load_desktop_token(path, "gui"))
            except (FileNotFoundError, ConnectionRefusedError) as exc:
                if child is not None and child.poll() is not None:
                    raise LaunchError("Managed launcher exited during startup; see its backend log") from exc
                if child is None:
                    with _launcher_idle(supervisor_dir) as idle:
                        if not idle:
                            raise LaunchError("The managed launcher is already active without a compatible desktop socket") from exc
                        # A stale socket can only belong to the idle launcher and same user.
                        if _socket_identity(path) != identity:
                            continue
                        if identity is not None:
                            path.unlink()
                        previous_stop = _stop_receipt(path)
                    _write_desktop_tokens(path)
                    child = _launch(pc_root, data_dir, state_dir, supervisor_dir, path, demo, log)
            except (TimeoutError, LaunchError, ValueError) as exc:
                if child is None:
                    raise LaunchError("The existing desktop socket is incompatible or not responding; stop the previous app backend and reopen the app") from exc
                if child.poll() is not None:
                    raise LaunchError("Managed launcher exited during startup; see its backend log") from exc
            else:
                with _launcher_idle(supervisor_dir) as idle:
                    if idle:
                        raise LaunchError("The desktop socket is not owned by an active launcher in this state directory")
                # Clear only the old receipt after our new launcher is ready.
                # A failed startup or a probe of an existing launcher preserves it.
                if previous_stop is not None and _stop_receipt(path) == previous_stop:
                    _stop_path(path).unlink(missing_ok=True)
                return path
            time.sleep(.05)
    raise LaunchError("Desktop backend did not become ready; see its backend log")


def _stop_path(path):
    return path.with_name(path.name + ".stop.json")


def write_stop_result(path, stop_id, ok):
    target = _stop_path(path)
    fd, name = tempfile.mkstemp(prefix=".stop-", dir=target.parent)
    temporary = Path(name)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as output:
            json.dump({"stop_id": stop_id, "ok": ok}, output)
            output.flush()
            os.fsync(output.fileno())
        os.replace(temporary, target)
    finally:
        temporary.unlink(missing_ok=True)


def _stop_receipt(path):
    try:
        fd = _owned_fd(_stop_path(path), os.O_RDONLY)
    except FileNotFoundError:
        return None
    with os.fdopen(fd, encoding="utf-8") as stream:
        try:
            value = json.loads(stream.read(512))
        except ValueError:
            return None
    if isinstance(value, dict):
        stop_id, ok = value.get("stop_id"), value.get("ok")
        if isinstance(stop_id, str) and STOP_ID.fullmatch(stop_id) and type(ok) is bool:
            return stop_id, ok
    return None


def stop_backend(state_dir, demo, *, timeout=STOP_SECONDS):
    state_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
    path = desktop_socket(demo)
    supervisor_dir = state_dir / ("managed-demo" if demo else "managed-live")
    deadline = time.monotonic() + timeout
    stop_id = uuid.uuid4().hex
    with exclusive_lock(state_dir / "backend-launch.lock", deadline):
        try:
            request_deadline = min(deadline, time.monotonic() + 2)
            with _connect(path, request_deadline) as link:
                _probe(link, demo, request_deadline, role="gui", token=load_desktop_token(path, "gui"))
                with _launcher_idle(supervisor_dir) as idle:
                    if idle:
                        raise LaunchError("The desktop socket is not owned by an active launcher in this state directory")
                try:
                    reply = link.request("desktop/request", {"action": "stop", "stop_id": stop_id}, request_deadline)
                except (OSError, LaunchError, ValueError):
                    # The backend may close the socket before its acceptance response arrives.
                    reply = None
                if reply is not None and reply.get("status") not in {"accepted", "applied"}:
                    raise LaunchError("The managed launcher did not accept the desktop stop request")
        except (FileNotFoundError, ConnectionRefusedError) as exc:
            with _launcher_idle(supervisor_dir) as idle:
                if idle:
                    receipt = _stop_receipt(path)
                    if receipt is not None and not receipt[1]:
                        raise IncompleteShutdown() from exc
                    return
            raise LaunchError("An active launcher has no reachable desktop socket") from exc
        while time.monotonic() < deadline:
            receipt = _stop_receipt(path)
            if receipt is not None and receipt[0] == stop_id:
                with _launcher_idle(supervisor_dir) as idle:
                    if idle:
                        for role in ("gui", "mcp"):
                            _token_path(path, role).unlink(missing_ok=True)
                        if not receipt[1]:
                            raise IncompleteShutdown()
                        return
            time.sleep(.05)
    raise LaunchError("Managed launcher shutdown could not be confirmed")


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--demo", action="store_true", help="Use isolated synthetic data")
    operation = parser.add_mutually_exclusive_group()
    operation.add_argument("--ensure", action="store_true", help="Ensure the desktop backend and return the GUI endpoint")
    operation.add_argument("--stop", action="store_true", help="Stop the managed desktop backend")
    operation.add_argument("--mcp-connect", action="store_true", help="Return the running backend's local MCP endpoint")
    args = parser.parse_args(argv)
    pc_root = Path(__file__).resolve().parents[2]
    state_dir, data_dir = user_paths(args.demo)
    try:
        mode = "mock" if args.demo else "live"
        if args.mcp_connect:
            path = desktop_socket(args.demo)
            deadline = time.monotonic() + 3
            with _connect(path, deadline) as link:
                token = load_desktop_token(path, "mcp")
                _probe(link, args.demo, deadline, role="mcp", token=token)
                print(json.dumps({"socket": str(path), "token": token, "mode": mode}), flush=True)
        elif args.stop:
            stop_backend(state_dir, args.demo)
        else:
            state_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
            with (state_dir / "launcher.log").open("a", encoding="utf-8") as output:
                def log(message):
                    print("[" + datetime.now(timezone.utc).isoformat() + "] " + message, file=output, flush=True)

                path = ensure_backend(pc_root, data_dir, state_dir, args.demo, log=log)
            print(json.dumps({"socket": str(path), "token": load_desktop_token(path, "gui"), "mode": mode}), flush=True)
    except (LaunchError, OSError, ValueError) as exc:
        detail = str(exc) if isinstance(exc, LaunchError) else type(exc).__name__
        print("Desktop backend operation failed: " + detail, file=sys.stderr, flush=True)
        return 2 if isinstance(exc, IncompleteShutdown) else 1
    except KeyboardInterrupt:
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
