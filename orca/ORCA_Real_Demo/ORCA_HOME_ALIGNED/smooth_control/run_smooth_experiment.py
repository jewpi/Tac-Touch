"""UNQUALIFIED pacing candidate; root must run a new finite qualification before promotion."""

import argparse
import contextlib
import copy
import hashlib
import json
import math
import runpy
import sys
import time
from dataclasses import dataclass
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
IDS = tuple(range(1, 18))
FLEX_IDS = frozenset((11, 10, 2, 17, 15, 16, 4, 3))
TPD = 4096 / 360
WAVE_LABEL = "smooth_wave_same_segment_5legs"


def save(path, value):
    Path(path).write_text(json.dumps(value, indent=2) + "\n", encoding="utf-8")


def append(path, value):
    with Path(path).open("a", encoding="utf-8") as output:
        output.write(json.dumps(value) + "\n")


@dataclass
class ReturnGrid:
    hz: float
    next_release: float | None = None
    scheduled_target: float | None = None

    def schedule(self, read_start, read_done, rx_pause_s=0.0):
        if not self.hz:
            self.scheduled_target = read_done
            return read_done, False, 0
        period = 1 / self.hz
        self.scheduled_target = (
            self.next_release if self.next_release is not None else read_start + period
        ) + rx_pause_s
        missed = read_done > self.scheduled_target
        release = max(read_done, self.scheduled_target)
        self.next_release = release + period
        return release, missed, 0


def wave_fraction(active_s, leg_duration_s):
    if active_s >= 5 * leg_duration_s:
        return 1.0, 4
    leg = max(0, min(4, int(active_s / leg_duration_s)))
    u = max(0.0, min(1.0, active_s / leg_duration_s - leg))
    eased = 6 * u**5 - 15 * u**4 + 10 * u**3
    return (eased if leg % 2 == 0 else 1 - eased), leg


def bounded_line_goals(initial, folded, desired_fraction, previous, positions, bounds, step_ticks):
    """One shared segment coordinate; preserve original per-axis lead/step/bounds guards."""
    lower_fraction, upper_fraction = 0.0, 1.0
    limits = {}
    for mid in IDS:
        low = max(math.ceil(previous[mid] - step_ticks), math.ceil(positions[mid] - 8 * TPD), bounds[mid]["min_raw"])
        high = min(math.floor(previous[mid] + step_ticks), math.floor(positions[mid] + 8 * TPD), bounds[mid]["max_raw"])
        if low > high:
            raise RuntimeError(f"ID{mid}: lost bounded goal/actual tracking")
        limits[mid] = low, high
        delta = folded[mid] - initial[mid]
        if not delta:
            if not low <= initial[mid] <= high:
                raise RuntimeError(f"ID{mid}: held axis cannot stay inside tracking guards")
            continue
        a, b = (low - initial[mid]) / delta, (high - initial[mid]) / delta
        lower_fraction, upper_fraction = max(lower_fraction, min(a, b)), min(upper_fraction, max(a, b))
    if lower_fraction > upper_fraction:
        raise RuntimeError("No common straight-segment point satisfies all original guards")
    fraction = max(lower_fraction, min(upper_fraction, desired_fraction))
    goals = {mid: round(initial[mid] + (folded[mid] - initial[mid]) * fraction) for mid in IDS}
    if any(not limits[mid][0] <= goals[mid] <= limits[mid][1] for mid in IDS):
        raise RuntimeError("Rounded segment point violates original goal guards")
    return goals, fraction


def wave_move_stage(session, label, target):
    initial = {**session.fingers.goals, 1: session.wrist.goal}
    if {mid for mid in IDS if initial[mid] != target[mid]} != FLEX_IDS:
        raise ValueError("Wave must change exactly the eight approved flexion axes")
    if not 1 <= session.speed <= 120:
        raise ValueError("Original motor-speed cap1..120 required")
    leg_duration = max(0.25, max(1.875 * abs(target[i] - initial[i]) / TPD / session.speed for i in IDS))
    duration = 5 * leg_duration
    session.phase = label
    session.fingers.phase = session.wrist.phase = "POSE_MOVE"
    start = last = time.monotonic()
    near = 0
    while True:
        paused = session.communication_pause_s
        positions = session.health()
        pause_delta = session.communication_pause_s - paused
        start += pause_delta
        last += pause_delta
        if pause_delta:
            near = 0
        now = time.monotonic()
        if now - last > 0.2:
            raise RuntimeError("Three-bus control gap exceeded0.2s")
        if now - start > duration + 8:
            raise RuntimeError("Wave final arrival incomplete within original duration+8s allowance")
        desired, leg = wave_fraction(now - start, leg_duration)
        previous = {**session.fingers.goals, 1: session.wrist.goal}
        step = min(12 * TPD, session.speed * TPD * max(0, now - last))
        goals, fraction = bounded_line_goals(initial, target, desired, previous, positions, session.bounds, step)
        fgoal = {i: goals[i] for i in range(2, 18)}
        if fgoal != session.fingers.goals:
            session.fingers.write(116, 4, fgoal)
            session.fingers.goals = fgoal
        if goals[1] != session.wrist.goal:
            raise RuntimeError("Wave must never change the held wrist")
        append(
            session.folder / "wave_trajectory.jsonl",
            dict(
                monotonic_s=now,
                active_time_s=now - start,
                leg=leg,
                desired_fraction=desired,
                applied_fraction=fraction,
                leg_duration_s=leg_duration,
                native_goals_raw=goals,
                rx_pause_delta_s=pause_delta,
            ),
        )
        complete = goals == target and all(abs(target[i] - positions[i]) / TPD <= 3 for i in IDS)
        near = near + 1 if complete and now - start >= duration else 0
        last = now
        if near >= 3:
            return
        time.sleep(0.001)


