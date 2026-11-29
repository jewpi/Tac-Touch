"""Preserve upstream mock/source CLI features through the real app composition."""
import argparse
import asyncio
import os
from pathlib import Path
import tempfile
import time
import unittest
from unittest.mock import AsyncMock, patch

from core.application import __main__ as application
from core.gateway.__main__ import CsvPort, mock_ports
from core.gateway.server import Caller, Gateway
from core.gateway.devices import Devices
from .test_gateway import connect, recv_json, req


CSV = "time_ms,dx,dy,frame_avg,shutter,iqa\n10,1,2,130,30,70\n"


class CliSourceCompatibilityTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.left, self.right = self.root / "left.csv", self.root / "right.csv"
        self.left.write_text(CSV)
        self.right.write_text(CSV)

    def test_mock_serial_helpers_loop_and_reject_ambiguous_ports(self):
        port = CsvPort(self.left, 10000)
        lines = []
        while len(lines) < 5:
            line = port.read(4096)
            if line:
                lines.append(line)
        self.assertEqual(lines[0], lines[2])
        self.assertEqual(lines[1], lines[3])
        with self.assertRaises(SystemExit):
            mock_ports([self.left, self.left], 100)
        with self.assertRaises(ValueError):
            CsvPort(self.left, float("nan"))
        options = mock_ports([self.left], 100)
        with self.assertRaisesRegex(OSError, "없는 모의 포트"):
            options["opener"]("/dev/not-a-mock-port")
        with self.assertRaisesRegex(OSError, "Motion"):
            options["motion_opener"]("mock:left.csv")

    def test_mock_cli_passes_options_and_uses_a_separate_default_data_directory(self):
        argv = ["gateway", "--mock-ports", str(self.left), str(self.right), "--msg-ver", "0.2",
                "--dev-open-grants", "observe,edit"]
        with patch.dict(os.environ, {"XDG_DATA_HOME": str(self.root), "LOCALAPPDATA": str(self.root)}), \
                patch("sys.argv", argv), patch.object(application, "live", new=AsyncMock()) as live:
            application.main()
        options = live.await_args.kwargs
        self.assertEqual(options["context"], "mock")
        self.assertEqual(options["data_dir"], self.root / "tactile-app-demo")
        self.assertEqual(options["gateway_options"], {"msg_ver": "0.2", "open_grants": frozenset({"observe", "edit"})})
        self.assertEqual({p["path"] for p in options["ports"]()}, {"mock:left.csv", "mock:right.csv"})

    def test_replay_cli_keeps_explicit_source_and_message_version(self):
        argv = ["gateway", str(self.left), "--device-key", "tip_r", "--msg-ver", "0.1",
                "--data-dir", str(self.root / "data"), "--dev-open-grants", "observe"]
        with patch("sys.argv", argv), patch.object(application, "replay", new=AsyncMock()) as replay:
            application.main()
        self.assertEqual(replay.await_args.kwargs["device_key"], "tip_r")
        self.assertEqual(replay.await_args.kwargs["msg_ver"], "0.1")
        with patch("sys.argv", ["gateway", "--dev-open-grants", "drive"]), \
                patch.object(application, "live", new=AsyncMock()) as live, self.assertRaises(SystemExit):
            application.main()
        live.assert_not_awaited()

    def test_replay_composition_preserves_source_without_estimated_layout_or_fake_control(self):
        runtime, gateway, source = application.compose(data_dir=self.root / "data", mode="replay",
            source_lines=CSV.splitlines(), source_name="left.csv", device_key="tip_r")
        try:
            source.tick()
            message = next(value[1] for key, value in gateway._latest.items() if key[:2] == ("sensor/frame", "sensor:tip_r"))
            self.assertEqual((message["context"], message["msg_ver"]), ("replay", "0.2"))
            self.assertEqual(message["payload"]["normalization_status"], "unconfigured")
            self.assertIsNone(message["payload"]["channels"][0].get("tip_dx"))
            answers = []
            runtime.handlers()["control/request"]({"action": "move", "position": 500, "force": 20},
                lambda *answer: answers.append(answer), Caller("gui", "test", frozenset({"drive"})))
            self.assertEqual(answers[-1][0], "rejected")
        finally:
            runtime.close()
        self.assertEqual(application.parse_device_key("A" * 64), "A" * 64)
        with self.assertRaises(argparse.ArgumentTypeError):
            application.parse_device_key("a" * 65)

    def test_direct_device_compatibility_keeps_scope_and_missing_port_choice(self):
        opened = []
        devices = Devices(lambda *args: None, ports=lambda: [{"path": "mock:test", "info": "Synthetic"}],
                          opener=lambda port: opened.append(port))
        answers = []
        devices.connect({"role": "collector", "device_key": "A" * 64}, lambda *answer: answers.append(answer))
        self.assertEqual(answers[-1][0], "rejected")
        self.assertEqual(answers[-1][2], [{"path": "mock:test", "info": "Synthetic"}])
        caller = Caller("mcp", "scoped", frozenset({"edit"}), targets=frozenset({"sensor:a"}))
        devices.connect({"role": "collector", "device_key": "b", "port": "mock:test"},
                        lambda *answer: answers.append(answer), caller)
        self.assertEqual(answers[-1][0], "rejected")
        devices.connect({"role": "collector", "device_key": "a", "port": "mock:test", "target_source": "sensor:b"},
                        lambda *answer: answers.append(answer), caller)
        self.assertEqual(answers[-1][0], "rejected")
        self.assertEqual(opened, [])


