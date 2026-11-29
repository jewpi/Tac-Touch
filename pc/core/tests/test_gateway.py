"""GUI 게이트웨이 시험 (S15P31C105-225). 실제 로컬 소켓에 시험용 WebSocket 클라이언트로 접속한다."""

import asyncio
import base64
import json
import os
import struct
import tempfile
import threading
import unittest
from pathlib import Path

from core.gateway import Caller, Gateway, Stamper, load_tokens
from core.gateway import server, ws
from core.gateway.__main__ import replay

SESSION = "s-test"
ALL = frozenset(server.GRANTS)  # 토큰 없는 현행 GUI 연결 (개발용 open_grants)


async def connect(port: int, origin: str | None = None):
    reader, writer = await asyncio.open_connection("127.0.0.1", port)
    key = base64.b64encode(os.urandom(16)).decode()
    extra = f"Origin: {origin}\r\n" if origin else ""
    writer.write((f"GET / HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
                  f"Sec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n{extra}\r\n").encode())
    head = (await reader.readuntil(b"\r\n\r\n")).decode()
    if head.startswith("HTTP/1.1 101"):
        assert ws.accept_key(key) in head
    return reader, writer, head


def masked(opcode: int, data: bytes, mask_bit: int = 0x80) -> bytes:
    mask = os.urandom(4)
    n = len(data)
    head = struct.pack("!BB", 0x80 | opcode, mask_bit | n) if n < 126 else struct.pack("!BBH", 0x80 | opcode, mask_bit | 126, n)
    if not mask_bit:
        return head + data
    return head + mask + bytes(b ^ mask[i % 4] for i, b in enumerate(data))


async def recv(reader, timeout: float = 1.0):
    """(opcode, 내용). 텍스트는 JSON으로 읽는다."""
    b1, b2 = await asyncio.wait_for(reader.readexactly(2), timeout)
    n = b2 & 0x7F
    if n == 126:
        (n,) = struct.unpack("!H", await reader.readexactly(2))
    elif n == 127:
        (n,) = struct.unpack("!Q", await reader.readexactly(8))
    data = await reader.readexactly(n)
    return (b1 & 0x0F, json.loads(data) if b1 & 0x0F == ws.TEXT else data)


async def recv_json(reader, timeout: float = 1.0) -> dict:
    opcode, value = await recv(reader, timeout)
    assert opcode == ws.TEXT, opcode
    return value


def req(kind: str, req_id: str = "r1", session: str | None = SESSION, **body) -> bytes:
    return masked(ws.TEXT, json.dumps({"type": "req", "req_id": req_id, "session": session,
                                       "kind": kind, "body": body}).encode())