def build_plan(mode, reference, flexion, zero_hold):
    if mode == "hold":
        return [dict(seq=i, label=f"fresh_pose_hold_{i}", changes={}, speed_deg_s=60, hold_s=5.0) for i in (1, 2)] + [
            dict(seq=3, action="stop")
        ]
    if mode == "zero-hold":
        return copy.deepcopy(zero_hold)
    ref = copy.deepcopy(reference[0])
    if set(map(int, ref["changes"])) != set(IDS):
        raise ValueError("Full known reference17 required")
    thumb, fold = copy.deepcopy(flexion[1]), copy.deepcopy(flexion[2])
    if thumb["label"] != "thumb_out_of_finger_workspace" or set(map(int, fold["changes"])) != FLEX_IDS:
        raise ValueError("Original first validated clearance segment differs")
    fold.update(label=WAVE_LABEL, speed_deg_s=120, hold_s=0.0)
    unfold = dict(
        label="normal_unfold_eight_to_reference",
        changes={str(mid): ref["changes"][str(mid)] for mid in FLEX_IDS},
        speed_deg_s=60,
        hold_s=0.0,
    )
    finish = copy.deepcopy(ref)
    finish["label"] = "thumb_reference17_after_wave"
    plan = [ref, thumb, fold, unfold, finish, dict(action="stop")]
    for seq, command in enumerate(plan, 1):
        command["seq"] = seq
    return plan


