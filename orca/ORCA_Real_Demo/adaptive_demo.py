"""Exhibition policies and finite motion on the existing 17-axis real controller."""

import argparse
import contextlib
from datetime import datetime, timezone
import hashlib
import importlib.util
import json
import math
import os
from pathlib import Path
import sys
import time

import numpy as np

from collision_guard import CollisionGuard
from exhibit import HAND
from policy_cpu import ContactDebouncer, PolicyController
from real_mapping import IDS, ROOT, TPD, RealMapping, read

FINGER_TRANSPORT = HAND / "smooth_control/finger_d2xx.py"
POLICY_DT = .05
SESSION_SECONDS = 1800
MAX_GRASP_SECONDS = 20
CURRENT_CAP_MA = 600
CURRENT_SOFT_MA = 450
WRAP_PROFILE = "models/wrap60_profile.json"
WRAP_GUARD = "models/wrap_collision_guard.npz"
HOME_REFERENCE = "evidence/manual_endpoint_candidate_20261114.json"
TAUGHT_POSES = "evidence/showcase_poses_20261114.json"
ENDPOINT_MARGIN_TICKS = 20
TAUGHT_SOURCE = "taught_wrap_control.py"
WAYPOINT_RAMP_S = .060


def save(path, value, *, replace=Path.replace):
    path = Path(path)
    temporary = path.with_name(path.name + ".tmp")
    temporary.write_text(json.dumps(value, ensure_ascii=False, indent=2, allow_nan=False) + "\n", encoding="utf-8")
    replace(temporary, path)


def replace_live_status(temporary, path):
    if sys.platform != "win32":
        temporary.replace(path)
        return

    import ctypes
    from ctypes import wintypes

    # MoveFileEx (Path.replace) can report access denied for a reader without
    # delete sharing. ReplaceFileW preserves the distinct sharing error.
    replace = ctypes.WinDLL("kernel32", use_last_error=True).ReplaceFileW
    replace.argtypes = (wintypes.LPCWSTR, wintypes.LPCWSTR, wintypes.LPCWSTR,
                        wintypes.DWORD, wintypes.LPVOID, wintypes.LPVOID)
    replace.restype = wintypes.BOOL
    if replace(str(path), str(temporary), None, 0, None, None):
        return
    error = ctypes.get_last_error()
    if error in (32, 33):  # ERROR_SHARING_VIOLATION, ERROR_LOCK_VIOLATION
        return  # Keep the last complete frame. The next publish overwrites the temp file.
    if error == 2:  # ERROR_FILE_NOT_FOUND: publish the first frame.
        temporary.replace(path)
        return
    raise ctypes.WinError(error)


def append(path, value):
    with Path(path).open("a", encoding="utf-8") as stream:
        stream.write(json.dumps(value, ensure_ascii=False, allow_nan=False) + "\n")


class BufferedTelemetry:
    def __init__(self):
        self.files = {}
        self.sample_streams = []

    def append(self, path, value):
        if path not in self.files:
            self.files[path] = path.open("a", encoding="utf-8", buffering=128 * 1024)
        self.files[path].write(json.dumps(value, ensure_ascii=False, allow_nan=False) + "\n")

    def buffer_samples(self, stream):
        self.sample_streams.append(stream)
        return BufferedSamples(stream)

    def close(self):
        errors = []
        for stream in (*self.files.values(), *self.sample_streams):
            try:
                stream.close()
            except OSError as exc:
                errors.append(str(exc))
        self.files.clear()
        self.sample_streams.clear()
        if errors:
            raise OSError("; ".join(errors))


class BufferedSamples:
    """Leave the original sample streams open until the OFF cleanup completes."""

    def __init__(self, stream):
        self.write = stream.write

    def flush(self):
        pass

    def close(self):
        pass


def waypoint_progress(elapsed, travel_s, ramp_s):
    if not travel_s or elapsed >= travel_s + ramp_s:
        return 1.
    if elapsed <= 0:
        return 0.
    if elapsed < ramp_s:
        return elapsed**2 / (2 * ramp_s * travel_s)
    if elapsed <= travel_s:
        return (elapsed - ramp_s / 2) / travel_s
    remaining = travel_s + ramp_s - elapsed
    return 1 - remaining**2 / (2 * ramp_s * travel_s)


def pinned_file(relative, manifest, suffix):
    if not isinstance(relative, str) or Path(relative).is_absolute() or Path(relative).suffix != suffix:
        raise ValueError(f"Expected a relative {suffix} artifact")
    root = ROOT.resolve()
    path = (root / relative).resolve()
    if not path.is_relative_to(root) or path.relative_to(root).as_posix() != relative:
        raise ValueError("Taught artifact path must be inside the Desktop bundle")
    digest = manifest["local_files"].get(relative)
    if digest is None:
        digest = manifest.get("offline_files", {}).get(relative)
    if digest is None or hashlib.sha256(path.read_bytes()).hexdigest() != digest:
        raise ValueError(f"Taught artifact is missing or differs from the bundle manifest: {relative}")
    return path, digest


def load_taught_wrap(profile, manifest, guard):
    refs = profile["taught_policy"]
    files = {"model": ".npz", "contract": ".json", "capture": ".json", "envelope": ".json"}
    if not isinstance(refs, dict) or not files.keys() <= refs.keys():
        raise ValueError("Taught WRAP needs a pinned model, contract, capture and envelope")
    paths, hashes = {}, {}
    for name, suffix in files.items():
        paths[name], hashes[name] = pinned_file(refs[name], manifest, suffix)
    _, hashes["controller_source"] = pinned_file(TAUGHT_SOURCE, manifest, ".py")
    _, hashes["profile"] = pinned_file(WRAP_PROFILE, manifest, ".json")
    _, hashes["guard"] = pinned_file(WRAP_GUARD, manifest, ".npz")

    capture = read(paths["capture"])
    rows = capture.get("motors", [])
    if (capture.get("all17_off_confirmed") is not True or len(rows) != 17
            or {row["motor_id"] for row in rows} != set(IDS)
            or any(row.get("torque_enable") != 0 or type(row["position_raw"]) is not int for row in rows)):
        raise ValueError("Taught capture must record all 17 axes with torque OFF")
    mapping = RealMapping(capture["desired_native_delta_from_canonical_raw"])
    raw = {row["motor_id"]: row["position_raw"] for row in rows}
    mapping.require_bounds(raw)
    taught = np.asarray(profile["taught_goal17"], dtype=np.float32)
    if taught.shape != (17,) or not np.allclose(taught, mapping.q(raw), atol=1e-6, rtol=0):
        raise ValueError("Exact taught nominal goal differs from its raw capture")
    envelope = read(paths["envelope"])
    effective = np.asarray(profile["baseline_goal"], dtype=np.float32)
    if (envelope.get("schema") != "orca_taught_wrap_reference/1"
            or envelope.get("capture_sha256") != hashes["capture"]
            or envelope.get("native_delta_from_canonical_raw") != mapping.offsets
            or envelope.get("joint_names") != list(mapping.names) or profile["joint_names"] != list(mapping.names)
            or envelope.get("motor_ids") != list(mapping.ids) or profile["motor_ids"] != list(mapping.ids)
            or envelope.get("taught_raw17") != [raw[i] for i in mapping.ids]
            or envelope.get("canonical_taught_raw17") != [raw[i] - mapping.offsets[str(i)] for i in mapping.ids]
            or not np.array_equal(taught, np.asarray(envelope["taught_goal_rad17"], dtype=np.float32))
            or not np.array_equal(effective, np.asarray(envelope["effective_goal_rad17"], dtype=np.float32))
            or not np.array_equal(effective, np.asarray(profile["goal17"], dtype=np.float32))
            or not np.array_equal(profile["baseline_start"], envelope["start_rad17"])):
        raise ValueError("Taught capture, effective envelope and WRAP profile disagree")
    if (profile["baseline_start"][-1] != 0
            or any(waypoint[-1] != 0 for waypoint in profile["preparation_waypoints_q17"])):
        raise ValueError("Taught WRAP preparation and release must retain the reviewed wrist anchor")

    from taught_wrap_control import TaughtWrapController

    policy = TaughtWrapController(profile=profile, model_path=paths["model"], contract_path=paths["contract"])
    if (not np.array_equal(policy.goal17, effective)
            or not np.isclose(policy.grasp_wrist_goal, effective[-1], atol=1e-6, rtol=0)):
        raise ValueError("Taught WRAP controller target differs from its effective profile")
    contract = policy.contract
    if (contract.get("schema") != "orca_taught_wrap_actor/1"
            or contract.get("actor_npz_sha256") != hashes["model"]
            or contract.get("taught_spec_sha256") != hashes["envelope"]
            or not np.array_equal(contract["baseline_start"], envelope["start_rad17"])
            or not np.array_equal(effective, np.asarray(contract["baseline_goal"], dtype=np.float32))
            or not np.array_equal(taught, np.asarray(contract["taught_goal17"], dtype=np.float32))):
        raise ValueError("Taught actor contract does not match its model, capture and envelope")
    effective_raw = mapping.raw(policy.goal17)
    mapping.require_bounds(effective_raw)
    if envelope.get("effective_goal_raw17") != [effective_raw[i] for i in mapping.ids]:
        raise ValueError("Effective goal differs from the recorded raw envelope")
    if guard.check(mapping.q(effective_raw)):
        raise ValueError("Effective taught goal intersects the nominal collision guard")
    audit = dict(
        variant=policy.contract["controller"], artifacts={name: {"path": refs[name], "sha256": hashes[name]}
                                                         for name in files},
        controller_source_sha256=hashes["controller_source"],
        wrap_profile_sha256=hashes["profile"], collision_guard_sha256=hashes["guard"],
        checkpoint_sha256=contract["checkpoint_sha256"], native_report_sha256=contract["native_report_sha256"],
        exact_capture_raw=raw, capture_frame_offsets=mapping.offsets,
        exact_capture_nominal_rad17=taught.tolist(),
        effective_goal_nominal_rad17=policy.goal17.tolist(),
        effective_goal_raw_in_capture_frame=effective_raw,
        nominal_mapping_only=True,
    )
    return policy, audit, paths


