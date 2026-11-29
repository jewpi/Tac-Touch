"""게이트웨이 장치 요청 시험 (S15P31C105-229). 모의 포트·모의 시리얼 입력만 쓴다."""

import asyncio
import socket
import tempfile
import time
import unittest
from pathlib import Path

from core.gateway.__main__ import live, replay
from core.gateway.devices import Devices

from .test_gateway import ALL, connect, recv_json, req
from .test_line_reader import FakeConn

STREAM = [b"time_ms,dx,dy,frame_avg,shutter,iqa\n", b"10,1,2,3,4,5\n"]
PORTS = [{"path": "COM9", "info": "Arduino Nano 33 IoT [2341:8057]", "vid": 0x2341, "pid": 0x8057,
          "serial_number": None, "sensor_candidate": True}]


class Conn(FakeConn):
    def __init__(self, chunks):
        super().__init__(chunks)
        self.closed = False

    def close(self):
        self.closed = True


class Unplugged(Conn):
    """데이터를 다 보낸 뒤 USB가 빠진 것처럼 읽기에서 오류를 낸다."""

    def read(self, n):
        if self.chunks:
            return self.chunks.pop(0)
        raise OSError("장치를 인식할 수 없음")


class DevicesTest(unittest.TestCase):
    def setUp(self):
        self.sent, self.opened, self.forgot = [], {}, []
        self.devices = Devices(lambda *msg: self.sent.append(msg), lambda *key: self.forgot.append(key),
                               ports=lambda: PORTS, opener=self.open)

    def open(self, port):
        if port == "COM404":
            raise OSError("포트 없음")
        self.opened[port] = Conn(list(STREAM))
        return self.opened[port]

    def call(self, handler, **body):
        replies = []
        handler(body, lambda status, detail="", result=None: replies.append((status, detail, result)))
        return replies

    def test_ports_answer_in_gui_shape(self):
        self.assertEqual(self.call(self.devices.ports), [("applied", "", [{"path": "COM9", "info": PORTS[0]["info"]}])])

    def test_connect_opens_port_and_frames_follow(self):
        replies = self.call(self.devices.connect, role="collector", port="COM9", device_key="mcu0")
        self.assertEqual([r[0] for r in replies], ["accepted", "applied"])
        deadline = time.monotonic() + 1
        while not any(m[0] == "sensor/frame" for m in self.sent) and time.monotonic() < deadline:
            self.devices.poll()
        frame = next(m for m in self.sent if m[0] == "sensor/frame")
        self.assertEqual(frame[1], "sensor:mcu0")
        self.assertEqual(frame[2]["channels"][0]["dx"], 1)
        self.devices.close()
        self.assertTrue(self.opened["COM9"].closed)

    def test_open_failure_is_rejected_with_reason(self):
        replies = self.call(self.devices.connect, role="collector", port="COM404", device_key="mcu0")
        self.assertEqual(replies[-1][:2], ("rejected", "OSError: 포트 없음"))

    def test_port_used_by_another_board_is_rejected(self):
        self.call(self.devices.connect, role="collector", port="COM9", device_key="mcu0")
        replies = self.call(self.devices.connect, role="collector", port="COM9", device_key="mcu1")
        self.assertEqual(replies, [("rejected", "COM9는 다른 장치가 쓰는 중", None)])
        self.devices.close()

    def test_bad_request_and_gripper_are_rejected_without_opening(self):
        for body in ({"role": "collector", "port": "COM9", "device_key": "a:b"}, {"role": "collector", "device_key": "mcu0"},
                     {"role": "mechanism", "port": "COM9", "device_key": "g0"}):
            self.assertEqual(self.call(self.devices.connect, **body)[0][0], "rejected")
        self.assertEqual(self.opened, {})

    def test_read_error_forgets_frames(self):
        # USB 분리처럼 수신 오류로 끊겨도 옛 프레임을 새 GUI에 보내지 않는다 (!94 재리뷰)
        self.devices.opener = lambda port: Unplugged(list(STREAM))
        self.call(self.devices.connect, role="collector", port="COM9", device_key="mcu0")
        self.forgot.clear()
        deadline = time.monotonic() + 1
        while self.devices.connections["mcu0"].state != "disconnected" and time.monotonic() < deadline:
            self.devices.poll()
        self.assertEqual(self.devices.connections["mcu0"].state, "disconnected")
        self.assertEqual(self.forgot, [("sensor/frame", "sensor:mcu0")])
        self.devices.close()

    def test_disconnect_closes_port(self):
        self.call(self.devices.connect, role="collector", port="COM9", device_key="mcu0")
        self.assertEqual(self.call(self.devices.disconnect, role="collector", device_key="mcu0", port="COM9")[0][:2],
                         ("applied", "연결 해제"))
        self.assertTrue(self.opened["COM9"].closed)
        self.assertEqual(self.sent[-1][2]["state"], "disconnected")
        self.assertEqual(self.forgot[-1], ("sensor/frame", "sensor:mcu0"))  # 해제한 장치의 옛 프레임을 새 GUI에 보내지 않는다


