"""Target scope is enforced on hello, subscribe and periodic observations."""
import unittest
import tempfile
from pathlib import Path
from unittest.mock import patch

from core.application.__main__ import compose, demo_lines
from core.gateway.server import Caller, Gateway, Stamper
from .test_gateway import connect, recv_json, req


SESSION = "scope-test"


class GatewayScopeTest(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.tokens = {
            "scope": Caller("mcp", "scoped", frozenset({"observe"}), targets=frozenset({"sensor:a", "gripper:a"})),
            "all": Caller("gui", "desktop", frozenset({"observe"})),
            "run": Caller("scenario", "child", frozenset({"observe", "drive"}), "r1", frozenset({"gripper:a"})),
        }
        self.gateway = Gateway(SESSION, {"scenario/heartbeat": lambda body, reply, caller:
            reply("applied", "", {"run_id": caller.run_id})}, tokens=self.tokens, rate_hz=.05, msg_ver="0.2")
        self.port = await self.gateway.start(port=0)
        self.writers = []
        self.stamp = Stamper("mock")
        self.seed(1)

    async def asyncTearDown(self):
        for writer in self.writers:
            writer.close()
        await self.gateway.close()

    def publish(self, topic, source, payload, *, run_id=None):
        self.gateway.publish(self.stamp(topic, source, payload, 1, None, None, run_id))

    def seed(self, value):
        self.publish("app/state", "core", {"devices": ["a", "b"], "value": value})
        self.publish("config/layout", "core", {"channels": ["a", "b"]})
        self.publish("record/state", "core", {"state": "recording"})
        self.publish("scenario/state", "core", {"runs": [{"run_id": "r1"}, {"run_id": "r2"}]})
        for key in ("a", "b"):
            self.publish("sensor/frame", "sensor:" + key, {"channels": [], "value": value})
            self.publish("gripper/state", "gripper:" + key, {"value": value})
            self.publish("detect/result", "detect:" + key, {"src_source": "sensor:" + key, "value": value})
        self.publish("scenario/event", "scenario:r1", {"target_source": "gripper:a", "robot_source": None}, run_id="r1")
        self.publish("scenario/event", "scenario:r2", {"target_source": "gripper:a", "robot_source": None}, run_id="r2")

    async def open(self, token):
        reader, writer, _ = await connect(self.port)
        self.writers.append(writer)
        caller = self.tokens[token]
        writer.write(req("client/hello", "hello", client=caller.client, token=token, run_id=caller.run_id))
        hello = await recv_json(reader)
        self.assertEqual(hello["status"], "applied")
        return reader, writer

    async def drain_until(self, reader, request_id):
        messages = []
        for _ in range(60):
            item = await recv_json(reader)
            if item.get("req_id") == request_id:
                return messages, item
            messages.append(item)
        self.fail("Snapshot response did not arrive")

    async def test_hello_and_subscribe_hide_global_and_other_device_snapshots(self):
        reader, writer = await self.open("scope")
        writer.write(req("subscribe", "snapshot", session=None))
        messages, response = await self.drain_until(reader, "snapshot")
        self.assertEqual(response["status"], "applied")
        self.assertEqual({m["source"] for m in messages}, {"sensor:a", "gripper:a", "detect:a"})
        self.assertTrue(all(m["topic"] not in ("app/state", "config/layout", "record/state", "scenario/state") for m in messages))

    async def test_flush_rechecks_scope_and_revoked_permissions(self):
        reader, writer = await self.open("scope")
        writer.write(req("subscribe", "initial", session=None))
        await self.drain_until(reader, "initial")
        self.tokens["scope"] = Caller("mcp", "scoped", frozenset({"observe"}), targets=frozenset({"sensor:b"}))
        self.seed(2)
        self.gateway.flush()
        writer.write(req("subscribe", "changed", session=None))
        messages, _ = await self.drain_until(reader, "changed")
        self.assertEqual({m["source"] for m in messages}, {"sensor:b", "detect:b"})
        del self.tokens["scope"]
        self.seed(3)
        self.gateway.flush()
        writer.write(req("subscribe", "revoked", session=None))
        messages, response = await self.drain_until(reader, "revoked")
        self.assertEqual(messages, [])
        self.assertEqual(response["status"], "rejected")

    async def test_unscoped_desktop_retains_complete_snapshot(self):
        reader, writer = await self.open("all")
        writer.write(req("subscribe", "snapshot", session=None))
        messages, _ = await self.drain_until(reader, "snapshot")
        self.assertIn("app/state", {m["topic"] for m in messages})
        self.assertIn("scenario/state", {m["topic"] for m in messages})
        self.assertTrue({"sensor:a", "sensor:b", "gripper:a", "gripper:b"} <= {m["source"] for m in messages})

    async def test_scenario_child_keeps_own_observations_and_heartbeat(self):
        reader, writer = await self.open("run")
        writer.write(req("subscribe", "snapshot", session=None))
        messages, _ = await self.drain_until(reader, "snapshot")
        self.assertEqual({m["source"] for m in messages}, {"gripper:a", "scenario:r1"})
        writer.write(req("scenario/heartbeat", "beat", session=SESSION))
        _, response = await self.drain_until(reader, "beat")
        self.assertEqual((response["status"], response["result"]["run_id"]), ("applied", "r1"))

    async def test_scoped_direct_read_and_application_snapshot_agree(self):
        with tempfile.TemporaryDirectory() as data:
            token = "synthetic-scope-only"
            runtime, gateway, source = compose(data_dir=Path(data), demo=True, source_lines=demo_lines(),
                tokens={token: Caller("mcp", "scoped-other", frozenset({"observe"}), targets=frozenset({"sensor:other"}))})
            source.tick()
            port = await gateway.start(port=0)
            try:
                reader, writer, _ = await connect(port)
                self.writers.append(writer)
                writer.write(req("client/hello", "real-hello", client="mcp", token=token))
                hello = await recv_json(reader)
                writer.write(req("subscribe", "real-subscribe", session=None))
                messages, subscribed = await self.drain_until(reader, "real-subscribe")
                self.assertEqual(messages, [])
                self.assertEqual(subscribed["status"], "applied")
                writer.write(req("app/state", "direct", session=hello["session"]))
                _, response = await self.drain_until(reader, "direct")
                self.assertEqual(response["status"], "rejected")
                writer.close()
                await writer.wait_closed()
            finally:
                await gateway.close()
                runtime.close()

    async def test_ros_settings_and_bringup_require_a_desktop_caller_and_separate_grants(self):
        with tempfile.TemporaryDirectory() as data:
            tokens = {
                "observer": Caller("gui", "viewer", frozenset({"observe"})),
                "editor": Caller("gui", "editor", frozenset({"observe", "edit"})),
                "driver": Caller("gui", "operator", frozenset({"observe", "edit", "drive"})),
                "tool": Caller("mcp", "tool", frozenset({"observe", "edit", "drive"})),
                "scoped": Caller("gui", "device-owner", frozenset({"observe", "edit", "drive"}),
                                 targets=frozenset({"robot:nova2"})),
            }
            runtime, gateway, _ = compose(data_dir=Path(data), tokens=tokens)
            port = await gateway.start(port=0)
            runtime.emit("ros/state", "core", {"phase": "disconnected"})
            try:
                for name, action, allowed in (("observer", "options", False), ("editor", "status", True),
                                              ("editor", "start", False), ("editor", "disconnect", False),
                                              ("driver", "start", True), ("tool", "start", False),
                                              ("scoped", "start", False)):
                    reader, writer, _ = await connect(port)
                    self.writers.append(writer)
                    writer.write(req("client/hello", "ros-hello", client=tokens[name].client, token=name))
                    hello = await recv_json(reader)
                    self.assertEqual(hello["status"], "applied")
                    writer.write(req("subscribe", "ros-subscribe", session=None))
                    messages, _ = await self.drain_until(reader, "ros-subscribe")
                    self.assertEqual(any(m["topic"] == "ros/state" for m in messages), name in {"editor", "driver"})
                    with patch.object(runtime.ros, "request", side_effect=lambda body, reply: reply("applied")) as handler:
                        request_id = f"ros-{name}-{action}"
                        writer.write(req("ros/request", request_id, session=hello["session"], action=action))
                        _, response = await self.drain_until(reader, request_id)
                        self.assertEqual(response["status"], "applied" if allowed else "rejected",
                                         (name, action, response.get("detail")))
                        self.assertEqual(handler.called, allowed)
                    writer.close()
                    await writer.wait_closed()
            finally:
                await gateway.close()
                runtime.close()


if __name__ == "__main__":
    unittest.main()
