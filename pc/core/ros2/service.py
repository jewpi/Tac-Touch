"""Own the optional ROS worker and expose its status to the application."""

from __future__ import annotations

import copy
import json
import os
import sys
import tempfile
import threading
import time
from pathlib import Path

from core.launcher.processes import ProcessError, ProcessSupervisor

from .config import (
    ENVIRONMENT_KEYS, PRESETS, ROS_NAME, enabled_roles, options, port_identity, revision, selected_roles,
    valid_launch_entry, validate_config, worker_command,
)
from .models import invalid_payload
from .recovery import (
    JOB_ID, MAX_JOBS, SERVICES as RECOVERY_SERVICES, TOTAL_SECONDS, failed_status, initial_status,
    valid_binding, valid_route,
)

CHANNELS = {
    "arm": ("robot/state", "robot"),
    "gripper": ("gripper/state", "gripper"),
}
GRAPH_REQUIRED_KEYS = frozenset({"arm", "gripper", "gripper_service"})
DISCOVERY_LISTS = ("arm_topics", "gripper_joint_topics", "gripper_topics", "gripper_services")
MAX_DISCOVERY_ITEMS = 128  # Bounds discovery well below the Gateway's 256 KiB message buffer.
WORKER = "ros-worker"
STALE_SECONDS = 1.5
READY_SECONDS = 36
STOP_SECONDS = 20  # In-flight recovery call, driver shutdown, reap and rclpy cleanup.


def _device(state="unavailable", detail="", ownership="none"):
    return {"state": state, "detail": detail, "ownership": ownership}


def _discovery(value):
    if not isinstance(value, dict):
        return None
    found = {}
    for key in DISCOVERY_LISTS:
        values = value.get(key)
        if not isinstance(values, list):
            return None
        found[key] = sorted({name for name in values[:MAX_DISCOVERY_ITEMS]
                             if isinstance(name, str) and len(name) <= 256 and ROS_NAME.fullmatch(name)})
    files = value.get("launch_files")
    if not isinstance(files, list):
        return None
    launches = {(item["package"], item["entry"]) for item in files[:MAX_DISCOVERY_ITEMS]
                if isinstance(item, dict) and valid_launch_entry(item.get("package"), item.get("entry"))}
    found["launch_files"] = [{"package": package, "entry": entry} for package, entry in sorted(launches)]
    return found


def _save(path, value):
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    temporary = None
    try:
        with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=path.parent,
                                         prefix=".ros-", delete=False) as stream:
            temporary = Path(stream.name)
            json.dump(value, stream, indent=2, ensure_ascii=False, allow_nan=False)
            stream.write("\n")
        os.replace(temporary, path)
    finally:
        if temporary is not None:
            temporary.unlink(missing_ok=True)


