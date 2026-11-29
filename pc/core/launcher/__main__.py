"""Run the application under MR !148 lifecycle supervision (no hardware auto-connect)."""
from __future__ import annotations

import argparse
from pathlib import Path
import signal
import sys
import threading
import time

from .launcher import BACKEND, Launcher
from .bridge import BackendBridge
from .processes import wait_until


def main():
    from core.application.__main__ import default_data_dir
    from core.application.managed import registry_options
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("csv", type=Path, nargs="?")
    parser.add_argument("--demo", action="store_true")
    parser.add_argument("--port", type=int, default=8765)
    parser.add_argument("--hz", type=float, default=100)
    parser.add_argument("--data-dir", type=Path)
    parser.add_argument("--state-dir", type=Path)
    parser.add_argument("--registry", type=Path)
    parser.add_argument("--tokens", type=Path)
    parser.add_argument("--allow-mcp-ros", action="store_true")
    parser.add_argument("--desktop-socket", type=Path)
    args = parser.parse_args()
    if args.allow_mcp_ros and not args.tokens:
        parser.error("--allow-mcp-ros requires an explicit token registry")
    args.data_dir = args.data_dir or default_data_dir(demo=args.demo)
    if args.csv and args.demo:
        parser.error("Choose either --demo or a replay CSV")
    if not 0 <= args.port <= 65535 or not 0 < args.hz <= 10000:
        parser.error("Invalid port or sampling rate")
    registry, _ = registry_options(args.registry, args.demo)
    pc_root = Path(__file__).resolve().parents[2]
    argv = [sys.executable, "-m", "core.application", "--managed", "--port", str(args.port),
            "--hz", str(args.hz), "--data-dir", str(args.data_dir.resolve())]
    if args.demo:
        argv.append("--demo")
    if args.allow_mcp_ros:
        argv.append("--allow-mcp-ros")
    if args.csv:
        argv.append(str(args.csv.resolve()))
    for name in ("registry", "tokens"):
        value = getattr(args, name)
        if value:
            argv.extend(["--" + name, str(value.resolve())])
    bridge = BackendBridge(registry)
    stop_requested_by_desktop = threading.Event()
    stop_id = None
    if args.desktop_socket is not None:
        if not args.desktop_socket.is_absolute():
            parser.error("The desktop socket path must be absolute")
        argv.extend(["--desktop-socket", str(args.desktop_socket)])
        from core.application.desktop import STOP_ID, write_stop_result

    def on_backend_message(child, message):
        nonlocal stop_id
        if message.get("type") != "desktop_stop":
            bridge.on_backend_message(child, message)
            return
        requested_id = message.get("stop_id")
        if (args.desktop_socket is not None and child.name == BACKEND and stop_id is None
                and launcher.status()["backend_state"] == "ready"
                and isinstance(requested_id, str) and STOP_ID.fullmatch(requested_id)):
            stop_id = requested_id
            stop_requested_by_desktop.set()

    launcher = Launcher(args.state_dir or args.data_dir / "launcher", argv, pc_root,
                        on_scenario_exit=bridge.on_scenario_exit, on_backend_message=on_backend_message)
    bridge.attach(launcher)

    def stop_requested(_signum, _frame):
        raise KeyboardInterrupt
    previous = signal.signal(signal.SIGTERM, stop_requested)
    exit_code = 0
    try:
        launcher.open()
        try:
            launcher.start_backend()
            if not wait_until(lambda: bridge.gateway_url is not None, 2):
                raise RuntimeError("Backend became ready without a registered API address")
            print("Backend ready: " + str(bridge.gateway_url), flush=True)
            while launcher.status()["backend_state"] == "ready":
                if stop_requested_by_desktop.wait(.1):
                    break
        finally:
            result = launcher.close()
            if stop_id is not None:
                backend_exit = next((child for child in reversed(launcher.status()["exits"])
                                     if child["name"] == BACKEND), None)
                ok = not result["attention_required"] and backend_exit is not None and backend_exit["returncode"] == 0
                write_stop_result(args.desktop_socket, stop_id, ok)
                exit_code = 0 if ok else 1
                if result["error"] is not None:
                    print("Desktop shutdown left a child under supervision: " + result["error"], file=sys.stderr, flush=True)
                    # Keep the state lock while the existing watcher can still reap the child.
                    while launcher.status()["children"]:
                        time.sleep(.2)
    except KeyboardInterrupt:
        pass
    finally:
        signal.signal(signal.SIGTERM, previous)
    return exit_code


if __name__ == "__main__":
    raise SystemExit(main())
