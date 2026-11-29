"""포트 목록·센서 보드 식별 시험 (S15P31C105-74). 모의 포트·입력만 쓴다."""

import unittest
from types import SimpleNamespace

from core.sensor.ports import list_ports, probe_profile

from .test_line_reader import FakeConn


def port(device, description, vid=None, pid=None, serial_number=None):
    return SimpleNamespace(device=device, description=description, vid=vid, pid=pid, serial_number=serial_number)


class ListPortsTest(unittest.TestCase):
    def test_nano_comes_first_with_usb_info(self):
        found = list_ports(lambda: [
            port("COM3", "표준 Bluetooth 링크(COM3)"),
            port("COM7", "USB-SERIAL CH340", 0x1A86, 0x7523),
            port("COM9", "USB 직렬 장치(COM9)", 0x2341, 0x8057, "ABC123"),
        ])
        self.assertEqual([p["path"] for p in found], ["COM9", "COM3", "COM7"])
        self.assertEqual(found[0]["info"], "Arduino Nano 33 IoT [2341:8057 SN ABC123]")
        self.assertTrue(found[0]["sensor_candidate"])
        self.assertEqual(found[1]["info"], "표준 Bluetooth 링크(COM3)")
        self.assertEqual(found[2]["info"], "USB-SERIAL CH340 [1A86:7523]")
        self.assertFalse(found[2]["sensor_candidate"])

    def test_other_arduino_board_is_not_a_candidate(self):
        found = list_ports(lambda: [port("COM5", "Arduino GIGA", 0x2341, 0x0266)])
        self.assertFalse(found[0]["sensor_candidate"])

    def test_no_ports(self):
        self.assertEqual(list_ports(lambda: []), [])


class ProbeProfileTest(unittest.TestCase):
    def test_v2_header_is_recognised(self):
        header = "time_ms," + ",".join(f"ch{k}_{f}" for k in (0, 1) for f in ("dx", "dy", "frame_avg", "shutter", "iqa", "status"))
        conn = FakeConn([b"#PROTO version=2\n", header.encode() + b"\n"])
        parser = probe_profile(conn, timeout_s=1)
        self.assertEqual((parser.profile, parser.channel_ids), ("csv_v2", [0, 1]))
        self.assertEqual(conn.written, [])  # 수신 전용: 센서에 쓰지 않는다

    def test_rejected_header_then_good_header(self):
        # 파서가 거부한 헤더 뒤에 보드가 다시 보낸 정상 헤더(DTR 재연결 등)를 받아들인다
        conn = FakeConn([b"time_ms,ch0_dx,ch0_dy\n", b"time_ms,dx,dy,frame_avg,shutter,iqa\n"])
        self.assertEqual(probe_profile(conn, timeout_s=1).profile, "csv")

    def test_no_header_is_profile_unknown(self):
        # 헤더 없이 데이터만 오면 열 수로 추정하지 않는다
        self.assertIsNone(probe_profile(FakeConn([b"10,1,2,3,4,5\n"]), timeout_s=0.05))


if __name__ == "__main__":
    unittest.main()
