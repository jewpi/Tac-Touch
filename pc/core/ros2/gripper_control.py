"""Bounded backend-to-ROS gripper command channel. No ROS or serial imports.

Queued, ROS-published and physically observed outcomes are deliberately separate.
The ROS worker rechecks expiry, generation, configured limits and fresh feedback.
"""
from __future__ import annotations

import copy
import math
import re
import threading
import time

from core.control.service import AdapterUnavailable

CONTROL_DEFAULTS = {"enabled": False, "topic": "/gripper_cmd", "device_key": "gripper0",
                    "min_position": 300, "max_position": 1000, "min_force": 20, "max_force": 100}
COMMAND_LIFETIME = .25
ACK_GRACE = .75


def validate_control(value, driver="ag95"):
    if value is None:
        value = {}
    if not isinstance(value, dict) or set(value) - CONTROL_DEFAULTS.keys():
        raise ValueError("Unknown gripper control setting")
    result = {**CONTROL_DEFAULTS, **value}
    if type(result["enabled"]) is not bool or result["enabled"] and driver != "ag95":
        raise ValueError("Gripper commands require the AG95 preset and explicit control enablement")
    if not isinstance(result["topic"], str) or len(result["topic"]) > 256 or not re.fullmatch(r"(?:/[A-Za-z_][A-Za-z0-9_]*)+", result["topic"]):
        raise ValueError("Invalid gripper command topic")
    if not isinstance(result["device_key"], str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,64}", result["device_key"]):
        raise ValueError("Invalid gripper control device ID")
    for name, low, high in (("min_position", 0, 1000), ("max_position", 0, 1000), ("min_force", 20, 100), ("max_force", 20, 100)):
        if type(result[name]) is not int or not low <= result[name] <= high:
            raise ValueError("Invalid gripper control limit: " + name)
    if result["min_position"] > result["max_position"] or result["min_force"] > result["max_force"]:
        raise ValueError("Gripper control limits are reversed")
    return result


