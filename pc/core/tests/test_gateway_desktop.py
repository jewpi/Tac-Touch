"""Linux desktop JSON framing, peer ownership and local-only shutdown."""

import asyncio
import json
import os
import stat
import sys
import tempfile
import unittest
from dataclasses import replace
from pathlib import Path
from unittest.mock import patch

from core.application.firmware_display_layout import FirmwareDisplayLayout
from core.application.firmware_upload import GIGA_BOARD, NANO_BOARD, FirmwareImage, FirmwareProtocol, FirmwareUploader
from core.application.runtime import ApplicationRuntime
from core.gateway import Caller, Gateway, Stamper
from core.gateway.server import DESKTOP_CALLER, DESKTOP_MCP_CALLER, DESKTOP_MCP_OPERATE, LOCAL_MAX_MESSAGE_BYTES
from .test_gateway import SESSION, connect, recv_json, req


LOCAL_TOKENS = {"gui": "g" * 32, "mcp": "m" * 32}


def request(name, req_id, session=SESSION, **body):
    return json.dumps({"type": "req", "req_id": req_id, "session": session,
                       "kind": name, "body": body}).encode()


@unittest.skipUnless(sys.platform == "linux", "Linux peer credentials required")
class DesktopGatewayTest(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.directory = Path(temporary.name)
        self.path = self.directory / "desktop.sock"
        self.stops = []
        self.stop_notified = asyncio.Event()
        self.handled = []
        self.gw = Gateway(SESSION, {"app/state": self.handle, "device/connect": self.handle,
            "record/request": self.handle, "ros/request": self.handle,
            "diagnostic/request": self.diagnostic}, rate_hz=100,
            tokens={"cli-fixture": Caller("cli", "cli", frozenset({"observe", "drive"})),
                    "collision-fixture": DESKTOP_CALLER})
        self.port = await self.gw.start(port=0, desktop_socket=self.path,
                                        desktop_mode="live", desktop_stop=self.stop,
                                        desktop_tokens=LOCAL_TOKENS)
        self.addAsyncCleanup(self.gw.close)

    def stop(self, stop_id):
        self.stops.append(stop_id)
        self.stop_notified.set()

    def handle(self, body, reply, caller):
        self.handled.append(caller)
        reply("applied", "", {"mode": "mock"})

    def diagnostic(self, body, reply, caller, request_id):
        self.handled.append(caller)
        reply("applied", "", {"request_id": request_id})

    async def test_local_gui_diagnostic_grant_is_scoped_and_returns_the_original_request_id(self):
        reader, writer = await self.socket("gui")
        await self.subscribe(reader, writer)
        for action in ("inspect", "start", "recover"):
            writer.write(request("diagnostic/request", action, action=action, device_key="board") + b"\n")
            response = await self.read(reader)
            self.assertEqual((response["status"], response["result"]), ("applied", {"request_id": action}))
        writer.write(request("diagnostic/request", "unknown", action="unknown", device_key="board") + b"\n")
        self.assertEqual((await self.read(reader))["status"], "rejected")
        self.assertEqual(self.handled, [DESKTOP_CALLER] * 3)
        self.assertNotIn("admin", DESKTOP_CALLER.grants)

    async def socket(self, role=None):
        reader, writer = await asyncio.open_unix_connection(self.path)
        self.addAsyncCleanup(self._close, writer)
        if role is not None:
            writer.write(request("client/hello", "hello", None, client=role, token=LOCAL_TOKENS[role]) + b"\n")
            self.assertEqual((await self.read(reader))["status"], "applied")
        return reader, writer

    @staticmethod
    async def _close(writer):
        writer.close()
        try:
            await writer.wait_closed()
        except OSError:
            pass

    async def read(self, reader):
        return json.loads(await asyncio.wait_for(reader.readline(), 1))

    async def subscribe(self, reader, writer):
        writer.write(request("subscribe", "subscribe", None) + b"\n")
        return await self.read(reader)

    async def test_local_subscription_authenticates_without_unsolicited_state(self):
        reader, writer = await self.socket()
        self.assertEqual(stat.S_IMODE(self.path.lstat().st_mode), 0o600)
        self.gw.publish(Stamper("mock")("app/state", "core", {"mode": "mock"}, 1))
        with self.assertRaises(asyncio.TimeoutError):
            await asyncio.wait_for(reader.read(1), .05)
        writer.write(request("client/hello", "hello", None, client="cli", token="cli-fixture") + b"\n")
        self.assertEqual((await self.read(reader))["status"], "rejected")
        self.assertEqual(await asyncio.wait_for(reader.read(), 1), b"")
        reader, writer = await self.socket("gui")
        first = await self.subscribe(reader, writer)
        self.assertEqual((first["type"], first["topic"]), ("msg", "app/state"))
        subscribed = await self.read(reader)
        self.assertEqual((subscribed["status"], subscribed["session"]), ("applied", SESSION))
        self.assertEqual(subscribed["result"], {
            "client": "gui", "caller_id": "desktop-gui", "grants": sorted(DESKTOP_CALLER.grants)})
        writer.write(request("app/state", "state") + b"\n")
        self.assertEqual((await self.read(reader))["result"], {"mode": "mock"})
        self.assertEqual(self.handled, [DESKTOP_CALLER])

    async def test_shutdown_is_local_only_and_correlated(self):
        reader, writer = await self.socket("gui")
        self.assertEqual((await self.subscribe(reader, writer))["status"], "applied")
        writer.write(request("desktop/request", "status", action="status") + b"\n")
        self.assertEqual((await self.read(reader))["result"], {"service": "desktop", "mode": "live"})
        writer.write(request("desktop/request", "invalid", action="stop", stop_id="invalid") + b"\n")
        self.assertEqual((await self.read(reader))["status"], "rejected")
        tcp_reader, tcp_writer, _ = await connect(self.port)
        self.addAsyncCleanup(self._close, tcp_writer)
        tcp_writer.write(req("desktop/request", "anonymous", action="status"))
        self.assertEqual((await recv_json(tcp_reader))["status"], "rejected")
        tcp_writer.write(req("client/hello", "collision", None, client="gui", token="collision-fixture"))
        self.assertEqual((await recv_json(tcp_reader))["status"], "rejected")
        tcp_writer.write(req("client/hello", "valid", None, client="cli", token="cli-fixture"))
        self.assertEqual((await recv_json(tcp_reader))["status"], "applied")
        stop_id = "e" * 32
        tcp_writer.write(req("desktop/request", "tcp-stop", action="stop", stop_id=stop_id))
        self.assertEqual((await recv_json(tcp_reader))["status"], "rejected")
        self.assertEqual(self.stops, [])
        writer.write(request("desktop/request", "local-stop", action="stop", stop_id=stop_id) + b"\n")
        self.assertEqual((await self.read(reader))["result"], {"stop_id": stop_id})
        await asyncio.wait_for(self.stop_notified.wait(), 1)
        writer.write(request("desktop/request", "repeated", action="stop", stop_id=stop_id) + b"\n")
        self.assertEqual((await self.read(reader))["status"], "applied")
        self.assertEqual(self.stops, [stop_id])

    async def test_roles_share_socket_but_credentials_cannot_cross_role_or_transport(self):
        reader, writer = await self.socket()
        writer.write(request("client/hello", "elevate", None, client="gui", token=LOCAL_TOKENS["mcp"]) + b"\n")
        self.assertEqual((await self.read(reader))["status"], "rejected")
        self.assertEqual(await asyncio.wait_for(reader.read(), 1), b"")
        reader, writer = await self.socket("mcp")
        self.assertEqual((await self.subscribe(reader, writer))["result"]["grants"], ["observe"])
        writer.write(request("app/state", "observe") + b"\n")
        self.assertEqual((await self.read(reader))["result"], {"mode": "mock"})
        self.assertIs(self.handled[-1], DESKTOP_MCP_CALLER)
        writer.write(request("desktop/request", "stop", action="stop", stop_id="a" * 32) + b"\n")
        self.assertEqual((await self.read(reader))["status"], "rejected")
        tcp_reader, tcp_writer, _ = await connect(self.port)
        self.addAsyncCleanup(self._close, tcp_writer)
        for role, token in LOCAL_TOKENS.items():
            tcp_writer.write(req("client/hello", role, None, client=role, token=token))
            self.assertEqual((await recv_json(tcp_reader))["status"], "rejected")

    async def test_saved_scenario_deletion_uses_edit_grant_and_managed_operator(self):
        self.gw._handlers["scenario/library"] = self.handle
        body = {"action": "delete", "scenario_id": "user-scenario-1", "expected_revision": 1}
        tcp_reader, tcp_writer, _ = await connect(self.port)
        self.addAsyncCleanup(self._close, tcp_writer)
        tcp_writer.write(req("client/hello", "hello", None, client="cli", token="cli-fixture"))
        self.assertEqual((await recv_json(tcp_reader))["status"], "applied")
        tcp_writer.write(req("scenario/library", "delete", **body))
        rejected = await recv_json(tcp_reader)
        self.assertEqual(rejected["status"], "rejected")
        self.assertIn("edit", rejected["detail"])
        self.assertEqual(self.handled, [])

        reader, writer = await self.socket("mcp")
        self.assertEqual((await self.subscribe(reader, writer))["result"]["grants"], ["observe"])
        writer.write(request("mcp/prepare-action", "prepare", kind="scenario/library", body=body) + b"\n")
        self.assertEqual((await self.read(reader))["result"], {"approval_required": False})
        writer.write(request("scenario/library", "delete", **body) + b"\n")
        self.assertEqual((await self.read(reader))["status"], "applied")
        self.assertEqual(self.handled, [DESKTOP_MCP_OPERATE])

    async def test_managed_actions_require_bound_one_use_approval_only_where_needed(self):
        reader, writer = await self.socket("mcp")
        await self.subscribe(reader, writer)
        body = {"role": "collector", "device_key": "mcu0", "port": "/mock/port"}
        writer.write(request("device/connect", "raw", **body) + b"\n")
        self.assertEqual((await self.read(reader))["result"]["code"], "APPROVAL_REQUIRED")
        self.assertEqual(self.handled, [])
        writer.write(request("mcp/prepare-action", "prepare", kind="device/connect", body=body) + b"\n")
        prepared = (await self.read(reader))["result"]
        self.assertEqual(set(prepared), {"approval_required", "challenge", "expires_at_ms"})
        self.assertIs(prepared["approval_required"], True)
        challenge = prepared["challenge"]
        self.assertRegex(challenge, r"^[A-Za-z0-9_-]{43}$")
        other_reader, other = await self.socket("mcp")
        await self.subscribe(other_reader, other)
        other.write(request("mcp/execute-action", "cross", challenge=challenge) + b"\n")
        self.assertEqual((await self.read(other_reader))["result"]["code"], "APPROVAL_EXPIRED")
        writer.write(request("mcp/execute-action", "invalid-session", session="stale", challenge=challenge) + b"\n")
        self.assertEqual((await self.read(reader))["status"], "rejected")
        writer.write(request("mcp/execute-action", "mutated", challenge=challenge, body={"port": "/different"}) + b"\n")
        self.assertEqual((await self.read(reader))["status"], "rejected")
        self.assertEqual(self.handled, [])
        writer.write(request("mcp/execute-action", "execute", challenge=challenge) + b"\n")
        self.assertEqual((await self.read(reader))["status"], "applied")
        self.assertEqual(self.handled, [DESKTOP_MCP_OPERATE])
        writer.write(request("mcp/execute-action", "replay", challenge=challenge) + b"\n")
        self.assertEqual((await self.read(reader))["result"]["code"], "APPROVAL_EXPIRED")
        writer.write(request("record/request", "record", action="start") + b"\n")
        self.assertEqual((await self.read(reader))["status"], "applied")
        writer.write(request("ros/request", "observer", action="disconnect_observer") + b"\n")
        self.assertEqual((await self.read(reader))["status"], "applied")
        for action in ("connect", "start", "disconnect"):
            writer.write(request("ros/request", action, action=action) + b"\n")
            self.assertEqual((await self.read(reader))["status"], "rejected")
        writer.write(request("ros/request", "discover", action="discover", config_revision=None) + b"\n")
        self.assertEqual((await self.read(reader))["status"], "applied")
        writer.write(request("ros/request", "conditional-start", action="start_discovered", target="arm") + b"\n")
        self.assertEqual((await self.read(reader))["result"]["code"], "APPROVAL_REQUIRED")
        writer.write(request("ros/request", "discover-observer", action="observe_discovered", target="arm") + b"\n")
        self.assertEqual((await self.read(reader))["status"], "applied")
        self.assertEqual(self.handled, [DESKTOP_MCP_OPERATE] * 5)

    async def test_live_correction_start_requires_a_one_use_challenge_but_stop_does_not(self):
        self.gw._handlers["control/correction"] = self.handle
        self.gw._mcp_capabilities = {"live"}
        reader, writer = await self.socket("mcp")
        await self.subscribe(reader, writer)
        body = {"action": "start", "device_key": "gripper0", "generation": 1,
                "source": "sensor:mcu0", "policy": "hold_motion", "anchor_position": 500,
                "force": 100, "max_close_delta": 16}
        writer.write(request("control/correction", "raw-start", **body) + b"\n")
        self.assertEqual((await self.read(reader))["result"]["code"], "APPROVAL_REQUIRED")
        writer.write(request("mcp/prepare-action", "prepare-correction", kind="control/correction", body=body) + b"\n")
        pending = (await self.read(reader))["result"]
        self.assertTrue(pending["approval_required"])
        self.assertEqual(self.handled, [])  # Declining or abandoning the prompt executes nothing.
        writer.write(request("mcp/execute-action", "confirm-correction", challenge=pending["challenge"]) + b"\n")
        self.assertEqual((await self.read(reader))["status"], "applied")
        self.assertEqual(len(self.handled), 1)
        writer.write(request("mcp/execute-action", "replay-correction", challenge=pending["challenge"]) + b"\n")
        self.assertEqual((await self.read(reader))["result"]["code"], "APPROVAL_EXPIRED")
        writer.write(request("control/correction", "stop-correction", action="stop", device_key="gripper0", generation=2) + b"\n")
        self.assertEqual((await self.read(reader))["status"], "applied")
        self.assertEqual(len(self.handled), 2)

    async def test_managed_approval_cannot_execute_past_monotonic_deadline(self):
        reader, writer = await self.socket("mcp")
        await self.subscribe(reader, writer)
        body = {"role": "collector", "device_key": "mcu0", "port": "/mock/port"}
        writer.write(request("mcp/prepare-action", "prepare", kind="device/connect", body=body) + b"\n")
        challenge = (await self.read(reader))["result"]["challenge"]
        pending = next(iter(self.gw._approvals.values()))
        pending[challenge] = replace(pending[challenge], deadline=0)
        writer.write(request("mcp/execute-action", "execute", challenge=challenge) + b"\n")
        self.assertEqual((await self.read(reader))["result"]["code"], "APPROVAL_EXPIRED")
        self.assertNotIn(challenge, pending)
        self.assertEqual(self.handled, [])

    async def test_managed_nano_firmware_uses_live_inventory_bound_approval_and_exact_job(self):
        await self.check_managed_firmware(NANO_BOARD, "Arduino Nano 33 IoT", 0x8057)

    async def test_managed_giga_firmware_uses_live_inventory_bound_approval_and_exact_job(self):
        await self.check_managed_firmware(GIGA_BOARD, "Arduino GIGA R1 WiFi CM7", 0x0266)

    async def check_managed_firmware(self, board, model, pid):
        path = "/dev/ttyACM2"
        port = {"path": path, "vid": 0x2341, "pid": pid, "location": "2-1.3:1.0",
                "serial_number": "usb-fixture"}
        ports = [port]
        channels = tuple(range(8))
        image = FirmwareImage(board, model, "1.0", "motion", self.directory / "fixture.bin", "a" * 64,
                              FirmwareProtocol("motion_v1", channels, "mot6010_mux", 1),
                              FirmwareDisplayLayout(2, 4, channels))
        tool = self.directory / "fixture-tool"  # The gateway test mocks job start before invoking tools.
        uploader = FirmwareUploader((image,), dfu_util=tool) if board == GIGA_BOARD else FirmwareUploader(
            (image,), cli=tool, config=self.directory / "fixture.yaml")
        runtime = ApplicationRuntime(lambda _: None, data_dir=self.directory, ports=lambda: list(ports),
                                     firmware_uploader=uploader)
        self.addCleanup(runtime.close)
        self.gw._handlers.update({kind: handler for kind, handler in runtime.handlers().items()
                                  if kind.startswith("firmware/")})
        self.gw._mcp_action_binding = runtime.mcp_action_binding
        self.gw._mcp_action_guard = runtime.run_mcp_action
        reader, writer = await self.socket("mcp")
        await self.subscribe(reader, writer)

        async def call(name, req_id, **body):
            writer.write(request(name, req_id, **body) + b"\n")
            return await self.read(reader)

        row, = (await call("firmware/options", "options"))["result"]["options"]
        body = {"port": row["port"], "target_id": row["target_id"]}
        self.assertEqual((await call("firmware/status", "empty"))["status"], "applied")
        self.assertEqual((await call("firmware/view", "view", id="a" * 32))["status"], "rejected")
        self.assertEqual((await call("firmware/upload", "raw", **body))["result"]["code"], "APPROVAL_REQUIRED")
        self.assertEqual((await call("mcp/prepare-action", "bad", kind="firmware/upload",
                                     body={**body, "port": "/dev/ttyACM9"}))["status"], "rejected")

        async def prepare(req_id):
            prepared = (await call("mcp/prepare-action", req_id, kind="firmware/upload", body=body))["result"]
            self.assertIs(prepared["approval_required"], True)
            self.assertEqual(prepared["approval_details"],
                             {"board": image.board, "model": image.model, "version": image.version, "port": path})
            return prepared["challenge"]

        job = {"id": "b" * 32, "upload": "running", "reception": "pending"}

        def start(_):
            runtime.firmware.latest = job
            return job

        with patch.object(runtime.firmware, "start", side_effect=start) as started:
            stale = await prepare("stale-prepare")
            ports[:] = [{**port, "serial_number": "replacement"}]
            self.assertEqual((await call("mcp/execute-action", "stale", challenge=stale))["result"]["code"],
                             "APPROVAL_TARGET_CHANGED")
            started.assert_not_called()
            ports[:] = [port]
            challenge = await prepare("prepare")
            self.assertEqual((await call("mcp/execute-action", "execute", challenge=challenge))["result"], job)
            started.assert_called_once()
            self.assertEqual((await call("mcp/execute-action", "replay", challenge=challenge))["result"]["code"],
                             "APPROVAL_EXPIRED")
            self.assertEqual((await call("firmware/status", "job", id=job["id"]))["result"], job)
            self.assertEqual((await call("firmware/status", "other-job", id="c" * 32))["result"]["code"],
                             "FIRMWARE_JOB_UNAVAILABLE")

        self.gw._desktop_mode = "mock"
        self.assertEqual((await call("firmware/options", "mock-options"))["status"], "rejected")
        self.assertEqual((await call("mcp/prepare-action", "mock-prepare", kind="firmware/upload", body=body))["status"],
                         "rejected")

    async def test_gui_relay_is_directed_and_cannot_be_forged_by_mcp(self):
        gui_reader, gui = await self.socket("gui")
        await self.subscribe(gui_reader, gui)
        reader, writer = await self.socket("mcp")
        await self.subscribe(reader, writer)
        writer.write(request("gui/relay-register", "forged") + b"\n")
        self.assertEqual((await self.read(reader))["status"], "rejected")
        gui.write(request("gui/relay-register", "registered") + b"\n")
        self.assertEqual((await self.read(gui_reader))["status"], "applied")
        command = {"kind": "create_sensor_group"}
        writer.write(request("mcp/gui-call", "gui-call", command=command) + b"\n")
        relayed = await self.read(gui_reader)
        self.assertEqual(relayed["command"], command)
        self.assertEqual(relayed["type"], "gui_req")
        relay = relayed["relay_id"]
        writer.write(request("gui/relay-reply", "forged-result", relay_id=relay, ok=True, result={}) + b"\n")
        self.assertEqual((await self.read(reader))["status"], "rejected")
        gui.write(request("gui/relay-reply", "reply", relay_id=relay, ok=True, result={"groupId": "S1"}) + b"\n")
        self.assertEqual((await self.read(gui_reader))["status"], "applied")
        result = await self.read(reader)
        self.assertEqual(result["req_id"], "gui-call")
        self.assertEqual(result["result"], {"groupId": "S1"})
        command = {"kind": "remove_workspace_mechanism", "mechanismId": "mech1"}
        writer.write(request("mcp/prepare-action", "prepare-remove", kind="mcp/gui-call",
                             body={"command": command}) + b"\n")
        self.assertEqual((await self.read(reader))["result"], {"approval_required": False})
        writer.write(request("mcp/gui-call", "remove", command=command) + b"\n")
        relayed = await self.read(gui_reader)
        self.assertEqual(relayed["command"], command)
        gui.write(request("gui/relay-reply", "removed", relay_id=relayed["relay_id"], ok=True,
                          result={"status": "removed"}) + b"\n")
        self.assertEqual((await self.read(gui_reader))["status"], "applied")
        self.assertEqual((await self.read(reader))["result"], {"status": "removed"})
        writer.write(request("mcp/gui-call", "overwrite", command={"kind": "replace_saved_my_mechanism"}) + b"\n")
        self.assertEqual((await self.read(reader))["result"]["code"], "APPROVAL_REQUIRED")
        writer.write(request("mcp/gui-call", "pending", command={"kind": "get_gui_context"}) + b"\n")
        self.assertEqual((await self.read(gui_reader))["type"], "gui_req")
        await self._close(gui)
        self.assertEqual((await self.read(reader))["result"]["code"], "OUTCOME_UNKNOWN")
        writer.write(request("app/state", "read-without-gui") + b"\n")
        self.assertEqual((await self.read(reader))["status"], "applied")

    async def test_exact_size_limit_and_utf8_frames(self):
        reader, writer = await self.socket("gui")
        body = request("subscribe", "subscribe", None)
        writer.write(body[:6])
        writer.write(body[6:] + b" " * (LOCAL_MAX_MESSAGE_BYTES - len(body)) + b"\n")
        self.assertEqual((await self.read(reader))["status"], "applied")
        writer.write(b" " * (LOCAL_MAX_MESSAGE_BYTES + 1) + b"\n")
        self.assertEqual(await asyncio.wait_for(reader.read(), 1), b"")
        reader, writer = await self.socket()
        writer.write(b"\xff\n")
        self.assertEqual(await asyncio.wait_for(reader.read(), 1), b"")

    async def test_other_peer_uid_is_rejected(self):
        with patch("core.gateway.server.os.getuid", return_value=os.getuid() + 1):
            reader, _ = await self.socket()
            self.assertEqual(await asyncio.wait_for(reader.read(), 1), b"")

    async def test_private_directory_and_no_overwrite_or_foreign_unlink(self):
        sibling = self.directory / "non-private"
        sibling.mkdir(mode=0o755)
        sibling.chmod(0o755)
        another = Gateway(SESSION)
        self.addAsyncCleanup(another.close)
        with self.assertRaises(PermissionError):
            await another.start(port=0, desktop_socket=sibling / "desktop.sock",
                                desktop_mode="live", desktop_stop=self.stop, desktop_tokens=LOCAL_TOKENS)
        self.assertFalse((sibling / "desktop.sock").exists())
        stale = self.directory / "stale.sock"
        stale.write_text("preserve me")
        with self.assertRaises(OSError):
            await another.start(port=0, desktop_socket=stale, desktop_mode="live", desktop_stop=self.stop, desktop_tokens=LOCAL_TOKENS)
        self.assertEqual(stale.read_text(), "preserve me")
        # A stale owner must never unlink the path installed by a later owner.
        self.path.unlink()
        self.path.write_text("replacement")
        await self.gw.close()
        self.assertEqual(self.path.read_text(), "replacement")

    async def test_owned_socket_removed_on_gateway_close(self):
        self.assertTrue(self.path.is_socket())
        await self.gw.close()
        self.assertFalse(self.path.exists())
