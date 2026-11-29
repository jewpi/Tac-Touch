"""Bounded Nova2 recovery, independent of the observer and gripper executor.

No ROS imports are needed for the state machine or its fake-service tests.
"""
from __future__ import annotations

import copy
import re
import threading
import time

from .config import ROS_NAME, revision

SERVICES = ("Stop", "RobotMode", "ClearError", "PowerOn", "EnableRobot")
TOTAL_SECONDS = 30.0
CALL_SECONDS = 3.0
MAX_JOBS = 128
JOB_ID = re.compile(r"[A-Za-z0-9_-]{1,96}")


def valid_gid(value):
    return (isinstance(value, str) and 32 <= len(value) <= 128 and len(value) % 2 == 0
            and all(c in "0123456789abcdef" for c in value) and any(c != "0" for c in value))


def valid_route(route):
    return (isinstance(route, dict)
            and set(route) == {"namespace", "node_name", "node_namespace", "state_gid"}
            and isinstance(route["namespace"], str) and len(route["namespace"]) <= 256
            and ROS_NAME.fullmatch(route["namespace"]) is not None
            and isinstance(route["node_name"], str) and re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]{0,255}", route["node_name"]) is not None
            and isinstance(route["node_namespace"], str) and len(route["node_namespace"]) <= 256
            and (route["node_namespace"] == "/" or ROS_NAME.fullmatch(route["node_namespace"]) is not None)
            and valid_gid(route["state_gid"]))


def valid_binding(binding):
    return (isinstance(binding, dict)
            and set(binding) == {"generation", "config_revision", "arm_id", "route"}
            and type(binding["generation"]) is int and binding["generation"] >= 0
            and isinstance(binding["config_revision"], str)
            and re.fullmatch(r"[0-9a-f]{64}", binding["config_revision"]) is not None
            and isinstance(binding["arm_id"], str) and re.fullmatch(r"[A-Za-z0-9_-]{1,64}", binding["arm_id"]) is not None
            and valid_route(binding["route"]))


def initial_status():
    return {"state": "running", "phase": "queued", "detail": "", "actions": [], "robot_mode": None,
            "worker_stopped": False,
            "stop_evidence": {"requested": False, "acknowledged": False, "observed_stopped": False,
                              "observation_ref": None, "error": None}}


def failed_status(detail):
    status = initial_status()
    status.update(state="failed", phase="failed", detail=detail)
    status["stop_evidence"]["error"] = detail
    return status


def robot_mode(response):
    """The local V4 driver returns '{5}'; also accept its full TCP envelope."""
    text = getattr(response, "robot_return", None)
    if not isinstance(text, str) or len(text) > 256:
        raise ValueError("Malformed RobotMode response")
    match = re.fullmatch(r"\s*(?:0\s*,\s*)?\{\s*([0-9]{1,2})\s*\}(?:\s*,\s*RobotMode\(\)\s*;)?\s*", text)
    if match is None:
        raise ValueError("Malformed RobotMode response")
    return int(match[1])


class RecoveryCancelled(ValueError):
    pass


class RecoveryCancellation:
    """Serialize cancellation receipt with dispatch of each asynchronous call."""
    def __init__(self):
        self.lock = threading.RLock()
        self.event = threading.Event()

    def is_set(self):
        return self.event.is_set()

    def cancel(self):
        with self.lock:
            self.event.set()

    def dispatch(self, callback):
        with self.lock:
            if self.is_set():
                raise RecoveryCancelled("Arm recovery was cancelled")
            return callback()


def call_service(client, request, executor, timeout, check, cancellation, *, clock=time.monotonic):
    """Await an issued call until its original deadline, even after cancellation."""
    until, future = clock() + timeout, None
    try:
        while not client.service_is_ready():
            check()
            if clock() >= until:
                raise TimeoutError("Arm recovery service unavailable")
            executor.spin_once(timeout_sec=max(0, min(.02, until - clock())))

        def dispatch():
            check()
            if clock() >= until:
                raise TimeoutError("Arm recovery service timeout")
            return client.call_async(request)

        future = cancellation.dispatch(dispatch)
        blocked = None
        while not future.done():
            try:
                check()
            except Exception as exc:
                # ROS services have no remote cancellation. Retain the original
                # wait budget after cancellation or a changed route as well.
                blocked = blocked or exc
            if clock() >= until:
                raise TimeoutError("Arm recovery service timeout")
            executor.spin_once(timeout_sec=max(0, min(.02, until - clock())))
        if blocked is not None:
            raise blocked
        check()
        if clock() >= until:
            raise TimeoutError("Arm recovery service timeout")
        return future.result()
    finally:
        if future is not None and not future.done():
            client.remove_pending_request(future)
            future.cancel()


