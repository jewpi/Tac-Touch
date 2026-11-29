"""Live-route and command barrier checks with no ROS imports or hardware."""
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace

from core.application.runtime import ApplicationRuntime
from core.ros2.config import validate_config
from core.ros2.gripper_control import CommandInbox, CommandSender
from core.ros2.service import RosService
from core.ros2.worker import arm_control_route


class ManagedRosBindingTest(unittest.TestCase):
    def node(self, names):
        services = {"/dobot_bringup_ros2/srv/" + name: ["dobot_msgs_v4/srv/" + name]
                    for name in ("MovJ", "GetAngle", "RobotMode", "Stop")}
        return SimpleNamespace(get_node_names_and_namespaces=lambda: names,
                               get_publishers_info_by_topic=lambda _: [SimpleNamespace(
                                   topic_type="sensor_msgs/msg/JointState", node_name="a", node_namespace="/")],
                               get_service_names_and_types_by_node=lambda *_: list(services.items()))

    def test_arm_requires_one_provider_with_move_state_and_stop_services(self):
        config = validate_config({})
        self.assertIsNone(arm_control_route(self.node([]), config))
        self.assertIsNone(arm_control_route(self.node([("b", "/")]), config))
        self.assertIsNone(arm_control_route(self.node([("a", "/"), ("a", "/")]), config))
        route = arm_control_route(self.node([("a", "/")]), config)
        self.assertEqual(route["namespace"], "/dobot_bringup_ros2/srv")

    def test_release_ack_discards_an_old_target_before_confirming(self):
        inbox, replies = CommandInbox(), []
        inbox.accept({"type": "gripper_command", "generation": 1, "command_id": "old"})
        inbox.accept({"type": "gripper_inhibit", "generation": 2}, send=lambda **msg: replies.append(msg))
        self.assertIsNone(inbox.pending)
        self.assertEqual(replies[-1], {"type": "gripper_inhibit_result", "generation": 2, "outcome": "inhibited"})
        self.assertTrue(replies[0]["not_published"])

    def test_sender_waits_for_matching_barrier_ack(self):
        from core.launcher.processes import wait_until
        sent = []
        sender = CommandSender(lambda message: sent.append(message) or True, lambda: None)
        self.addCleanup(sender.close)
        sender.inhibit(3)
        self.assertTrue(wait_until(lambda: bool(sent), 1))
        self.assertTrue(sender.snapshot()["inhibition_pending"])
        sender.acknowledge({"type": "gripper_inhibit_result", "generation": 2, "outcome": "inhibited"})
        self.assertTrue(sender.snapshot()["inhibition_pending"])
        sender.acknowledge({"type": "gripper_inhibit_result", "generation": 3, "outcome": "inhibited"})
        self.assertFalse(sender.snapshot()["inhibition_pending"])

    def test_service_observation_uses_control_key_and_is_lost_on_disconnect(self):
        with tempfile.TemporaryDirectory() as directory:
            service = RosService(Path(directory), lambda *_: None, "live")
            service._config = validate_config({"arm_driver": "disabled", "gripper_control": {"device_key": "gripper7"}})
            service._phase = "connected"
            service._graph = {"arm": False, "gripper": False, "gripper_service": True}
            service._message(0, {"type": "observation", "obs_seq": 1, "requested_mono_s": 1.,
                                 "received_mono_s": 1.01, "reading": {"schema_version": 1, "valid": True,
                                 "init_state": 1, "grip_state": 1, "actual_position": 500,
                                 "target_position": 500, "force_percent": 20}})
            source = service.observe("ag95")
            control = service.observe_control("gripper7")
            self.assertEqual(source["device_key"], "ag95")
            self.assertEqual(control["device_key"], "gripper7")
            self.assertEqual(source["obs_seq"], control["obs_seq"])
            self.assertEqual(source["link_gen"], control["link_gen"])
            self.assertIsNone(service.observe_control("ag95"))
            self.assertIsNone(service.observe("gripper7"))
            service._clear_feedback("disconnected")
            self.assertIsNone(service.observe("ag95"))
            self.assertIsNone(service.observe_control("gripper7"))

    def test_live_permission_cannot_be_granted_without_a_run_reservation(self):
        with tempfile.TemporaryDirectory() as directory:
            runtime = ApplicationRuntime(lambda *_: None, data_dir=Path(directory))
            try:
                with self.assertRaises(ValueError):
                    runtime.authorize_scenario("scenario:unknown", "gripper0")
                self.assertFalse(runtime._control_authorizations)
            finally:
                runtime.close()
