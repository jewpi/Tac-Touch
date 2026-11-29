"""RW-09 앱 상태 v1. 센서 판정이나 장치 입출력을 수행하지 않는다."""

import csv
import re
from dataclasses import dataclass
from typing import Optional, Tuple


APP_STATUS_VERSION = 1
APP_STATUS_FIELDS = tuple(f"app_ch{channel}_status" for channel in range(8))
MOTION_VALID = 1
RECOVERING = 16
SETTLING = 32
MOTION_DETECTED = 1024
CHECKING = 2048
CHECK_PASS = 4096
CHECK_FAIL = 8192
CHECK_SKIPPED = 16384
CHECK_INCOMPLETE = 32768
CHECK_MASK = CHECKING | CHECK_PASS | CHECK_FAIL | CHECK_SKIPPED | CHECK_INCOMPLETE
SUPPORTED_MASK = MOTION_VALID | RECOVERING | SETTLING | MOTION_DETECTED | CHECK_MASK
_UINT = re.compile(r"[0-9]+")


@dataclass(frozen=True)
class AppStatusSnapshot:
    version: Optional[int]
    t_ms: Optional[int]
    statuses: Optional[Tuple[int, ...]]
    received: float
    phase: str
    error: Optional[str] = None
    raw_statuses: Tuple[str, ...] = ()


def unsigned(text, maximum, name):
    if not _UINT.fullmatch(text):
        raise ValueError(f"{name}: unsigned decimal integer required")
    value = int(text)
    if value > maximum:
        raise ValueError(f"{name}: out of range")
    return value


def status_values(fields, startup=False):
    if len(fields) != 8:
        raise ValueError("app status: exactly eight physical channels required")
    result = []
    for channel, text in enumerate(fields):
        value = unsigned(text, 0xFFFF, f"app_ch{channel}_status")
        if value & ~SUPPORTED_MASK:
            raise ValueError(f"CH{channel}: unsupported app status bits")
        check = value & CHECK_MASK
        if check and check & (check - 1):
            raise ValueError(f"CH{channel}: conflicting startup results")
        if value & RECOVERING and value & SETTLING:
            raise ValueError(f"CH{channel}: recovering and settling conflict")
        if value & MOTION_VALID and value & (RECOVERING | SETTLING):
            raise ValueError(f"CH{channel}: unavailable channel marked valid")
        if value & MOTION_DETECTED and not value & MOTION_VALID:
            raise ValueError(f"CH{channel}: motion flag requires a valid sample")
        if startup and value & (MOTION_VALID | MOTION_DETECTED):
            raise ValueError(f"CH{channel}: startup status is not a sensor sample")
        result.append(value)
    return tuple(result)


def startup_status(line, received):
    """기동 행의 오류도 관측 자료로 반환한다. 제어용 표본을 만들지 않는다."""
    version = t_ms = None
    fields = ()
    try:
        parts = next(csv.reader([line], strict=True))
        fields = tuple(parts[3:])
        if len(parts) != 11 or parts[0] != "#APP_STATUS":
            raise ValueError("startup status: expected 11 fields")
        version = unsigned(parts[1], 0xFFFFFFFF, "app status version")
        if version != APP_STATUS_VERSION:
            raise ValueError(f"unsupported app status version: {version}")
        t_ms = unsigned(parts[2], 0xFFFFFFFF, "startup t_ms")
        values = status_values(fields, startup=True)
        return AppStatusSnapshot(version, t_ms, values, received, "startup", raw_statuses=fields)
    except (ValueError, csv.Error, StopIteration) as exc:
        return AppStatusSnapshot(version, t_ms, None, received, "startup", str(exc), fields)


def stream_status(fields, t_ms, received, row, channel_map, header_error=None):
    """기존 광센서 행이 검증된 뒤에만 부른다. 추가 상태 오류는 분리한다."""
    fields = tuple(fields)
    try:
        if header_error:
            raise ValueError(header_error)
        values = status_values(fields)
        for name, channel in channel_map.items():
            if bool(values[channel] & MOTION_VALID) != bool(row[name + "_ok"]):
                raise ValueError(f"CH{channel}: app validity differs from corporate ok")
        return AppStatusSnapshot(APP_STATUS_VERSION, t_ms, values, received, "stream", raw_statuses=fields)
    except ValueError as exc:
        return AppStatusSnapshot(APP_STATUS_VERSION, t_ms, None, received, "stream", str(exc), fields)
