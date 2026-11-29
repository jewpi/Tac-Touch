"""ROS process entry point. The parent owns this process and its children."""

from __future__ import annotations

import json
import hashlib
import os
import re
import signal
import stat
import subprocess
import sys
import threading
import time
from contextlib import ExitStack
from pathlib import Path

from .config import (
    DRIVER_STOP_FAILED, DRIVER_STOP_SECONDS, checked_port, revision, validate_config, validate_launch, valid_launch_entry,
)
from .models import arm_payload, gripper_payload, invalid_payload, joint_state_payload, parse_gripper_reading
from .gripper_control import CommandInbox
from .recovery import RecoveryInbox, RecoverySequence, SERVICES as RECOVERY_SERVICES, TOTAL_SECONDS, call_service

JOINT_TYPE = "sensor_msgs/msg/JointState"
GRIPPER_TYPE = "std_msgs/msg/String"
SERVICE_TYPE = "std_srvs/srv/Trigger"
GRAPH_WAIT = 2.0
DRIVER_WAIT = 15.0
QUERY_PERIOD = 0.1  # -329 needs 3 observations within 300ms; AG-160-95 alone replied in 14-18ms (11/12), load untested
QUERY_TIMEOUT = 1.0
DRIVERS = {
    "arm": ("cr_robot_ros2", "launch", "dobot_bringup_ros2.launch.py"),
    "gripper": ("gripper_control", "run", "gripper_node"),
}
ROLES = ("arm", "gripper")
MAX_DISCOVERY = 256
ARM_SERVICES = ("MovJ", "GetAngle", "RobotMode", "Stop")
_SEND_LOCK = threading.Lock()


def _endpoint_gid(endpoint):
    try:
        value = bytes(endpoint.endpoint_gid)
    except (AttributeError, TypeError, ValueError):
        return None
    return value.hex() if 16 <= len(value) <= 64 and any(value) else None


def gripper_control_route(node, config):
    """Bind measured state and commands to one driver and the actual DDS endpoints."""
    control = config.get("gripper_control") or {}
    if not control.get("enabled"):
        return None
    try:
        state = node.get_publishers_info_by_topic(config["gripper_topic"])
        targets = node.get_subscriptions_info_by_topic(control["topic"])
        if (len(targets) != 1 or targets[0].topic_type != GRIPPER_TYPE
                or len(state) > 1 or any(endpoint.topic_type != GRIPPER_TYPE for endpoint in state)):
            return None
        target = targets[0]
        identity = lambda endpoint: (endpoint.node_name, endpoint.node_namespace)
        nodes = node.get_node_names_and_namespaces()
        if sum(value == identity(target) for value in nodes) != 1:
            return None
        owners = {identity(endpoint) for endpoint in state}
        services = dict(node.get_service_names_and_types())
        if config["gripper_service"] in services:
            if set(services[config["gripper_service"]]) != {SERVICE_TYPE}:
                return None
            providers = [(name, namespace) for name, namespace in nodes
                         if config["gripper_service"] in dict(node.get_service_names_and_types_by_node(name, namespace))]
            if len(providers) != 1:
                return None
            owners.update(providers)
        publishers = node.get_publishers_info_by_topic(control["topic"])
        own = (node.get_name(), node.get_namespace())
        if (owners != {identity(target)} or len(publishers) > 1
                or any(identity(endpoint) != own for endpoint in publishers)):
            return None
        command_gid = _endpoint_gid(target)
        state_gid = _endpoint_gid(state[0]) if state else None
        if command_gid is None or state and state_gid is None:
            return None
        return {"node_name": target.node_name, "node_namespace": target.node_namespace,
                "command_gid": command_gid, "state_gid": state_gid}
    except Exception:
        # A participant can disappear between DDS graph queries; missing
        # identity revokes control while the independent observer keeps running.
        return None


