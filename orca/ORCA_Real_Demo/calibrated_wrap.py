"""Opt-in calibrated WRAP candidate. The command line performs offline checks only."""

import argparse
from copy import copy
import math

import numpy as np

import adaptive_demo as demo
from collision_guard import CollisionGuard
from real_mapping import IDS, RealMapping, read
from taught_wrap_control import TaughtWrapController
from wrap_control import COMMAND_SPEED_RAD_S, vector17


ENVELOPE_SCHEMA = "orca_taught_wrap_calibrated_reference/1"
ACTOR_SCHEMA = "orca_taught_wrap_calibrated_actor/1"
SCALE_BY_MOTOR = {12: .85, 13: .50, 14: .45}
WRAP_HOLD_PHASES = ("ADAPTIVE_HOLD", "LIMIT_HOLD")
RELEASE_PROFILE = dict(schema="orca_calibrated_wrap_pitch_release/1", wrist_canonical_raw=3501,
                       tilt_dwell_s=.55, open_dwell_s=.65)


def axis_vector(data, key, *, integers=False):
    values = data.get(key)
    types = (int,) if integers else (int, float)
    if not isinstance(values, list) or len(values) != 17 or any(
        type(value) not in types or not math.isfinite(value) for value in values
    ):
        raise ValueError(f"Finite ordered 17-axis {key} required")
    return np.asarray(values, dtype=np.int64 if integers else np.float64)


class CalibratedRealMapping(RealMapping):
    """Use the calibrated affine in the current encoder frame and retain Desktop bus bounds."""

    def __init__(self, offsets, envelope, *, closing=False):
        super().__init__(offsets)
        if (envelope.get("schema") != ENVELOPE_SCHEMA or envelope.get("joint_names") != list(self.names)
                or axis_vector(envelope, "motor_ids", integers=True).tolist() != list(self.ids)):
            raise ValueError("Calibrated envelope requires the exact Desktop 17-axis order")
        capture_offsets = envelope.get("native_delta_from_canonical_raw")
        if not isinstance(capture_offsets, dict) or set(capture_offsets) != set(self.offsets) or any(
            type(value) is not int or value % 4096 for value in capture_offsets.values()
        ):
            raise ValueError("Calibrated envelope requires all 17 integer turn offsets")
        capture_vector = np.array([capture_offsets[str(mid)] for mid in self.ids], dtype=np.int64)
        frame_delta = self.offset_vector - capture_vector
        slope = axis_vector(envelope, "slope_rad_per_tick17")
        native_intercept = axis_vector(envelope, "native_intercept_rad17")
        scales = np.array([SCALE_BY_MOTOR.get(mid, 1.) for mid in self.ids])
        if not np.allclose(slope, self.slope * scales, atol=1e-12, rtol=0):
            raise ValueError("Calibrated slopes differ from the qualified Sim calibration")
        canonical_intercept = native_intercept + capture_vector * slope
        same = scales == 1
        if not np.allclose(canonical_intercept[same], self.intercept[same], atol=1e-10, rtol=0):
            raise ValueError("Calibrated envelope altered an unchanged axis")
        start = axis_vector(envelope, "start_rad17")
        goal = axis_vector(envelope, "goal_rad17")
        opened = axis_vector(envelope, "open_raw17", integers=True) + frame_delta
        captured = axis_vector(envelope, "captured_raw17", integers=True) + frame_delta
        self.open_raw = dict(zip(self.ids, map(int, opened), strict=True))
        self.capture_raw = dict(zip(self.ids, map(int, captured), strict=True))
        self.require_bounds(self.open_raw)
        self.require_bounds(self.capture_raw)
        if self.raw(start) != self.open_raw:
            raise ValueError("Calibrated open raw differs from the existing preparation frame")
        self.slope, self.intercept = slope, canonical_intercept
        if (self.raw(start) != self.open_raw or self.raw(goal) != self.capture_raw
                or not np.allclose(self.q(self.open_raw)[~same], start[~same], atol=1e-7, rtol=0)
                or not np.allclose(self.q(self.capture_raw), goal, atol=1e-7, rtol=0)):
            raise ValueError("Calibrated start/capture failed exact inverse or forward agreement")
        self.closing = closing
        if closing:
            self.bounds = self.closing_bounds()

    def use_measured_wrap_poses(self, poses):
        if any(set(pose) != set(IDS) or any(type(raw) is not int for raw in pose.values()) for pose in poses):
            raise ValueError("전손 시연 자세마다 17축 정수 위치가 필요합니다.")
        opened, captured = ({mid: raw + self.offsets[str(mid)] for mid, raw in pose.items()} for pose in poses)
        self.require_bounds(opened)
        self.require_bounds(captured)
        self.open_raw, self.capture_raw = opened, captured

    def closing_bounds(self):
        return {mid: {"min_raw": min(self.open_raw[mid], self.capture_raw[mid]),
                      "max_raw": max(self.open_raw[mid], self.capture_raw[mid])} for mid in IDS}


