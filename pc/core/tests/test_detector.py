import unittest

from core.detection.config import DetectionConfig
from core.detection.detector import Detector
from core.detection.model import ChannelSample, SensorFrame, SlipState
from core.detection.state import TipTracker

MCU0 = "sensor:mcu0"
MCU1 = "sensor:mcu1"
# MCU 1대 + MUX 2개 기본 가정: 0~3 왼쪽, 4~7 오른쪽 (데이터 형식 3절)
LAYOUT = {(MCU0, i): "left" for i in range(4)} | {(MCU0, i): "right" for i in range(4, 8)}

N, S, P, U = SlipState.NORMAL, SlipState.SUSPECT, SlipState.SLIP, SlipState.UNDETERMINED


def frame(seq: int, time_ms: int, left_ch1, quiet=(1, 1), fail_ch1=False) -> SensorFrame:
    """왼쪽 ch1만 움직이고 나머지 채널은 1~2 counts로 조용한 스캔."""
    channels = []
    for i in range(8):
        if i == 1:
            dx, dy = (0, 0) if fail_ch1 else left_ch1
            channels.append(ChannelSample(MCU0, i, dx, dy, suspect_fail=fail_ch1))
        else:
            channels.append(ChannelSample(MCU0, i, *quiet))
    return SensorFrame(MCU0, seq, time_ms * 1000, time_ms, tuple(channels))


def left(results):
    return next(r for r in results if r.tip == "left")


class DesignExampleTest(unittest.TestCase):
    """감지 판정 규칙 7절 숫자 예시를 그대로 재생한다."""

    ROWS = [  # time_ms, ch1 (dx, dy), 읽기 실패, suspect_count, slip_count, 상태
        (1000, (1, 0), False, 0, 0, N),
        (1010, (3, 9), False, 0, 0, N),
        (1020, (4, 13), False, 1, 0, N),
        (1030, (6, 21), False, 2, 0, S),
        (1040, (8, 27), False, 3, 1, S),
        (1050, None, True, 3, 1, S),  # ch1 제외, 횟수 유지
        (1060, (9, 30), False, 4, 2, S),
        (1070, (7, 26), False, 5, 3, P),
    ]

    def test_rows(self):
        detector = Detector(LAYOUT)
        tracker = detector._trackers["left"]
        for seq, (t, ch1, fail, sc, pc, expected) in enumerate(self.ROWS):
            with self.subTest(time_ms=t):
                result = left(detector.process(frame(seq, t, ch1, fail_ch1=fail)))
                self.assertEqual(result.state, expected)
                self.assertEqual((tracker.counters.suspect_count, tracker.counters.slip_count), (sc, pc))

    def test_peak_at_1050_uses_remaining_channels(self):
        detector = Detector(LAYOUT)
        result = left(detector.process(frame(0, 1050, None, fail_ch1=True)))
        self.assertAlmostEqual(result.peak_v, 1.414, places=3)
        self.assertEqual(result.valid_channels, 3)

    def test_returns_to_normal_after_release_hold(self):
        detector = Detector(LAYOUT)
        for seq, (t, ch1, fail, *_rest) in enumerate(self.ROWS):
            detector.process(frame(seq, t, ch1, fail_ch1=fail))
        states = [left(detector.process(frame(100 + i, 1080 + 10 * i, (1, 1)))).state for i in range(5)]
        self.assertEqual(states, [P, P, P, P, N])

    def test_right_tip_stays_normal(self):
        detector = Detector(LAYOUT)
        for seq, (t, ch1, fail, *_rest) in enumerate(self.ROWS):
            results = detector.process(frame(seq, t, ch1, fail_ch1=fail))
        right = next(r for r in results if r.tip == "right")
        self.assertEqual(right.state, N)

    def test_slip_result_fields(self):
        detector = Detector(LAYOUT)
        for seq, (t, ch1, fail, *_rest) in enumerate(self.ROWS):
            result = left(detector.process(frame(seq, t, ch1, fail_ch1=fail)))
        self.assertEqual(result.peak_channel, (MCU0, 1))
        self.assertEqual(result.over_channels, ((MCU0, 1),))
        self.assertEqual((result.dir_dx, result.dir_dy), (7.0, 26.0))
        self.assertEqual(result.t_device_ms, 1070)