def arm_control_route(node, config):
    """Discover one Nova2 service provider without invoking any service."""
    if driver(config, "arm") != "nova2":
        return None
    publishers = node.get_publishers_info_by_topic(config["arm_topic"])
    if len(publishers) != 1 or publishers[0].topic_type != JOINT_TYPE:
        return None
    publisher_identity = (publishers[0].node_name, publishers[0].node_namespace)
    candidates = []
    for name, namespace in node.get_node_names_and_namespaces():
        if (name, namespace) != publisher_identity:
            continue
        try:
            services = dict(node.get_service_names_and_types_by_node(name, namespace))
        except Exception:  # a disappearing DDS participant is not a ready route
            continue
        for path, types in services.items():
            if not path.endswith("/MovJ") or set(types) != {"dobot_msgs_v4/srv/MovJ"}:
                continue
            prefix = path.rsplit("/", 1)[0]
            if all(set(services.get(prefix + "/" + service, ())) == {"dobot_msgs_v4/srv/" + service}
                   for service in ARM_SERVICES):
                candidates.append({"namespace": prefix, "node_name": name, "node_namespace": namespace})
    return candidates[0] if len(candidates) == 1 else None


def arm_recovery_route(node, config):
    """Require one provider for every recovery service and bind its state GID."""
    if driver(config, "arm") != "nova2":
        return None
    try:
        publishers = node.get_publishers_info_by_topic(config["arm_topic"])
        if len(publishers) != 1 or publishers[0].topic_type != JOINT_TYPE:
            return None
        endpoint = publishers[0]
        identity = (endpoint.node_name, endpoint.node_namespace)
        gid = _endpoint_gid(endpoint)
        nodes = node.get_node_names_and_namespaces()
        if gid is None or nodes.count(identity) != 1:
            return None
        providers = [(owner, dict(node.get_service_names_and_types_by_node(*owner))) for owner in nodes]
        services = next(services for owner, services in providers if owner == identity)
        candidates = []
        for path in services:
            if not path.endswith("/RobotMode"):
                continue
            prefix = path.rsplit("/", 1)[0]
            if all(set(services.get(prefix + "/" + name, ())) == {"dobot_msgs_v4/srv/" + name}
                   and [owner for owner, exposed in providers if prefix + "/" + name in exposed] == [identity]
                   for name in RECOVERY_SERVICES):
                candidates.append({"namespace": prefix, "node_name": identity[0],
                                   "node_namespace": identity[1], "state_gid": gid})
        return candidates[0] if len(candidates) == 1 else None
    except Exception:
        return None


def driver(config, channel):
    return config.get(channel + "_driver", "nova2" if channel == "arm" else "ag95")


def selected_targets(config, targets=None):
    enabled = [role for role in ROLES if driver(config, role) != "disabled"]
    if targets is None:
        return enabled
    if (not isinstance(targets, list) or not targets or len(targets) > 2
            or any(not isinstance(role, str) or role not in enabled for role in targets)
            or len(set(targets)) != len(targets)):
        raise ValueError("Select enabled ROS driver targets")
    return targets


def graph_snapshot(node, config, *, missing_node_errors=(), observing=False):
    graph = {}
    for channel in ROLES:
        key = channel + "_topic"
        if driver(config, channel) == "disabled":
            graph[channel] = False
            continue
        expected = GRIPPER_TYPE if driver(config, channel) == "ag95" else JOINT_TYPE
        endpoints = node.get_publishers_info_by_topic(config[key])
        if len(endpoints) > 1 or any(endpoint.topic_type != expected for endpoint in endpoints):
            raise ValueError(f"{key}: duplicate publisher or unexpected ROS type")
        graph[channel] = bool(endpoints)

    graph["gripper_service"] = False
    if driver(config, "gripper") != "ag95":
        return graph
    service = config["gripper_service"]
    names = dict(node.get_service_names_and_types())
    if service in names and set(names[service]) != {SERVICE_TYPE}:
        raise ValueError("Unexpected gripper state service type")
    providers = 0
    if service in names:
        for name, namespace in node.get_node_names_and_namespaces():
            try:
                services = dict(node.get_service_names_and_types_by_node(name, namespace))
            except missing_node_errors:
                continue  # DDS discovery can change between the two queries.
            if service in services:
                if set(services[service]) != {SERVICE_TYPE}:
                    raise ValueError("Unexpected gripper state service type")
                providers += 1
        if providers > 1 or (providers == 0 and not observing):
            raise ValueError("Cannot identify a unique gripper state service provider")
        if providers == 0:
            graph["gripper_service_unknown"] = True
    graph["gripper_service"] = providers == 1
    return graph