class MockPortsApplicationTest(unittest.IsolatedAsyncioTestCase):
    async def test_two_mock_ports_use_real_application_requests_and_device_sources(self):
        with tempfile.TemporaryDirectory() as temporary, patch("core.sensor.motion_connection.open_serial",
                side_effect=AssertionError("Physical serial access in mock mode")) as motion_serial:
            root = Path(temporary)
            paths = [root / "left.csv", root / "right.csv", root / "motion.csv"]
            for path in paths:
                path.write_text(CSV)
            runtime, gateway, _ = application.compose(data_dir=root / "data", mode="mock",
                gateway_options={"open_grants": frozenset({"observe", "edit"}), "msg_ver": "0.2"},
                **mock_ports(paths, 200))
            writer, pump = None, None
            try:
                port = await gateway.start(port=0)
                async def poll():
                    while True:
                        runtime.poll()
                        await asyncio.sleep(.005)
                pump = asyncio.create_task(poll())
                reader, writer, _ = await connect(port)
                writer.write(req("subscribe", "initial", session=None))
                while (message := await recv_json(reader)).get("req_id") != "initial":
                    pass
                session = message["session"]
                for key, name in (("tip_l", "left.csv"), ("tip_r", "right.csv")):
                    writer.write(req("device/connect", "connect-" + key, session=session,
                                     role="collector", device_key=key, port="mock:" + name))
                frames = {}
                deadline = time.monotonic() + 3
                while len(frames) < 2 and time.monotonic() < deadline:
                    message = await recv_json(reader)
                    if message.get("topic") == "sensor/frame":
                        frames[message["source"]] = message
                self.assertEqual(set(frames), {"sensor:tip_l", "sensor:tip_r"})
                self.assertTrue(all(message["context"] == "mock" and message["msg_ver"] == "0.2" for message in frames.values()))
                self.assertTrue(all(message["payload"]["normalization_status"] == "unconfigured" for message in frames.values()))
                for key, target, input_format, reason in (
                    ("other_csv", "/dev/not-a-mock-port", "csv", "없는 모의 포트"),
                    ("mock_motion", "mock:motion.csv", "motion", "Motion"),
                    ("other_motion", "/dev/not-a-mock-port", "motion", "Motion"),
                ):
                    writer.write(req("device/connect", key, session=session, role="collector",
                                     device_key=key, port=target, input_format=input_format))
                    while True:
                        message = await recv_json(reader)
                        if message.get("req_id") == key and message.get("status") != "accepted":
                            break
                    self.assertEqual(message["status"], "rejected")
                    self.assertIn(reason, message["detail"])
                motion_serial.assert_not_called()
            finally:
                if writer:
                    writer.close()
                    await writer.wait_closed()
                if pump:
                    pump.cancel()
                    await asyncio.gather(pump, return_exceptions=True)
                await gateway.close()
                runtime.close()


class HandlerCompatibilityTest(unittest.IsolatedAsyncioTestCase):
    def test_two_argument_handlers_are_rejected_at_startup(self):
        def legacy(body, reply):
            reply("applied")
        with self.assertRaisesRegex(ValueError, "control/request"):
            Gateway("s-test", {"control/request": legacy})
        with self.assertRaisesRegex(ValueError, "req_id"):
            Gateway("s-test", {"diagnostic/request": lambda body, reply, caller: None})

    async def test_registered_caller_reaches_modern_handlers(self):
        effects = []
        def modern(body, reply, caller):
            effects.append(caller.caller_id)
            reply("applied")
        gateway = Gateway("s-test", {"profile/request": modern},
            tokens={"test-token": Caller("gui", "registered", frozenset({"drive", "edit"}))},
            open_grants=frozenset({"observe", "drive", "edit"}))
        port = await gateway.start(port=0)
        writers = []
        try:
            reader, writer, _ = await connect(port)
            writers.append(writer)
            writer.write(req("client/hello", "hello", client="gui", token="test-token"))
            self.assertEqual((await recv_json(reader))["status"], "applied")
            writer.write(req("profile/request", "modern", action="save", caller_id="dev-open"))
            self.assertEqual((await recv_json(reader))["status"], "applied")
            self.assertEqual(effects, ["registered"])  # a forged caller_id in the body is ignored
        finally:
            for writer in writers:
                writer.close()
                await writer.wait_closed()
            await gateway.close()
