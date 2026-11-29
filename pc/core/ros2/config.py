"""ROS profile validation and the isolated worker environment."""

from __future__ import annotations

import hashlib
import ipaddress
import json
import os
import re
import stat
import sys
from pathlib import Path

DISTROS = ("humble", "jazzy")
ROS_ROOT = Path("/opt/ros")
ROS_PYTHON = Path("/usr/bin/python3")
BY_ID = Path("/dev/serial/by-id")
PRESETS = {"arm": "nova2", "gripper": "ag95"}
SERIAL_PORT = "$SERIAL_PORT"
ENVIRONMENT_KEYS = ("distro", "workspace", "domain_id", "discovery", "rmw")
# ROS 2 launch normally allows 5 s each before SIGTERM and SIGKILL.
DRIVER_STOP_SECONDS = 11.0
DRIVER_STOP_FAILED = 2
DEFAULTS = {
    "distro": "humble", "workspace": "", "domain_id": 0, "discovery": "system",
    "rmw": "", "robot_ip": "", "gripper_port": "",
    "arm_topic": "/joint_states_robot", "gripper_topic": "/gripper/state",
    "gripper_service": "/gripper_get_state",
    "arm_driver": "nova2", "gripper_driver": "ag95",
    "arm_id": None, "gripper_id": None, "arm_launch": None, "gripper_launch": None,
    "gripper_control": None,
}
ROS_NAME = re.compile(r"(?:/[A-Za-z_][A-Za-z0-9_]*)+")
DEVICE_ID = re.compile(r"[A-Za-z0-9_-]{1,64}")
PACKAGE_NAME = re.compile(r"[a-z][a-z0-9_]{0,63}")
LAUNCH_ENTRY = re.compile(r"[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}[._]launch\.(?:py|xml|ya?ml)")
ARGUMENT_NAME = re.compile(r"[A-Za-z_][A-Za-z0-9_]{0,63}")
ARGUMENT_VALUE = re.compile(r"[A-Za-z0-9_./:@,+%=-]{0,256}")
ROS_SHELL = (
    'set -e; source "$1" >/dev/null; '
    'if [ "$2" != "-" ]; then source "$2" >/dev/null; fi; '
    '[ "$ROS_DISTRO" = "$3" ]; shift 3; exec "$@"'
)


def valid_launch_entry(package, entry):
    return (isinstance(package, str) and PACKAGE_NAME.fullmatch(package) is not None
            and isinstance(entry, str) and ".." not in entry
            and LAUNCH_ENTRY.fullmatch(entry) is not None)


def validate_launch(value, role, port):
    if value is None:
        return None
    if (not isinstance(value, dict) or set(value) != {"package", "entry", "arguments"}
            or not valid_launch_entry(value.get("package"), value.get("entry"))):
        raise ValueError(f"{role}: choose an installed ROS package and launch filename")
    arguments = value["arguments"]
    if not isinstance(arguments, dict) or len(arguments) > 16:
        raise ValueError(f"{role}: at most 16 named launch arguments are allowed")
    for name, argument in arguments.items():
        if not isinstance(name, str) or not ARGUMENT_NAME.fullmatch(name) or not isinstance(argument, str):
            raise ValueError(f"{role}: invalid named launch argument")
        if argument == SERIAL_PORT:
            if role != "gripper" or not port:
                raise ValueError("$SERIAL_PORT requires a selected gripper adapter")
        elif (not ARGUMENT_VALUE.fullmatch(argument) or "/dev/" in argument
              or argument.endswith("/dev") or ".." in argument.split("/")):
            raise ValueError(f"{role}: unsafe launch argument; use $SERIAL_PORT for the gripper adapter")
    return {"package": value["package"], "entry": value["entry"], "arguments": dict(arguments)}


def enabled_roles(config):
    return [role for role in PRESETS if config[f"{role}_driver"] != "disabled"]


def selected_roles(config, targets=None):
    enabled = enabled_roles(config)
    if targets is None:
        targets = enabled
    if (not isinstance(targets, list) or not targets or any(role not in enabled for role in targets)
            or len(set(targets)) != len(targets)):
        raise ValueError("Choose one or more distinct enabled ROS roles")
    return list(targets)


