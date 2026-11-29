"""New Motion v1 contract through a real Core connection and fake serial."""

import time
import unittest

from core.sensor.motion_connection import MotionConnection
from core.sensor.motion_v1 import MotionFullTransport, MotionIdentity, MotionV1Parser
from core.sensor.serial_writer import WriteReceipt
from core.tests.test_motion_connection import FakeMotionSerial


IDENTITY = "#MOTION v=1 layout=demo_gripper layout_rev=1 algo=none algo_rev=0 status_v=1 channels=0,3"
PRODUCT_IDENTITY = IDENTITY.replace("layout=demo_gripper", "layout=mot6010_mux")
HEADER = "time_ms,frame_seq,ch0_raw_dx,ch0_raw_dy,ch0_iqa,ch0_status,ch3_raw_dx,ch3_raw_dy,ch3_iqa,ch3_status"
INITIAL = "1000,40,12,-3,137,7,0,0,101,7"
FRESH = "2500,41,1,0,139,7,,,,0"
REQUEST = "0123456789abcdef0123456789abcdef"
FOREIGN = "a" * 32


def control(event, data, identity=REQUEST):
    return f"#FULL event={event} id={identity} {data}"


def complete(identity=REQUEST):
    return [
        control("ACK", "deadline_ms=104317", identity),
        control("CH", "ch=0 verdict=pass", identity),
        control("CH", "ch=3 verdict=fail", identity),
        control("END", "result=complete committed=1 incomplete=0 pass=1 fail=1 not_tested=0", identity),
    ]