class RecoverySequence:
    """One attempt, no movement, no retries of writes and no automatic resume."""
    def __init__(self, call, route_matches, cancelled, update, *, clock=time.monotonic, sleep=time.sleep):
        self.call, self.route_matches, self.cancelled, self.update = call, route_matches, cancelled, update
        self.clock, self.sleep = clock, sleep
        self.status = initial_status()
        self.deadline = 0.0

    def _publish(self, **values):
        self.status.update(values)
        self.update(copy.deepcopy(self.status))

    def _check(self):
        if self.cancelled():
            raise RecoveryCancelled("Arm recovery was cancelled")
        if self.clock() >= self.deadline:
            raise TimeoutError("Arm recovery exceeded its 30 second deadline")
        if not self.route_matches():
            raise ValueError("Arm recovery provider or endpoint changed")

    def _call(self, name, *, deadline=None):
        self._check()
        if name != "RobotMode":
            self.status["actions"].append(name)
            if name == "Stop":
                self.status["stop_evidence"]["requested"] = True
        self._publish(phase=name)
        until = min(self.deadline, self.deadline if deadline is None else deadline)
        if self.clock() >= until:
            raise TimeoutError("Arm recovery state transition timed out")
        result = self.call(name, min(CALL_SECONDS, until - self.clock()), self._check)
        self._check()
        if self.clock() >= until:
            raise TimeoutError("Arm recovery state transition timed out")
        if result is None or type(getattr(result, "res", None)) is not int or result.res != 0:
            raise ValueError(name + " service failed")
        if name == "Stop":
            self.status["stop_evidence"]["acknowledged"] = True
            self._publish()
        return result

    def _mode(self, *, deadline=None):
        mode = robot_mode(self._call("RobotMode", deadline=deadline))
        self._publish(robot_mode=mode)
        return mode

    def _pause(self, *, deadline=None):
        until = min(self.deadline, self.clock() + .1, self.deadline if deadline is None else deadline)
        while self.clock() < until:
            self._check()
            self.sleep(min(.02, until - self.clock()))

    def _wait_change(self, old, seconds, allowed):
        until = min(self.deadline, self.clock() + seconds)
        while True:
            mode = self._mode(deadline=until)
            if mode not in allowed:
                raise ValueError("Arm recovery requires on-site attention (RobotMode " + str(mode) + ")")
            if mode != old and mode != 1:
                return mode
            if self.clock() >= until:
                raise TimeoutError("Arm recovery state transition timed out")
            self._pause(deadline=until)

    def run(self, *, deadline=None):
        self.deadline = min(self.clock() + TOTAL_SECONDS, deadline) if deadline is not None else self.clock() + TOTAL_SECONDS
        try:
            self._call("Stop")
            mode = self._mode()
            if mode == 9:
                self._call("ClearError")
                mode = self._wait_change(9, 3, {3, 4, 5, 9})
            if mode == 3:
                self._call("PowerOn")
                mode = self._wait_change(3, 15, {1, 3, 4, 5})
            if mode == 4:
                self._call("EnableRobot")
                mode = self._wait_change(4, 6, {1, 4, 5})
            if mode != 5:
                raise ValueError("Arm recovery requires on-site attention (RobotMode " + str(mode) + ")")
            stable = 1
            while stable < 3:
                self._publish(phase="verify_idle")
                self._pause()
                if self._mode() != 5:
                    raise ValueError("Arm did not remain enabled and idle")
                stable += 1
            self.status["stop_evidence"].update(observed_stopped=True, observation_ref="RobotMode:5x3")
            self._publish(state="succeeded", phase="completed", detail="Arm enabled and idle was observed")
        except Exception as exc:
            detail = str(exc) if isinstance(exc, (ValueError, TimeoutError)) else "Arm recovery service failed"
            self.status["stop_evidence"]["error"] = detail
            self._publish(state="failed", phase="cancelled" if isinstance(exc, RecoveryCancelled) else "failed", detail=detail)
        return copy.deepcopy(self.status)


