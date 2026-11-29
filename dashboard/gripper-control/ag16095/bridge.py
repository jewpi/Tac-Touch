"""Version 1 NDJSON child-process IPC. stdout contains responses only."""

import argparse
import json
import sys
from time import monotonic_ns

from .controller import ControlError, GripperController, SlipSample
from .driver import AG16095, MockRegisters
from .model import Calibration, ControlSettings, number
from .transport import TransportError, open_serial

SETTINGS_SCHEMA = {
    "force_percent": {"label": "파지력 명령", "unit": "%", "min": 20, "max": 100},
    "min_position_raw": {"label": "최소 허용 위치", "unit": "raw", "min": 0, "max": 1000},
    "max_position_raw": {"label": "최대 허용 위치", "unit": "raw", "min": 0, "max": 1000},
    "closing_direction": {"label": "실측한 닫힘 방향", "values": [None, -1, 1]},
    "correction_step_raw": {"label": "1회 보정량", "unit": "raw", "min": 1, "max": 1000},
    "max_corrections": {"label": "자동 모드 1회당 보정 횟수 한도", "unit": "회", "min": 1, "max": 1000},
    "max_total_correction_raw": {"label": "누적 보정량 한도", "unit": "raw", "min": 1, "max": 1000},
    "min_command_interval_ms": {"label": "명령 최소 간격", "unit": "ms", "min": 0.1, "max": 60000},
    "max_sensor_age_ms": {"label": "센서 데이터 유효 시간", "unit": "ms", "min": 0.1, "max": 60000},
    "max_feedback_age_ms": {"label": "장비 회신 유효 시간", "unit": "ms", "min": 0.1, "max": 60000},
    "motion_timeout_ms": {"label": "동작 확인 제한 시간", "unit": "ms", "min": 1, "max": 60000},
}


def dispatch(engine: GripperController, request: dict) -> dict:
    if not isinstance(request, dict):
        raise ValueError("request must be an object")
    allowed = {
        "status": set(), "schema": set(), "poll": set(), "initialize": set(),
        "configure": {"settings"}, "mode": {"mode"}, "move": {"position_raw"},
        "move_gap": {"gap_mm"}, "slip": {"sequence", "slipping", "valid"},
        "inhibit": set(), "stop": set(), "close": set(),
    }
    operation = request.get("op")
    if not isinstance(operation, str) or operation not in allowed:
        raise ValueError("unknown operation")
    if set(request) - {"id", "op"} - allowed[operation]:
        raise ValueError("unexpected request fields")
    if operation == "status":
        return engine.status()
    if operation == "schema":
        return {"settings": SETTINGS_SCHEMA, "defaults": ControlSettings().to_dict()}
    if operation == "poll":
        return engine.poll()
    if operation == "initialize":
        return engine.initialize()
    if operation == "configure":
        return engine.configure(request["settings"])
    if operation == "mode":
        return engine.set_mode(request["mode"])
    if operation == "move":
        return engine.move_raw(request["position_raw"])
    if operation == "move_gap":
        return engine.move_gap_mm(request["gap_mm"])
    if operation == "slip":
        # For IPC demonstrations only: this timestamp is IPC receipt time. The real
        # sensor worker must construct SlipSample at sensor ingestion in Python.
        return engine.on_slip(SlipSample(request["sequence"], monotonic_ns(),
                                         request["slipping"], request.get("valid", True)))
    if operation == "inhibit":
        return engine.inhibit()
    if operation == "stop":
        engine.stop()
    if operation == "close":
        engine.close()
        return engine.status()
    raise ValueError("unknown operation")


def reject_constant(value):
    raise ValueError(f"non-finite JSON constant: {value}")


def serve(engine: GripperController, source, sink):
    try:
        for line in source:
            request = None
            try:
                if len(line) > 65536:
                    raise ValueError("request exceeds 65536 characters")
                try:
                    request = json.loads(line, parse_constant=reject_constant)
                except RecursionError:
                    raise ValueError("JSON nesting exceeds parser limit") from None
                request_id = request.get("id") if isinstance(request, dict) else None
                if request_id is not None and type(request_id) not in (str, int):
                    raise ValueError("id must be a string, integer or null")
                data = dispatch(engine, request)
                response = {"version": 1, "id": request_id, "ok": True, "data": data}
            except (ControlError, TransportError, ValueError, TypeError, KeyError, OverflowError) as exc:
                request_id = request.get("id") if isinstance(request, dict) else None
                if type(request_id) not in (str, int):
                    request_id = None
                response = {"version": 1, "id": request_id, "ok": False,
                            "error": {"type": type(exc).__name__, "message": str(exc)},
                            "state": engine.status()}
            # Escape lone surrogate code points accepted by json.loads so even
            # request ids and validation messages remain safe on UTF-8 pipes.
            sink.write(json.dumps(response, ensure_ascii=True, allow_nan=False) + "\n")
            sink.flush()
            if engine.mode == "closed":
                break
    finally:
        engine.close()


def main(argv=None):
    # Electron pipes must use the same encoding on Korean Windows and Linux,
    # even when the parent process supplies a locale/ASCII encoding override.
    for stream in (sys.stdin, sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8")
    parser = argparse.ArgumentParser(description="AG-160-95 prototype; mock is the default")
    parser.add_argument("--backend", choices=("mock", "serial"), default="mock")
    parser.add_argument("--port", help="explicit operator-identified USB-RS485 port")
    parser.add_argument("--unit-id", type=int, default=1)
    parser.add_argument("--baudrate", type=int, default=115200)
    parser.add_argument("--timeout-ms", type=float, default=50.0)
    parser.add_argument("--calibration", help="measured JSON [[raw, gap_mm], ...], never inferred")
    args = parser.parse_args(argv)
    registers = None
    try:
        timeout_s = number(args.timeout_ms, "timeout_ms", 1, 60000) / 1000
        calibration = None
        if args.calibration:
            with open(args.calibration, encoding="utf-8") as stream:
                calibration = Calibration(json.load(stream, parse_constant=reject_constant))
        if args.backend == "serial":
            if not args.port:
                parser.error("serial backend requires an explicit --port")
            registers = open_serial(args.port, baudrate=args.baudrate,
                                    unit_id=args.unit_id, timeout_s=timeout_s)
            settings = ControlSettings()  # Raw closing direction is deliberately unconfigured.
        else:
            if args.port:
                parser.error("--port is only valid for the serial backend")
            registers = MockRegisters()
            # -1 is a mock-only convention, not a verified device direction.
            settings = ControlSettings(closing_direction=calibration.closing_direction if calibration else -1)
        serve(GripperController(AG16095(registers), settings, calibration=calibration), sys.stdin, sys.stdout)
    except (OSError, ImportError, ValueError, TransportError) as exc:
        print(f"startup failed: {exc}", file=sys.stderr)
        return 2
    finally:
        if registers is not None:
            registers.close()
    return 0