def driver_plan(graph, config=None, targets=None, *, require_missing=False):
    config = config or {}
    targets = selected_targets(config, targets)
    plan = []
    if "arm" in targets and not graph["arm"]:
        plan.append("arm")
    if "gripper" in targets and not (graph["gripper"] or graph["gripper_service"]):
        plan.append("gripper")
    if require_missing and set(plan) != set(targets):
        raise ValueError("A selected ROS state endpoint is present; observe it instead of starting a driver")
    return plan


def guard_known_drivers(node, plan, config=None):
    """An already-visible vendor node is a conflict if its expected endpoint is missing."""
    names = [name.lower() for name, _ in node.get_node_names_and_namespaces()]
    services = [name.split("/") for name, _ in node.get_service_names_and_types()]
    config = config or {}
    if "arm" in plan and driver(config, "arm") == "nova2" and (any("dobot" in name or name == "cr_robot_ros2" for name in names)
                          or any("dobot_bringup_ros2" in path for path in services)):
        raise ValueError("A Dobot driver is visible without the configured arm state topic")
    if "gripper" in plan and driver(config, "gripper") == "ag95" and any("gripper_node" in name for name in names):
        raise ValueError("A gripper driver is visible without the configured state endpoint")


def guard_shared_launch(config, plan, graph):
    if (all(driver(config, role) == "custom" for role in ROLES)
            and config.get("arm_launch") is not None
            and config.get("arm_launch") == config.get("gripper_launch") and plan
            and (len(plan) > 1 or any(graph.get(role) for role in ROLES))):
        raise ValueError("A shared launch recipe must be started from one selected role only; observe an existing launch")


def send(**obj):
    with _SEND_LOCK:
        print(json.dumps(obj, separators=(",", ":"), allow_nan=False), flush=True)


def stop_requested(stream, stop, owner_lost, commands=None, recovery=None):
    while line := stream.readline(65_537):
        try:
            message = json.loads(line)
            if message == {"type": "stop"}:
                stop.set()
                return
            if recovery is not None and recovery.accept(message, send=send):
                continue
            if commands is not None:
                commands.accept(message, send=send)
        except (ValueError, RecursionError):
            continue
    owner_lost.set()
    stop.set()


def _command(argv):
    try:
        return subprocess.run(argv, stdin=subprocess.DEVNULL, capture_output=True, text=True,
                              timeout=3, check=False)
    except (OSError, subprocess.TimeoutExpired) as exc:
        raise ValueError("ROS or serial occupancy preflight could not complete") from exc


def _lock_resource(stack, name):
    import fcntl

    directory = Path("/tmp") / f"tactile-ros-locks-{os.getuid()}"
    directory.mkdir(mode=0o700, exist_ok=True)
    info = directory.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise ValueError("ROS driver lock directory is unsafe")
    fd = os.open(directory / name, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
    stack.callback(os.close, fd)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError as exc:
        raise ValueError("This equipment is already reserved by another local ROS session") from exc


def _check_unoccupied(path):
    # Jammy fuser treats "--" as a reset token. The resolved device path is absolute.
    occupancy = _command(["/usr/bin/fuser", str(path.resolve())])
    if occupancy.returncode != 1 or occupancy.stderr:
        raise ValueError("The gripper adapter is busy or its occupancy could not be checked")


def _launch_file(package, entry):
    """Resolve an installed ament package, never an arbitrary user command or path."""
    if not valid_launch_entry(package, entry):
        raise ValueError("Choose an installed ROS package and launch filename")
    from ament_index_python.packages import get_package_share_directory

    try:
        path = Path(get_package_share_directory(package)) / "launch" / entry
        info = path.stat()
    except (OSError, LookupError) as exc:
        raise ValueError("The selected installed ROS launch file is unavailable") from exc
    if (not stat.S_ISREG(info.st_mode) or info.st_size > 1_048_576
            or info.st_uid not in (0, os.getuid()) or info.st_mode & 0o022):
        raise ValueError("The selected ROS launch file is not a trusted regular file")
    return path


def driver_argv(config, channel):
    if driver(config, channel) != "custom":
        package, action, entry = DRIVERS[channel]
        return ["ros2", action, package, entry]
    launch = validate_launch(config.get(channel + "_launch"), channel, config.get("gripper_port", ""))
    if not isinstance(launch, dict):
        raise ValueError("Select a launch file before starting a custom ROS driver")
    package, entry = launch.get("package"), launch.get("entry")
    _launch_file(package, entry)
    arguments = launch.get("arguments", {})
    if not isinstance(arguments, dict) or len(arguments) > 32:
        raise ValueError("Use at most 32 named ROS launch arguments")
    argv = ["ros2", "launch", package, entry]
    for key, value in arguments.items():
        if (not isinstance(key, str) or not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]{0,63}", key)
                or not isinstance(value, str) or len(value) > 1024 or any(ord(c) < 32 for c in value)):
            raise ValueError("Invalid named ROS launch argument")
        if value == "$SERIAL_PORT":
            if channel != "gripper":
                raise ValueError("$SERIAL_PORT is available only for the gripper")
            value = config["gripper_port"]
        elif "/dev/" in value:
            raise ValueError("Select a stable serial port and use $SERIAL_PORT")
        argv.append(f"{key}:={value}")
    return argv


