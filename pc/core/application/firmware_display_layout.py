"""Row-major display templates declared by the local firmware catalog."""

from __future__ import annotations

from dataclasses import dataclass


@dataclass(frozen=True)
class FirmwareDisplayLayout:
    rows: int
    cols: int
    channels: tuple[int, ...]

    @classmethod
    def from_manifest(cls, value: object, expected_channels: tuple[int, ...] | None) -> FirmwareDisplayLayout:
        if not isinstance(value, dict) or value.keys() != {"rows", "cols", "channels"}:
            raise ValueError("invalid display layout")
        rows, cols, channels = value["rows"], value["cols"], value["channels"]
        if (type(rows) is not int or type(cols) is not int or not 1 <= rows <= 256 or not 1 <= cols <= 256
                or not isinstance(channels, list) or not 1 <= len(channels) <= 256 or rows * cols != len(channels)
                or any(type(channel) is not int or not 0 <= channel <= 255 for channel in channels)
                or tuple(sorted(channels)) != expected_channels):
            raise ValueError("display layout must place every expected channel exactly once")
        return cls(rows, cols, tuple(channels))

    def as_payload(self) -> dict:
        return {"rows": self.rows, "cols": self.cols, "channels": list(self.channels)}
