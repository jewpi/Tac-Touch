"""Managed MCP Motion FULL uses one-use approval and the durable job service."""

import asyncio
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

from core.application.runtime import ApplicationRuntime
from core.gateway import Gateway
from .test_gateway_desktop import LOCAL_TOKENS, request
from .test_motion_full_admission import DisconnectableMotionSerial
from .test_motion_v1 import HEADER, IDENTITY, INITIAL


@unittest.skipUnless(sys.platform == "linux", "Linux peer credentials required")
class MotionFullMcpTest(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        path = Path(directory.name)
        self.socket_path = path / "desktop.sock"
        self.port = "/mock/full-mcp"
        self.serials = []
        self.runtime = ApplicationRuntime(
            lambda message: None, data_dir=path, mode="live", motion_opener=self.open_sensor,
            ports=lambda: [{"path": self.port, "vid": 0x2341, "pid": 0x8057, "serial_number": "test-board"}],
        )
        self.addCleanup(self.runtime.close)
        gateway = Gateway(self.runtime.session, self.runtime.handlers())
        await gateway.start(port=0, desktop_socket=self.socket_path, desktop_mode="live", desktop_stop=lambda _: None,
                            desktop_tokens=LOCAL_TOKENS, mcp_action_binding=self.runtime.mcp_action_binding,
                            mcp_action_guard=self.runtime.run_mcp_action)
        self.addAsyncCleanup(gateway.close)

    def open_sensor(self, port):
        self.assertEqual(port, self.port)
        identity = IDENTITY.replace("demo_gripper", "mot6010_mux")
        serial = DisconnectableMotionSerial([identity, HEADER, INITIAL])
        self.serials.append(serial)
        return serial

    async def open_client(self, role):
        reader, writer = await asyncio.open_unix_connection(self.socket_path)
        self.addAsyncCleanup(writer.wait_closed)
        self.addCleanup(writer.close)

        async def call(operation, request_id, **body):
            writer.write(request(operation, request_id, self.runtime.session, **body) + b"\n")
            await writer.drain()
            while True:
                item = json.loads(await asyncio.wait_for(reader.readline(), 1))
                if item.get("req_id") == request_id and item["status"] != "accepted":
                    return item

        self.assertEqual((await call("client/hello", "hello", client=role, token=LOCAL_TOKENS[role]))["status"], "applied")
        self.assertEqual((await call("subscribe", "subscribe"))["status"], "applied")
        return call

    async def poll_until(self, condition):
        deadline = asyncio.get_running_loop().time() + 1
        while not condition():
            self.assertLess(asyncio.get_running_loop().time(), deadline, "Motion FULL state did not arrive")
            self.runtime.poll()
            await asyncio.sleep(.001)

    def full_commands(self):
        return [line for serial in self.serials for line in b"".join(serial.writes).splitlines() if line.startswith(b"FULL ")]

    async def connect_board(self, gui, request_id):
        response = await gui("device/connect", request_id, role="collector", device_key="sensor0",
                             port=self.port, input_format="motion")
        self.assertEqual(response["status"], "applied", response)
        connection = self.runtime.devices.connections["sensor0"]
        await self.poll_until(lambda: connection.full_header_ready)
        return connection

    async def unplug_board(self):
        self.serials[-1].unplugged.set()
        await self.poll_until(lambda: self.runtime.devices.connections["sensor0"].state == "disconnected")

    async def inspect_board(self, call, request_id):
        response = await call("diagnostic/request", request_id, action="inspect", device_key="sensor0")
        self.assertEqual(response["status"], "applied", response)
        return response["result"]

    async def prepare(self, mcp, request_id, body):
        reply = await mcp("mcp/prepare-action", request_id, kind="diagnostic/request", body=body)
        self.assertEqual(reply["status"], "applied", reply)
        self.assertIs(reply["result"]["approval_required"], True)
        return reply["result"]["challenge"]

    async def test_mcp_owned_job_can_be_recovered_from_gui_without_sharing_results(self):
        gui = await self.open_client("gui")
        mcp = await self.open_client("mcp")
        start = {"action": "start", "device_key": "sensor0"}
        await self.connect_board(gui, "first-link")
        ready = await self.inspect_board(mcp, "inspect-ready")
        self.assertTrue(ready["available"])
        self.assertIsNone(ready["job"])
        self.assertIsNone(ready["recovery"])
        raw = await mcp("diagnostic/request", "raw-start", **start)
        self.assertEqual(raw["result"]["code"], "APPROVAL_REQUIRED")
        stale = await self.prepare(mcp, "prepare-before-reconnect", start)
        await self.connect_board(gui, "changed-link")
        changed = await mcp("mcp/execute-action", "stale-execute", challenge=stale)
        self.assertEqual(changed["result"]["code"], "APPROVAL_TARGET_CHANGED")
        self.assertEqual(self.full_commands(), [])

        approved = await self.prepare(mcp, "prepare-start", start)
        response = await mcp("mcp/execute-action", "execute-start", challenge=approved)
        self.assertEqual(response["status"], "applied", response)
        job = response["result"]
        await self.poll_until(lambda: bool(self.full_commands()))
        command = f"FULL {job['job_id']}".encode("ascii")
        self.assertEqual(self.full_commands(), [command])
        self.assertEqual(self.runtime.motion_full_jobs.repeat("execute-start", "desktop-mcp-diagnostic", "sensor:sensor0"), job)
        replay = await mcp("mcp/execute-action", "replay-challenge", challenge=approved)
        self.assertEqual(replay["result"]["code"], "APPROVAL_EXPIRED")
        gui_state = await self.inspect_board(gui, "inspect-gui-job")
        self.assertTrue(gui_state["interlocked"])
        self.assertIsNone(gui_state["job"])
        self.assertIsNone(gui_state["recovery"])
        self.assertEqual((await gui("diagnostic/request", "gui-start", **start))["status"], "rejected")
        mcp = await self.open_client("mcp")
        self.assertEqual((await self.inspect_board(mcp, "inspect-job"))["job"], job)

        await self.unplug_board()
        disconnected = await self.inspect_board(gui, "inspect-disconnected")
        self.assertEqual(disconnected["recovery"], {"job_id": job["job_id"], "ready": False})
        await self.connect_board(gui, "recovery-link")
        connected = await self.inspect_board(gui, "inspect-reconnected")
        self.assertIsNone(connected["job"])
        self.assertEqual(connected["recovery"], {"job_id": job["job_id"], "ready": True})
        recovery = {"action": "recover", "device_key": "sensor0", "job_id": job["job_id"], "power_cycle_confirmed": True}
        result = await gui("diagnostic/request", "gui-recovery", **recovery)
        self.assertEqual((result["status"], result["result"]), ("applied", {"job_id": job["job_id"], "recovered": True}))
        self.assertIsNone((await self.inspect_board(gui, "inspect-released"))["recovery"])
        owned = (await self.inspect_board(mcp, "inspect-owner-after-recovery"))["job"]
        self.assertEqual((owned["state"], owned["recovered"]), ("unknown", True))
        self.assertEqual(self.full_commands(), [command])

    async def protect_gui_job(self, gui):
        await self.connect_board(gui, "gui-link")
        response = await gui("diagnostic/request", "gui-start", action="start", device_key="sensor0")
        self.assertEqual(response["status"], "applied", response)
        job_id = response["result"]["job_id"]
        await self.poll_until(lambda: bool(self.full_commands()))
        await self.unplug_board()
        await self.connect_board(gui, "gui-recovery-link")
        return {"action": "recover", "device_key": "sensor0", "job_id": job_id, "power_cycle_confirmed": True}

    async def test_mcp_can_recover_gui_job_without_sharing_results(self):
        gui = await self.open_client("gui")
        mcp = await self.open_client("mcp")
        recovery = await self.protect_gui_job(gui)
        job_id = recovery["job_id"]
        state = await self.inspect_board(mcp, "inspect-gui-protection")
        self.assertIsNone(state["job"])
        self.assertEqual(state["recovery"], {"job_id": job_id, "ready": True})
        foreign_status = await mcp("diagnostic/request", "foreign-result", action="status", device_key="sensor0", job_id=job_id)
        self.assertEqual(foreign_status["status"], "rejected")
        self.assertIsNone(foreign_status.get("result"))

        raw = await mcp("diagnostic/request", "raw-recover", **recovery)
        self.assertEqual(raw["result"]["code"], "APPROVAL_REQUIRED")
        unconfirmed = await mcp("mcp/prepare-action", "unconfirmed", kind="diagnostic/request",
                                body={**recovery, "power_cycle_confirmed": False})
        self.assertEqual(unconfirmed["status"], "rejected")
        stale = await self.prepare(mcp, "prepare-recovery-before-reconnect", recovery)
        await self.unplug_board()
        await self.connect_board(gui, "new-recovery-link")
        changed = await mcp("mcp/execute-action", "stale-recovery", challenge=stale)
        self.assertEqual(changed["result"]["code"], "APPROVAL_TARGET_CHANGED")
        self.assertTrue((await self.inspect_board(mcp, "still-protected"))["interlocked"])
        approval = await self.prepare(mcp, "prepare-current-recovery", recovery)
        recovered = await mcp("mcp/execute-action", "recover-gui-job", challenge=approval)
        self.assertEqual((recovered["status"], recovered["result"]), ("applied", {"job_id": job_id, "recovered": True}))
        self.assertFalse((await self.inspect_board(mcp, "inspect-gui-released"))["interlocked"])
        self.assertEqual(self.full_commands(), [f"FULL {job_id}".encode("ascii")])

    async def test_mcp_and_gui_recovery_of_gui_job_save_protection_once(self):
        gui = await self.open_client("gui")
        mcp = await self.open_client("mcp")
        recovery = await self.protect_gui_job(gui)
        job_id = recovery["job_id"]
        connection = self.runtime.devices.connections["sensor0"]
        approval = await self.prepare(mcp, "prepare-current-recovery", recovery)
        store = self.runtime.motion_full_jobs._store
        with (patch.object(store, "save", wraps=store.save) as save,
              patch.object(connection, "fence_recovered_input", wraps=connection.fence_recovered_input) as fence):
            mcp_result, gui_result = await asyncio.gather(
                mcp("mcp/execute-action", "recover-gui-job", challenge=approval),
                gui("diagnostic/request", "recover-own-job", **recovery),
            )
            save.assert_called_once()
            fence.assert_called_once()
        self.assertEqual((mcp_result["status"], mcp_result["result"]), ("applied", {"job_id": job_id, "recovered": True}))
        self.assertEqual(gui_result["status"], "applied", gui_result)
        self.assertEqual((gui_result["result"]["state"], gui_result["result"]["recovered"]), ("unknown", True))
        self.assertFalse((await self.inspect_board(mcp, "inspect-gui-released"))["interlocked"])
        self.assertEqual(self.full_commands(), [f"FULL {job_id}".encode("ascii")])