def validate_config(value) -> dict:
    if not isinstance(value, dict) or set(value) - DEFAULTS.keys():
        raise ValueError("Unknown ROS configuration field")
    result = {**DEFAULTS, **value}
    for key, item in result.items():
        if key not in ("domain_id", "gripper_control") and not key.endswith(("_id", "_launch")) and (
            not isinstance(item, str) or len(item) > 4096 or any(ord(c) < 32 for c in item)
        ):
            raise ValueError(f"{key}: expected a single-line string")
    if result["distro"] not in DISTROS:
        raise ValueError("Choose ROS 2 Humble or Jazzy")
    if result["discovery"] not in ("system", "localhost", "subnet"):
        raise ValueError("Unknown ROS discovery setting")
    domain = result["domain_id"]
    if type(domain) is not int or not 0 <= domain <= 232:
        raise ValueError("ROS domain ID must be an integer from 0 to 232")
    if result["rmw"] and not re.fullmatch(r"rmw_[a-z0-9_]{1,96}", result["rmw"]):
        raise ValueError("Invalid RMW implementation name")
    workspace = result["workspace"]
    if workspace:
        try:
            absolute = Path(workspace).expanduser().is_absolute()
        except RuntimeError as exc:
            raise ValueError("ROS workspace home directory could not be resolved") from exc
        if not absolute:
            raise ValueError("ROS workspace must be an absolute path")
    if result["robot_ip"]:
        address = ipaddress.IPv4Address(result["robot_ip"])
        if address.is_unspecified or address.is_multicast or address.is_loopback or address.is_reserved:
            raise ValueError("Use the robot controller's unicast IPv4 address")
    if result["gripper_port"]:
        stable_port(result["gripper_port"])
    for role, preset in PRESETS.items():
        driver = result[f"{role}_driver"]
        identifier, launch = result[f"{role}_id"], result[f"{role}_launch"]
        if driver == "custom":
            identifier = role if identifier is None else identifier
            if (not isinstance(identifier, str) or not DEVICE_ID.fullmatch(identifier)
                    or identifier.casefold() in PRESETS.values()):
                raise ValueError(f"{role}: use a distinct device ID of 1–64 letters, digits, '_' or '-'")
            launch = validate_launch(launch, role, result["gripper_port"])
        elif driver in (preset, "disabled"):
            canonical = preset if driver == preset else None
            if (identifier is not None and identifier != canonical) or launch is not None:
                raise ValueError(f"{role}: presets and disabled roles cannot override their identity or launch")
            identifier = canonical
        else:
            raise ValueError(f"{role}: unknown driver choice")
        result[f"{role}_id"], result[f"{role}_launch"] = identifier, launch
    active_keys = [f"{role}_topic" for role in enabled_roles(result)]
    if result["gripper_driver"] == "ag95":
        active_keys.append("gripper_service")
    for name in active_keys:
        if not ROS_NAME.fullmatch(result[name]):
            raise ValueError(f"{name}: expected an absolute ROS name")
    if len({result[name] for name in active_keys}) != len(active_keys):
        raise ValueError("Use different ROS names for the arm, gripper and state service")
    from .gripper_control import validate_control
    result["gripper_control"] = validate_control(result["gripper_control"], result["gripper_driver"])
    # AG95 has one built-in command route. Old profiles may have no control
    # block, or the removed UI toggle set to false; neither needs a second setup.
    result["gripper_control"]["enabled"] = result["gripper_driver"] == "ag95"
    if result["gripper_control"]["enabled"] and result["gripper_control"]["topic"] in {result[name] for name in active_keys}:
        raise ValueError("Use a separate ROS gripper command topic")
    return result