def needs_serial(config, plan):
    if "gripper" not in plan:
        return False
    return driver(config, "gripper") == "ag95" or (
        driver(config, "gripper") == "custom" and
        "$SERIAL_PORT" in (config.get("gripper_launch") or {}).get("arguments", {}).values())


def discover(node):
    """Bounded installed launch catalog and graph names; no packages are installed or launched."""
    result = {key: [] for key in ("arm_topics", "gripper_joint_topics", "gripper_topics", "gripper_services", "launch_files")}
    for name, types in node.get_topic_names_and_types()[:MAX_DISCOVERY * 4]:
        if not isinstance(name, str) or len(name) > 256:
            continue
        if set(types) == {JOINT_TYPE}:
            result["arm_topics"].append(name)
            result["gripper_joint_topics"].append(name)
        elif set(types) == {GRIPPER_TYPE}:
            result["gripper_topics"].append(name)
    for name, types in node.get_service_names_and_types()[:MAX_DISCOVERY * 4]:
        if isinstance(name, str) and len(name) <= 256 and set(types) == {SERVICE_TYPE}:
            result["gripper_services"].append(name)
    from ament_index_python.packages import get_packages_with_prefixes

    for package, prefix in sorted(get_packages_with_prefixes().items())[:MAX_DISCOVERY * 4]:
        directory = Path(prefix) / "share" / package / "launch"
        try:
            with os.scandir(directory) as entries:
                for index, item in enumerate(entries):
                    if index >= MAX_DISCOVERY or len(result["launch_files"]) >= MAX_DISCOVERY:
                        break
                    if valid_launch_entry(package, item.name) and item.is_file():
                        result["launch_files"].append({"package": package, "entry": item.name})
        except OSError:
            continue
        if len(result["launch_files"]) >= MAX_DISCOVERY:
            break
    for key in result:
        if key != "launch_files":
            result[key] = sorted(set(result[key]))[:MAX_DISCOVERY]
    result["launch_files"].sort(key=lambda row: (row["package"], row["entry"]))
    return result


