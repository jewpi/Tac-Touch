"""Remote review regressions using fake DDS endpoints, publishers and pipes."""
import copy
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from core.launcher.processes import wait_until
from core.ros2 import worker
from core.ros2.config import revision, validate_config
from core.ros2.gripper_control import CommandInbox, CommandSender, validate_control
from core.tests import test_gripper_ros_control as ros


def route():
    return {"node_name": "gripper_node", "node_namespace": "/",
            "command_gid": "01" * 24, "state_gid": "02" * 24}


class SenderOutcomeTest(unittest.TestCase):
    def command(self, **changes):
        return {"command_id": "one", "generation": 1, "position": 500, "force": 30,
                "expires_at": 10.2, **changes}

    def test_expiry_before_dispatch_is_a_rejection_and_transport_failure_is_uncertain(self):
        clock, sent = ros.Clock(), []
        sender = CommandSender(lambda message: sent.append(message) or True, lambda: None, clock=clock)
        self.addCleanup(sender.close)
        sender.submit(self.command(expires_at=9))
        self.assertTrue(wait_until(lambda: not sender.snapshot()["pending"], 1))
        self.assertIsNone(sender.snapshot()["fault"])
        self.assertTrue(sender.snapshot()["last"]["not_published"])
        self.assertEqual(sent, [])
        sender.submit(self.command(command_id="fresh"))
        self.assertTrue(wait_until(lambda: bool(sent), 1))
        sender.acknowledge({"type": "gripper_command_result", "command_id": "fresh", "generation": 1,
                            "outcome": "unconfirmed", "detail": "possibly published", "not_published": False})
        self.assertEqual(sender.snapshot()["fault"], "possibly published")

    def test_stop_does_not_hide_a_late_uncertain_publication(self):
        sent = []
        sender = CommandSender(lambda message: sent.append(message) or True, lambda: None, clock=ros.Clock())
        self.addCleanup(sender.close)
        sender.submit(self.command())
        self.assertTrue(wait_until(lambda: bool(sent), 1))
        sender.inhibit(2)
        self.assertTrue(wait_until(lambda: len(sent) == 2, 1))
        sender.acknowledge({"type": "gripper_command_result", "command_id": "one", "generation": 1,
                            "outcome": "unconfirmed", "detail": "late ambiguity", "not_published": False})
        sender.acknowledge({"type": "gripper_inhibit_result", "generation": 2, "outcome": "inhibited"})
        self.assertEqual(sender.snapshot()["fault"], "late ambiguity")
        self.assertFalse(sender.inhibition_complete(2))

    def test_a_new_target_stays_queued_until_the_worker_confirms_the_fence(self):
        clock, sent = ros.Clock(), []
        sender = CommandSender(lambda message: sent.append(message) or True, lambda: None, clock=clock)
        self.addCleanup(sender.close)
        sender.inhibit(2)
        self.assertTrue(wait_until(lambda: bool(sent), 1))
        sender.submit(self.command(generation=2))
        self.assertEqual([message["type"] for message in sent], ["gripper_inhibit"])
        clock.value += 1.1
        self.assertIn("inhibition acknowledgement", sender.snapshot()["fault"])

    def test_publisher_exception_never_claims_that_nothing_was_published(self):
        inbox, publisher, replies = CommandInbox(), ros.Publisher(), []
        def ambiguous(message):
            publisher.commands.append(message.data)
            raise OSError("failed after publication may have started")
        publisher.publish = ambiguous
        inbox.accept({"type": "gripper_command", **self.command()})
        inbox.publish(validate_control({"enabled": True}), ros.reading(), 10, publisher, SimpleNamespace,
                      lambda **reply: replies.append(reply), clock=ros.Clock())
        self.assertEqual(replies[0]["outcome"], "unconfirmed")
        self.assertFalse(replies[0]["not_published"])


