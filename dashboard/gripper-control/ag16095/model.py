"""Validated units and settings shared by the driver, controller and GUI bridge."""

from dataclasses import asdict, dataclass, fields, replace
from math import isfinite


def integer(value: object, name: str, lower: int, upper: int) -> int:
    if type(value) is not int or not lower <= value <= upper:
        raise ValueError(f"{name} must be an integer in [{lower}, {upper}]")
    return value


def number(value: object, name: str, lower: float, upper: float) -> float:
    if type(value) not in (int, float) or not isfinite(value) or not lower <= value <= upper:
        raise ValueError(f"{name} must be finite and in [{lower}, {upper}]")
    return float(value)


@dataclass(frozen=True)
class ControlSettings:
    """Raw position is per-mille, force is the vendor's command percentage, not N."""

    force_percent: int = 20
    min_position_raw: int = 0
    max_position_raw: int = 1000
    closing_direction: int | None = None
    correction_step_raw: int = 5
    max_corrections: int = 3
    max_total_correction_raw: int = 15
    min_command_interval_ms: float = 20.0
    max_sensor_age_ms: float = 10.0
    max_feedback_age_ms: float = 50.0
    motion_timeout_ms: float = 3000.0

    def __post_init__(self):
        integer(self.force_percent, "force_percent", 20, 100)
        integer(self.min_position_raw, "min_position_raw", 0, 1000)
        integer(self.max_position_raw, "max_position_raw", 0, 1000)
        if self.min_position_raw >= self.max_position_raw:
            raise ValueError("min_position_raw must be less than max_position_raw")
        if self.closing_direction is not None:
            integer(self.closing_direction, "closing_direction", -1, 1)
            if self.closing_direction == 0:
                raise ValueError("closing_direction must be -1, +1 or null")
        integer(self.correction_step_raw, "correction_step_raw", 1, 1000)
        integer(self.max_corrections, "max_corrections", 1, 1000)
        integer(self.max_total_correction_raw, "max_total_correction_raw", 1, 1000)
        for name in ("min_command_interval_ms", "max_sensor_age_ms", "max_feedback_age_ms"):
            number(getattr(self, name), name, 0.1, 60000)
        number(self.motion_timeout_ms, "motion_timeout_ms", 1, 60000)

    def updated(self, changes: dict) -> "ControlSettings":
        if not isinstance(changes, dict):
            raise ValueError("settings must be an object")
        unknown = set(changes) - {field.name for field in fields(self)}
        if unknown:
            raise ValueError(f"unknown settings: {', '.join(sorted(unknown))}")
        return replace(self, **changes)

    def to_dict(self) -> dict:
        return asdict(self)


@dataclass(frozen=True)
class Calibration:
    """Explicit measured (raw, jaw gap in mm) points. No inferred 95-mm mapping."""

    points: tuple[tuple[int, float], ...]

    def __post_init__(self):
        if not isinstance(self.points, (list, tuple)) or any(
            not isinstance(point, (list, tuple)) for point in self.points
        ):
            raise ValueError("calibration must be an array of [raw, gap_mm] points")
        points = tuple(tuple(point) for point in self.points)
        if len(points) < 2:
            raise ValueError("at least two calibration points required")
        for point in points:
            if len(point) != 2:
                raise ValueError("each calibration point is [raw, gap_mm]")
            integer(point[0], "calibration raw", 0, 1000)
            number(point[1], "calibration gap_mm", 0, 95)
        if any(b[0] <= a[0] for a, b in zip(points, points[1:])):
            raise ValueError("calibration raw values must increase")
        sign = 1 if points[-1][1] > points[0][1] else -1
        if any((b[1] - a[1]) * sign <= 0 for a, b in zip(points, points[1:])):
            raise ValueError("calibration gaps must be strictly monotonic")
        object.__setattr__(self, "points", points)

    @property
    def closing_direction(self) -> int:
        return -1 if self.points[-1][1] > self.points[0][1] else 1

    def gap_mm(self, raw: int) -> float | None:
        integer(raw, "position_raw", 0, 1000)
        for (x0, y0), (x1, y1) in zip(self.points, self.points[1:]):
            if x0 <= raw <= x1:
                return y0 + (y1 - y0) * (raw - x0) / (x1 - x0)
        return None  # Never extrapolate an unmeasured tip/linkage range.

    def position_raw(self, gap_mm: float) -> int:
        number(gap_mm, "gap_mm", 0, 95)
        for (x0, y0), (x1, y1) in zip(self.points, self.points[1:]):
            if min(y0, y1) <= gap_mm <= max(y0, y1):
                return round(x0 + (x1 - x0) * (gap_mm - y0) / (y1 - y0))
        raise ValueError("gap_mm is outside the measured calibration range")