def preparation_raw(mapping, *, measured=False):
    """Build preparation waypoints in the current raw encoder frame."""
    if measured:
        return [("WRAP_REFERENCE", mapping.reference), ("WRAP_OPEN", mapping.open_raw)]
    nominal = RealMapping(mapping.offsets)
    legacy_profile = read(demo.ROOT / demo.WRAP_PROFILE)
    route = nominal.translated_route()[:4]
    route += [(f"WRAP_OPEN_{i}", nominal.raw(q))
              for i, q in enumerate(legacy_profile["preparation_waypoints_q17"], 1)]
    if route[-1][1] != mapping.open_raw:
        raise ValueError("Deployed preparation does not reach the exact calibrated open frame")
    for _, raw in route:
        mapping.require_bounds(raw)
    return route


def release_route(mapping, initial):
    """Return the fixed thumb-first, pitch-unload and exact-open raw goals."""
    mapping.require_bounds(initial)
    opened = mapping.open_raw.copy()
    thumb_ids = mapping.ids[:4]
    thumb = {**initial, **{mid: opened[mid] for mid in thumb_ids}}
    pitch = {**opened, 1: RELEASE_PROFILE["wrist_canonical_raw"] + mapping.offsets["1"]}
    mapping.require_bounds(pitch)
    return [("WRAP_RELEASE_thumb", thumb, thumb_ids, 0., True),
            ("WRAP_RELEASE_pitch", pitch, IDS, RELEASE_PROFILE["tilt_dwell_s"], False),
            ("WRAP_RELEASE_open", opened, IDS, RELEASE_PROFILE["open_dwell_s"], True)]


def release_config(profile):
    config = profile.get("calibrated_release")
    if config is not None and (not isinstance(config, dict) or type(config.get("wrist_canonical_raw")) is not int
                               or any(config.get(key) != expected for key, expected in RELEASE_PROFILE.items())):
        raise ValueError("Calibrated release must use the fixed raw 3501 pitch and qualified dwell times")
    return config


class CalibratedWrapDemoLoop(demo.WrapDemoLoop):
    """Apply the narrow calibrated command corridor only while closing or holding."""

    def __init__(self, ctl, mapping, guard, policy, folder, *, wrap_profile, measured=False):
        if not isinstance(mapping, CalibratedRealMapping) or mapping.closing:
            raise ValueError("Calibrated WRAP must start with the full taught raw bounds")
        super().__init__(ctl, mapping, guard, policy, folder, wrap_profile=wrap_profile)
        self.measured = measured
        self.fresh_policy = measured
        self.closing_mapping = copy(mapping)
        self.closing_mapping.closing = True
        self.closing_mapping.bounds = mapping.closing_bounds()
        self.release_config = release_config(self.profile)

    def prepared_route(self):
        return preparation_raw(self.mapping, measured=self.measured)

    def prepare_pose(self):
        if not self.measured:
            return super().prepare_pose()
        actual, _, _ = self.snapshot("WRAP_START")
        for start in (actual, self.goals()):
            self.mapping.require_bounds(start)
            if (any(abs(start[i] - self.mapping.reference[i]) > 5 * demo.TPD for i in IDS)
                    or self.guard.check_segment(self.mapping.q(start), self.mapping.q(self.mapping.reference))):
                raise ValueError("전손 시연 준비 중 시작 자세가 바뀌었거나 기준 복귀 경로가 막혔습니다.")
        for label, raw in self.prepared_route():
            print(f"감싸기 준비: {label}", flush=True)
            self.move(label, raw, stop_on_guard=True)

    def release(self, return_reference=False):
        if self.release_config is None:
            return super().release(return_reference=return_reference)
        current = self.goals()
        if return_reference and current == self.mapping.open_raw:
            self.move("WRAP_READY_open", current, 60, stop_on_guard=True)
            route = ()
        else:
            route = release_route(self.mapping, current)
        for label, raw, arrival_ids, dwell_s, require_dwell_arrival in route:
            self.move(label, raw, 60, stop_on_guard=True, arrival_ids=arrival_ids,
                      dwell_s=dwell_s, require_dwell_arrival=require_dwell_arrival)
            if self.goals() != raw:
                raise RuntimeError(f"{label}: full 17-axis raw target was not applied")
        if return_reference:
            for label, raw in reversed(self.prepared_route()[:-1]):
                self.move("RETURN_" + label, raw, 120, stop_on_guard=True)

    def send(self, goals, actual, now, phase, use_current=False):
        if phase not in WRAP_HOLD_PHASES:
            return super().send(goals, actual, now, phase, use_current)
        # The existing single-owner path still applies current relief, collision braking and the final write checks.
        full_mapping, self.mapping = self.mapping, self.closing_mapping
        try:
            return super().send(goals, actual, now, phase, use_current)
        finally:
            self.mapping = full_mapping


