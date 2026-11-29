"""Metadata for a header accepted by a sensor parser on its current connection."""

from __future__ import annotations

from dataclasses import dataclass


@dataclass(frozen=True)
class SensorHeader:
    protocol_id: str
    channel_ids: tuple[int, ...]
    columns: tuple[str, ...]
    layout: str | None = None
    layout_rev: int | None = None
    aliases: tuple[tuple[str, int], ...] = ()
    algorithm: str | None = None
    algorithm_rev: int | None = None

    def as_layout(self) -> dict:
        return {"protocol_id": self.protocol_id, "channel_ids": list(self.channel_ids),
                "layout": self.layout, "layout_rev": self.layout_rev, "aliases": dict(self.aliases)}
