"""Validate ROS feedback without importing ROS or opening a device.

The AG95 angle mapping comes from DH-Robotics' driver at commit
f59f9c2f4bc8eb116448b1d798791424bf64e337. It is a model joint angle,
not a measurement of the gap between attached sensor pads.
"""

from __future__ import annotations

import json
import math
import re

ARM_JOINTS = tuple(f"joint{i}" for i in range(1, 7))
GRIPPER_JOINT = "gripper_finger1_joint"
MAX_JSON_BYTES = 4096


def _integer(value, low: int, high: int, name: str) -> int:
    if type(value) is not int or not low <= value <= high:
        raise ValueError(f"{name}: integer in [{low}, {high}] required")
    return value


def sample_stamp(value) -> dict:
    if not isinstance(value, dict):
        raise ValueError("sample_stamp: sec/nanosec object required")
    return {
        "sec": _integer(value.get("sec"), 0, 2**31 - 1, "sec"),
        "nanosec": _integer(value.get("nanosec"), 0, 999_999_999, "nanosec"),
    }


def _pairs(items):
    result = {}
    for key, value in items:
        if key in result:
            raise ValueError("duplicate JSON field")
        result[key] = value
    return result


def _constant(_value):
    raise ValueError("non-finite JSON number")


def parse_gripper_reading(text: str) -> dict:
    if not isinstance(text, str) or len(text.encode("utf-8")) > MAX_JSON_BYTES:
        raise ValueError("gripper JSON exceeds the size limit")
    try:
        reading = json.loads(text, object_pairs_hook=_pairs, parse_constant=_constant)
    except (ValueError, RecursionError) as exc:
        raise ValueError("invalid gripper JSON") from exc
    return validate_gripper_reading(reading)


def validate_gripper_reading(reading: dict) -> dict:
    """Accept the supplied Trigger response, or its stamped topic extension."""
    if not isinstance(reading, dict):
        raise ValueError("gripper reading must be an object")
    _integer(reading.get("schema_version"), 1, 1, "schema_version")
    valid = reading.get("valid", True)
    if type(valid) is not bool:
        raise ValueError("valid must be boolean")
    if not valid:
        detail = reading.get("detail", "gripper feedback unavailable")
        if not isinstance(detail, str):
            raise ValueError("detail must be a string")
        return {"schema_version": 1, "valid": False, "detail": detail[:512]}
    out = {"schema_version": 1, "valid": True}
    for key, low, high in (
        ("init_state", 0, 2), ("grip_state", 0, 3),
        ("actual_position", 0, 1000), ("target_position", 0, 1000),
        ("force_percent", 20, 100),
    ):
        out[key] = _integer(reading.get(key), low, high, key)
    if "sample_stamp" in reading:
        out["sample_stamp"] = sample_stamp(reading["sample_stamp"])
    return out


def _base(model: str, origin: str) -> dict:
    if origin not in ("ros", "mock"):
        raise ValueError("origin must be ros or mock")
    return {"schema_version": 1, "model": model, "device_id": model,
            "origin": origin, "source_freshness": "unverified"}


def invalid_payload(model: str, detail: str, origin: str = "ros", *, device_id=None) -> dict:
    if model not in ("nova2", "ag95", "joint_state"):
        raise ValueError("unsupported feedback model")
    if model == "joint_state":
        return {**_base(model, origin), "device_id": _device_id(device_id), "valid": False,
                "joint_positions": {}, "position_unit": "unknown", "sample_stamp": None,
                "detail": detail[:512]}
    return {**_base(model, origin), "valid": False, "joint_position_rad": {},
            "sample_stamp": None, "detail": detail[:512]}


def _device_id(value):
    if not isinstance(value, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,64}", value):
        raise ValueError("Invalid feedback device ID")
    return value


def joint_state_payload(names, positions, stamp: dict, device_id: str, origin="ros") -> dict:
    """Observe named JointState positions without guessing revolute/prismatic units or a model."""
    names, positions = list(names), list(positions)
    if not 1 <= len(names) <= 256 or len(names) != len(positions):
        raise ValueError("JointState requires 1..256 names and matching positions")
    if any(not isinstance(name, str) or not name or len(name) > 128
           or any(ord(c) < 32 for c in name) for name in names) or len(set(names)) != len(names):
        raise ValueError("JointState names must be unique nonempty strings")
    if any(isinstance(value, bool) or not isinstance(value, (int, float))
           or not math.isfinite(value) for value in positions):
        raise ValueError("JointState positions must be finite numbers")
    return {**_base("joint_state", origin), "device_id": _device_id(device_id), "valid": True,
            "joint_positions": dict(zip(names, map(float, positions))), "position_unit": "unknown",
            "sample_stamp": sample_stamp(stamp)}


def arm_payload(names, positions, stamp: dict, origin: str = "ros") -> dict:
    names, positions = list(names), list(positions)
    if (len(names) != 6 or len(positions) != 6
            or any(not isinstance(name, str) for name in names)
            or set(names) != set(ARM_JOINTS)):
        raise ValueError("exactly joint1..joint6 with six positions required")
    if any(isinstance(value, bool) or not isinstance(value, (int, float))
           or not math.isfinite(value) for value in positions):
        raise ValueError("joint positions must be finite numbers in radians")
    mapping = dict(zip(names, positions))
    return {**_base("nova2", origin), "valid": True,
            "joint_position_rad": {name: float(mapping[name]) for name in ARM_JOINTS},
            "sample_stamp": sample_stamp(stamp)}


def gripper_payload(reading: dict, origin: str = "ros") -> dict:
    reading = validate_gripper_reading(reading)
    if not reading["valid"]:
        return invalid_payload("ag95", reading["detail"], origin)
    stamp = sample_stamp(reading.get("sample_stamp"))
    raw = reading["actual_position"]
    return {**_base("ag95", origin), "valid": True, "sample_stamp": stamp,
            "joint_position_rad": {GRIPPER_JOINT: (1000 - raw) / 1000.0 * 0.637},
            "actual_position_raw": raw,
            "target_position_raw": reading["target_position"],
            "configured_force_percent": reading["force_percent"],
            "init_state": reading["init_state"], "grip_state": reading["grip_state"],
            "gap_mm": None, "gap_mm_source": "unavailable"}
