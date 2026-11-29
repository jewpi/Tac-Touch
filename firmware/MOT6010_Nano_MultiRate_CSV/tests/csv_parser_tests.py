"""Receiver regressions for status-driven v3 padding and v2 compatibility."""
import importlib.util
from pathlib import Path
import unittest

PARSER_PATH = Path(__file__).resolve().parents[1] / "examples" / "parse_csv.py"
spec = importlib.util.spec_from_file_location("mot6010_csv_example", PARSER_PATH)
parser = importlib.util.module_from_spec(spec)
spec.loader.exec_module(parser)


def line(first=(0, 0, 0, 0, 255, 3)):
    excluded = (0, 0, 0, 0, 0, 256)
    values = [1000, *first, *(excluded * 7)]
    return ",".join(map(str, values))


class CsvParserTests(unittest.TestCase):
    def test_every_signed12_value_on_both_axes(self):
        for dx in range(-2048, 2048):
            dy = -dx - 1
            channel = parser.parse_line(line((dx, dy, 0, 0, 255, 3)))["channels"][0]
            self.assertEqual((channel["dx"], channel["dy"]), (dx, dy))

    def test_values_outside_signed12_are_rejected(self):
        for axis in (0, 1):
            for value in (-2049, 2048):
                sample = [0, 0, 0, 0, 255, 3]
                sample[axis] = value
                with self.subTest(axis=axis, value=value), self.assertRaises(ValueError):
                    parser.parse_line(line(sample))

    def test_stationary_zero_and_iqa255_do_not_imply_failure(self):
        channel = parser.parse_line(line())["channels"][0]
        self.assertEqual((channel["dx"], channel["dy"]), (0, 0))
        self.assertEqual((channel["frame_avg"], channel["shutter"], channel["iqa"]), (0, 0, 255))
        self.assertIn("MOTION_VALID", channel["flags"])
        self.assertIn("QUALITY_VALID", channel["flags"])

    def test_motion_and_quality_validity_remain_independent(self):
        for unavailable_motion in ((0, 0), (-32768, -32768)):
            channel = parser.parse_line(line((*unavailable_motion, 0, 0, 255, 2)))["channels"][0]
            self.assertIsNone(channel["dx"])
            self.assertIsNone(channel["dy"])
            self.assertEqual(channel["iqa"], 255)
        for unavailable_quality in ((0, 0, 0), (-1, -1, -1)):
            channel = parser.parse_line(line((-2048, 2047, *unavailable_quality, 1)))["channels"][0]
            self.assertEqual((channel["dx"], channel["dy"]), (-2048, 2047))
            self.assertIsNone(channel["frame_avg"])
            self.assertIsNone(channel["shutter"])
            self.assertIsNone(channel["iqa"])

    def test_zero_is_valid_only_with_its_group_validity_bit(self):
        for status in (0, 1, 2, 3):
            with self.subTest(status=status):
                channel = parser.parse_line(line((0, 0, 0, 0, 0, status)))["channels"][0]
                self.assertEqual(channel["dx"], 0 if status & 1 else None)
                self.assertEqual(channel["dy"], 0 if status & 1 else None)
                for name in ("frame_avg", "shutter", "iqa"):
                    self.assertEqual(channel[name], 0 if status & 2 else None)

    def test_excluded_and_blocked_zero_groups_are_missing(self):
        for status in (256, 512, 768, 16, 32, 64):
            with self.subTest(status=status):
                channel = parser.parse_line(line((0, 0, 0, 0, 0, status)))["channels"][0]
                self.assertEqual(channel["status"], status)
                self.assertTrue(all(channel[name] is None for name in
                                    ("dx", "dy", "frame_avg", "shutter", "iqa")))

    def test_legacy_v2_sentinels_decode_to_missing_without_metadata(self):
        channel = parser.parse_line(line((-32768, -32768, -1, -1, -1, 768)))["channels"][0]
        self.assertIsNone(channel["dx"])
        self.assertIsNone(channel["iqa"])
        self.assertEqual(channel["status"], 768)

    def test_cached_quality_does_not_require_quality_new(self):
        for status in (2, 2 | 8, 1 | 2 | 512, 1 | 2 | 16):
            with self.subTest(status=status):
                channel = parser.parse_line(line((0, 0, 55, 17, 101, status)))["channels"][0]
                self.assertEqual((channel["frame_avg"], channel["shutter"], channel["iqa"]),
                                 (55, 17, 101))
                self.assertFalse(channel["quality_new"])
                self.assertEqual(channel["quality_stale"], bool(status & 8))
                self.assertEqual(channel["dx"], 0 if status & 1 else None)

    def test_invalid_padding_must_be_a_complete_supported_tuple(self):
        for sample in ((0, -32768, 0, 0, 0, 0), (5, 0, 0, 0, 0, 0),
                       (0, 0, 0, -1, 0, 1), (0, 0, 0, 0, 255, 1)):
            with self.subTest(sample=sample), self.assertRaises(ValueError):
                parser.parse_line(line(sample))

    def test_validity_does_not_allow_out_of_range_sentinels(self):
        for sample in ((-32768, -32768, 0, 0, 0, 1), (0, 0, -1, -1, -1, 2)):
            with self.subTest(sample=sample), self.assertRaises(ValueError):
                parser.parse_line(line(sample))

    def test_reserved_legacy_and_unknown_status_bits_are_rejected(self):
        self.assertEqual(parser.KNOWN_STATUS_MASK, 1919)
        self.assertEqual(parser.RESERVED_LEGACY_SATURATED, 128)
        for status in (128, 128 | 3, 128 | 512, 2048):
            with self.subTest(status=status), self.assertRaises(ValueError):
                parser.parse_line(line((0, 0, 0, 0, 255, status)))


if __name__ == "__main__":
    unittest.main(verbosity=2)