def modules():
    sys.path[:0] = [str(HAND), str(HAND / "vendor"), str(HAND / "vendor/scripts"), str(HAND / "smooth_control")]
    import control
    import home_control
    import runtime
    import context_hand_session
    import dynamixel_sdk
    from d2xx_port import wrist_backend
    from parallel_sample_health import joined_full_health
    from run_smooth_experiment import experiment_patch
    spec = importlib.util.spec_from_file_location("exhibit_finger_transport", FINGER_TRANSPORT)
    finger = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(finger)
    return control, home_control, runtime, context_hand_session, dynamixel_sdk, wrist_backend, joined_full_health, experiment_patch, finger


@contextlib.contextmanager
def transports(settings, mod):
    c, h, runtime, context, sdk, wrist_backend, joined, paced, finger = mod
    previous = runtime.hold.PACKET_TIMEOUT_MARGIN_MS
    runtime.hold.PACKET_TIMEOUT_MARGIN_MS = 0
    try:
        with finger.finger_backend(sdk, settings), wrist_backend(sdk, settings), h.port_aliases(settings["bus_routing"]) as mapping:
            yield mapping
    finally:
        runtime.hold.PACKET_TIMEOUT_MARGIN_MS = previous


def aligned_preflight(report, settings, h, initial_canonical_pose=None, *, from_current=False, measured_bounds=None):
    if not report.get("all17_off_confirmed"):
        raise ValueError("17축 토크 OFF 확인이 필요합니다.")
    if report.get("problems"):
        raise ValueError("17축 사전 점검 실패: " + "; ".join(report["problems"]))
    created = datetime.fromisoformat(report["created_utc"])
    if not 0 <= (datetime.now(timezone.utc) - created).total_seconds() <= 60:
        raise ValueError("Fresh preflight required")
    rows = report["motors"]
    if len(rows) != 17 or {r["motor_id"] for r in rows} != set(IDS) or any(r["torque_enable"] or r["hardware_error"] for r in rows):
        raise ValueError("Exactly17 OFF, healthy motors required")
    original = read(HAND / "home_state.json")["native_delta_from_canonical_raw"]
    canonical = (read(HAND / "handoff/canonical_intervals.json") if measured_bounds is None
                 else command_intervals(measured_bounds))
    inference = h.infer_frame(rows, canonical, original)
    if inference["problems"]:
        raise ValueError(inference["problems"])
    offsets = inference["desired_native_delta_from_canonical_raw"]
    mapping = RealMapping(offsets)
    if measured_bounds is not None:
        mapping.bounds = native_command_bounds(measured_bounds, offsets)
    actual = {r["motor_id"]: r["position_raw"] for r in rows}
    mapping.require_bounds(actual)
    initial = mapping.reference if initial_canonical_pose is None else {
        i: initial_canonical_pose[i] + offsets[str(i)] for i in IDS
    }
    if from_current:
        initial = actual
    outside = [(i, name) for i, name in zip(mapping.ids, mapping.names, strict=True)
               if abs(actual[i] - initial[i]) > 5 * TPD]
    if outside:
        anchor = ("실측 기준 자세(먼저 기준 복귀를 실행하세요)" if measured_bounds is not None else
                  "저장된 기준 자세" if initial_canonical_pose is None else "기록된 복구 시작 자세")
        details = "\n".join(
            f"  ID{i} {name}  현재 {actual[i]} → 기준 {initial[i]} raw  "
            f"(모터축 오차 {(actual[i] - initial[i]) / TPD:+.1f}°)"
            for i, name in outside
        )
        raise ValueError(f"17축 토크 OFF 확인. {anchor}에서 ±5 모터°를 벗어난 축이 {len(outside)}개입니다.\n{details}")
    receipt = dict(
        status="ready_with_session_local_coordinates", original_report_ready=report["ready"],
        native_delta_from_canonical_raw=offsets,
        changes_from_installed_frame=inference["changed_offsets_raw"],
        operation="session_local_software_alignment_no_register_writes",
        rationale=("unique4096tick alignment and fresh OFF positions within taught bounds" if from_current else
                   "unique4096tick alignment plus fresh reference proximity; prior mechanics-unchanged declaration"),
        physical_link_angles_measured=False, wrist_transform_verified=False,
        start_anchor_kind=("fresh_off_snapshot" if from_current else
                           "measured_reference" if measured_bounds is not None else
                           "saved_reference" if initial_canonical_pose is None else "recorded_demo_endpoint"),
        wrist_assumption=dict(motor_angle_per_joint_angle=1.5618, sign=-1, operating_anchor_raw=3043,
                              operating_anchor_is_measured_CAD_zero=False),
    )
    return mapping, receipt


def current_governor(requested, previous, actual, rows):
    """Input-current protection, not a force estimate or a learned current feature."""
    result, relieved = dict(requested), []
    for row in rows:
        i = row["motor_id"]
        if abs(row["present_current_ma"]) >= CURRENT_SOFT_MA:
            lead = previous[i] - actual[i]
            relaxed = round(actual[i] + .9 * lead)
            if (requested[i] - actual[i]) * lead > 0 and abs(requested[i] - actual[i]) > abs(relaxed - actual[i]):
                result[i] = relaxed
                relieved.append(i)
    return result, relieved


