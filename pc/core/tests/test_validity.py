import unittest

from core.detection.model import ChannelSample
from core.detection.validity import (
    LOW_QUALITY, READ_FAIL, SUSPECT_FAIL, invalid_reason, split_valid,
)


def sample(**kwargs) -> ChannelSample:
    fields = {"source": "sensor:mcu0", "channel_id": 0, "tip_dx": 0, "tip_dy": 0}
    fields.update(kwargs)
    return ChannelSample(**fields)


class InvalidReasonTest(unittest.TestCase):
    def test_normal_zero_motion_is_valid(self):
        self.assertIsNone(invalid_reason(sample(tip_dx=0, tip_dy=0)))

    def test_unknown_read_ok_is_valid(self):
        # csv 프로필은 read_ok를 알려 주지 않는다(null).
        self.assertIsNone(invalid_reason(sample(read_ok=None)))

    def test_reported_read_failure(self):
        self.assertEqual(invalid_reason(sample(read_ok=False)), READ_FAIL)

    def test_suspected_failure_pattern(self):
        self.assertEqual(invalid_reason(sample(suspect_fail=True)), SUSPECT_FAIL)

    def test_quality_filters_only_when_policy_says_low(self):
        self.assertEqual(invalid_reason(sample(quality_state="low")), LOW_QUALITY)
        for state in ("not_evaluated", "no_policy", "ok"):
            self.assertIsNone(invalid_reason(sample(quality_state=state)), state)


class SensorOutputExampleTest(unittest.TestCase):
    """센서 출력 예제(S15P31C105-94)의 채널 입력을 감지 유효성 기준으로 대조한다."""

    def test_legacy_csv_rows(self):
        cases = {  # ID: (ChannelSample 인자, 기대 이유)
            "L1 정상 0": ({"tip_dx": 0, "tip_dy": 0}, None),
            "L2 실패 대체값": ({"suspect_fail": True}, SUSPECT_FAIL),
            "L3 IQA 255 단독": ({"tip_dx": 3, "tip_dy": -2}, None),
            "L4 IQA 10, 기준 없음": ({"tip_dx": 8, "tip_dy": -3}, None),
        }
        for name, (kwargs, expected) in cases.items():
            with self.subTest(name):
                self.assertEqual(invalid_reason(sample(**kwargs)), expected)

    def test_explicit_read_and_quality_states(self):
        cases = {
            "Q1 성공, 미평가": ({"read_ok": True, "quality_state": "not_evaluated"}, None),
            "Q2 성공, 기준 없음": ({"read_ok": True, "quality_state": "no_policy"}, None),
            "Q3 성공, low": ({"read_ok": True, "quality_state": "low"}, LOW_QUALITY),
            "Q4 성공, ok": ({"read_ok": True, "quality_state": "ok"}, None),
            "Q5 명시적 실패": ({"read_ok": False}, READ_FAIL),
            "Q6 성공인데 숫자가 실패 조합": ({"read_ok": True, "suspect_fail": True}, None),
            "Q7 명시적 실패, 새 값 없음": ({"read_ok": False}, READ_FAIL),
        }
        for name, (kwargs, expected) in cases.items():
            with self.subTest(name):
                self.assertEqual(invalid_reason(sample(**kwargs)), expected)


class SplitValidTest(unittest.TestCase):
    def test_keeps_order_and_reasons(self):
        a = sample(channel_id=0, tip_dx=3)
        b = sample(channel_id=1, suspect_fail=True)
        c = sample(channel_id=2, tip_dx=0)
        valid, invalid = split_valid([a, b, c])
        self.assertEqual(valid, [a, c])
        self.assertEqual(invalid, [(b, SUSPECT_FAIL)])


if __name__ == "__main__":
    unittest.main()
