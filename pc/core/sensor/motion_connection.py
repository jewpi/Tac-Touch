"""Explicit Motion transport adapter. Ordinary CSV connections remain read-only.

The START/HEADER/STOP handshake, optical parser and clock rules are extracted
from the 6b2ef73 Hold path. This module never imports or starts a scenario.
"""

from __future__ import annotations

import csv
import math
import time
import uuid
from dataclasses import asdict

from .headers import SensorHeader
from .line_reader import SerialLineReader, now_us, open_serial
from .motion_parser import MotionHeaderFault, MotionParser, MotionSample, ProtocolFault, SENSOR_NAMES, CHANNEL_MAP, EXPECTED_HEADER
from .motion_status import AppStatusSnapshot
from .motion_v1 import MotionIdentity, MotionV1Parser, MotionFullTransport
from .serial_writer import SerialWriter


def open_motion_serial(port):
    return open_serial(port, baudrate=921600, timeout_s=0.02)


def frame_payload(sample: MotionSample) -> dict:
    def value(name):
        number = sample.row[name]
        return (int(number) if number.is_integer() else number) if math.isfinite(number) else None

    channels = []
    for name in SENSOR_NAMES:
        raw_x, raw_y = value(name + "_raw_dx"), value(name + "_raw_dy")
        if any(number is not None and (type(number) is not int or not -2048 <= number <= 2047) for number in (raw_x, raw_y)):
            raise ValueError("Motion raw displacement is outside signed12 range")
        channel = {"channel_id": CHANNEL_MAP[name], "dx": raw_x, "dy": raw_y,
                   "tip_dx": value(name + "_dx"), "tip_dy": value(name + "_dy"),
                   "read_ok": bool(sample.row[name + "_ok"]) and not (int(sample.row[name + "_status"]) & 0x18), "suspect_fail": False,
                   "frame_avg": None, "shutter": None, "iqa": value(name + "_iqa"),
                   "status": None, "quality_valid": None, "motion_status": value(name + "_status"),
                   "motion_quality": value(name + "_quality")}
        if sample.app_status and sample.app_status.statuses:
            channel["app_status"] = sample.app_status.statuses[CHANNEL_MAP[name]]
        channels.append(channel)
    return {"source_profile": "motion", "schema_version": int(sample.row["schema_version"]),
            "sequence": sample.seq, "time_ms": int(sample.row["t_ms"]), "channels": channels,
            "source_time_us": round(sample.source_time * 1e6), "source_gap": sample.gap,
            "raw_motion": dict(zip(EXPECTED_HEADER, sample.raw_columns))}


class MotionLineReader(SerialLineReader):
    def __init__(self, conn):
        super().__init__(conn, max_queue=256, max_line_bytes=16384, priority_line=self._is_control)
        self.has_sample = self.has_v1_header = self._header_next = False
        self.writer = SerialWriter(conn)

    def _is_control(self, line):
        is_identity = line == "#MOTION" or line.startswith("#MOTION ")
        is_control = self._header_next or is_identity or line == "#FULL" or line.startswith("#FULL ")
        self._header_next = is_identity
        return is_control

    def stop(self, timeout_s=1.5):
        if self._thread is None:
            self.writer.close()
        super().stop(timeout_s)

    def _run(self):
        try:
            self.conn.dtr = True
            self.conn.reset_input_buffer()
            self.writer.send(b"\nSTART\nHEADER\n")
            last_start = time.monotonic()
            while not self._stop.is_set():
                if getattr(self.conn, "in_waiting", 0) > 131072:
                    raise ProtocolFault("Serial backlog too large; feedback data may be obsolete")
                self.poll()
                if self.writer.error:
                    raise ProtocolFault(self.writer.error)
                if self.splitter.dropped:
                    raise ProtocolFault("Motion serial framing/ASCII error")
                current = time.monotonic()
                if not (self.has_sample or self.has_v1_header) and current - last_start >= 1.0:
                    self.writer.send(b"\nSTART\nHEADER\n")
                    last_start = current
        except Exception as exc:
            self.error = f"{type(exc).__name__}: {exc}"
        finally:
            try:
                self.writer.send(b"STOP\n")
            except Exception:
                pass
            finally:
                self.writer.close()