def install_current_limit(fingers):
    original = fingers.write

    def write(address, size, values):
        if address == 102 and not fingers.closed:
            values = {i: min(CURRENT_CAP_MA, value) for i, value in values.items()}
            fingers.current_caps.update(values)
        return original(address, size, values)

    fingers.write = write


def recovery_record(selected=None):
    candidates = [Path(selected).resolve()] if selected else sorted((ROOT / "logs").glob("adaptive_*"), reverse=True)
    for folder in candidates:
        if not folder.resolve().is_relative_to((ROOT / "logs").resolve()):
            raise ValueError("Recovery source must be a local exhibition log")
        if not (folder / "result.json").exists() or not (folder / "applied_goals.jsonl").exists():
            continue
        result = read(folder / "result.json")
        if (result.get("status") not in ("failed", "operator_stop", "operator_release") or result.get("telemetry_error")
                or not result.get("all17_off_confirmed") or result.get("controller") == "home"):
            continue
        execution = folder / "execution.json"
        if execution.exists() and read(execution).get("calibrated_wrap"):
            raise ValueError("보정 WRAP 기록은 빈손을 확인한 뒤 HOME.cmd로 복귀하세요.")
        old = read(folder / "alignment.json")["native_delta_from_canonical_raw"]
        event = json.loads((folder / "hand_samples.jsonl").read_text(encoding="utf-8").splitlines()[-1])
        actual = {r["motor_id"]: r["present_position_raw"] for r in event["fingers"]["motors"]}
        actual[1] = event["wrist"]["present_position_raw"]
        canonical = {i: actual[i] - old[str(i)] for i in IDS}
        rows = [json.loads(line) for line in (folder / "applied_goals.jsonl").read_text(encoding="utf-8").splitlines()]
        points = [{i: row["applied_raw"][str(i)] - old[str(i)] for i in IDS} for row in reversed(rows)]
        # Retain small-turn waypoints without replaying stationary encoder jitter.
        compressed = [points[0]]
        for index, point in enumerate(points[1:]):
            if max(abs(point[i] - compressed[-1][i]) for i in IDS) >= 32 or index == len(points) - 2:
                compressed.append(point)
        original_offsets = read(ROOT / "snapshots/home_state.json")["native_delta_from_canonical_raw"]
        prepared = [
            {int(k): value - original_offsets[k] for k, value in row["changes"].items()}
            for row in read(ROOT / "snapshots/pregrasp_route.json") if row.get("action") != "stop"
        ]
        if (folder / "wrap_profile.json").exists():
            wrap_profile = read(folder / "wrap_profile.json")
            canonical_mapping = RealMapping({str(i): 0 for i in IDS})
            prepared = prepared[:4] + [canonical_mapping.raw(q)
                                       for q in wrap_profile["preparation_waypoints_q17"]]
        if all(abs(canonical[i] - prepared[-1][i]) <= 5 * TPD for i in IDS):
            # The hand is already open at pregrasp: undo preparation, not earlier grasp cycles.
            compressed = list(reversed(prepared[:-1]))
        return folder, canonical, compressed
    raise ValueError("No failed, OFF-confirmed exhibition run is available for bounded reverse recovery")


def safe_goal(mapping, guard, desired, previous, actual, dt, rows=(), *, collision_advisory=False):
    governed, relieved = current_governor(desired, previous, actual, rows)
    limited, clipped = mapping.limit(governed, previous, actual, dt)
    if collision_advisory:
        return limited, {"clipped_ids": clipped, "current_relief_ids": relieved,
                         "collision_blocked": [], "collision_check_deferred": True}
    hits = guard.check_segment(mapping.q(actual), mapping.q(limited))
    if hits:
        if any(hit.get("fraction") == 0 for hit in hits):
            raise RuntimeError("Possible self-intersection already present in measured nominal pose")
        braking, _ = mapping.limit(actual, previous, actual, dt)
        if braking != actual and guard.check_segment(mapping.q(actual), mapping.q(braking)):
            raise RuntimeError("No clear bounded braking goal available")
        return braking, {"clipped_ids": clipped, "current_relief_ids": relieved, "collision_blocked": hits}
    return limited, {"clipped_ids": clipped, "current_relief_ids": relieved, "collision_blocked": []}


