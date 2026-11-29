"""MCU가 보낸 `csv`·`csv_v2` 프로필 한 줄을 sensor/frame payload로 바꾼다 (데이터 형식 2절).

시리얼·버스에 접근하지 않는다. 줄 나누기(-115)와 공통 필드(source·seq·t_host_us)는 호출하는 쪽이 붙인다.
"""

from __future__ import annotations

import re

from .headers import SensorHeader

FIELDS = ("dx", "dy", "frame_avg", "shutter", "iqa")
RANGES = ((-2048, 2047), (-2048, 2047), (0, 255), (0, 255), (0, 255))  # FIELDS 순서, 센서 출력 규격 2절
TIME_RANGE = (0, 2**32 - 1)  # uint32 millis()
SUSPECT_FAIL_VALUES = (0, 0, 0, 0, 255)  # 펌웨어가 읽기 실패 때 채우는 값 (makeInvalidValues)
# csv_v2 프로필은 같은 헤더의 v2 sentinel·v3 0 채움을 모두 받는다.
V2_INVALID = (-32768, -32768, -1, -1, -1)  # FIELDS 순서. 이 값은 범위 밖이어도 받는다
STATUS_RANGE = (0, 0xFFFF)
MOTION_VALID = 1
QUALITY_VALID = 2
_INT = re.compile(r"-?\d+")  # int()는 " 3"·"+3"·"1_0"도 받아서 따로 검사한다
_CH = re.compile(r"ch(\d+)_(?:dx|dy|frame_avg|shutter|iqa|status)")

Layout = list[tuple[int, list[int], int | None]]  # (channel_id, 5칸 위치, status 위치 또는 None)


def _header_layout(columns: list[str]) -> tuple[int, Layout] | None:
    """헤더 열 이름에서 time_ms 위치와 채널별 칸 위치를 찾는다. 모르는 열은 무시한다. 알 수 없는 헤더면 None.

    모든 채널에 chN_status가 있으면 csv_v2, 하나도 없으면 csv다. 일부만 있으면 알 수 없는 헤더로 본다.
    """
    if len(set(columns)) != len(columns):
        return None  # 같은 이름이 두 번이면 어느 칸이 맞는지 모른다
    index = {name: i for i, name in enumerate(columns)}
    if all(f in index for f in FIELDS):
        return index["time_ms"], [(0, [index[f] for f in FIELDS], None)]  # 1채널 원본 헤더 time_ms,dx,dy,...
    ids = sorted({int(m[1]) for c in columns if (m := _CH.fullmatch(c))})
    layout = [(k, [index.get(f"ch{k}_{f}") for f in FIELDS], index.get(f"ch{k}_status")) for k in ids]
    statuses = {status is None for _, _, status in layout}
    if not ids or any(None in cols for _, cols, _ in layout) or len(statuses) != 1:
        return None
    return index["time_ms"], layout


def _in_range(raw: tuple[int, ...], v2: bool) -> bool:
    # 경계값(-2048, 2047)도 원시값이다. 쓸지는 status로 정한다 (센서 출력 규격 2.6절).
    return all(lo <= v <= hi or (v2 and v == bad) for v, (lo, hi), bad in zip(raw, RANGES, V2_INVALID))