def prepare_drivers(config, plan, stack, port_identity):
    """Validate all selected resources before starting either driver."""
    env = dict(os.environ)
    custom = [channel for channel in plan if driver(config, channel) == "custom"]
    if len(custom) == 2 and config.get("arm_launch") == config.get("gripper_launch"):
        raise ValueError("A shared launch recipe must be started from one selected role only")
    for channel in custom:
        driver_argv(config, channel)  # Complete installed-file/argument preflight before any child starts.
        identity = f'{config["domain_id"]}:{config[channel + "_topic"]}'
        _lock_resource(stack, "ros-" + hashlib.sha256(identity.encode()).hexdigest())
    if "arm" in plan and driver(config, "arm") == "nova2":
        if not config["robot_ip"]:
            raise ValueError("Set the robot controller IPv4 address before starting the arm driver")
        _lock_resource(stack, "arm-" + config["robot_ip"])
        env.update(DOBOT_TYPE="nova2", IP_address=config["robot_ip"])
    if needs_serial(config, plan):
        path, identity = checked_port(config["gripper_port"])
        if type(port_identity) is not int or identity != port_identity:
            raise ValueError("The gripper adapter changed during startup; check the selected port")
        _lock_resource(stack, f"tty-{identity}")
        _check_unoccupied(path)
        env["GRIPPER_PORT"] = str(path)
    if "gripper" in plan and driver(config, "gripper") == "ag95":
        try:
            import inspect
            from pymodbus.client import ModbusSerialClient
            from serial import Serial
            if not all("device_id" in inspect.signature(getattr(ModbusSerialClient, name)).parameters
                       for name in ("read_holding_registers", "write_register")):
                raise ValueError("The gripper driver requires the PyModbus device_id API")
        except ImportError as exc:
            raise ValueError("The gripper driver requires PyModbus and pyserial") from exc
    for channel in plan:
        if driver(config, channel) == "custom":
            continue
        package, action, entry = DRIVERS[channel]
        argv = ["ros2", "pkg", "prefix", package] if action == "launch" else ["ros2", "pkg", "executables", package]
        result = _command(argv)
        lines = result.stdout.strip().splitlines()
        if action == "launch":
            exists = lines and (Path(lines[-1]) / "share" / package / "launch" / entry).is_file()
        else:
            exists = any(line.split() == [package, entry] for line in lines)
        if result.returncode or not exists:
            raise ValueError(f"Required ROS driver is unavailable: {package}")
    return env


class Feedback:
    def __init__(self, node, trigger, config):
        self.node, self.trigger = node, trigger
        self.config = config
        self.client = node.create_client(trigger, config["gripper_service"]) if driver(config, "gripper") == "ag95" else None
        self.pending = None
        self.started = self.next_query = 0.0
        self.graph = {}
        self.latest = {}
        self.observed = {}  # Last readings outlive the coalesced GUI-send queue.
        self.received = {}
        self.stamps = {}
        self.next_send = 0.0
        self.obs_seq = 0
        self.control_route = None

    def set_control_route(self, route):
        if route != self.control_route:
            self.control_route = route
            self._discard_pending()
            self.next_query = 0.0
            self.stamps.pop("gripper", None)
            self.invalid("gripper", "Gripper state/command endpoint changed")

    def set_graph(self, graph):
        arm_changed = graph.get("arm") != self.graph.get("arm")
        gripper_changed = any(graph.get(key) != self.graph.get(key) for key in ("gripper", "gripper_service"))
        for channel, changed in (("arm", arm_changed), ("gripper", gripper_changed)):
            if changed:
                self.latest.pop(channel, None)
                self.observed.pop(channel, None)
                self.received.pop(channel, None)
                self.stamps.pop(channel, None)
        if gripper_changed:
            self._discard_pending()
        self.graph = graph

    def _discard_pending(self):
        pending, self.pending = self.pending, None
        if pending is not None:
            self.client.remove_pending_request(pending)

    def update(self, channel, payload):
        stamp = payload["sample_stamp"]
        if payload["valid"] and stamp:
            serial = stamp["sec"] * 1_000_000_000 + stamp["nanosec"]
            if serial and serial <= self.stamps.get(channel, -1):
                return
            if serial:
                self.stamps[channel] = serial
        self.latest[channel] = payload
        self.observed[channel] = payload
        if payload["valid"]:
            self.received[channel] = time.monotonic()
        else:
            self.received.pop(channel, None)

    def invalid(self, channel, detail):
        selected = driver(self.config, channel)
        model = "joint_state" if selected == "custom" else selected
        self.update(channel, invalid_payload(model, detail, device_id=self.config.get(channel + "_id", channel)))

    def joint_state(self, channel, message):
        if not self.graph.get(channel):
            return
        try:
            stamp = message.header.stamp
            self.update(channel, joint_state_payload(message.name, message.position,
                {"sec": stamp.sec, "nanosec": stamp.nanosec}, self.config.get(channel + "_id", channel)))
        except (AttributeError, TypeError, ValueError):
            self.invalid(channel, "Invalid named JointState feedback")

    def arm(self, message):
        if driver(self.config, "arm") == "custom":
            return self.joint_state("arm", message)
        if not self.graph.get("arm"):
            return
        try:
            stamp = message.header.stamp
            self.update("arm", arm_payload(message.name, message.position, {
                "sec": stamp.sec, "nanosec": stamp.nanosec,
            }))
        except (AttributeError, TypeError, ValueError):
            self.invalid("arm", "Invalid joint feedback")

    def gripper(self, message, info=None):
        if driver(self.config, "gripper") == "custom":
            return self.joint_state("gripper", message)
        if info is not None and self.control_route is not None:
            try:
                gid = bytes(info.publisher_gid).hex()
            except (AttributeError, TypeError, ValueError):
                return
            if gid != self.control_route.get("state_gid"):
                return  # Buffered state from a replaced DDS publisher is not new feedback.
        if self.graph.get("gripper"):
            self.reading(message.data)

    def reading(self, text, stamp=None):
        try:
            reading = parse_gripper_reading(text)
            if stamp is not None:
                reading["sample_stamp"] = {"sec": stamp.sec, "nanosec": stamp.nanosec}
            self.update("gripper", gripper_payload(reading))
            return reading
        except (TypeError, ValueError):
            self.invalid("gripper", "Invalid gripper state data")
            return None

    def query(self, now):
        if self.client is None:
            return
        # Service replies carry request/receipt timing for scenario evidence even
        # when a driver also publishes a display topic.
        service = self.graph.get("gripper_service")
        if self.pending is not None:
            if not service:
                self._discard_pending()
            elif now - self.started >= QUERY_TIMEOUT:
                # Stop waiting for this sequence number, even if the provider
                # disappears permanently. The next read keeps the normal cadence.
                self._discard_pending()
                self.next_query = now + QUERY_PERIOD
                self.invalid("gripper", "Gripper state query timed out")
            elif self.pending.done():
                pending, self.pending = self.pending, None
                try:
                    response = pending.result()
                    if response is None or not response.success:
                        raise ValueError("State query failed")
                    reading = self.reading(response.message, self.node.get_clock().now().to_msg())
                    if reading is not None and reading["valid"]:  # an invalid state reply is no evidence
                        # Handover evidence (-374): ordered, with request/receipt on the shared
                        # CLOCK_MONOTONIC. `now` is when this loop saw the reply, never earlier.
                        self.obs_seq += 1
                        send(type="observation", obs_seq=self.obs_seq, requested_mono_s=self.started,
                             received_mono_s=now, reading=reading)
                except Exception:
                    self.invalid("gripper", "Gripper state query failed")
            return
        if service and now >= self.next_query and self.client.service_is_ready():
            self.started, self.next_query = now, now + QUERY_PERIOD
            try:
                self.pending = self.client.call_async(self.trigger.Request())
            except Exception:
                self.invalid("gripper", "Could not request gripper state")

    def flush(self, now):
        if now >= self.next_send and self.latest:
            self.next_send = now + 0.05
            for channel, payload in self.latest.items():
                send(type="feedback", channel=channel, payload=payload)
            self.latest.clear()