class DemoLoop:
    is_wrap = False
    fresh_policy = False
    def __init__(self, ctl, mapping, guard, policy, folder):
        self.ctl, self.mapping, self.guard, self.policy, self.folder = ctl, mapping, guard, policy, folder
        self.collision_advisory = False
        self.contact_gate = ContactDebouncer()
        self.last_contact_sample = None
        self.last_write = time.monotonic()
        self.last_policy = None
        self.next_policy = None
        self.requested = None
        self.policy_updates = 0
        self.collision_blocks = 0
        self.current_reliefs = 0
        self.cycle_count = 0
        self.last_collision_blocked = False
        self.policy_timings = []
        self.last_policy_sample = None
        self.policy_times = []
        self.health_times = []
        self.record = append

    def snapshot(self, phase):
        self.ctl.phase = phase
        before = self.ctl.communication_pause_s
        actual = self.ctl.health()
        now = time.monotonic()
        pause = self.ctl.communication_pause_s - before
        if self.health_times and now - self.health_times[-1] >= .2:
            raise RuntimeError("17-axis accepted feedback interval>=200ms")
        self.health_times.append(now)
        return actual, now, pause

    def goals(self):
        return {**self.ctl.fingers.goals, 1: self.ctl.wrist.goal}

    def send(self, goals, actual, now, phase, use_current=False):
        previous = self.goals()
        rows = self.ctl.fingers.last_snapshot["motors"] if use_current else ()
        limited, audit = safe_goal(self.mapping, self.guard, goals, previous, actual,
                                   max(.0001, min(.199, now - self.last_write)), rows,
                                   collision_advisory=self.collision_advisory)
        if phase == "LIMIT_HOLD":
            validate = getattr(self.policy, "validate_applied", None)
            if validate is not None:
                validate(self.mapping.q(limited))
        self.ctl.fingers.phase = self.ctl.wrist.phase = "POSE_MOVE"
        if audit["collision_blocked"]:
            self.collision_blocks += 1
        self.last_collision_blocked = bool(audit["collision_blocked"])
        self.current_reliefs += len(audit["current_relief_ids"])
        fingers = {i: limited[i] for i in range(2, 18)}
        if fingers != self.ctl.fingers.goals:
            self.ctl.fingers.write(116, 4, fingers)
            self.ctl.fingers.goals = fingers
        if limited[1] != self.ctl.wrist.goal:
            self.ctl.wrist.set_goal(limited[1])
        self.last_write = now
        self.record(self.folder / "applied_goals.jsonl", dict(
            relative_time_s=now - self.health_times[0], monotonic_s=now, phase=phase,
            finger_monotonic_s=self.ctl.fingers.last_snapshot["monotonic_s"],
            wrist_monotonic_s=self.ctl.wrist.last["monotonic_s"],
            requested_raw=goals, applied_raw=limited, actual_raw=actual, **audit,
        ))
        return limited

    def move(self, label, target, speed=120, *, stop_on_guard=False, arrival_ids=IDS,
             dwell_s=0., require_dwell_arrival=True):
        self.mapping.require_bounds(target)
        arrival_ids = tuple(arrival_ids)
        if (not arrival_ids or len(set(arrival_ids)) != len(arrival_ids) or not set(arrival_ids) <= set(IDS)
                or not math.isfinite(dwell_s) or dwell_s < 0):
            raise ValueError("Valid arrival axes and nonnegative dwell required")
        initial = self.goals()
        travel_s = max(abs(target[i] - initial[i]) for i in IDS) / TPD / speed
        ramp_s = min(WAYPOINT_RAMP_S, travel_s / 3)
        duration = travel_s + ramp_s
        start, near = time.monotonic(), 0
        dwell_start = None
        while True:
            actual, now, pause = self.snapshot(label)
            start += pause
            if dwell_start is not None:
                dwell_start += pause
            if now - start > duration + 8 + dwell_s:
                raise RuntimeError(f"{label}: arrival/possible collision timeout")
            progress = waypoint_progress(now - start, travel_s, ramp_s)
            desired = {i: round(initial[i] + progress * (target[i] - initial[i])) for i in IDS}
            applied = self.send(desired, actual, now, label, use_current=stop_on_guard)
            if stop_on_guard and self.last_collision_blocked:
                raise RuntimeError(f"{label}: 자기충돌 가능 자세에서 복귀 중단")
            exact = applied == target
            near = near + 1 if exact and all(abs(actual[i] - target[i]) <= 3 * TPD for i in arrival_ids) else 0
            if not exact:
                dwell_start = None
            if near >= 3 and dwell_start is None:
                dwell_start = now
            if dwell_start is not None and now - dwell_start >= dwell_s and (near >= 3 or not require_dwell_arrival):
                return

    def prepare_pose(self):
        for label, raw in self.mapping.translated_route():
            print(f"준비: {label}", flush=True)
            self.move(label, raw)

    def release(self, return_reference=False):
        route = self.mapping.translated_route()
        # Thumb clearance precedes opening the other fingers, preserving the taught route.
        current = self.goals()
        for i in (6, 7, 8, 9):
            current[i] = route[1][1][i]
        self.move("RELEASE_thumb_clearance", current, 60)
        self.move("RELEASE_long_pregrasp_thumb_out", route[4][1], 60)
        if return_reference:
            for label, raw in reversed(route[:4]):
                self.move("RETURN_" + label, raw, 120)
        else:
            self.move("READY_thumb_pregrasp", route[5][1], 60)

    def start_grasp(self, actual, now):
        q, applied = self.mapping.q(actual), self.mapping.q(self.goals())
        self.policy.reset(q)
        self.policy.synchronize_applied(applied)
        self.contact_gate.reset(q, applied_goal=applied)
        self.last_contact_sample = now
        self.next_policy = now
        self.last_policy = now
        self.last_policy_sample = None
        self.requested = self.goals()
        self.cycle_count += 1

    def grasp_tick(self, actual, now, pause):
        sampled = False
        if pause:
            self.next_policy += pause
            self.last_policy += pause
            self.last_contact_sample += pause
            self.contact_gate.elapsed.fill(0)
            self.contact_gate.confirmed.fill(False)
        q = self.mapping.q(actual)
        qd = self.mapping.velocity(self.ctl.fingers.last_snapshot["motors"], self.ctl.wrist.last)
        if now - self.last_policy >= .2:
            raise RuntimeError("Policy output stale>=200ms")
        policy_elapsed = now - self.last_policy
        if (policy_elapsed > 0 if self.fresh_policy else now >= self.next_policy):
            # Measured WRAP's write guard already checks the current pose on every cycle.
            if not self.fresh_policy and self.guard.check(q):
                raise RuntimeError("Possible self-intersection in measured nominal pose")
            began = time.monotonic()
            contact_mask = self.contact_gate.update(
                q, qd, self.mapping.q(self.goals()), dt=max(.000001, now - self.last_contact_sample),
            )
            if self.is_wrap:
                # Abduction/CMC tracking bias is not evidence that the finger pad touched the object.
                contact_mask[[0, 1, 4, 7, 10, 13, 16]] = False
            self.last_contact_sample = now
            target, diag = self.policy.step(q, qd, policy_elapsed if self.fresh_policy else POLICY_DT,
                                            contact_mask=contact_mask)
            elapsed = time.monotonic() - began
            if elapsed >= .1:
                raise RuntimeError("Policy inference exceeded100ms; no new command applied")
            self.policy_timings.append(elapsed)
            self.requested = self.mapping.raw(target)
            self.last_policy = now
            if not self.fresh_policy:
                self.next_policy += POLICY_DT
                if self.next_policy <= now:
                    # Drop overdue slots so each update uses a fresh feedback cohort.
                    self.next_policy = now + POLICY_DT
            self.policy_updates += 1
            self.policy_times.append(now)
            self.last_policy_sample = dict(
                inference_s=elapsed,
                nominal_q=q.tolist(), nominal_qd=qd.tolist(), actions=diag["actions"].tolist(),
                requested_nominal_q=target.tolist(), baseline=diag["baseline"].tolist(),
                contact_latched=diag["contact_latched"].tolist(),
                confirmed_contact_mask=contact_mask.tolist(),
                controller=self.policy.contract.get("controller", "model147"),
                group_progress=diag.get("group_progress"),
            )
            sampled = True
        applied = self.send(self.requested, actual, now, "ADAPTIVE_HOLD", use_current=True)
        if self.last_policy_sample is not None and (sampled or self.last_collision_blocked):
            blocked = getattr(self.policy, "blocked", None)
            self.record(self.folder / "policy.jsonl", dict(
                self.last_policy_sample, relative_time_s=now - self.health_times[0], monotonic_s=now,
                blocked_digits=None if blocked is None else [digit for digit, value in blocked.items() if value],
                global_collision_block=self.last_collision_blocked,
                finger_input_current_ma={r["motor_id"]: r["present_current_ma"] for r in self.ctl.fingers.last_snapshot["motors"]},
                wrist_load_percent=self.ctl.wrist.last["estimated_load_percent"],
            ))
        self.policy.synchronize_applied(self.mapping.q(applied))

    def summary(self):
        gaps = np.diff(self.health_times)
        policy_gaps = np.diff(self.policy_times)
        policy_gaps = policy_gaps[policy_gaps < .2]
        return dict(cycles_started=self.cycle_count, policy_updates=self.policy_updates,
                    policy_hz_observed=float(1 / np.mean(policy_gaps)) if len(policy_gaps) else None,
                    inference_max_ms=max(self.policy_timings, default=0) * 1000,
                    feedback_interval_p99_ms=float(np.percentile(gaps, 99) * 1000) if len(gaps) else None,
                    feedback_interval_max_ms=float(max(gaps) * 1000) if len(gaps) else None,
                    collision_goal_blocks=self.collision_blocks, current_relief_events=self.current_reliefs,
                    grasp_retention_visually_verified=False)


def shape_digit_groups(guard):
    from wrap_control import DIGITS
    by_index = {i: name for name, group in DIGITS.items() for i in range(group.start, group.stop)}
    result = {}
    for name, original_node in zip(guard.names, guard.shape_nodes, strict=True):
        node = int(original_node)
        result[name] = None
        for _ in range(len(guard.parents) + 1):
            if node == 0:
                break
            if not 0 < node <= len(guard.parents):
                raise ValueError("Invalid collision owner graph")
            index = int(guard.joint_indices[node - 1])
            if index in by_index:
                result[name] = by_index[index]
                break
            node = int(guard.parents[node - 1])
    return result


def wrap_safe_goal(mapping, guard, desired, previous, actual, dt, rows, memberships):
    governed, relieved = current_governor(desired, previous, actual, rows)
    limited, clipped = mapping.limit(governed, previous, actual, dt)
    braking, _ = mapping.limit(actual, previous, actual, dt)
    blocked, rejected = set(), []
    for _ in range(6):
        hits = guard.check_segment(mapping.q(actual), mapping.q(limited))
        if not hits:
            return limited, {"clipped_ids": clipped, "current_relief_ids": relieved,
                             "collision_blocked": rejected, "blocked_digits": sorted(blocked),
                             "global_hold": False}
        if any(hit.get("fraction") == 0 for hit in hits):
            raise RuntimeError("Possible self-intersection in measured nominal pose")
        involved = {memberships.get(hit[key]) for hit in hits for key in ("a", "b")} - {None}
        if not involved or involved <= blocked:
            held, audit = safe_goal(mapping, guard, desired, previous, actual, dt, rows)
            return held, {**audit, "blocked_digits": sorted(blocked), "global_hold": True}
        blocked |= involved
        rejected.extend(hits)
        for i, name in enumerate(mapping.names):
            if name.split("_", 1)[0] in blocked:
                mid = mapping.ids[i]
                limited[mid] = braking[mid]
    raise RuntimeError("No clear five-digit bounded target available")


