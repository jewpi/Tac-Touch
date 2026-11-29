"""Managed correction approvals and lease lifetime with a fake ROS worker only."""
import copy
import unittest

from core.gateway import Caller
from core.gateway.server import Gateway
from core.launcher.processes import wait_until
from core.tests import test_gripper_ros_control as ros


class ControlMcpApprovalTest(unittest.TestCase):
    def runtime_fixture(self):
        case = ros.RuntimeRosGripperTest()
        case.setUp()
        self.addCleanup(case.doCleanups)
        return case

    def final_call(self, case, kind, body):
        replies = []
        case.runtime.handlers()[kind](body, lambda *reply: replies.append(reply), case.caller)
        def complete():
            case.runtime.poll()
            return bool(replies and replies[-1][0] in ("applied", "rejected"))
        self.assertTrue(wait_until(complete, 1), replies)
        return replies[-1]

    @staticmethod
    def correction_body(generation):
        return {"action": "start", "device_key": "gripper0", "generation": generation,
                "source": "sensor:a", "policy": "bounded_step", "anchor_position": 500,
                "force": 100, "max_close_delta": 16}

    def test_live_gateway_requires_approval_for_correction_start_and_keeps_stop_available(self):
        gateway = Gateway.__new__(Gateway)
        gateway._handlers = {"control/correction": None}
        gateway._desktop_mode, gateway._mcp_capabilities = "live", {"live"}
        self.assertTrue(gateway._mcp_action("control/correction", {"action": "start"})[0])
        self.assertFalse(gateway._mcp_action("control/correction", {"action": "stop"})[0])
        gateway._desktop_mode, gateway._mcp_capabilities = "mock", {"mock"}
        self.assertFalse(gateway._mcp_action("control/correction", {"action": "start"})[0])

    def test_core_requires_confirmation_and_a_target_binding_before_starting_live_correction(self):
        case = self.runtime_fixture()
        body = self.correction_body(case.claim())
        binding = case.runtime.mcp_action_binding("control/correction", body)
        for approved, selected in ((False, binding), (False, None), (True, None)):
            replies = []
            case.runtime.run_mcp_action("control/correction", body, approved, selected,
                lambda: self.fail("Unconfirmed correction was invoked"), lambda *reply: replies.append(reply))
            self.assertEqual(replies[0][0], "rejected")
            self.assertEqual(replies[0][2]["code"], "APPROVAL_REQUIRED")
        invoked = []
        case.runtime.run_mcp_action("control/correction", body, True, binding,
                                    lambda: invoked.append(True), lambda *reply: self.fail(str(reply)))
        self.assertEqual(invoked, [True])
        self.assertEqual(case.publisher.commands, [])

    def test_approval_is_bound_to_the_sensor_assignment_and_current_ros_generation(self):
        case = self.runtime_fixture()
        body = self.correction_body(case.claim())
        binding = case.runtime.mcp_action_binding("control/correction", body)
        workspace = copy.deepcopy(case.runtime.workspace)
        for change in (lambda: case.runtime.workspace["groups"][0].update(channels=[0]),
                       lambda: setattr(case.service, "_generation", 2)):
            change()
            replies = []
            case.runtime.run_mcp_action("control/correction", body, True, binding,
                lambda: self.fail("A changed approval target was invoked"), lambda *reply: replies.append(reply))
            self.assertEqual(replies[0][2]["code"], "APPROVAL_TARGET_CHANGED")
            case.runtime.workspace = copy.deepcopy(workspace)
        self.assertEqual(case.publisher.commands, [])

    def test_release_revokes_live_authorization_without_clearing_another_device(self):
        case = self.runtime_fixture()
        generation = case.claim()
        identity = (case.caller.caller_id, "gripper0")
        other = (case.caller.caller_id, "other")
        case.runtime._control_authorizations.add(other)
        self.assertIn(identity, case.runtime._control_authorizations)
        self.assertEqual(self.final_call(case, "control/request", {"action": "release", "generation": generation})[0], "applied")
        self.assertEqual(case.runtime._control_authorizations, {other})

    def test_expiry_and_sensor_invalidation_revoke_authorization_without_another_request(self):
        case = self.runtime_fixture()
        case.claim()
        case.clock.value += 6
        case.runtime.control.tick()
        self.assertEqual(case.runtime._control_authorizations, set())
        case.feedback()
        self.assertTrue(wait_until(lambda: not case.runtime.control._devices["gripper0"].adapter.inhibition_pending(), 1))
        generation = case.claim()
        started = self.final_call(case, "control/correction", self.correction_body(generation))
        self.assertEqual(started[0], "applied", started)
        self.assertIn((case.caller.caller_id, "gripper0"), case.runtime._control_authorizations)
        case.runtime.control.invalidate_source("sensor:a", "test source invalidation")
        self.assertEqual(case.runtime._control_authorizations, set())

    def test_failed_claim_does_not_authorize_a_second_caller(self):
        case = self.runtime_fixture()
        case.claim()
        other = Caller("gui", "second-operator", frozenset({"observe", "drive"}))
        self.assertEqual(case.call("control/request", {"action": "claim"}, other)[0], "rejected")
        self.assertEqual(case.runtime._control_authorizations, {(case.caller.caller_id, "gripper0")})
        self.assertEqual(case.publisher.commands, [])
