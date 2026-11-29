"""Observed-gripper evidence for live handover and recovery (S15P31C105-329).

An observer callable returns the newest normalized `/gripper_get_state` reading
for a device key, or None when the query failed. Publication of a command is
never treated as evidence; only fresh, ordered observations are.

Numbers below are mock candidates from the 2026-11-09 agreement (estimate), not
measured equipment limits. Real values are set after live ROS latency tests.
"""
import math

from core.gripper_contract import COMMAND_OBSERVATION_TIMEOUT_S
from core.ros2.models import validate_gripper_reading

MAX_AGE_S = 0.3  # request start to evaluation
GRASP_SAMPLES = 3  # distinct consecutive observations before a grasp_id
STABLE_DELTA = 5  # raw position units across the confirming window (estimate)
READY = 1
MOVING, AT_TARGET, HOLDING, LOST = 0, 1, 2, 3


def _count(value, name):
    if type(value) is not int or value < 0:
        raise ValueError(f"{name} must be a non-negative integer")
    return value


def _time(value, name):
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value) or value < 0:
        raise ValueError(f"{name} must be a finite non-negative monotonic time")
    return float(value)


def normalize(key, raw):
    """Validate one observer reading; None means no usable evidence."""
    if not isinstance(raw, dict) or raw.get("device_key") != key:
        return None
    try:
        state = validate_gripper_reading({k: v for k, v in raw.items() if k in (
            "schema_version", "valid", "detail", "init_state", "grip_state",
            "actual_position", "target_position", "force_percent")})
        if not state["valid"]:
            return None
        out = {"device_key": key, "link_gen": _count(raw.get("link_gen"), "link_gen"),
               "obs_seq": _count(raw.get("obs_seq"), "obs_seq"),
               "requested_mono_s": _time(raw.get("requested_mono_s"), "requested_mono_s"),
               "received_mono_s": _time(raw.get("received_mono_s"), "received_mono_s"),
               "init_state": state["init_state"], "grip_state": state["grip_state"],
               "actual_position": state["actual_position"],
               "target_position": state["target_position"], "force_percent": state["force_percent"]}
    except ValueError:
        return None
    if out["received_mono_s"] < out["requested_mono_s"]:
        return None
    out["moving"] = out["grip_state"] == MOVING  # derived, never taken from the reading
    return out


def newer(a, b):
    """True when b is a distinct later observation than a on the same link."""
    return a["link_gen"] == b["link_gen"] and b["obs_seq"] > a["obs_seq"]


def fresh(obs, now, link_gen=None, after=None):
    return (obs is not None and obs["requested_mono_s"] <= obs["received_mono_s"] <= now
            and now - obs["requested_mono_s"] <= MAX_AGE_S
            and (link_gen is None or obs["link_gen"] == link_gen)
            and (after is None or obs["requested_mono_s"] > after))  # strictly after the request/stop


class GraspWatch:
    """Follows one grip request: a stable new grasp, then loss for as long as the grasp lives.

    A HOLDING state already present before the request is not a new grasp
    (agreement 3). The window only counts after a state change is seen on the
    current link: movement, a state other than the pre-request baseline, or a
    position moved away from it. Without a matching baseline (none, or a
    replaced link), a non-HOLDING observation on that link is required.
    """

    def __init__(self, requested_at, low, high, baseline=None):
        self.requested_at, self.low, self.high = requested_at, low, high
        # Newest observation before the request, only if it was fresh at the request; a stale one
        # cannot say whether a HOLDING seen afterwards is new, so it counts as no baseline.
        self.baseline = baseline if fresh(baseline, requested_at) else None
        self.changed = False
        self.window = []
        self.last = None  # last processed observation, kept apart from the window
        self.anchor = None
        self.failure = None

    def _state_change(self, obs):
        if obs["moving"] or obs["grip_state"] != HOLDING:
            return True
        base = self.baseline
        return (base is not None and base["link_gen"] == obs["link_gen"]
                and (base["grip_state"] != HOLDING
                     or abs(base["actual_position"] - obs["actual_position"]) > STABLE_DELTA))

    def feed(self, obs, now):
        """Returns the anchor position once confirmed, else None. Keeps watching for loss afterwards."""
        if self.failure or obs is None or not fresh(obs, now, after=self.requested_at):
            return None
        if self.last is not None:
            if obs["link_gen"] == self.last["link_gen"] and not newer(self.last, obs):
                return None  # duplicate or late response: not new evidence
            if obs["link_gen"] != self.last["link_gen"]:
                # Link replaced: restart from evidence on the new link only, including the state change.
                self.window, self.changed = [], False
        self.last = obs
        if obs["grip_state"] == LOST:
            self.failure = "grip_state reports the object was lost"
            return None
        if self.anchor is not None:
            return None  # already confirmed; only loss matters from here
        if not self.changed:
            self.changed = self._state_change(obs)
            if not self.changed:
                return None  # unchanged pre-request HOLDING is not evidence of a new grasp
        if (obs["init_state"] != READY or obs["grip_state"] != HOLDING
                or not self.low <= obs["actual_position"] <= self.high):
            self.window = []
            return None
        # Every confirming sample must still be fresh when the grasp is issued.
        self.window = [o for o in self.window if fresh(o, now)][-(GRASP_SAMPLES - 1):] + [obs]
        positions = [o["actual_position"] for o in self.window]
        if len(self.window) == GRASP_SAMPLES and max(positions) - min(positions) <= STABLE_DELTA:
            self.anchor = positions[-1]
            return self.anchor
        return None


