"""센서 연결 관리 시험 (S15P31C105-113). 모의 포트만 쓴다."""

import threading
import time
import unittest

from core.sensor.connection import SensorConnection

HEADER = "time_ms," + ",".join(f"ch{k}_{f}" for k in (0, 1) for f in ("dx", "dy", "frame_avg", "shutter", "iqa", "status"))
ROW = "100," + ",".join(["1,2,50,30,100,3"] * 2)


class FakePort:
    """줄을 한 번 내보내고, 그 뒤로는 비어 있는 포트. fail이 있으면 읽기에서 예외(USB 분리)."""

    def __init__(self, lines=(), fail=None):
        self.data = [("\n".join(lines) + "\n").encode()] if lines else []
        self.fail = fail
        self.closed = False
        self.sent = threading.Event()

    def read(self, n):
        if self.data:
            out = self.data.pop(0)
            self.sent.set()
            return out
        if self.fail:
            raise self.fail
        time.sleep(0.005)
        return b""

    def write(self, data):
        pass

    def close(self):
        self.closed = True


def wait(cond, timeout=1.0):
    end = time.monotonic() + timeout
    while not cond() and time.monotonic() < end:
        time.sleep(0.005)
    return cond()


class SensorConnectionTest(unittest.TestCase):
    def setUp(self):
        self.out = []
        self.ports = []

    def opener(self, lines=(), fail=None):
        def open_(name):
            self.ports.append(FakePort(lines, fail))
            return self.ports[-1]
        return open_

    def links(self):
        return [(p["state"], p["profile_unknown"], p["detail"]) for t, _, p, *_ in self.out if t == "sensor/link"]

    def test_open_header_frame_close(self):
        conn = SensorConnection(lambda *a: self.out.append(a), opener=self.opener([HEADER, ROW]))
        conn.signs = {0: (1, 1), 2: (-1, 1)}  # ch1은 배치에 없음, ch2는 헤더에 없음
        self.assertTrue(conn.open("COM9"))
        self.assertTrue(wait(lambda: conn.poll() or conn.link()["channels"]))
        self.assertEqual(self.links(), [("connecting", True, None), ("connected", True, None), ("connected", False, None)])
        frame = [a for a in self.out if a[0] == "sensor/frame"][0]
        self.assertEqual((frame[1], frame[4]), ("sensor:mcu0", 100))
        ch0, ch1 = frame[2]["channels"]
        self.assertEqual((ch0["tip_dx"], ch0["tip_dy"]), (1, 2))
        self.assertEqual((ch1["tip_dx"], ch1["tip_dy"]), (None, None))
        self.assertEqual(conn.link()["missing_channels"], [2])  # 배치에 있는데 헤더에 없는 채널
        conn.close()
        self.assertTrue(self.ports[0].closed)
        self.assertEqual(conn.link()["state"], "disconnected")

    def test_link_changes_are_sent_even_with_same_profile(self):
        # !90 리뷰 재현: 같은 csv_v2에서 채널이 줄고, 무효 행이 오고, 정상 프레임이 다시 온다
        header0 = "time_ms," + ",".join(f"ch0_{f}" for f in ("dx", "dy", "frame_avg", "shutter", "iqa", "status"))
        conn = SensorConnection(lambda *a: self.out.append(a), opener=self.opener())
        conn.signs = {0: (1, 1), 1: (1, 1)}
        conn.open("COM9")
        port = self.ports[0]

        def feed(*lines):  # 수신 스레드가 줄을 큐에 넣을 때까지 기다린 뒤 poll 한 번
            target = conn._reader.lines + len(lines)
            port.data.append(("\n".join(lines) + "\n").encode())
            self.assertTrue(wait(lambda: conn._reader.lines >= target))
            conn.poll()

        def sent():
            return [p for t, _, p, *_ in self.out if t == "sensor/link"][-1]

        feed(HEADER)
        self.assertEqual((sent()["channels"], sent()["missing_channels"]), ([0, 1], []))
        feed(header0)
        self.assertEqual((sent()["channels"], sent()["missing_channels"]), ([0], [1]))
        feed("bad,row")
        self.assertEqual(sent()["invalid_lines"], 1)
        count = len(self.out)
        feed("100,1,2,50,30,100,3")
        self.assertEqual([t for t, *_ in self.out[count:]], ["sensor/frame"])  # 바뀐 게 없으면 link를 다시 보내지 않는다
        conn.close()

    def test_waits_for_late_header_without_writing(self):
        # 10/30 실물: v2 보드는 PC 입력을 읽지 않아 선별(~40초) 중 쓰기가 쌓이면 시간 초과로 끊겼다.
        # 수신 전용이면 쓰지 않으므로, 늦게 온 헤더(앞의 거부된 헤더 뒤)로 프로필을 정한다
        class V2Board(FakePort):
            def write(self, data):
                raise TimeoutError("Write timeout")  # 버퍼가 찬 v2 보드

        port = V2Board()
        conn = SensorConnection(lambda *a: self.out.append(a), opener=lambda name: port)
        conn.open("COM9")
        time.sleep(0.05)
        port.data.append(b"time_ms,ch0_dx,ch0_dy\n")  # 파서가 거부하는 헤더
        time.sleep(0.05)
        port.data.append((HEADER + "\n").encode())  # 선별이 끝난 뒤 보드가 보낸 헤더
        self.assertTrue(wait(lambda: conn.poll() is not None and not conn.link()["profile_unknown"], timeout=2))
        self.assertEqual((conn.state, conn.link()["channels"], conn.detail), ("connected", [0, 1], None))
        conn.close()

    def test_broken_lines_count_as_invalid(self):
        conn = SensorConnection(lambda *a: self.out.append(a), opener=self.opener([HEADER, "10,ÿ", ROW]))
        conn.open("COM9")
        self.assertTrue(wait(lambda: conn.poll() or conn.link()["channels"]))
        self.assertEqual(conn.link()["invalid_lines"], 1)  # ASCII가 아닌 줄은 줄 분리기에서 버린다
        conn.close()
        self.assertEqual(conn.link()["invalid_lines"], 1)  # 닫아도 센 값을 잃지 않는다

    def test_open_close_reopen_ten_times(self):
        conn = SensorConnection(lambda *a: self.out.append(a), opener=self.opener([HEADER]))
        for _ in range(10):
            self.assertTrue(conn.open("COM9"))
            conn.close()
        self.assertTrue(all(p.closed for p in self.ports))
        self.assertEqual(len(self.ports), 10)

    def test_reopen_forgets_previous_header(self):
        conn = SensorConnection(lambda *a: self.out.append(a), opener=self.opener([HEADER]))
        conn.open("COM9")
        self.assertTrue(wait(lambda: conn.poll() or not conn.link()["profile_unknown"]))
        conn.open("COM9")  # 열린 채로 다시 열면 먼저 닫는다
        self.assertTrue(self.ports[0].closed)
        self.assertTrue(conn.link()["profile_unknown"])

    def test_port_in_use_reports_reason(self):
        conn = SensorConnection(lambda *a: self.out.append(a), opener=self.opener(fail=None))
        conn.opener = lambda name: (_ for _ in ()).throw(PermissionError(13, "Access is denied"))
        self.assertFalse(conn.open("COM9"))
        state, _, error = self.links()[-1]
        self.assertEqual(state, "disconnected")
        self.assertIn("PermissionError", error)
        self.assertEqual(conn.poll(), 0)

    def test_unplug_releases_port_and_reports_error(self):
        conn = SensorConnection(lambda *a: self.out.append(a), opener=self.opener([HEADER], fail=OSError("device gone")))
        conn.open("COM9")
        self.assertTrue(wait(lambda: conn.poll() is not None and conn.state == "disconnected"))
        self.assertTrue(self.ports[0].closed)
        self.assertIn("device gone", conn.link()["detail"])


if __name__ == "__main__":
    unittest.main()
