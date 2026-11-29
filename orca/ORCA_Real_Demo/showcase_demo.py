"""Replay measured showcases or explicitly select the original orca_core runner."""

import argparse
import dataclasses
from datetime import datetime, timezone
import json
import math
import os
from pathlib import Path
import sys
import time


ROOT = Path(__file__).resolve().parent
HAND = ROOT / "ORCA_HOME_ALIGNED"
DEFAULT_ORCA_CORE = ROOT / "original_showcase"
DEFAULT_CONFIG_REL = Path("configs/xl330-xl430/left_3bus/config.yaml")
DEMO_CHOICES = ("main", "abduction", "kapandji", "wave", "count", "rps")


class OperatorStop(Exception):
    """Raised when STOP is requested during showcase execution."""


def _load_json(path):
    return json.loads(Path(path).read_text(encoding="utf-8-sig"))


def _save_json(path, value):
    path = Path(path)
    temporary = path.with_name(path.name + ".tmp")
    temporary.write_text(json.dumps(value, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    temporary.replace(path)


def _load_hand_modules():
    hand_path = str(HAND)
    if hand_path not in sys.path:
        sys.path.insert(0, hand_path)
    import control
    import home_control

    return control, home_control


def _resolve_orca_core(explicit=None):
    env_override = os.environ.get("ORCA_CORE_DIR")
    candidate = Path(explicit) if explicit is not None else (
        Path(env_override) if env_override else DEFAULT_ORCA_CORE
    )
    resolved = candidate.resolve()
    if not (resolved / "orca_core" / "__init__.py").is_file():
        raise FileNotFoundError(
            f"원본 쇼케이스 orca_core가 없습니다. 원본 PC의 orca_core 폴더를 {resolved}에 복사하거나 ORCA_CORE_DIR을 지정하세요."
        )
    resolved_str = str(resolved)
    if resolved_str not in sys.path:
        sys.path.insert(0, resolved_str)
    return resolved


def _resolve_config(config, orca_core_dir):
    candidate = Path(config) if config is not None else (orca_core_dir / DEFAULT_CONFIG_REL)
    resolved = candidate.resolve()
    if not resolved.is_file():
        raise FileNotFoundError(f"원본 쇼케이스의 3버스 config.yaml이 없습니다: {resolved}")
    return resolved


def _check_stop(stop_file):
    if stop_file is not None and stop_file.exists():
        raise OperatorStop("STOP requested")


def _sleep_interruptible(duration_s, stop_file):
    if duration_s <= 0:
        _check_stop(stop_file)
        return
    deadline = time.monotonic() + duration_s
    while True:
        _check_stop(stop_file)
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            break
        time.sleep(min(0.02, remaining))
    _check_stop(stop_file)


def _move_to_pose(hand, target, *, num_steps, step_size, stop_file):
    _check_stop(stop_file)
    joint_pos = hand._coerce_joint_positions(target)
    joint_pos = hand.config.clamp_joint_positions(joint_pos)
    waypoints = hand._linear_waypoints_to(joint_pos, num_steps)
    for index, waypoint in enumerate(waypoints):
        _check_stop(stop_file)
        hand._set_joint_positions(waypoint)
        if index < len(waypoints) - 1:
            _sleep_interruptible(step_size, stop_file)


def _remap_split_motor_ports(hand, settings, home_control):
    motor_ports = getattr(hand.config, "motor_ports", None)
    bus_routing = settings.get("bus_routing") if isinstance(settings, dict) else None
    if not motor_ports or not bus_routing:
        return
    from serial.tools import list_ports

    resolved = home_control.resolve_ports(bus_routing, list_ports.comports())
    updated = {role: resolved.get(port, port) for role, port in motor_ports.items()}
    if updated != motor_ports:
        hand.config = dataclasses.replace(hand.config, motor_ports=updated)
        print(f"Resolved USB motor ports: {updated}", flush=True)


def _verify_hardware_all17_off(control, home_control, settings):
    with home_control.port_aliases(settings["bus_routing"], allow_missing=True):
        rows, errors = control.inspect_bus(settings, release=True)
    confirmed = (
        len(rows) == len(control.IDS)
        and {row["motor_id"] for row in rows} == control.IDS
        and all(row["torque_enable"] == 0 for row in rows)
        and not errors
    )
    return confirmed, errors


def _disconnect_hand(hand):
    errors = []
    try:
        hand.stop_task()
    except Exception as exc:
        errors.append(f"stop_task: {exc}")
    try:
        ok, message = hand.disconnect()
        print(f"disconnect() -> success={ok}, message={message}", flush=True)
        if not ok:
            errors.append(message)
    except Exception as exc:
        message = f"disconnect() failed: {exc}"
        print(message, flush=True)
        errors.append(message)
    return errors


def parse_args(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--demo", choices=DEMO_CHOICES, default="main")
    parser.add_argument("--cycles", type=int, default=2)
    parser.add_argument("--num-steps", type=int, default=15, help="Interpolation steps for the original runner only")
    parser.add_argument("--step-size", type=float, default=0.04, help="Post-write delay for the original runner only")
    parser.add_argument("--config", type=Path, default=None)
    parser.add_argument("--orca-core", type=Path, default=None)
    parser.add_argument("--original", action="store_true", help="Use the original orca_core showcase")
    parser.add_argument("--execute", action="store_true")
    parser.add_argument("--mock", action="store_true")
    args = parser.parse_args(argv)
    if args.cycles < 1:
        parser.error("--cycles must be >= 1")
    if args.num_steps < 1:
        parser.error("--num-steps must be >= 1")
    if not math.isfinite(args.step_size) or args.step_size < 0:
        parser.error("--step-size must be finite and >= 0")
    return args


def run_showcase(args):
    orca_core_dir = _resolve_orca_core(args.orca_core)
    config_path = _resolve_config(args.config, orca_core_dir)
    calibration_path = config_path.with_name("calibration.yaml")
    if not args.mock and not calibration_path.is_file():
        raise FileNotFoundError(f"원본 쇼케이스의 calibration.yaml이 없습니다: {calibration_path}")

    from orca_core import OrcaJointPositions, load_hand
    from orca_core.demo_poses import load_demo_poses
    from orca_core.utils.cli import connect_hand

    demos = load_demo_poses()
    if args.demo not in demos:
        raise ValueError(f"원본 demo_poses.yaml에 '{args.demo}'가 없습니다. 포함된 시연: {', '.join(sorted(demos))}")
    demo = demos[args.demo]

    if not args.execute:
        plan = {
            "mode": "plan_only_no_ports",
            "demo": args.demo,
            "sequence": list(demo.sequence),
            "cycles": args.cycles,
            "num_steps": args.num_steps,
            "step_size": args.step_size,
            "config_path": str(config_path),
            "orca_core_dir": str(orca_core_dir),
            "mock": bool(args.mock),
        }
        print(json.dumps(plan, ensure_ascii=False, indent=2), flush=True)
        return 0

    control, home_control = _load_hand_modules()
    logs_dir = ROOT / "logs"
    logs_dir.mkdir(exist_ok=True)
    folder = logs_dir / datetime.now(timezone.utc).strftime("adaptive_%Y%m%dT%H%M%S_%fZ")
    folder.mkdir(parents=True, exist_ok=False)
    stop_file = folder / "STOP"

    execution = {
        "command": "showcase",
        "controller": "showcase",
        "pid": os.getpid(),
        "automatic_retry": False,
        "demo": args.demo,
        "sequence": list(demo.sequence),
        "cycles": args.cycles,
        "num_steps": args.num_steps,
        "step_size": args.step_size,
        "config_path": str(config_path),
        "orca_core_dir": str(orca_core_dir),
        "mock": bool(args.mock),
    }
    _save_json(folder / "execution.json", execution)
    print(f"Logs: {folder}", flush=True)

    active = HAND / "active_session.json"
    result = {
        "status": "failed",
        "error": None,
        "all17_off_confirmed": False,
        "off_errors": [],
        "controller": "showcase",
        "demo": args.demo,
        "cycles_requested": args.cycles,
        "cycles_completed": 0,
        "mock": bool(args.mock),
    }

    try:
        settings = None if args.mock else _load_json(HAND / "settings.json")
        with control.session_lock():
            _save_json(
                active,
                {
                    "pid": os.getpid(),
                    "stop_file": str(stop_file),
                    "folder": str(folder),
                    "kind": "exhibition_showcase17",
                },
            )
            hand = None
            status = "failed"
            error = None
            cycles_completed = 0
            try:
                _check_stop(stop_file)
                hand = load_hand(config_path=str(config_path), mock=args.mock)
                if not args.mock and settings is not None:
                    _remap_split_motor_ports(hand, settings, home_control)
                _check_stop(stop_file)
                connect_hand(hand, interactive=False)
                if not hand.calibrated:
                    raise RuntimeError("Hand config is not calibrated; refusing automatic calibration.")
                _check_stop(stop_file)
                hand.init_joints(move_to_neutral=False)

                poses = {
                    name: hand.pose_from_fractions(fractions)
                    for name, fractions in demo.pose_fractions.items()
                }
                neutral = OrcaJointPositions.from_dict(hand.config.neutral_position)

                print(
                    f"[showcase:{args.demo}] {' -> '.join(demo.sequence)} -> neutral "
                    f"(cycles={args.cycles}, steps={args.num_steps}, step={args.step_size}s)",
                    flush=True,
                )
                print("[showcase] neutral 이동 중...", flush=True)
                _move_to_pose(
                    hand,
                    neutral,
                    num_steps=args.num_steps,
                    step_size=args.step_size,
                    stop_file=stop_file,
                )

                for cycle_idx in range(1, args.cycles + 1):
                    for pose_name in demo.sequence:
                        print(f"[cycle {cycle_idx}/{args.cycles}] {pose_name}", flush=True)
                        _move_to_pose(
                            hand,
                            poses[pose_name],
                            num_steps=args.num_steps,
                            step_size=args.step_size,
                            stop_file=stop_file,
                        )
                    print(f"[cycle {cycle_idx}/{args.cycles}] neutral", flush=True)
                    _move_to_pose(
                        hand,
                        neutral,
                        num_steps=args.num_steps,
                        step_size=args.step_size,
                        stop_file=stop_file,
                    )
                    cycles_completed = cycle_idx

                status = "completed"
            except (KeyboardInterrupt, OperatorStop):
                status = "operator_stop"
                print(f"[showcase:{args.demo}] 정지 요청으로 중단합니다.", flush=True)
            except BaseException as exc:
                status = "failed"
                error = f"{type(exc).__name__}: {exc}"
                print(f"[showcase:{args.demo}] 오류: {error}", flush=True)
            finally:
                disconnect_errors = _disconnect_hand(hand) if hand is not None else []
                if args.mock:
                    off_errors = list(disconnect_errors)
                    off_confirmed = (hand is None) or (not disconnect_errors and not hand.is_connected())
                else:
                    try:
                        off_confirmed, off_errors = _verify_hardware_all17_off(control, home_control, settings)
                    except BaseException as exc:
                        off_confirmed = False
                        off_errors = [f"{type(exc).__name__}: {exc}"]
                    if disconnect_errors:
                        off_errors = [*disconnect_errors, *off_errors]
                        off_confirmed = off_confirmed and not disconnect_errors

                try:
                    if active.exists() and _load_json(active).get("pid") == os.getpid():
                        active.unlink()
                except OSError:
                    pass

                result = {
                    "status": status,
                    "error": error,
                    "all17_off_confirmed": bool(off_confirmed),
                    "off_errors": off_errors,
                    "controller": "showcase",
                    "demo": args.demo,
                    "cycles_requested": args.cycles,
                    "cycles_completed": cycles_completed,
                    "mock": bool(args.mock),
                }
                _save_json(folder / "result.json", result)
                print(
                    f"SHOWCASE {args.demo} {status} / all17_off_confirmed={result['all17_off_confirmed']}",
                    flush=True,
                )
    except BaseException as exc:
        _save_json(folder / "startup_error.json", {"error": f"{type(exc).__name__}: {exc}"})
        print(f"FAILED before running showcase: {exc}", flush=True)
        return 1

    return 0 if result["all17_off_confirmed"] and result["status"] != "failed" else 1


def inspect_taught_route(mapping, guard, reference, targets):
    from home_path import SAMPLE_TICKS

    points = [("실측 기준 자세", reference), *targets, ("기준 복귀", reference)]
    warnings = []
    for (start_label, start), (label, target) in zip(points, points[1:]):
        delta = {i: target[i] - start[i] for i in start}
        samples = max(1, math.ceil(max(map(abs, delta.values())) / SAMPLE_TICKS))
        for step in range(samples + 1):
            hits = guard.check(mapping.q({i: round(start[i] + delta[i] * step / samples) for i in start}))
            if hits:
                hit = hits[0]
                warnings.append(f"{start_label} → {label}: 모델에서 {hit['a']} / {hit['b']} 충돌 가능")
                break
    return warnings


def audit_showcase_collisions(folder, guard, envelope):
    from adaptive_demo import save
    from calibrated_wrap import CalibratedRealMapping
    from real_mapping import read

    result_path = folder / "result.json"
    if not result_path.is_file() or read(result_path).get("all17_off_confirmed") is not True:
        return
    trace = folder / "applied_goals.jsonl"
    if not trace.is_file():
        return
    mapping = CalibratedRealMapping(read(folder / "alignment.json")["native_delta_from_canonical_raw"], envelope)
    checked, warnings = 0, []
    with trace.open(encoding="utf-8") as stream:
        for line in stream:
            row = json.loads(line)
            if not row.get("collision_check_deferred"):
                continue
            actual, applied = ({int(i): value for i, value in row[key].items()}
                               for key in ("actual_raw", "applied_raw"))
            checked += 1
            hits = guard.check_segment(mapping.q(actual), mapping.q(applied))
            if hits:
                warnings.append({"phase": row["phase"], "relative_time_s": row["relative_time_s"], "hits": hits})
    save(folder / "collision_audit.json", {"checked_commands": checked, "warnings": warnings})
    print(f"토크 OFF 후 충돌 검토: {checked}개 제어 스텝, 경고 {len(warnings)}개 (collision_audit.json)", flush=True)


def run_taught_showcase(args):
    import adaptive_demo as demo
    from calibrated_wrap import CalibratedRealMapping
    from collision_guard import CollisionGuard
    from exhibit import verify_files
    from real_mapping import IDS, read

    manifest = verify_files(include_offline=False)
    poses_path, digest = demo.pinned_file(demo.TAUGHT_POSES, manifest, ".json")
    reference_path, _ = demo.pinned_file(demo.HOME_REFERENCE, manifest, ".json")
    selector = manifest["controllers"]["wrap"]["calibrated_profile"]
    profile, _ = demo.pinned_file(selector, manifest, ".json")
    envelope_path, _ = demo.pinned_file(read(profile)["taught_policy"]["envelope"], manifest, ".json")
    envelope = read(envelope_path)
    poses = read(poses_path)
    home = read(reference_path)
    if poses["schema"] != 1 or poses["coordinate_frame"] != home["coordinate_frame"] or set(poses["demos"]) != set(DEMO_CHOICES):
        raise ValueError("실측 시연의 좌표계 또는 시연 목록이 일치하지 않습니다.")
    reference = {int(i): axis["observed_reference_canonical_raw"] for i, axis in home["motors"].items()}
    targets = [(pose["label"], {int(i): value for i, value in pose["raw"].items()}) for pose in poses["demos"][args.demo]]
    if not targets or any(set(raw) != set(IDS) or any(type(v) is not int for v in raw.values())
                          for _, raw in [("reference", reference), *targets]):
        raise ValueError("실측 자세마다 17축 정수 위치가 필요합니다.")
    mapping = CalibratedRealMapping({str(i): 0 for i in IDS}, envelope)
    bounds = demo.measured_command_bounds(home["motors"])
    mapping.bounds = bounds
    mapping.require_bounds(reference)
    waypoints = []
    for label, measured in targets:
        raw = {i: min(bounds[i]["max_raw"], max(bounds[i]["min_raw"], value)) for i, value in measured.items()}
        clipped = {i: {"measured_raw": measured[i], "target_raw": value} for i, value in raw.items() if value != measured[i]}
        waypoints.append(dict(label=label, raw=raw, clamped=clipped))
    targets = [(pose["label"], pose["raw"]) for pose in waypoints]
    guard = CollisionGuard(ROOT / demo.WRAP_GUARD)
    collision_warnings = inspect_taught_route(mapping, guard, reference, targets)
    executable = not guard.check(mapping.q(reference))
    plan = dict(command="showcase", controller="showcase", demo=args.demo, cycles=args.cycles,
                poses_sha256=digest,
                interpolation="linear_with_short_endpoint_ramps",
                max_endpoint_ramp_s=demo.WAYPOINT_RAMP_S,
                nominal_step_wait_s=0,
                reference_raw=reference, waypoints=waypoints, command_bounds_raw=bounds,
                command_collision_audit="after_torque_off",
                executable=executable, collision_warnings=collision_warnings)
    if not args.execute:
        print(json.dumps(dict(plan, mode="plan_only_no_ports"), ensure_ascii=False, indent=2), flush=True)
        return 0
    if not executable:
        raise ValueError("실측 기준 자세에서 자기충돌 가능성이 감지됐습니다.")
    for pose in waypoints:
        for i, values in pose["clamped"].items():
            print(f"{pose['label']}: ID {i} 목표 {values['measured_raw']} → {values['target_raw']} (실측 한계)", flush=True)
    for warning in collision_warnings:
        print(f"충돌 모델 경고: {warning}", flush=True)
    folder = ROOT / "logs" / datetime.now(timezone.utc).strftime("adaptive_%Y%m%dT%H%M%S_%fZ")
    folder.mkdir(parents=True, exist_ok=False)
    demo.save(folder / "execution.json", dict(plan, pid=os.getpid(), automatic_retry=False))
    print(f"Logs: {folder}", flush=True)
    args.command = args.controller = "showcase"
    try:
        code = demo.run_hardware(args, None, guard, folder, calibrated_envelope=envelope,
                                 home_reference=reference, showcase_route=[*targets, ("기준 복귀", reference)],
                                 measured_bounds=bounds)
    except Exception as exc:
        demo.save(folder / "startup_error.json", dict(error=f"{type(exc).__name__}: {exc}"))
        raise
    try:
        audit_showcase_collisions(folder, guard, envelope)
    except (OSError, KeyError, TypeError, ValueError, RuntimeError) as exc:
        print(f"사후 충돌 검토 실패: {exc}", flush=True)
    return code


def main(argv=None):
    args = parse_args(argv)
    try:
        if args.original or args.orca_core is not None or args.config is not None or args.mock:
            return run_showcase(args)
        return run_taught_showcase(args)
    except (OSError, ValueError, ImportError, RuntimeError, KeyError) as exc:
        print(f"FAILED before running showcase: {exc}", flush=True)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