class CommandWatch:
    """Confirm a fixed-position command from three fresh state-service replies.

    ROS publication acknowledgements are deliberately absent from this test.
    The target and force must be echoed, the actual position must arrive, and
    observations must belong to the connection present when the command began.
    A permitted final open may wait through a previously observed grasp loss.
    The loss state can never establish arrival.
    """
    def __init__(self, requested_at, position, force, link_gen, *, wait_through_grasp_loss=False):
        self.requested_at, self.position, self.force = requested_at, position, force
        self.link_gen, self.last = link_gen, None
        self.wait_through_grasp_loss = wait_through_grasp_loss
        self.window, self.matched = [], False
        self.observation, self.failure, self.failure_code = None, None, None

    def _fail(self, code, detail):
        self.failure, self.failure_code = detail, code

    def feed(self, obs, now):
        if self.failure or self.observation is not None:
            return self.observation
        if now - self.requested_at > COMMAND_OBSERVATION_TIMEOUT_S:
            self._fail("TIMEOUT", "Gripper command observation timed out")
            return None
        if obs is None or not fresh(obs, now, after=self.requested_at):
            return None
        if obs["link_gen"] != self.link_gen:
            self._fail("GRIPPER_CONNECTION_CHANGED", "Gripper connection changed while confirming the command")
            return None
        if self.last is not None and not newer(self.last, obs):
            return None
        self.last = obs
        if obs["init_state"] != READY:
            self._fail("GRIPPER_NOT_READY", "Gripper initialization changed while confirming the command")
            return None
        if obs["grip_state"] == LOST and not self.wait_through_grasp_loss:
            self._fail("GRASP_LOST", "The gripper reported a lost grasp")
            return None
        matches = obs.get("target_position") == self.position and obs.get("force_percent") == self.force
        if not matches:
            self.window = []
            if self.matched:
                self._fail("GRIPPER_TARGET_CHANGED", "Another gripper target appeared during command confirmation")
            return None
        self.matched = True
        if (obs["grip_state"] not in (AT_TARGET, HOLDING) or abs(obs["actual_position"] - self.position) > 3
                or now - self.requested_at < .2):
            self.window = []
            return None
        self.window = [o for o in self.window if fresh(o, now)][-(GRASP_SAMPLES - 1):] + [obs]
        positions = [o["actual_position"] for o in self.window]
        if len(positions) == GRASP_SAMPLES and max(positions) - min(positions) <= 3:
            self.observation = obs
        return self.observation


def still_holding(obs, now, link_gen):
    return fresh(obs, now, link_gen) and obs["init_state"] == READY and obs["grip_state"] == HOLDING


def stopped(history, now, after):
    """Two newest distinct fresh observations after `after`: same link, not moving, stable position."""
    recent = [o for o in history if o["requested_mono_s"] > after][-2:]
    if len(recent) < 2 or not newer(*recent) or not all(fresh(o, now) for o in recent):
        return False
    return (not any(o["moving"] for o in recent)
            and abs(recent[0]["actual_position"] - recent[1]["actual_position"]) <= STABLE_DELTA)
