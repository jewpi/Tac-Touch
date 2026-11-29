"""Run the Nano/GIGA production Motion stream through the Core on host pipes.

Set MOTION_FULL_FIRMWARE_ROOT to a checkout with the Nano/GIGA harnesses. The test compiles the
firmware host harnesses against their mock Arduino/I2C/TX layers. The injected
port uses child-process pipes, so no device discovery or serial open is needed.
"""

from contextlib import contextmanager
import os
from pathlib import Path
import select
import subprocess
import tempfile
import time
import unittest

from core.application.runtime import ApplicationRuntime
from core.gateway.server import DESKTOP_CALLER, DESKTOP_MCP_DIAGNOSTIC


FIRMWARE_ROOT = os.environ.get("MOTION_FULL_FIRMWARE_ROOT")
BOARDS = ("Nano", "GIGA")
DEVICE_KEY = "motion0"
SOURCE = "sensor:" + DEVICE_KEY
PORT_PATH = "host-firmware-pipe"
START_REQUEST = "start-motion0"
START_BODY = {"action": "start", "device_key": DEVICE_KEY}


class PipePort:
    def __init__(self, executable, scenario):
        self.child = subprocess.Popen(
            [str(executable), scenario, "1"],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, bufsize=0,
        )
        self.sent = bytearray()
        self.closed = False
        self.dtr = False
        self.in_waiting = 0

    def reset_input_buffer(self):
        pass

    def read(self, maximum):
        stream = self.child.stdout
        if self.closed or not select.select([stream], [], [], 0.01)[0]:
            return b""
        data = os.read(stream.fileno(), min(7, maximum))
        if not data:
            raise OSError("firmware harness output ended")
        return data

    def write(self, data):
        count = os.write(self.child.stdin.fileno(), bytes(data[:5]))
        self.sent.extend(data[:count])
        return count

    def unplug(self):
        self.child.terminate()
        self.child.wait(timeout=2)

    def close(self):
        if self.closed:
            return
        self.closed = True
        self.child.stdin.close()
        try:
            self.child.wait(timeout=2)
        except subprocess.TimeoutExpired:
            self.child.kill()
            self.child.wait(timeout=2)
        finally:
            self.child.stdout.close()


