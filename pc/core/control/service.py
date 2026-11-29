"""Single command owner per gripper, shared by GUI and registered scenarios.

Adapters are injected at composition time. No device discovery, ROS import or
physical connection occurs here. A live adapter additionally needs explicitly
verified limits. publish() must be a bounded operation; transport workers belong
to the adapter. Publication is never reported as observed physical completion.
"""
from __future__ import annotations

from collections import OrderedDict
from dataclasses import asdict, dataclass, field, replace
import math
import threading
import time

from .hold_policy import FeedbackController, GripCommand, HoldCycle, HoldPolicySettings


class ControlError(ValueError):
    pass


class AdapterUnavailable(ControlError):
    """This target was rejected before dispatch; no publication was attempted."""


class CorrectionInputNotReady(ControlError):
    """Correction handoff did not pass the source readiness check."""


class _CommandExpired(ControlError):
    """The command deadline passed before the adapter was called."""


def integer(value, name, low, high):
    if type(value) is not int or not low <= value <= high:
        raise ControlError(f"{name} must be an integer in {low}..{high}")
    return value


def number(value, name, low, high):
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value) or not low <= value <= high:
        raise ControlError(f"{name} must be finite in {low}..{high}")
    return float(value)


@dataclass(frozen=True)
class ControlLimits:
    min_position: int = 0
    max_position: int = 1000
    min_force: int = 0
    max_force: int = 100
    verified: bool = False

    def __post_init__(self):
        integer(self.min_position, "min_position", 0, 1000)
        integer(self.max_position, "max_position", self.min_position, 1000)
        integer(self.min_force, "min_force", 0, 100)
        integer(self.max_force, "max_force", self.min_force, 100)
        if type(self.verified) is not bool:
            raise ControlError("verified must be boolean")


class MockGripperAdapter:
    """Records requests only. Target values are not simulated measurements."""
    is_live = False

    def __init__(self):
        self.commands: list[dict] = []

    def publish(self, command: dict) -> dict:
        self.commands.append(dict(command))
        return {"outcome": "mock_published", "observed": False}


@dataclass
class _StepCorrection:
    position: int
    source_seq: int
    tip: str
    event: str | list
    active: bool = True


@dataclass
class _Device:
    adapter: object | None
    limits: ControlLimits
    owner: str | None = None
    generation: int = 0
    expires_at: float = 0
    reserved_by: str | None = None
    fault: str | None = None
    target: dict | None = None
    correction: dict | None = None
    commands: OrderedDict = field(default_factory=OrderedDict)
    feedback_signature: tuple | None = None
    pending_return: str | None = None
    pending_correction: tuple[GripCommand | _StepCorrection, dict | None] | None = None


