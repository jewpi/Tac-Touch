"""수신 줄 분리·큐 시험 (S15P31C105-115). 모의 입력만 쓴다."""

import time
import unittest

from core.sensor.line_reader import LineSplitter, SerialLineReader


class FakeConn:
    def __init__(self, chunks):
        self.chunks = list(chunks)
        self.written = []

    def read(self, n):
        return self.chunks.pop(0) if self.chunks else b""

    def write(self, data):
        self.written.append(data)


class LineSplitterTest(unittest.TestCase):
    def test_first_line_after_connect_is_kept(self):
        # 헤더가 첫 줄로 올 수 있다. 반쪽 줄은 파서가 무효 행으로 거른다.
        s = LineSplitter()
        self.assertEqual(s.feed(b"time_ms,dx\n,3,4\n"), ["time_ms,dx", ",3,4"])
        self.assertEqual(s.dropped, 0)

    def test_line_split_across_chunks(self):
        s = LineSplitter()
        self.assertEqual(s.feed(b"10,1"), [])
        self.assertEqual(s.feed(b",2\n"), ["10,1,2"])

    def test_many_lines_in_one_chunk(self):
        s = LineSplitter()
        self.assertEqual(s.feed(b"a\nb\nc\nd"), ["a", "b", "c"])
        self.assertEqual(s.feed(b"\n"), ["d"])

    def test_crlf_and_lf(self):
        s = LineSplitter()
        self.assertEqual(s.feed(b"a\r\nb\n\r\n"), ["a", "b", ""])

    def test_crlf_split_between_chunks(self):
        s = LineSplitter()
        self.assertEqual(s.feed(b"a\r"), [])
        self.assertEqual(s.feed(b"\nb\n"), ["a", "b"])

    def test_too_long_line_dropped_without_growing_buffer(self):
        s = LineSplitter(max_line_bytes=32)
        for _ in range(10):
            self.assertEqual(s.feed(b"x" * 20), [])
            self.assertLessEqual(len(s._buf), 32)
        self.assertEqual(s.feed(b"tail\nok\n"), ["ok"])
        self.assertEqual(s.dropped, 1)

    def test_too_long_line_in_one_chunk(self):
        s = LineSplitter(max_line_bytes=32)
        self.assertEqual(s.feed(b"y" * 40 + b"\nok\n"), ["ok"])
        self.assertEqual(s.dropped, 1)

    def test_non_ascii_dropped(self):
        s = LineSplitter()
        self.assertEqual(s.feed(b"\xff\xfe\nok\n"), ["ok"])
        self.assertEqual(s.dropped, 1)

    def test_reset_discards_previous_connection_bytes(self):
        s = LineSplitter()
        s.feed(b"half")
        s.reset()
        self.assertEqual(s.feed(b"ine\nok\n"), ["ine", "ok"])


class SerialLineReaderTest(unittest.TestCase):
    def test_poll_queues_lines_with_time(self):
        r = SerialLineReader(FakeConn([b"a\nb", b"\n", b""]))
        for _ in range(3):
            r.poll()
        got = r.drain()
        self.assertEqual([line for _, line in got], ["a", "b"])
        self.assertLessEqual(got[0][0], got[1][0])
        st = r.stats()
        self.assertEqual((st["lines"], st["dropped_lines"], st["queued"]), (2, 0, 0))
        self.assertEqual(st["last_rx_us"], got[1][0])

    def test_queue_full_drops_oldest(self):
        r = SerialLineReader(FakeConn([b"1\n2\n3\n4\n"]), max_queue=2)
        r.poll()
        self.assertEqual([line for _, line in r.drain()], ["3", "4"])
        self.assertEqual(r.queue_dropped, 2)

    def test_drain_limit(self):
        r = SerialLineReader(FakeConn([b"1\n2\n3\n"]))
        r.poll()
        self.assertEqual(len(r.drain(limit=2)), 2)
        self.assertEqual(len(r.drain()), 1)

    def test_reader_never_writes_to_sensor(self):
        # 수신 전용: v2 스케치는 PC 입력을 읽지 않아, 쓰면 보드 버퍼가 차서 쓰기 시간 초과로 끊긴다 (10/30 실물)
        conn = FakeConn([b"", b"10,1,2\n", b"time_ms,dx,dy\n11,1,2\n", b""])
        r = SerialLineReader(conn)
        for _ in range(4):
            r.poll()
        self.assertEqual(conn.written, [])
        self.assertEqual([line for _, line in r.drain()], ["10,1,2", "time_ms,dx,dy", "11,1,2"])

    def test_unplugged_port_stops_thread_and_reports_error(self):
        class UnpluggedConn(FakeConn):
            def read(self, n):
                if self.chunks:
                    return self.chunks.pop(0)
                raise OSError("device disconnected")  # pyserial SerialException도 OSError 계열

        r = SerialLineReader(UnpluggedConn([b"time_ms,dx\n1,2\n"]))
        r.start()
        r._thread.join(2)
        self.assertFalse(r._thread.is_alive())
        self.assertEqual(r.stats()["error"], "OSError: device disconnected")
        self.assertEqual([line for _, line in r.drain()], ["time_ms,dx", "1,2"])  # 끊기기 전 줄은 남음
        r.conn = FakeConn([b"time_ms,dx\n"])  # 다시 연결하면 오류를 지우고 처음부터
        r.start()
        r.stop()
        self.assertIsNone(r.error)

    def test_thread_start_stop(self):
        chunks = [b"%d\n" % i for i in range(100)]
        r = SerialLineReader(FakeConn(chunks))
        r.start()
        deadline = time.monotonic() + 2
        while r.lines < 100 and time.monotonic() < deadline:
            time.sleep(0.01)
        r.stop()
        self.assertFalse(r._thread.is_alive())
        self.assertEqual([line for _, line in r.drain()], [str(i) for i in range(100)])


if __name__ == "__main__":
    unittest.main()
