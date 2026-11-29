"""Validated, immutable product versions; installation does not open hardware.

Profile coordinates are tip-local millimetres and XYZ Euler degrees. They describe
placement only: raw sensor axes use x_sign/y_sign, never the display rotation.
"""

from __future__ import annotations

import copy
import json
import math
import re
from pathlib import Path

KEY = re.compile(r"[A-Za-z0-9_-]{1,64}")
VERSION = re.compile(r"[A-Za-z0-9_.-]{1,64}")


def key(value, name="id") -> str:
    if not isinstance(value, str) or not KEY.fullmatch(value):
        raise ValueError(f"{name}: 영문·숫자·밑줄·하이픈 1~64자 필요")
    return value


def version(value) -> str:
    if not isinstance(value, str) or not VERSION.fullmatch(value) or value in (".", ".."):
        raise ValueError("version: 올바른 버전 문자열 필요")
    return value


def vector(value, name):
    if not isinstance(value, list) or len(value) != 3 or any(
        isinstance(x, bool) or not isinstance(x, (int, float)) or not math.isfinite(x) for x in value
    ):
        raise ValueError(f"{name}: 유한한 숫자 세 개 필요")
    return list(value)


def validate_profile(value) -> dict:
    if not isinstance(value, dict):
        raise ValueError("프로필은 JSON 객체여야 함")
    if value.get("schema_version") != 1 or isinstance(value.get("schema_version"), bool):
        raise ValueError("지원하는 schema_version은 1")
    profile = copy.deepcopy(value)
    key(profile.get("id"))
    version(profile.get("version"))
    if not isinstance(profile.get("name"), str) or not 1 <= len(profile["name"].strip()) <= 120:
        raise ValueError("name: 이름 1~120자 필요")
    if profile.get("input_format") not in ("csv", "csv_v2", "motion"):
        raise ValueError("지원하지 않는 input_format")
    if (profile.get("coordinate_frame"), profile.get("length_unit"), profile.get("rotation_unit")) != ("tip", "mm", "deg"):
        raise ValueError("좌표 규약은 coordinate_frame=tip, length_unit=mm, rotation_unit=deg")
    sensors = profile.get("sensors")
    if not isinstance(sensors, list) or not 1 <= len(sensors) <= 256:
        raise ValueError("sensors: 1~256개 필요")
    ids, channels, cells = set(), set(), set()
    for sensor in sensors:
        if not isinstance(sensor, dict):
            raise ValueError("센서는 객체여야 함")
        sid, group = key(sensor.get("sensor_id"), "sensor_id"), key(sensor.get("group"), "group")
        for field in ("channel_id", "row", "col"):
            if type(sensor.get(field)) is not int or not 0 <= sensor[field] <= 255:
                raise ValueError(f"{field}: 0~255 정수 필요")
        for field in ("x_sign", "y_sign"):
            if type(sensor.get(field)) is not int or sensor[field] not in (-1, 1):
                raise ValueError(f"{field}: -1 또는 1 필요")
        vector(sensor.get("position"), "position")
        vector(sensor.get("rotation"), "rotation")
        cell = (group, sensor["row"], sensor["col"])
        if sid in ids or sensor["channel_id"] in channels or cell in cells:
            raise ValueError("센서 ID·채널·그룹 내 격자 칸 중복")
        ids.add(sid)
        channels.add(sensor["channel_id"])
        cells.add(cell)
    # Reject non-JSON extension values, NaN, and infinities too.
    if len(json.dumps(profile, allow_nan=False).encode("utf-8")) > 48 * 1024:
        raise ValueError("프로필 최대 크기는 48 KiB")
    return profile


def validate_installation(value) -> dict:
    if not isinstance(value, dict):
        raise ValueError("설치 설정은 객체여야 함")
    result = {"device_key": key(value.get("device_key"), "device_key"),
              "profile_id": key(value.get("profile_id"), "profile_id"), "version": version(value.get("version"))}
    for field in ("mechanism_id", "gripper_id"):
        result[field] = None if value.get(field) in (None, "") else key(value[field], field)
    mount = value.get("mount") or {"link": "tip", "position": [0, 0, 0], "rotation": [0, 0, 0]}
    if not isinstance(mount, dict) or not isinstance(mount.get("link"), str) or not 1 <= len(mount["link"]) <= 128:
        raise ValueError("mount.link: 장착 링크 필요")
    result["mount"] = {"link": mount["link"], "position": vector(mount.get("position"), "mount.position"),
                       "rotation": vector(mount.get("rotation"), "mount.rotation")}
    return result


