import unittest

from core.detection.model import ChannelSample
from core.detection.motion import direction, magnitude, tip_motion


def ch(channel_id: int, dx: int, dy: int, source: str = "sensor:mcu0") -> ChannelSample:
    return ChannelSample(source, channel_id, dx, dy)


class MagnitudeTest(unittest.TestCase):
    def test_hypot(self):
        self.assertEqual(magnitude(ch(0, 3, 4)), 5.0)

    def test_sign_does_not_change_size(self):
        self.assertEqual(magnitude(ch(0, -3, 4)), magnitude(ch(0, 3, -4)))


class TipMotionTest(unittest.TestCase):
    def test_peak_is_largest_channel(self):
        motion = tip_motion([ch(0, 1, 1), ch(1, 6, 21), ch(2, 2, 0)])
        self.assertAlmostEqual(motion.peak_v, 21.840, places=3)
        self.assertEqual(motion.peak_channel, ("sensor:mcu0", 1))

    def test_tie_picks_smaller_key(self):
        motion = tip_motion([ch(3, 0, 5), ch(1, 5, 0)])
        self.assertEqual(motion.peak_channel, ("sensor:mcu0", 1))

    def test_no_valid_channel(self):
        motion = tip_motion([])
        self.assertIsNone(motion.peak_v)
        self.assertIsNone(motion.peak_channel)

    def test_over_threshold(self):
        motion = tip_motion([ch(0, 1, 1), ch(1, 12, 0), ch(2, 20, 0)])
        self.assertEqual([s.channel_id for s in motion.over(12.0)], [1, 2])


class DirectionTest(unittest.TestCase):
    def test_mean_of_tip_axes(self):
        self.assertEqual(direction([ch(0, 4, 10), ch(1, 8, 20)]), (6.0, 15.0))

    def test_empty(self):
        self.assertIsNone(direction([]))


if __name__ == "__main__":
    unittest.main()
