"""Core availability and admission tests using only injected serial fixtures."""

from pathlib import Path
from tempfile import TemporaryDirectory
import time
import unittest
from unittest.mock import patch

from core.application.runtime import ApplicationRuntime
from core.gateway import Caller
from core.gateway.server import DESKTOP_CALLER, DESKTOP_MCP_DIAGNOSTIC, DESKTOP_MCP_OPERATE
from .test_motion_connection import FakeMotionSerial
from .test_motion_v1 import FRESH, HEADER, IDENTITY, INITIAL, PRODUCT_IDENTITY, complete


DEVICE = "motion"
SOURCE = f"sensor:{DEVICE}"
OPERATOR = Caller("gui", "operator", frozenset({"observe", "diagnostic"}), targets=frozenset({SOURCE}))
OBSERVER = Caller("gui", "observer", frozenset({"observe"}), targets=frozenset({SOURCE}))
OTHER_TARGET = Caller("gui", "other", frozenset({"observe", "diagnostic"}), targets=frozenset({"sensor:other"}))
DISCONNECT = {"role": "collector", "device_key": DEVICE}


class MotionFullInspectionTest(unittest.TestCase):
    def open(self, identity=PRODUCT_IDENTITY, *, enabled=True):
        directory = TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.serial = FakeMotionSerial([identity, HEADER, INITIAL])
        self.serials = {"fake-inspect": self.serial}
        self.runtime = ApplicationRuntime(
            lambda _: None, data_dir=Path(directory.name), mode="mock", mock_full_enabled=enabled,
            ports=lambda: [], motion_opener=self.serials.__getitem__,
        )
        self.addCleanup(self.runtime.close)
        status, detail, _ = self.call(
            "device/connect", {**DISCONNECT, "port": "fake-inspect", "input_format": "motion"},
        )
        self.assertEqual(status, "applied", detail)
        self.connection = self.runtime.devices.connections[DEVICE]
        self.wait_for(lambda: self.connection.full_header_ready)

    def call(self, kind, body, caller=OPERATOR, request_id="request"):
        replies = []

        def reply(status, detail="", result=None):
            replies.append((status, detail, result))

        handler = self.runtime.handlers()[kind]
        if kind == "diagnostic/request":
            handler(body, reply, caller, request_id)
        else:
            handler(body, reply, caller)
        return replies[-1]

    def full(self, action, caller=OPERATOR, **fields):
        return self.call("diagnostic/request", {"action": action, "device_key": DEVICE, **fields}, caller)

    def inspect(self, caller=OPERATOR):
        status, detail, result = self.full("inspect", caller)
        self.assertEqual(status, "applied", detail)
        return result

    def feed(self, *lines):
        self.serial.chunks.append(("\n".join(lines) + "\n").encode("ascii"))

    def wait_for(self, condition):
        deadline = time.monotonic() + 1
        while time.monotonic() < deadline:
            self.runtime.poll()
            if condition():
                return
            time.sleep(0.001)
        self.fail("Motion fixture did not reach the expected state")

    def full_commands(self):
        return [line for line in b"".join(self.serial.writes).splitlines() if line.startswith(b"FULL ")]

    def test_inspection_agrees_with_start_and_preserves_owner_only_job(self):
        self.open()
        self.assertEqual(self.inspect(), {
            "supported": True, "available": True, "reason": None, "interlocked": False, "job": None,
            "recovery": None,
        })
        self.assertFalse(self.inspect(OBSERVER)["available"])
        self.assertEqual(self.full("inspect", OTHER_TARGET)[0], "rejected")
        with patch.object(self.runtime.ros, "snapshot", return_value={"phase": "starting"}):
            view = self.inspect()
            self.assertFalse(view["available"])
            status, detail, _ = self.full("start")
            self.assertEqual((status, detail), ("rejected", view["reason"]))
        self.assertEqual(self.full_commands(), [])
        status, detail, job = self.full("start")
        self.assertEqual(status, "applied", detail)
        self.wait_for(lambda: self.full_commands())
        self.assertEqual(self.full_commands(), [f"FULL {job['job_id']}".encode("ascii")])
        view = self.inspect()
        self.assertTrue(view["interlocked"])
        self.assertFalse(view["available"])
        self.assertEqual(view["job"]["job_id"], job["job_id"])
        self.assertIsNone(self.inspect(OBSERVER)["job"])

        ack, *report = complete(job["job_id"])
        self.feed(ack)
        self.wait_for(lambda: self.inspect()["job"]["state"] == "running")
        self.assertEqual(self.call("device/disconnect", DISCONNECT, caller=None)[0], "rejected")
        self.feed(*report)
        self.wait_for(lambda: self.inspect()["job"]["state"] == "awaiting_sample")
        self.assertEqual(self.call("device/disconnect", DISCONNECT)[0], "rejected")
        self.feed(FRESH)
        self.wait_for(lambda: self.inspect()["job"]["state"] == "complete")
        self.assertTrue(self.inspect()["available"])
        self.assertEqual(self.call("device/disconnect", DISCONNECT)[0], "applied")

    def test_unsupported_v1_layout_reports_receive_only_without_serial_command(self):
        for identity, reason in ((IDENTITY, "does not support"),
                                 (PRODUCT_IDENTITY.replace("mot6010_mux", "uno_r3_demo"), "Uno R3 test firmware"),
                                 (PRODUCT_IDENTITY.replace("layout_rev=1", "layout_rev=2"), "does not support")):
            with self.subTest(identity=identity):
                self.open(identity)
                view = self.inspect()
                self.assertFalse(view["supported"])
                self.assertFalse(view["available"])
                self.assertIn(reason, view["reason"])
                self.assertEqual(self.full("start")[:2], ("rejected", view["reason"]))
                self.assertFalse(self.full_commands())

    def test_disabled_execution_context_remains_read_only(self):
        self.open(enabled=False)
        view = self.inspect()
        self.assertTrue(view["supported"])
        self.assertFalse(view["available"])
        self.assertFalse(view["interlocked"])
        self.assertIsNone(view["job"])
        self.assertFalse(self.full_commands())

    def test_an_active_full_blocks_start_on_a_different_physical_board(self):
        self.open()
        second_port, second_device = "another-fake-port", "motion2"
        second_serial = FakeMotionSerial([PRODUCT_IDENTITY, HEADER, INITIAL])
        self.serials[second_port] = second_serial
        status, detail, _ = self.call(
            "device/connect", {"role": "collector", "device_key": second_device,
                               "port": second_port, "input_format": "motion"}, DESKTOP_CALLER,
        )
        self.assertEqual(status, "applied", detail)
        second_connection = self.runtime.devices.connections[second_device]
        self.wait_for(lambda: second_connection.full_header_ready)
        self.assertNotEqual(self.connection.physical_id, second_connection.physical_id)
        self.assertEqual(self.full("start")[0], "applied")
        status, detail, view = self.call("diagnostic/request", {"action": "inspect", "device_key": second_device},
                                         DESKTOP_CALLER, "inspect-second")
        self.assertEqual(status, "applied", detail)
        self.assertTrue(view["supported"])
        self.assertFalse(view["available"])
        self.assertFalse(view["interlocked"])
        self.assertIsNone(view["job"])
        status, detail, _ = self.call("diagnostic/request", {"action": "start", "device_key": second_device},
                                      DESKTOP_CALLER, "start-second")
        self.assertEqual((status, detail), ("rejected", view["reason"]))
        self.assertNotIn(b"FULL ", b"".join(second_serial.writes))

    def test_unknown_job_permits_explicit_disconnect_and_blocks_ros_changes(self):
        self.open()
        self.assertEqual(self.full("start")[0], "applied")
        with patch.object(self.runtime.ros, "request") as request:
            for action in ("start", "connect", "start_discovered", "observe_discovered"):
                caller = DESKTOP_MCP_OPERATE if action.endswith("_discovered") else DESKTOP_CALLER
                self.assertEqual(self.call("ros/request", {"action": action}, caller)[0], "rejected")
            approved = {"action": "start_discovered"}
            binding = {"target": "test-ros"}
            replies = []

            def reply(*args):
                replies.append(args)

            def invoke():
                self.runtime.handlers()["ros/request"](approved, reply, DESKTOP_MCP_OPERATE)

            with patch.object(self.runtime.ros, "mcp_discovered_start_binding", return_value=binding):
                self.runtime.run_mcp_action("ros/request", approved, True, binding, invoke, reply)
            self.assertEqual(replies[-1][0], "rejected")
            request.assert_not_called()
        self.connection.full.fault("synthetic link uncertainty")
        view = self.inspect()
        self.assertEqual(view["job"]["state"], "unknown")
        self.assertTrue(view["interlocked"])
        self.assertFalse(view["available"])
        self.assertEqual(self.call("device/disconnect", DISCONNECT)[0], "applied")

    def test_managed_recovery_is_separate_from_result_ownership(self):
        admin = Caller("gui", "registered-admin", frozenset({"observe", "admin"}))
        same_id = Caller("mcp", DESKTOP_MCP_DIAGNOSTIC.caller_id, DESKTOP_MCP_DIAGNOSTIC.grants)
        for owner, operator in ((DESKTOP_CALLER, DESKTOP_MCP_DIAGNOSTIC),
                                (DESKTOP_MCP_DIAGNOSTIC, DESKTOP_CALLER)):
            with self.subTest(owner=owner.caller_id):
                self.open()
                status, detail, started = self.full("start", owner)
                self.assertEqual(status, "applied", detail)
                self.wait_for(self.full_commands)
                self.connection.full.fault("synthetic link uncertainty")
                job_id = started["job_id"]
                recover = {"job_id": job_id, "power_cycle_confirmed": True}
                for caller in (admin, same_id) if owner is DESKTOP_CALLER else (admin,):
                    self.assertIsNone(self.inspect(caller)["recovery"])
                    self.assertEqual(self.full("recover", caller, **recover)[0], "rejected")
                self.assertIsNone(self.inspect(operator)["job"])
                self.assertEqual(self.full("status", operator, job_id=job_id)[0], "rejected")
                self.assertEqual(self.inspect(operator)["recovery"], {"job_id": job_id, "ready": False})
                self.assertEqual(self.full("recover", operator, **recover)[0], "rejected")
                self.assertEqual(self.call("device/disconnect", DISCONNECT)[0], "applied")
                self.assertEqual(self.inspect(operator)["recovery"], {"job_id": job_id, "ready": False})

                old_serial = self.serial
                self.serial = self.serials["fake-inspect"] = FakeMotionSerial([PRODUCT_IDENTITY, HEADER, INITIAL])
                self.assertEqual(self.call(
                    "device/connect", {**DISCONNECT, "port": "fake-inspect", "input_format": "motion"},
                )[0], "applied")
                self.connection = self.runtime.devices.connections[DEVICE]
                self.wait_for(lambda: self.connection.full_header_ready)
                self.assertEqual(self.inspect(operator)["recovery"], {"job_id": job_id, "ready": True})
                with patch.object(self.runtime.firmware, "holds", return_value=True):
                    self.assertEqual(self.inspect(operator)["recovery"], {"job_id": job_id, "ready": False})
                    self.assertEqual(self.full("recover", operator, **recover)[0], "rejected")
                self.assertEqual(self.full("recover", operator, **{**recover, "power_cycle_confirmed": False})[0],
                                 "rejected")

                with (patch.object(self.connection, "confirm_power_cycle",
                                   wraps=self.connection.confirm_power_cycle) as confirm,
                      patch.object(self.connection, "fence_recovered_input",
                                   wraps=self.connection.fence_recovered_input) as fence,
                      patch.object(self.runtime.motion_full_jobs._store, "save",
                                   wraps=self.runtime.motion_full_jobs._store.save) as save):
                    status, detail, result = self.full("recover", operator, **recover)
                    self.assertEqual(status, "applied", detail)
                    self.assertEqual(result, {"job_id": job_id, "recovered": True})
                    status, detail, result = self.full("recover", owner, **recover)
                    self.assertEqual(status, "applied", detail)
                    self.assertEqual(result, self.full("status", owner, job_id=job_id)[2])
                    self.assertEqual(result["state"], "unknown")
                    confirm.assert_called_once_with()
                    fence.assert_called_once_with()
                    save.assert_called_once()

                self.assertIsNone(self.inspect(operator)["recovery"])
                self.assertIsNone(self.inspect(operator)["job"])
                self.assertEqual(self.full("status", operator, job_id=job_id)[0], "rejected")
                self.assertEqual(self.full_commands(), [])
                self.assertEqual(sum(line.startswith(b"FULL ") for line in b"".join(old_serial.writes).splitlines()), 1)
