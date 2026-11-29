"""Recovery approvals and final replies under saturation, using a fake local service."""
import asyncio
import copy
import sys
import threading
import unittest
from dataclasses import replace
from types import SimpleNamespace

from core.application.runtime import ApplicationRuntime
from core.gateway import server
from core.tests import test_gateway_desktop as desktop


@unittest.skipUnless(sys.platform == "linux", "Linux peer credentials required")
class RecoveryGatewayTest(unittest.IsolatedAsyncioTestCase):
    # Reuse the socket fixture without inheriting or rediscovering its test methods.
    handle = desktop.DesktopGatewayTest.handle
    diagnostic = desktop.DesktopGatewayTest.diagnostic
    stop = desktop.DesktopGatewayTest.stop
    socket = desktop.DesktopGatewayTest.socket
    subscribe = desktop.DesktopGatewayTest.subscribe
    read = desktop.DesktopGatewayTest.read
    _close = staticmethod(desktop.DesktopGatewayTest._close)

    async def asyncSetUp(self):
        await desktop.DesktopGatewayTest.asyncSetUp(self)
        self.body = {"action": "start", "command_id": "recovery-fixture-command",
                     "devices": {"robot": "robot:arm0", "gripper": "gripper:gripper0"},
                     "confirm_idle": True}
        self.binding = {"context": "live", "devices": self.body["devices"],
                        "arm": ("synthetic-route", 1), "gripper": ("synthetic-gripper", 1), "generation": 3}
        # Exercise the production approval guard without creating a ROS runtime or worker.
        self.runtime = ApplicationRuntime.__new__(ApplicationRuntime)
        self.runtime.mode = "live"
        self.runtime._lock = threading.RLock()
        self.runtime.recovery = SimpleNamespace(approval_binding=lambda _: copy.deepcopy(self.binding))
        self.gw._mcp_action_binding = self.runtime.mcp_action_binding
        self.gw._mcp_action_guard = self.runtime.run_mcp_action
        self.gw._mcp_capabilities = {"live"}
        self.gw._handlers["control/recovery"] = self.recover
        self.gw._handlers["control/request"] = self.block
        self.started = []
        self.blocked = []
        self.latest = {"state": "idle"}
        self.completion = None
        self.reader, self.writer = await self.socket("mcp")
        await self.subscribe(self.reader, self.writer)

    def block(self, body, reply, caller):
        self.blocked.append(reply)
        reply("accepted", "unrelated pending request")

    def recover(self, body, reply, caller):
        if body["action"] == "status":
            return reply("applied", "", self.latest)
        self.started.append((copy.deepcopy(body), caller))
        self.completion = reply
        self.latest = {"state": "running", "job_id": "recovery-fixture-job", "command_id": body["command_id"]}
        reply("accepted", "recovery pending", self.latest)

    async def call(self, name, req_id, **body):
        self.writer.write(desktop.request(name, req_id, **body) + b"\n")
        return await self.read(self.reader)

    async def prepare(self, req_id="prepare"):
        prepared = await self.call("mcp/prepare-action", req_id, kind="control/recovery", body=self.body)
        self.assertEqual(prepared["status"], "applied", prepared)
        self.assertTrue(prepared["result"]["approval_required"])
        self.assertEqual(self.started, [])
        challenge = prepared["result"]["challenge"]
        pending = next(approvals for approvals in self.gw._approvals.values() if challenge in approvals)
        return challenge, pending

    async def saturate(self):
        reader, writer = await self.socket("gui")
        await self.subscribe(reader, writer)
        writer.write(b"".join(desktop.request("control/request", f"busy-{index}", action="move") + b"\n"
                              for index in range(server.MAX_TRACKED)))
        for _ in range(server.MAX_TRACKED):
            self.assertEqual((await self.read(reader))["status"], "accepted")
        self.assertEqual(len(self.gw._requests), server.MAX_TRACKED)
        writer.write(desktop.request("control/request", "over-capacity", action="move") + b"\n")
        self.assertEqual((await self.read(reader))["status"], "rejected")
        return reader

    async def test_approved_challenge_executes_and_delivers_final_reply_when_global_cache_is_full(self):
        challenge, pending = await self.prepare()
        busy_reader = await self.saturate()
        # This is the real adapter envelope: only challenge, never an inner kind/body.
        accepted = await self.call("mcp/execute-action", "recover", challenge=challenge)
        self.assertEqual((accepted["req_id"], accepted["status"]), ("recover", "accepted"), accepted)
        self.assertEqual(self.started, [(self.body, server.DESKTOP_MCP_ADVANCED)])
        self.assertNotIn(challenge, pending)
        self.assertEqual(len(self.gw._requests), server.MAX_TRACKED)
        self.assertNotIn("recover", self.gw._requests)
        self.latest = {**self.latest, "state": "succeeded"}
        await asyncio.to_thread(self.completion, "applied", "recovered", self.latest)
        final = await self.read(self.reader)
        self.assertEqual((final["req_id"], final["status"], final["result"]), ("recover", "applied", self.latest))
        status = await self.call("control/recovery", "status", action="status")
        self.assertEqual((status["status"], status["result"]), ("applied", self.latest))
        self.assertEqual(len(self.gw._requests), server.MAX_TRACKED)
        replay = await self.call("mcp/execute-action", "replay-full", challenge=challenge)
        self.assertEqual(replay["status"], "rejected")
        self.assertEqual(len(self.started), 1)
        # Free one unrelated slot to verify that rejection remains nonce consumption,
        # independently of whether a spent nonce can be classified while saturated.
        self.blocked[0]("applied")
        self.assertEqual((await self.read(busy_reader))["status"], "applied")
        replay = await self.call("mcp/execute-action", "replay", challenge=challenge)
        self.assertEqual(replay["result"]["code"], "APPROVAL_EXPIRED")
        self.assertEqual(len(self.started), 1)

    async def test_unapproved_or_abandoned_confirmation_cannot_start_recovery_under_saturation(self):
        challenge, pending = await self.prepare()
        await self.saturate()
        raw = await self.call("control/recovery", "without-confirmation", **self.body)
        self.assertEqual(raw["result"]["code"], "APPROVAL_REQUIRED")
        self.assertEqual(self.started, [])  # A declined prompt sends no execute request.
        self.assertIn(challenge, pending)
        pending[challenge] = replace(pending[challenge], deadline=0)
        expired = await self.call("mcp/execute-action", "abandoned", challenge=challenge)
        self.assertEqual(expired["result"]["code"], "APPROVAL_EXPIRED")
        self.assertNotIn(challenge, pending)
        self.assertEqual(self.started, [])

    async def test_target_change_after_approval_is_rejected_and_nonce_consumed_while_cache_is_full(self):
        challenge, pending = await self.prepare()
        await self.saturate()
        self.binding["generation"] += 1
        stale = await self.call("mcp/execute-action", "changed-target", challenge=challenge)
        self.assertEqual(stale["result"]["code"], "APPROVAL_TARGET_CHANGED")
        self.assertNotIn(challenge, pending)
        self.assertEqual(self.started, [])
        self.assertEqual(len(self.gw._requests), server.MAX_TRACKED)