class RosService:
    def __init__(self, data_dir, emit, mode, *, sensor_ports=lambda: (), supervisor=None,
                 command=worker_command, clock=time.monotonic):
        self._path = Path(data_dir) / "ros.json"
        self._emit, self._sensor_ports, self._command, self._clock = emit, sensor_ports, command, clock
        self._sup = supervisor
        self._lock = threading.RLock()
        self._wake = threading.Event()
        self._closed = False
        self._thread = self._child = None
        self._cleanup_reply = None
        self._generation = 0
        self._reservation = None
        self._error = self._ready = None
        self._config = None
        self._discovery = None
        self._graph = {}
        self._owned = set()
        self._devices = {channel: _device() for channel in CHANNELS}
        self._samples = {}
        self._feedback = {}
        self._gripper_senders = {}
        self._pending = {}
        self._observation = None  # newest gripper service observation for run handover (-374)
        self._link_gen = 0  # bumped whenever earlier observations must stop counting
        self._arm_route = None
        self._arm_recovery_route = None
        self._arm_recovery_jobs = {}
        self._gripper_route = None
        self._last_state = None
        self._enabled = mode == "live" and sys.platform == "linux"
        self._shutdown_incomplete = False
        self._phase = "disconnected" if self._enabled else "disabled"
        self._detail = "" if self._enabled else "ROS connections are available in Linux live mode"
        if self._enabled and self._path.exists():
            try:
                if self._path.stat().st_size > 65_536:
                    raise ValueError("ROS configuration exceeds the size limit")
                self._config = validate_config(json.loads(self._path.read_text(encoding="utf-8")))
            except (OSError, ValueError, RecursionError):
                self._phase, self._detail = "error", "Saved ROS settings could not be read"

    def snapshot(self, *, include_config=True):
        with self._lock:
            state = {"phase": self._phase, "detail": self._detail, **copy.deepcopy(self._devices)}
            state["arm_route"] = copy.deepcopy(self._arm_route)
            state["gripper_route"] = copy.deepcopy(self._gripper_route)
            if include_config:
                state["config"] = copy.deepcopy(self._config)
                state["config_revision"] = revision(self._config) if self._config is not None else None
                state["discovery"] = copy.deepcopy(self._discovery)
            return state

    def port_reserved(self, path):
        with self._lock:
            return self._reservation is not None and port_identity(path) == self._reservation

    def arm_recovery_binding(self):
        """Freeze the connected Nova2 provider, state endpoint and ROS settings."""
        with self._lock:
            if (self._closed or not self._enabled or self._phase != "connected" or self._thread is not None
                    or self._child is None or not self._child.alive() or self._error
                    or (self._config or {}).get("arm_driver") != "nova2" or not self._graph.get("arm")
                    or not valid_route(self._arm_recovery_route)):
                raise ValueError("Connect Nova2 and wait for one matching arm recovery service provider")
            return {"generation": self._generation, "config_revision": revision(self._config),
                    "arm_id": self._config["arm_id"], "route": copy.deepcopy(self._arm_recovery_route)}

    def start_arm_recovery(self, job_id, binding):
        """Enqueue once; repeated IDs never issue another recovery command."""
        with self._lock:
            if not isinstance(job_id, str) or JOB_ID.fullmatch(job_id) is None or not valid_binding(binding):
                raise ValueError("Invalid arm recovery job or binding")
            previous = self._arm_recovery_jobs.get(job_id)
            if previous is not None:
                if previous["binding"] != binding:
                    raise ValueError("Arm recovery job target changed")
                return
            if binding != self.arm_recovery_binding():
                raise ValueError("Arm recovery target changed before dispatch")
            if len(self._arm_recovery_jobs) >= MAX_JOBS:
                raise ValueError("Arm recovery history is full; restart the backend")
            if any(not job["status"]["worker_stopped"] for job in self._arm_recovery_jobs.values()):
                raise ValueError("Another arm recovery is running")
            job = {"binding": copy.deepcopy(binding), "status": initial_status(), "started": self._clock(),
                   "child": self._child, "cancel_requested": False, "failure_detail": None}
            self._arm_recovery_jobs[job_id] = job
            try:
                sent = self._child.send({"type": "arm_recovery", "job_id": job_id, "binding": binding})
            except Exception:
                sent = False
            if not sent:
                job["status"] = failed_status("Could not dispatch arm recovery; delivery is unconfirmed")
                raise ValueError(job["status"]["detail"])

    def cancel_arm_recovery(self, job_id, binding):
        """Cancel the original job even after its connection or target changed."""
        with self._lock:
            job = self._arm_recovery_jobs.get(job_id) if isinstance(job_id, str) else None
            if job is None or job["binding"] != binding:
                raise ValueError("Unknown arm recovery job or changed target")
            if job["status"]["worker_stopped"]:
                return
            job["cancel_requested"] = True
            job["status"].update(state="running", phase="cancelling", detail="Arm recovery cancellation requested")
            child = job["child"]
            if not child.alive():
                job["status"].update(state="failed", phase="cancelled", worker_stopped=True,
                                     detail="ROS worker exited during arm recovery")
                return
            if not child.send({"type": "arm_recovery_cancel", "job_id": job_id, "binding": binding}):
                raise ValueError("Arm recovery cancellation delivery is unconfirmed")

    def arm_recovery_status(self, job_id, binding):
        with self._lock:
            job = self._arm_recovery_jobs.get(job_id) if isinstance(job_id, str) else None
            if job is None or job["binding"] != binding:
                raise ValueError("Unknown arm recovery job or changed target")
            if not job["child"].alive() and not job["status"]["worker_stopped"]:
                job["status"].update(state="failed", phase="cancelled", worker_stopped=True,
                                     detail="ROS worker exited during arm recovery")
            try:
                current = self.arm_recovery_binding()
            except ValueError:
                current = None
            if current != binding:
                job["failure_detail"] = "Arm recovery connection, settings or endpoint changed"
            elif job["status"]["state"] == "running" and self._clock() - job["started"] >= TOTAL_SECONDS + 2:
                job["failure_detail"] = "Arm recovery result timed out; verify the equipment"
            if job["failure_detail"] is not None and not job["cancel_requested"]:
                job["status"] = {**job["status"], "state": "failed", "phase": "failed",
                                 "detail": job["failure_detail"]}
            return copy.deepcopy(job["status"])

    def gripper_control_binding(self):
        with self._lock:
            control = (self._config or {}).get("gripper_control") or {}
            if (not control.get("enabled") or self._closed or self._phase != "connected"
                    or self._gripper_route is None
                    or self._thread is not None or self._child is None or not self._child.alive() or self._error):
                return None
            return (*self._gripper_control_identity(), revision(self._gripper_route))

    def _gripper_control_identity(self):
        control = (self._config or {}).get("gripper_control") or {}
        if self._phase != "connected" or not control.get("enabled") or self._closed:
            return None
        return self._generation, revision(self._config), control["device_key"]

    def gripper_control_state(self, binding):
        with self._lock:
            observation = copy.deepcopy(self._feedback.get("gripper"))
            sample = self._samples.get("gripper")
            current = self.gripper_control_binding()
            available = (current is not None and current == binding and observation is not None
                         and observation.get("valid") is True and observation.get("init_state") == 1
                         and sample is not None and 0 <= self._clock() - sample < STALE_SECONDS)
            return {"available": bool(available), "detail": "" if available else "ROS 그리퍼 제어 연결과 최신 초기화 상태를 확인하세요.",
                    "observation": observation if available else None,
                    "config": copy.deepcopy((self._config or {}).get("gripper_control"))}

    def register_gripper_sender(self, binding, sender):
        with self._lock:
            if binding != self.gripper_control_binding():
                raise ValueError("ROS gripper control binding changed")
            for old in self._gripper_senders.values():
                old.close()
            self._gripper_senders = {binding: sender}

    def send_gripper_command(self, binding, message):
        # Pipe writes run only on CommandSender's worker, never the sensor path.
        with self._lock:
            if message.get("type") == "gripper_inhibit":
                if binding[:3] != self._gripper_control_identity() or self._child is None:
                    return False
            elif binding != self.gripper_control_binding():
                from core.control.service import AdapterUnavailable
                raise AdapterUnavailable("ROS gripper endpoint binding changed before dispatch")
            else:
                message = {**message, "route_id": binding[3]}
            child = self._child
        return child.send(message)

    def disconnect_requires_approval(self):
        with self._lock:
            return self._enabled and (bool(self._owned) or self._shutdown_incomplete
                                      or self._phase not in ("connected", "disconnected"))

    def mcp_disconnect_binding(self):
        with self._lock:
            return (
                self._generation, revision(self._config) if self._config is not None else None,
                self._phase, tuple(sorted(self._owned)), self._shutdown_incomplete,
            )

    def run_mcp_disconnect(self, approved, binding, invoke, reply):
        with self._lock:
            if approved and binding != self.mcp_disconnect_binding():
                return reply("rejected", "The ROS disconnect target changed after approval preparation",
                             {"code": "APPROVAL_TARGET_CHANGED"})
            if not approved and self.disconnect_requires_approval():
                return reply("rejected", "Approval is required for this ROS disconnect",
                             {"code": "APPROVAL_REQUIRED"})
            return invoke()

    def _discovery_snapshot(self, source):
        result = {"source": source, "phase": self._phase, "detail": self._detail,
                  "config_revision": revision(self._config) if self._config is not None else None}
        for role in CHANNELS:
            if self._config is not None and self._route(role) is None:
                state = "disabled"
            elif source == "unknown":
                state = "unknown"
            elif role in self._owned:
                state = "app"
            elif self._uncertain_endpoint(role):
                state = "unknown"
            else:
                state = "external" if self._present(role, self._graph) else "missing"
            result[role] = {"status": state}
        return result

    def mcp_discovered_start_binding(self, body):
        with self._lock:
            self._discovered_start_target(body)
            return self.mcp_disconnect_binding()

    def run_mcp_discovered_start(self, body, approved, binding, invoke, reply):
        with self._lock:
            if not approved:
                return reply("rejected", "Operator approval is required to start a ROS driver",
                             {"code": "APPROVAL_REQUIRED"})
            try:
                current = self.mcp_discovered_start_binding(body)
            except ValueError:
                current = None
            if current is None or current != binding:
                return reply("rejected", "The ROS startup target changed after approval preparation",
                             {"code": "APPROVAL_TARGET_CHANGED"})
            return invoke()

    def request(self, body, reply):
        action = body.get("action")
        if action in ("options", "status"):
            result = self.snapshot()
            if action == "options":
                result.update(options())
            return reply("applied", "", result)
        try:
            with self._lock:
                if action == "discover":
                    expected = revision(self._config) if self._config is not None else None
                    if set(body) != {"action", "config_revision"} or body["config_revision"] != expected:
                        raise ValueError("Saved ROS settings changed; discover again")
                    if (self._closed or not self._enabled or self._config is None or not enabled_roles(self._config)
                            or self._thread is not None or self._child is not None):
                        observing = (self._phase == "connected" and self._thread is None and self._graph
                                     and self._child is not None and self._child.alive() and not self._error)
                        return reply("applied", "", self._discovery_snapshot("observer" if observing else "unknown"))
                if self._closed or not self._enabled:
                    raise ValueError("ROS connections are unavailable in this context")
                if self._thread is not None:
                    if action == "disconnect" and self._phase == "error" and self._cleanup_reply is None:
                        self._cleanup_reply = reply
                        return reply("accepted", "", self.snapshot())
                    raise ValueError("A ROS connection operation is in progress")
                if action == "disconnect_observer":
                    if set(body) != {"action"}:
                        raise ValueError("ROS observer disconnect does not accept options")
                    if self.disconnect_requires_approval():
                        raise ValueError("ROS observer disconnect requires a stable connection without app-started drivers")
                    action = "disconnect"
                if action == "save":
                    if self._child is not None:
                        raise ValueError("Disconnect ROS before changing its settings")
                    config = validate_config(body.get("config"))
                    _save(self._path, config)
                    if self._config != config:
                        self._clear_feedback("ROS configuration changed")
                        if self._config is None or any(self._config[key] != config[key] for key in ENVIRONMENT_KEYS):
                            self._discovery = None
                    self._config = config
                    self._phase, self._detail = "disconnected", ""
                    return reply("applied", "", self.snapshot())
                targets = []
                if action == "disconnect":
                    if self._child is None:
                        self._phase, self._detail = "disconnected", ""
                        return reply("applied", "", self.snapshot())
                elif action in ("check", "connect", "discover", "observe_discovered", "start", "start_discovered"):
                    if self._config is None:
                        raise ValueError("Save the ROS settings first")
                    if ("config_revision" in body and body["config_revision"] != revision(self._config)
                            and action in ("check", "connect")):
                        raise ValueError("Saved ROS settings changed; review them before connecting")
                    targets = enabled_roles(self._config)
                    if action == "start_discovered":
                        targets = [self._discovered_start_target(body)]
                    elif action == "observe_discovered":
                        target = self._discovered_role(body)
                        if target not in self._owned and not self._present(target, self._graph):
                            raise ValueError("The selected ROS state endpoint was not observed; discover again")
                        targets = [target]
                    elif action == "start":
                        self._confirm_start(body)
                        if "targets" in body and body["targets"] is None:
                            raise ValueError("Choose one or more distinct enabled ROS roles")
                        targets = selected_roles(self._config, body.get("targets"))
                    elif action == "connect" and not targets:
                        raise ValueError("Enable at least one ROS role before connecting")
                    if self._child is not None and action not in ("start", "start_discovered"):
                        return reply("applied", "", self.snapshot())
                    if action in ("connect", "observe_discovered", "start", "start_discovered"):
                        self._reserve_gripper()
                else:
                    raise ValueError("Unknown ROS request action")

                self._generation += 1
                self._ready = self._error = None
                self._phase = {"check": "checking", "discover": "checking", "connect": "connecting",
                               "observe_discovered": "connecting", "start": "starting", "start_discovered": "starting",
                               "disconnect": "disconnecting"}[action]
                self._detail = ""
                config = copy.deepcopy(self._config)
                self._thread = threading.Thread(target=self._operate,
                    args=(action, config, targets, self._generation, reply), name="ros-operation", daemon=True)
                reply("accepted", "", self.snapshot())
                self._thread.start()
        except (OSError, ValueError) as exc:
            detail = str(exc) if isinstance(exc, ValueError) else "Could not save the ROS settings"
            return reply("rejected", detail, self.snapshot())

    def _discovered_role(self, body):
        target = body.get("target")
        fields = {"action", "config_revision", "target"}
        if body.get("action") == "start_discovered":
            fields.update(("confirm", "confirm_idle"))
        if set(body) != fields or not isinstance(target, str) or target not in CHANNELS:
            raise ValueError("Select one configured ROS driver role")
        if (self._closed or not self._enabled or self._config is None or self._shutdown_incomplete
                or self._thread is not None or self._phase not in ("connected", "disconnected")
                or self._error or not self._graph
                or (self._child is not None and not self._child.alive())):
            raise ValueError("Discover ROS state sources before selecting a driver")
        if body["config_revision"] != revision(self._config):
            raise ValueError("Saved ROS settings changed; discover again")
        if self._route(target) is None:
            raise ValueError("Select an enabled ROS driver role")
        return target

    def _discovered_start_target(self, body):
        target = self._discovered_role(body)
        self._confirm_start(body)
        if self._present(target, self._graph) or self._uncertain_endpoint(target):
            raise ValueError("Select an enabled ROS role with no observed state endpoint and a known graph state")
        return target

    def _confirm_start(self, body):
        if (body.get("confirm") is not True or body.get("confirm_idle") is not True
                or body.get("config_revision") != revision(self._config)):
            raise ValueError("Review the saved settings and confirm both driver startup and idle equipment")
        if self._owned:
            raise ValueError("Disconnect the app-started drivers and select all roles to start together")

    def _reserve_gripper(self):
        if self._config["gripper_driver"] == "disabled":
            return
        identity = port_identity(self._config["gripper_port"])
        if identity is not None and any(port_identity(port) == identity for port in self._sensor_ports()):
            raise ValueError("The gripper adapter is already connected as a sensor collector")
        self._reservation = identity

    def _start(self, action, config, targets, generation):
        argv, env = self._command(config)
        if self._sup is None:
            logs = self._path.parent / "ros-logs"
            logs.mkdir(parents=True, exist_ok=True, mode=0o700)
            self._sup = ProcessSupervisor(Path(tempfile.mkdtemp(prefix="session-", dir=logs)))
        with self._lock:
            if self._closed:
                raise ValueError("ROS service is closing")
        child = self._sup.start(WORKER, argv, Path(__file__).resolve().parents[2], env,
                                lambda _, message: self._message(generation, message))
        with self._lock:
            self._child = child
            if self._closed or not child.send({"type": "configure", "action": action, "config": config,
                                              "targets": targets,
                                              "port_identity": self._reservation}):
                raise ValueError("Could not configure the ROS worker")
        end = self._clock() + READY_SECONDS
        while True:
            with self._lock:
                if self._closed:
                    raise ValueError("ROS service is closing")
                if self._error:
                    raise ValueError(self._error)
                if self._ready is not None:
                    return self._ready
                self._wake.clear()
            if self._clock() >= end or not child.alive():
                raise ValueError("ROS worker did not become ready; check the selected ROS environment")
            self._wake.wait(0.05)

    def _stop(self):
        with self._lock:
            child = self._child
        if child is None:
            return True
        graceful = self._sup.stop(WORKER, STOP_SECONDS)
        clean = graceful is not False and child.returncode in (0, None)
        with self._lock:
            if self._child is child:
                self._child = None
            if self._closed and not clean:
                self._shutdown_incomplete = True
        return clean

    def _operate(self, action, config, targets, generation, reply):
        result = "applied"
        phase, detail, graph, owned, discovered = "disconnected", "", None, [], None
        try:
            with self._lock:
                # Reject previous feedback even when replacing a running observer.
                self._clear_feedback("ROS connection is changing")
            if not self._stop():
                raise ValueError("The ROS process required forced cleanup; verify the equipment before retrying")
            if action != "disconnect":
                worker_action = "check" if action == "discover" else action
                graph, owned, discovered = self._start(worker_action, config, targets, generation)
                if worker_action == "check":
                    if not self._stop():
                        raise ValueError("The ROS graph worker did not stop cleanly")
                    detail = "ROS graph checked"
                else:
                    phase, detail = "connected", "ROS observer connected"
        except (OSError, ValueError, ProcessError) as exc:
            result, phase = "rejected", "error"
            detail = str(exc) if isinstance(exc, ValueError) else "ROS process could not be started or stopped"
            try:
                if not self._stop():
                    detail = "The ROS process required forced cleanup; verify the equipment before retrying"
            except ProcessError:
                detail = "ROS process cleanup failed; verify the equipment before retrying"
        finally:
            with self._lock:
                if result == "applied" and graph is not None:
                    self._owned = set(owned)
                    self._graph_changed(graph)
                    if discovered is not None:
                        self._discovery = discovered
                else:
                    self._clear_feedback(detail or "ROS disconnected")
                if self._child is None:
                    self._reservation = None
                self._phase, self._detail = phase, detail
                self._thread = None
                if action == "discover":
                    state = self._discovery_snapshot("scan" if result == "applied" else "unknown")
                else:
                    state = self.snapshot()
            # A failed graph scan is evidence of an unknown state, never of a missing endpoint.
            if action == "discover":
                reply("applied", "", state)
            else:
                reply(result, "" if result == "applied" else state["detail"], state)

    def _drop_observation(self):
        self._observation = None
        self._link_gen += 1

    def observe(self, source_id):
        """Read the current observation by its ROS feedback identifier."""
        return self._read_observation("source_id", source_id)

    def observe_control(self, device_key):
        """Read grasp evidence for the configured control device."""
        return self._read_observation("device_key", device_key)

    def _read_observation(self, field, key):
        with self._lock:
            obs = self._observation
            if obs is None or self._phase != "connected" or obs[field] != key:
                return None
            return {**obs, "device_key": key}

    def _graph_changed(self, graph):
        if any(graph.get(key) != self._graph.get(key) for key in ("gripper", "gripper_service")):
            self._drop_observation()  # the worker discards its pending query on the same change
        self._graph = graph
        for channel in CHANNELS:
            if self._route(channel) is None:
                self._devices[channel] = _device(detail="ROS role is disabled")
                continue
            present = self._present(channel, graph)
            ownership = "app" if channel in self._owned else "external" if present else "none"
            if not present:
                self._samples.pop(channel, None)
                uncertain = self._uncertain_endpoint(channel)
                detail = ("ROS state service provider could not be resolved" if uncertain
                          else "No matching ROS state source")
                self._queue_invalid(channel, detail)
                self._devices[channel] = _device("unavailable", detail, ownership)
                if uncertain:
                    self._devices[channel]["endpoint_unknown"] = True
            elif self._devices[channel]["ownership"] != ownership or self._devices[channel]["state"] == "unavailable":
                self._devices[channel] = _device("waiting", "Waiting for ROS feedback", ownership)

    def _present(self, channel, graph):
        return graph[channel] or (channel == "gripper" and self._config["gripper_driver"] == "ag95"
                                  and graph["gripper_service"])

    def _uncertain_endpoint(self, channel):
        return (channel == "gripper" and self._graph.get("gripper_service_unknown", False)
                and not self._present(channel, self._graph))

    def _route(self, channel):
        if self._config is None or not isinstance(channel, str) or channel not in CHANNELS:
            return None
        driver = self._config[f"{channel}_driver"]
        if driver == "disabled":
            return None
        topic, prefix = CHANNELS[channel]
        identifier = self._config[f"{channel}_id"]
        return topic, f"{prefix}:{identifier}", "joint_state" if driver == "custom" else PRESETS[channel], identifier

    def _queue_invalid(self, channel, detail):
        route = self._route(channel)
        if route is not None:
            topic, source, model, identifier = route
            payload = invalid_payload(model, detail, device_id=identifier)
            self._pending[topic, source] = {**payload, "transport_state": "unavailable"}

    def _clear_feedback(self, detail):
        self._arm_route = None
        self._arm_recovery_route = None
        self._gripper_route = None
        self._graph, self._owned = {}, set()
        self._samples.clear()
        self._feedback.clear()
        self._drop_observation()
        for channel in CHANNELS:
            self._queue_invalid(channel, detail)
            self._devices[channel] = _device(detail=detail)

    def _message(self, generation, message):
        with self._lock:
            kind = message.get("type")
            if (generation != self._generation or self._closed) and kind != "arm_recovery_status":
                return
            if kind == "arm_recovery_route":
                route = message.get("binding")
                self._arm_recovery_route = copy.deepcopy(route) if valid_route(route) else None
            elif kind == "arm_recovery_status":
                job_id, binding, status = message.get("job_id"), message.get("binding"), message.get("status")
                job = self._arm_recovery_jobs.get(job_id) if isinstance(job_id, str) else None
                if (job is None or job["binding"] != binding or generation != job["binding"]["generation"]
                        or job["status"]["worker_stopped"]
                        or not isinstance(status, dict)
                        or status.get("state") not in ("running", "succeeded", "failed")
                        or type(status.get("worker_stopped")) is not bool
                        or status["worker_stopped"] and status["state"] == "running"
                        or not isinstance(status.get("phase"), str) or len(status["phase"]) > 64
                        or not isinstance(status.get("detail"), str) or len(status["detail"]) > 512
                        or not isinstance(status.get("actions"), list) or len(status["actions"]) > 4
                        or any(action not in RECOVERY_SERVICES or action == "RobotMode" for action in status["actions"])
                        or len(status["actions"]) != len(set(status["actions"]))
                        or status.get("robot_mode") is not None and type(status["robot_mode"]) is not int):
                    return
                evidence = status.get("stop_evidence")
                if (not isinstance(evidence, dict)
                        or any(type(evidence.get(key)) is not bool for key in ("requested", "acknowledged", "observed_stopped"))
                        or evidence.get("error") is not None and not isinstance(evidence["error"], str)
                        or evidence.get("observation_ref") not in (None, "RobotMode:5x3")):
                    return
                if status["state"] == "succeeded" and not (
                        status["robot_mode"] == 5 and status["actions"] and status["actions"][0] == "Stop"
                        and all(evidence[key] for key in ("requested", "acknowledged", "observed_stopped"))
                        and evidence["observation_ref"] == "RobotMode:5x3" and evidence["error"] is None):
                    return
                job["status"] = copy.deepcopy(status)
                if job["cancel_requested"]:
                    stopped = status["worker_stopped"]
                    job["status"].update(state="failed" if stopped else "running",
                                         phase="cancelled" if stopped else "cancelling",
                                         detail="Arm recovery was cancelled" if stopped else "Arm recovery cancellation requested")
                elif job["failure_detail"] is not None:
                    job["status"].update(state="failed", phase="failed", detail=job["failure_detail"])
            elif kind == "gripper_route":
                route = message.get("binding")
                valid_gid = lambda value: isinstance(value, str) and 32 <= len(value) <= 128 and len(value) % 2 == 0 and all(c in "0123456789abcdef" for c in value) and any(c != "0" for c in value)
                valid = (isinstance(route, dict) and set(route) == {"node_name", "node_namespace", "command_gid", "state_gid"}
                         and isinstance(route["node_name"], str) and 0 < len(route["node_name"]) <= 256
                         and isinstance(route["node_namespace"], str) and len(route["node_namespace"]) <= 256
                         and (route["node_namespace"] == "/" or ROS_NAME.fullmatch(route["node_namespace"]))
                         and valid_gid(route["command_gid"])
                         and (route["state_gid"] is None or valid_gid(route["state_gid"])))
                selected = copy.deepcopy(route) if valid else None
                if selected != self._gripper_route:
                    self._gripper_route = selected
                    self._drop_observation()
                    self._samples.pop("gripper", None)
                    self._feedback.pop("gripper", None)
                    self._queue_invalid("gripper", "Gripper state/command endpoint changed")
                    self._devices["gripper"] = _device(detail="Gripper state/command endpoint changed")
            elif kind == "arm_route":
                route = message.get("binding")
                if route is None:
                    self._arm_route = None
                elif (isinstance(route, dict) and set(route) == {"namespace", "node_name", "node_namespace"}
                      and isinstance(route["namespace"], str) and ROS_NAME.fullmatch(route["namespace"])
                      and all(isinstance(route[k], str) and 0 < len(route[k]) <= 256
                              for k in ("node_name", "node_namespace"))):
                    self._arm_route = copy.deepcopy(route)
                else:
                    self._arm_route = None
            elif kind in ("ready", "graph"):
                graph, owned = message.get("graph"), message.get("owned")
                if (not isinstance(graph, dict) or not GRAPH_REQUIRED_KEYS <= graph.keys()
                        or graph.keys() - GRAPH_REQUIRED_KEYS - {"gripper_service_unknown"}
                        or any(type(present) is not bool for present in graph.values())
                        or not isinstance(owned, list) or any(self._route(channel) is None
                                                             for channel in owned)):
                    self._error = "Malformed ROS graph response"
                elif kind == "ready":
                    self._ready = (graph, owned, _discovery(message.get("discovery")))
                elif self._phase == "connected":
                    self._graph_changed(graph)
            elif kind == "error":
                detail = message.get("detail")
                self._error = detail[:512] if isinstance(detail, str) and detail else "ROS worker failed"
            elif kind in ("gripper_command_result", "gripper_inhibit_result"):
                identity = self._gripper_control_identity()
                for binding, sender in self._gripper_senders.items():
                    if binding[:3] == identity:
                        sender.acknowledge(message)
            elif kind == "feedback" and self._phase == "connected":
                channel, payload = message.get("channel"), message.get("payload")
                route = self._route(channel)
                if route is None or not isinstance(payload, dict):
                    return
                topic, source, model, identifier = route
                if (payload.get("model") != model or payload.get("device_id") != identifier
                        or type(payload.get("valid")) is not bool):
                    return
                if not self._present(channel, self._graph):
                    return  # The worker may have buffered a sample before graph removal.
                ownership = self._devices[channel]["ownership"]
                if payload["valid"]:
                    self._samples[channel] = self._clock()
                    self._devices[channel] = _device("receiving", "", ownership)
                else:
                    self._samples.pop(channel, None)
                    if channel == "gripper":
                        self._observation = None  # query failed or timed out
                    self._devices[channel] = _device("unavailable", str(payload.get("detail", ""))[:512], ownership)
                self._feedback[channel] = copy.deepcopy(payload)
                self._pending[topic, source] = {**payload, "transport_state": "receiving" if payload["valid"] else "unavailable"}
            elif kind == "observation" and self._phase == "connected":
                route, reading = self._route("gripper"), message.get("reading")
                if (route is None or self._config["gripper_driver"] != "ag95" or not self._graph.get("gripper_service")
                        or not isinstance(reading, dict)):
                    return
                # Shape is checked by grasp_observation.normalize when used; keep only its fields.
                self._observation = {
                    **{key: reading.get(key) for key in ("schema_version", "valid", "init_state", "grip_state",
                                                         "actual_position", "target_position", "force_percent")},
                    "source_id": route[3], "device_key": self._config["gripper_control"]["device_key"],
                    "link_gen": self._link_gen,
                    **{key: message.get(key) for key in ("obs_seq", "requested_mono_s", "received_mono_s")}}
            self._wake.set()

    def _lost(self):
        clean = False
        try:
            clean = self._stop()
        except ProcessError:
            with self._lock:
                self._detail = "ROS process cleanup failed; verify the equipment before retrying"
        finally:
            with self._lock:
                if self._child is None:
                    self._reservation = None
                reply, self._cleanup_reply = self._cleanup_reply, None
                if reply is not None and clean:
                    self._phase, self._detail = "disconnected", ""
                self._thread = None
                state = self.snapshot()
            if reply is not None:
                reply("applied" if clean else "rejected", "" if clean else state["detail"], state)

    def poll(self):
        with self._lock:
            if self._closed:
                return
            if (self._child is not None and self._thread is None
                    and (self._error or not self._child.alive())):
                self._generation += 1
                self._phase, self._detail = "error", self._error or "ROS worker exited"
                self._clear_feedback(self._detail)
                self._thread = threading.Thread(target=self._lost, name="ros-cleanup", daemon=True)
                self._thread.start()
            now = self._clock()
            for channel, sample in list(self._samples.items()):
                if now - sample >= STALE_SECONDS:
                    del self._samples[channel]
                    detail = "ROS feedback timed out"
                    self._devices[channel] = _device("stale", detail, self._devices[channel]["ownership"])
                    self._queue_invalid(channel, detail)
            pending, self._pending = self._pending, {}
            state = self.snapshot(include_config=False)
            changed = state != self._last_state
            self._last_state = state
        if changed:
            self._emit("ros/state", "core", state)
        for (topic, source), payload in pending.items():
            self._emit(topic, source, payload)

    def close(self):
        with self._lock:
            if self._closed:
                return
            self._closed = True
            for sender in self._gripper_senders.values():
                sender.close()
            self._wake.set()
            thread = self._thread
        if thread is not None:
            thread.join(STOP_SECONDS + 2)
        self._stop()
        with self._lock:
            if self._shutdown_incomplete:
                raise ProcessError("ROS shutdown required forced cleanup or ended with an error")
