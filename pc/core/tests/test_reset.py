"""연속 상태 초기화와 첫 후보 프레임 (감지 판정 규칙 4절 초기화, S15P31C105-163)."""

import unittest
from pathlib import Path

from core.detection.config import DetectionConfig
from core.detection.detector import Detector
from core.detection.model import ChannelSample, SensorFrame, SlipState
from core.detection.state import TipTracker

# 시험 클래스를 이름으로 가져오면 unittest가 이 파일에서도 한 번 더 실행하므로 모듈로 가져온다.
from . import test_detector
from .test_detector import LAYOUT, MCU0, MCU1, frame, left

N, S, P, U = SlipState.NORMAL, SlipState.SUSPECT, SlipState.SLIP, SlipState.UNDETERMINED
ERRORS_4CH = Path(__file__).resolve().parents[3] / "tests" / "fixtures" / "sensor-csv" / "errors-4ch.csv"
FAIL_TUPLE = (0, 0, 0, 0, 255)


class GapResetTest(unittest.TestCase):
    def test_short_gap_keeps_counts(self):
        tracker = TipTracker(DetectionConfig())
        tracker.update(30.0, 4, False)
        for _ in range(9):
            self.assertEqual(tracker.update(None, 0, True), U)
        self.assertEqual((tracker.counters.suspect_count, tracker.counters.slip_count), (1, 1))

    def test_long_undetermined_starts_over(self):
        tracker = TipTracker(DetectionConfig())
        tracker.update(30.0, 4, False)
        for _ in range(10):
            tracker.update(None, 0, True)
        self.assertEqual((tracker.counters.suspect_count, tracker.counters.slip_count), (0, 0))
        # 다시 들어온 첫 값은 끊긴 동안의 움직임이 섞였을 수 있어 세지 않는다.
        self.assertEqual(tracker.update(30.0, 4, False), N)
        self.assertEqual(tracker.counters.slip_count, 0)
        tracker.update(30.0, 4, False)
        self.assertEqual(tracker.counters.slip_count, 1)

    def test_long_hold_by_invalid_channel_starts_over(self):
        tracker = TipTracker(DetectionConfig())
        tracker.update(30.0, 4, False)  # suspect 1, slip 1, 아직 정상
        for _ in range(9):
            tracker.update(1.4, 3, True)  # 기준 미만인데 무효 채널이 있어 횟수 유지
        self.assertEqual((tracker.counters.suspect_count, tracker.counters.slip_count), (1, 1))
        tracker.update(1.4, 3, True)
        self.assertEqual((tracker.counters.suspect_count, tracker.counters.slip_count), (0, 0))

    def test_valid_scan_restarts_gap(self):
        tracker = TipTracker(DetectionConfig())
        tracker.update(30.0, 4, False)
        for _ in range(9):
            tracker.update(None, 0, True)
        tracker.update(30.0, 3, True)  # 기준을 넘은 유효 스캔이 끼면 끊김 횟수는 새로 센다
        for _ in range(9):
            tracker.update(None, 0, True)
        self.assertEqual(tracker.counters.slip_count, 2)


class DetectorResetTest(unittest.TestCase):
    def build(self):
        layout = {(MCU0, i): "left" for i in range(4)} | {(MCU1, i): "right" for i in range(4)}
        detector = Detector(layout)
        for seq in range(2):
            detector.process(SensorFrame(MCU0, seq, 0, 0, tuple(ChannelSample(MCU0, i, 30, 0) for i in range(4))))
            detector.process(SensorFrame(MCU1, seq, 0, 0, tuple(ChannelSample(MCU1, i, 30, 0) for i in range(4))))
        return detector

    def test_reset_by_source(self):
        detector = self.build()
        detector.reset(MCU0)
        self.assertEqual(detector._trackers["left"].counters.slip_count, 0)
        self.assertEqual(detector._trackers["right"].counters.slip_count, 2)

    def test_reset_all(self):
        detector = self.build()
        detector.reset()
        self.assertEqual(
            [detector._trackers[t].counters.slip_count for t in ("left", "right")], [0, 0])

    def test_first_scan_after_reset_is_not_counted(self):
        detector = Detector(LAYOUT)
        detector.reset()
        self.assertEqual(left(detector.process(frame(0, 1000, (30, 0)))).state, N)
        self.assertEqual(detector._trackers["left"].counters.slip_count, 0)
        detector.process(frame(1, 1010, (30, 0)))
        self.assertEqual(detector._trackers["left"].counters.slip_count, 1)

    def test_warmup_can_be_disabled(self):
        detector = Detector(LAYOUT, DetectionConfig(warmup_scans=0))
        detector.reset()
        detector.process(frame(0, 1000, (30, 0)))
        self.assertEqual(detector._trackers["left"].counters.slip_count, 1)


