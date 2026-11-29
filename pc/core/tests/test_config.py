import unittest

from core.detection.config import DetectionConfig
from core.detection.model import ChannelSample, DetectResult, SensorFrame, SlipState, layout_from_payload


class DetectionConfigTest(unittest.TestCase):
    def test_detection_defaults(self):
        config = DetectionConfig()
        self.assertEqual((config.suspect_threshold, config.slip_threshold), (12.0, 25.0))
        self.assertEqual((config.suspect_hold, config.slip_hold, config.release_hold), (2, 3, 5))
        self.assertEqual(config.min_valid_channels, 1)

    def test_rejects_suspect_above_slip(self):
        with self.assertRaises(ValueError):
            DetectionConfig(suspect_threshold=30.0, slip_threshold=25.0)

    def test_rejects_zero_hold(self):
        with self.assertRaises(ValueError):
            DetectionConfig(slip_hold=0)


class ModelTest(unittest.TestCase):
    def test_channel_key_includes_source(self):
        a = ChannelSample("sensor:mcu0", 0, 0, 0)
        b = ChannelSample("sensor:mcu1", 0, 0, 0)
        self.assertNotEqual(a.key, b.key)

    def test_payload_uses_data_format_names(self):
        result = DetectResult(
            tip="left", state=SlipState.SLIP, peak_v=26.9, peak_channel=("sensor:mcu0", 1),
            over_channels=(("sensor:mcu0", 1),), dir_dx=7.0, dir_dy=26.0, valid_channels=4,
            config_version="design-example-0", src_source="sensor:mcu0", src_seq=8,
            t_host_us=0, t_device_ms=1070,
        )
        payload = result.to_payload()
        self.assertEqual(payload["state"], "slip")
        self.assertEqual(payload["peak_channel"], {"source": "sensor:mcu0", "channel_id": 1})
        self.assertEqual(payload["over_channels"], [{"source": "sensor:mcu0", "channel_id": 1}])


class MessageTest(unittest.TestCase):
    """데이터 형식 6.2·6.4절 예제 메시지를 그대로 넣는다."""

    def test_sensor_frame_message(self):
        message = {
            "topic": "sensor/frame", "source": "sensor:mcu0", "session": "s20261022a",
            "seq": 812, "t_host_us": 5038120044, "t_device_ms": 123456, "msg_ver": "0.1",
            "payload": {"source_profile": "csv", "channels": [
                {"channel_id": 0, "read_ok": None, "dx": 3, "dy": -2, "tip_dx": 3, "tip_dy": -2,
                 "frame_avg": 142, "shutter": 37, "iqa": 91, "quality_state": "not_evaluated"},
                {"channel_id": 2, "read_ok": None, "suspect_fail": True, "dx": 0, "dy": 0, "tip_dx": 0,
                 "tip_dy": 0, "frame_avg": 0, "shutter": 0, "iqa": 255, "quality_state": "not_evaluated"},
            ]},
        }
        frame = SensorFrame.from_message(message)
        self.assertEqual((frame.src_source, frame.src_seq, frame.t_device_ms), ("sensor:mcu0", 812, 123456))
        self.assertEqual(frame.channels[0].key, ("sensor:mcu0", 0))
        self.assertTrue(frame.channels[1].suspect_fail)

    def test_uses_tip_axes_not_raw(self):
        message = {"source": "sensor:mcu0", "seq": 1, "t_host_us": 0, "t_device_ms": 0, "payload": {
            "channels": [{"channel_id": 4, "dx": 4, "dy": -1, "tip_dx": -4, "tip_dy": -1}]}}
        sample = SensorFrame.from_message(message).channels[0]
        self.assertEqual((sample.tip_dx, sample.tip_dy), (-4, -1))

    def test_read_ok_is_normalized(self):
        cases = {True: True, False: False, None: None, 1: True, 0: False, "1": True, "0": False, "": None}
        for raw, expected in cases.items():
            message = {"source": "sensor:mcu0", "seq": 1, "t_host_us": 0, "t_device_ms": 0, "payload": {
                "channels": [{"channel_id": 0, "tip_dx": 0, "tip_dy": 0, "read_ok": raw}]}}
            with self.subTest(raw=raw):
                self.assertIs(SensorFrame.from_message(message).channels[0].read_ok, expected)

    def test_unknown_read_ok_is_rejected(self):
        message = {"source": "sensor:mcu0", "seq": 1, "t_host_us": 0, "t_device_ms": 0, "payload": {
            "channels": [{"channel_id": 0, "tip_dx": 0, "tip_dy": 0, "read_ok": "maybe"}]}}
        with self.assertRaises(ValueError):
            SensorFrame.from_message(message)

    def test_layout_payload(self):
        payload = {"layout_version": "2026-10-22-a", "channels": [
            {"source": "sensor:mcu0", "channel_id": 0, "tip": "left"},
            {"source": "sensor:mcu1", "channel_id": 0, "tip": "right"},
        ]}
        self.assertEqual(layout_from_payload(payload),
                         {("sensor:mcu0", 0): "left", ("sensor:mcu1", 0): "right"})


if __name__ == "__main__":
    unittest.main()