@unittest.skipUnless(FIRMWARE_ROOT, "set MOTION_FULL_FIRMWARE_ROOT for MCU/Core integration")
class MotionFirmwareIntegrationTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        root = Path(FIRMWARE_ROOT).resolve(strict=True)
        tmp = tempfile.TemporaryDirectory()
        cls.addClassCleanup(tmp.cleanup)
        cls.executables = {}
        for board in BOARDS:
            tests = root / "firmware" / f"MOT6010_{board}_MultiRate_CSV" / "tests"
            executable = Path(tmp.name) / board.lower()
            subprocess.run(
                ["g++", "-std=c++17", "-Wall", "-Wextra", "-Werror", "-pedantic",
                 "-DMOT_MOTION_FULL=1", "-DMOT_CSV_DIAGNOSTICS=0",
                 "-DMOT_QUALIFY_DURATION_MS=1000UL", "-I", str(tests),
                 str(tests / "motion_wire_harness.cpp"), "-o", str(executable)],
                check=True, cwd=root, timeout=60,
            )
            cls.executables[board] = executable

    def wait_for(self, runtime, predicate, description, timeout=8):
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            runtime.poll()
            if predicate():
                return
            time.sleep(0.002)
        self.fail(description)

    def call(self, runtime, kind, body, request_id=None, *, caller=DESKTOP_CALLER):
        replies = []
        handler = runtime.handlers()[kind]

        def reply(status, detail="", result=None):
            replies.append((status, detail, result))

        if request_id is None:
            handler(body, reply, caller)
        else:
            handler(body, reply, caller, request_id)
        self.assertTrue(replies, f"{kind} did not reply")
        return replies[-1]

    def start(self, runtime, request_id=START_REQUEST, *, caller=DESKTOP_CALLER):
        status, detail, result = self.call(runtime, "diagnostic/request", START_BODY, request_id, caller=caller)
        self.assertEqual(status, "applied", detail)
        self.assertRegex(result["job_id"], r"^[0-9a-f]{32}$")
        return result

    def job_status(self, runtime, job_id, *, caller=DESKTOP_CALLER):
        body = {"action": "status", "device_key": DEVICE_KEY, "job_id": job_id}
        status, detail, result = self.call(runtime, "diagnostic/request", body, "status-motion0", caller=caller)
        self.assertEqual(status, "applied", detail)
        self.assertEqual(result["job_id"], job_id)
        return result

    def inspect(self, runtime, *, caller=DESKTOP_CALLER):
        body = {"action": "inspect", "device_key": DEVICE_KEY}
        status, detail, result = self.call(runtime, "diagnostic/request", body, "inspect-motion0", caller=caller)
        self.assertEqual(status, "applied", detail)
        return result

    @contextmanager
    def connected(self, directory, board, scenario):
        trace = []
        port = PipePort(self.executables[board], scenario)
        runtime = None
        try:
            runtime = ApplicationRuntime(
                lambda msg: trace.append(("message", msg)), data_dir=directory,
                mode="mock", mock_full_enabled=True, motion_opener=lambda _: port,
                ports=lambda: [{"path": PORT_PATH, "info": board, "vid": 0x2341,
                                "pid": 0x8057 if board == "Nano" else 0x0366,
                                "serial_number": "test-" + board, "sensor_candidate": True}],
            )
            on_full = runtime.devices.on_full

            def full_event(source, event):
                on_full(source, event)
                trace.append(("check", (source, event)))

            runtime.devices.on_full = full_event
            body = {"role": "collector", "device_key": DEVICE_KEY, "port": PORT_PATH, "input_format": "motion"}
            status, detail, _ = self.call(runtime, "device/connect", body)
            self.assertEqual(status, "applied", detail)
            yield runtime, port, trace
        finally:
            try:
                if runtime is not None:
                    runtime.close()
            finally:
                port.close()

    def frames(self, trace):
        return [(index, value) for index, (kind, value) in enumerate(trace)
                if kind == "message" and value["topic"] == "sensor/frame" and value["source"] == SOURCE]

    def checks(self, trace, kind):
        return [(index, value[1]) for index, (topic, value) in enumerate(trace)
                if topic == "check" and value[0] == SOURCE and value[1].kind == kind]

    def full_commands(self, port):
        lines = bytes(port.sent).splitlines()
        self.assertFalse(any(line.startswith(b"CHECK/1 ") for line in lines))
        return [line for line in lines if line.startswith(b"FULL ")]

    def exercise(self, board, scenario):
        with tempfile.TemporaryDirectory() as directory, self.connected(Path(directory), board, scenario) as connected:
            runtime, port, trace = connected
            self.wait_for(runtime, lambda: self.frames(trace), f"{board}: initial Motion frame missing")
            first = self.frames(trace)[0][1]["payload"]
            self.assertEqual(first["motion_wire_version"], 1)
            self.assertEqual([channel["channel_id"] for channel in first["channels"]], list(range(8)))

            before = bytes(port.sent)
            self.assertEqual(self.inspect(runtime), {
                "supported": True, "available": True, "reason": None, "interlocked": False, "job": None,
                "recovery": None,
            })
            self.assertEqual(bytes(port.sent), before)

            job = self.start(runtime)
            self.assertIn(job["state"], {"pending", "running"})
            job_id = job["job_id"]
            if scenario == "success":
                self.assertEqual(self.start(runtime)["job_id"], job_id)

            self.wait_for(runtime, lambda: self.checks(trace, "terminal"), f"{board}: no verified FULL terminal")
            ack, channels = self.checks(trace, "ack"), self.checks(trace, "channel")
            self.assertEqual(len(ack), 1)
            self.assertEqual(len(channels), 8)
            terminal_index, terminal = self.checks(trace, "terminal")[0]
            self.assertEqual(terminal.request_id, job_id)
            self.assertEqual(terminal.fields["result"], "bus_error" if scenario == "bus-error" else "complete")
            if scenario != "bus-error":
                self.assertEqual(terminal.fields["pass"], 8 if scenario == "success" else 0)
            self.assertFalse(any(ack[0][0] < i < terminal_index for i, _ in self.frames(trace)))
            self.assertEqual(self.full_commands(port), [f"FULL {job_id}".encode()])

            if scenario == "success":
                self.wait_for(runtime, lambda: any(i > terminal_index for i, _ in self.frames(trace)),
                              f"{board}: measurement did not resume after FULL")
                resumed = next(msg["payload"] for i, msg in self.frames(trace) if i > terminal_index)
                fresh_index, fresh = self.checks(trace, "fresh")[0]
                self.assertGreater(fresh_index, terminal_index)
                self.assertEqual(fresh.rx_seq, resumed["rx_seq"])
                self.assertGreater(resumed["sequence"], first["sequence"])
                self.assertGreater(resumed["collection_epoch"], first["collection_epoch"])
                self.assertTrue(any(ch["read_ok"] for ch in resumed["channels"]))
                expected_state = "complete"
            else:
                self.assertEqual(terminal.fields["incomplete"], int(scenario == "bus-error"))
                until = time.monotonic() + 0.15
                while time.monotonic() < until:
                    runtime.poll()
                    time.sleep(0.002)
                self.assertFalse(any(i > terminal_index for i, _ in self.frames(trace)))
                self.assertFalse(self.checks(trace, "fresh"))
                expected_state = "no_channels" if scenario == "zero" else "failed"

            status = self.job_status(runtime, job_id)
            self.assertEqual(status["state"], expected_state)
            inspection = self.inspect(runtime)
            self.assertEqual(inspection["job"]["job_id"], job_id)
            self.assertEqual(inspection["recovery"],
                             {"job_id": job_id, "ready": False} if scenario == "bus-error" else None)
            self.assertEqual(status["result"], terminal.fields["result"])
            self.assertEqual(status["channels"], [
                {"ch": channel, "verdict": verdict} for channel, verdict in terminal.channels
            ])

    def test_both_boards_resume_only_after_verified_full(self):
        for board in BOARDS:
            with self.subTest(board=board):
                self.exercise(board, "success")

    def test_both_boards_report_zero_qualified_and_bus_failure(self):
        for board in BOARDS:
            for scenario in ("zero", "bus-error"):
                with self.subTest(board=board, scenario=scenario):
                    self.exercise(board, scenario)

    def test_both_boards_recover_across_managed_callers_after_disconnect(self):
        directions = (("Nano", DESKTOP_CALLER, DESKTOP_MCP_DIAGNOSTIC),
                      ("GIGA", DESKTOP_MCP_DIAGNOSTIC, DESKTOP_CALLER))
        for board, owner, operator in directions:
            with self.subTest(board=board):
                self.exercise_disconnect_and_recovery(board, owner, operator)

    def exercise_disconnect_and_recovery(self, board, owner, operator):
        with tempfile.TemporaryDirectory() as directory:
            data = Path(directory)
            with self.connected(data, board, "success") as (runtime, port, trace):
                self.wait_for(runtime, lambda: self.frames(trace), "initial Motion frame missing")
                job_id = self.start(runtime, caller=owner)["job_id"]
                self.wait_for(runtime, lambda: self.checks(trace, "ack"), "no ACK before simulated USB loss")
                self.assertEqual(self.job_status(runtime, job_id, caller=owner)["state"], "running")
                state = self.inspect(runtime, caller=operator)
                self.assertTrue(state["interlocked"])
                self.assertFalse(state["available"])
                result, _, _ = self.call(runtime, "device/disconnect", {"role": "collector", "device_key": DEVICE_KEY})
                self.assertEqual(result, "rejected")
                port.unplug()
                self.wait_for(runtime, lambda: self.job_status(runtime, job_id, caller=owner)["state"] == "unknown",
                              "disconnect did not leave a job with an unknown result")
                self.assertEqual(self.inspect(runtime, caller=operator)["recovery"], {"job_id": job_id, "ready": False})
                self.assertFalse(self.checks(trace, "terminal"))
                self.assertFalse(self.checks(trace, "fresh"))
                self.assertEqual(self.full_commands(port), [f"FULL {job_id}".encode()])

            with self.connected(data, board, "success") as (runtime, port, trace):
                self.wait_for(runtime, lambda: any(
                    kind == "message" and item["topic"] == "sensor/link" and item["source"] == SOURCE
                    and item["payload"]["state"] == "connected" and not item["payload"]["profile_unknown"]
                    for kind, item in trace
                ), "fresh connection did not negotiate Motion v1")
                self.assertEqual(self.job_status(runtime, job_id, caller=owner)["state"], "unknown")
                repeated = self.start(runtime, caller=owner)
                self.assertEqual((repeated["job_id"], repeated["state"]), (job_id, "unknown"))
                status, detail, _ = self.call(runtime, "diagnostic/request", START_BODY, "another-full")
                self.assertEqual(status, "rejected", detail)
                self.assertEqual(self.full_commands(port), [])

                state = self.inspect(runtime, caller=operator)
                self.assertTrue(state["interlocked"])
                self.assertIsNone(state["job"])
                self.assertEqual(state["recovery"], {"job_id": job_id, "ready": True})
                recover_body = {"action": "recover", "device_key": DEVICE_KEY, "job_id": job_id}
                result, _, _ = self.call(runtime, "diagnostic/request",
                                         {**recover_body, "power_cycle_confirmed": False}, "no-recovery", caller=operator)
                self.assertEqual(result, "rejected")
                self.assertTrue(self.inspect(runtime, caller=operator)["interlocked"])
                result, detail, recovered = self.call(runtime, "diagnostic/request",
                                                      {**recover_body, "power_cycle_confirmed": True}, "recovery", caller=operator)
                self.assertEqual(result, "applied", detail)
                self.assertEqual(recovered, {"job_id": job_id, "recovered": True})
                owned = self.job_status(runtime, job_id, caller=owner)
                self.assertEqual((owned["state"], owned["recovered"]), ("unknown", True))
                self.wait_for(runtime, lambda: self.frames(trace), "measurement did not resume after recovery")
                state = self.inspect(runtime, caller=operator)
                self.assertFalse(state["interlocked"])
                self.assertIsNone(state["recovery"])
                self.assertEqual(self.full_commands(port), [])
