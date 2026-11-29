"""Launcher-owned JSON management channel around the real application runtime."""
from __future__ import annotations

import asyncio
import json
import os
import sys
import threading
import time

from core.gateway.server import Caller
from core.launcher.backend import Pipe, PipeSpawner
from core.launcher.liveness import ManagementWatch, Timing
from core.launcher.registry import ScenarioSpec, check_mounts, load_registry
from .execution import demo_registry


def registry_options(path, demo=False):
    if path:
        return load_registry(path), check_mounts(json.loads(path.read_text(encoding="utf-8")).get("mounts", {}))
    if demo:
        return demo_registry(), {}
    from scenarios.hold import SPEC as hold
    from scenarios.pick_place_1cycle import SPEC as pick_place
    from scenarios.return_home import SPEC as return_home
    return {entry["scenario_id"]: ScenarioSpec.from_dict(entry) for entry in (hold, pick_place, return_home)}, {}


async def run_managed(args, tokens):
    from .__main__ import compose, POLL_S, gateway_options
    from .sources import mock_ports
    launch_gen, backend_gen = os.environ.get("TACTILE_LAUNCH_GEN"), os.environ.get("TACTILE_BACKEND_GEN")
    if not launch_gen or not backend_gen:
        raise ValueError("Managed mode must be started by core.launcher")
    sys.stdin.reconfigure(encoding="utf-8")
    sys.stdout.reconfigure(encoding="utf-8")
    out, timing = Pipe(), Timing()
    watch = ManagementWatch(launch_gen, backend_gen, timing)
    registry, mounts = registry_options(args.registry, args.demo)
    lines = args.csv.read_text(encoding="utf-8").splitlines() if args.csv else None
    mock_files = getattr(args, "mock_ports", None)
    mock_options = mock_ports(mock_files, args.hz) if mock_files else {}
    context = "mock" if mock_files else "replay" if args.csv else "live"
    runtime, gateway, source = compose(data_dir=args.data_dir, mode=context,
        source_lines=lines, source_name=args.csv.name if args.csv else "demo.csv", demo=args.demo, tokens=tokens, allow_mcp_ros=getattr(args, 'allow_mcp_ros', False),
        device_key=getattr(args, "device_key", "mcu0"), gateway_options=gateway_options(args), **mock_options,
        execution={"registry": registry, "mounts": mounts, "watch": watch,
                   "spawner": PipeSpawner(out, timing), "timing": timing, "automatic_recording": True})
    manager = runtime.scenarios
    loop, stopping = asyncio.get_running_loop(), asyncio.Event()

    def on_line(msg):
        try:
            kind = msg.get("type")
            if kind == "mgmt_hb_res":
                manager.launcher_answer(msg)
            elif kind == "token":
                caller = Caller.from_dict(msg.get("caller"))
                token = msg.get("token")
                if caller.client != "scenario" or not isinstance(token, str) or len(token) < 32:
                    raise ValueError("Only registered scenario tokens are accepted")
                run = manager.run(caller.run_id)
                if run is None or run["state"] != "starting":
                    raise ValueError("Token is not bound to a starting run")
                tokens[token] = caller
                out({"type": "token_ok", "run_id": caller.run_id})
            elif kind == "revoke":
                tokens.pop(msg.get("token"), None)
            elif kind == "child_exit":
                manager.child_exited(msg.get("run_id"), msg.get("returncode"), bool(msg.get("forced")))
            elif kind == "stop":
                stopping.set()
        except (ValueError, TypeError, KeyError):
            print("Management message rejected", file=sys.stderr, flush=True)

    def read():
        for line in sys.stdin:
            try:
                value = json.loads(line)
            except ValueError:
                continue
            if isinstance(value, dict):
                loop.call_soon_threadsafe(on_line, value)
        loop.call_soon_threadsafe(stopping.set)

    ready, next_sample = False, time.monotonic()
    desktop_stop_requested = False
    recording_was_active = False

    def desktop_stop(stop_id):
        nonlocal desktop_stop_requested, recording_was_active
        out({"type": "desktop_stop", "stop_id": stop_id})
        desktop_stop_requested = True
        recording_was_active = runtime.recording.state()["active"]

    try:
        if source:
            source.tick()
        socket_path = getattr(args, "desktop_socket", None)
        if socket_path is None:
            port = await gateway.start(port=args.port)
        else:
            from .desktop import load_desktop_token
            capabilities = {capability for capability, flag in (
                ("ros", "TACTILE_MCP_MANAGED_ALLOW_ROS"),
                ("live", "TACTILE_MCP_MANAGED_ALLOW_LIVE_CONTROL"),
                ("mock", "TACTILE_MCP_MANAGED_ALLOW_MOCK_ACTIONS"),
            ) if os.environ.get(flag) == "1"}
            port = await gateway.start(port=args.port, desktop_socket=socket_path, desktop_mode=runtime.mode,
                                       desktop_stop=desktop_stop, desktop_ready=lambda: ready and watch.alive(),
                                       desktop_tokens={role: load_desktop_token(socket_path, role) for role in ("gui", "mcp")},
                                       mcp_capabilities=capabilities,
                                       ros_needs_disconnect_approval=runtime.ros.disconnect_requires_approval,
                                       mcp_action_binding=runtime.mcp_action_binding, mcp_action_guard=runtime.run_mcp_action)
        threading.Thread(target=read, name="management-input", daemon=True).start()
        while not stopping.is_set():
            now = time.monotonic()
            if source and now >= next_sample:
                source.tick()
                next_sample = now + 1 / args.hz
            runtime.poll()
            request = manager.launcher_request()
            if request is not None:
                out(request)
            if not ready and watch.alive():
                out({"type": "ready", "launch_gen": launch_gen, "backend_gen": backend_gen,
                     "port": port, "session": runtime.session})
                ready = True
            await asyncio.sleep(POLL_S)
        manager.shutdown()
        deadline = time.monotonic() + timing.stop_s
        while manager.active() and time.monotonic() < deadline:
            runtime.poll()
            request = manager.launcher_request()
            if request is not None:
                out(request)
            await asyncio.sleep(POLL_S)
    finally:
        # Keep the final lifecycle events in the authoritative log before closing.
        try:
            runtime.poll()
            await gateway.close()
        finally:
            if desktop_stop_requested:
                recording_was_active = recording_was_active or runtime.recording.state()["active"]
            runtime.close()
            if desktop_stop_requested and recording_was_active and runtime.recording.state()["state"] == "error":
                raise RuntimeError("Active recording could not be finalized during desktop shutdown")
