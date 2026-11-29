import unittest

from core.detection.config import DetectionConfig
from core.detection.detector import Detector
from core.detection.model import (
    MANUAL, NOT_GRIPPING, SETTLING, ChannelSample, ControlMode, GripMode, SensorFrame, SlipState,
)

MCU0 = "sensor:mcu0"
LAYOUT = {(MCU0, i): "left" for i in range(4)}
SETTLE_MS = 200


def frame(t_ms: int, ch0=(1, 1)) -> SensorFrame:
    """ch0만 움직이고 나머지는 조용한 스캔. t_ms는 PC 시각(ms)."""
    channels = (ChannelSample(MCU0, 0, *ch0),) + tuple(ChannelSample(MCU0, i, 1, 1) for i in range(1, 4))
    return SensorFrame(MCU0, t_ms, t_ms * 1000, t_ms, channels)


def detector(mode: GripMode | None = None, since_ms: int = 0) -> Detector:
    d = Detector(LAYOUT, DetectionConfig(grip_settle_ms=SETTLE_MS))
    if mode is not None:
        d.set_mode(ControlMode(mode, since_ms * 1000))
    return d


class PermissionTest(unittest.TestCase):
    """감지 판정 규칙 5절 출력 조건. 감시와 판정은 계속하고 보정 허용만 막는다."""

    def test_no_mode_yet_is_not_gripping(self):
        result = detector().process(frame(1000))[0]
        self.assertEqual((result.actionable, result.suppress_reason), (False, NOT_GRIPPING))

    def test_releasing_and_stopped_keep_monitoring(self):
        for mode in (GripMode.RELEASING, GripMode.STOPPED):
            with self.subTest(mode=mode):
                d = detector(mode)
                results = [d.process(frame(1000 + 10 * i, (30, 0)))[0] for i in range(3)]
                # 감시는 계속되어 미끄러짐까지 판정하지만, 보정에는 쓰지 못한다.
                self.assertEqual(results[-1].state, SlipState.SLIP)
                self.assertTrue(all(not r.actionable and r.suppress_reason == NOT_GRIPPING for r in results))

    def test_manual_mode(self):
        result = detector(GripMode.MANUAL).process(frame(1000))[0]
        self.assertEqual((result.actionable, result.suppress_reason), (False, MANUAL))

    def test_settling_right_after_grip(self):
        d = detector(GripMode.GRIPPING, since_ms=1000)
        within = d.process(frame(1000 + SETTLE_MS - 10))[0]
        after = d.process(frame(1000 + SETTLE_MS))[0]
        self.assertEqual((within.actionable, within.suppress_reason), (False, SETTLING))
        self.assertEqual((after.actionable, after.suppress_reason), (True, None))

    def test_payload_has_permission_fields(self):
        payload = detector(GripMode.MANUAL).process(frame(1000))[0].to_payload()
        self.assertEqual((payload["actionable"], payload["suppress_reason"]), (False, "manual"))


class SettleResetTest(unittest.TestCase):
    def test_motion_while_closing_does_not_trigger_correction(self):
        d = detector(GripMode.GRIPPING, since_ms=1000)
        # 잡는 동안 크게 움직여 미끄러짐까지 쌓인다(보정 보류).
        for t in (1050, 1100, 1150):
            closing = d.process(frame(t, (30, 0)))[0]
        self.assertEqual((closing.state, closing.actionable), (SlipState.SLIP, False))
        # 보정이 허용되는 첫 스캔에서 횟수를 새로 세므로, 그 전에 쌓인 미끄러짐으로 보정하지 않는다.
        first = d.process(frame(1200, (1, 1)))[0]
        self.assertEqual((first.state, first.actionable), (SlipState.NORMAL, True))

    def test_slip_after_settle_is_actionable(self):
        d = detector(GripMode.GRIPPING, since_ms=1000)
        results = [d.process(frame(1200 + 10 * i, (30, 0)))[0] for i in range(3)]
        self.assertEqual((results[-1].state, results[-1].actionable), (SlipState.SLIP, True))

    def test_new_grip_restarts_settling(self):
        d = detector(GripMode.GRIPPING, since_ms=1000)
        self.assertTrue(d.process(frame(1300))[0].actionable)
        d.set_mode(ControlMode(GripMode.RELEASING, 1400 * 1000))
        self.assertFalse(d.process(frame(1450))[0].actionable)
        d.set_mode(ControlMode(GripMode.GRIPPING, 1500 * 1000))
        self.assertEqual(d.process(frame(1550))[0].suppress_reason, SETTLING)
        self.assertTrue(d.process(frame(1700))[0].actionable)


class ControlModeMessageTest(unittest.TestCase):
    def test_from_message(self):
        message = {"topic": "control/mode", "source": "core", "seq": 3, "t_host_us": 10,
                   "payload": {"mode": "gripping", "since_t_host_us": 5038000000}}
        self.assertEqual(ControlMode.from_message(message), ControlMode(GripMode.GRIPPING, 5038000000))

    def test_unknown_mode_is_rejected(self):
        message = {"payload": {"mode": "holding", "since_t_host_us": 0}}
        with self.assertRaises(ValueError):
            ControlMode.from_message(message)


if __name__ == "__main__":
    unittest.main()