class CalibratedTaughtPolicy(TaughtWrapController):
    def __init__(self, *, profile, model_path, contract_path):
        super().__init__(profile=profile, model_path=model_path, contract_path=contract_path)
        self.index_support_relief = self.contract.get("index_support_relief", False)
        if type(self.index_support_relief) is not bool:
            raise ValueError("index_support_relief must be a boolean")
        if self.index_support_relief:
            if self.scale[4] or np.any(self.model["w4"]) or np.any(self.model["b4"]):
                raise ValueError("Index support relief requires the zero-residual controller")
            self.contract["learned_policy"] = False

    def use_measured_endpoints(self, start, goal):
        if self.contract["learned_policy"] is not False or np.any(self.model["w4"]) or np.any(self.model["b4"]):
            raise ValueError("실측 자세에는 잔차 출력이 0인 전손 제어기가 필요합니다.")
        start, goal = vector17(start, "measured open"), vector17(goal, "measured grasp")
        if goal[0] <= start[0] or (self.thumb_mcp_first and (goal[2:4] <= start[2:4]).any()):
            raise ValueError("실측 파지 자세가 전손 제어기의 엄지 이동 방향과 일치하지 않습니다.")
        self.start = self.start17 = start
        self.goal = self.goal17 = goal
        self.lower, self.upper = np.minimum(start, goal), np.maximum(start, goal)
        self.scale.fill(0)
        self.grasp_wrist_goal = float(goal[-1])
        self.linear_baseline = True
        self.min_duration_s = .60
        self.reset(start)

    def synchronize_applied(self, goal):
        super().synchronize_applied(goal)
        if self.linear_baseline:
            # With no residual, a guard-limited write is the starting point for the next step.
            self.baseline_targets = self.last_applied.copy()
            self.applied_residual.fill(0)

    def control(self, q, qd, actions, dt=.05, contact_mask=None):
        if not self.index_support_relief:
            return super().control(q, qd, actions, dt, contact_mask)
        q = vector17(q, "q")
        previous_abd, previous_baseline = self.targets[4], self.baseline_targets[4]
        lag = self.targets[5] - q[5]
        target = super().control(q, qd, actions, dt, contact_mask)
        if self.blocked["index"] or lag <= .04:
            return target

        # Ease inward abduction while flexion is behind; the raw limiter and whole-hand guard still arbitrate.
        fraction = np.clip((lag - np.float32(.04)) / np.float32(.06), 0, 1)
        floor = min(self.start[4], self.goal[4] + np.float32(.045) * fraction)
        bound = np.float32(COMMAND_SPEED_RAD_S) * np.float32(dt)
        eased = max(target[4], min(floor, previous_abd + bound, previous_baseline + bound))
        self.targets[4] = self.baseline_targets[4] = target[4] = eased
        self.last_delta[4] = self.targets[4] - previous_abd
        self.last_baseline_delta[4] = self.baseline_targets[4] - previous_baseline
        self.applied_residual[4] = 0
        return target

    def step(self, q, qd, dt=.05, contact_mask=None):
        if self.linear_baseline:
            actions = np.zeros(17, dtype=np.float32)
            target = self.control(q, qd, actions, dt, contact_mask)
            diagnostics = dict(actions=actions, baseline=self.baseline_targets.copy(),
                               contact_latched=self.contact_latched, group_progress=dict(self.progress),
                               blocked_digits=[name for name, blocked in self.blocked.items() if blocked])
        else:
            target, diagnostics = super().step(q, qd, dt, contact_mask)
        diagnostics["learned_policy"] = self.contract["learned_policy"]
        return target, diagnostics