class MotionConnection:
    def __init__(self, emit, source="sensor:giga0", opener=open_motion_serial, on_sample=lambda source, sample: None,
                 on_fault=lambda source, reason: None, *, on_full=lambda source, event: None,
                 check_enabled=False, input_context="live"):
        self.emit, self.source, self.opener = emit, source, opener
        self.on_sample, self.on_fault, self.on_full = on_sample, on_fault, on_full
        self._full_context = input_context in {"live", "fake"}
        self._full_enabled = check_enabled and self._full_context
        self._recovery_required = False
        self._recovery_connection_id = None
        self._recovery_rx_after_us = None
        self._awaiting_recovery_sample = False
        self.physical_id = self.connection_id = None
        self.full = None
        self.state, self.port, self.detail = "disconnected", None, None
        self._conn = self._reader = None
        self._parser = MotionParser()
        self._v1 = self._pending_identity = None
        self._header_seq = 0
        self._invalid = self._queue_dropped = self._lost = 0
        self._sent = None
        self._last_sample_us = self._post_full_us = None
        self._opened_us = None
        self._verify_header = None

    @property
    def sensor_header(self):
        if self.state == "disconnected":
            return None
        if self._v1:
            return self._v1_header(self._v1)
        if self._parser.header:
            return SensorHeader("motion_legacy", tuple(sorted(CHANNEL_MAP.values())), tuple(self._parser.header))
        return None

    @staticmethod
    def _v1_header(parser):
        identity = parser.identity
        return SensorHeader("motion_v1", tuple(sorted(identity.channels)), parser.header,
                            identity.layout, identity.layout_rev, algorithm=identity.algo,
                            algorithm_rev=identity.algo_rev)

    def _check_header(self, header):
        if self._verify_header is not None:
            try:
                self._verify_header(header)
            except ValueError as exc:
                raise ProtocolFault(str(exc)) from exc

    @property
    def input_format(self):
        return "motion" if self._v1 or self._parser.header else None

    @property
    def hold_compatible(self):
        return bool(self._v1 is None and self._parser.header)

    @property
    def full_header_ready(self):
        return bool(self._v1 and self._conn is not None and self._reader and not self._reader.error
                    and self.state in {"connected", "no_data"} and self.full)

    @property
    def full_ready(self):
        return bool(self._full_enabled and self.full_header_ready
                    and not self.full.measurements_blocked and not self.full.awaiting_fresh)

    def request_full(self, request_id):
        if not self.full_header_ready:
            raise ValueError("Motion FULL requires a connected v1 header")
        return self.full.request(request_id, self._v1.identity.channels)

    @property
    def power_cycle_confirmation_ready(self) -> bool:
        return (self.full_header_ready and self.connection_id != self._recovery_connection_id
                and self.full.request_id is None and self.full._receipt is None
                and not self.full.awaiting_fresh)

    def confirm_power_cycle(self) -> bool:
        """Clear transport protection after the caller verifies a new connection."""
        if not self.power_cycle_confirmation_ready:
            return False
        self._recovery_required = self.full.uncertain = self.full.incomplete = False
        self._recovery_connection_id = None
        return True

    def fence_recovered_input(self):
        """Only a sample received after durable recovery can resume collection."""
        if self._recovery_rx_after_us is None:
            self._recovery_rx_after_us = now_us()
            self._last_sample_us = None
            self._post_full_us = self._recovery_rx_after_us
            self._awaiting_recovery_sample = True

    def open(self, port, *, physical_id=None, check_enabled=None, verify_header=None):
        if self._conn is not None:
            self.close()
        self._verify_header = verify_header
        self.physical_id, self.connection_id = physical_id, uuid.uuid4().hex
        self._recovery_rx_after_us = None
        self._awaiting_recovery_sample = False
        if check_enabled is not None:
            self._full_enabled = check_enabled and self._full_context
        self.port, self.detail, self.state = port, None, "connecting"
        self._parser = MotionParser()
        self._v1 = self._pending_identity = None
        self._header_seq = 0
        self._invalid = self._queue_dropped = self._lost = 0
        self._last_sample_us = self._post_full_us = None
        self._opened_us = now_us()
        self._link()
        try:
            self._conn = self.opener(port)
            self._reader = MotionLineReader(self._conn)
            self.full = MotionFullTransport(self._reader.writer, self._full_event,
                                            enabled=self._full_enabled, recovery_required=self._recovery_required)
            self._reader.start()
            self.state = "connected"
            self._link()
            return True
        except Exception as exc:
            self._release()
            self.state, self.detail = "disconnected", f"{type(exc).__name__}: {exc}"
            self._link()
            return False

    def link(self):
        channels = sorted(self._v1.identity.channels) if self._v1 else sorted(CHANNEL_MAP.values()) if self._parser.header else []
        return {"state": self.state, "port": self.port, "lost": self._lost,
                "invalid_lines": self._invalid, "profile_unknown": self.input_format is None,
                "channels": channels, "missing_channels": [], "detail": self.detail, "input_format": self.input_format}

    def _link(self):
        self._sent = self.link()
        self.emit("sensor/link", self.source, self._sent, now_us(), None)

    def _full_event(self, event):
        if (event.kind == "error" or event.kind == "terminal" and event.fields.get("incomplete")
                or event.kind == "rejected" and event.fields.get("reason") == "incomplete"):
            self._recovery_connection_id = self.connection_id
        if event.kind == "terminal":
            self._last_sample_us = None
            self._post_full_us = event.t_host_us
        self.on_full(self.source, event)

    def _process_control(self, record):
        line, seq = record.line, record.rx_seq
        header_attempt = self._pending_identity or line.startswith("#MOTION")
        try:
            if self._pending_identity:
                identity, identity_seq = self._pending_identity
                if seq != identity_seq + 1:
                    raise ValueError("Motion identity must be followed by its header")
                parser = MotionV1Parser(identity, line)
                self._check_header(self._v1_header(parser))
                if self._v1:
                    if (self._v1.identity, self._v1.header) != (parser.identity, parser.header):
                        raise ValueError("Motion identity or header changed during the connection")
                else:
                    self._v1, self._header_seq = parser, seq
                    self._reader.has_v1_header = True
                self._pending_identity = None
            elif line.startswith("#MOTION"):
                if self._parser.header:
                    raise ValueError("Motion protocol changed during the connection")
                self._pending_identity = (MotionIdentity.parse(line), seq)
            elif self._v1:
                self.full.receive(line, seq, record.t_host_us)
        except ValueError as exc:
            if header_attempt:
                self._check_header(None)
            raise ProtocolFault(str(exc)) from exc

    def _process_measurement(self, record):
        received_us, line = record.t_host_us, record.line
        sample = None
        if self._v1:
            if (record.rx_seq <= max(self._header_seq, self.full.fence_seq)
                    or self._recovery_rx_after_us is not None and received_us <= self._recovery_rx_after_us
                    or self.full.measurements_blocked or self.full.no_qualified_channels):
                return False
            if not line or line.startswith("#"):
                return False
            try:
                payload = self._v1.parse(line, received_us / 1e6)
            except ValueError:
                if self._verify_header is not None:
                    columns = set(line.split(","))
                    if "frame_seq" in columns and {"time_ms", "t_ms"} & columns:
                        self._check_header(None)
                raise
            if self._awaiting_recovery_sample:
                if not any(channel["read_ok"] for channel in payload["channels"]):
                    return False
                self._awaiting_recovery_sample = False
            if not self.full.accept_measurement(payload, record.rx_seq, received_us):
                return False
            payload.update(rx_seq=record.rx_seq, collection_epoch=self.full.collection_epoch)
            gap = payload["source_gap"]
        else:
            if self._pending_identity:
                return False
            before = self._parser.header
            try:
                sample = self._parser.parse(line, received_us / 1e6)
            except MotionHeaderFault:
                self._check_header(None)
                raise
            if before is None and self._parser.header is not None:
                self._check_header(self.sensor_header)
            if isinstance(sample, AppStatusSnapshot):
                self.emit("sensor/diagnostic", self.source, asdict(sample), received_us, sample.t_ms)
                return False
            if sample is None:
                return False
            payload, gap = frame_payload(sample), sample.gap

        self._last_sample_us = received_us
        self._lost += max(0, gap - 1)
        self._reader.has_sample = True
        self.state, self.detail = "connected", None
        self.emit("sensor/frame", self.source, payload, received_us, payload["time_ms"])
        if sample is not None:
            self.on_sample(self.source, sample)
        return True

    def poll(self):
        if self._reader is None:
            return 0
        reader = self._reader
        count = 0
        try:
            controls, measurements = reader.drain_ordered(200)
            if reader.error:
                raise ProtocolFault(reader.error)
            self.full.tick(check_deadline=False)
            for record in controls:
                self._process_control(record)
            self.full.tick()
            if reader.queue_dropped != self._queue_dropped:
                self._queue_dropped = reader.queue_dropped
                if not self.full.measurements_blocked:
                    self.on_fault(self.source, "Motion 수신 큐 유실")
            for record in measurements:
                try:
                    count += self._process_measurement(record)
                except (ValueError, csv.Error) as exc:
                    self._invalid += 1
                    self.on_fault(self.source, f"Motion 표본 거절: {exc}")
            last_data_us = self._last_sample_us or self._post_full_us
            timeout_us = 750_000 if last_data_us is not None else 60_000_000
            if (not self.full.measurements_blocked and self.state != "no_data"
                    and now_us() - (last_data_us or self._opened_us) > timeout_us):
                self.state, self.detail = "no_data", "Motion 센서 수신 시간 초과"
                self.on_fault(self.source, self.detail)
        except ProtocolFault as exc:
            self.on_fault(self.source, str(exc))
            self._release(str(exc))
            self.state, self.detail = "disconnected", str(exc)
        if self.link() != self._sent:
            self._link()
        return count

    def _release(self, detail="Motion connection closed during FULL"):
        if self.full:
            self.full.fault(detail)
            self._recovery_required |= self.full.uncertain or self.full.incomplete
        if self._reader:
            self._reader.stop()
            self._reader = None
        if self._conn:
            try:
                self._conn.close()
            finally:
                self._conn = None

    def close(self):
        self._release()
        self.state, self.detail = "disconnected", None
        self._link()
