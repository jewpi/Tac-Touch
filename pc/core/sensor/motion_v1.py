"""Named Motion v1 rows and the FULL observation boundary."""

from __future__ import annotations

from dataclasses import dataclass
from types import MappingProxyType
from typing import Mapping
import re
import time

from .motion_parser import SourceClock


UINT32 = 0xFFFFFFFF
CONTROL_BYTES = 255
ROW_BYTES = 4096
MAX_FULL_MS = 104_317
MOTION_VALID, IQA_VALID, QUALIFIED, OVERFLOW = (1, 2, 4, 8)
_ID = re.compile(r"[0-9a-f]{32}")
_TOKEN = re.compile(r"[a-zA-Z][a-zA-Z0-9_-]{0,63}")
_INT = re.compile(r"-?(?:0|[1-9][0-9]*)")
_VERDICTS = ("pass", "fail", "not_tested")
_FAILURES = {"timeout", "bus_error", "disconnected", "transport_error"}
_ERROR_REASONS = {"booting", "duplicate", "busy", "incomplete", "not_streaming", "tx_busy"}


def _bounded_int(value, lo, hi):
    if len(value) > 11 or not _INT.fullmatch(value) or not lo <= int(value) <= hi:
        raise ValueError("Motion integer is outside its declared range")
    return int(value)


def _fields(line, tag):
    parts = line.split(" ")
    if parts[0] != tag or len(line) > CONTROL_BYTES:
        raise ValueError("invalid Motion control line")
    fields = {}
    for part in parts[1:]:
        key, _, value = part.partition("=")
        if not key or not value or key in fields:
            raise ValueError("invalid Motion control field")
        fields[key] = value
    return fields


@dataclass(frozen=True)
class MotionIdentity:
    layout: str
    layout_rev: int
    algo: str
    algo_rev: int
    channels: tuple[int, ...]

    @classmethod
    def parse(cls, line):
        fields = _fields(line, "#MOTION")
        if (fields.keys() != {"v", "layout", "layout_rev", "algo", "algo_rev", "status_v", "channels"}
                or fields["v"] != "1" or fields["status_v"] != "1"
                or not _TOKEN.fullmatch(fields["layout"]) or not _TOKEN.fullmatch(fields["algo"])):
            raise ValueError("unsupported Motion identity or status version")
        channels = tuple(_bounded_int(item, 0, 31) for item in fields["channels"].split(","))
        if not 1 <= len(channels) <= 8 or len(set(channels)) != len(channels):
            raise ValueError("invalid Motion channel list")
        algo_rev = _bounded_int(fields["algo_rev"], 0, UINT32)
        if fields["algo"] == "none" and algo_rev != 0:
            raise ValueError("invalid uncomputed Motion algorithm revision")
        return cls(fields["layout"], _bounded_int(fields["layout_rev"], 0, UINT32),
                   fields["algo"], algo_rev, channels)