class CsvParser:
    """한 장치 연결의 CSV 줄을 차례로 받는다. 채널 수는 헤더 열 이름에서만 정한다."""

    def __init__(self, aliases: dict[str, int] | None = None, *, accept_alias_header=None) -> None:
        self._aliases = aliases or {}
        self._accept_alias_header = accept_alias_header
        self.header: SensorHeader | None = None
        self.header_columns: tuple[str, ...] | None = None
        self.channels: int | None = None  # None이면 프로필을 모름 (sensor/link.profile_unknown)
        self.profile: str | None = None  # "csv" / "csv_v2"
        self._layout: Layout = []
        self._time = 0
        self._width = 0
        self.invalid_lines = 0
        self.last_invalid_raw: str | None = None

    @property
    def channel_ids(self) -> list[int]:
        """헤더로 확인한 channel_id. 배치(config/layout)와 대조해 빠진 채널을 찾는 데 쓴다."""
        return [k for k, _, _ in self._layout]

    def _invalid(self, line: str) -> None:
        self.invalid_lines += 1
        self.last_invalid_raw = line[:200]

    def feed(self, line: str) -> tuple[str, object] | None:
        """("frame", payload) / ("info", 진단 글) / 버리면 None."""
        line = line.rstrip("\r\n")
        if not line:
            return None
        if line.startswith("#"):
            return ("info", line[1:].strip())
        columns = line.split(",")
        if "time_ms" in columns:  # 헤더는 위치와 상관없이 time_ms 열 이름으로 알아본다
            self.header_columns = tuple(columns)
            mapped = []
            used_aliases = {}
            for name in columns:
                prefix, _, suffix = name.partition("_")
                if prefix in self._aliases and suffix in (*FIELDS, "status"):
                    channel_id = self._aliases[prefix]
                    used_aliases[prefix] = channel_id
                    mapped.append(f"ch{channel_id}_{suffix}")
                else:
                    mapped.append(name)
            # A configured label supplies the complete channel. Mixing its
            # fields with the same numeric prefix makes the mapping ambiguous.
            raw_names = set(columns)
            ambiguous = any(
                any(f"{label}_{field}" not in raw_names for field in FIELDS)
                or any(f"ch{channel_id}_{field}" in raw_names for field in (*FIELDS, "status"))
                for label, channel_id in used_aliases.items()
            )
            found = None if ambiguous else _header_layout(mapped)
            if used_aliases and self._accept_alias_header is not None:
                # An already valid numeric header keeps the ordinary CSV interpretation.
                # The optional normal-connection adapter only claims a known named header.
                native = _header_layout(columns)
                alias_layout = found[1] if found else []
                alias_header = SensorHeader("csv_v2" if alias_layout[0][2] is not None else "csv",
                                            tuple(channel for channel, _, _ in alias_layout), self.header_columns,
                                            aliases=tuple(sorted(used_aliases.items()))) if alias_layout else None
                if native is not None or alias_header is None or not self._accept_alias_header(alias_header):
                    found = native
                    used_aliases = {}
            self._time, self._layout = found or (0, [])
            self.channels = len(self._layout) if found else None
            self.profile = None if not found else "csv_v2" if self._layout[0][2] is not None else "csv"
            self.header = (SensorHeader(self.profile, tuple(self.channel_ids), self.header_columns,
                                        aliases=tuple(sorted(used_aliases.items()))) if self.profile else None)
            self._width = len(columns)
            return None
        v2 = self.profile == "csv_v2"
        used = [self._time, *(i for _, cols, status in self._layout for i in (*cols, *([status] if v2 else [])))]
        if self.channels is None or len(columns) != self._width \
                or not all(_INT.fullmatch(columns[i]) for i in used):
            # 무효 행은 0으로 채우거나 열 수로 채널 수를 다시 정하지 않고 버린다 (데이터 형식 2절, -48 기대값).
            return self._invalid(line)
        time_ms = int(columns[self._time])
        rows = [(k, tuple(int(columns[i]) for i in cols), int(columns[status]) if v2 else None)
                for k, cols, status in self._layout]
        if not TIME_RANGE[0] <= time_ms <= TIME_RANGE[1] or any(
                not _in_range(raw, v2) or (v2 and not STATUS_RANGE[0] <= status <= STATUS_RANGE[1])
                for _, raw, status in rows):
            # 전송 중 글자가 깨져 범위를 벗어난 값은 감지에 넘기지 않는다.
            return self._invalid(line)
        channels = []
        for k, raw, status in rows:
            if v2:
                # 이동량은 MOTION_VALID 비트로만 쓴다. 비트가 켜졌는데 무효 표시값이면 쓰지 않는다.
                # CSV firmware EXCLUDED=256 is separate from the corporate Motion status byte.
                read_ok = bool(status & MOTION_VALID) and not (status & 256) and -32768 not in raw[:2]
                quality_valid = bool(status & QUALITY_VALID) and -1 not in raw[2:]
                channel = {"channel_id": k, "read_ok": read_ok, "quality_valid": quality_valid,
                           "suspect_fail": False, "status": status}
            else:
                channel = {"channel_id": k, "read_ok": None, "suspect_fail": raw == SUSPECT_FAIL_VALUES}
            channel.update(zip(FIELDS, raw))
            channels.append(channel)
        return ("frame", {"source_profile": self.profile, "time_ms": time_ms, "channels": channels})