class WrapDemoLoop(DemoLoop):
    is_wrap = True

    def __init__(self, *args, wrap_profile=None, **kwargs):
        super().__init__(*args, **kwargs)
        self.profile = wrap_profile if wrap_profile is not None else read(ROOT / WRAP_PROFILE)
        self.memberships = shape_digit_groups(self.guard)

    def prepared_route(self):
        original = self.mapping.translated_route()[:4]
        extra = [(f"WRAP_OPEN_{i + 1}", self.mapping.raw(q))
                 for i, q in enumerate(self.profile["preparation_waypoints_q17"])]
        return original + extra

    def prepare_pose(self):
        for label, raw in self.prepared_route():
            print(f"감싸기 준비: {label}", flush=True)
            self.move(label, raw)

    def release(self, return_reference=False):
        start = self.mapping.raw(self.policy.start17)
        current = self.goals()
        for mid in (6, 7, 8, 9):
            current[mid] = start[mid]
        self.move("WRAP_RELEASE_thumb", current, 60)
        self.move("WRAP_RELEASE_all_open", start, 60)
        if return_reference:
            for label, raw in reversed(self.prepared_route()[:-1]):
                self.move("RETURN_" + label, raw, 120)

    def send(self, goals, actual, now, phase, use_current=False):
        if phase != "ADAPTIVE_HOLD":
            return super().send(goals, actual, now, phase, use_current)
        rows = self.ctl.fingers.last_snapshot["motors"] if use_current else ()
        limited, audit = wrap_safe_goal(
            self.mapping, self.guard, goals, self.goals(), actual,
            max(.0001, min(.199, now - self.last_write)), rows, self.memberships,
        )
        applied_q = self.mapping.q(limited)
        validate = getattr(self.policy, "validate_applied", None)
        if validate is not None:
            validate(applied_q)
        self.ctl.fingers.phase = self.ctl.wrist.phase = "POSE_MOVE"
        fingers = {i: limited[i] for i in range(2, 18)}
        if fingers != self.ctl.fingers.goals:
            self.ctl.fingers.write(116, 4, fingers)
            self.ctl.fingers.goals = fingers
        if limited[1] != self.ctl.wrist.goal:
            self.ctl.wrist.set_goal(limited[1])
        self.policy.block_digits(audit["blocked_digits"], anchor=applied_q)
        self.last_collision_blocked = audit["global_hold"]
        self.collision_blocks += bool(audit["collision_blocked"])
        self.current_reliefs += len(audit["current_relief_ids"])
        self.last_write = now
        self.record(self.folder / "applied_goals.jsonl", dict(
            relative_time_s=now - self.health_times[0], monotonic_s=now, phase=phase,
            finger_monotonic_s=self.ctl.fingers.last_snapshot["monotonic_s"],
            wrist_monotonic_s=self.ctl.wrist.last["monotonic_s"],
            requested_raw=goals, applied_raw=limited, actual_raw=actual, **audit,
        ))
        return limited


def measured_command_bounds(motors):
    bounds = {}
    for i in IDS:
        axis = motors[str(i)]
        low, high = axis["observed_low_canonical_raw"], axis["observed_high_canonical_raw"]
        if type(low) is not int or type(high) is not int or low >= high:
            raise ValueError(f"ID {i}: 실측 끝점 범위가 잘못됐습니다.")
        bounds[i] = {"min_raw": low - ENDPOINT_MARGIN_TICKS, "max_raw": high + ENDPOINT_MARGIN_TICKS}
    return bounds


def command_intervals(bounds):
    return {"motors": {str(i): {"command_low_raw": b["min_raw"], "command_high_raw": b["max_raw"]}
                       for i, b in bounds.items()}}


def native_command_bounds(bounds, offsets):
    return {i: {key: value + offsets[str(i)] for key, value in limit.items()} for i, limit in bounds.items()}