class EndpointBindingTest(unittest.TestCase):
    def fixture(self):
        case = ros.RuntimeRosGripperTest()
        case.setUp()
        self.addCleanup(case.doCleanups)
        return case

    def node(self):
        config = validate_config({"arm_driver": "disabled"})
        endpoint = lambda gid: SimpleNamespace(node_name="gripper_node", node_namespace="/",
                                              topic_type=worker.GRIPPER_TYPE, endpoint_gid=bytes([gid]) * 24)
        state, target = endpoint(2), endpoint(1)
        values = {"state": state, "target": target, "provider": ("gripper_node", "/"), "foreign": []}
        node = SimpleNamespace(get_name=lambda: "app", get_namespace=lambda: "/",
            get_publishers_info_by_topic=lambda topic: ([values["state"]] if values["state"] else []) if topic == config["gripper_topic"] else values["foreign"],
            get_subscriptions_info_by_topic=lambda _: [values["target"]],
            get_service_names_and_types=lambda: [(config["gripper_service"], [worker.SERVICE_TYPE])],
            get_node_names_and_namespaces=lambda: [values["provider"]],
            get_service_names_and_types_by_node=lambda *args: [(config["gripper_service"], [worker.SERVICE_TYPE])])
        return config, node, values

    def test_state_service_and_command_consumer_must_identify_the_same_driver(self):
        config, node, values = self.node()
        self.assertEqual(worker.gripper_control_route(node, config), route())
        for name, namespace in (("other", "/"), ("gripper_node", "/other")):
            values["target"] = SimpleNamespace(node_name=name, node_namespace=namespace,
                topic_type=worker.GRIPPER_TYPE, endpoint_gid=b"3" * 24)
            self.assertIsNone(worker.gripper_control_route(node, config))
        _, node, values = self.node()
        values["provider"] = ("other", "/")
        self.assertIsNone(worker.gripper_control_route(node, config))

    def test_same_node_name_with_a_replaced_dds_endpoint_changes_binding(self):
        config, node, values = self.node()
        before = worker.gripper_control_route(node, config)
        values["target"].endpoint_gid = b"4" * 24
        after = worker.gripper_control_route(node, config)
        self.assertNotEqual(revision(before), revision(after))
        values["target"].endpoint_gid = bytes(24)
        self.assertIsNone(worker.gripper_control_route(node, config))

    def test_service_only_driver_does_not_require_a_state_publisher(self):
        config, node, values = self.node()
        values["state"] = None
        self.assertEqual(worker.gripper_control_route(node, config), {**route(), "state_gid": None})
        node.get_service_names_and_types = lambda: []
        self.assertIsNone(worker.gripper_control_route(node, config))

    def test_disappearing_or_duplicate_node_identity_cannot_authorize_control(self):
        config, node, values = self.node()
        node.get_node_names_and_namespaces = lambda: [("gripper_node", "/")] * 2
        self.assertIsNone(worker.gripper_control_route(node, config))
        node.get_node_names_and_namespaces = lambda: [("gripper_node", "/")]
        class Disappeared(Exception):
            pass
        def disappeared(*args):
            raise Disappeared()
        node.get_service_names_and_types_by_node = disappeared
        self.assertIsNone(worker.gripper_control_route(node, config))

    def test_replaced_endpoint_is_rejected_at_the_last_publication_check(self):
        inbox, publisher, replies = CommandInbox(), ros.Publisher(), []
        inbox.accept({"type": "gripper_command", "command_id": "old-route", "generation": 1,
                      "position": 500, "force": 30, "expires_at": 10.2, "route_id": "old"})
        inbox.publish(validate_control({"enabled": True}), ros.reading(), 10, publisher, SimpleNamespace,
                      lambda **reply: replies.append(reply), clock=ros.Clock(), route_matches=lambda value: value == "current")
        self.assertEqual(publisher.commands, [])
        self.assertEqual(replies[0]["outcome"], "rejected")
        self.assertTrue(replies[0]["not_published"])

    def test_route_change_discards_old_feedback_and_still_allows_worker_fencing(self):
        case = self.fixture()
        previous = case.service.gripper_control_binding()
        sender = case.runtime.control._devices["gripper0"].adapter.sender
        changed = {**route(), "command_gid": "03" * 24}
        case.service._message(1, {"type": "gripper_route", "binding": changed})
        current = case.service.gripper_control_binding()
        self.assertNotEqual(previous, current)
        self.assertFalse(case.service.gripper_control_state(current)["available"])
        self.assertIsNone(case.service.observe_control("gripper0"))
        sender.inhibit(9)
        self.assertTrue(wait_until(lambda: sender.snapshot()["inhibited_generation"] == 9, 1))
        case.feedback()
        self.assertTrue(case.service.gripper_control_state(current)["available"])

    def test_known_prepublication_rejection_allows_an_explicit_new_request(self):
        case = self.fixture()
        generation = case.claim()
        case.publisher.count = 2
        case.call("control/request", {"action": "move", "device_key": "gripper0", "generation": generation,
                                      "position": 500, "force": 30, "command_id": "ambiguous-subscribers"})
        self.assertTrue(wait_until(lambda: (case.runtime.control.status("gripper0")["publication"] or {}).get("outcome") == "rejected", 1))
        state = case.runtime.control.status("gripper0")
        self.assertIsNone(state["fault"])
        self.assertIsNone(state["target"])
        self.assertTrue(state["publication"]["not_published"])
        case.publisher.count = 1
        result = case.call("control/request", {"action": "move", "device_key": "gripper0", "generation": generation,
                                               "position": 500, "force": 30, "command_id": "operator-new-request"})
        self.assertEqual(result[0], "applied")
        self.assertTrue(wait_until(lambda: case.publisher.commands == ["500,30"], 1))

    def test_delayed_feedback_recovers_without_restarting_or_republishing_a_target(self):
        case = self.fixture()
        generation = case.claim()
        case.clock.value += 2
        case.runtime.control.tick()
        state = case.runtime.control.status("gripper0")
        self.assertIsNone(state["fault"])
        self.assertIsNone(state["owner"])
        case.feedback()
        case.runtime.poll()
        self.assertTrue(wait_until(lambda: case.call("control/request", {"action": "claim"})[0] == "applied", 1))
        self.assertGreater(case.runtime.control.status("gripper0")["generation"], generation)
        self.assertEqual(case.publisher.commands, [])
        self.assertEqual(case.service._generation, 1)

    def test_topic_samples_from_an_old_publisher_gid_do_not_refresh_feedback(self):
        feedback = worker.Feedback(SimpleNamespace(create_client=lambda *args: None), None, validate_config({}))
        feedback.set_graph({"arm": False, "gripper": True, "gripper_service": False})
        feedback.set_control_route(route())
        message = SimpleNamespace(data='{"schema_version":1,"valid":true,"init_state":1,"grip_state":1,"actual_position":500,"target_position":500,"force_percent":20,"sample_stamp":{"sec":10,"nanosec":1}}')
        feedback.gripper(message, SimpleNamespace(publisher_gid=bytes([3]) * 24))
        self.assertNotIn("gripper", feedback.received)
        feedback.gripper(message, SimpleNamespace(publisher_gid=bytes([2]) * 24))
        self.assertIn("gripper", feedback.received)
