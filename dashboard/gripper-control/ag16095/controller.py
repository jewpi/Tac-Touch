"""Single-owner control engine. The renderer must never own the serial port."""

from dataclasses import dataclass
from threading import RLock
from time import monotonic_ns
from typing import Protocol

from .driver import AG16095, Feedback, GripState, InitState, MoveNotSent
from .model import Calibration, ControlSettings, integer
from .transport import RequestExpired, TransportError


class ControlError(RuntimeError):
    pass


@dataclass(frozen=True)
class SlipSample:
    """One aggregated decision per gripper, timestamped at PC ingestion, not by GUI."""

    sequence: int
    received_ns: int
    slipping: bool
    valid: bool = True

    def __post_init__(self):
        integer(self.sequence, "sequence", 0, 2**63 - 1)
        integer(self.received_ns, "received_ns", 0, 2**63 - 1)
        if type(self.slipping) is not bool or type(self.valid) is not bool:
            raise ValueError("slipping and valid must be boolean")


class CorrectionPolicy(Protocol):
    def propose(self, sample: SlipSample, feedback: Feedback,
                settings: ControlSettings) -> int | None: ...


class StepCorrectionPolicy:
    """Example only: tighten one bounded raw step when upstream reports slip."""

    def propose(self, sample, feedback, settings):
        if not sample.slipping or settings.closing_direction is None:
            return None
        return feedback.position_raw + settings.closing_direction * settings.correction_step_raw


@dataclass
class PendingMove:
    target_raw: int
    start_raw: int
    acknowledged_ns: int
    sensor_received_ns: int | None
    observed_motion: bool = False


