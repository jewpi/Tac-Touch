"""Frozen 17-axis model147 inference and its original reference controller, NumPy CPU only.

The encoder grid below reproduces the training observation resolution. It is
never a real motor calibration and must not be used to convert hardware raw.
"""

import json
import math
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parent
POLICY_DIGITS = {
    "thumb": slice(0, 4),
    "index": slice(4, 7),
    "middle": slice(7, 10),
    "ring": slice(10, 13),
    "pinky": slice(13, 16),
}


def vector17(value, name):
    result = np.asarray(value, dtype=np.float32)
    if result.shape != (17,) or not np.isfinite(result).all():
        raise ValueError(f"{name}: finite 17-vector required")
    return result.copy()


class ContactDebouncer:
    """Real-only contact gate; this adapter changes the original Sim latch timing.

    Confirm only sustained applied-target blockage after a new command excursion.
    Optional current evidence is finger input mA; never supply wrist Load% here.
    """

    def __init__(self, confirm_s=0.15, min_current_ma=None):
        if type(confirm_s) not in (int, float) or not math.isfinite(confirm_s) or confirm_s <= 0:
            raise ValueError("Positive finite contact confirmation time required")
        if min_current_ma is not None and (
            type(min_current_ma) not in (int, float) or not math.isfinite(min_current_ma) or min_current_ma <= 0
        ):
            raise ValueError("Optional input-current threshold must be positive and finite")
        self.confirm_s = confirm_s
        self.min_current_ma = min_current_ma
        self.elapsed = np.zeros(17, dtype=np.float64)
        self.candidate = np.zeros(17, dtype=bool)
        self.confirmed = np.zeros(17, dtype=bool)
        self.initial_target = None

    def reset(self, q, applied_goal=None):
        self.initial_q = vector17(q, "reset q")
        self.initial_target = self.initial_q.copy() if applied_goal is None else vector17(applied_goal, "reset applied goal")
        self.elapsed.fill(0)
        self.candidate.fill(False)
        self.confirmed.fill(False)

    def update(self, q, qd, applied_goal, dt=0.05, current_ma=None):
        q, qd, applied = vector17(q, "q"), vector17(qd, "qd"), vector17(applied_goal, "applied goal")
        if self.initial_target is None:
            raise ValueError("Reset contact gate with actual applied goal before use")
        if type(dt) not in (int, float) or not math.isfinite(dt) or dt <= 0:
            raise ValueError("Positive finite contact sample interval required")
        excursion = applied - self.initial_target
        error = applied - q
        candidate = (np.abs(excursion) > 0.02) & (np.abs(error) > 0.03) & (error * excursion > 0) & (np.abs(qd) < 0.25)
        if self.min_current_ma is not None:
            if current_ma is None:
                raise ValueError("Configured current evidence requires finger input-current samples")
            candidate &= np.abs(vector17(current_ma, "input current mA")) >= self.min_current_ma
        elif current_ma is not None:
            vector17(current_ma, "input current mA")
        candidate[-1] = False
        # A sample gap is not evidence that the motor was continuously blocked.
        if dt > 0.10:
            candidate.fill(False)
        self.candidate = candidate
        self.elapsed = np.where(candidate, self.elapsed + dt, 0)
        self.confirmed = candidate & (self.elapsed + 1e-9 >= self.confirm_s)
        return self.confirmed.copy()