class MotionV1Parser:
    def __init__(self, identity, header):
        self.identity = identity
        self.header = tuple(header.split(","))
        self.clock = SourceClock()
        columns = set(self.header)
        names = {"time_ms", "frame_seq"}
        for ch in identity.channels:
            names.update(f"ch{ch}_{suffix}" for suffix in ("raw_dx", "raw_dy", "iqa", "status"))
        if (len(header) > ROW_BYTES or len(columns) != len(self.header)
                or not names.issubset(columns) or not all(_TOKEN.fullmatch(name) for name in self.header)):
            raise ValueError("invalid Motion v1 header")

    def parse(self, line, received):
        columns = line.split(",")
        if len(line) > ROW_BYTES or len(columns) != len(self.header):
            raise ValueError("Motion v1 row length mismatch")
        values = dict(zip(self.header, columns))
        if any(not value.isascii() or value and not value.isprintable() for value in columns):
            raise ValueError("invalid Motion v1 row character")
        ms = _bounded_int(values["time_ms"], 0, UINT32)
        sequence = _bounded_int(values["frame_seq"], 0, UINT32)
        channels = []
        for ch in self.identity.channels:
            prefix = f"ch{ch}_"
            status = _bounded_int(values[prefix + "status"], 0, 15)
            if not status & QUALIFIED and status & (MOTION_VALID | IQA_VALID):
                raise ValueError("unqualified Motion channel marked valid")
            dx, dy, iqa = (values[prefix + field] for field in ("raw_dx", "raw_dy", "iqa"))
            if status & MOTION_VALID:
                dx, dy = _bounded_int(dx, -2048, 2047), _bounded_int(dy, -2048, 2047)
            elif dx or dy:
                raise ValueError("invalid Motion axes must be blank")
            if status & IQA_VALID:
                iqa = _bounded_int(iqa, 0, 255)
            elif iqa:
                raise ValueError("invalid Motion IQA must be blank")
            channels.append({"channel_id": ch, "dx": dx if dx != "" else None, "dy": dy if dy != "" else None,
                             "iqa": iqa if iqa != "" else None, "read_ok": bool(status & MOTION_VALID and not status & OVERFLOW),
                             "quality_valid": bool(status & IQA_VALID), "suspect_fail": False,
                             "tip_dx": None, "tip_dy": None, "frame_avg": None, "shutter": None,
                             "status": None, "motion_status": status, "motion_quality": None})
        source_time, gap = self.clock.observe(ms, sequence, received)
        return {"source_profile": "motion", "motion_wire_version": 1, "sequence": sequence, "time_ms": ms,
                "source_time_us": round(source_time * 1e6), "source_gap": gap,
                "layout": self.identity.layout, "layout_rev": self.identity.layout_rev,
                "algo": self.identity.algo, "algo_rev": self.identity.algo_rev, "status_v": 1,
                "channels": channels, "raw_motion": values}


@dataclass(frozen=True)
class FullEvent:
    kind: str
    request_id: str
    fields: Mapping[str, str | int]
    rx_seq: int
    t_host_us: int
    collection_epoch: int
    channels: tuple[tuple[int, str], ...] = ()
    detail: str | None = None