class DriverShutdownIncomplete(RuntimeError):
    """An owned driver needed direct force or could not be reaped."""


def _stop_drivers(children):
    incomplete = False
    for child in reversed(children):
        try:
            if child.poll() is None:
                child.send_signal(signal.SIGINT)
        except OSError:
            incomplete = True
    deadline = time.monotonic() + DRIVER_STOP_SECONDS
    for child in reversed(children):
        try:
            child.wait(max(0, deadline - time.monotonic()))
        except subprocess.TimeoutExpired:
            incomplete = True
            try:
                child.kill()
                child.wait(1)
            except (OSError, subprocess.TimeoutExpired):
                pass  # Continue cleanup of the remaining owned processes.
        except OSError:
            incomplete = True
    if incomplete:
        raise DriverShutdownIncomplete("ROS driver shutdown required forced cleanup")


def run(config, action, stop, port_identity=None, targets=None, commands=None, recovery=None):
    # ROS imports belong to this distro's system Python only.
    import rclpy
    from rclpy.executors import SingleThreadedExecutor
    from rclpy import node as ros_node
    from rclpy.qos import qos_profile_sensor_data
    from sensor_msgs.msg import JointState
    from std_msgs.msg import String
    from std_srvs.srv import Trigger

    rclpy.init(args=[])
    children = []
    with ExitStack() as stack:
        stack.callback(lambda: rclpy.shutdown() if rclpy.ok() else None)
        node = ros_node.Node(f"tactile_ros_observer_{os.getpid()}",
                            enable_rosout=False, start_parameter_services=False)
        stack.callback(node.destroy_node)
        executor = SingleThreadedExecutor()
        stack.callback(executor.shutdown, timeout_sec=1.0)
        executor.add_node(node)

        deadline = time.monotonic() + GRAPH_WAIT
        while time.monotonic() < deadline and not stop.is_set():
            executor.spin_once(timeout_sec=0.05)
        if stop.is_set():
            return
        missing = getattr(ros_node, "NodeNameNonExistentError", ())
        graph = graph_snapshot(node, config, missing_node_errors=missing)
        owned = []
        if action == "observe_discovered":
            selected = selected_targets(config, targets)
            if len(selected) != 1 or driver_plan(graph, config, selected):
                raise ValueError("The selected ROS state endpoint is no longer present; discover again")
        if action in ("start", "start_discovered"):
            strict = action == "start_discovered"
            plan = driver_plan(graph, config, targets, require_missing=strict)
            guard_shared_launch(config, plan, graph)
            guard_known_drivers(node, plan, config)
            env = prepare_drivers(config, plan, stack, port_identity)
            # Recheck after package/occupancy probes. Discovery can change while they run.
            graph = graph_snapshot(node, config, missing_node_errors=missing)
            if plan != driver_plan(graph, config, targets):
                raise ValueError("ROS graph changed during driver preflight; check it again")
            guard_shared_launch(config, plan, graph)
            guard_known_drivers(node, plan, config)
            if needs_serial(config, plan):
                path, identity = checked_port(config["gripper_port"])
                if identity != port_identity:
                    raise ValueError("The gripper adapter changed during startup; check the selected port")
                _check_unoccupied(path)
            if strict:
                graph = graph_snapshot(node, config, missing_node_errors=missing)
                driver_plan(graph, config, targets, require_missing=True)
                guard_shared_launch(config, plan, graph)
                guard_known_drivers(node, plan, config)
            stack.callback(_stop_drivers, children)
            for channel in plan:
                if stop.is_set():
                    return
                children.append(subprocess.Popen(driver_argv(config, channel),
                                                 env=env, stdin=subprocess.DEVNULL, stdout=sys.stderr))
                owned.append(channel)
            deadline = time.monotonic() + DRIVER_WAIT
            while any(channel in driver_plan(graph, config, targets) for channel in owned):
                if stop.is_set():
                    return
                if time.monotonic() >= deadline or any(child.poll() is not None for child in children):
                    raise ValueError("A ROS driver exited or did not expose its expected state endpoint")
                executor.spin_once(timeout_sec=0.1)
                graph = graph_snapshot(node, config, missing_node_errors=missing)

        if recovery is not None:
            stack.callback(recovery.close)  # Cancel and join before stopping owned drivers or destroying the observer.
        send(type="ready", graph=graph, owned=owned, **({"discovery": discover(node)} if action == "check" else {}))
        if action == "check":
            return
        arm_route = arm_control_route(node, config)
        send(type="arm_route", binding=arm_route)
        recovery_route = arm_recovery_route(node, config)
        send(type="arm_recovery_route", binding=recovery_route)

        def recover(binding, update, cancellation):
            deadline = time.monotonic() + TOTAL_SECONDS
            from dobot_msgs_v4 import srv
            with ExitStack() as recovery_stack:
                recovery_node = ros_node.Node(f"tactile_arm_recovery_{os.getpid()}",
                                              enable_rosout=False, start_parameter_services=False)
                recovery_stack.callback(recovery_node.destroy_node)
                recovery_executor = SingleThreadedExecutor()
                recovery_stack.callback(recovery_executor.shutdown, timeout_sec=1.0)
                recovery_executor.add_node(recovery_node)
                clients = {name: recovery_node.create_client(getattr(srv, name), binding["route"]["namespace"] + "/" + name)
                           for name in RECOVERY_SERVICES}

                def call(name, timeout, check):
                    return call_service(clients[name], getattr(srv, name).Request(), recovery_executor,
                                        timeout, check, cancellation)

                RecoverySequence(call, lambda: arm_recovery_route(node, config) == binding["route"],
                                 lambda: stop.is_set() or cancellation.is_set(), update).run(deadline=deadline)
        feedback = Feedback(node, Trigger, config)
        feedback.set_graph(graph)
        if driver(config, "arm") != "disabled":
            node.create_subscription(JointState, config["arm_topic"], feedback.arm, qos_profile_sensor_data)
        if driver(config, "gripper") != "disabled":
            custom = driver(config, "gripper") == "custom"
            callback = feedback.gripper if custom else lambda message, info: feedback.gripper(message, info)
            node.create_subscription(JointState if custom else String, config["gripper_topic"],
                                     callback, qos_profile_sensor_data if custom else 10)
        control = config["gripper_control"]
        publisher = None
        gripper_route = gripper_control_route(node, config)
        feedback.set_control_route(gripper_route)
        send(type="gripper_route", binding=gripper_route)
        next_graph = time.monotonic() + 0.5
        while rclpy.ok() and not stop.is_set():
            executor.spin_once(timeout_sec=0.05)
            now = time.monotonic()
            if now >= next_graph:
                if any(child.poll() is not None for child in children):
                    raise ValueError("An app-started ROS driver exited")
                updated = graph_snapshot(node, config, missing_node_errors=missing, observing=True)
                if updated != feedback.graph:
                    feedback.set_graph(updated)
                    send(type="graph", graph=updated, owned=owned)
                route = arm_control_route(node, config)
                if route != arm_route:
                    arm_route = route
                    send(type="arm_route", binding=route)
                found = arm_recovery_route(node, config)
                if found != recovery_route:
                    recovery_route = found
                    send(type="arm_recovery_route", binding=found)
                selected = gripper_control_route(node, config)
                if selected != gripper_route:
                    gripper_route = selected
                    feedback.set_control_route(selected)
                    send(type="gripper_route", binding=selected)
                next_graph = now + 0.5
            feedback.query(now)
            feedback.flush(now)
            if recovery is not None:
                recovery.launch(recover, send=send)
            if publisher is None and gripper_control_route(node, config) is not None:
                publisher = node.create_publisher(String, control["topic"], 1)
            if commands is not None:
                commands.publish(control, feedback.observed.get("gripper"), feedback.received.get("gripper"),
                                 publisher, String, send, exclusive=lambda: all(
                                     (endpoint.node_name, endpoint.node_namespace) == (node.get_name(), node.get_namespace())
                                     for endpoint in node.get_publishers_info_by_topic(control["topic"])),
                                 route_matches=lambda expected: (selected := gripper_control_route(node, config)) is not None
                                 and revision(selected) == expected)