def revision(config: dict) -> str:
    return hashlib.sha256(json.dumps(config, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


def stable_port(value: str) -> Path:
    path = Path(value)
    if path.parent != BY_ID or path.name in ("", ".", ".."):
        raise ValueError("Choose the gripper adapter under /dev/serial/by-id")
    return path


def port_identity(path) -> int | None:
    """Compare character device numbers, including alternate /dev aliases."""
    if not isinstance(path, (str, Path)) or not path:
        return None
    try:
        info = Path(path).stat()
    except (OSError, ValueError):
        return None
    return info.st_rdev if stat.S_ISCHR(info.st_mode) else None


def checked_port(value: str) -> tuple[Path, int]:
    path = stable_port(value)
    if not path.is_symlink():
        raise ValueError("The stable gripper adapter link is unavailable")
    target = path.resolve(strict=True)
    identity = port_identity(target)
    if target.parent != Path("/dev") or identity is None or not re.fullmatch(r"tty(?:USB|ACM)\d+", target.name):
        raise ValueError("The gripper adapter must resolve to a USB tty character device")
    if not os.access(target, os.R_OK | os.W_OK):
        raise ValueError("The ROS process lacks read/write permission for the gripper adapter")
    return path, identity


def options() -> dict:
    distros = [{"id": name, "available": sys.platform == "linux" and
                (ROS_ROOT / name / "setup.bash").is_file()} for name in DISTROS]
    ports = [{"path": str(path), "info": path.name} for path in sorted(BY_ID.glob("*"))
             if path.is_symlink() and port_identity(path) is not None]
    return {"distros": distros, "ports": ports}


def _trusted(path: Path, *, directory: bool) -> Path:
    resolved = path.resolve(strict=True)
    info = resolved.stat()
    expected_type = stat.S_ISDIR if directory else stat.S_ISREG
    if not expected_type(info.st_mode) or info.st_uid not in (0, os.getuid()) or info.st_mode & 0o022:
        raise ValueError("ROS setup paths must be owned by the current user or root and not writable by others")
    return resolved


def worker_command(config: dict) -> tuple[list[str], dict]:
    if sys.platform != "linux" or not ROS_PYTHON.is_file():
        raise ValueError("This ROS connection requires Linux and its system Python")
    distro = config["distro"]
    try:
        underlay = _trusted(ROS_ROOT / distro / "setup.bash", directory=False)
    except OSError as exc:
        raise ValueError("The selected ROS distribution has no readable system setup.bash") from exc
    overlay = ""
    if config["workspace"]:
        try:
            workspace = _trusted(Path(config["workspace"]).expanduser(), directory=True)
            install = _trusted(workspace / "install", directory=True)
            setup = _trusted(install / "setup.bash", directory=False)
        except OSError as exc:
            raise ValueError("The selected ROS workspace has no readable install/setup.bash") from exc
        if not install.is_relative_to(workspace) or not setup.is_relative_to(install):
            raise ValueError("ROS overlay setup must be inside the selected workspace")
        overlay = str(setup)
    # Keep the local DDS profile when requested without inheriting an activated
    # Python environment, another ROS overlay, or the app's authorization data.
    allowed = {
        "HOME", "USER", "LOGNAME", "LANG", "TZ", "XDG_RUNTIME_DIR",
        "CYCLONEDDS_URI", "FASTRTPS_DEFAULT_PROFILES_FILE", "FASTDDS_DEFAULT_PROFILES_FILE",
        "RMW_FASTRTPS_USE_QOS_FROM_XML", "ROS_DISCOVERY_SERVER", "ROS_STATIC_PEERS",
        "ROS_LOCALHOST_ONLY", "ROS_AUTOMATIC_DISCOVERY_RANGE", "RMW_IMPLEMENTATION",
    }
    env = {key: value for key, value in os.environ.items() if key in allowed or key.startswith("LC_")}
    env.update(PATH="/usr/local/bin:/usr/bin:/bin", ROS_DOMAIN_ID=str(config["domain_id"]))
    if config["rmw"]:
        env["RMW_IMPLEMENTATION"] = config["rmw"]
    if config["discovery"] != "system":
        for key in ("ROS_LOCALHOST_ONLY", "ROS_AUTOMATIC_DISCOVERY_RANGE", "ROS_STATIC_PEERS", "ROS_DISCOVERY_SERVER"):
            env.pop(key, None)
        local = config["discovery"] == "localhost"
        if distro == "humble":
            env["ROS_LOCALHOST_ONLY"] = "1" if local else "0"
        else:
            env["ROS_AUTOMATIC_DISCOVERY_RANGE"] = "LOCALHOST" if local else "SUBNET"
    return (["/bin/bash", "--noprofile", "--norc", "-c", ROS_SHELL, "tactile-ros",
             str(underlay), overlay or "-", distro, str(ROS_PYTHON), "-u", "-m", "core.ros2.worker"], env)