class GatewayTest(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.handled = []
        self.gw = Gateway(SESSION, {"control/request": self.handler}, rate_hz=1, open_grants=ALL)  # 송신 주기는 시험에서 flush()로 직접
        self.port = await self.gw.start(port=0)
        self.stamp = Stamper()
        self.writers = []

    async def asyncTearDown(self):
        for w in self.writers:
            w.close()
        await self.gw.close()

    def handler(self, body, reply, caller=None):
        self.handled.append(body)
        reply("accepted", "접수")
        # 담당 작업 스레드가 나중에 결과를 알리는 경우
        threading.Thread(target=reply, args=("applied", "완료"), kwargs={"result": {"mode": body["mode"]}}).start()

    async def open(self):
        reader, writer, head = await connect(self.port)
        self.assertTrue(head.startswith("HTTP/1.1 101"), head)
        self.writers.append(writer)
        return reader, writer

    def frame(self, dx: int, t: int = 5_000_000) -> dict:
        payload = {"source_profile": "csv", "channels": [{"channel_id": 0, "read_ok": None, "suspect_fail": False,
                                                          "dx": dx, "dy": 0, "tip_dx": dx, "tip_dy": 0,
                                                          "frame_avg": 1, "shutter": 1, "iqa": 1}]}
        return self.stamp("sensor/frame", "sensor:mcu0", payload, t, 1000 + dx)

    async def test_stamper_counts_per_topic_and_source(self):
        a, b, c = self.frame(1), self.frame(2), self.stamp("sensor/frame", "sensor:mcu1", {}, 1)
        self.assertEqual((a["seq"], b["seq"], c["seq"]), (0, 1, 0))

    async def test_message_has_common_fields(self):
        """데이터 형식 4.4절: 4.1절 공통 필드에 type: msg만 붙인다."""
        self.gw.publish(self.frame(3))
        reader, _ = await self.open()
        msg = await recv_json(reader)
        self.assertEqual(set(msg), {"type", "topic", "source", "session", "seq", "t_host_us", "t_device_ms",
                                    "msg_ver", "payload"})
        self.assertEqual((msg["type"], msg["topic"], msg["session"], msg["msg_ver"]), ("msg", "sensor/frame", SESSION, "0.1"))
        self.assertEqual(msg["t_device_ms"], 1003)

    async def test_rejects_int_outside_json_range(self):
        with self.assertRaises(ValueError):
            self.gw.publish({**self.frame(1), "t_host_us": 2**53})

    async def test_connect_sends_state_first(self):
        """4.2절: 접속하면 배치 → 제어 모드 → 장치 상태 순서로 먼저 받는다."""
        self.gw.publish(self.frame(1))
        self.gw.publish(self.stamp("sensor/link", "sensor:mcu0", {"state": "connected"}, 1))
        self.gw.publish(self.stamp("control/mode", "policy", {"mode": "stopped", "since_t_host_us": 0}, 1))
        self.gw.publish(self.stamp("config/layout", "core", {"channels": []}, 1))
        reader, _ = await self.open()
        topics = [(await recv_json(reader))["topic"] for _ in range(4)]
        self.assertEqual(topics, ["config/layout", "control/mode", "sensor/link", "sensor/frame"])

    async def test_slow_gui_gets_latest_only(self):
        """송신 주기 사이에 쌓인 표시 값은 최신 하나만 보낸다. 손가락별 판정은 따로 유지한다."""
        reader, _ = await self.open()
        for dx in range(10):
            self.gw.publish(self.frame(dx))
        for tip in ("left", "right"):
            self.gw.publish(self.stamp("detect/result", "detect", {"tip": tip, "state": "normal"}, 1))
        self.gw.flush()
        got = [await recv_json(reader) for _ in range(3)]
        self.assertEqual([m["seq"] for m in got if m["topic"] == "sensor/frame"], [9])
        self.assertEqual(sorted(m["payload"]["tip"] for m in got if m["topic"] == "detect/result"), ["left", "right"])
        self.gw.flush()  # 바뀐 것이 없으면 보내지 않는다
        with self.assertRaises(asyncio.TimeoutError):
            await recv(reader, timeout=0.2)

    async def test_request_goes_to_handler_and_results_come_back(self):
        reader, writer = await self.open()
        writer.write(req("control/request", mode="manual"))
        first, second = await recv_json(reader), await recv_json(reader)
        self.assertEqual(self.handled, [{"mode": "manual"}])
        self.assertEqual((first["req_id"], first["status"]), ("r1", "accepted"))
        self.assertEqual((second["status"], second["result"]), ("applied", {"mode": "manual"}))

    async def test_same_req_id_is_not_run_twice(self):
        reader, writer = await self.open()
        writer.write(req("control/request", mode="manual"))
        await recv_json(reader), await recv_json(reader)
        writer.write(req("control/request", mode="manual"))
        again = await recv_json(reader)
        self.assertEqual((again["status"], len(self.handled)), ("applied", 1))
        writer.write(req("control/request", mode="stopped"))
        self.assertEqual((await recv_json(reader))["status"], "rejected")

    async def test_invalid_requests_are_rejected(self):
        reader, writer = await self.open()
        cases = [
            (masked(ws.TEXT, b"{not json"), None),
            (masked(ws.TEXT, json.dumps({"type": "req", "kind": "control/request"}).encode()), None),
            (req("control/request", req_id="r2", session="old-session"), "r2"),
            (req("gripper/raw", req_id="r3"), "r3"),
        ]
        for data, req_id in cases:
            writer.write(data)
            res = await recv_json(reader)
            self.assertEqual((res["type"], res["status"], res["req_id"]), ("res", "rejected", req_id), res)
            self.assertTrue(res["detail"])
        self.assertEqual(self.handled, [])

    async def test_subscribe_without_session_resyncs(self):
        """GUI는 session을 모르고 접속한다. subscribe 결과로 session과 현재 상태를 받는다."""
        self.gw.publish(self.stamp("config/layout", "core", {"channels": []}, 1))
        reader, writer = await self.open()
        await recv_json(reader)
        writer.write(req("subscribe", session=None))
        layout, res = await recv_json(reader), await recv_json(reader)
        self.assertEqual(layout["topic"], "config/layout")
        self.assertEqual((res["status"], res["session"]), ("applied", SESSION))

    async def test_reconnect_gets_current_state(self):
        reader, writer = await self.open()
        self.gw.publish(self.frame(1))
        self.gw.flush()
        await recv_json(reader)
        writer.close()
        await asyncio.sleep(0.05)
        self.gw.publish(self.frame(2))
        reader2, _ = await self.open()
        self.assertEqual((await recv_json(reader2))["payload"]["channels"][0]["dx"], 2)

    async def test_two_guis_both_receive(self):
        (r1, _), (r2, _) = await self.open(), await self.open()
        self.gw.publish(self.frame(4))
        self.gw.flush()
        self.assertEqual((await recv_json(r1))["seq"], (await recv_json(r2))["seq"])

    async def test_foreign_web_page_is_refused(self):
        _, writer, head = await connect(self.port, origin="https://example.com")
        self.writers.append(writer)
        self.assertTrue(head.startswith("HTTP/1.1 403"), head)
        for origin in ("http://localhost:5173", "file://"):
            _, writer, head = await connect(self.port, origin=origin)
            self.writers.append(writer)
            self.assertTrue(head.startswith("HTTP/1.1 101"), (origin, head))

    async def test_null_origin_is_refused(self):
        """외부 페이지의 sandbox iframe은 Origin: null을 보낸다 (MR !85 리뷰 P1)."""
        _, writer, head = await connect(self.port, origin="null")
        self.writers.append(writer)
        self.assertTrue(head.startswith("HTTP/1.1 403"), head)

    async def test_gui_does_not_keep_stale_state_when_updated_mid_flush(self):
        """송신 도중 다른 스레드가 상태를 바꿔도 각 GUI는 결국 최신 값을 받는다 (리뷰 P2)."""
        from core.gateway import server
        (r1, _), (r2, _) = await self.open(), await self.open()
        mode = lambda m: self.stamp("control/mode", "policy", {"mode": m, "since_t_host_us": 0}, 1)
        self.gw.publish(mode("manual"))
        real_dumps, calls = server._dumps, []

        def dumps_and_update(obj):
            if not calls:  # 첫 직렬화 직후 다른 스레드가 바꾼 것처럼
                self.gw.publish(mode("stopped"))
            calls.append(1)
            return real_dumps(obj)

        server._dumps = dumps_and_update
        try:
            self.gw.flush()
        finally:
            server._dumps = real_dumps
        self.gw.flush()
        for reader in (r1, r2):
            got = [(await recv_json(reader))["payload"]["mode"]]
            while True:
                try:
                    got.append((await recv_json(reader, timeout=0.2))["payload"]["mode"])
                except asyncio.TimeoutError:
                    break
            self.assertEqual(got[-1], "stopped", got)

    async def test_half_open_handshake_does_not_block_close(self):
        """헤더를 다 보내지 않은 연결이 있어도 close()가 끝나고, 종료 뒤 핸드셰이크는 받지 않는다 (리뷰 P2)."""
        reader, writer = await asyncio.open_connection("127.0.0.1", self.port)
        self.writers.append(writer)
        writer.write(b"GET / HTTP/1.1\r\nHost: 127.0.0.1\r\n")
        await asyncio.sleep(0.05)
        await asyncio.wait_for(self.gw.close(), 2)
        writer.write(b"Upgrade: websocket\r\n\r\n")
        self.assertEqual(await asyncio.wait_for(reader.read(), 2), b"")

    async def test_expired_req_id_is_not_run_again(self):
        """결과 보관 한도를 넘어 지운 req_id가 다시 와도 실행하지 않는다 (재리뷰 P2)."""
        from core.gateway import server
        reader, writer = await self.open()
        old, server.MAX_TRACKED = server.MAX_TRACKED, 2
        try:
            for rid in ("a", "b", "c"):
                writer.write(req("control/request", req_id=rid, mode="manual"))
                await recv_json(reader), await recv_json(reader)
            writer.write(req("control/request", req_id="a", mode="manual"))
            res = await recv_json(reader)
        finally:
            server.MAX_TRACKED = old
        self.assertEqual((res["req_id"], res["status"], res["detail"]), ("a", "rejected", server.EXPIRED_DETAIL))
        self.assertEqual(len(self.handled), 3)

    async def test_forget_drops_stale_latest(self):
        """배치가 바뀌면 이전 손가락 판정을 새 GUI에 보내지 않는다 (재리뷰 P2)."""
        self.gw.publish(self.stamp("detect/result", "detect", {"tip": "right", "state": "slip"}, 1))
        self.gw.forget("detect/result")
        self.gw.publish(self.stamp("config/layout", "core", {"channels": []}, 1))
        reader, _ = await self.open()
        self.assertEqual((await recv_json(reader))["topic"], "config/layout")
        with self.assertRaises(asyncio.TimeoutError):
            await recv(reader, timeout=0.2)

    async def test_forget_one_source_keeps_others(self):
        """해제한 장치(source)의 프레임만 지우고 다른 장치 값은 남긴다 (-229)."""
        for source in ("sensor:mcu0", "sensor:mcu1"):
            self.gw.publish(self.stamp("sensor/frame", source, {"channels": []}, 1))
        self.gw.forget("sensor/frame", "sensor:mcu0")
        reader, _ = await self.open()
        self.assertEqual((await recv_json(reader))["source"], "sensor:mcu1")
        with self.assertRaises(asyncio.TimeoutError):
            await recv(reader, timeout=0.2)

    async def test_close_does_not_wait_forever_for_slow_gui(self):
        """읽지 않는 GUI에 보낼 데이터가 남아 있어도 close()가 끝난다 (재리뷰 P2)."""
        from core.gateway import server
        await self.open()
        # 버퍼가 남은 연결은 close()해도 닫히지 않는다. Windows는 커널이 큰 송신도 바로 받아 가므로 그 상태를 흉내 낸다
        next(iter(self.gw._clients)).writer.close = lambda: None
        old, server.CLOSE_TIMEOUT_S = server.CLOSE_TIMEOUT_S, 0.2
        try:
            await asyncio.wait_for(self.gw.close(), 3)
        finally:
            server.CLOSE_TIMEOUT_S = old

    async def test_close_does_not_wait_for_gui_that_closed_first(self):
        """GUI가 먼저 CLOSE를 보내 읽기가 끝난 연결도 close()가 끝까지 정리한다 (재리뷰 P2, 11:55)."""
        from core.gateway import server
        reader, writer = await self.open()
        next(iter(self.gw._clients)).writer.close = lambda: None  # 송신이 남아 닫히지 않는 연결을 흉내 낸다
        writer.write(masked(ws.CLOSE, struct.pack("!H", 1000)))
        for _ in range(100):  # 읽기 루프가 끝날 때까지
            if not self.gw._clients:
                break
            await asyncio.sleep(0.01)
        self.assertFalse(self.gw._clients)
        old, server.CLOSE_TIMEOUT_S = server.CLOSE_TIMEOUT_S, 0.2
        try:
            await asyncio.wait_for(self.gw.close(), 3)
        finally:
            server.CLOSE_TIMEOUT_S = old
        self.assertFalse(self.gw._writers)  # 반환만이 아니라 연결이 실제로 정리됐는지 본다

    async def test_close_cleans_up_when_server_wait_closed_returns_at_once(self):
        """Python 3.11의 Server.wait_closed()는 연결을 기다리지 않고 바로 끝난다 (재리뷰 13:45)."""
        from core.gateway import server
        await self.open()
        slow = next(iter(self.gw._clients)).writer
        slow.close = lambda: None  # 송신이 남아 닫히지 않는 연결

        async def at_once():
            return None
        self.gw._server.wait_closed = at_once  # 3.11 동작을 흉내 낸다
        old, server.CLOSE_TIMEOUT_S = server.CLOSE_TIMEOUT_S, 0.2
        try:
            await asyncio.wait_for(self.gw.close(), 3)
        finally:
            server.CLOSE_TIMEOUT_S = old
        self.assertFalse(self.gw._writers)
        self.assertTrue(slow.transport.is_closing())

    async def test_protocol_errors_close_connection(self):
        for data, code in ((masked(ws.TEXT, b"{}", mask_bit=0), 1002), (masked(ws.BINARY, b"\x00"), 1003)):
            reader, writer = await self.open()
            writer.write(data)
            opcode, payload = await recv(reader)
            self.assertEqual((opcode, struct.unpack("!H", payload)[0]), (ws.CLOSE, code))

    async def test_ping_gets_pong(self):
        reader, writer = await self.open()
        writer.write(masked(ws.PING, b"hi"))
        self.assertEqual(await recv(reader), (ws.PONG, b"hi"))


TOKENS = {"t-gui": {"client": "gui", "caller_id": "gui-01", "grants": ["observe", "edit", "policy", "drive"]},
          "t-mcp": {"client": "mcp", "caller_id": "mcp-01", "grants": ["observe"]},
          "t-sc": {"client": "scenario", "caller_id": "sc-01", "grants": ["observe", "drive"], "run_id": "r1"}}


def hello(token: str, client: str, req_id: str = "h1", **body) -> bytes:
    return req("client/hello", req_id, session=None, token=token, client=client, **body)


class EnvelopeTest(unittest.TestCase):
    def test_v02_adds_context_run_and_link_gen(self):
        """데이터 형식 4.1절: 0.2는 context·run_id·link_gen을 더한다. 파생 메시지는 원본 세대를 물려받는다."""
        gw, stamp = Gateway(SESSION, msg_ver="0.2"), Stamper("replay")
        frame = stamp("sensor/frame", "sensor:tip_l", {}, 1, 10, 3)
        gw.publish(frame)
        gw.publish(stamp("detect/result", "detect", {"tip": "left"}, 2, 10, frame["link_gen"]))
        gw.publish(stamp("config/layout", "core", {"channels": []}, 3))
        got = {key[0]: out for key, (_, out) in gw._snapshot()}
        self.assertEqual(list(got["sensor/frame"])[-4:], ["context", "run_id", "link_gen", "payload"])
        self.assertEqual([(m["msg_ver"], m["context"], m["run_id"], m["link_gen"]) for m in got.values()],
                         [("0.2", "replay", None, None), ("0.2", "replay", None, 3), ("0.2", "replay", None, 3)])

    def test_v01_keeps_current_gui_shape(self):
        gw = Gateway(SESSION)
        gw.publish(Stamper("mock")("sensor/frame", "sensor:mcu0", {}, 1, None, 0))
        (_, (_, out)), = gw._snapshot()
        self.assertEqual((out["msg_ver"], "context" in out), ("0.1", False))

    def test_bad_context_or_version_is_refused(self):
        with self.assertRaises(ValueError):
            Stamper("demo")
        with self.assertRaises(ValueError):
            Gateway(SESSION, msg_ver="0.3")

    def test_token_registry_is_checked(self):
        self.assertEqual(load_tokens(TOKENS)["t-sc"], Caller("scenario", "sc-01", frozenset({"observe", "drive"}), "r1"))
        bad = [{"t": {"client": "mcp", "caller_id": "", "grants": []}},
               {"t": {"client": "mcp", "caller_id": "a", "grants": ["root"]}},
               {"t": {"client": "scenario", "caller_id": "a", "grants": []}},  # 시나리오는 run_id 필수
               {"t": {"client": "gui", "caller_id": "a", "grants": [], "run_id": "r1"}},
               {"a": {"client": "gui", "caller_id": "x", "grants": []}, "b": {"client": "cli", "caller_id": "x", "grants": []}}]
        for entries in bad:
            with self.assertRaises(ValueError, msg=entries):
                load_tokens(entries)


class AuthTest(unittest.IsolatedAsyncioTestCase):
    """코어 인터페이스 4.3절: 권한은 연결에 붙고, client/hello 토큰으로 등록한다 (S15P31C105-289)."""

    async def asyncSetUp(self):
        self.calls = []
        self.tokens = load_tokens(TOKENS)
        self.gw = Gateway(SESSION, {"control/request": self.handler}, rate_hz=1, tokens=self.tokens)
        self.port = await self.gw.start(port=0)
        self.writers = []

    async def asyncTearDown(self):
        for w in self.writers:
            w.close()
        await self.gw.close()

    def handler(self, body, reply, caller):
        self.calls.append((body, caller.caller_id))
        reply("applied", "완료")

    async def open(self, token=None, client=None, **body):
        reader, writer, _ = await connect(self.port)
        self.writers.append(writer)
        if token:
            writer.write(hello(token, client, **body))
            res = await recv_json(reader)
            self.assertEqual(res["status"], "applied", res)
        return reader, writer

    async def test_unregistered_connection_gets_nothing(self):
        self.gw.publish(Stamper()("config/layout", "core", {"channels": []}, 1))
        reader, writer = await self.open()
        writer.write(req("subscribe", session=None))
        res = await recv_json(reader)  # 상태보다 거절이 먼저 온다: 등록 전에는 상태를 보내지 않는다
        self.assertEqual((res["type"], res["status"]), ("res", "rejected"))
        self.gw.flush()
        with self.assertRaises(asyncio.TimeoutError):
            await recv(reader, timeout=0.2)

    async def test_hello_registers_and_sends_state(self):
        self.gw.publish(Stamper()("config/layout", "core", {"channels": []}, 1))
        reader, writer = await self.open()
        for token, client in (("nope", "gui"), ("t-mcp", "gui"), ("t-sc", "scenario")):  # 시나리오는 run_id도 맞아야
            writer.write(hello(token, client))
            self.assertEqual((await recv_json(reader))["status"], "rejected", (token, client))
        writer.write(hello("t-sc", "scenario", run_id="r1"))
        res = await recv_json(reader)
        self.assertEqual((res["status"], res["session"], res["result"]),
                         ("applied", SESSION, {"client": "scenario", "caller_id": "sc-01", "grants": ["drive", "observe"]}))
        self.assertEqual((await recv_json(reader))["topic"], "config/layout")

    async def test_missing_grant_is_rejected_without_calling_handler(self):
        reader, writer = await self.open("t-mcp", "mcp")
        writer.write(req("control/request", "m-07", target_source="gripper:arm_a", action="grip"))
        res = await recv_json(reader)
        self.assertEqual((res["status"], res["detail"]), ("rejected", "권한 없음: drive 필요"))
        self.assertEqual(self.calls, [])

    async def test_handler_gets_verified_caller_not_body(self):
        reader, writer = await self.open("t-gui", "gui")
        writer.write(req("control/request", "g-1", caller_id="sc-01", mode="manual"))
        self.assertEqual((await recv_json(reader))["status"], "applied")
        self.assertEqual(self.calls, [({"caller_id": "sc-01", "mode": "manual"}, "gui-01")])

    async def test_req_id_belongs_to_its_caller(self):
        """재조회 소유권: 다른 호출자는 같은 req_id 결과를 받지 못하고, 같은 호출자는 새 연결에서 다시 받는다."""
        reader, writer = await self.open("t-gui", "gui")
        writer.write(req("control/request", "r1", mode="manual"))
        await recv_json(reader)
        r2, w2 = await self.open("t-sc", "scenario", run_id="r1")
        w2.write(req("control/request", "r1", mode="manual"))
        self.assertEqual((await recv_json(r2))["detail"], "다른 호출자의 req_id")
        r3, w3 = await self.open("t-gui", "gui")
        w3.write(req("control/request", "r1", mode="manual"))
        self.assertEqual((await recv_json(r3))["status"], "applied")
        self.assertEqual(len(self.calls), 1)

    async def test_late_reply_does_not_reach_new_caller_on_same_connection(self):
        """같은 연결을 다른 호출자로 재등록하면 이전 호출자의 지연 응답을 보내지 않는다. 원래 소유자는 다시 물어 받는다 (!141 리뷰)."""
        replies = []

        def deferred(body, reply, caller):
            replies.append(reply)
            reply("accepted", "접수")
        self.gw._handlers["control/request"] = deferred
        reader, writer = await self.open("t-gui", "gui")
        writer.write(req("control/request", "drive-a", mode="manual"))
        self.assertEqual((await recv_json(reader))["status"], "accepted")
        writer.write(hello("t-mcp", "mcp"))
        self.assertEqual((await recv_json(reader))["result"]["caller_id"], "mcp-01")
        replies[0]("applied", "완료", {"value": 42})
        with self.assertRaises(asyncio.TimeoutError):
            await recv(reader, timeout=0.2)
        r2, w2 = await self.open("t-gui", "gui")
        w2.write(req("control/request", "drive-a", mode="manual"))
        self.assertEqual(((res := await recv_json(r2))["status"], res["result"]), ("applied", {"value": 42}))

    async def test_revoked_token_loses_rights(self):
        reader, writer = await self.open("t-gui", "gui")
        del self.tokens["t-gui"]  # 런처가 토큰을 폐기
        writer.write(req("control/request", "r9", mode="manual"))
        self.assertEqual((await recv_json(reader))["status"], "rejected")
        self.assertEqual(self.calls, [])


class ReplayDemoTest(unittest.IsolatedAsyncioTestCase):
    """python -m core.gateway 재생 데모 (리뷰 P2 2건)."""

    async def asyncSetUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.data_dir = self.root / "data"

    def csv(self, text: str) -> Path:
        path = self.root / "replay.csv"
        path.write_text(text, encoding="utf-8")
        return path

    async def test_file_without_frames_stops_instead_of_spinning(self):
        async def check_empty_replay(text):
            # Catch SystemExit inside the task so it cannot stop the event loop.
            with self.assertRaises(SystemExit):
                await replay(self.csv(text), hz=1000, port=0, open_grants=ALL, data_dir=self.data_dir)

        for text in ("", "time_ms,dx,dy,frame_avg,shutter,iqa\n"):
            await asyncio.wait_for(check_empty_replay(text), 2)

    async def test_channel_change_rebuilds_layout(self):
        four = "time_ms," + ",".join(f"ch{k}_{f}" for k in range(4) for f in ("dx", "dy", "frame_avg", "shutter", "iqa"))
        text = "time_ms,dx,dy,frame_avg,shutter,iqa\n1000,1,1,140,36,90\n" + four + "\n" + "1010" + ",1,1,140,36,90" * 4 + "\n"
        task = asyncio.create_task(replay(self.csv(text), hz=1000, port=0, open_grants=ALL, data_dir=self.data_dir))
        await asyncio.sleep(0.3)
        self.assertFalse(task.done(), task.done() and task.exception())
        task.cancel()
        with self.assertRaises(asyncio.CancelledError):
            await task


if __name__ == "__main__":
    unittest.main()