class MotionV1Test(unittest.TestCase):
    def setUp(self):
        self.serial = FakeMotionSerial([])
        self.emitted, self.observed, self.samples, self.faults = [], [], [], []

    def connect(self, *, enabled=True, context="fake", initial=INITIAL):
        self.feed(IDENTITY, HEADER, *([initial] if initial else []))
        connection = MotionConnection(
            lambda *event: self.emitted.append(event), opener=lambda _: self.serial,
            on_sample=lambda *event: self.samples.append(event),
            on_fault=lambda *event: self.faults.append(event),
            on_full=lambda _, event: self.observed.append(event), check_enabled=enabled, input_context=context)
        self.addCleanup(connection.close)
        self.assertTrue(connection.open("fake-motion"))
        self.assertTrue(self.serial.initialized.wait(1))
        self.poll_until(connection, lambda: connection.input_format == "motion")
        return connection

    def feed(self, *lines):
        self.serial.chunks.append(("\n".join(lines) + "\n").encode("ascii"))

    def frames(self):
        return [event[2] for event in self.emitted if event[0] == "sensor/frame"]

    def poll_until(self, connection, condition):
        deadline = time.monotonic() + 1
        while time.monotonic() < deadline:
            connection.poll()
            if condition():
                return
            time.sleep(0.001)
        self.fail("timed out polling fake Motion connection")

    def test_named_fields_and_invalid_value_are_preserved_without_hold_sample(self):
        connection = self.connect(initial="1000,40,-2048,2047,,5,,,,0")
        frame, = self.frames()
        self.assertEqual(frame["motion_wire_version"], 1)
        first, excluded = frame["channels"]
        self.assertEqual((first["dx"], first["dy"], first["iqa"], first["read_ok"]), (-2048, 2047, None, True))
        self.assertEqual((excluded["dx"], excluded["iqa"], excluded["read_ok"]), (None, None, False))
        self.assertIsNone(first["tip_dx"])
        self.assertEqual(self.samples, [])
        self.assertFalse(connection.hold_compatible)

    def test_header_alone_ends_setup_and_does_not_enable_full_in_live_default(self):
        connection = self.connect(enabled=False, context="live", initial=None)
        self.assertTrue(connection._reader.has_v1_header)
        self.assertFalse(connection._reader.has_sample)
        self.assertEqual(connection.link()["channels"], [0, 3])
        with self.assertRaisesRegex(ValueError, "transmission disabled"):
            connection.request_full(REQUEST)
        connection.close()
        self.assertEqual(self.serial.writes, [b"\nSTART\nHEADER\n", b"STOP\n"])

    def test_reordered_fields_and_identical_header_keep_sequence(self):
        identity = MotionIdentity.parse(IDENTITY)
        parser = MotionV1Parser(identity, ",".join(reversed(HEADER.split(","))))
        frame = parser.parse(",".join(reversed(INITIAL.split(","))), 1)
        self.assertEqual(frame["channels"][0]["dx"], 12)
        connection = self.connect()
        self.feed("1100,41,12,-3,137,7,0,0,101,7", IDENTITY, HEADER, FRESH.replace(",41,", ",42,"))
        self.poll_until(connection, lambda: len(self.frames()) == 3)
        self.assertEqual([frame["sequence"] for frame in self.frames()], [40, 41, 42])
        self.assertEqual(connection.full.collection_epoch, 0)
        self.assertEqual(self.faults, [])

    def test_changed_header_closes_and_invalid_status_or_axis_is_rejected(self):
        identity = MotionIdentity.parse(IDENTITY)
        parser = MotionV1Parser(identity, HEADER)
        for row in (INITIAL.replace("137,7", "137,5"), INITIAL.replace("137,7", "137,16"),
                    INITIAL.replace("137,7", "137,3"), INITIAL.replace("12,-3", "2048,-3")):
            with self.subTest(row=row), self.assertRaises(ValueError):
                parser.parse(row, 1)
        connection = self.connect()
        self.feed(IDENTITY.replace("layout_rev=1", "layout_rev=2"), HEADER, FRESH)
        self.poll_until(connection, lambda: connection.state == "disconnected")
        self.assertEqual(len(self.frames()), 1)
        self.assertIn("changed", self.faults[-1][1])

    def test_full_id_channel_and_fresh_fences_with_interleaved_measurements(self):
        connection = self.connect()
        receipt = connection.request_full(REQUEST)
        self.assertTrue(receipt.done.wait(1))
        ack, ch0, ch3, end = complete()
        self.feed("1100,41,12,-3,137,7,0,0,101,7", control("ACK", "deadline_ms=1", FOREIGN),
                  control("ERROR", "reason=duplicate"), ack, ch0, control("ERROR", "reason=duplicate"), ch3,
                  "1200,42,12,-3,137,7,0,0,101,7", end, "2490,43,,,,4,,,,0", FRESH.replace(",41,", ",44,"))
        self.poll_until(connection, lambda: len(self.frames()) == 2)
        self.assertEqual([frame["sequence"] for frame in self.frames()], [40, 44])
        self.assertEqual([event.kind for event in self.observed],
                         ["boundary", "ack", "channel", "channel", "boundary", "terminal", "fresh"])
        terminal = self.observed[-2]
        self.assertEqual((terminal.request_id, terminal.channels), (REQUEST, ((0, "pass"), (3, "fail"))))
        self.assertGreater(self.frames()[-1]["rx_seq"], terminal.rx_seq)
        self.assertEqual((connection.full.collection_epoch, self.frames()[-1]["collection_epoch"]), (2, 2))
        self.assertFalse(connection.full.blocked)
        with self.assertRaisesRegex(ValueError, "new ID"):
            connection.request_full(REQUEST)
        self.assertEqual(self.serial.writes.count(f"FULL {REQUEST}\n".encode()), 1)

    def test_incomplete_terminal_blocks_frames_and_reopen_keeps_recovery(self):
        connection = self.connect()
        receipt = connection.request_full(REQUEST)
        self.assertTrue(receipt.done.wait(1))
        ack, ch0, ch3, _ = complete()
        self.feed(ack, ch0, ch3, control("END", "result=bus_error committed=0 incomplete=1 pass=1 fail=1 not_tested=0"), FRESH)
        self.poll_until(connection, lambda: connection.full.incomplete)
        self.assertFalse(connection.full.uncertain)
        self.assertEqual(len(self.frames()), 1)
        connection.close()
        self.serial = FakeMotionSerial([])
        self.feed(IDENTITY, HEADER, FRESH)
        self.assertTrue(connection.open("fake-reopen"))
        self.poll_until(connection, lambda: connection.input_format == "motion")
        self.assertTrue(connection.full.uncertain)
        with self.assertRaisesRegex(ValueError, "idle link"):
            connection.request_full(FOREIGN)

    def test_zero_qualified_does_not_publish_data_and_allows_new_full(self):
        connection = self.connect()
        self.assertTrue(connection.request_full(REQUEST).done.wait(1))
        ack, _, ch3, _ = complete()
        self.feed(ack, control("CH", "ch=0 verdict=fail"), ch3,
                  control("END", "result=complete committed=1 incomplete=0 pass=0 fail=2 not_tested=0"), FRESH)
        self.poll_until(connection, lambda: connection.full.no_qualified_channels)
        self.assertTrue(connection.full.blocked)
        self.assertEqual(len(self.frames()), 1)
        self.assertTrue(connection.request_full(FOREIGN).done.wait(1))
        self.feed(*complete(FOREIGN), FRESH.replace(",41,", ",42,"))
        self.poll_until(connection, lambda: len(self.frames()) == 2)
        self.assertFalse(connection.full.blocked)

    def test_unknown_full_error_keeps_measurements_blocked(self):
        connection = self.connect()
        self.assertTrue(connection.request_full(REQUEST).done.wait(1))
        self.feed(control("ERROR", "reason=firmware_fault"), FRESH)
        self.poll_until(connection, lambda: bool(self.observed))

        self.assertEqual([event.kind for event in self.observed], ["error"])
        self.assertTrue(connection.full.uncertain)
        self.assertTrue(connection.full.measurements_blocked)
        self.assertEqual(connection.full.collection_epoch, 0)
        self.assertEqual([frame["sequence"] for frame in self.frames()], [40])
        with self.assertRaisesRegex(ValueError, "idle link"):
            connection.request_full(FOREIGN)
        self.assertEqual(self.serial.writes, [b"\nSTART\nHEADER\n", f"FULL {REQUEST}\n".encode()])

    def test_known_full_errors_preserve_rejection_and_incomplete_protection(self):
        connection = self.connect()
        self.assertTrue(connection.request_full(REQUEST).done.wait(1))
        self.feed(control("ERROR", "reason=busy"), FRESH)
        self.poll_until(connection, lambda: len(self.frames()) == 2)
        self.assertFalse(connection.full.uncertain)
        self.assertFalse(connection.full.measurements_blocked)

        self.assertTrue(connection.request_full(FOREIGN).done.wait(1))
        self.feed(control("ERROR", "reason=incomplete", FOREIGN), FRESH.replace(",41,", ",42,"))
        self.poll_until(connection, lambda: connection.full.incomplete)
        self.assertEqual([event.kind for event in self.observed], ["rejected", "rejected"])
        self.assertTrue(connection.full.measurements_blocked)
        self.assertFalse(connection.full.uncertain)
        self.assertEqual(connection.full.collection_epoch, 0)
        self.assertEqual([frame["sequence"] for frame in self.frames()], [40, 41])

    def test_unknown_after_incomplete_report_or_missing_terminal(self):
        class Writer:
            def submit(self, data):
                receipt = WriteReceipt(data, 1)
                receipt.done.set()
                return receipt

        for invalid in ("missing", "bad_order", "late", "bad_count"):
            with self.subTest(invalid=invalid):
                now = [10.0]
                events = []
                transport = MotionFullTransport(Writer(), events.append, enabled=True, clock=lambda: now[0])
                transport.request(REQUEST, (0, 3))
                ack, ch0, ch3, end = complete()
                transport.receive(ack, 1, 10_100_000)
                transport.receive(ch3 if invalid == "bad_order" else ch0, 2, 10_200_000)
                if invalid == "missing":
                    now[0] = 120
                    transport.tick()
                elif invalid == "late":
                    transport.receive(ch3, 3, 120_000_000)
                elif invalid == "bad_count":
                    transport.receive(end, 3, 10_400_000)
                self.assertTrue(transport.uncertain)
                self.assertTrue(transport.blocked)
                self.assertEqual(transport.collection_epoch, 1)
                self.assertEqual(events[-1].kind, "error")