def check_paths(mapping, guard, *, pitch_release=False, measured=False):
    reference = [raw for _, raw in preparation_raw(mapping, measured=measured)]
    if not measured:
        reference.insert(0, mapping.reference)
    if pitch_release:
        release = [mapping.capture_raw, *(raw for _, raw, _, _, _ in release_route(mapping, mapping.capture_raw))]
    else:
        thumb = {mid: mapping.open_raw[mid] if mid in mapping.ids[:4] else mapping.capture_raw[mid] for mid in IDS}
        release = [mapping.capture_raw, thumb, mapping.open_raw]
    segments = [*zip(reference, reference[1:]), (mapping.open_raw, mapping.capture_raw), *zip(release, release[1:])]
    if measured:
        segments.append((mapping.open_raw, mapping.reference))
    for index, (first, last) in enumerate(segments, 1):
        for fraction in np.linspace(0, 1, 81):
            raw = {mid: round(first[mid] + fraction * (last[mid] - first[mid])) for mid in IDS}
            if guard.check(mapping.q(raw)):
                raise ValueError(f"Calibrated candidate has a nominal collision on sampled segment {index}")
    return len(segments) * 81


def check_release_qualification(report, calibration_sha, guard_sha, *, candidate, index_support_relief=False):
    seed = 44743 if index_support_relief else 44719
    if (report.get("task") != "OrcaHand-Taught-Wrap-Opposed-v1" or report.get("seed") != seed
            or report.get("index_support_relief", False) is not index_support_relief
            or report.get("method") != "pitch" or report.get("pitch_raw") != RELEASE_PROFILE["wrist_canonical_raw"]
            or report.get("hardware_access") is not False or report.get("calibration_sha256") != calibration_sha
            or report.get("guard_sha256") != guard_sha or report.get("candidate") != candidate):
        raise ValueError("Release qualification provenance differs from the fixed candidate")
    cases = report.get("cases")
    if (not isinstance(cases, list) or len(cases) != 24
            or any(not isinstance(case, dict) or type(case.get("env")) is not int for case in cases)
            or {case["env"] for case in cases} != set(range(24))):
        raise ValueError("Release qualification requires all 24 independent trials")

    def force_ok(value, maximum):
        return type(value) in (int, float) and 0 <= value <= maximum

    eligible = 0
    for case in cases:
        held, ticks = case.get("release_eligible"), case.get("hold_opposed_ticks")
        if (case.get("variant") != "desktop_feedback" or type(held) is not bool or "hold_fault" not in case
                or case["hold_fault"] is not None or not force_ok(case.get("hold_peak_body_N"), 8)
                or type(ticks) is not int or not 0 <= ticks <= 960 or held != (ticks == 960)):
            raise ValueError("Release qualification has an unsafe or incomplete hold trial")
        release = case.get("release")
        if not held:
            if release is not None:
                raise ValueError("Release qualification includes an ineligible release trial")
            continue
        eligible += 1
        if (not isinstance(release, dict) or "fault" not in release or release["fault"] is not None
                or any(release.get(key) is not True for key in ("full_reopen", "detached", "caught"))
                or not force_ok(release.get("peak_hand_object_body_N"), 8)
                or not force_ok(release.get("peak_self_N"), .01)):
            raise ValueError("Release qualification failed reopen, detachment, catch or force checks")
    if eligible < 22 or type(report.get("holds")) is not int or report["holds"] != eligible:
        raise ValueError("Release qualification requires at least 22 stable holds out of 24")
    return eligible


