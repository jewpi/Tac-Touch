"""CPU actor and proprioceptive controller for the isolated taught WRAP mode."""

import json
import math
from pathlib import Path

import numpy as np

from policy_cpu import PolicyController
from wrap_control import COMMAND_SPEED_RAD_S, DIGITS, vector17


FLEX_AXES = (2, 3, 5, 6, 8, 9, 11, 12, 14, 15)
DIGIT_DELAYS_S = (0.08, 0.0, 0.0, 0.05, 0.20)
MIN_DURATION_S = 1.05
RESEEK_DURATION_S = 0.45
CONFIRM_S = 0.15
RELEASE_ERROR_RAD = 0.018
THUMB_CMC_LEAD_RAD = 0.06
PRELOAD_RAD = np.array((0.025,) * 4 + (0.035,) * 12 + (0.0,), dtype=np.float32)
APPLIED_ROUNDING_RAD = 0.002
ACTOR_SHAPES = {
    "w0": (256, 4080), "b0": (256,), "w2": (128, 256), "b2": (128,),
    "w4": (17, 128), "b4": (17,), "mean": (1, 4080), "std": (1, 4080),
}


def _quintic(phase):
    return 6 * phase**5 - 15 * phase**4 + 10 * phase**3


class TaughtWrapController:
    # Reuse the exact published actor and observation math, without the model147 reference controller.
    frame = PolicyController.frame
    actor = PolicyController.actor

    def __init__(self, *, profile, model_path, contract_path):
        contract = json.loads(Path(contract_path).read_text(encoding="utf-8-sig"))
        if (contract.get("actor_layers") != [4080, 256, 128, 17]
                or contract.get("history_length") != 40
                or contract.get("history_order") != "oldest_to_newest"
                or contract.get("normalizer_eps") != 0.01):
            raise ValueError("Taught WRAP requires the frozen 40x102 ELU actor contract")
        expected_ids = (9, 6, 7, 8, 12, 11, 10, 13, 2, 17, 14, 15, 16, 5, 4, 3, 1)
        expected_joints = ("thumb_cmc", "thumb_abd", "thumb_mcp", "thumb_dip",
                           "index_abd", "index_mcp", "index_pip", "middle_abd", "middle_mcp", "middle_pip",
                           "ring_abd", "ring_mcp", "ring_pip", "pinky_abd", "pinky_mcp", "pinky_pip", "left_wrist")
        for source in (profile, contract):
            if tuple(source.get("motor_ids", ())) != expected_ids or tuple(source.get("joint_names", ())) != expected_joints:
                raise ValueError("Taught WRAP requires the exact 17-axis motor/joint order")
        self.start17 = vector17(profile["baseline_start"], "effective start")
        self.goal17 = vector17(profile["baseline_goal"], "effective goal")
        self.start, self.goal = self.start17, self.goal17
        if self.start[-1] != 0 or self.goal[0] <= self.start[0]:
            raise ValueError("Taught WRAP expects wrist start zero and positive thumb CMC travel")
        self.thumb_mcp_first = contract.get("thumb_mcp_first", False)
        if type(self.thumb_mcp_first) is not bool:
            raise ValueError("thumb_mcp_first must be a boolean")
        if self.thumb_mcp_first and (self.goal[2:4] <= self.start[2:4]).any():
            raise ValueError("thumb_mcp_first requires positive MCP and DIP travel")
        authored_lower = vector17(contract["lower"], "authored lower")
        authored_upper = vector17(contract["upper"], "authored upper")
        self.lower = np.minimum(self.start, self.goal)
        self.upper = np.maximum(self.start, self.goal)
        if ((authored_lower >= authored_upper).any() or (self.lower < authored_lower - 1e-6).any()
                or (self.upper > authored_upper + 1e-6).any()):
            raise ValueError("Taught WRAP start and goal must obey the authored joint limits")
        for key, value in (("baseline_start", self.start), ("baseline_goal", self.goal)):
            if key in contract and not np.array_equal(vector17(contract[key], key), value):
                raise ValueError(f"Actor {key} does not match the effective profile")
        self.scale = vector17(contract["residual_scale"], "residual scale")
        if (self.scale < 0).any() or self.scale[-1] != 0:
            raise ValueError("Nonnegative learned residual scales and zero wrist residual required")
        self.scale[self.lower == self.upper] = 0
        self.encoder_zero = np.asarray(contract["observation_encoder_zero"], dtype=np.float32)
        self.encoder_scale = np.asarray(contract["observation_rad_per_tick"], dtype=np.float32)
        if (self.encoder_zero.shape != (16,) or self.encoder_scale.shape != (16,)
                or not np.isfinite(self.encoder_zero).all() or not np.isfinite(self.encoder_scale).all()
                or (self.encoder_scale == 0).any()):
            raise ValueError("Finite signed 16-axis observation encoder model required")
        with np.load(model_path, allow_pickle=False) as model:
            self.model = {name: model[name].copy() for name in ACTOR_SHAPES}
        for name, shape in ACTOR_SHAPES.items():
            values = self.model[name]
            if name in ("mean", "std") and values.shape == (4080,):
                values = self.model[name] = values.reshape(1, 4080)
            if values.shape != shape or values.dtype != np.float32 or not np.isfinite(values).all():
                raise ValueError(f"Taught WRAP actor {name} must be finite float32 {shape}")
        if (self.model["std"] < 0).any():
            raise ValueError("Actor observation standard deviations must be nonnegative")
        self.contract = {**contract, "controller": "taught_residual_wrap", "learned_policy": True}
        self.linear_baseline = False
        self.min_duration_s = MIN_DURATION_S
        self.grasp_wrist_goal = float(self.goal[-1])
        self.delays = np.array(DIGIT_DELAYS_S, dtype=np.float32)
        self.flex = np.zeros(17, dtype=bool)
        self.flex[list(FLEX_AXES)] = True
        self.reset(self.start)

    def _duration(self, q, group, minimum):
        distance = np.abs(self.goal[group] - q[group]).max()
        peak_factor = 1. if self.linear_baseline else 1.875
        return np.maximum(distance * np.float32(peak_factor / COMMAND_SPEED_RAD_S), np.float32(minimum))

    def reset(self, q):
        q = vector17(q, "reset q")
        if (q < self.lower - 0.10).any() or (q > self.upper + 0.10).any():
            raise ValueError("Reset feedback exceeds the taught envelope allowance")
        command = np.clip(q, self.lower, self.upper)
        self.origin = command.copy()
        self.targets = command.copy()
        self.baseline_targets = command.copy()
        self.initial_target = command.copy()
        self.anchors = command.copy()
        self.last_applied = command.copy()
        self._previous_target = command.copy()
        self.last_delta = np.zeros(17, dtype=np.float32)
        self.last_baseline_delta = self.last_delta.copy()
        self.applied_residual = self.last_delta.copy()
        self.contact_elapsed = self.last_delta.copy()
        self.elapsed = np.zeros(5, dtype=np.float32)
        self.release_elapsed = self.elapsed.copy()
        self.duration = np.array([self._duration(q, group, self.min_duration_s) for group in DIGITS.values()])
        self.wrist_elapsed = np.float32(0)
        self.latched = dict.fromkeys(DIGITS, False)
        self.blocked = dict.fromkeys(DIGITS, False)
        self.progress = dict.fromkeys(DIGITS, 0.0)
        self.reseek_count = dict.fromkeys(DIGITS, 0)
        self.history = None

    @property
    def contact_latched(self):
        mask = np.zeros(17, dtype=bool)
        for name, group in DIGITS.items():
            mask[group] = self.latched[name]
        mask.flags.writeable = False
        return mask

    def block_digits(self, group_names, anchor=None):
        names = [group_names] if isinstance(group_names, str) else list(group_names)
        if any(name not in DIGITS for name in names):
            raise ValueError("Unknown digit group")
        pose = self.last_applied if anchor is None else self.validate_applied(anchor)
        for name in names:
            if not self.blocked[name]:
                group = DIGITS[name]
                self.anchors[group] = np.clip(pose[group], self.lower[group], self.upper[group])
                self.blocked[name] = True

    def _confirmed_contact(self, error, qd, dt, contact_mask):
        if contact_mask is not None:
            mask = np.asarray(contact_mask)
            if mask.shape != (17,) or mask.dtype != np.bool_:
                raise ValueError("Boolean 17-axis contact mask required")
            self.contact_elapsed.fill(0)
            return mask & self.flex & (dt <= 0.10)
        excursion = self.targets - self.initial_target
        stalled = ((np.abs(excursion) > 0.02) & (np.abs(error) > 0.03)
                   & (excursion * error > 0) & (np.abs(qd) < 0.25) & self.flex & (dt <= 0.10))
        self.contact_elapsed = np.where(stalled, self.contact_elapsed + dt, np.float32(0))
        return self.contact_elapsed + np.float32(1e-7) >= CONFIRM_S

    def control(self, q, qd, actions, dt=0.05, contact_mask=None):
        q, qd, actions = vector17(q, "q"), vector17(qd, "qd"), vector17(actions, "actions")
        if type(dt) not in (float, int) or not math.isfinite(dt) or dt <= 0:
            raise ValueError("Positive finite timestep required")
        dt = np.float32(dt)
        error = self.targets - q
        for index, (name, group) in enumerate(DIGITS.items()):
            unloaded = (self.latched[name] and not self.blocked[name] and dt <= 0.10
                        and np.abs(error[group]).max() < RELEASE_ERROR_RAD and np.abs(qd[group]).max() < 0.25)
            self.release_elapsed[index] = self.release_elapsed[index] + dt if unloaded else 0
            if self.release_elapsed[index] + np.float32(1e-7) >= CONFIRM_S:
                self.latched[name] = False
                self.origin[group] = np.clip(q[group], self.lower[group], self.upper[group])
                self.initial_target[group] = self.targets[group]
                self.contact_elapsed[group] = 0
                self.release_elapsed[index] = 0
                self.reseek_count[name] += 1
                self.elapsed[index] = self.delays[index]
                self.duration[index] = self._duration(q, group, RESEEK_DURATION_S)

        confirmed = self._confirmed_contact(error, qd, dt, contact_mask)
        desired = self.origin.copy()
        for index, (name, group) in enumerate(DIGITS.items()):
            if self.blocked[name]:
                actions[group] = 0
                desired[group] = self.anchors[group]
                continue
            if not self.latched[name] and confirmed[group].any():
                delta = self.goal[group] - q[group]
                preload = np.sign(delta) * np.minimum(np.abs(delta), PRELOAD_RAD[group])
                self.anchors[group] = np.clip(q[group] + preload, self.lower[group], self.upper[group])
                self.latched[name] = True
            if self.latched[name]:
                desired[group] = self.anchors[group]
                continue
            self.elapsed[index] += dt
            phase = np.clip((self.elapsed[index] - self.delays[index]) / self.duration[index], 0, 1)
            self.progress[name] = float(phase)
            fraction = phase if self.linear_baseline else _quintic(phase)
            desired[group] = self.origin[group] + fraction * (self.goal[group] - self.origin[group])
        self.wrist_elapsed += dt
        wrist_phase = np.clip(self.wrist_elapsed / np.float32(self.min_duration_s), 0, 1)
        if self.linear_baseline:
            desired[-1] = self.origin[-1] + wrist_phase * (self.goal[-1] - self.origin[-1])
        else:
            desired[-1] = self.goal[-1] * _quintic(wrist_phase)

        bound = np.float32(COMMAND_SPEED_RAD_S) * dt
        baseline_low = np.maximum(self.lower, np.maximum(self.baseline_targets - bound, self.targets - bound - self.scale))
        baseline_high = np.minimum(self.upper, np.minimum(self.baseline_targets + bound, self.targets + bound + self.scale))
        thumb_ceiling = np.clip(q[0] + np.float32(THUMB_CMC_LEAD_RAD), self.lower[0], self.upper[0])
        thumb_ceiling = max(thumb_ceiling, self.targets[0] - bound)
        baseline_high[0] = min(baseline_high[0], max(baseline_low[0], thumb_ceiling))
        if (baseline_low > baseline_high + 1e-6).any():
            raise RuntimeError("No taught baseline satisfies the applied-goal slew interval")
        baseline = np.clip(desired, baseline_low, baseline_high)
        requested = np.clip(baseline + np.clip(actions, -1, 1) * self.scale, self.lower, self.upper)
        target_low = np.maximum(self.lower, np.maximum(baseline - self.scale, self.targets - bound))
        target_high = np.minimum(self.upper, np.minimum(baseline + self.scale, self.targets + bound))
        target_high[0] = min(target_high[0], thumb_ceiling)
        if (target_low > target_high + 1e-6).any():
            raise RuntimeError("No taught residual satisfies envelope, slew and baseline bounds")
        target = np.clip(requested, target_low, target_high)
        if self.thumb_mcp_first:
            # Match the simulated MCP-first projection before the raw motor limits.
            progress = np.clip((q[2] - self.start[2]) / (self.goal[2] - self.start[2]), 0, 1)
            ready = np.clip(progress / np.float32(.35), 0, 1)
            ready = ready * ready * (np.float32(3) - np.float32(2) * ready)
            dip_cap = self.start[3] + (np.float32(.2) + np.float32(.8) * ready) * (self.goal[3] - self.start[3])
            baseline[3] = min(baseline[3], dip_cap)
            target[3] = min(target[3], dip_cap)
        self._previous_target = self.targets.copy()
        self.last_baseline_delta = baseline - self.baseline_targets
        self.baseline_targets = baseline
        self.last_delta = target - self.targets
        self.targets = target
        self.applied_residual = target - baseline
        return target.copy()

    def step(self, q, qd, dt=0.05, contact_mask=None):
        target, diag = PolicyController.step(self, q, qd, dt, contact_mask)
        diag.update(controller=self.contract["controller"], learned_policy=True,
                    group_progress=dict(self.progress), blocked_digits=[name for name in DIGITS if self.blocked[name]])
        return target, diag

    def validate_applied(self, goal):
        """Validate a raw-rounded proposed target before any motor write."""
        goal = vector17(goal, "applied goal")
        if (goal < self.lower - APPLIED_ROUNDING_RAD).any() or (goal > self.upper + APPLIED_ROUNDING_RAD).any():
            raise ValueError("Applied goal exceeds the taught envelope and raw rounding allowance")
        return goal

    def synchronize_applied(self, goal):
        self.last_applied = self.validate_applied(goal)
        PolicyController.synchronize_applied(self, self.last_applied)