class PolicyController:
    def __init__(self, model_path=None, contract_path=None):
        self.contract = json.loads(Path(contract_path or ROOT / "models/policy147_contract.json").read_text(encoding="utf-8"))
        with np.load(model_path or ROOT / "models/policy147_actor.npz", allow_pickle=False) as model:
            self.model = {name: model[name].copy() for name in model.files}
        self.start = vector17(self.contract["baseline_start"], "start")
        self.goal = vector17(self.contract["baseline_goal"], "goal")
        self.lower = vector17(self.contract["lower"], "lower")
        self.upper = vector17(self.contract["upper"], "upper")
        self.scale = vector17(self.contract["residual_scale"], "scale")
        self.encoder_zero = np.asarray(self.contract["observation_encoder_zero"], dtype=np.float32)
        self.encoder_scale = np.asarray(self.contract["observation_rad_per_tick"], dtype=np.float32)
        self.phase_speed = self.contract["command_speed_rad_s"] / float(np.abs(self.goal - self.start).max())
        if not np.all(self.lower < self.upper) or not np.all(self.scale > 0):
            raise ValueError("Ordered limits and positive residual scales required")
        self.reset(self.start)

    def reset(self, q):
        self.targets = vector17(q, "q")
        self.baseline_targets = self.start.copy()
        self.last_baseline_delta = np.zeros(17, dtype=np.float32)
        self.applied_residual = np.zeros(17, dtype=np.float32)
        self.last_delta = np.zeros(17, dtype=np.float32)
        self.contact_latched = np.zeros(17, dtype=bool)
        self.latched_reference = self.baseline_targets.copy()
        self._previous_target = self.targets.copy()
        self.progress = dict.fromkeys(POLICY_DIGITS, 0.0)
        self.latched = dict.fromkeys(POLICY_DIGITS, False)
        self.blocked = dict.fromkeys(POLICY_DIGITS, False)
        self.history = None

    def frame(self, q, qd):
        q, qd = vector17(q, "q"), vector17(qd, "qd")
        observed_q, observed_qd = q.copy(), qd.copy()
        observed_q[:16] = (np.rint(q[:16] / self.encoder_scale + self.encoder_zero) - self.encoder_zero) * self.encoder_scale
        velocity_unit = np.float32(0.229 * 4096 / 60)
        observed_qd[:16] = np.rint((qd[:16] / self.encoder_scale) / velocity_unit) * velocity_unit * self.encoder_scale
        result = np.concatenate((observed_q, observed_qd, self.targets - observed_q, self.last_delta,
                                 self.baseline_targets - observed_q, self.applied_residual))
        if result.shape != (102,) or not np.isfinite(result).all():
            raise ValueError("Finite actor observation required")
        return result

    def actor(self, history):
        x = np.asarray(history, dtype=np.float32)
        if x.shape[-1:] != (4080,) or not np.isfinite(x).all():
            raise ValueError("Finite flattened 40x102 history required")
        x = (x - self.model["mean"]) / (self.model["std"] + np.float32(self.contract["normalizer_eps"]))
        for layer in (0, 2, 4):
            x = x @ self.model[f"w{layer}"].T + self.model[f"b{layer}"]
            if layer != 4:
                negative = x <= 0
                x[negative] = np.expm1(x[negative])
        if not np.isfinite(x).all():
            raise ValueError("Nonfinite actor output")
        return x

    def _baseline_step(self, q, dt):
        # Same discrete braking and uniform recovery as proprioceptive_teacher.
        direction = self.goal - self.start
        length_squared = np.sum(direction * direction, dtype=np.float32)
        reconstructed_target = q + (self.baseline_targets - q)
        phase = np.clip(np.sum((reconstructed_target - self.start) * direction) / length_squared, 0, 1)
        previous_speed = np.clip(np.sum(self.last_baseline_delta * direction) / (length_squared * dt), 0, self.phase_speed)
        remaining = np.maximum(1 - phase, 0)
        acceleration = self.phase_speed / 0.15
        intervals = np.maximum(np.ceil((np.sqrt(1 + 8 * remaining / (acceleration * dt * dt)) - 1) / 2), 1)
        safe_speed = remaining / (dt * intervals) + acceleration * dt * (intervals - 1) / 2
        next_speed = np.clip(np.minimum(previous_speed + acceleration * dt, safe_speed), 0, self.phase_speed)
        next_phase = np.clip(phase + next_speed * dt, 0, 1)
        desired_delta = self.start + next_phase * direction - reconstructed_target
        bound = np.float32(self.contract["command_speed_rad_s"] * dt)
        uniform_scale = np.minimum(bound / np.maximum(np.abs(desired_delta).max(), bound), 1)
        # Match normalized teacher output clamping before multiplying by bound.
        return np.clip(desired_delta * uniform_scale / bound, -1, 1) * bound

    def control(self, q, qd, actions, dt=0.05, contact_mask=None):
        q, qd, actions = vector17(q, "q"), vector17(qd, "qd"), vector17(actions, "actions")
        if type(dt) not in (int, float) or not math.isfinite(dt) or dt <= 0:
            raise ValueError("Positive finite timestep required")
        bound = np.float32(self.contract["command_speed_rad_s"] * dt)
        proposed = self._baseline_step(q, dt)
        stalled = (np.abs(self.baseline_targets - q) > 0.04) & (np.abs(qd) < 0.25)
        if contact_mask is not None:
            mask = np.asarray(contact_mask)
            if mask.shape != (17,) or mask.dtype != np.bool_:
                raise ValueError("Contact mask must be a boolean 17-vector")
            stalled &= mask
        stalled[-1] = False
        reference = self.baseline_targets + proposed
        newly_latched = stalled & ~self.contact_latched
        self.latched_reference[newly_latched] = np.clip(reference, q - 0.04, q + 0.04)[newly_latched]
        self.contact_latched |= stalled
        reference = np.where(self.contact_latched, self.latched_reference, reference)
        reference = self.baseline_targets + np.clip(reference - self.baseline_targets, -bound, bound)
        baseline = np.clip(reference, self.lower, self.upper)
        requested = np.clip(baseline + np.clip(actions, -1, 1) * self.scale, self.lower, self.upper)
        target = self.targets + np.clip(requested - self.targets, -bound, bound)
        target = np.clip(target, np.maximum(self.lower, baseline - self.scale), np.minimum(self.upper, baseline + self.scale))
        self._previous_target = self.targets.copy()
        self.last_baseline_delta = baseline - self.baseline_targets
        self.baseline_targets = baseline
        self.targets = target.astype(np.float32)
        self.last_delta = self.targets - self._previous_target
        self.applied_residual = self.targets - baseline
        for name, group in POLICY_DIGITS.items():
            span = self.goal[group] - self.start[group]
            denom = float(np.sum(span * span))
            self.progress[name] = (
                float(np.clip(np.sum((self.baseline_targets[group] - self.start[group]) * span) / denom, 0.0, 1.0))
                if denom > 1e-8 else 0.0
            )
            self.latched[name] = bool(self.contact_latched[group].any())
        return self.targets.copy()

    def step(self, q, qd, dt=0.05, contact_mask=None):
        frame = self.frame(q, qd)
        if self.history is None:
            # Isaac CircularBuffer backfills first observation over all slots.
            self.history = np.repeat(frame[None], 40, axis=0)
        else:
            self.history[:-1] = self.history[1:]
            self.history[-1] = frame
        actions = self.actor(self.history.reshape(1, 4080))[0]
        target = self.control(q, qd, actions, dt, contact_mask=contact_mask)
        return target, {"actions": actions.copy(), "baseline": self.baseline_targets.copy(),
                        "contact_latched": self.contact_latched.copy(), "frame": frame.copy(),
                        "group_progress": dict(getattr(self, "progress", {})),
                        "blocked_digits": [name for name, b in getattr(self, "blocked", {}).items() if b]}

    def synchronize_applied(self, q_target):
        applied = vector17(q_target, "applied target")
        self.targets = applied
        self.last_delta = applied - self._previous_target
        self.applied_residual = applied - self.baseline_targets