@contextlib.contextmanager
def experiment_patch(runtime, hz, mode, *, record=append):
    original_health, original_move, original_write = (
        runtime.HandSession.health,
        runtime.HandSession.move_stage,
        runtime.Fingers.write,
    )
    audit = dict(
        hz=hz,
        mode=mode,
        ordinary_moves="original runtime method unchanged",
        runtime_sha256_before=hashlib.sha256(Path(runtime.__file__).read_bytes()).hexdigest(),
        runner_sha256=hashlib.sha256(Path(__file__).read_bytes()).hexdigest(),
    )

    def health(session):
        if not hasattr(session, "_smooth_return_grid"):
            session._smooth_return_grid = ReturnGrid(hz)
        started, before_pause = time.monotonic(), session.communication_pause_s
        try:
            positions = original_health(session)
        except BaseException as exc:
            record(
                session.folder / "health_timing.jsonl",
                dict(
                    read_started_monotonic_s=started,
                    read_done_monotonic_s=time.monotonic(),
                    accepted=False,
                    error=f"{type(exc).__name__}: {exc}",
                ),
            )
            raise
        done = time.monotonic()
        pause = session.communication_pause_s - before_pause
        target, missed, skipped = session._smooth_return_grid.schedule(started, done, pause)
        wait = target - time.monotonic()
        if wait > 0:
            time.sleep(wait)
        returned = time.monotonic()
        if hz:
            session._smooth_return_grid.next_release = returned + 1 / hz
        record(
            session.folder / "health_timing.jsonl",
            dict(
                read_started_monotonic_s=started,
                read_done_monotonic_s=done,
                scheduled_release_monotonic_s=session._smooth_return_grid.scheduled_target,
                release_target_monotonic_s=target,
                release_lateness_s=max(0, done - session._smooth_return_grid.scheduled_target),
                returned_monotonic_s=returned,
                read_duration_s=done - started,
                accepted=True,
                deadline_missed=missed,
                skipped_slots=skipped,
                rx_pause_delta_s=pause,
                phase=session.phase,
            ),
        )
        return positions

    def move(session, label, target, coordination=None):
        if mode == "wave" and label == WAVE_LABEL:
            if coordination is not None:
                raise ValueError("No alternate thumb coordination is allowed in the same-segment wave")
            return wave_move_stage(session, label, target)
        return original_move(session, label, target, coordination=coordination)

    def write(control, address, size, values):
        if (address, size) != (116, 4):
            return original_write(control, address, size, values)
        started, trace_start, error = time.monotonic(), len(control.sdk.trace), None
        try:
            return original_write(control, address, size, values)
        except BaseException as exc:
            error = f"{type(exc).__name__}: {exc}"
            raise
        finally:
            record(
                Path(control.folder).parent / "command_trace.jsonl",
                dict(
                    started_monotonic_s=started,
                    finished_monotonic_s=time.monotonic(),
                    native_goals_raw=values,
                    phase=control.phase,
                    success=error is None,
                    error=error,
                    physical_transactions=[
                        r
                        for r in control.sdk.trace[trace_start:]
                        if r.get("operation") == "sync_write" and r.get("address") == 116
                    ],
                ),
            )

    runtime.HandSession.health, runtime.HandSession.move_stage, runtime.Fingers.write = health, move, write
    try:
        yield audit
    finally:
        runtime.HandSession.health, runtime.HandSession.move_stage, runtime.Fingers.write = (
            original_health,
            original_move,
            original_write,
        )
        audit["all_methods_restored"] = all(
            (
                runtime.HandSession.health is original_health,
                runtime.HandSession.move_stage is original_move,
                runtime.Fingers.write is original_write,
            )
        )
        audit["runtime_bytes_unchanged"] = (
            hashlib.sha256(Path(runtime.__file__).read_bytes()).hexdigest() == audit["runtime_sha256_before"]
        )


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--mode", choices=("hold", "zero-hold", "wave"), required=True)
    parser.add_argument("--hz", type=float, default=0, help="0natural; otherwise paced health RETURN frequency")
    parser.add_argument("--output", required=True, type=Path)
    parser.add_argument("--execute", action="store_true")
    args = parser.parse_args()
    if not math.isfinite(args.hz) or (args.hz != 0 and not 10 <= args.hz <= 200):
        parser.error("Use0natural or finite10..200Hz")
    args.output.mkdir(parents=True, exist_ok=True)
    execution = args.output / "execution.json"
    if execution.exists():
        raise SystemExit("This finite experiment was already attempted; automatic restart is forbidden")
    sys.path[:0] = [str(ROOT), str(ROOT / "vendor"), str(ROOT / "vendor/scripts")]
    import context_hand_session as context
    import dynamixel_sdk as sdk
    import home_control as h
    import runtime
    from d2xx_port import wrist_backend
    from parallel_sample_health import joined_full_health
    from verify_manual_endpoints import audit_document

    h.verify_package()
    settings = h.read(ROOT / "settings.json")
    source = ROOT / h.SOURCE / "endpoints.json"
    bounds = context.command_bounds(
        audit_document(h.read(source), settings), h.read(source.with_name("collision_context_constraints.json"))
    )
    reference, flexion = h.read(ROOT / "home_plans/reference.json"), h.read(ROOT / "home_plans/flexion.json")
    zero = h.read(HERE / "trajectory/zero_hold_route.json")
    plan = build_plan(args.mode, reference, flexion, zero)
    current = {int(k): v for k, v in reference[0]["changes"].items()}
    for command in plan:
        target = context.validate_command(command, current, bounds)
        if target is not None:
            current = target
        if "fist" in command.get("label", "").lower():
            raise ValueError("Fist remains blocked")
    if plan[-1].get("action") != "stop":
        raise ValueError("Finite STOP required")
    save(args.output / "plan.json", plan)
    if not args.execute:
        print("Plan-only: no ports opened. Review plan.json, then explicitly rerun with--execute.")
        return 0
    save(execution, dict(status="attempt_started", mode=args.mode, hz=args.hz, automatic_restart=False))
    before = set((ROOT / "logs").glob("*_context_retest_*"))
    code, audits, failure = 1, {}, None
    try:
        with (
            wrist_backend(sdk, settings) as transport,
            joined_full_health(runtime) as parallel,
            experiment_patch(runtime, args.hz, args.mode) as patch,
            h.port_aliases(settings["bus_routing"]) as mapping,
        ):
            audits = dict(parallel=parallel, experiment=patch)
            report = h.check(settings, mapping, args.output / "preflight.json")
            if not report["ready"]:
                raise RuntimeError("Fresh preflight not ready; no control session started")
            sys.argv = [
                "context_hand_session.py",
                "--file",
                str(source),
                "--wrist-kp",
                "1280",
                "--plan",
                str(args.output / "plan.json"),
                "--execute",
            ]
            try:
                runpy.run_path(str(ROOT / "context_hand_session.py"), run_name="__main__")
                code = 0
            except SystemExit as exc:
                code = int(exc.code or 0)
            finally:
                audits["transport"] = {k: v for k, v in transport.items() if k != "ports"}
                audits["transport"]["port_opens"] = [a for p in transport["ports"] for a in p.open_audit]
    except BaseException as exc:
        failure = f"{type(exc).__name__}: {exc}"
        raise
    finally:
        new_sessions = sorted(set((ROOT / "logs").glob("*_context_retest_*")) - before)
        save(args.output / "process_patch_audit.json", audits)
        save(
            execution,
            dict(
                status="finished",
                exit_code=code,
                mode=args.mode,
                hz=args.hz,
                error=failure,
                automatic_restart=False,
                session_folders=[str(p) for p in new_sessions],
            ),
        )
    return code


if __name__ == "__main__":
    raise SystemExit(main())