class TrackerRuleTest(unittest.TestCase):
    def test_undetermined_keeps_counts(self):
        tracker = TipTracker(DetectionConfig())
        tracker.update(20.0, 4, False)
        self.assertEqual(tracker.update(None, 0, True), U)
        self.assertEqual(tracker.counters.suspect_count, 1)
        self.assertEqual(tracker.update(20.0, 1, True), S)

    def test_invalid_channel_holds_only_unmet_counter(self):
        tracker = TipTracker(DetectionConfig())
        tracker.update(30.0, 4, False)  # suspect 1, slip 1
        tracker.update(15.0, 3, True)  # 의심 기준만 넘음: suspect 2, slip은 유지
        self.assertEqual((tracker.counters.suspect_count, tracker.counters.slip_count), (2, 1))

    def test_without_invalid_channel_counter_resets(self):
        tracker = TipTracker(DetectionConfig())
        tracker.update(30.0, 4, False)
        tracker.update(15.0, 4, False)
        self.assertEqual(tracker.counters.slip_count, 0)

    def test_returns_to_normal_while_one_channel_keeps_failing(self):
        tracker = TipTracker(DetectionConfig())
        for _ in range(3):
            tracker.update(30.0, 4, False)  # 미끄러짐 확정
        # 한 채널이 계속 실패하고 나머지 3채널은 조용하다. 5번 뒤 정상으로 돌아와야 한다.
        states = [tracker.update(1.4, 3, True) for _ in range(5)]
        self.assertEqual(states, [P, P, P, P, N])

    def test_release_clears_held_counts(self):
        tracker = TipTracker(DetectionConfig())
        for _ in range(3):
            tracker.update(30.0, 4, False)
        for _ in range(5):
            tracker.update(1.4, 3, True)  # 무효 채널이 있어 횟수는 유지되다가 복귀하며 비워진다
        self.assertEqual((tracker.counters.suspect_count, tracker.counters.slip_count), (0, 0))
        # 복귀 직후 한 번 튄 것만으로는 다시 미끄러짐이 되지 않는다.
        self.assertEqual(tracker.update(30.0, 4, False), N)


class LayoutTest(unittest.TestCase):
    def test_two_devices_with_same_channel_ids(self):
        layout = {(MCU0, i): "left" for i in range(4)} | {(MCU1, i): "right" for i in range(4)}
        detector = Detector(layout)
        left_frame = SensorFrame(MCU0, 0, 0, 0, tuple(ChannelSample(MCU0, i, 1, 1) for i in range(4)))
        right_frame = SensorFrame(MCU1, 0, 0, 0, (ChannelSample(MCU1, 0, 30, 0),) + tuple(
            ChannelSample(MCU1, i, 1, 1) for i in range(1, 4)))
        left_results = detector.process(left_frame)
        right_results = detector.process(right_frame)
        # 각 프레임은 그 장치의 손가락만 판정한다. 다른 장치 손가락을 판정 불가로 내보내지 않는다.
        self.assertEqual([r.tip for r in left_results], ["left"])
        self.assertEqual([r.tip for r in right_results], ["right"])
        self.assertAlmostEqual(left_results[0].peak_v, 1.414, places=3)
        self.assertEqual(right_results[0].peak_channel, (MCU1, 0))

    def test_unmapped_channel_is_ignored(self):
        detector = Detector({(MCU0, 0): "left", (MCU0, 1): "left"})
        channels = (ChannelSample(MCU0, 0, 1, 1), ChannelSample(MCU0, 1, 1, 1), ChannelSample(MCU0, 9, 50, 0))
        result = left(detector.process(SensorFrame(MCU0, 0, 0, 0, channels)))
        self.assertAlmostEqual(result.peak_v, 1.414, places=3)

    def test_missing_channel_counts_as_invalid(self):
        detector = Detector(LAYOUT)
        detector.process(frame(0, 1000, (30, 0)))
        channels = tuple(ChannelSample(MCU0, i, 1, 1) for i in (0, 2, 3, 4, 5, 6, 7))  # ch1이 오지 않음
        detector.process(SensorFrame(MCU0, 1, 0, 1010, channels))
        self.assertEqual(detector._trackers["left"].counters.slip_count, 1)


if __name__ == "__main__":
    unittest.main()
