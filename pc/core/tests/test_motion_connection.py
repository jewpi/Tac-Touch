"""Motion schema/clock and explicit startup handshake, using a fake serial port."""

import json
import threading
import time
import unittest

from core.sensor.motion_connection import MotionConnection, frame_payload
from core.sensor.motion_parser import MotionParser, ProtocolFault, SourceClock, EXPECTED_HEADER, SENSOR_NAMES, CHANNEL_MAP


def motion_row(seq=1, ms=10, schema=3):
    row = dict.fromkeys(EXPECTED_HEADER, 0)
    row.update(t_ms=ms, frame_seq=seq, schema_version=schema, dt_ms=10, sample_period_ms=10,
               scan_us=100, compute_us=100, valid_count=8, slip_valid=1)
    for side in ("left", "right"):
        row[side + "_vector_count"] = 4
    for name in SENSOR_NAMES:
        row.update({name + "_mux_ch": CHANNEL_MAP[name], name + "_ok": 1, name + "_iqa": 70,
                    name + "_dt_us": 10000, name + "_dx": 2048, name + "_dy": 2,
                    name + "_raw_dx": -2048, name + "_raw_dy": 2})
    return row


def line(row):
    return ",".join(str(row[name]) for name in EXPECTED_HEADER)


class FakeMotionSerial:
    def __init__(self, lines):
        self.chunks = [(value + "\n").encode("ascii") for value in lines]
        self.writes = []
        self.reset_count = 0
        self.dtr = False
        self.closed = False
        self.initialized = threading.Event()

    @property
    def in_waiting(self):
        return len(self.chunks[0]) if self.chunks else 0

    def read(self, maximum):
        if self.chunks:
            return self.chunks.pop(0)
        time.sleep(.001)
        return b""

    def write(self, value):
        self.writes.append(value)
        if value == b"\nSTART\nHEADER\n":
            self.initialized.set()
        return len(value)

    def reset_input_buffer(self):
        self.reset_count += 1

    def close(self):
        self.closed = True


class MotionConnectionTest(unittest.TestCase):
    def test_schema_2_and_3_preserve_channel_order_raw_tip_and_nonfinite_metadata(self):
        for schema in (2, 3):
            parser = MotionParser()
            parser.parse(",".join(EXPECTED_HEADER), 1)
            row = motion_row(schema=schema)
            row["left_fit_error_cps"] = float("nan")
            sample = parser.parse(line(row), 1.01)
            payload = frame_payload(sample)
            self.assertEqual([c["channel_id"] for c in payload["channels"]], [0, 2, 1, 3, 4, 6, 5, 7])
            self.assertEqual(payload["channels"][0]["dx"], -2048)
            self.assertEqual(payload["channels"][0]["tip_dx"], 2048)
            self.assertIsNone(payload["channels"][0]["status"])
            self.assertEqual(payload["raw_motion"]["left_fit_error_cps"], "nan")
            json.dumps(payload, allow_nan=False)

    def test_parser_rejects_changed_mux_and_schema_and_keeps_clock_boundary(self):
        for field, value in (("L_TR_mux_ch", 1), ("schema_version", 99)):
            parser = MotionParser()
            parser.parse(",".join(EXPECTED_HEADER), 1)
            row = motion_row()
            row[field] = value
            with self.subTest(field=field), self.assertRaises(ProtocolFault):
                parser.parse(line(row), 1.01)
        clock = SourceClock()
        clock.observe(0xFFFFFFFE, 0xFFFFFFFE, 1)
        source_time, gap = clock.observe(8, 0, 1.02)
        self.assertEqual(gap, 2)
        self.assertAlmostEqual(source_time, 1.01)
        with self.assertRaises(ValueError):
            clock.observe(8, 0, 1.03)
        with self.assertRaises(ProtocolFault):
            clock.observe(1, 1, 1.04)

    def test_explicit_motion_connection_owns_initialization_and_stop(self):
        serial = FakeMotionSerial([",".join(EXPECTED_HEADER), line(motion_row())])
        events, samples, faults = [], [], []
        connection = MotionConnection(lambda *event: events.append(event), "sensor:giga-a", lambda port: serial,
                                      lambda source, sample: samples.append((source, sample)),
                                      lambda source, reason: faults.append(reason))
        self.assertTrue(connection.open("fake-motion"))
        self.assertTrue(serial.initialized.wait(1))
        deadline = time.monotonic() + 1
        while not samples and time.monotonic() < deadline:
            connection.poll()
            time.sleep(.001)
        self.assertTrue(samples)
        self.assertEqual(samples[0][0], "sensor:giga-a")
        self.assertEqual(connection.input_format, "motion")
        self.assertEqual(faults, [])
        self.assertTrue(serial.dtr)
        self.assertEqual(serial.reset_count, 1)
        connection.close()
        self.assertEqual(serial.writes, [b"\nSTART\nHEADER\n", b"STOP\n"])
        self.assertTrue(serial.closed)

    def test_protocol_fault_invalidates_source_and_closes_only_this_connection(self):
        first, second = motion_row(seq=5, ms=50), motion_row(seq=1, ms=10)
        serial = FakeMotionSerial([",".join(EXPECTED_HEADER), line(first), line(second)])
        faults = []
        connection = MotionConnection(lambda *event: None, "sensor:b", lambda port: serial,
                                      on_fault=lambda source, reason: faults.append((source, reason)))
        connection.open("fake-motion")
        deadline = time.monotonic() + 1
        while connection.state != "disconnected" and time.monotonic() < deadline:
            connection.poll()
            time.sleep(.001)
        self.assertEqual(connection.state, "disconnected")
        self.assertEqual(faults[0][0], "sensor:b")
        self.assertTrue(serial.closed)