def main():
    stop, owner_lost = threading.Event(), threading.Event()
    commands = CommandInbox()
    parent = os.getppid()
    # Raw stdin avoids leaving Python's buffered-reader lock held at exit.
    stream = os.fdopen(sys.stdin.fileno(), "rb", buffering=0, closefd=False)
    try:
        initial = json.loads(stream.readline(65_537))
        action = initial["action"]
        if initial["type"] != "configure" or action not in ("check", "connect", "observe_discovered",
                                                              "start", "start_discovered"):
            raise ValueError("Invalid ROS worker request")
        config = validate_config(initial["config"])
        recovery = RecoveryInbox(config, stop)
        threading.Thread(target=stop_requested, args=(stream, stop, owner_lost, commands, recovery), daemon=True).start()
        run(config, action, stop, initial.get("port_identity"), initial.get("targets"), commands, recovery)
    except DriverShutdownIncomplete:
        send(type="error", detail="ROS driver shutdown required forced cleanup")
        return DRIVER_STOP_FAILED
    except (ValueError, OSError, ImportError) as exc:
        # Paths and third-party exception messages belong in local logs only.
        detail = str(exc) if type(exc) is ValueError else f"ROS worker failed ({type(exc).__name__})"
        send(type="error", detail=detail[:512])
    except Exception as exc:
        send(type="error", detail=f"ROS worker failed ({type(exc).__name__})")
    finally:
        if (owner_lost.is_set() or os.getppid() != parent) and os.getpgrp() == os.getpid():
            # An abruptly lost parent cannot clean up this group. Kill only the
            # group created for this worker by ProcessSupervisor.
            os.killpg(os.getpgrp(), signal.SIGKILL)


if __name__ == "__main__":
    raise SystemExit(main())