def run_hardware(args, policy, guard, folder, *, wrap_profile=None, calibrated_envelope=None, home_reference=None,
                 showcase_route=(), measured_bounds=None, measured_wrap_poses=None):
    mod = modules()
    c, h, runtime, context, sdk, wrist_backend, joined, paced, finger = mod
    settings, profile, wrist, poses, _ = c.load_configuration()
    h.verify_package()
    c.verify_runtime(settings)
    home = args.command == "home"
    showcase = args.command == "showcase"
    measured_wrap = measured_wrap_poses is not None
    if (home or showcase or measured_wrap) and measured_bounds is None:
        raise ValueError("실측 자세를 사용하려면 실측 구동 한계가 필요합니다.")
    recovery = recovery_record(args.from_run) if args.command == "recover" else None
    with transports(settings, mod) as ports:
        with (folder / "preflight_console.log").open("w", encoding="utf-8") as output, contextlib.redirect_stdout(output):
            check_options = {"canonical": command_intervals(measured_bounds)} if measured_bounds is not None else {}
            report = h.check(settings, ports, folder / "preflight_original.json", **check_options)
        anchor = home_reference if showcase or measured_wrap else recovery[1] if recovery else None
        mapping, receipt = aligned_preflight(report, settings, h, anchor, from_current=home,
                                             measured_bounds=measured_bounds)
        if calibrated_envelope is not None:
            from calibrated_wrap import CalibratedRealMapping

            mapping = CalibratedRealMapping(mapping.offsets, calibrated_envelope)
            receipt["calibration_sha256"] = calibrated_envelope["calibration_sha256"]
        if measured_bounds is not None:
            mapping.bounds = native_command_bounds(measured_bounds, mapping.offsets)
            receipt["measured_command_bounds_raw"] = mapping.bounds
        if home or showcase or measured_wrap:
            mapping.reference = {i: raw + mapping.offsets[str(i)] for i, raw in home_reference.items()}
            mapping.require_bounds(mapping.reference)
            if guard.check(mapping.q(mapping.reference)):
                raise ValueError("실측 기준 자세에서 자기충돌 가능성이 감지됐습니다.")
        if measured_wrap:
            mapping.use_measured_wrap_poses(measured_wrap_poses)
        if calibrated_envelope is not None:
            receipt.update(calibrated_open_raw=mapping.open_raw, calibrated_capture_raw=mapping.capture_raw)
        if showcase:
            showcase_route = [(label, {i: raw + mapping.offsets[str(i)] for i, raw in target.items()})
                              for label, target in showcase_route]
            for _, target in showcase_route:
                mapping.require_bounds(target)
        save(folder / "alignment.json", receipt)
        print(f"읽기 완료: 17축 OFF / 최고온도 {max(r['temperature_c'] for r in report['motors'])}°C / 세션 좌표 정렬 완료", flush=True)
        if args.command == "check":
            print(json.dumps(receipt, ensure_ascii=False, indent=2))
            return 0
        initial_anchor = mapping.reference if recovery is None else {
            i: recovery[1][i] + mapping.offsets[str(i)] for i in IDS
        }
        if home:
            initial_anchor = {row["motor_id"]: row["position_raw"] for row in report["motors"]}
        recovery_points = [] if recovery is None else [
            {i: point[i] + mapping.offsets[str(i)] for i in IDS} for point in recovery[2]
        ]
        if recovery:
            for point in recovery_points:
                mapping.require_bounds(point)
            save(folder / "recovery_plan.json", dict(source=str(recovery[0]), waypoints=recovery_points,
                 fresh_start_anchor=initial_anchor, automatic_retry=False, terminal_goal=recovery_points[-1]))
        feedback = {i: {"min_raw": b["min_raw"] - math.ceil(3 * TPD), "max_raw": b["max_raw"] + math.ceil(3 * TPD)}
                    for i, b in mapping.bounds.items()}

        class Session(runtime.HandSession):
            def construct(self):
                super().construct()
                context.install_goal_guards(self.fingers, self.wrist, mapping.bounds)
                original_save_state = self.fingers.save_state

                def save_startup_state(**extra):
                    if not getattr(self, "buffered_motion", False):
                        original_save_state(**extra)

                self.fingers.save_state = save_startup_state
                self.fingers.plan["expected_hardware"]["12"].update(kp=2000, ki=0, kd=600)
                self.fingers.plan["expected_hardware"]["13"].update(kp=2000, ki=0, kd=600)
                self.wrist.plan["ram_settings"]["kp"] = 640
                install_current_limit(self.fingers)
                plan = read(self.folder / "plan.json")
                plan.update(finger_plan=self.fingers.plan, wrist_plan=self.wrist.plan,
                            exhibition_command_bounds=mapping.bounds, finger_ram_current_cap_ma=CURRENT_CAP_MA,
                            active_finger_health_read_blocks=[[10, 2], [60, 87]],
                            active_finger_mode_reuse="briefly_while_torque_on_and_startup_torque_off",
                            current_cap_applied_before_torque_ON=True)
                save(self.folder / "plan.json", plan)

            def prepare(self):
                from parallel_sample_health import use_split_finger_health

                with (self.folder / "prepare_console.log").open("w", encoding="utf-8") as output, contextlib.redirect_stdout(output):
                    super().prepare()
                self.samples = telemetry.buffer_samples(self.samples)
                self.fingers.events = telemetry.buffer_samples(self.fingers.events)
                self.wrist.events = telemetry.buffer_samples(self.wrist.events)
                self.buffered_motion = True
                use_split_finger_health(self.fingers)
                self.health()
                print("17축 준비됨: 현재 자세 유지 중.", flush=True)

        telemetry = BufferedTelemetry()
        with c.session_lock(), joined(runtime), paced(runtime, 0, "hold", record=telemetry.append), contextlib.ExitStack() as home_session:
            home_session.callback(telemetry.close)
            active = HAND / "active_session.json"
            motion_kind = ("exhibition_showcase17" if showcase else "exhibition_home17" if home else
                           "exhibition_wrap17" if args.controller == "wrap" else "exhibition_policy147")
            if (home or showcase) and active.exists():
                raise ValueError("다른 제어 세션을 종료한 뒤 실행하세요.")
            if (home or showcase) and args.execute:
                save(active, dict(pid=os.getpid(), stop_file=str(folder / "STOP"), folder=str(folder),
                                  kind=motion_kind))
                home_session.callback(active.unlink, missing_ok=True)
            fresh, _ = c.inspect_bus(settings)
            actual = {r["motor_id"]: r["position_raw"] for r in fresh}
            if len(fresh) != 17 or any(r["torque_enable"] for r in fresh):
                raise ValueError("Fresh17OFF required immediately before arming")
            mapping.require_bounds(actual)
            if any(abs(actual[i] - initial_anchor[i]) > 5 * TPD for i in IDS):
                raise ValueError("Fresh reference proximity changed before arming")
            if guard.check(mapping.q(actual)):
                raise ValueError("Fresh nominal reference pose has possible self-intersection")
            if (showcase or measured_wrap) and guard.check_segment(mapping.q(actual), mapping.q(mapping.reference)):
                raise ValueError("시작 자세에서 실측 기준 자세로 가는 경로에 자기충돌 가능성이 있습니다.")
            if measured_wrap and (folder / "STOP").exists():
                save(folder / "result.json", dict(status="operator_stop", controller="wrap", all17_off_confirmed=True))
                return 0
            if home:
                initial_anchor = actual
                recovery_points = [] if actual == mapping.reference else [mapping.reference]
                if recovery_points and guard.check_segment(mapping.q(actual), mapping.q(mapping.reference)):
                    raise ValueError("실측 기준 자세로 이동하는 경로에서 자기충돌 가능성이 감지됐습니다.")
                save(folder / "home_plan.json", dict(start_raw=initial_anchor, waypoints=recovery_points,
                     reference_raw=mapping.reference, sampled_nominal_geometry=bool(recovery_points), speed_motor_deg_s=60))
                print("현재값과 기준값이 17축 지정 끝점 범위 안에 있습니다.", flush=True)
                if not args.execute or not recovery_points:
                    status = "planned" if recovery_points else "already_at_reference"
                    save(folder / "result.json", dict(status=status, all17_off_confirmed=True))
                    print("17축 토크 OFF 상태입니다.", flush=True)
                    return 0

                def verify_home_start(current):
                    mapping.require_bounds(current)
                    if (any(abs(current[i] - initial_anchor[i]) > .5 * TPD for i in IDS)
                            or guard.check_segment(mapping.q(current), mapping.q(initial_anchor))):
                        raise ValueError("시작 자세가 바뀌었습니다. 손을 놓고 HOME을 다시 실행하세요.")
                    if (folder / "STOP").exists():
                        raise ValueError("정지 요청을 받아 복귀를 중단했습니다.")

                if (folder / "STOP").exists():
                    raise ValueError("정지 요청을 받아 복귀를 중단했습니다.")
            ctl = Session(settings, profile, wrist, feedback, folder, 120)
            ctl.poses = poses
            if args.controller == "wrap" and calibrated_envelope is not None:
                from calibrated_wrap import CalibratedWrapDemoLoop

                loop = CalibratedWrapDemoLoop(ctl, mapping, guard, policy, folder, wrap_profile=wrap_profile,
                                              measured=measured_wrap)
            elif args.controller == "wrap":
                loop = WrapDemoLoop(ctl, mapping, guard, policy, folder, wrap_profile=wrap_profile)
            else:
                loop = DemoLoop(ctl, mapping, guard, policy, folder)
            loop.record = telemetry.append
            status, error = "completed", None
            cycles_completed = 0
            save(active, dict(pid=os.getpid(), stop_file=str(ctl.stop), folder=str(folder),
                             kind=motion_kind))
            try:
                if (showcase or measured_wrap) and ctl.stop.exists():
                    raise runtime.wrist_base.OperatorStop("STOP requested")
                ctl.prepare()
                if home:
                    actual, _, _ = loop.snapshot("HOME_START")
                    verify_home_start(actual)
                    verify_home_start(loop.goals())
                    print("기준 자세로 복귀합니다.", flush=True)
                    loop.move("HOME_1", mapping.reference, 60, stop_on_guard=True)
                elif showcase:
                    actual, _, _ = loop.snapshot("SHOWCASE_START")
                    for start in (actual, loop.goals()):
                        mapping.require_bounds(start)
                        if (any(abs(start[i] - mapping.reference[i]) > 5 * TPD for i in IDS)
                                or guard.check_segment(mapping.q(start), mapping.q(mapping.reference))):
                            raise ValueError("쇼케이스 준비 중 시작 자세가 바뀌었거나 복귀 경로가 막혔습니다.")
                    loop.move("SHOWCASE_REFERENCE", mapping.reference, 60, stop_on_guard=True)
                    loop.collision_advisory = True
                    for cycle in range(1, args.cycles + 1):
                        for label, target in showcase_route:
                            print(f"[cycle {cycle}/{args.cycles}] {label}", flush=True)
                            loop.move(label, target, stop_on_guard=True)
                        cycles_completed = cycle
                elif recovery:
                    for index, point in enumerate(recovery_points):
                        if index % 10 == 0:
                            print(f"기록 경로 복구: {index + 1}/{len(recovery_points)}", flush=True)
                        loop.move(f"RECOVERY_{index + 1}", point, 60)
                else:
                    loop.prepare_pose()
                if home or recovery or showcase:
                    pass
                elif args.command == "empty-test":
                    actual, now, _ = loop.snapshot("EMPTY_TEST")
                    loop.start_grasp(actual, now)
                    end = now + 1.5
                    while time.monotonic() < end:
                        actual, now, pause = loop.snapshot("EMPTY_TEST")
                        loop.grasp_tick(actual, now, pause)
                        if loop.last_collision_blocked:
                            print("빈손 닫기 경계 확인: 현재 위치로 제동 후 놓기·복귀합니다.", flush=True)
                            break
                    loop.release(return_reference=True)
                else:
                    import msvcrt
                    state, began, grasp_start, last_status = "READY", time.monotonic(), None, 0
                    print("READY: 물체 배치 → G 파지 → R 놓기. 빈손에서 X 기준복귀·종료. Q/STOP은 즉시 정지.", flush=True)
                    if calibrated_envelope is not None:
                        print("파지20초 후 자동으로 놓습니다. 시연용 테두리 받침을 물체 아래에 먼저 배치하세요.", flush=True)
                    else:
                        print("파지20초 후 자동으로 놓습니다. 놓을 물체 아래 받침을 유지하세요.", flush=True)
                    while time.monotonic() - began < SESSION_SECONDS:
                        actual, now, pause = loop.snapshot(state)
                        prev_state = state
                        key = msvcrt.getwch().lower() if sys.stdin.isatty() and msvcrt.kbhit() else ""
                        for name, command_key in (("GRASP", "g"), ("RELEASE", "r"), ("FINISH", "x")):
                            path = folder / name
                            if path.exists():
                                try:
                                    path.unlink()
                                except PermissionError:
                                    continue
                                key = command_key
                        if key == "q":
                            status = "operator_stop"
                            break
                        if key == "x":
                            if state == "READY":
                                loop.release(return_reference=True)
                                break
                            print("먼저 R로 물체를 놓은 뒤 X로 종료하세요. 긴급 정지는 Q/STOP.cmd입니다.", flush=True)
                        if key == "g" and state == "READY":
                            loop.start_grasp(actual, now)
                            state, grasp_start = "ADAPTIVE_HOLD", now
                        if state in ("ADAPTIVE_HOLD", "LIMIT_HOLD"):
                            grasp_start += pause
                            if key == "r" or now - grasp_start >= MAX_GRASP_SECONDS:
                                print("놓기: 물체를 받침 위에 지지하세요.", flush=True)
                                loop.release()
                                state = "READY"
                                print("READY: 다음 물체 배치 후 G.", flush=True)
                            elif state == "ADAPTIVE_HOLD":
                                loop.grasp_tick(actual, now, pause)
                                if loop.last_collision_blocked:
                                    state = "LIMIT_HOLD"
                                    print("자기충돌 가능 경계: 추가 닫기를 멈췄습니다. R로 놓은 뒤 물체 배치를 확인하세요.", flush=True)
                            else:
                                loop.send(loop.goals(), actual, now, "LIMIT_HOLD", use_current=True)
                        if state != prev_state or now - last_status >= 0.15:
                            rows = ctl.fingers.last_snapshot["motors"]
                            save(folder / "live_status.json", dict(
                                state=state, monotonic_s=now, cycle=loop.cycle_count,
                                contact_latched_count=int(policy.contact_latched.sum()),
                                motor_goal_raw=loop.goals(), motor_actual_raw=actual,
                                finger_input_current_ma={r["motor_id"]: r["present_current_ma"] for r in rows},
                                wrist_load_percent=ctl.wrist.last["estimated_load_percent"],
                                temperatures_c={**{r["motor_id"]: r["temperature_c"] for r in rows}, 1: ctl.wrist.last["temperature_c"]},
                                collision_blocks=loop.collision_blocks, grasp_visually_confirmed=False,
                                controller=args.controller, group_progress=getattr(policy, "progress", None),
                                group_contact_candidates=getattr(policy, "latched", None),
                                group_collision_blocks=getattr(policy, "blocked", None),
                                global_collision_block=state == "LIMIT_HOLD",
                            ), replace=replace_live_status)
                            last_status = now
            except (KeyboardInterrupt, runtime.wrist_base.OperatorStop, runtime.hold.base.source.tf.ReleaseRequested):
                status = "operator_stop"
            except BaseException as exc:
                status, error = "failed", f"{type(exc).__name__}: {exc}"
                print(error, flush=True)
            finally:
                result = {"status": "failed", "all17_off_confirmed": False}
                try:
                    try:
                        result = ctl.cleanup(status, error, publish_result=False)
                    except BaseException as exc:
                        result["cleanup_exception"] = f"{type(exc).__name__}: {exc}"
                    if not result["all17_off_confirmed"]:
                        try:
                            rows, errors = c.inspect_bus(settings, release=True)
                            result["fallback_off_errors"] = errors
                            result["all17_off_confirmed"] = len(rows) == 17 and not errors
                        except BaseException as exc:
                            result["fallback_off_exception"] = str(exc)
                finally:
                    # No live owner remains after cleanup, so future STOP must use direct OFF.
                    if active.exists() and read(active).get("pid") == os.getpid():
                        active.unlink()
                try:
                    telemetry.close()
                except OSError as exc:
                    result.update(status="failed", telemetry_error=str(exc))
                result["adapter"] = loop.summary()
                result["model_label"] = 147 if args.controller == "policy147" else None
                result["controller"] = args.controller
                result["nominal_mapping_only"] = True
                result["current_cap_ma"] = CURRENT_CAP_MA
                result["current_soft_governor_ma"] = CURRENT_SOFT_MA
                if showcase:
                    result.update(demo=args.demo, cycles_completed=cycles_completed, cycles_requested=args.cycles)
                save(folder / "result.json", result)
                if home:
                    print(f"HOME {result['status']} / all17_off_confirmed={result['all17_off_confirmed']}", flush=True)
            if home:
                return 0 if result["all17_off_confirmed"] and result["status"] == "completed" else 1
            return 0 if result["all17_off_confirmed"] and result["status"] != "failed" else 1


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=("check", "empty-test", "run", "offline", "recover", "home"))
    parser.add_argument("--execute", action="store_true")
    parser.add_argument("--from-run", type=Path)
    parser.add_argument("--controller", choices=("policy147", "wrap"), default="policy147")
    args = parser.parse_args()
    if args.command in ("run", "empty-test", "recover") and not args.execute:
        parser.error("Actual motion requires --execute; offline performs no hardware access")
    from exhibit import verify_files
    manifest = verify_files(include_offline=args.command == "offline")
    wrap_profile = taught_audit = taught_paths = None
    calibrated_envelope = calibrated_audit = calibrated_paths = home_reference = measured_bounds = None
    measured_wrap_poses = None
    if args.command == "home":
        args.controller = "home"
    if args.command == "recover":
        source, _, _ = recovery_record(args.from_run)
        args.controller = read(source / "execution.json").get("controller", "policy147")
    selector = manifest.get("controllers", {}).get("wrap", {}).get("calibrated_profile") if isinstance(manifest, dict) else None
    if selector is not None and type(selector) is not str:
        raise ValueError("Activated calibrated WRAP profile must be a pinned relative path")
    measured_wrap = selector is not None and args.controller == "wrap" and args.command != "recover"
    if args.command == "home" or measured_wrap:
        reference_path, reference_hash = pinned_file(HOME_REFERENCE, manifest, ".json")
        reference_source = read(reference_path)
        motors = reference_source["motors"]
        home_reference = {int(mid): axis["observed_reference_canonical_raw"] for mid, axis in motors.items()}
        if set(home_reference) != set(IDS) or any(type(raw) is not int for raw in home_reference.values()):
            raise ValueError("실측 기준 자세에는 17축의 정수 위치가 필요합니다.")
        measured_bounds = measured_command_bounds(motors)
    if args.command == "home":
        policy = None
        guard = CollisionGuard(ROOT / WRAP_GUARD)
        if selector is not None:
            profile_path, _ = pinned_file(selector, manifest, ".json")
            envelope = read(profile_path)["taught_policy"]["envelope"]
            envelope_path, _ = pinned_file(envelope, manifest, ".json")
            calibrated_envelope = read(envelope_path)
            calibrated_paths = {"envelope": envelope_path}
    elif measured_wrap:
        from calibrated_wrap import CalibratedRealMapping, check_paths, load_calibrated_wrap, release_route

        guard = CollisionGuard(ROOT / WRAP_GUARD)
        policy, calibrated_envelope, calibrated_audit, calibrated_paths = load_calibrated_wrap(
            selector, manifest, guard, offline_checks=args.command == "offline")
        wrap_profile = read(ROOT / selector)
        poses_path, poses_hash = pinned_file(TAUGHT_POSES, manifest, ".json")
        poses = read(poses_path)
        if poses["schema"] != 1 or poses["coordinate_frame"] != reference_source["coordinate_frame"]:
            raise ValueError("전손 시연의 실측 자세와 기준 자세의 좌표계가 일치해야 합니다.")
        by_label = {pose["label"]: pose["raw"] for pose in poses["demos"]["main"]}
        measured_wrap_poses = tuple({int(i): raw for i, raw in by_label[label].items()} for label in (
            "01 기본 파지 - 펼침", "02 기본 파지 - 감싸 쥐기"))
        mapping = CalibratedRealMapping({str(i): 0 for i in IDS}, calibrated_envelope)
        mapping.bounds, mapping.reference = measured_bounds, home_reference
        mapping.require_bounds(mapping.reference)
        mapping.use_measured_wrap_poses(measured_wrap_poses)
        release_route(mapping, mapping.capture_raw)
        policy.use_measured_endpoints(mapping.q(mapping.open_raw), mapping.q(mapping.capture_raw))
        calibrated_audit.update(variant="measured_calibrated_wrap", approved_for_hardware=False,
                                qualification_holds=None, measured_poses_sha256=poses_hash,
                                measured_open_canonical_raw=mapping.open_raw,
                                measured_grasp_canonical_raw=mapping.capture_raw)
        if args.command == "offline":
            calibrated_audit["measured_nominal_guard_samples"] = check_paths(
                mapping, guard, pitch_release=True, measured=True)
    elif args.controller == "wrap":
        wrap_profile = read(ROOT / WRAP_PROFILE)
        review = wrap_profile.get("geometry_qualification", {})
        if not (review.get("authored_shapes") == 24 and review.get("all_five_source_palmar_patches")
                and review.get("self_hit_poses") == 0 and review.get("sampled_self_poses", 0) > 0):
            raise ValueError("Wrap profile requires offline path review before hardware use")
        guard = CollisionGuard(ROOT / WRAP_GUARD)
        if "taught_policy" in wrap_profile:
            policy, taught_audit, taught_paths = load_taught_wrap(wrap_profile, manifest, guard)
        else:
            from wrap_control import WrapController
            policy = WrapController(start=wrap_profile["baseline_start"], goal=wrap_profile["baseline_goal"],
                                    digit_delays_s=wrap_profile.get("digit_delays_s"))
    else:
        policy, guard = PolicyController(), CollisionGuard()
    # Model load and NumPy warmup complete before opening any serial port.
    if policy is not None:
        for _ in range(10):
            policy.step(policy.start, np.zeros(17, dtype=np.float32))
        policy.reset(policy.start)
    if args.command == "offline":
        label = (calibrated_audit or taught_audit or {"variant": args.controller})["variant"]
        print(f"PASS: {label} CPU controller and nominal collision guard loaded, no ports opened.")
        if measured_wrap:
            print(f"실측 전손 경로: 충돌 모델 {calibrated_audit['measured_nominal_guard_samples']}개 자세 검사 통과.")
        return 0
    folder = ROOT / "logs" / datetime.now(timezone.utc).strftime("adaptive_%Y%m%dT%H%M%S_%fZ")
    folder.mkdir(parents=True, exist_ok=False)
    sources = ["adaptive_demo.py", "policy_cpu.py", "real_mapping.py", "collision_guard.py"]
    if taught_audit is not None or calibrated_audit is not None:
        sources.append(TAUGHT_SOURCE)
    if calibrated_envelope is not None:
        sources.append("calibrated_wrap.py")
    actor_hash = None
    if args.controller == "policy147":
        actor_hash = hashlib.sha256((ROOT / "models/policy147_actor.npz").read_bytes()).hexdigest()
    elif taught_audit is not None:
        actor_hash = taught_audit["artifacts"]["model"]["sha256"]
    execution = dict(command=args.command, pid=os.getpid(), automatic_retry=False,
         model_label=147 if args.controller == "policy147" else None, controller=args.controller,
         learned_actor_enabled=actor_hash is not None, axes=17,
         policy_hz=None if measured_wrap or policy is None else round(1 / POLICY_DT),
         policy_update_on="fresh_17axis_feedback" if measured_wrap else None,
         requested_feedback_hz=0, current_cap_ma=CURRENT_CAP_MA,
         real_contact_confirmation_s=.15,
         finger_current_is_input_supply_current=True, wrist_load_is_current=False,
         runtime_adapter_is_original_sim_config=False,
         adapter_source_sha256={name: hashlib.sha256((ROOT / name).read_bytes()).hexdigest()
                                for name in sources},
         numpy_actor_sha256=actor_hash)
    if home_reference is not None:
        execution["home_reference"] = dict(path=HOME_REFERENCE, sha256=reference_hash)
    if taught_audit is not None:
        execution["taught_policy"] = taught_audit
        for name in ("capture", "envelope", "contract"):
            (folder / f"taught_{name}.json").write_bytes(taught_paths[name].read_bytes())
    if calibrated_audit is not None:
        execution["calibrated_wrap"] = calibrated_audit
    if calibrated_paths is not None:
        for name in ("capture", "envelope", "contract", "release_qualification"):
            if name in calibrated_paths:
                (folder / f"calibrated_{name}.json").write_bytes(calibrated_paths[name].read_bytes())
    save(folder / "execution.json", execution)
    if wrap_profile is not None:
        save(folder / "wrap_profile.json", wrap_profile)
    snapshots = folder / "desktop_source_snapshots"
    snapshots.mkdir()
    for name in sources:
        (snapshots / name).write_bytes((ROOT / name).read_bytes())
    if args.controller == "wrap":
        (snapshots / "wrap_control.py").write_bytes((ROOT / "wrap_control.py").read_bytes())
    print(f"Logs: {folder}", flush=True)
    try:
        return run_hardware(args, policy, guard, folder, wrap_profile=wrap_profile,
                            calibrated_envelope=calibrated_envelope, home_reference=home_reference,
                            measured_bounds=measured_bounds, measured_wrap_poses=measured_wrap_poses)
    except Exception as exc:
        save(folder / "startup_error.json", dict(error=f"{type(exc).__name__}: {exc}"))
        print(f"FAILED before running loop: {exc}", flush=True)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
