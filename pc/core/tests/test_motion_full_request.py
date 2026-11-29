"""Exercise Motion FULL ownership and repeat requests over the Gateway."""

import asyncio
from pathlib import Path
import tempfile
import unittest

from core.application.__main__ import compose
from core.gateway import Caller
from .test_gateway import connect, recv_json, req
from .test_motion_connection import FakeMotionSerial
from .test_motion_v1 import FRESH, HEADER, INITIAL, PRODUCT_IDENTITY, complete


DEVICE = "motion0"
SOURCE = f"sensor:{DEVICE}"
START = {"action": "start", "device_key": DEVICE}


class MotionFullRequestTest(unittest.IsolatedAsyncioTestCase):
    async def open_app(self, mode):
        data = tempfile.TemporaryDirectory()
        self.addCleanup(data.cleanup)
        self.serial = FakeMotionSerial([PRODUCT_IDENTITY, HEADER, INITIAL])
        self.tokens = {
            "owner": Caller("gui", "motion-owner", frozenset({"admin", "edit", "observe"}),
                            targets=frozenset({SOURCE})),
            "observer": Caller("gui", "motion-observer", frozenset({"observe"}),
                               targets=frozenset({SOURCE})),
            "other": Caller("gui", "motion-other-target", frozenset({"admin", "observe"}),
                            targets=frozenset({"sensor:other"})),
        }
        options = {"mock_full_enabled": True} if mode == "mock" else {}
        self.runtime, gateway, _ = compose(
            data_dir=Path(data.name), mode=mode, tokens=self.tokens,
            motion_opener=lambda _: self.serial, ports=lambda: [], **options,
        )
        self.addCleanup(self.runtime.close)
        self.addAsyncCleanup(gateway.close)
        self.port = await gateway.start(port=0)
        owner = await self.open_client("owner")
        response = await self.request(owner, "device/connect", "connect-motion", role="collector",
                                      device_key=DEVICE, port="fake-motion-request", input_format="motion")
        self.assertEqual(response["status"], "applied", response)
        self.connection = self.runtime.devices.connections[DEVICE]
        await self.poll_until(lambda: self.connection.state == "connected"
                              and self.connection.input_format == "motion", "accepted Motion header")
        return owner

    async def open_client(self, token):
        reader, writer, head = await connect(self.port)
        self.addAsyncCleanup(self.close_client, writer)
        self.assertTrue(head.startswith("HTTP/1.1 101"), head)
        client = (reader, writer)
        response = await self.request(client, "client/hello", "hello", client=self.tokens[token].client, token=token)
        self.assertEqual(response["status"], "applied", response)
        return client

    @staticmethod
    async def close_client(writer):
        writer.close()
        await writer.wait_closed()

    async def request(self, link, kind, request_id, **body):
        reader, writer = link
        writer.write(req(kind, request_id, session=self.runtime.session, **body))
        await writer.drain()

        async def response():
            while True:
                item = await recv_json(reader)
                if (item.get("type") == "res" and item.get("req_id") == request_id
                        and item["status"] != "accepted"):
                    return item

        return await asyncio.wait_for(response(), timeout=2)

    async def poll_until(self, predicate, detail):
        clock = asyncio.get_running_loop().time
        deadline = clock() + 1
        while clock() < deadline:
            self.runtime.poll()
            if predicate():
                return
            await asyncio.sleep(0.001)
        self.fail(f"Timed out waiting for {detail}")

    def feed(self, *lines):
        self.serial.chunks.append(("\n".join(lines) + "\n").encode("ascii"))

    def full_commands(self):
        return [line for line in b"".join(self.serial.writes).splitlines() if line.startswith(b"FULL ")]

    async def test_authorized_request_repeats_return_latest_job_without_resending(self):
        owner = await self.open_app("mock")
        observer = await self.open_client("observer")
        other = await self.open_client("other")
        for link, request_id in ((observer, "no-admin"), (other, "wrong-target")):
            with self.subTest(request_id=request_id):
                response = await self.request(link, "diagnostic/request", request_id, **START)
                self.assertEqual(response["status"], "rejected", response)
        self.assertEqual(self.full_commands(), [])

        async def start(link, state):
            response = await self.request(link, "diagnostic/request", "start-motion", **START)
            self.assertEqual(response["status"], "applied", response)
            self.assertEqual(response["result"]["state"], state, response)
            return response["result"]["job_id"]

        job_id = await start(owner, "pending")
        self.assertRegex(job_id, r"^[0-9a-f]{32}$")
        command = f"FULL {job_id}".encode("ascii")
        await self.poll_until(lambda: bool(self.full_commands()), "FULL command")
        self.assertEqual(self.full_commands(), [command])
        ack, *report = complete(job_id)
        self.feed(ack)
        await self.poll_until(lambda: self.connection.full.collection_epoch == 1, "matching ACK")
        self.assertEqual(await start(owner, "running"), job_id)
        status_body = {"action": "status", "device_key": DEVICE, "job_id": job_id}
        denied = await self.request(observer, "diagnostic/request", "read-other-job", **status_body)
        self.assertEqual(denied["status"], "rejected", denied)

        self.feed(*report)
        await self.poll_until(lambda: self.connection.full.awaiting_fresh, "verified END")
        self.assertEqual(await start(owner, "awaiting_sample"), job_id)
        self.feed(FRESH)
        await self.poll_until(lambda: not self.connection.full.blocked, "fresh Motion frame")
        await self.close_client(owner[1])
        reconnected = await self.open_client("owner")
        self.assertEqual(await start(reconnected, "complete"), job_id)
        status = await self.request(reconnected, "diagnostic/request", "job-status", **status_body)
        self.assertEqual(status["status"], "applied", status)
        self.assertEqual((status["result"]["job_id"], status["result"]["state"]), (job_id, "complete"))
        self.assertEqual(self.full_commands(), [command])

    async def test_live_default_rejects_full_even_for_targeted_admin(self):
        owner = await self.open_app("live")
        response = await self.request(owner, "diagnostic/request", "live-full", **START)
        self.assertEqual(response["status"], "rejected", response)
        self.assertEqual(self.full_commands(), [])