class MotionFullTransport:
    """A single-link FULL execution observer. Call on the connection poll owner."""

    REPLY_TIMEOUT = 2.0
    REPORT_GRACE = 5.0

    def __init__(self, writer, on_event, *, enabled=False, recovery_required=False, clock=time.monotonic):
        self.writer, self.on_event, self.enabled, self.clock = writer, on_event, enabled, clock
        self.uncertain = recovery_required
        self.incomplete = False
        self.awaiting_fresh = False
        self.no_qualified_channels = False
        self.collection_epoch = self.fence_seq = 0
        self.request_id = self.last_id = None
        self._receipt = None
        self._acknowledged = False
        self._expected = ()
        self._channels = []
        self._deadline = 0
        self._started = 0

    @property
    def measurements_blocked(self):
        return bool(self.request_id or self._receipt or self.uncertain or self.incomplete)

    @property
    def blocked(self):
        return self.measurements_blocked or self.awaiting_fresh or self.no_qualified_channels

    def request(self, request_id, channels):
        if not self.enabled:
            raise ValueError("Motion FULL transmission disabled")
        if not isinstance(request_id, str) or not _ID.fullmatch(request_id):
            raise ValueError("Motion FULL id requires 32 lowercase hex characters")
        if self.measurements_blocked or request_id == self.last_id:
            raise ValueError("Motion FULL requires an idle link and a new ID")
        if not channels:
            raise ValueError("Motion FULL requires an accepted v1 header")
        started = self.clock()
        receipt = self.writer.submit(f"FULL {request_id}\n".encode("ascii"))
        self._started = started
        self._deadline = self._started + self.REPLY_TIMEOUT
        self.request_id = self.last_id = request_id
        self._expected = tuple(sorted(channels))
        self._acknowledged = False
        self._channels = []
        self._receipt = receipt
        return receipt

    def _event(self, kind, fields=None, seq=0, received=0, detail=None):
        self.on_event(FullEvent(kind, self.last_id, MappingProxyType(fields or {}), seq, received,
                                self.collection_epoch, tuple(self._channels), detail))

    def fault(self, detail, seq=0, received=0):
        if self.request_id is not None or self._receipt is not None:
            self.uncertain = True
            self.awaiting_fresh = False
            self.request_id = self._receipt = None
            self._event("error", seq=seq, received=received, detail=detail)

    def tick(self, *, check_deadline=True):
        receipt = self._receipt
        if receipt is not None and receipt.done.is_set():
            if receipt.error:
                self.fault(receipt.error)
                return
            self._receipt = None
        if check_deadline and self.request_id is not None and self.clock() >= self._deadline:
            self.fault("Motion FULL response deadline exceeded")

    def receive(self, line, seq, received):
        if self.request_id is None:
            return
        try:
            fields = _fields(line, "#FULL")
            event, request_id = fields.pop("event"), fields.pop("id")
            if not _ID.fullmatch(request_id):
                raise ValueError("invalid Motion FULL response ID")
            if request_id != self.request_id or received / 1e6 < self._started:
                return
            if received / 1e6 >= self._deadline:
                raise ValueError("late Motion FULL response")
            if event == "ERROR" and fields.keys() == {"reason"} and fields["reason"] in _ERROR_REASONS:
                # A duplicate rejection cannot prove that the original was unaccepted,
                # even if the original ACK is still in flight.
                if fields["reason"] == "duplicate":
                    return
                if not self._acknowledged:
                    self.request_id = None
                    if fields["reason"] == "incomplete":
                        self.incomplete = True
                    self._event("rejected", fields, seq, received)
                    return
            elif event == "ACK" and fields.keys() == {"deadline_ms"} and not self._acknowledged:
                fields["deadline_ms"] = _bounded_int(fields["deadline_ms"], 1, MAX_FULL_MS)
                self._deadline = received / 1e6 + fields["deadline_ms"] / 1000 + self.REPORT_GRACE
                self._acknowledged = True
                self._boundary(seq, received)
                self._event("ack", fields, seq, received)
                return
            elif event == "CH" and fields.keys() == {"ch", "verdict"} and self._acknowledged:
                fields["ch"] = _bounded_int(fields["ch"], 0, 31)
                if (len(self._channels) >= len(self._expected)
                        or fields["ch"] != self._expected[len(self._channels)] or fields["verdict"] not in _VERDICTS):
                    raise ValueError("unexpected Motion FULL channel or verdict")
                self._channels.append((fields["ch"], fields["verdict"]))
                self._event("channel", fields, seq, received)
                return
            elif event == "END" and self._acknowledged:
                self._finish(fields, seq, received)
                return
            raise ValueError("invalid Motion FULL response order or fields")
        except (ValueError, KeyError) as exc:
            self.fault(str(exc), seq, received)

    def _boundary(self, seq, received):
        self.fence_seq = seq
        self.collection_epoch += 1
        self._event("boundary", seq=seq, received=received)

    def _finish(self, fields, seq, received):
        if fields.keys() != {"result", "committed", "incomplete", *_VERDICTS}:
            raise ValueError("invalid Motion FULL terminal fields")
        if len(self._channels) != len(self._expected):
            raise ValueError("Motion FULL END lacks complete channel results")
        for verdict in _VERDICTS:
            fields[verdict] = _bounded_int(fields[verdict], 0, len(self._expected))
            if fields[verdict] != sum(value == verdict for _, value in self._channels):
                raise ValueError("Motion FULL terminal totals disagree")
        fields["committed"] = _bounded_int(fields["committed"], 0, 1)
        fields["incomplete"] = _bounded_int(fields["incomplete"], 0, 1)
        complete = fields["result"] == "complete"
        if (not complete and fields["result"] not in _FAILURES
                or fields["committed"] != complete or fields["incomplete"] == complete
                or complete and fields["not_tested"]):
            raise ValueError("inconsistent Motion FULL terminal state")
        self.incomplete = bool(fields["incomplete"])
        self.no_qualified_channels = complete and fields["pass"] == 0
        self.awaiting_fresh = complete and fields["pass"] > 0
        self.request_id = None
        self._boundary(seq, received)
        self._event("terminal", fields, seq, received)

    def accept_measurement(self, payload, seq, received):
        if self.measurements_blocked or self.no_qualified_channels or seq <= self.fence_seq:
            return False
        if self.awaiting_fresh:
            if not any(channel["read_ok"] for channel in payload["channels"]):
                return False
            self.awaiting_fresh = False
            self._event("fresh", seq=seq, received=received)
        return True
