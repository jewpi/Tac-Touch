"""Run the headless app: python -m core.application [sensor.csv] [--demo]."""

from __future__ import annotations

import argparse
import asyncio
import math
import json
import os
import signal
from pathlib import Path

from core.gateway.server import DEFAULT_PORT, GRANTS, MSG_VERS, Gateway, load_tokens
from core.profiles.service import key as validated_key
from .runtime import ApplicationRuntime
from .sources import CsvPort, CsvReplaySource, DemoSource, demo_lines, mock_ports

POLL_S = 0.005


def default_data_dir(demo=False):
    if os.name == "nt":
        base = Path(os.environ.get("LOCALAPPDATA", Path.home() / "AppData" / "Local"))
    else:
        base = Path(os.environ.get("XDG_DATA_HOME", Path.home() / ".local" / "share"))
    return base / ("tactile-app-demo" if demo else "tactile-app")


def compose(*, data_dir=None, mode="live", source_lines=None, source_name="demo.csv", demo=False, tokens=None, execution=None, gateway_options=None, device_key="mcu0", allow_mcp_ros=False, **device_options):
    mode = "mock" if demo else mode
    pending = []
    gateway = None

    def publish(message):
        if gateway is None:
            pending.append(message)
        else:
            gateway.publish(message)

    def forget(topic, source=None):
        if gateway is not None:
            gateway.forget(topic, source)

    adapter = None
    if demo:
        from core.control import MockGripperAdapter
        adapter = MockGripperAdapter()
    runtime = ApplicationRuntime(publish, forget, data_dir=Path(data_dir or default_data_dir(demo=demo or mode == "mock")),
                                 mode=mode, gripper_adapter=adapter, execution=execution, allow_mcp_ros=allow_mcp_ros, **device_options)
    source = (DemoSource(runtime, source_name) if demo else
              CsvReplaySource(runtime, source_lines, source_name, validated_key(device_key, "device_key")) if source_lines is not None else None)
    handlers = runtime.handlers()
    if source:
        handlers.update({kind: runtime._guard(handler, kind) for kind, handler in source.handlers().items()})
    if demo:
        profile = {"schema_version": 1, "id": "demo-tip", "version": "1", "name": "모의 8채널 팁",
                   "coordinate_frame": "tip", "length_unit": "mm", "rotation_unit": "deg", "input_format": "csv",
                   "simulation": True,
                   "sensors": [{"sensor_id": f"ch{k}", "channel_id": k, "group": "left" if k < 4 else "right",
                                "row": k % 4 // 2, "col": k % 2, "x_sign": 1, "y_sign": 1,
                                "position": [k % 2 * 5, k % 4 // 2 * 5, 0], "rotation": [0, 0, 0]} for k in range(8)]}
        runtime.profiles.save(profile)
        if not any(installation["device_key"] == "demo" for installation in runtime.profiles.installations()):
            runtime.profiles.install({"device_key": "demo", "profile_id": "demo-tip", "version": "1", "gripper_id": "gripper0"})
        else:
            installation = next(i for i in runtime.profiles.installations() if i["device_key"] == "demo")
            if (installation["profile_id"], installation["version"], installation.get("gripper_id")) == ("demo-tip", "1", None):
                runtime.profiles.install({**installation, "gripper_id": "gripper0"})
        runtime._rebuild_detectors()
    options = {"msg_ver": "0.2", "tokens": tokens,
               "open_grants": frozenset({"observe", "edit", "policy", "drive"}) if demo and not tokens else None}
    options.update(gateway_options or {})
    gateway = Gateway(runtime.session, handlers, **options)
    for message in pending:
        gateway.publish(message)
    runtime.start()
    return runtime, gateway, source


async def live(port=DEFAULT_PORT, *, data_dir=None, tokens=None, context="live", gateway_options=None, **device_options):
    runtime, gateway, _ = compose(data_dir=data_dir, mode=context, tokens=tokens, gateway_options=gateway_options, **device_options)
    try:
        bound = await gateway.start(port=port)

        print(f"ws://127.0.0.1:{bound} session={runtime.session} {context} (장치 선택 대기)")
        while True:
            runtime.poll()
            await asyncio.sleep(POLL_S)
    finally:
        await gateway.close()
        runtime.close()


async def replay(path: Path, hz: float, port: int, *, data_dir=None, tokens=None, open_grants=None,
                 device_key="mcu0", msg_ver="0.2", **options):
    if not math.isfinite(hz) or not 0 < hz <= 10000:
        raise ValueError("hz must be between 0 and 10000")
    lines = Path(path).read_text(encoding="utf-8").splitlines()
    runtime, gateway, source = compose(data_dir=data_dir, mode="replay", source_lines=lines, source_name=Path(path).name, tokens=tokens, device_key=device_key,
                                       gateway_options={**options, "open_grants": open_grants, "msg_ver": msg_ver})
    try:
        # Validate before binding so a bad file cannot leave a healthy-looking server.
        try:
            source.tick()
        except ValueError as exc:
            raise SystemExit(str(exc)) from exc
        bound = await gateway.start(port=port)

        print(f"ws://127.0.0.1:{bound} session={runtime.session} replay: {path}")
        while True:
            runtime.poll()
            source.tick()
            await asyncio.sleep(1 / hz)
    finally:
        await gateway.close()
        runtime.close()


async def demo(port, *, data_dir=None, tokens=None, gateway_options=None):
    runtime, gateway, source = compose(data_dir=data_dir, demo=True, tokens=tokens, gateway_options=gateway_options)
    try:
        source.tick()
        bound = await gateway.start(port=port)

        print(f"ws://127.0.0.1:{bound} session={runtime.session} demo (센서·그리퍼 모두 모의)")
        while True:
            runtime.poll()
            source.tick()
            await asyncio.sleep(0.01)
    finally:
        await gateway.close()
        runtime.close()


def parse_grants(text):
    grants = frozenset(value for value in text.split(",") if value)
    if not grants <= set(GRANTS):
        raise argparse.ArgumentTypeError("Unknown development grant")
    return grants


def parse_device_key(text):
    try:
        return validated_key(text, "device_key")
    except ValueError as exc:
        raise argparse.ArgumentTypeError(str(exc)) from exc


def gateway_options(args):
    options = {"msg_ver": getattr(args, "msg_ver", "0.2")}
    if getattr(args, "desktop_socket", None) is not None:
        options["open_grants"] = None
    elif getattr(args, "dev_open_grants", None) is not None:
        options["open_grants"] = args.dev_open_grants
    return options


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("csv", type=Path, nargs="?")
    parser.add_argument("--hz", type=float, default=100)
    parser.add_argument("--port", type=int, default=DEFAULT_PORT)
    parser.add_argument("--data-dir", type=Path)
    parser.add_argument("--device-key", type=parse_device_key, default="mcu0", help="Original source key for CSV replay")
    parser.add_argument("--mock-ports", type=Path, nargs="+", metavar="CSV", help="One synthetic serial port per CSV")
    parser.add_argument("--msg-ver", choices=MSG_VERS, default="0.2")
    parser.add_argument("--dev-open-grants", type=parse_grants, help="Explicit unauthenticated grants; synthetic input only")
    parser.add_argument("--demo", action="store_true", help="합성 센서와 모의 그리퍼로 실행")
    parser.add_argument("--tokens", type=Path, help="Authenticated caller registry; token values are never printed")
    parser.add_argument("--allow-mcp-ros", action="store_true", help="Allow unscoped authenticated MCP callers to request ROS operations, subject to grants")
    parser.add_argument("--registry", type=Path, help="Registered scenario specifications and mount mapping")
    parser.add_argument("--managed", action="store_true", help="Launcher-owned JSON management channel")
    parser.add_argument("--desktop-socket", type=Path, help="Private Linux desktop Unix socket (managed mode)")
    args = parser.parse_args()
    args.data_dir = args.data_dir or default_data_dir(demo=args.demo or bool(args.mock_ports))
    if sum(bool(value) for value in (args.demo, args.csv, args.mock_ports)) > 1:
        parser.error("Choose only one of --demo, a replay CSV or --mock-ports")
    if not math.isfinite(args.hz) or not 0 < args.hz <= 10000:
        parser.error("hz must be between 0 and 10000")
    if args.desktop_socket is not None and (not args.managed or args.port != 0 or args.dev_open_grants is not None):
        parser.error("--desktop-socket requires --managed --port 0 and disables development open grants")
    if args.dev_open_grants is not None and not (args.demo or args.csv or args.mock_ports):
        parser.error("--dev-open-grants is restricted to synthetic input")
    if args.allow_mcp_ros and (not args.tokens or args.dev_open_grants is not None):
        parser.error("--allow-mcp-ros requires an explicit token registry and no development open grants")
    tokens = load_tokens(json.loads(args.tokens.read_text(encoding="utf-8"))) if args.tokens else {}
    if args.managed:
        from .managed import run_managed
        asyncio.run(run_managed(args, tokens))
        return
    # A launcher stops the child with SIGTERM; use the same cleanup path as Ctrl+C.
    def request_shutdown(signum, frame):
        raise KeyboardInterrupt

    previous_term = signal.signal(signal.SIGTERM, request_shutdown)
    try:
        options = gateway_options(args)
        if args.demo:
            run = demo(args.port, data_dir=args.data_dir, tokens=tokens, gateway_options=options)
        elif args.csv:
            run = replay(args.csv, args.hz, args.port, data_dir=args.data_dir, tokens=tokens,
                         device_key=args.device_key, **options)
        elif args.mock_ports:
            run = live(args.port, data_dir=args.data_dir, tokens=tokens, context="mock", gateway_options=options,
                       **mock_ports(args.mock_ports, args.hz))
        else:
            run = live(args.port, data_dir=args.data_dir, tokens=tokens, gateway_options=options, allow_mcp_ros=args.allow_mcp_ros)
        asyncio.run(run)
    except KeyboardInterrupt:
        pass
    finally:
        signal.signal(signal.SIGTERM, previous_term)


if __name__ == "__main__":
    main()