class RecoveryInbox:
    """Deduplicate IPC before launching one independent ROS recovery thread."""
    def __init__(self, config, stop):
        self.config, self.stop = config, stop
        self._lock = threading.Lock()
        self._jobs = {}
        self._pending = self._active = self._thread = None
        self._closed = False

    def accept(self, message, *, send):
        if not isinstance(message, dict) or message.get("type") not in ("arm_recovery", "arm_recovery_cancel"):
            return False
        job_id, binding = message.get("job_id"), message.get("binding")
        if not isinstance(job_id, str) or JOB_ID.fullmatch(job_id) is None:
            return True
        with self._lock:
            old = self._jobs.get(job_id)
            if message["type"] == "arm_recovery_cancel":
                if (old is None and valid_binding(binding) and binding["config_revision"] == revision(self.config)
                        and binding["arm_id"] == self.config.get("arm_id")):
                    cancellation = RecoveryCancellation()
                    cancellation.cancel()
                    old = {"binding": copy.deepcopy(binding), "cancellation": cancellation,
                           "status": {**failed_status("Arm recovery was cancelled"), "phase": "cancelled", "worker_stopped": True}}
                    if len(self._jobs) < MAX_JOBS:
                        self._jobs[job_id] = old  # Fence a delayed or repeated start with the same ID.
                if old is not None and binding == old["binding"]:
                    old["cancellation"].cancel()
                    if not old["status"]["worker_stopped"]:
                        old["status"].update(state="running", phase="cancelling", detail="Arm recovery cancellation requested")
                        if self._pending == job_id:
                            self._pending = self._active = None
                            old["status"].update(state="failed", phase="cancelled", worker_stopped=True)
                    send(type="arm_recovery_status", job_id=job_id, binding=binding, status=copy.deepcopy(old["status"]))
                return True
            if old is not None:
                if binding == old["binding"]:
                    send(type="arm_recovery_status", job_id=job_id, binding=binding, status=copy.deepcopy(old["status"]))
                return True
            if len(self._jobs) >= MAX_JOBS:
                send(type="arm_recovery_status", job_id=job_id, binding=binding,
                     status={**failed_status("Arm recovery history is full; reconnect ROS"), "worker_stopped": True})
                return True
            valid = (valid_binding(binding) and binding["config_revision"] == revision(self.config)
                     and binding["arm_id"] == self.config.get("arm_id") and self.config.get("arm_driver") == "nova2")
            status = initial_status() if valid and not self._closed and not self.stop.is_set() and self._active is None else failed_status(
                "Another arm recovery is running" if self._active is not None else "Arm recovery binding is unavailable")
            status["worker_stopped"] = status["state"] != "running"
            self._jobs[job_id] = {"binding": copy.deepcopy(binding), "status": status,
                                  "cancellation": RecoveryCancellation()}
            if status["state"] == "running":
                self._pending = self._active = job_id
            send(type="arm_recovery_status", job_id=job_id, binding=binding, status=copy.deepcopy(status))
        return True

    def launch(self, execute, *, send):
        with self._lock:
            job_id, self._pending = self._pending, None
            if job_id is None:
                return
            job = self._jobs[job_id]

            def update(status):
                with self._lock:
                    job["status"] = copy.deepcopy(status)
                send(type="arm_recovery_status", job_id=job_id, binding=job["binding"], status=status)

            def run():
                try:
                    execute(job["binding"], update, job["cancellation"])
                except Exception:
                    update(failed_status("Arm recovery worker failed"))
                finally:
                    with self._lock:
                        if job["cancellation"].is_set() or self.stop.is_set():
                            job["status"].update(state="failed", phase="cancelled", detail="Arm recovery was cancelled")
                        elif job["status"]["state"] == "running":
                            job["status"].update(state="failed", phase="failed", detail="Arm recovery ended without a result")
                        job["status"]["worker_stopped"] = True
                        self._active = None
                        final = copy.deepcopy(job["status"])
                    send(type="arm_recovery_status", job_id=job_id, binding=job["binding"], status=final)

            self._thread = threading.Thread(target=run, name="arm-recovery", daemon=True)
            self._thread.start()

    def close(self):
        with self._lock:
            self._closed = True
            for job in self._jobs.values():
                job["cancellation"].cancel()
            self.stop.set()
            thread = self._thread
        if thread is not None:
            thread.join(CALL_SECONDS + 1.0)
