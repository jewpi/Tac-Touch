"""Analytic, independent-digit 17-axis wrap candidate; no learned policy or object truth.

The default poses are unqualified placeholders. Supply a geometry-reviewed
profile and validate its real path before using this controller on hardware.
"""

import json
import math
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parent
DIGITS = {"thumb": slice(0, 4), "index": slice(4, 7), "middle": slice(7, 10),
          "ring": slice(10, 13), "pinky": slice(13, 16)}
COMMAND_SPEED_RAD_S = math.radians(240)


def vector17(value, name):
    result = np.asarray(value, dtype=np.float32)
    if result.shape != (17,) or not np.isfinite(result).all():
        raise ValueError(f"{name}: finite 17-vector required")
    return result.copy()


def smooth_phase(phase):
    u = min(1.0, max(0.0, phase))
    return 6 * u**5 - 15 * u**4 + 10 * u**3


class WrapController:
    def __init__(self, start=None, goal=None, contract_path=None, contact_preload_rad=0.02,
                 digit_delays_s=None):
        source = json.loads(Path(contract_path or ROOT / "models/policy147_contract.json").read_text(encoding="utf-8"))
        self.lower = vector17(source["lower"], "lower")
        self.upper = vector17(source["upper"], "upper")
        default_start = np.array([0.50, 0.10, -0.20, 0.0, 0.12, 0.05, 0.05, 0.0, 0.05, 0.05,
                                  -0.08, 0.05, 0.05, -0.16, 0.05, 0.05, 0.0], dtype=np.float32)
        default_goal = default_start.copy()
        default_goal[:4] = (0.20, 0.35, 0.55, 0.40)
        for group in ("index", "middle", "ring", "pinky"):
            indices = DIGITS[group]
            default_goal[indices.start + 1:indices.stop] = (1.1, 0.9)
        self.start17 = vector17(default_start if start is None else start, "start")
        self.goal17 = vector17(default_goal if goal is None else goal, "goal")
        if not np.all(self.lower < self.upper):
            raise ValueError("Ordered authored limits required")
        for name, pose in (("start", self.start17), ("goal", self.goal17)):
            if np.any(pose < self.lower) or np.any(pose > self.upper):
                raise ValueError(f"{name} exceeds authored joint limits")
            if pose[-1] != 0:
                raise ValueError("Wrap profile must hold nominal wrist angle zero")
        if type(contact_preload_rad) not in (int, float) or not math.isfinite(contact_preload_rad) or not 0 <= contact_preload_rad <= 0.04:
            raise ValueError("Bounded contact preload 0..0.04 nominal rad required")
        self.preload = contact_preload_rad
        self.delays = {name: 0.10 if name == "thumb" else 0.0 for name in DIGITS}
        if digit_delays_s is not None:
            if not isinstance(digit_delays_s, dict) or set(digit_delays_s) - set(DIGITS):
                raise ValueError("Digit delays must name existing groups")
            self.delays.update(digit_delays_s)
        if any(type(value) not in (int, float) or not math.isfinite(value) or value < 0 for value in self.delays.values()):
            raise ValueError("Finite nonnegative digit delays required")
        self.start, self.goal = self.start17, self.goal17
        self.contract = {"joint_names": source["joint_names"], "motor_ids": source["motor_ids"],
                         "controller": "analytic_independent_digit_wrap", "learned_policy": False,
                         "default_candidate_unqualified": start is None or goal is None,
                         "contact_force_measured": False, "wrist": "17th channel held at nominal zero"}
        self.reset(self.start17)

    def _bounded(self, value, name):
        value = vector17(value, name)
        if np.any(value < self.lower - 1e-6) or np.any(value > self.upper + 1e-6):
            raise ValueError(f"{name} exceeds authored joint limits")
        return value

    def reset(self, q):
        self.origin = vector17(q, "reset q")
        # Feedback may overshoot a taught endpoint; outgoing commands may not.
        if np.any(self.origin < self.lower - 0.10) or np.any(self.origin > self.upper + 0.10):
            raise ValueError("Reset feedback exceeds nominal endpoint overshoot allowance")
        self.targets = np.clip(self.origin, self.lower, self.upper).astype(np.float32)
        self.last_applied = self.targets.copy()
        self.last_delta = np.zeros(17, dtype=np.float32)
        self.elapsed = {name: 0.0 for name in DIGITS}
        self.progress = {name: 0.0 for name in DIGITS}
        self.duration = {name: max(0.4, 1.875 * float(np.abs(self.goal17[group] - self.origin[group]).max()) / COMMAND_SPEED_RAD_S)
                         for name, group in DIGITS.items()}
        self.latched = {name: False for name in DIGITS}
        self.blocked = {name: False for name in DIGITS}
        self.anchors = self.origin.copy()
        self._previous_target = self.targets.copy()

    @property
    def contact_latched(self):
        result = np.zeros(17, dtype=bool)
        for name, group in DIGITS.items():
            result[group] = self.latched[name]
        result.flags.writeable = False
        return result

    def block_digits(self, group_names, anchor=None):
        names = [group_names] if isinstance(group_names, str) else list(group_names)
        if any(name not in DIGITS for name in names):
            raise ValueError("Unknown digit group")
        pose = self.last_applied if anchor is None else self._bounded(anchor, "blocked anchor")
        for name in names:
            if not self.blocked[name]:
                self.anchors[DIGITS[name]] = pose[DIGITS[name]]
                self.blocked[name] = True

    def step(self, q, qd, dt=0.05, contact_mask=None):
        q, _ = vector17(q, "q"), vector17(qd, "qd")
        if type(dt) not in (int, float) or not math.isfinite(dt) or dt <= 0:
            raise ValueError("Positive finite timestep required")
        mask = np.zeros(17, dtype=bool) if contact_mask is None else np.asarray(contact_mask)
        if mask.shape != (17,) or mask.dtype != np.bool_:
            raise ValueError("Boolean 17-axis contact mask required")
        desired = self.targets.copy()
        latched_axes = np.zeros(17, dtype=bool)
        for name, group in DIGITS.items():
            if not self.blocked[name] and not self.latched[name] and mask[group].any():
                delta = self.goal17[group] - q[group]
                preload = np.sign(delta) * np.minimum(np.abs(delta), self.preload)
                self.anchors[group] = np.clip(q[group] + preload, self.lower[group], self.upper[group])
                self.latched[name] = True
            if self.blocked[name] or self.latched[name]:
                desired[group] = self.anchors[group]
            else:
                self.elapsed[name] += dt
                phase = (self.elapsed[name] - self.delays[name]) / self.duration[name]
                self.progress[name] = min(1.0, max(0.0, phase))
                fraction = smooth_phase(self.progress[name])
                desired[group] = self.origin[group] + np.float32(fraction) * (self.goal17[group] - self.origin[group])
            latched_axes[group] = self.latched[name]
        desired[-1] = 0.0
        bound = np.float32(COMMAND_SPEED_RAD_S * dt)
        self._previous_target = self.targets.copy()
        self.targets = self.targets + np.clip(desired - self.targets, -bound, bound)
        self.targets = np.clip(self.targets, self.lower, self.upper).astype(np.float32)
        self.last_delta = self.targets - self._previous_target
        return self.targets.copy(), {"controller": "analytic_independent_digit_wrap", "learned_policy": False,
                                     "actions": np.zeros(17, dtype=np.float32), "baseline": desired.copy(),
                                     "contact_latched": latched_axes, "group_progress": dict(self.progress),
                                     "blocked_digits": [name for name in DIGITS if self.blocked[name]]}

    def synchronize_applied(self, goal):
        self.last_applied = self._bounded(goal, "applied goal")
        self.targets = self.last_applied.copy()
        self.last_delta = self.targets - self._previous_target