class CommandSender:
    """One pending target, priority generation inhibition, no pipe I/O on the control thread."""
    def __init__(self, send, available, *, clock=time.monotonic):
        self._send, self._available, self._clock = send, available, clock
        self._lock, self._wake = threading.Lock(), threading.Event()
        self._pending = self._outbox = self._thread = None
        self._attempted = None
        self._inhibit = None
        self._confirmed_generation = self._sent_generation = 0
        self._inhibit_deadline = None
        self._closed, self._fault = False, None
        self._last = None

    def _start(self):
        if self._thread is None or not self._thread.is_alive():
            self._thread = threading.Thread(target=self._write, name="gripper-command-writer", daemon=True)
            self._thread.start()
        self._wake.set()

    def submit(self, command):
        problem = self._available()
        if problem:
            if self.snapshot()["fault"]:
                raise ValueError(problem)
            raise AdapterUnavailable(problem)
        now = self._clock()
        message = {"type": "gripper_command", "command_id": command["command_id"],
                   "generation": command["generation"], "position": command["position"], "force": command["force"],
                   "expires_at": min(command["expires_at"], now + COMMAND_LIFETIME)}
        with self._lock:
            if self._fault:
                raise ValueError(self._fault)
            if self._closed:
                raise AdapterUnavailable("Gripper command channel closed")
            if self._pending is not None:
                raise AdapterUnavailable("Wait for the previous gripper publication result")
            self._pending = self._outbox = message
            self._last = {"command_id": message["command_id"], "outcome": "queued", "observed": False}
            self._start()
            return dict(self._last)

    def inhibit(self, generation):
        with self._lock:
            if self._closed:
                return
            if self._pending and self._pending["generation"] < generation:
                self._pending = self._outbox = None
                self._last = {"outcome": "inhibited", "observed": False}
            self._inhibit = max(generation, self._inhibit or 0)
            self._inhibit_deadline = self._clock() + COMMAND_LIFETIME + ACK_GRACE
            self._start()

    def inhibition_complete(self, generation):
        with self._lock:
            required = min(generation, max(self._sent_generation, self._inhibit or 0))
            return not self._fault and self._confirmed_generation >= required

    def recovery_inhibition_complete(self, generation):
        with self._lock:
            return not self._closed and self._confirmed_generation >= generation

    def recover_after_observed_stop(self, generation):
        with self._lock:
            if (self._closed or self._confirmed_generation < generation
                    or self._pending is not None or self._outbox is not None):
                raise ValueError("Previous gripper publication has not been fenced")
            self._fault = None
            self._attempted = None
            self._last = None

    def acknowledge(self, message):
        with self._lock:
            if message.get("type") == "gripper_inhibit_result":
                generation = message.get("generation")
                if type(generation) is int and 0 <= generation <= self._sent_generation:
                    if message.get("outcome") == "inhibited":
                        self._confirmed_generation = max(self._confirmed_generation, generation)
                        self._wake.set()
                    else:
                        self._fault = "ROS gripper inhibition was not confirmed"
                return
            pending = self._pending
            if (message.get("outcome") in ("rejected", "unconfirmed")
                    and message.get("not_published") is not True):
                # A stop may already have cancelled the local pending entry. An uncertain
                # transport/publication result must still prevent ownership from returning.
                self._fault = str(message.get("detail", "ROS publication is unconfirmed"))[:512]
            if not pending or message.get("command_id") != pending["command_id"] or message.get("generation") != pending["generation"]:
                return
            self._pending = None
            self._attempted = None
            outcome = message.get("outcome")
            if outcome not in ("published", "rejected", "unconfirmed"):
                outcome = "unconfirmed"
            self._last = {"command_id": pending["command_id"], "outcome": outcome, "observed": False,
                          "not_published": outcome == "rejected" and message.get("not_published") is True,
                          "detail": str(message.get("detail", ""))[:512]}
            if self._last["not_published"] and message.get("expired") is True:
                self._last["expired"] = True
            if outcome != "published" and not self._last["not_published"]:
                self._fault = str(message.get("detail", "ROS command was rejected"))[:512]

    def _failed(self, message, detail, *, not_published=False, expired=False):
        self.acknowledge({**message, "outcome": "rejected" if not_published else "unconfirmed",
                          "detail": detail, "not_published": not_published, "expired": expired})

    def _write(self):
        while True:
            self._wake.wait()
            with self._lock:
                if self._closed:
                    return
                if self._inhibit is not None:
                    message = {"type": "gripper_inhibit", "generation": self._inhibit}
                    self._sent_generation = self._inhibit
                    self._inhibit = None
                elif self._fault:
                    # An operator recovery must still be able to fence a faulted
                    # channel. Ordinary targets remain blocked until inspected.
                    self._wake.clear()
                    continue
                elif self._confirmed_generation < self._sent_generation:
                    # Keep new commands queued until the worker has fenced all older writes.
                    self._wake.clear()
                    continue
                else:
                    message, self._outbox = self._outbox, None
                if message is None:
                    self._wake.clear()
                    continue
            try:
                if message["type"] == "gripper_command" and self._available():
                    raise AdapterUnavailable("ROS gripper connection is no longer available")
                expired = False
                with self._lock:
                    if message["type"] == "gripper_command" and self._pending is not message:
                        continue
                    if message["type"] == "gripper_command":
                        expired = self._clock() >= message["expires_at"]
                        if not expired:
                            self._attempted = message
                if expired:
                    self._failed(message, "Gripper command expired before dispatch", not_published=True, expired=True)
                    continue
                if not self._send(message):
                    raise ValueError("Could not dispatch the ROS gripper command")
            except AdapterUnavailable as exc:
                self._failed(message, str(exc), not_published=True)
            except Exception as exc:
                if message["type"] == "gripper_inhibit":
                    with self._lock:
                        self._fault = "Could not confirm ROS gripper inhibition"
                else:
                    self._failed(message, str(exc))

    def snapshot(self):
        with self._lock:
            if (self._inhibit_deadline is not None and self._clock() >= self._inhibit_deadline
                    and self._confirmed_generation < max(self._sent_generation, self._inhibit or 0)):
                self._fault = "ROS gripper inhibition acknowledgement timed out"
            if self._pending and self._clock() >= self._pending["expires_at"] + ACK_GRACE:
                if self._attempted is self._pending:
                    self._fault = self._fault or "ROS gripper publication acknowledgement timed out"
                    self._last = {"command_id": self._pending["command_id"], "outcome": "unconfirmed",
                                  "observed": False, "not_published": False}
                else:
                    self._last = {"command_id": self._pending["command_id"], "outcome": "rejected",
                                  "observed": False, "not_published": True, "expired": True,
                                  "detail": "Gripper command expired before dispatch"}
                self._pending = self._outbox = None
            return {"pending": self._pending is not None, "fault": self._fault, "last": copy.deepcopy(self._last),
                    "inhibition_pending": self._confirmed_generation < max(self._sent_generation, self._inhibit or 0),
                    "inhibited_generation": self._confirmed_generation}

    def close(self):
        with self._lock:
            self._closed = True
            self._pending = self._outbox = None
            self._wake.set()


