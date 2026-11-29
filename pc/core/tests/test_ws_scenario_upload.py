"""Browser file uploads use bounded fragmented UTF-8 WebSocket messages."""
import asyncio
import struct
import unittest

from core.gateway import ws


def client_frame(opcode, payload, *, final=True):
    size = len(payload)
    head = bytes([(0x80 if final else 0) | opcode])
    head += bytes([0x80 | size]) if size < 126 else bytes([0x80 | 126]) + struct.pack("!H", size) \
        if size <= 65535 else bytes([0x80 | 127]) + struct.pack("!Q", size)
    mask = b"test"
    return head + mask + bytes(value ^ mask[i % 4] for i, value in enumerate(payload))


class Writer:
    def __init__(self):
        self.frames = []

    def write(self, value):
        self.frames.append(value)


class ScenarioUploadTransportTest(unittest.IsolatedAsyncioTestCase):
    async def read(self, data):
        reader, writer = asyncio.StreamReader(), Writer()
        reader.feed_data(data)
        reader.feed_eof()
        return await ws.read_text(reader, writer), writer

    async def test_large_split_source_with_utf8_character_boundary_and_interleaved_ping(self):
        payload = ("센서" * 16000).encode()
        value, writer = await self.read(client_frame(ws.TEXT, payload[:65537], final=False)
            + client_frame(ws.PING, b"alive") + client_frame(0, payload[65537:]))
        self.assertEqual(value, payload.decode())
        self.assertEqual(writer.frames, [ws.frame(ws.PONG, b"alive")])

    async def test_fragment_total_limit_is_checked_across_frames(self):
        data = client_frame(ws.TEXT, b"a" * (ws.MAX_MESSAGE_BYTES - 2), final=False) + client_frame(0, b"abc")
        with self.assertRaises(ws.Closed) as error:
            await self.read(data)
        self.assertEqual(error.exception.code, 1009)

    async def test_orphan_continuation_and_nested_text_are_rejected(self):
        for data in (client_frame(0, b"x"),
                     client_frame(ws.TEXT, b"a", final=False) + client_frame(ws.TEXT, b"b")):
            with self.subTest(data=data):
                with self.assertRaises(ws.Closed) as error:
                    await self.read(data)
                self.assertEqual(error.exception.code, 1002)

    async def test_invalid_final_utf8_is_rejected_after_reassembly(self):
        with self.assertRaises(ws.Closed) as error:
            await self.read(client_frame(ws.TEXT, b"\xed", final=False) + client_frame(0, b"\xa0\x80"))
        self.assertEqual(error.exception.code, 1007)
