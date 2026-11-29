"""Motion schema 2/3 parser extracted from Hold at 6b2ef73.

Preserves optical validation, source-clock wrap/reset rules and optional app
status diagnostics. No serial, ROS, GUI, scenario or recording imports.
"""
from __future__ import annotations

import csv
import math
from dataclasses import dataclass
from typing import Dict, Optional, Tuple

from .motion_status import APP_STATUS_FIELDS, AppStatusSnapshot, startup_status, stream_status

class ProtocolFault(RuntimeError):
    """Framing/schema/clock fault: terminate this connection rather than reinterpret."""


class MotionHeaderFault(ProtocolFault):
    """An identified Motion header was malformed or changed on this connection."""


SLIP_DEADBAND_CPS = 10.0

FAST_SLIP_SPEED_CPS = 300.0

SUPPORTED_SCHEMA_VERSIONS = (2, 3)

SENSOR_NAMES = "L_TL L_TR L_BL L_BR R_TL R_TR R_BL R_BR".split()

BASE_FIELDS = ("t_ms dt_ms slip_speed_cps slip_score system_coherence lr_balance "
               "left_slip_speed_cps left_slip_score left_coherence left_vx_cps left_vy_cps left_omega_cps_per_mm "
               "right_slip_speed_cps right_slip_score right_coherence right_vx_cps right_vy_cps right_omega_cps_per_mm "
               "overflow_count valid_count").split()

DETAIL_FIELDS = "ok dx dy raw_dx raw_dy slip_speed_cps slip_score quality iqa status".split()

GLOBAL_FIELDS = ("schema_version frame_seq slip_detected slip_valid sample_period_ms scan_us compute_us "
                 "previous_work_us overrun_count tx_dropped_rows metric_enabled").split()

BOARD_FIELDS = ("slip_detected motion_mode vector_count overflow_count fit_valid fit_error_cps fit_error_rel "
                "fit_baseline_mm translation_vx_cps translation_vy_cps translation_speed_cps translation_score "
                "rotation_speed_cps rotation_score direction_deg direction_valid direction_is_metric "
                "alignment_used timing_valid read_skew_us window_skew_us dt_spread_ratio "
                "fit_reference_offset_us fit_age_us physical_valid vx_mm_s vy_mm_s translation_mm_s "
                "omega_rad_s omega_deg_s fit_error_mm_s").split()

TIMING_FIELDS = "mux_ch dt_us read_offset_us mid_offset_us read_duration_us".split()

EXPECTED_HEADER = (BASE_FIELDS + [f"{s}_{f}" for s in SENSOR_NAMES for f in DETAIL_FIELDS]
                   + GLOBAL_FIELDS + [f"{b}_{f}" for b in ("left", "right") for f in BOARD_FIELDS]
                   + [f"{s}_{f}" for s in SENSOR_NAMES for f in TIMING_FIELDS])

OPTICAL_FIELDS = frozenset(EXPECTED_HEADER)

CHANNEL_MAP = dict(zip(SENSOR_NAMES, [0, 2, 1, 3, 4, 6, 5, 7]))

def bounded_score(speed):
    return max(0.0, min(1.0, (speed - SLIP_DEADBAND_CPS) / (FAST_SLIP_SPEED_CPS - SLIP_DEADBAND_CPS)))

def finite(row, name, lo=-math.inf, hi=math.inf):
    value = row[name]
    if not math.isfinite(value) or not lo <= value <= hi:
        raise ValueError(f"Invalid {name}={value}")
    return value

def integer(row, name, lo, hi):
    value = finite(row, name, lo, hi)
    if value != int(value):
        raise ValueError(f"Non-integer {name}")
    return int(value)

@dataclass(frozen=True)
class MotionSample:
    row: Dict[str, float]
    received: float
    source_time: float          # Arduino 경과 시간으로 추정한 시각이며 호스트와 동기화된 시각이 아님
    seq: int
    gap: int
    interval_sec: float
    raw_columns: Tuple[str, ...] = ()
    app_status: Optional[AppStatusSnapshot] = None

    def age(self, now):
        return max(now - self.received, now - self.source_time)