def atomic_json(path: Path, value) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    pending = path.with_suffix(path.suffix + ".tmp")
    pending.write_text(json.dumps(value, ensure_ascii=False, indent=2, allow_nan=False) + "\n", encoding="utf-8")
    pending.replace(path)


class ProfileStore:
    def __init__(self, root: Path):
        self.root = Path(root)
        self._profiles: dict[tuple[str, str], dict] = {}
        # Keep the original spelling for existing installation references, while
        # rejecting identities that alias the same filename on Windows.
        self._identity_spellings: dict[tuple[str, str], tuple[str, str]] = {}
        self._installations: dict[str, dict] = {}
        for path in sorted((self.root / "profiles").glob("*.json")):
            profile = validate_profile(json.loads(path.read_text(encoding="utf-8")))
            identity = (profile["id"], profile["version"])
            folded = self._check_identity(identity)
            old = self._profiles.get(identity)
            if old is not None and old != profile:
                raise ValueError("같은 프로필 ID/버전에 서로 다른 저장 데이터가 있음")
            self._profiles[identity] = profile
            self._identity_spellings[folded] = identity
        path = self.root / "installations.json"
        if path.exists():
            for value in json.loads(path.read_text(encoding="utf-8")):
                installation = validate_installation(value)
                self.get(installation["profile_id"], installation["version"])
                self._installations[installation["device_key"]] = installation

    def _check_identity(self, identity: tuple[str, str]) -> tuple[str, str]:
        folded = tuple(part.casefold() for part in identity)
        existing = self._identity_spellings.get(folded)
        if existing is not None and existing != identity:
            raise ValueError(
                f"프로필 ID/버전 대소문자 충돌: {identity[0]}@{identity[1]}는 "
                f"기존 {existing[0]}@{existing[1]}와 함께 저장할 수 없음"
            )
        return folded

    def list(self) -> list[dict]:
        return copy.deepcopy([self._profiles[k] for k in sorted(self._profiles)])

    def get(self, profile_id, profile_version) -> dict:
        result = self._profiles.get((key(profile_id), version(profile_version)))
        if result is None:
            raise ValueError("저장된 프로필 버전을 찾을 수 없음")
        return copy.deepcopy(result)

    def save(self, value) -> dict:
        profile = validate_profile(value)
        identity = (profile["id"], profile["version"])
        folded = self._check_identity(identity)
        old = self._profiles.get(identity)
        if old is not None and old != profile:
            raise ValueError("이미 저장된 버전은 수정할 수 없음. 새 버전으로 저장")
        if old is None:
            # Length prefixes avoid ambiguous id/version filename combinations.
            filename = f"{len(identity[0])}-{identity[0]}-{identity[1]}.json"
            atomic_json(self.root / "profiles" / filename, profile)
            self._profiles[identity] = profile
            self._identity_spellings[folded] = identity
        return copy.deepcopy(profile)

    def installations(self) -> list[dict]:
        return copy.deepcopy([self._installations[k] for k in sorted(self._installations)])

    def install(self, value) -> dict:
        installation = validate_installation(value)
        self.get(installation["profile_id"], installation["version"])
        proposed = dict(self._installations)
        proposed[installation["device_key"]] = installation
        atomic_json(self.root / "installations.json", list(proposed.values()))
        self._installations = proposed
        return copy.deepcopy(installation)

    def layout(self) -> dict:
        channels = []
        versions = []
        for installation in self.installations():
            profile = self.get(installation["profile_id"], installation["version"])
            source = f"sensor:{installation['device_key']}"
            versions.append(f"{installation['device_key']}:{profile['id']}@{profile['version']}")
            for sensor in profile["sensors"]:
                channels.append({**sensor, "source": source, "tip": f"{installation['device_key']}/{sensor['group']}"})
        return {"layout_version": "|".join(versions) or "unconfigured", "estimated": False, "channels": channels,
                "installations": self.installations()}

    def uninstall(self, device_key) -> None:
        device_key = key(device_key, "device_key")
        proposed = dict(self._installations)
        proposed.pop(device_key, None)
        atomic_json(self.root / "installations.json", list(proposed.values()))
        self._installations = proposed