def load_calibrated_wrap(profile_path, manifest, guard, *, offline_checks=True):
    """Load the controller without serial I/O and optionally verify offline evidence."""
    profile_path, profile_sha = demo.pinned_file(profile_path, manifest, ".json")
    profile = read(profile_path)
    refs = profile.get("taught_policy")
    files = {"model": ".npz", "contract": ".json", "capture": ".json", "envelope": ".json"}
    if not isinstance(refs, dict) or set(refs) != set(files):
        raise ValueError("Calibrated candidate requires a pinned actor, contract, capture and envelope")
    paths, hashes = {}, {}
    for name, suffix in files.items():
        paths[name], hashes[name] = demo.pinned_file(refs[name], manifest, suffix)
    capture, envelope, contract = (read(paths[name]) for name in ("capture", "envelope", "contract"))
    mapping = CalibratedRealMapping(capture["desired_native_delta_from_canonical_raw"], envelope)
    rows = capture.get("motors", [])
    if (capture.get("all17_off_confirmed") is not True or capture.get("problems") or len(rows) != 17
            or {row["motor_id"] for row in rows} != set(IDS)
            or any(row["torque_enable"] != 0 or row.get("hardware_error", 0) or type(row["position_raw"]) is not int for row in rows)
            or {row["motor_id"]: row["position_raw"] for row in rows} != mapping.capture_raw
            or envelope["native_delta_from_canonical_raw"] != mapping.offsets
            or envelope.get("capture_sha256") != hashes["capture"]):
        raise ValueError("Calibrated envelope does not match the exact torque-OFF capture")
    if (profile.get("baseline_start") != envelope["start_rad17"] or profile.get("baseline_goal") != envelope["goal_rad17"]
            or contract.get("baseline_start") != envelope["start_rad17"] or contract.get("baseline_goal") != envelope["goal_rad17"]
            or contract.get("schema") != ACTOR_SCHEMA or contract.get("envelope_sha256") != hashes["envelope"]
            or contract.get("actor_npz_sha256") != hashes["model"] or contract.get("capture_sha256") != hashes["capture"]
            or not envelope.get("calibration_sha256") or contract.get("calibration_sha256") != envelope["calibration_sha256"]
            or contract.get("thumb_mcp_first") is not True or type(contract.get("learned_policy")) is not bool):
        raise ValueError("Calibrated profile, envelope and actor contract disagree")
    policy = CalibratedTaughtPolicy(profile=profile, model_path=paths["model"], contract_path=paths["contract"])
    if np.any(policy.scale[[4, 7, 10, 13, 16]]) or np.any(policy.scale > np.float32(.04)):
        raise ValueError("Calibrated actor residuals must preserve abduction and wrist reference limits")
    native_intercept = axis_vector(envelope, "native_intercept_rad17").astype(np.float32)
    slope = mapping.slope.astype(np.float32)
    if (not np.array_equal(policy.encoder_scale, slope[:16])
            or not np.array_equal(policy.encoder_zero, -native_intercept[:16] / slope[:16])):
        raise ValueError("Actor encoder observation differs from the calibrated Sim transform")
    if not contract["learned_policy"] and (np.any(policy.model["w4"]) or np.any(policy.model["b4"])):
        raise ValueError("A zero-residual candidate must output exactly zero")
    release = release_config(profile)
    if not offline_checks and (contract["learned_policy"] or release is None):
        raise ValueError("Hardware WRAP requires the zero-residual controller and fixed pitch release")
    approved = contract.get("approved_for_hardware")
    qualification_holds = None
    if offline_checks and type(approved) is not bool:
        raise ValueError("Approval metadata must be a boolean for offline verification")
    if offline_checks and (approved or (release and "qualification_report" in release)):
        if release is None or not release.get("qualification_report") or contract["learned_policy"]:
            raise ValueError("Approved calibrated WRAP requires the independent zero-residual release qualification")
        paths["release_qualification"], hashes["release_qualification"] = demo.pinned_file(
            release["qualification_report"], manifest, ".json")
        if contract.get("release_qualification_sha256") != hashes["release_qualification"]:
            raise ValueError("Actor contract differs from the pinned release qualification")
        _, guard_sha = demo.pinned_file(demo.WRAP_GUARD, manifest, ".npz")
        candidate = dict(
            envelope_sha256=hashes["envelope"],
            release={name: release[name] for name in RELEASE_PROFILE},
            max_grasp_seconds=demo.MAX_GRASP_SECONDS,
        )
        qualification_holds = check_release_qualification(read(paths["release_qualification"]),
                                                          envelope["calibration_sha256"], guard_sha,
                                                          candidate=candidate,
                                                          index_support_relief=policy.index_support_relief)
    policy.contract.update(controller="calibrated_taught_wrap", learned_policy=contract["learned_policy"])
    guard_samples = check_paths(mapping, guard, pitch_release=release is not None) if offline_checks else None
    audit = dict(variant="calibrated_taught_wrap", profile_sha256=profile_sha, artifact_sha256=hashes,
                 calibrated_nominal_guard_samples=guard_samples,
                 approved_for_hardware=approved is True, learned_policy=contract["learned_policy"],
                 pitch_release_enabled=release is not None, qualification_holds=qualification_holds,
                 index_support_relief=policy.index_support_relief,
                 legacy_recovery_allowed=False)
    return policy, envelope, audit, paths


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=("offline",))
    parser.add_argument("--profile", required=True, help="Relative manifest-pinned staged profile.")
    args = parser.parse_args()
    from exhibit import verify_files

    manifest = verify_files()
    guard_path, _ = demo.pinned_file(demo.WRAP_GUARD, manifest, ".npz")
    policy, _, audit, _ = load_calibrated_wrap(args.profile, manifest, CollisionGuard(guard_path))
    policy.step(policy.start, np.zeros(17, dtype=np.float32))
    policy.reset(policy.start)
    print(f"PASS: exact calibrated 17-axis inverse and {audit['calibrated_nominal_guard_samples']} sampled CAD poses")


if __name__ == "__main__":
    main()
