"""Exercise Motion FULL admission and recovery with Gateway and fake ports."""

import asyncio
from contextlib import asynccontextmanager
from pathlib import Path
import tempfile
import threading
import unittest
from unittest.mock import patch

from core.application.execution import demo_registry
from core.application.runtime import ApplicationRuntime
from core.control import MockGripperAdapter
from core.gateway import Caller, Gateway
from .test_application_recovery import Spawner, Watch
from .test_gateway import connect, recv_json, req
from .test_motion_connection import FakeMotionSerial
from .test_motion_v1 import FRESH, HEADER, INITIAL, PRODUCT_IDENTITY, complete


DEVICE = "motion0"
SOURCE = f"sensor:{DEVICE}"
GRIPPER = "gripper0"
SERIAL_NUMBER = "mock-motion-unit-a"
TOKEN = "mock-admission-token"
CALLER = Caller("gui", "mock-admission-admin", frozenset({"admin", "drive", "edit", "observe"}))


class DisconnectableMotionSerial(FakeMotionSerial):
    def __init__(self, lines):
        super().__init__(lines)
        self.unplugged = threading.Event()

    def read(self, maximum):
        if self.unplugged.is_set():
            raise OSError("fake Motion device disconnected")
        return super().read(maximum)


class MotionFullAdmissionTest(unittest.IsolatedAsyncioTestCase):
    @asynccontextmanager
    async def backend(self, data, *, port_path="/mock/motion-first", serial_number=SERIAL_NUMBER,
                      connect_status="applied", execution=None, mode="mock", extra_tokens=None):
        self.serial = DisconnectableMotionSerial([PRODUCT_IDENTITY, HEADER, INITIAL])
        self.messages = []
        self.adapter = MockGripperAdapter()
        self.runtime = ApplicationRuntime(
            self.messages.append, data_dir=data, mode=mode, mock_full_enabled=mode == "mock",
            gripper_adapter=self.adapter, motion_opener=lambda _: self.serial,
            execution=execution,
            ports=lambda: [{"path": port_path, "info": "Mock Motion USB", "vid": 0x2341,
                            "pid": 0x8057, "serial_number": serial_number, "sensor_candidate": True}],
        )
        gateway = Gateway(self.runtime.session, self.runtime.handlers(),
                          tokens={TOKEN: CALLER, **(extra_tokens or {})}, msg_ver="0.2")
        self.writers = []
        try:
            self.port = await gateway.start(port=0)
            owner = await self.client()
            await self.connect_motion(owner, port_path, expected=connect_status)
            yield owner
        finally:
            for writer in self.writers:
                writer.close()
                await writer.wait_closed()
            await gateway.close()
            self.runtime.close()

    async def connect_motion(self, link, port_path, *, device=DEVICE, expected="applied"):
        response = await self.request(link, "device/connect", f"connect-{device}", role="collector",
                                      device_key=device, port=port_path, input_format="motion")
        self.assertEqual(response["status"], expected, response)
        if expected == "applied":
            self.connection = self.runtime.devices.connections[device]
            await self.poll_until(lambda: self.connection.input_format == "motion"
                                  and self.connection._reader.has_sample, "initial Motion header and sample")

    async def client(self, token=TOKEN):
        reader, writer, head = await connect(self.port)
        self.writers.append(writer)
        self.assertTrue(head.startswith("HTTP/1.1 101"), head)
        link = (reader, writer)
        hello = await self.request(link, "client/hello", "hello", token=token, client=CALLER.client)
        self.assertEqual(hello["status"], "applied", hello)
        return link

    async def request(self, link, kind, request_id, *, accept_pending=False, **body):
        reader, writer = link
        writer.write(req(kind, request_id, session=self.runtime.session, **body))
        await writer.drain()

        async def response():
            while True:
                item = await recv_json(reader)
                if (item.get("type") == "res" and item.get("req_id") == request_id
                        and (accept_pending or item["status"] != "accepted")):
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

    async def start_full(self, link, request_id, *, status="applied"):
        response = await self.request(link, "diagnostic/request", request_id, action="start", device_key=DEVICE)
        self.assertEqual(response["status"], status, response)
        return response.get("result")

    async def job_status(self, link, job_id, request_id):
        response = await self.request(link, "diagnostic/request", request_id, action="status",
                                      device_key=DEVICE, job_id=job_id)
        self.assertEqual(response["status"], "applied", response)
        return response["result"]

    def feed(self, *lines):
        self.serial.chunks.append(("\n".join(lines) + "\n").encode("ascii"))

    def full_commands(self):
        return [line for line in b"".join(self.serial.writes).splitlines() if line.startswith(b"FULL ")]

    def sensor_frames(self):
        return [msg["payload"] for msg in self.messages
                if msg["topic"] == "sensor/frame" and msg["source"] == SOURCE]

    async def test_claim_and_full_are_exclusive_until_fresh_sample(self):
        with tempfile.TemporaryDirectory() as directory:
            async with self.backend(Path(directory)) as owner:
                controls = await self.client()
                claim = await self.request(controls, "control/request", "first-claim", action="claim",
                                           device_key=GRIPPER)
                self.assertEqual(claim["status"], "applied", claim)
                await self.start_full(owner, "full-while-owned", status="rejected")
                self.assertEqual(self.full_commands(), [])
                released = await self.request(controls, "control/request", "release", action="release",
                                              device_key=GRIPPER, generation=claim["result"]["generation"])
                self.assertEqual(released["status"], "applied", released)

                job = await self.start_full(owner, "full-after-release")
                job_id = job["job_id"]
                await self.poll_until(lambda: bool(self.full_commands()), "FULL dispatch")
                claim = await self.request(controls, "control/request", "claim-during-full", action="claim",
                                           device_key=GRIPPER)
                self.assertEqual(claim["status"], "rejected", claim)
                status = await self.request(controls, "control/request", "control-status", action="status",
                                            device_key=GRIPPER)
                self.assertEqual(status["status"], "applied", status)
                self.assertIsNone(status["result"]["owner"])

                self.feed(*complete(job_id))
                await self.poll_until(lambda: self.connection.full.awaiting_fresh, "matching END")
                claim = await self.request(controls, "control/request", "claim-before-sample", action="claim",
                                           device_key=GRIPPER)
                self.assertEqual(claim["status"], "rejected", claim)
                self.feed(FRESH)
                await self.poll_until(lambda: not self.connection.full.blocked, "fresh Motion sample")
                claim = await self.request(controls, "control/request", "claim-after-sample", action="claim",
                                           device_key=GRIPPER)
                self.assertEqual(claim["status"], "applied", claim)
                self.assertEqual(self.full_commands(), [f"FULL {job_id}".encode("ascii")])
                self.assertEqual(self.adapter.commands, [])

    async def test_concurrent_claim_and_full_admit_one_request(self):
        with tempfile.TemporaryDirectory() as directory:
            async with self.backend(Path(directory)) as owner:
                controls = await self.client()
                full, claim = await asyncio.gather(
                    self.request(owner, "diagnostic/request", "race-full", action="start", device_key=DEVICE),
                    self.request(controls, "control/request", "race-claim", action="claim", device_key=GRIPPER),
                )
                self.assertCountEqual((full["status"], claim["status"]), ("applied", "rejected"))
                if full["status"] == "applied":
                    await self.poll_until(lambda: bool(self.full_commands()), "winning FULL dispatch")
                    self.assertEqual(self.full_commands(), [f"FULL {full['result']['job_id']}".encode("ascii")])
                else:
                    self.assertEqual(self.full_commands(), [])

    async def test_live_context_admits_verified_mock_port_for_admin(self):
        with tempfile.TemporaryDirectory() as directory:
            async with self.backend(Path(directory), mode="live") as owner:
                job = await self.start_full(owner, "live-context-full")
                await self.poll_until(lambda: bool(self.full_commands()), "verified live-context FULL dispatch")
                self.assertEqual(self.full_commands(), [f"FULL {job['job_id']}".encode("ascii")])

    async def test_pending_ros_connection_and_full_exclude_each_other(self):
        with tempfile.TemporaryDirectory() as directory:
            async with self.backend(Path(directory)) as owner:
                with patch.object(self.runtime.ros, "snapshot", return_value={"phase": "connecting"}):
                    await self.start_full(owner, "while-ros-connects", status="rejected")
                self.assertEqual(self.full_commands(), [])
                await self.start_full(owner, "before-ros-connect")
                with patch.object(self.runtime.ros, "request") as connect_ros:
                    response = await self.request(owner, "ros/request", "during-full", action="connect")
                self.assertEqual(response["status"], "rejected", response)
                connect_ros.assert_not_called()

    async def test_recording_start_and_full_exclude_each_other(self):
        with tempfile.TemporaryDirectory() as directory:
            async with self.backend(Path(directory)) as owner:
                record_link = await self.client()
                starting, resume = threading.Event(), threading.Event()
                start_recording = self.runtime.recording.start

                def hold_start(snapshot):
                    starting.set()
                    if not resume.wait(2):
                        raise TimeoutError("test recording start was not resumed")
                    return start_recording(snapshot)

                with patch.object(self.runtime.recording, "start", side_effect=hold_start):
                    record = asyncio.create_task(
                        self.request(record_link, "record/request", "record-first", action="start"))
                    try:
                        await self.poll_until(starting.is_set, "recording startup reservation")
                        await self.start_full(owner, "full-during-record-start", status="rejected")
                        self.assertEqual(self.full_commands(), [])
                    finally:
                        resume.set()
                        response = await record
                self.assertEqual(response["status"], "applied", response)
                await self.start_full(owner, "full-during-recording", status="rejected")
                self.assertEqual(self.full_commands(), [])
                stopped = await self.request(record_link, "record/request", "record-stop", action="stop")
                self.assertEqual(stopped["status"], "applied", stopped)

                job = await self.start_full(owner, "full-after-recording")
                response = await self.request(record_link, "record/request", "record-during-full", action="start")
                self.assertEqual(response["status"], "rejected", response)
                self.assertFalse(self.runtime.recording.state()["active"])
                await self.poll_until(lambda: bool(self.full_commands()), "FULL dispatch")
                self.assertEqual(self.full_commands(), [f"FULL {job['job_id']}".encode("ascii")])

    async def test_attention_required_reservation_conflicts_in_both_directions(self):
        spawner = Spawner()
        execution = {"registry": demo_registry(), "watch": Watch(), "spawner": spawner}
        start = {"action": "start", "scenario_id": "hold-v1", "args": {}, "context": "mock",
                 "devices": {"gripper": f"gripper:{GRIPPER}"}}
        with tempfile.TemporaryDirectory() as directory:
            async with self.backend(Path(directory), execution=execution) as owner:
                response = await self.request(owner, "scenario/request", "reserve", accept_pending=True, **start)
                self.assertEqual(response["status"], "accepted", response)
                run_id = response["result"]["run_id"]
                await self.start_full(owner, "during-reservation", status="rejected")

                manager = self.runtime.scenarios
                # The mock child crossed the launch barrier and then exited without stop evidence.
                with manager._lock:
                    run = manager._runs[run_id]
                    run.state, run.start_permitted = "running", True
                manager.child_exited(run_id, 1)
                self.assertEqual(manager.run(run_id)["state"], "attention_required")
                self.assertFalse(manager.active())
                self.assertEqual(manager.holder(f"gripper:{GRIPPER}"), run_id)
                await self.start_full(owner, "during-attention", status="rejected")
                self.assertEqual(self.full_commands(), [])

                generation = self.runtime.control.status(GRIPPER)["generation"]
                recovered = await self.request(owner, "scenario/request", "release-attention", action="recover",
                                               run_id=run_id, confirmation="mock_equipment_stopped",
                                               expected_generations={f"gripper:{GRIPPER}": generation})
                self.assertEqual(recovered["status"], "applied", recovered)
                await self.start_full(owner, "after-reservation")
                denied = await self.request(owner, "scenario/request", "reserve-during-full",
                                            accept_pending=True, **start)
                self.assertEqual(denied["status"], "rejected", denied)
                self.assertEqual(spawner.started, [run_id])

    async def test_protected_reconnect_requires_access_to_the_original_source(self):
        alias = "motion-alias"
        alias_source = f"sensor:{alias}"
        port = "/mock/motion-first"
        grants = frozenset({"edit", "observe"})
        tokens = {
            "alias-editor": Caller("gui", "alias-editor", grants, targets=frozenset({alias_source})),
            "both-editor": Caller("gui", "both-editor", grants, targets=frozenset({SOURCE, alias_source})),
        }
        with tempfile.TemporaryDirectory() as directory:
            async with self.backend(Path(directory), port_path=port, mode="live", extra_tokens=tokens) as owner:
                job_id = (await self.start_full(owner, "full-before-disconnect"))["job_id"]
                await self.poll_until(lambda: bool(self.full_commands()), "original FULL dispatch")
                disconnected = await self.request(owner, "device/disconnect", "disconnect-original",
                                                  role="collector", device_key=DEVICE)
                self.assertEqual(disconnected["status"], "rejected", disconnected)
                self.serial.unplugged.set()
                await self.poll_until(lambda: self.connection.state == "disconnected", "physical link loss")
                self.assertEqual((await self.job_status(owner, job_id, "protected-job"))["state"], "unknown")

                self.serial = DisconnectableMotionSerial([PRODUCT_IDENTITY, HEADER, INITIAL])
                alias_editor = await self.client("alias-editor")
                both_editor = await self.client("both-editor")
                with patch.object(self.runtime.devices, "motion_opener", return_value=self.serial) as opener:
                    denied = await self.request(alias_editor, "device/connect", "alias-only", role="collector",
                                                device_key=alias, port=port, input_format="motion")
                    self.assertEqual(denied["status"], "rejected", denied)
                    opener.assert_not_called()
                    self.assertEqual(self.serial.writes, [])
                    self.assertNotIn(alias, self.runtime.devices.connections)

                    await self.connect_motion(both_editor, port, device=alias)
                    opener.assert_called_once_with(port)
                    self.assertIn(b"\nSTART\nHEADER\n", self.serial.writes)
                    self.assertEqual(self.full_commands(), [])
                self.assertEqual((await self.job_status(owner, job_id, "job-after-reconnect"))["state"], "unknown")

    async def test_recovery_requires_same_physical_identity_and_leaves_old_job_unknown(self):
        with tempfile.TemporaryDirectory() as directory:
            data = Path(directory)
            async with self.backend(data) as owner:
                job_id = (await self.start_full(owner, "old-full"))["job_id"]
                await self.poll_until(lambda: bool(self.full_commands()), "old FULL dispatch")
                ack, *_ = complete(job_id)
                self.feed(ack)
                await self.poll_until(lambda: self.connection.full.collection_epoch == 1, "old FULL ACK")
                self.serial.unplugged.set()
                await self.poll_until(lambda: self.connection.state == "disconnected", "physical link loss")
                status = await self.job_status(owner, job_id, "before-restart")
                self.assertEqual(status["state"], "unknown", status)
                self.assertEqual(self.full_commands(), [f"FULL {job_id}".encode("ascii")])

            recover = {"action": "recover", "device_key": DEVICE, "job_id": job_id,
                       "power_cycle_confirmed": True}
            alias = "/mock/motion-alias"
            async with self.backend(data, port_path=alias, serial_number="different-mock-unit",
                                    connect_status="rejected") as owner:
                self.assertFalse(self.serial.writes)
                await self.connect_motion(owner, alias, device="other-motion")
                response = await self.request(owner, "diagnostic/request", "wrong-unit",
                                              **{**recover, "device_key": "other-motion"})
                self.assertEqual(response["status"], "rejected", response)
                self.assertEqual(self.full_commands(), [])

            async with self.backend(data, port_path=alias) as owner:
                self.assertEqual(self.sensor_frames(), [])
                old = await self.start_full(owner, "old-full")
                self.assertEqual((old["job_id"], old["state"]), (job_id, "unknown"), old)
                await self.start_full(owner, "before-recover", status="rejected")
                self.assertEqual(self.full_commands(), [])
                unconfirmed = await self.request(owner, "diagnostic/request", "no-power-confirmation",
                                                 **{**recover, "power_cycle_confirmed": False})
                self.assertEqual(unconfirmed["status"], "rejected", unconfirmed)
                self.feed(FRESH)
                # Queue one measurement while protection still holds, with no Runtime poll.
                deadline = asyncio.get_running_loop().time() + 1
                while not self.connection._reader.stats()["queued"]:
                    self.assertLess(asyncio.get_running_loop().time(), deadline, "recovery frame was not queued")
                    await asyncio.sleep(0.001)
                response = await self.request(owner, "diagnostic/request", "recover", **recover)
                self.assertEqual(response["status"], "applied", response)
                self.assertTrue(response["result"]["recovered"], response)
                self.assertEqual(self.full_commands(), [])
                self.assertEqual(self.sensor_frames(), [])

                old = await self.start_full(owner, "old-full")
                self.assertEqual((old["job_id"], old["state"]), (job_id, "unknown"), old)
                self.assertEqual(self.full_commands(), [])
                self.runtime.poll()
                self.assertEqual(self.sensor_frames(), [])
                self.feed("2500,42,,,,4,,,,0", FRESH.replace("2500,41,", "2600,43,"))
                await self.poll_until(lambda: bool(self.sensor_frames()), "first recovered sample")
                self.assertEqual([frame["sequence"] for frame in self.sensor_frames()], [43])
                new = await self.start_full(owner, "new-full")
                self.assertNotEqual(new["job_id"], job_id)
                await self.poll_until(lambda: bool(self.full_commands()), "new explicit FULL dispatch")
                self.assertEqual(self.full_commands(), [f"FULL {new['job_id']}".encode("ascii")])