class ControlService:
    def __init__(self, emit, adapter=None, *, context="live", clock=time.monotonic, source_ready=None, live_authorizer=None):
        if context not in ("live", "replay", "mock"):
            raise ControlError("Unknown execution context")
        self.emit, self.context, self.clock = emit, context, clock
        self.source_ready = source_ready
        self.live_authorizer = live_authorizer
        self._lock = threading.RLock()
        self._devices: dict[str, _Device] = {}
        self._inhibition_replies = []
        self.register_device("gripper0", adapter)

    def register_device(self, device_key, adapter=None, limits=None):
        with self._lock:
            if not isinstance(device_key, str) or not device_key or device_key in self._devices:
                raise ControlError("Device key is empty or already registered")
            self._devices[device_key] = _Device(adapter, limits or ControlLimits())

    def configure_device(self, key, adapter, limits=None):
        """Runtime-selected ROS binding; replacing it invalidates old command generations."""
        with self._lock:
            if key not in self._devices:
                self.register_device(key, adapter, limits)
                self._emit(key, self._devices[key])
                return
            device = self._devices[key]
            if device.adapter is adapter:
                return
            previous = device.adapter
            self._invalidate(key, device, "ROS gripper connection changed")
            device.adapter, device.limits = adapter, limits or ControlLimits()
            device.target, device.feedback_signature = None, None
            if previous is not None and hasattr(previous, "close"):
                previous.close()
            self._emit(key, device)

    def handlers(self, actor_id="gui"):
        # actor_id is supplied by the application, never by a request body.
        return {"control/request": lambda body, reply: self._handle(body, reply, actor_id),
                "control/correction": lambda body, reply: self._handle_correction(body, reply, actor_id)}

    def _device(self, key):
        if key not in self._devices:
            raise ControlError("Unknown gripper")
        device = self._devices[key]
        if device.owner and self.clock() >= device.expires_at:
            self._invalidate(key, device, "command ownership expired")
        if device.adapter is not None and getattr(device.adapter, "is_live", True) and hasattr(device.adapter, "error"):
            if hasattr(device.adapter, "health"):
                health = device.adapter.health()
                problem, temporary = health.get("error"), health.get("temporary") is True
            else:
                problem = device.adapter.error()
                temporary = bool(problem and getattr(device.adapter, "connection_lost", lambda: False)())
            if problem:
                if not temporary:
                    device.fault = problem
                if device.owner:
                    self._invalidate(key, device, problem)
        if device.adapter is not None and device.target and hasattr(device.adapter, "publication"):
            publication = device.adapter.publication() or {}
            if publication.get("command_id") == device.target.get("command_id"):
                outcome = publication.get("outcome")
                if outcome == "published" and device.pending_correction:
                    command, _ = device.pending_correction
                    device.pending_correction = None
                    self._commit_correction(device.correction, command)
                elif outcome == "rejected" and publication.get("not_published") is True:
                    if device.pending_correction and publication.get("expired") is True:
                        _, device.target = device.pending_correction
                        device.pending_correction = None
                        if controller := device.correction["controller"]:
                            controller.invalidate("stale measurement")
                    else:
                        device.target = None
                        if device.correction:
                            self._invalidate(key, device, "correction target was rejected before publication")
        if (device.pending_return is not None and device.adapter is not None
                and device.adapter.inhibition_complete(device.generation)):
            device.owner, device.pending_return = device.pending_return, None
            device.expires_at = self.clock() + 5
            self._emit(key, device)
        return device

    def _available(self, device, actor=None, key=None):
        if device.adapter is None:
            raise ControlError("Gripper adapter is not configured")
        if device.fault:
            raise ControlError(f"Device requires inspection: {device.fault}")
        if device.pending_return is not None:
            raise ControlError("Waiting for ROS gripper inhibition acknowledgement")
        if getattr(device.adapter, "is_live", True):
            if self.context in ("replay", "mock"):
                raise ControlError("Replay cannot publish to a live adapter")
            if not device.limits.verified:
                raise ControlError("Live command limits have not been verified")
            if self.live_authorizer is None or not self.live_authorizer(actor, key):
                raise ControlError("Authenticated live command authorization is not configured")
            if hasattr(device.adapter, "error") and (problem := device.adapter.error()):
                raise ControlError(problem)

    def _owned(self, device, actor, generation):
        if not device.owner or device.owner != actor or type(generation) is not int or generation != device.generation:
            raise ControlError("Command owner or generation does not match")

    def _emit(self, key, device):
        now = int(self.clock() * 1_000_000)
        snapshot = self._snapshot(key, device)
        self.emit("control/state", f"gripper:{key}", snapshot, now, None)
        self.emit("control/mode", f"gripper:{key}", {
            "mode": "gripping" if device.correction else "manual" if device.owner else "stopped",
            "since_t_host_us": device.correction["start_us"] if device.correction else now,
            "device_key": key, "execution_context": self.context,
        }, now, None)

    def _snapshot(self, key, device):
        correction = device.correction
        observed = device.adapter.observation() if device.adapter is not None and hasattr(device.adapter, "observation") else None
        publication = device.adapter.publication() if device.adapter is not None and hasattr(device.adapter, "publication") else None
        return {"device_key": key, "owner": device.owner, "generation": device.generation,
                "remaining_ms": max(0, int((device.expires_at - self.clock()) * 1000)),
                "reserved_by": device.reserved_by, "fault": device.fault,
                "inhibition_pending": (device.pending_return is not None or bool(device.adapter is not None
                    and hasattr(device.adapter, "inhibition_pending") and device.adapter.inhibition_pending())),
                "command_actor": device.pending_return or (correction["return_owner"] if correction else device.owner),
                "adapter": "unconfigured" if device.adapter is None else "live" if getattr(device.adapter, "is_live", True) else "mock",
                "execution_context": self.context, "limits": asdict(device.limits),
                "target": device.target, "observed_position": observed.get("actual_position_raw") if observed else None,
                "publication": publication,
                "correction": None if not correction else {k: v for k, v in correction.items() if k not in ("controller", "slip_events", "handled_onsets")},
                "outcome": "target_is_not_measured_state"}

    def status(self, key=None):
        with self._lock:
            if key is None:
                return {k: self._snapshot(k, self._device(k)) for k in self._devices}
            return self._snapshot(key, self._device(key))

    def claim(self, key, actor, *, ttl_ms=5000):
        ttl = number(ttl_ms, "ttl_ms", 100, 30000) / 1000
        with self._lock:
            device = self._device(key)
            self._available(device, actor, key)
            if (hasattr(device.adapter, "inhibition_pending") and device.adapter.inhibition_pending()):
                raise ControlError("Waiting for ROS gripper inhibition acknowledgement")
            if device.reserved_by not in (None, actor):
                raise ControlError("Gripper is reserved by another run")
            if device.owner not in (None, actor):
                raise ControlError("Gripper already has a command owner")
            if device.owner is None:
                device.generation += 1
            device.owner, device.expires_at = actor, self.clock() + ttl
            self._emit(key, device)
            return self._snapshot(key, device)

    def renew(self, key, actor, generation, ttl_ms=5000):
        ttl = number(ttl_ms, "ttl_ms", 100, 30000) / 1000
        with self._lock:
            device = self._device(key)
            owner = device.owner if device.correction and device.correction["return_owner"] == actor else actor
            self._owned(device, owner, generation)
            device.expires_at = self.clock() + ttl
            self._emit(key, device)
            return self._snapshot(key, device)

    def release(self, key, actor, generation):
        with self._lock:
            device = self._device(key)
            self._owned(device, actor, generation)
            self._invalidate(key, device, "ownership released")
            return self._snapshot(key, device)

    def _invalidate(self, key, device, reason):
        if device.correction and device.correction.get("controller"):
            device.correction["controller"].disarm()
        device.owner = None
        device.pending_return = None
        device.pending_correction = None
        device.correction = None
        device.expires_at = 0
        device.generation += 1
        if device.adapter is not None and hasattr(device.adapter, "inhibit"):
            device.adapter.inhibit(device.generation)
        device.commands.clear()
        self._emit(key, device)
        self.emit("control/event", f"gripper:{key}", {"event": "invalidated", "reason": reason,
                  "generation": device.generation, "physical_stop_confirmed": False}, int(self.clock() * 1_000_000), None)

    def reserve(self, key, actor):
        with self._lock:
            device = self._device(key)
            if device.reserved_by not in (None, actor) or device.owner not in (None, actor):
                raise ControlError("Gripper is in use")
            device.reserved_by = actor

    def unreserve(self, key, actor, *, confirmed=False):
        with self._lock:
            device = self._device(key)
            if device.reserved_by != actor:
                return
            self._invalidate(key, device, "scenario finished" if confirmed else "scenario state uncertain")
            if confirmed:
                device.reserved_by = None
            else:
                device.fault = "scenario state uncertain"
            self._emit(key, device)

    def recover_reservations(self, expected, *, confirm_mock=True, observed_stopped=False):
        """Clear inspected reservations atomically; never publish a command.

        Mock devices need confirm_mock. Live devices additionally need
        observed_stopped=True, which the caller sets only after fresh non-moving
        gripper observations and the other stop evidence were checked."""
        if confirm_mock is not True or not isinstance(expected, dict) or not expected:
            raise ControlError("Explicit recovery confirmation and expected devices are required")
        with self._lock:
            selected = {}
            for key, identity in expected.items():
                device = self._devices.get(key)
                if (device is None or not isinstance(identity, dict) or device.adapter is None
                        or (getattr(device.adapter, "is_live", True) and observed_stopped is not True)
                        or not isinstance(identity.get("actor"), str) or not identity["actor"]
                        or device.reserved_by != identity["actor"]
                        or type(identity.get("generation")) is not int or device.generation != identity["generation"]
                        or device.owner is not None or device.correction is not None):
                    raise ControlError("Mock recovery state or generation does not match")
                selected[key] = device
            for key, device in selected.items():
                device.fault = device.reserved_by = None
                device.generation += 1
                device.commands.clear()
                self._emit(key, device)
            return {key: self._snapshot(key, device) for key, device in selected.items()}

    def reset(self, key):
        """Clear a mock gripper's fault and reservation; never publish a command."""
        with self._lock:
            device = self._device(key)
            if device.adapter is None or getattr(device.adapter, "is_live", True):
                raise ControlError("Physical gripper reset is not supported yet; only mock adapters can be reset")
            if device.owner is not None or device.correction is not None:
                raise ControlError("Release command ownership and stop correction before reset")
            if device.reserved_by is not None and device.fault is None:
                # A healthy reservation belongs to a running scenario; only a faulted one is cleared here.
                raise ControlError("A running scenario holds this gripper; finish the scenario before reset")
            device.fault = device.reserved_by = None
            device.generation += 1
            device.commands.clear()
            self._emit(key, device)
            return self._snapshot(key, device)

    def begin_equipment_recovery(self, key):
        """Fence publication for an operator-confirmed recovery; never open the gripper."""
        with self._lock:
            device = self._device(key)
            self._invalidate(key, device, "operator requested equipment recovery")
            return device.generation

    def recovery_fence_complete(self, key, generation):
        with self._lock:
            device = self._devices[key]
            if device.generation != generation:
                return False
            adapter = device.adapter
            if adapter is None or not getattr(adapter, "is_live", True):
                return True
            check = getattr(adapter, "recovery_inhibition_complete", None)
            if check is None:
                check = getattr(adapter, "inhibition_complete", None)
            return bool(check and check(generation))

    def finish_equipment_recovery(self, key, generation, *, expected_reservation, observed_stopped=False):
        """Clear inspected bookkeeping only after fencing and fresh physical stop evidence."""
        with self._lock:
            device = self._devices[key]
            if (device.generation != generation or device.reserved_by != expected_reservation
                    or device.owner is not None or device.correction is not None or device.pending_return is not None
                    or not self.recovery_fence_complete(key, generation)):
                raise ControlError("Gripper state changed during equipment recovery")
            if device.adapter is None:
                raise ControlError("Connect the gripper driver before recovery can complete")
            if getattr(device.adapter, "is_live", True):
                if observed_stopped is not True:
                    raise ControlError("Fresh initialized non-moving gripper observations are required")
                recover = getattr(device.adapter, "recover_after_observed_stop", None)
                if recover is not None:
                    recover(generation)
            device.fault = device.reserved_by = None
            device.target = None
            device.generation += 1
            device.commands.clear()
            self._emit(key, device)
            return self._snapshot(key, device)

    def move(self, key, actor, generation, *, position, force, command_id, expires_at=None):
        if not isinstance(command_id, str) or not 0 < len(command_id) <= 128:
            raise ControlError("A bounded command_id is required")
        with self._lock:
            device = self._device(key)
            self._owned(device, actor, generation)
            authority = device.correction["return_owner"] if device.correction else actor
            self._available(device, authority, key)
            now = self.clock()
            deadline = device.expires_at if expires_at is None else number(expires_at, "expires_at", 0, 1e15)
            if now >= device.expires_at or deadline > device.expires_at:
                raise ControlError("Command is expired or exceeds the ownership lease")
            if now >= deadline:
                raise _CommandExpired("Command is expired or exceeds the ownership lease")
            integer(position, "position", device.limits.min_position, device.limits.max_position)
            integer(force, "force", device.limits.min_force, device.limits.max_force)
            if device.correction:
                correction = device.correction
                integer(position, "correction position",
                        correction["anchor_position"] - correction["max_close_delta"],
                        correction["anchor_position"])
            identity = (generation, position, force)
            if command_id in device.commands:
                original, result = device.commands[command_id]
                if original != identity:
                    raise ControlError("command_id has different contents")
                return dict(result)
            if hasattr(device.adapter, "pending") and device.adapter.pending():
                raise ControlError("Wait for the previous gripper publication result")
            if len(device.commands) >= 256:
                raise ControlError("Command history is full; start a new ownership generation")
            command = {"device_key": key, "command_id": command_id, "owner": actor,
                       "generation": generation, "position": position, "force": force,
                       "expires_at": deadline, "execution_context": self.context}
            try:
                result = dict(device.adapter.publish(command))
            except AdapterUnavailable as exc:
                raise ControlError(str(exc)) from exc
            except Exception as exc:
                device.fault = f"publication uncertain: {type(exc).__name__}"
                self._invalidate(key, device, device.fault)
                raise ControlError(device.fault) from exc
            result.update(command_id=command_id, generation=generation, physical_completion=False)
            device.target = {"position": position, "force": force, "command_id": command_id}
            device.commands[command_id] = (identity, result)
            self._emit(key, device)
            self.emit("gripper/command", f"gripper:{key}", {**command, **result}, int(now * 1_000_000), None)
            return dict(result)

    def start_correction(self, key, actor, generation, body):
        with self._lock:
            device = self._device(key)
            self._owned(device, actor, generation)
            self._available(device, actor, key)
            if hasattr(device.adapter, "pending") and device.adapter.pending():
                raise ControlError("Wait for the previous gripper publication result")
            source = body.get("source")
            if not isinstance(source, str) or not source.startswith("sensor:"):
                raise ControlError("A sensor source is required")
            readiness = self.source_ready(source) if self.source_ready is not None else False
            if not readiness or isinstance(readiness, dict) and readiness.get("ready") is not True:
                raise CorrectionInputNotReady(
                    readiness.get("detail") if isinstance(readiness, dict) and readiness.get("detail")
                    else "Sensor input and correction assignment are not ready")
            boundary = readiness if isinstance(readiness, dict) else {}
            policy = body.get("policy", "bounded_step")
            if policy not in ("bounded_step", "hold_motion"):
                raise ControlError("Unknown correction policy")
            if policy == "hold_motion" and boundary.get("input_format") not in (None, "motion"):
                raise ControlError("Hold Motion policy requires a Motion input profile")
            if policy == "bounded_step" and boundary.get("input_format") == "motion":
                raise ControlError("Motion input requires the explicit hold_motion policy")
            start_seq = boundary.get("device_seq" if policy == "hold_motion" else "seq")
            if type(start_seq) is not int:
                start_seq = -1
            anchor = integer(body.get("anchor_position"), "anchor_position", device.limits.min_position, device.limits.max_position)
            if getattr(device.adapter, "is_live", True):
                observed = device.adapter.observation() if hasattr(device.adapter, "observation") else None
                if (not observed or observed.get("grip_state") not in (1, 2)
                        or abs(observed["actual_position_raw"] - anchor) > 3):
                    raise ControlError("Confirm the actual gripper position before starting correction")
            force = integer(body.get("force"), "force", device.limits.min_force, device.limits.max_force)
            max_delta = integer(body.get("max_close_delta", 16), "max_close_delta", 0, anchor - device.limits.min_position)
            step = integer(body.get("step", 1), "step", 1, 1000)
            now = self.clock()
            max_runtime_ms = number(body.get("max_runtime_ms", 300000), "max_runtime_ms", 100, 3600000)
            lease_mode = "caller" if actor.startswith("scenario:") else "sensor"
            controller = None
            if policy == "hold_motion":
                settings = HoldPolicySettings(**body.get("settings", {}))
                if lease_mode == "caller" and settings.max_sensor_sample_age_sec > 0.2:
                    settings = replace(settings, max_sensor_sample_age_sec=0.2)
                controller = FeedbackController(settings)
                controller.arm(HoldCycle(anchor, force, max_delta), now)
            # Handoff is serialized with publication. Old generation can never publish.
            device.generation += 1
            if hasattr(device.adapter, "inhibit"):
                device.adapter.inhibit(device.generation)
            device.owner = f"correction:{key}"
            device.commands.clear()
            if lease_mode == "sensor":
                device.expires_at = now + .75
            device.correction = {"source": source, "policy": policy, "return_owner": actor,
                                 "anchor_position": anchor, "position": anchor, "force": force,
                                 "max_close_delta": max_delta, "step": step, "last_seq": -1,
                                 "slip_events": {}, "handled_onsets": [],
                                 "start_us": int(now * 1_000_000),
                                 "start_seq": start_seq,
                                 "connection_generation": boundary.get("connection_generation"),
                                 "lease_mode": lease_mode, "stop_at": now + max_runtime_ms / 1000,
                                 "controller": controller}
            if controller is not None:
                device.correction["slip_trigger_score"] = controller.settings.slip_trigger_score
            self._emit(key, device)
            return self._snapshot(key, device)

    def stop_correction(self, key, actor, generation):
        with self._lock:
            device = self._device(key)
            correction = device.correction
            if not correction or correction["return_owner"] != actor or generation != device.generation:
                raise ControlError("Correction return owner or generation does not match")
            if correction.get("controller"):
                correction["controller"].disarm()
            device.correction = None
            device.pending_correction = None
            device.generation += 1
            if hasattr(device.adapter, "inhibit"):
                device.adapter.inhibit(device.generation)
            device.pending_return = actor if hasattr(device.adapter, "inhibition_complete") else None
            device.owner = f"stopping:{key}" if device.pending_return is not None else actor
            device.commands.clear()
            device.expires_at = self.clock() + 5
            self._emit(key, device)
            return self._snapshot(key, self._device(key))

    def invalidate_source(self, source, reason="sensor source invalidated"):
        with self._lock:
            for key, device in self._devices.items():
                if device.correction and device.correction["source"] == source:
                    self._invalidate(key, device, reason)

    def inhibit_actor(self, actor, reason="scenario stop requested"):
        with self._lock:
            for key, device in self._devices.items():
                if (device.owner == actor or device.reserved_by == actor
                        or device.correction and device.correction["return_owner"] == actor):
                    self._invalidate(key, device, reason)

    def reconfigure_source(self, source, apply, reason="sensor configuration changed"):
        """Commit a source change and revoke its grants under the same lock.

        The trusted callback must validate/persist atomically before publishing
        the new configuration. If it raises, existing control state is retained.
        This serializes source readiness checks with profile replacement.
        """
        return self.reconfigure_sources((source,), apply, reason)

    def reconfigure_sources(self, sources, apply, reason="sensor configuration changed"):
        """Commit a workspace change and revoke all affected sensor grants atomically."""
        with self._lock:
            result = apply()
            for source in sources:
                self.invalidate_source(source, reason)
            return result

    def on_detection(self, message):
        payload = message.get("payload", {})
        if message.get("execution_context", payload.get("execution_context", self.context)) != self.context:
            return
        source, seq = payload.get("src_source"), payload.get("src_seq")
        measured = payload.get("t_host_us", message.get("t_host_us"))
        if type(seq) is not int or type(measured) is not int:
            return
        with self._lock:
            for key in self._devices:
                device = self._device(key)
                c = device.correction
                if not c or c["source"] != source or c["policy"] != "bounded_step":
                    continue
                age = int(self.clock() * 1_000_000) - measured
                generation = payload.get("connection_generation", message.get("connection_generation"))
                if c["connection_generation"] is not None and generation != c["connection_generation"]:
                    continue
                if measured <= c["start_us"] or not 0 <= age <= 200_000 or seq <= max(c["last_seq"], c["start_seq"]):
                    continue
                source_time_us = payload.get("source_time_us")
                if source_time_us is not None and (type(source_time_us) is not int or source_time_us <= c["start_us"]
                        or not 0 <= int(self.clock() * 1_000_000) - source_time_us <= 200_000):
                    continue
                if payload.get("state") in ("normal", "suspect", "slip"):
                    self._refresh_correction(device)
                tip = str(payload.get("tip", ""))
                if payload.get("state") == "normal":
                    c["slip_events"].pop(tip, None)
                    if device.pending_correction:
                        pending, _ = device.pending_correction
                        if isinstance(pending, _StepCorrection) and pending.tip == tip:
                            pending.active = False
                if payload.get("actionable") is not True or payload.get("state") != "slip":
                    continue
                if device.pending_correction or hasattr(device.adapter, "pending") and device.adapter.pending():
                    continue
                onset = payload.get("onset_src_seq")
                event = [payload.get("onset_src_source", source), onset] if type(onset) is int else "active"
                if c["slip_events"].get(tip) == event or type(onset) is int and event in c["handled_onsets"]:
                    continue  # one bounded step per confirmed onset; re-evaluate until a new episode
                target = max(c["anchor_position"] - c["max_close_delta"], c["position"] - c["step"])
                if target == c["position"]:
                    continue
                try:
                    evidence_time = min(measured, source_time_us) if source_time_us is not None else measured
                    command = _StepCorrection(target, seq, tip, event)
                    self._publish_correction(key, device, command, c["force"],
                                             f"correction:{device.generation}:{source}:{seq}", evidence_time / 1e6 + .2)
                except _CommandExpired:
                    continue
                except ControlError as exc:
                    if device.correction:
                        self._invalidate(key, device, f"correction command rejected: {exc}")

    def on_motion(self, source, sample, **_metadata):
        if _metadata.get("execution_context", self.context) != self.context:
            return
        with self._lock:
            for key in self._devices:
                device = self._device(key)
                c = device.correction
                if not c or c["source"] != source or c["policy"] != "hold_motion":
                    continue
                if c["connection_generation"] is not None and _metadata.get("connection_generation") != c["connection_generation"]:
                    continue
                after_boundary = c["start_seq"] < 0 or 0 < ((sample.seq - c["start_seq"]) & 0xFFFFFFFF) < 0x80000000
                if not after_boundary or sample.received * 1_000_000 <= c["start_us"]:
                    continue
                controller = c["controller"]
                try:
                    now = self.clock()
                    managed = c["lease_mode"] == "caller"
                    if (managed and controller.latest is not None
                            and controller.latest.age(now) > controller.settings.max_sensor_sample_age_sec):
                        controller.invalidate("stale measurement")
                    controller.ingest(sample, now)
                    if not controller.bad_reason:
                        self._refresh_correction(device)
                    if device.pending_correction or hasattr(device.adapter, "pending") and device.adapter.pending():
                        continue
                    command = controller.propose(self.clock())
                    if command:
                        measured = min(controller.latest.received, controller.latest.source_time)
                        self._publish_correction(key, device, command, command.force,
                                                 f"motion:{device.generation}:{source}:{command.source_seq}",
                                                 measured + controller.settings.max_sensor_sample_age_sec)
                except _CommandExpired:
                    controller.invalidate("stale measurement")
                except Exception as exc:
                    self._invalidate(key, device, f"correction failed: {type(exc).__name__}")

    def _publish_correction(self, key, device, command, force, command_id, evidence_deadline):
        correction = device.correction
        prior_target = device.target
        deadline = min(device.expires_at, evidence_deadline) if correction["lease_mode"] == "caller" else None
        result = self.move(key, device.owner, device.generation, position=command.position,
                           force=force, expires_at=deadline, command_id=command_id)
        if deadline is not None and result.get("outcome") == "queued":
            device.pending_correction = (command, prior_target)
        else:
            self._commit_correction(correction, command)
        self._emit(key, device)

    def _commit_correction(self, correction, command):
        if isinstance(command, GripCommand):
            correction["controller"].commit(command, self.clock())
        else:
            if command.active:
                correction["slip_events"][command.tip] = command.event
            if isinstance(command.event, list):
                correction["handled_onsets"].append(command.event)
        correction["position"], correction["last_seq"] = command.position, command.source_seq

    def _refresh_correction(self, device):
        correction = device.correction
        if correction["lease_mode"] == "sensor":
            device.expires_at = min(self.clock() + .75, correction["stop_at"])

    def renew_actor(self, actor, ttl_ms=5000, *, continuous=False):
        """Authenticated scenario heartbeat renews only its existing grants."""
        with self._lock:
            for key in self._devices:
                device = self._device(key)
                if device.owner == actor or device.correction and device.correction["return_owner"] == actor:
                    self.renew(key, actor, device.generation, ttl_ms)
                    # Only ApplicationRuns requests this for an authenticated,
                    # continuously heartbeating Hold. Finite duration is still
                    # enforced by the scenario. Expired/faulted
                    # grants have already been invalidated by _device/renew.
                    if (continuous and device.correction and device.reserved_by == actor
                            and device.correction["lease_mode"] == "caller"):
                        device.correction["stop_at"] = self.clock() + 300

    def tick(self):
        with self._lock:
            for key in self._devices:
                device = self._device(key)  # expiration is independent of sensor arrival
                if device.adapter is not None and hasattr(device.adapter, "observation"):
                    observed = device.adapter.observation() or {}
                    publication = device.adapter.publication() or {}
                    signature = (observed.get("actual_position_raw"), publication.get("command_id"), publication.get("outcome"))
                    if signature != device.feedback_signature:
                        device.feedback_signature = signature
                        self._emit(key, device)
                correction = device.correction
                if correction and self.clock() >= correction["stop_at"]:
                    self._invalidate(key, device, "correction runtime limit reached")
                    continue
                if correction and correction.get("controller"):
                    try:
                        correction["controller"].propose(self.clock())
                    except Exception as exc:
                        self._invalidate(key, device, f"correction input expired: {type(exc).__name__}")
            self._settle_inhibition_replies()

    def _reply_after_inhibition(self, key, result, reply, detail):
        """Keep the original request until the exact adapter/generation fence is acknowledged."""
        with self._lock:
            device = self._devices[key]
            adapter, generation = device.adapter, result["generation"]
            if device.generation != generation:
                return reply("rejected", "Control generation changed before command inhibition was confirmed", result)
            if adapter is None or not hasattr(adapter, "inhibition_complete") or adapter.inhibition_complete(generation):
                return self._complete_inhibition_reply(key, adapter, generation, reply, detail)
            self._inhibition_replies.append((key, adapter, generation, self.clock() + 3, reply, detail))
            reply("accepted", "Waiting for previous command inhibition; physical stop is not confirmed", result)

    def _complete_inhibition_reply(self, key, adapter, generation, reply, detail):
        device = self._device(key)  # Materialize a pending correction return after the ACK arrived.
        result = self._snapshot(key, device)
        if device.adapter is not adapter or device.generation != generation or device.fault:
            return reply("rejected", "Control state changed before inhibition completion", result)
        return reply("applied", detail, result)

    def _settle_inhibition_replies(self):
        pending, self._inhibition_replies = self._inhibition_replies, []
        for key, adapter, generation, deadline, reply, detail in pending:
            device = self._devices[key]
            result = self._snapshot(key, device)
            if device.adapter is not adapter or device.generation != generation:
                reply("rejected", "Control connection or generation changed before inhibition was confirmed", result)
            elif device.fault:
                reply("rejected", f"Command inhibition failed: {device.fault}", result)
            elif adapter.inhibition_complete(generation):
                self._complete_inhibition_reply(key, adapter, generation, reply, detail)
            elif self.clock() >= deadline:
                reply("rejected", "Previous command inhibition was not confirmed before timeout", result)
            else:
                self._inhibition_replies.append((key, adapter, generation, deadline, reply, detail))

    def close(self):
        with self._lock:
            for key, device in self._devices.items():
                self._invalidate(key, device, "backend shutdown")
            self._settle_inhibition_replies()

    def _handle(self, body, reply, actor):
        try:
            key, action = body.get("device_key", "gripper0"), body.get("action", "status")
            generation = body.get("generation")
            if action == "status":
                result = self.status(body.get("device_key"))
            elif action == "claim":
                result = self.claim(key, actor, ttl_ms=body.get("ttl_ms", 5000))
            elif action == "renew":
                result = self.renew(key, actor, generation, body.get("ttl_ms", 5000))
            elif action in ("release", "inhibit"):
                result = self.release(key, actor, generation)
                return self._reply_after_inhibition(key, result, reply,
                    "Previous commands inhibited; ownership released; physical stop is not confirmed")
            elif action == "reset":
                result = self.reset(key)
            elif action == "move":
                result = self.move(key, actor, generation, position=body.get("position"), force=body.get("force"),
                                   command_id=body.get("command_id"), expires_at=body.get("expires_at"))
            else:
                raise ControlError("Unsupported control action")
            reply("applied", "Application operation completed; physical motion is not confirmed", result)
        except (ValueError, TypeError) as exc:
            reply("rejected", str(exc))

    def _handle_correction(self, body, reply, actor):
        try:
            key, action = body.get("device_key", "gripper0"), body.get("action", "status")
            if action == "start":
                result = self.start_correction(key, actor, body.get("generation"), body)
                return self._reply_after_inhibition(key, result, reply,
                    "Previous commands inhibited; correction policy active; physical motion is not confirmed")
            elif action == "stop":
                result = self.stop_correction(key, actor, body.get("generation"))
                return self._reply_after_inhibition(key, result, reply,
                    "Previous commands inhibited; correction ownership returned; physical stop is not confirmed")
            elif action == "status":
                result = self.status(key)
            else:
                raise ControlError("Unsupported correction action")
            reply("applied", "Correction state observed", result)
        except (ValueError, TypeError) as exc:
            reply("rejected", str(exc))