class CommandInbox:
    """The worker's stdin thread accepts messages; only its ROS thread publishes."""
    def __init__(self):
        self.lock = threading.Lock()
        self.pending = None
        self.minimum_generation = 0

    def accept(self, message, send=None):
        if not isinstance(message, dict):
            return []
        generation = message.get("generation")
        if type(generation) is not int or generation < 0:
            return []
        replies = []
        with self.lock:
            if message.get("type") == "gripper_inhibit":
                self.minimum_generation = max(self.minimum_generation, generation)
                replies = []
                if self.pending and self.pending["generation"] < self.minimum_generation:
                    replies.append({"type": "gripper_command_result", "command_id": self.pending.get("command_id"),
                                    "generation": self.pending["generation"], "outcome": "rejected",
                                    "observed": False, "not_published": True,
                                    "detail": "Gripper command generation was inhibited"})
                    self.pending = None
                # The same lock serializes this receipt with publication already in progress.
                replies.append({"type": "gripper_inhibit_result", "generation": self.minimum_generation,
                                "outcome": "inhibited"})
            elif message.get("type") == "gripper_command" and self.pending is None:
                self.pending = dict(message)
            elif message.get("type") == "gripper_command":
                replies = [{"type": "gripper_command_result", "command_id": message.get("command_id"),
                            "generation": generation, "outcome": "rejected", "observed": False,
                            "not_published": True, "detail": "A gripper command is already queued"}]
            else:
                replies = []
        if send is not None:
            for reply in replies:
                send(**reply)
        return replies

    def publish(self, config, feedback, received_at, publisher, string_type, send, *, clock=time.monotonic,
                exclusive=lambda: True, route_matches=None):
        # Inhibition and the final publish check share this lock.
        with self.lock:
            message, self.pending = self.pending, None
            if message is None:
                return
            result = {"type": "gripper_command_result", "command_id": message.get("command_id"),
                      "generation": message.get("generation"), "outcome": "rejected", "observed": False,
                      "not_published": True}
            try:
                required = {"type", "command_id", "generation", "position", "force", "expires_at"}
                if set(message) not in (required, required | {"route_id"}):
                    raise ValueError("Malformed gripper command")
                if not config["enabled"] or publisher is None:
                    raise ValueError("ROS gripper commands are disabled")
                if not isinstance(message["command_id"], str) or not 0 < len(message["command_id"]) <= 128:
                    raise ValueError("Invalid gripper command ID")
                expiry = message["expires_at"]
                if (isinstance(expiry, bool) or not isinstance(expiry, (int, float))
                        or not math.isfinite(expiry) or expiry > clock() + COMMAND_LIFETIME):
                    raise ValueError("Gripper command has an invalid deadline")
                if message["generation"] < self.minimum_generation:
                    raise ValueError("Gripper command generation was inhibited")
                for name, low, high in (("position", config["min_position"], config["max_position"]),
                                        ("force", config["min_force"], config["max_force"])):
                    if type(message[name]) is not int or not low <= message[name] <= high:
                        raise ValueError("Gripper command exceeds the selected limits")
                if (not feedback or not feedback.get("valid") or feedback.get("init_state") != 1
                        or received_at is None or not 0 <= clock() - received_at < 1.5):
                    raise ValueError("Fresh initialized gripper feedback is required")
                if publisher.get_subscription_count() != 1:
                    raise ValueError("Exactly one gripper command subscriber is required")
                if not exclusive():
                    raise ValueError("Another publisher is using the gripper command topic")
                if route_matches is not None and not route_matches(message.get("route_id")):
                    raise ValueError("Gripper state/command endpoint identity changed before publication")
                target = string_type()
                target.data = str(message["position"]) + "," + str(message["force"])
                if clock() >= expiry:
                    result["expired"] = True
                    raise ValueError("Gripper command expired before publication")
                result["not_published"] = False
                publisher.publish(target)
                result["outcome"] = "published"
            except Exception as exc:
                if not result["not_published"]:
                    result["outcome"] = "unconfirmed"
                result["detail"] = str(exc)[:512]
            send(**result)


class RosGripperAdapter:
    is_live = True

    def __init__(self, service, binding):
        self.service, self.binding = service, binding
        self.sender = CommandSender(lambda message: service.send_gripper_command(binding, message),
                                    self.error, clock=service._clock)
        service.register_gripper_sender(binding, self.sender)

    def error(self):
        return self.health()["error"]

    def health(self):
        fault = self.sender.snapshot()["fault"]
        state = self.service.gripper_control_state(self.binding)
        return {"error": fault or (None if state["available"] else state["detail"]),
                "temporary": not fault and not state["available"]}

    def connection_lost(self):
        return self.health()["temporary"]

    def pending(self): return self.sender.snapshot()["pending"]
    def inhibition_pending(self): return self.sender.snapshot()["inhibition_pending"]
    def inhibition_complete(self, generation):
        state = self.sender.snapshot()
        return (not state["fault"] and state["inhibited_generation"] >= generation
                and self.service.gripper_control_binding() == self.binding)
    def recovery_inhibition_complete(self, generation):
        return (self.sender.recovery_inhibition_complete(generation)
                and self.service.gripper_control_binding() == self.binding)
    def recover_after_observed_stop(self, generation):
        observed = self.observation() or {}
        if (not self.recovery_inhibition_complete(generation) or observed.get("init_state") != 1
                or observed.get("grip_state") not in (1, 2, 3)):
            raise ValueError("Fresh initialized non-moving gripper feedback is required")
        self.sender.recover_after_observed_stop(generation)
    def publish(self, command): return self.sender.submit(command)
    def inhibit(self, generation): self.sender.inhibit(generation)
    def observation(self): return self.service.gripper_control_state(self.binding).get("observation")
    def publication(self): return self.sender.snapshot()["last"]
    def close(self): self.sender.close()