class GripperController:
    """Config snapshots, policy gates and target/feedback separation for GUI integration.

    A transport fault is latched. Recreate the engine after inspecting/reopening the
    device; toggling a mode does not automatically retry an uncertain movement.
    """

    def __init__(self, driver: AG16095, settings: ControlSettings | None = None,
                 policy: CorrectionPolicy | None = None,
                 calibration: Calibration | None = None, clock=monotonic_ns):
        self.driver = driver
        self.settings = settings or ControlSettings()
        self.policy = policy or StepCorrectionPolicy()
        self.calibration = calibration
        if calibration and self.settings.closing_direction not in (None, calibration.closing_direction):
            raise ValueError("closing_direction conflicts with calibration")
        self.clock = clock
        self.lock = RLock()
        self.mode = "manual"
        self.feedback: Feedback | None = None
        self.pending: PendingMove | None = None
        self.target_raw: int | None = None
        self.last_attempted_position_raw: int | None = None
        self.fault: str | None = None
        self.outcome = "no_command"
        self.not_sent_reason: str | None = None
        self.force_applied_before_expiry: bool | None = None
        self.config_version = 1
        self.corrections = 0
        self.total_correction_raw = 0
        self.last_sequence = -1
        self.last_command_ns: int | None = None
        self.command_ack_latency_ms: float | None = None
        self.completion_observed_latency_ms: float | None = None
        self.initializing = False

    def _call(self, action, *args, **kwargs):
        try:
            return action(*args, **kwargs)
        except TransportError as exc:
            self.mode, self.fault, self.outcome = "fault", str(exc), "communication_uncertain"
            raise ControlError(f"communication fault; do not retry automatically: {exc}") from exc

    def _not_faulted(self):
        if self.mode in ("fault", "closed"):
            raise ControlError("engine faulted/closed; inspect device and create a new engine")

    def configure(self, changes: dict) -> dict:
        with self.lock:
            self._not_faulted()
            candidate = self.settings.updated(changes)
            if self.calibration and candidate.closing_direction not in (None, self.calibration.closing_direction):
                raise ValueError("closing_direction conflicts with calibration")
            if candidate.closing_direction != self.settings.closing_direction and (self.mode == "auto" or self.pending):
                raise ControlError("change direction only in manual mode without a pending move")
            if self.pending and not candidate.min_position_raw <= self.pending.target_raw <= candidate.max_position_raw:
                raise ControlError("new position limits exclude the pending target")
            if self.mode == "auto" and (candidate.max_corrections < self.corrections or
                                        candidate.max_total_correction_raw < self.total_correction_raw):
                raise ControlError("new correction budget is less than the already used budget")
            self.settings = candidate  # Atomic publication; no Modbus write on setting edits.
            self.config_version += 1
            return self.status()

    def initialize(self) -> dict:
        with self.lock:
            self._not_faulted()
            if self.mode != "manual" or self.pending or self.initializing:
                raise ControlError("initialize requires idle manual mode")
            # Read first, so a request cannot re-home an already moving device.
            feedback = self.poll()
            self._not_faulted()  # poll can latch DROPPED or another device-state fault.
            if (feedback["initialization"] == "READY" and feedback["grip_state"] == "MOVING") or feedback["initialization"] == "INITIALIZING":
                raise ControlError("device is moving/initializing")
            self._call(self.driver.initialize)
            self.initializing = True
            self.feedback = None
            self.target_raw = None
            self.outcome = "initialization_acknowledged"
            return self.status()

    def poll(self) -> dict:
        with self.lock:
            if self.mode == "closed":
                raise ControlError("engine is closed")
            self.feedback = self._call(self.driver.read_feedback)
            # Late feedback must not clear pending before its observation deadline
            # is checked, even if the device has already reached the target.
            self._check_motion_timeout()
            fb = self.feedback
            if fb.initialization == InitState.READY:
                self.initializing = False
            if fb.grip == GripState.DROPPED:
                self.mode, self.fault, self.outcome = "fault", "object_dropped", "object_dropped"
            elif fb.initialization != InitState.READY and (self.pending or self.mode == "auto"):
                self.mode, self.fault, self.outcome = "fault", "initialization_lost", "initialization_lost"
            pending = self.pending
            if pending and self.mode != "fault":
                pending.observed_motion |= fb.grip == GripState.MOVING or fb.position_raw != pending.start_raw
                result = None
                if fb.grip == GripState.AT_POSITION and fb.position_raw == pending.target_raw:
                    result = "target_observed"
                elif fb.grip == GripState.HOLDING and pending.observed_motion:
                    result = "contact_stop_observed"  # Can occur before the requested position.
                if result:
                    self.outcome = result
                    if pending.sensor_received_ns is not None:
                        self.completion_observed_latency_ms = (self.clock() - pending.sensor_received_ns) / 1e6
                    self.pending = None
            self._check_motion_timeout()
            return self.status()

    def _check_motion_timeout(self):
        if self.mode not in ("fault", "closed") and self.pending and (self.clock() - self.pending.acknowledged_ns) / 1e6 > self.settings.motion_timeout_ms:
            self.mode, self.fault, self.outcome = "fault", "motion_observation_timeout", "motion_observation_timeout"

    def _ready(self) -> Feedback:
        self._check_motion_timeout()
        self._not_faulted()
        if self.mode == "inhibited":
            raise ControlError("new commands are inhibited")
        if self.pending:
            raise ControlError("previous move needs new device feedback before another move")
        if self.initializing or not self.feedback or self.feedback.initialization != InitState.READY:
            raise ControlError("initialize and poll until READY first")
        feedback_age = (self.clock() - self.feedback.observed_ns) / 1e6
        if feedback_age < 0 or feedback_age > self.settings.max_feedback_age_ms:
            raise ControlError("feedback is stale; poll first")
        if self.feedback.grip not in (GripState.AT_POSITION, GripState.HOLDING):
            raise ControlError("device is not stationary")
        if self.last_command_ns is not None and (self.clock() - self.last_command_ns) / 1e6 < self.settings.min_command_interval_ms:
            raise ControlError("command interval has not elapsed")
        return self.feedback

    def set_mode(self, mode: str) -> dict:
        with self.lock:
            self._not_faulted()
            if mode not in ("manual", "auto", "inhibited"):
                raise ValueError("mode must be manual, auto or inhibited")
            if mode == "auto" and self.mode != "auto":
                self._ready()
                if self.settings.closing_direction is None:
                    raise ControlError("configure a verified closing_direction before auto mode")
                self.corrections, self.total_correction_raw = 0, 0
            self.mode = mode
            return self.status()

    def _issue(self, target: int, feedback: Feedback, sensor_ns=None):
        integer(target, "position_raw", self.settings.min_position_raw, self.settings.max_position_raw)
        self.last_attempted_position_raw = target
        self.outcome = "command_attempted"
        self.not_sent_reason = None
        self.force_applied_before_expiry = None
        self.command_ack_latency_ms = None
        self.completion_observed_latency_ms = None
        # Fixed deadlines include force ACK, transport lock and RTU frame-gap waits.
        feedback_deadline = feedback.observed_ns + int(self.settings.max_feedback_age_ms * 1e6)
        sensor_deadline = (sensor_ns + int(self.settings.max_sensor_age_ms * 1e6)
                           if sensor_ns is not None else None)

        def before_send():
            now = self.clock()
            if sensor_ns is not None and (now < sensor_ns or now > sensor_deadline):
                raise RequestExpired("sensor_expired_before_send")
            if now < feedback.observed_ns or now > feedback_deadline:
                raise RequestExpired("feedback_expired_before_send")

        try:
            self._call(self.driver.move_raw, target, self.settings.force_percent,
                       before_send=before_send)
        except MoveNotSent as exc:
            self.outcome = "position_not_sent"
            self.not_sent_reason = str(exc)
            self.force_applied_before_expiry = exc.force_applied
            return False
        now = self.clock()
        self.target_raw = target
        self.last_command_ns = now
        self.pending = PendingMove(target, feedback.position_raw, now, sensor_ns)
        self.outcome = "command_acknowledged"
        if sensor_ns is not None:
            self.command_ack_latency_ms = (now - sensor_ns) / 1e6
        return True

    def move_raw(self, position_raw: int) -> dict:
        with self.lock:
            self._not_faulted()
            integer(position_raw, "position_raw", self.settings.min_position_raw, self.settings.max_position_raw)
            if self.mode != "manual":
                raise ControlError("manual move requires manual mode")
            self.poll()
            feedback = self._ready()
            self._issue(position_raw, feedback)
            return self.status()

    def move_gap_mm(self, gap_mm: float) -> dict:
        if not self.calibration:
            raise ControlError("no measured calibration; use raw position")
        return self.move_raw(self.calibration.position_raw(gap_mm))

    def on_slip(self, sample: SlipSample) -> dict:
        """Called by a future PC sensor/detection worker, without waiting for rendering."""
        with self.lock:
            age_ms = (self.clock() - sample.received_ns) / 1e6
            reason = None
            if sample.sequence <= self.last_sequence:
                reason = "duplicate_or_out_of_order"
            else:
                self.last_sequence = sample.sequence
                if not sample.valid:
                    reason = "invalid_sensor"
                elif age_ms < 0 or age_ms > self.settings.max_sensor_age_ms:
                    reason = "stale_or_future_sensor"
                elif self.mode != "auto":
                    reason = "auto_disabled"
                elif not sample.slipping:
                    reason = "no_slip"
                elif self.corrections >= self.settings.max_corrections:
                    reason = "correction_count_limit"
            if reason:
                return {"action": "ignored", "reason": reason}
            try:
                feedback = self._ready()
            except ControlError as exc:
                return {"action": "ignored", "reason": str(exc)}
            target = self.policy.propose(sample, feedback, self.settings)
            if target is None:
                return {"action": "ignored", "reason": "policy_no_action"}
            integer(target, "policy position_raw", 0, 1000)
            delta = (target - feedback.position_raw) * self.settings.closing_direction
            # Policies cannot bypass the physical direction, per-step or total budget.
            if not 0 < delta <= self.settings.correction_step_raw:
                raise ControlError("policy exceeded closing direction/per-step limit")
            if self.total_correction_raw + delta > self.settings.max_total_correction_raw:
                return {"action": "ignored", "reason": "total_correction_limit"}
            if not self.settings.min_position_raw <= target <= self.settings.max_position_raw:
                return {"action": "ignored", "reason": "position_limit"}
            # A replaceable policy can take time. Revalidate immediately before IO.
            if (self.clock() - sample.received_ns) / 1e6 > self.settings.max_sensor_age_ms:
                return {"action": "ignored", "reason": "sensor_expired_during_policy"}
            try:
                self._ready()
            except ControlError as exc:
                return {"action": "ignored", "reason": str(exc)}
            if not self._issue(target, feedback, sample.received_ns):
                return {"action": "not_sent", "reason": self.not_sent_reason,
                        "force_applied_before_expiry": self.force_applied_before_expiry,
                        "physical_completion_ms": None}
            self.corrections += 1
            self.total_correction_raw += delta
            return {"action": "command_acknowledged", "target_position_raw": target,
                    "command_ack_latency_ms": self.command_ack_latency_ms,
                    "physical_completion_ms": None}

    def inhibit(self) -> dict:
        with self.lock:
            self._not_faulted()
            self.mode = "inhibited"
            return self.status()  # Does NOT stop a move already in progress.

    def stop(self):
        with self.lock:
            if self.mode not in ("fault", "closed"):
                self.mode = "inhibited"
            raise ControlError("physical stop is not defined in AG Modbus V2.6; use the verified external stop")

    def status(self) -> dict:
        with self.lock:
            self._check_motion_timeout()
            fb = self.feedback
            age = (self.clock() - fb.observed_ns) / 1e6 if fb else None
            gap = self.calibration.gap_mm(fb.position_raw) if self.calibration and fb else None
            target_gap = self.calibration.gap_mm(self.target_raw) if self.calibration and self.target_raw is not None else None
            return {
                "model": "DH Robotics AG-160-95", "simulation": self.driver.simulated,
                "mode": self.mode, "fault": self.fault,
                "initialization": fb.initialization.name if fb else "UNKNOWN",
                "initialization_requested": self.initializing,
                "grip_state": fb.grip.name if fb else "UNKNOWN",
                "measured_position_raw": fb.position_raw if fb else None,
                "target_position_raw": self.target_raw,
                "last_attempted_position_raw": self.last_attempted_position_raw,
                "measured_gap_mm": gap, "target_gap_mm": target_gap,
                "feedback_age_ms": age,
                "feedback_fresh": self.mode not in ("fault", "closed") and age is not None and 0 <= age <= self.settings.max_feedback_age_ms,
                "pending": self.pending is not None, "outcome": self.outcome,
                "not_sent_reason": self.not_sent_reason,
                "force_applied_before_expiry": self.force_applied_before_expiry,
                "settings": self.settings.to_dict(), "config_version": self.config_version,
                "corrections": self.corrections, "total_correction_raw": self.total_correction_raw,
                "command_ack_latency_ms": self.command_ack_latency_ms,
                "completion_observed_latency_ms": self.completion_observed_latency_ms,
                "physical_completion_ms": None, "physical_stop_supported": False,
            }

    def close(self):
        with self.lock:
            try:
                self.driver.close()
            finally:
                self.mode = "closed"  # Closing the port is not a physical stop.