class LiveGatewayTest(unittest.IsolatedAsyncioTestCase):
    async def test_gui_connects_board_and_receives_frames(self):
        conns = []

        def opener(port):
            conns.append(Conn(list(STREAM)))
            return conns[-1]

        with socket.socket() as s:  # 빈 포트를 하나 골라 live에 넘긴다
            s.bind(("127.0.0.1", 0))
            port = s.getsockname()[1]
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        task = asyncio.create_task(live(port, data_dir=Path(temporary.name), gateway_options={"open_grants": ALL}, ports=lambda: PORTS, opener=opener))
        try:
            for _ in range(50):
                try:
                    reader, writer, _ = await connect(port)
                    break
                except OSError:
                    await asyncio.sleep(0.02)
            writer.write(req("subscribe", "s1", session=""))
            session = (await recv_json(reader))["session"]
            writer.write(req("device/connect", "c1", session=session, role="collector", port="COM9", device_key="mcu0"))
            seen = set()
            while "sensor/frame" not in seen:
                msg = await recv_json(reader, timeout=2)
                seen.add(msg.get("topic") or f"res:{msg['status']}")
            self.assertTrue({"res:accepted", "res:applied", "sensor/link"} <= seen)
            writer.write(req("device/disconnect", "d1", session=session, role="collector", port="COM9", device_key="mcu0"))
            while (await recv_json(reader, timeout=2)).get("req_id") != "d1":
                pass
            # 해제 뒤 새로 접속한 GUI는 끊긴 센서의 옛 프레임을 받지 않는다
            reader2, writer2, _ = await connect(port)
            writer2.write(req("subscribe", "s2", session=""))
            topics = []
            while (msg := await recv_json(reader2))["type"] != "res":
                topics.append(msg["topic"])
            self.assertIn("sensor/link", topics)
            self.assertNotIn("sensor/frame", topics)
            writer.close()
            writer2.close()
        finally:
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)
        self.assertTrue(conns[0].closed)  # 게이트웨이를 끄면 포트를 놓는다


class ReplayConnectTest(unittest.IsolatedAsyncioTestCase):
    async def test_connect_resends_link_for_gui_that_registers_board_late(self):
        # 재생의 첫 sensor/link는 GUI가 보드를 등록하기 전에 와서 버려진다. 연결 요청 때 다시 보낸다 (!94 재리뷰)
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        path = Path(temporary.name) / "replay.csv"
        path.write_text("time_ms,dx,dy,frame_avg,shutter,iqa\n10,1,2,3,4,5\n", encoding="utf-8")
        with socket.socket() as s:
            s.bind(("127.0.0.1", 0))
            port = s.getsockname()[1]
        task = asyncio.create_task(replay(path, hz=200, port=port, open_grants=ALL, data_dir=path.parent / "data"))
        try:
            for _ in range(50):
                try:
                    reader, writer, _ = await connect(port)
                    break
                except OSError:
                    await asyncio.sleep(0.02)
            writer.write(req("subscribe", "s1", session=""))
            while (msg := await recv_json(reader))["type"] != "res":
                pass
            session = msg["session"]
            writer.write(req("device/connect", "c1", session=session, role="collector", port=f"replay:{path.name}", device_key="mcu0"))
            topics = []
            while "sensor/link" not in topics:
                msg = await recv_json(reader, timeout=2)
                if msg["type"] == "msg":
                    topics.append(msg["topic"])
            writer.close()
        finally:
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)


if __name__ == "__main__":
    unittest.main()