class SourceClock:
    """연결 전체의 최소 시각 차이를 유지하며 파지마다 초기화하지 않습니다.

    관측한 최소 지연에 비해 수신 버퍼 지연이 늘어났는지 검사합니다.
    단방향 CSV만으로 장치 간 고정 통신 지연을 정확히 측정할 수는 없습니다.
    """
    def __init__(self):
        self.last_ms = self.last_seq = None
        self.elapsed_ms = 0
        self.offset = None

    def observe(self, ms, seq, received):
        gap = 0
        if self.last_seq is not None:
            gap = (seq - self.last_seq) & 0xFFFFFFFF
            delta = (ms - self.last_ms) & 0xFFFFFFFF
            if gap == 0:
                raise ValueError("Duplicate frame")
            if gap >= 0x80000000 or delta >= 0x80000000 or delta == 0:
                raise ProtocolFault("Arduino reset/out-of-order timestamps; restart experiment")
            self.elapsed_ms += delta
        self.last_seq, self.last_ms = seq, ms
        candidate = received - self.elapsed_ms / 1000.0
        self.offset = candidate if self.offset is None else min(self.offset, candidate)
        return self.offset + self.elapsed_ms / 1000.0, gap

class MotionParser:
    def __init__(self):
        self.header = None
        self.optical_columns = None
        self.time_column = None
        self.clock = SourceClock()
        self.canonical_columns = None
        self.app_columns = None
        self.app_header_error = None

    def parse(self, line, received):
        line = line.strip()
        if line == "#APP_STATUS" or line.startswith("#APP_STATUS,"):
            return startup_status(line, received)
        if not line or line.startswith("#"):
            if line.startswith("# ERROR"):
                raise ProtocolFault(line)
            return None
        parts = next(csv.reader([line], strict=True))
        # 헤더를 읽은 뒤에는 CS8 데이터 값이 우연히 t_ms여도
        # 정상 데이터 행을 새로운 헤더로 잘못 해석하지 않습니다.
        if "t_ms" in parts and (
                self.header is None or OPTICAL_FIELDS.issubset(parts)
                or (self.time_column < len(parts) and parts[self.time_column] == "t_ms")):
            # Invalid app suffixes are observation errors; corporate fields stay strict.
            app_suffix = parts[:213] == EXPECTED_HEADER and any(
                name.startswith("app_ch") for name in parts[213:])
            # A damaged suffix may repeat an optical name. It must not replace
            # the already verified corporate prefix or stop its control stream.
            corporate_header = parts[:213] if app_suffix else parts
            if not OPTICAL_FIELDS.issubset(corporate_header) or any(
                    corporate_header.count(name) != 1 for name in EXPECTED_HEADER):
                raise MotionHeaderFault("Need Motion schema-2/3 header (213 required optical columns)")
            if len(parts) != len(set(parts)) and not app_suffix:
                raise MotionHeaderFault("Need Motion schema-2/3 header (213 required optical columns)")
            if self.header is not None and self.header != parts:
                raise MotionHeaderFault("CSV schema changed during run")
            self.header = parts
            self.time_column = parts.index("t_ms")
            self.optical_columns = [(name, index) for index, name in enumerate(corporate_header)
                                    if name in OPTICAL_FIELDS]
            self.canonical_columns = [corporate_header.index(name) for name in EXPECTED_HEADER]
            self.app_columns = None
            self.app_header_error = None
            if app_suffix:
                self.app_columns = list(range(213, len(parts)))
                if parts != EXPECTED_HEADER + list(APP_STATUS_FIELDS):
                    self.app_header_error = "app status v1 requires the exact eight-field suffix"
            return None
        if self.header is None:
            return None             # HEADER를 기다리며 예전 100열 형식으로 추측해서 읽지 않음
        if len(parts) != len(self.header):
            raise ValueError("CSV row length mismatch")
        # 전체 행 길이는 위에서 검사하되 CS8 값은 숫자로 변환하거나 사용하지 않습니다.
        # CS8의 nan, 무효 측정값, 압력 제한 플래그도 광센서 판단에 영향을 주지 않습니다.
        row = {name: float(parts[index]) for name, index in self.optical_columns}
        if any(math.isinf(v) for v in row.values()):
            raise ValueError("Infinite CSV value")
        schema = integer(row, "schema_version", 0, 0xFFFFFFFF)
        if schema not in SUPPORTED_SCHEMA_VERSIONS:
            raise ProtocolFault(f"Unsupported firmware schema: {schema}; expected 2 or 3")
        ms = integer(row, "t_ms", 0, 0xFFFFFFFF)
        seq = integer(row, "frame_seq", 0, 0xFFFFFFFF)
        integer(row, "slip_detected", -1, 1)
        integer(row, "slip_valid", 0, 1)
        integer(row, "metric_enabled", 0, 1)
        integer(row, "valid_count", 0, 8)
        integer(row, "overflow_count", 0, 8)
        for key in ("slip_score", "left_slip_score", "right_slip_score"):
            finite(row, key, 0, 1)
        for key in ("slip_speed_cps", "sample_period_ms", "scan_us", "compute_us", "dt_ms"):
            finite(row, key, 0)
        for key in ("overrun_count", "tx_dropped_rows"):
            integer(row, key, 0, 0xFFFFFFFF)
        valid_total = overflow_total = 0
        intervals = []
        for board, names in (("left", SENSOR_NAMES[:4]), ("right", SENSOR_NAMES[4:])):
            valid = overflow = 0
            for name in names:
                if integer(row, name + "_mux_ch", 0, 7) != CHANNEL_MAP[name]:
                    raise ProtocolFault("Unexpected mux mapping: " + name)
                ok = integer(row, name + "_ok", 0, 1)
                iqa = integer(row, name + "_iqa", 0, 255)
                status = integer(row, name + "_status", 0, 255)
                if ok and iqa == 255:
                    raise ValueError("IQA=255 sample marked valid")
                valid += ok
                overflow += bool(ok and status & 0x18)
                if ok:
                    intervals.append(finite(row, name + "_dt_us", 1000, 100000) / 1e6)
            if integer(row, board + "_overflow_count", 0, 4) != overflow:
                raise ValueError("Board overflow count mismatch")
            if integer(row, board + "_vector_count", 0, 4) != valid - overflow:
                raise ValueError("Board vector count mismatch")
            valid_total += valid
            overflow_total += overflow
            for suffix in ("fit_valid", "timing_valid", "alignment_used", "physical_valid",
                           "direction_valid", "direction_is_metric"):
                integer(row, board + "_" + suffix, 0, 1)
            integer(row, board + "_slip_detected", -1, 1)
            integer(row, board + "_motion_mode", 0, 9)
            finite(row, board + "_slip_speed_cps", 0)
            # Python 속도 기준과 Arduino score 변환 기준이 서로 다른 경우를 검출합니다.
            if not overflow and abs(row[board + "_slip_score"] - bounded_score(row[board + "_slip_speed_cps"])) > 0.015:
                raise ProtocolFault("Score scale mismatch; check Arduino/Python deadband and 300 cps")
        if valid_total != row["valid_count"] or overflow_total != row["overflow_count"]:
            raise ValueError("System sensor counts mismatch")
        if abs(row["slip_score"] - max(row["left_slip_score"], row["right_slip_score"])) > 0.002:
            raise ValueError("System score mismatch")
        source_time, gap = self.clock.observe(ms, seq, received)
        app = None
        if self.app_columns is not None:
            app = stream_status([parts[index] for index in self.app_columns], ms, received,
                                row, CHANNEL_MAP, self.app_header_error)
        raw = tuple(parts[index] for index in self.canonical_columns)
        return MotionSample(row, received, source_time, seq, gap, max(intervals, default=0.0), raw, app)