class OnsetTest(unittest.TestCase):
    def run_rows(self):
        detector = Detector(LAYOUT)
        return [left(detector.process(frame(seq, t, ch1, fail_ch1=fail)))
                for seq, (t, ch1, fail, *_rest) in enumerate(test_detector.DesignExampleTest.ROWS)], detector

    def test_onset_follows_counting_start(self):
        results, _ = self.run_rows()
        onsets = [(r.state, r.onset_src_seq) for r in results]
        # 의심은 1020(seq 2)부터, 미끄러짐은 1040(seq 4)부터 센 구간으로 확정됐다. 1050의 읽기 실패는 구간을 끊지 않는다.
        self.assertEqual(onsets, [(N, None), (N, None), (N, None), (S, 2), (S, 2), (S, 2), (S, 2), (P, 4)])
        self.assertEqual(results[-1].onset_src_source, MCU0)

    def test_onset_cleared_after_release(self):
        _, detector = self.run_rows()
        for i in range(5):
            result = left(detector.process(frame(100 + i, 1080 + 10 * i, (1, 1))))
        self.assertEqual((result.state, result.onset_src_seq), (N, None))

    def test_onset_in_payload(self):
        results, _ = self.run_rows()
        payload = results[-1].to_payload()
        self.assertEqual((payload["onset_src_source"], payload["onset_src_seq"]), (MCU0, 4))
        self.assertIsNone(results[0].to_payload()["onset_src_seq"])


class ConfigTest(unittest.TestCase):
    def test_rejects_bad_reset_settings(self):
        with self.assertRaises(ValueError):
            DetectionConfig(gap_reset_scans=0)
        with self.assertRaises(ValueError):
            DetectionConfig(warmup_scans=-1)


class ErrorCsvTest(unittest.TestCase):
    """지웅 오류 CSV(4채널)를 감지에 넣어 본다. 제품 파서(-116)가 아니라 이 시험용으로 숫자 21열 행만 읽는다."""

    def frames(self):
        frames = []
        for line in ERRORS_4CH.read_text(encoding="utf-8").splitlines():
            parts = line.split(",")
            if len(parts) != 21:
                continue
            try:
                values = [int(p) for p in parts]
            except ValueError:
                continue
            channels = []
            for ch in range(4):
                fields = tuple(values[1 + 5 * ch: 6 + 5 * ch])
                channels.append(ChannelSample(MCU0, ch, fields[0], fields[1], suspect_fail=fields == FAIL_TUPLE))
            frames.append(SensorFrame(MCU0, len(frames), values[0] * 1000, values[0], tuple(channels)))
        return frames

    def test_runs_whole_file(self):
        frames = self.frames()
        self.assertGreater(len(frames), 10)
        detector = Detector({(MCU0, i): "left" for i in range(4)})
        results = {f.t_device_ms: detector.process(f)[0] for f in frames}
        self.assertEqual(results[1090].state, U)  # 네 채널이 모두 실패한 스캔
        for result in results.values():
            if result.state in (N, U):
                self.assertIsNone(result.onset_src_seq)


if __name__ == "__main__":
    unittest.main()
