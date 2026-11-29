"""Exercise ROS configuration and process ownership without ROS or hardware."""

import json
import os
import queue
import tempfile
import threading
import unittest
from contextlib import ExitStack
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

from core.launcher.processes import ProcessError
from core.ros2 import config
from core.ros2.models import arm_payload, invalid_payload, joint_state_payload
from core.ros2.service import RosService
from core.ros2.worker import driver_plan, graph_snapshot, guard_known_drivers, prepare_drivers


GRAPH = {"arm": True, "gripper": False, "gripper_service": True}
PORT = "/dev/serial/by-id/gripper-fixture"


class FakeChild:
    def __init__(self, owner, receive):
        self.owner, self.receive, self.active = owner, receive, True
        self.returncode = 0

    def send(self, obj):
        self.owner.requests.append(obj)
        owned = [obj["targets"][-1]] if obj["action"] in ("start", "start_discovered") else []
        self.receive(self, {"type": "ready", "graph": self.owner.graph, "owned": owned,
                            "discovery": self.owner.discovery if obj["action"] == "check" else None})
        return True

    def alive(self):
        return self.active


class FakeSupervisor:
    def __init__(self):
        self.requests = []
        self.graph = GRAPH
        self.discovery = None
        self.child = None
        self.stopped = threading.Event()

    def start(self, name, argv, cwd, env, receive):
        if self.child is not None:
            raise AssertionError("Second worker started before old worker was stopped")
        self.child = FakeChild(self, receive)
        return self.child

    def stop(self, name, timeout):
        self.child.active = False
        self.child = None
        self.stopped.set()
        return True


class RosConfigTest(unittest.TestCase):
    def test_profile_rejects_shell_text_unstable_ports_and_bad_domains(self):
        for invalid in (
            {"distro": "rolling"}, {"domain_id": True}, {"domain_id": 233},
            {"workspace": "relative"}, {"workspace": "/a\ncommand"},
            {"arm_topic": "/arm; command"}, {"rmw": "rmw_a; command"},
            {"gripper_port": "/dev/ttyUSB0"}, {"robot_ip": "127.0.0.1"},
        ):
            with self.subTest(invalid=invalid), self.assertRaises(ValueError):
                config.validate_config(invalid)

    def test_custom_launch_arguments_require_safe_named_values_and_selected_serial_token(self):
        launch = {"package": "vendor_robot", "entry": "robot.launch.py",
                  "arguments": {"namespace": "/cell_a", "port": "$SERIAL_PORT"}}
        selected = config.validate_config({"arm_driver": "disabled", "gripper_driver": "custom",
                                           "gripper_port": PORT, "gripper_launch": launch})
        self.assertEqual(selected["gripper_launch"], launch)
        self.assertIsNone(selected["arm_id"])
        self.assertEqual(selected["gripper_id"], "gripper")
        for change in (
            {"gripper_id": "AG95"},
            {"gripper_port": ""},
            {"gripper_launch": {**launch, "package": "../../robot"}},
            {"gripper_launch": {**launch, "entry": "../robot.launch.py"}},
            {"gripper_launch": {**launch, "arguments": {"port": "/dev/ttyUSB0"}}},
            {"gripper_launch": {**launch, "arguments": {"-bad": "argument"}}},
            {"gripper_launch": {**launch, "arguments": {"command": "a; b"}}},
            {"arm_driver": "custom", "arm_launch": launch},
        ):
            with self.subTest(change=change), self.assertRaises(ValueError):
                config.validate_config({**selected, **change})

    def test_ros_environment_is_child_only_and_checks_overlay_trust(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            underlay = root / "opt" / "jazzy" / "setup.bash"
            overlay = root / "vendor ws" / "install" / "setup.bash"
            for path in (underlay, overlay):
                path.parent.mkdir(parents=True)
                path.touch()
                path.chmod(0o644)
                path.parent.chmod(0o755)
                path.parents[1].chmod(0o755)
            selected = config.validate_config({"distro": "jazzy", "workspace": str(overlay.parents[1]),
                                               "domain_id": 31, "discovery": "localhost"})
            with patch.object(config, "ROS_ROOT", root / "opt"), patch.dict(os.environ, {
                "ROS_DISTRO": "humble", "ROS_LOCALHOST_ONLY": "0", "VIRTUAL_ENV": "ignored",
                "PYTHONPATH": "ignored", "TACTILE_GUI_TOKEN": "synthetic-test-value",
            }, clear=True):
                argv, env = config.worker_command(selected)
                self.assertEqual(argv[6:9], [str(underlay), str(overlay), "jazzy"])
                self.assertEqual(env["ROS_AUTOMATIC_DISCOVERY_RANGE"], "LOCALHOST")
                self.assertEqual(env["ROS_DOMAIN_ID"], "31")
                self.assertEqual(set(env), {"ROS_AUTOMATIC_DISCOVERY_RANGE", "ROS_DOMAIN_ID", "PATH"})
                overlay.chmod(0o666)
                with self.assertRaises(ValueError):
                    config.worker_command(selected)


class RosServiceTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.data_dir = Path(temporary.name)
        self.sup = FakeSupervisor()
        self.now = 0
        self.events = []
        self.sensor_ports = []
        self.service = RosService(self.data_dir, lambda *obj: self.events.append(obj), "live",
            command=lambda _: (["synthetic"], {}), supervisor=self.sup, clock=lambda: self.now,
            sensor_ports=lambda: self.sensor_ports)
        self.addCleanup(self.service.close)

    def ask(self, action, **body):
        answers = queue.Queue()
        self.service.request({"action": action, **body}, lambda *answer: answers.put(answer))
        answer = answers.get(timeout=2)
        if answer[0] == "accepted":
            answer = answers.get(timeout=2)
        return answer

    def test_mcp_disconnect_checks_binding_and_current_ownership(self):
        self.assertEqual(self.ask("save", config={"domain_id": 25})[0], "applied")
        before = self.service.mcp_disconnect_binding()
        self.assertEqual(self.ask("save", config={"domain_id": 26})[0], "applied")
        answers = []
        invoke = lambda: self.fail("unapproved disconnect dispatched")
        reply = lambda *response: answers.append(response)
        self.service.run_mcp_disconnect(True, before, invoke, reply)
        self.assertEqual(answers.pop()[2]["code"], "APPROVAL_TARGET_CHANGED")
        with patch.object(self.service, "_owned", {"gripper"}):
            self.service.run_mcp_disconnect(False, None, invoke, reply)
        self.assertEqual(answers.pop()[2]["code"], "APPROVAL_REQUIRED")

    def test_disconnect_observer_leaves_external_drivers_and_rejects_options(self):
        self.assertEqual(self.ask("save", config={})[0], "applied")
        self.assertEqual(self.ask("connect")[2]["arm"]["ownership"], "external")
        child = self.sup.child
        self.assertEqual(self.ask("disconnect_observer", force=True)[0], "rejected")
        self.assertTrue(child.alive())
        self.assertEqual(self.ask("disconnect_observer")[2]["phase"], "disconnected")
        self.assertFalse(child.alive())
        self.assertEqual(self.ask("disconnect_observer")[2]["phase"], "disconnected")

    def test_disconnect_observer_refuses_owned_or_unsettled_connections(self):
        saved = self.ask("save", config={})[2]
        self.assertEqual(self.ask("start", confirm=True, confirm_idle=True,
                                  config_revision=saved["config_revision"])[2]["gripper"]["ownership"], "app")
        child = self.sup.child
        self.assertEqual(self.ask("disconnect_observer")[0], "rejected")
        self.assertTrue(child.alive())
        self.assertEqual(self.ask("disconnect")[2]["phase"], "disconnected")
        self.assertEqual(self.ask("connect")[2]["phase"], "connected")
        child = self.sup.child
        with patch.object(self.service, "_phase", "error"):
            self.assertEqual(self.ask("disconnect_observer")[0], "rejected")
        self.assertTrue(child.alive())

    def test_observer_stays_connected_without_drivers_and_distinguishes_stale_feedback(self):
        self.sup.graph = {key: False for key in GRAPH}
        self.assertEqual(self.ask("save", config={})[0], "applied")
        status = self.ask("connect")[2]
        self.assertEqual(status["phase"], "connected")
        for role in ("arm", "gripper"):
            self.assertEqual(status[role]["state"], "unavailable")
            self.assertEqual(status[role]["ownership"], "none")

        child = self.sup.child
        child.receive(child, {"type": "graph", "graph": GRAPH, "owned": []})
        self.assertEqual(self.ask("status")[2]["arm"]["state"], "waiting")
        self.assertEqual(self.ask("status")[2]["gripper"]["ownership"], "external")
        child.receive(child, {"type": "feedback", "channel": "arm", "payload": arm_payload(
            [f"joint{i}" for i in range(1, 7)], [0] * 6, {"sec": 1, "nanosec": 0})})
        self.assertEqual(self.ask("status")[2]["arm"]["state"], "receiving")

        self.now += 2
        self.service.poll()
        status = self.ask("status")[2]
        self.assertEqual(status["phase"], "connected")
        self.assertEqual(status["arm"]["state"], "stale")
        self.assertEqual(status["arm"]["ownership"], "external")
        self.assertEqual([body["action"] for body in self.sup.requests], ["connect"])

    def test_operator_can_start_selected_driver_from_observation_without_a_source(self):
        self.sup.graph = {key: False for key in GRAPH}
        revision = self.ask("save", config={})[2]["config_revision"]
        status = self.ask("connect")[2]
        self.assertEqual(status["gripper"]["ownership"], "none")
        observer = self.sup.child

        self.assertEqual(self.ask("start", config_revision=revision, targets=["gripper"])[0], "rejected")
        self.assertTrue(observer.alive())
        self.assertEqual([request["action"] for request in self.sup.requests], ["connect"])

        self.sup.graph = GRAPH
        result = self.ask("start", confirm=True, confirm_idle=True, config_revision=revision, targets=["gripper"])
        self.assertEqual(result[0], "applied")
        self.assertEqual(result[2]["gripper"]["ownership"], "app")
        self.assertFalse(observer.alive())
        self.assertEqual([request["action"] for request in self.sup.requests], ["connect", "start"])
        self.assertEqual(self.sup.requests[-1]["targets"], ["gripper"])

    def test_discover_scans_idle_with_saved_revision_and_keeps_active_observer(self):
        result = self.ask("discover", config_revision=None)[2]
        self.assertEqual((result["source"], result["arm"]["status"]), ("unknown", "unknown"))
        self.assertEqual(self.sup.requests, [])
        revision = self.ask("save", config={})[2]["config_revision"]
        self.assertEqual(self.ask("discover", config_revision="obsolete")[0], "rejected")
        self.assertEqual(self.sup.requests, [])

        self.sup.graph = {"arm": True, "gripper": False, "gripper_service": False}
        result = self.ask("discover", config_revision=revision)[2]
        self.assertEqual((result["source"], result["arm"]["status"], result["gripper"]["status"]),
                         ("scan", "external", "missing"))
        self.assertEqual(result["config_revision"], revision)
        self.assertNotIn("config", result)
        self.assertIsNone(self.sup.child)
        self.assertEqual([request["action"] for request in self.sup.requests], ["check"])

        self.assertEqual(self.ask("connect")[0], "applied")
        observer = self.sup.child
        result = self.ask("discover", config_revision=revision)[2]
        self.assertEqual((result["source"], result["gripper"]["status"]), ("observer", "missing"))
        self.assertIs(self.sup.child, observer)
        self.assertEqual([request["action"] for request in self.sup.requests], ["check", "connect"])

    def test_observe_discovered_requires_selected_source_and_reuses_the_observer(self):
        revision = self.ask("save", config={"arm_driver": "custom", "gripper_driver": "disabled"})[2]["config_revision"]
        self.sup.graph = {"arm": True, "gripper": False, "gripper_service": False}
        result = self.ask("discover", config_revision=revision)[2]
        self.assertEqual((result["arm"]["status"], result["gripper"]["status"]), ("external", "disabled"))
        self.assertEqual(self.ask("observe_discovered", config_revision=revision, target="gripper")[0], "rejected")
        self.assertEqual(self.ask("observe_discovered", config_revision="obsolete", target="arm")[0], "rejected")
        status = self.ask("observe_discovered", config_revision=revision, target="arm")[2]
        self.assertEqual((status["phase"], status["arm"]["ownership"]), ("connected", "external"))
        observer = self.sup.child
        self.assertEqual(self.ask("observe_discovered", config_revision=revision, target="arm")[0], "applied")
        self.assertIs(self.sup.child, observer)
        self.assertEqual([request["action"] for request in self.sup.requests], ["check", "observe_discovered"])
        self.assertEqual(self.sup.requests[-1]["targets"], ["arm"])

    def test_uncertain_service_is_unknown_without_blocking_other_observed_roles(self):
        revision = self.ask("save", config={})[2]["config_revision"]
        self.assertEqual(self.ask("connect")[0], "applied")
        observer = self.sup.child
        observer.receive(observer, {"type": "graph", "graph": {
            **GRAPH, "gripper_service": False, "gripper_service_unknown": True}, "owned": []})
        result = self.ask("discover", config_revision=revision)[2]
        self.assertEqual((result["arm"]["status"], result["gripper"]["status"]), ("external", "unknown"))
        self.assertTrue(self.ask("status")[2]["gripper"]["endpoint_unknown"])
        self.assertEqual(self.ask("observe_discovered", config_revision=revision, target="gripper")[0], "rejected")
        self.assertEqual(self.ask("start_discovered", config_revision=revision, target="gripper",
                                  confirm=True, confirm_idle=True)[0], "rejected")
        self.assertIs(self.sup.child, observer)

    def test_failed_discovery_is_unknown_and_cannot_authorize_start(self):
        revision = self.ask("save", config={})[2]["config_revision"]
        with patch.object(self.sup, "start", side_effect=ProcessError("synthetic failure")):
            status, _, result = self.ask("discover", config_revision=revision)
        self.assertEqual((status, result["source"], result["gripper"]["status"]),
                         ("applied", "unknown", "unknown"))
        self.assertEqual(self.ask("start_discovered", target="gripper", config_revision=revision,
                                  confirm=True, confirm_idle=True)[0], "rejected")
        self.assertEqual(self.sup.requests, [])

    def test_discovered_start_rechecks_target_and_preserves_app_owned_drivers(self):
        revision = self.ask("save", config={})[2]["config_revision"]
        absent_gripper = {"arm": True, "gripper": False, "gripper_service": False}
        self.sup.graph = absent_gripper
        self.assertEqual(self.ask("connect")[0], "applied")
        observer = self.sup.child
        args = {"target": "gripper", "config_revision": revision, "confirm": True, "confirm_idle": True}
        body = {"action": "start_discovered", **args}
        with self.assertRaisesRegex(ValueError, "no observed"):
            self.service.mcp_discovered_start_binding({**body, "target": "arm"})
        self.assertEqual(self.ask("start_discovered", **{**args, "config_revision": "changed"})[0], "rejected")
        binding = self.service.mcp_discovered_start_binding(body)

        answers = []
        invoke = lambda: self.fail("changed target reached ROS startup")
        reply = lambda *response: answers.append(response)
        self.service.run_mcp_discovered_start(body, False, binding, invoke, reply)
        self.assertEqual(answers.pop()[2]["code"], "APPROVAL_REQUIRED")
        observer.receive(observer, {"type": "graph", "graph": GRAPH, "owned": []})
        self.service.run_mcp_discovered_start(body, True, binding, invoke, reply)
        self.assertEqual(answers.pop()[2]["code"], "APPROVAL_TARGET_CHANGED")
        self.assertIs(self.sup.child, observer)
        self.assertEqual([request["action"] for request in self.sup.requests], ["connect"])

        observer.receive(observer, {"type": "graph", "graph": absent_gripper, "owned": []})
        self.sup.graph = GRAPH
        status, _, result = self.ask("start_discovered", **args)
        self.assertEqual((status, result["gripper"]["ownership"]), ("applied", "app"))
        self.assertEqual((self.sup.requests[-1]["action"], self.sup.requests[-1]["targets"]),
                         ("start_discovered", ["gripper"]))
        child = self.sup.child
        child.receive(child, {"type": "graph", "graph": {**GRAPH, "arm": False}, "owned": ["gripper"]})
        result = self.ask("discover", config_revision=revision)[2]
        self.assertEqual((result["arm"]["status"], result["gripper"]["status"]), ("missing", "app"))
        self.assertEqual(self.ask("start_discovered", **{**args, "target": "arm"})[0], "rejected")
        self.assertIs(self.sup.child, child)

    def test_save_check_connect_disconnect_and_stale_state(self):
        self.assertIsNone(self.ask("status")[2]["config"])
        self.assertEqual(self.ask("save", config={"domain_id": 25})[0], "applied")
        self.assertEqual(json.loads((self.data_dir / "ros.json").read_text())["domain_id"], 25)
        self.assertEqual(self.ask("connect", config_revision="obsolete")[0], "rejected")
        self.assertEqual(self.sup.requests, [])
        self.assertEqual(self.ask("check")[2]["phase"], "disconnected")
        self.assertIsNone(self.sup.child)
        status = self.ask("connect")[2]
        self.assertEqual(status["phase"], "connected")
        self.assertEqual(status["arm"]["ownership"], "external")
        self.assertEqual([body["action"] for body in self.sup.requests], ["check", "connect"])

        child = self.sup.child
        arm_sample = {"type": "feedback", "channel": "arm",
                      "payload": arm_payload([f"joint{i}" for i in range(1, 7)],
                                             [0] * 6, {"sec": 1, "nanosec": 0})}
        child.receive(child, arm_sample)
        self.service.poll()
        self.assertEqual(self.ask("status")[2]["arm"]["state"], "receiving")
        event = next(payload for topic, _, payload in self.events if topic == "ros/state")
        self.assertNotIn("config", event)
        self.assertNotIn("config_revision", event)
        self.assertNotIn("discovery", event)
        self.now += 2
        self.service.poll()
        self.assertEqual(self.ask("status")[2]["arm"]["state"], "stale")
        self.assertEqual(self.events[-1][:2], ("robot/state", "robot:nova2"))
        self.assertFalse(self.events[-1][2]["valid"])
        child.receive(child, {"type": "graph", "graph": {**GRAPH, "arm": False}, "owned": []})
        child.receive(child, arm_sample)
        self.service.poll()
        self.assertEqual(self.ask("status")[2]["arm"]["state"], "unavailable")
        self.assertFalse(self.events[-1][2]["valid"])
        self.assertEqual(self.ask("disconnect")[2]["phase"], "disconnected")
        self.assertFalse(child.alive())
        child.receive(child, {"type": "error", "detail": "obsolete message"})
        self.service.poll()
        self.assertEqual(self.ask("status")[2]["phase"], "disconnected")

    def test_start_requires_fresh_confirmation_and_excludes_sensor_port_alias(self):
        saved = self.ask("save", config={"gripper_port": PORT})[2]
        expected = saved["config_revision"]
        for body in ({}, {"confirm": True, "confirm_idle": False, "config_revision": expected},
                     {"confirm": True, "confirm_idle": True, "config_revision": "old"}):
            self.assertEqual(self.ask("start", **body)[0], "rejected")
        self.assertEqual(self.sup.requests, [])
        confirmation = {"confirm": True, "confirm_idle": True, "config_revision": expected}
        ports = {PORT: 9, "/dev/ttyUSB0": 9, "/dev/ttyUSB1": 10}
        with patch("core.ros2.service.port_identity", side_effect=ports.get):
            self.sensor_ports.append("/dev/ttyUSB0")
            self.assertEqual(self.ask("start", **confirmation)[0], "rejected")
            self.assertEqual(self.sup.requests, [])
            self.sensor_ports.clear()
            status = self.ask("start", **confirmation)[2]
            self.assertEqual(status["gripper"]["ownership"], "app")
            self.assertEqual(self.sup.requests[-1]["port_identity"], 9)
            self.assertTrue(self.service.port_reserved("/dev/ttyUSB0"))
            self.assertFalse(self.service.port_reserved("/dev/ttyUSB1"))
            self.ask("disconnect")
            self.assertFalse(self.service.port_reserved("/dev/ttyUSB0"))

    def test_legacy_saved_profile_keeps_preset_sources(self):
        (self.data_dir / "ros.json").write_text('{"domain_id": 23}', encoding="utf-8")
        restored = RosService(self.data_dir, Mock(), "live", supervisor=self.sup)
        profile = restored.snapshot()["config"]
        self.assertEqual((profile["arm_driver"], profile["arm_id"]), ("nova2", "nova2"))
        self.assertEqual((profile["gripper_driver"], profile["gripper_id"]), ("ag95", "ag95"))
        self.assertEqual(profile["domain_id"], 23)
        self.assertEqual(self.sup.requests, [])

    def test_discovery_and_generic_routing_replace_old_source_on_profile_change(self):
        self.ask("save", config={})
        self.ask("connect")
        child = self.sup.child
        child.receive(child, {"type": "feedback", "channel": "arm",
            "payload": arm_payload([f"joint{i}" for i in range(1, 7)], [0] * 6, {"sec": 1, "nanosec": 0})})
        self.service.poll()
        self.assertTrue(next(payload["valid"] for _, source, payload in self.events if source == "robot:nova2"))
        self.ask("disconnect")
        self.events.clear()
        self.ask("save", config={"arm_driver": "custom", "arm_id": "robot-a", "gripper_driver": "disabled"})
        self.service.poll()
        self.assertFalse(next(payload["valid"] for _, source, payload in self.events if source == "robot:nova2"))
        self.assertIsNone(self.ask("status")[2]["discovery"])

        discovery = {"arm_topics": ["/generic/joints"], "gripper_joint_topics": ["/generic/joints"],
                     "gripper_topics": [], "gripper_services": [],
                     "launch_files": [{"package": "vendor_robot", "entry": "robot.launch.py"}]}
        self.sup.discovery = discovery
        self.assertEqual(self.ask("check")[2]["discovery"], discovery)
        self.assertEqual(self.ask("connect")[2]["discovery"], discovery)
        self.assertEqual(self.sup.requests[-1]["targets"], ["arm"])
        child = self.sup.child
        for device in ("wrong-id", "robot-a"):
            child.receive(child, {"type": "feedback", "channel": "arm", "payload":
                joint_state_payload(["extension"], [0.01], {"sec": 2, "nanosec": 0}, device)})
        self.events.clear()
        self.service.poll()
        self.assertEqual(self.ask("status")[2]["arm"]["state"], "receiving")
        self.assertTrue(any(source == "robot:robot-a" and payload["joint_positions"] == {"extension": 0.01}
                            for _, source, payload in self.events))
        self.assertFalse(any(source == "robot:wrong-id" for _, source, _ in self.events))
        self.ask("disconnect")
        disabled = {"arm_driver": "disabled", "gripper_driver": "disabled", "arm_topic": "", "gripper_topic": ""}
        self.assertEqual(self.ask("save", config=disabled)[2]["discovery"], discovery)
        self.assertIsNone(self.ask("save", config={**disabled, "domain_id": 8})[2]["discovery"])
        self.assertEqual(self.ask("connect")[0], "rejected")
        self.assertEqual(self.ask("check")[0], "applied")
        self.assertEqual(self.sup.requests[-1]["targets"], [])

    def test_target_subset_and_external_gripper_port_reservation(self):
        profile = self.ask("save", config={"gripper_port": PORT})[2]
        confirmation = {"confirm": True, "confirm_idle": True, "config_revision": profile["config_revision"]}
        with patch("core.ros2.service.port_identity", side_effect={PORT: 9, "/dev/ttyUSB0": 9}.get):
            self.assertEqual(self.ask("connect")[2]["gripper"]["ownership"], "external")
            self.assertTrue(self.service.port_reserved("/dev/ttyUSB0"))
            for targets in (None, [], ["arm", "arm"], ["unknown"]):
                self.assertEqual(self.ask("start", targets=targets, **confirmation)[0], "rejected")
            self.assertEqual(self.ask("start", targets=["arm"], **confirmation)[2]["arm"]["ownership"], "app")
            self.assertEqual(self.sup.requests[-1]["targets"], ["arm"])
            self.assertEqual(self.ask("start", targets=["gripper"], **confirmation)[0], "rejected")
            self.assertEqual(self.ask("disconnect")[0], "applied")
            self.assertFalse(self.service.port_reserved("/dev/ttyUSB0"))

    def test_mock_and_replay_reject_every_mutation(self):
        for mode in ("mock", "replay"):
            service = RosService(self.data_dir, Mock(), mode, supervisor=self.sup, command=Mock())
            with self.subTest(mode=mode):
                self.assertEqual(service.snapshot()["phase"], "disabled")
                for action in ("save", "check", "connect", "start", "disconnect"):
                    reply = Mock()
                    service.request({"action": action}, reply)
                    self.assertEqual(reply.call_args.args[0], "rejected")
        self.assertEqual(self.sup.requests, [])

    @staticmethod
    def observation(seq, at, grip_state=2, position=480):
        return {"type": "observation", "obs_seq": seq, "requested_mono_s": at, "received_mono_s": at + 0.02,
                "reading": {"schema_version": 1, "valid": True, "init_state": 1, "grip_state": grip_state,
                            "actual_position": position, "target_position": 500, "force_percent": 20,
                            "sample_stamp": {"sec": 1, "nanosec": 0}}}

    def test_service_observations_feed_handover_evidence_and_expire_on_link_change(self):
        from core.application import grasp_observation as evidence

        self.assertEqual(self.ask("save", config={})[0], "applied")
        self.assertEqual(self.ask("connect")[2]["phase"], "connected")
        child = self.sup.child
        self.assertIsNone(self.service.observe("ag95"))

        # 100ms candidate cadence: moving, then three HOLDING replies confirm a grasp (-329).
        watch = evidence.GraspWatch(0.0, 0, 1000)
        anchor = None
        for seq, at, state in ((1, 0.05, 0), (2, 0.15, 2), (3, 0.25, 2), (4, 0.35, 2)):
            child.receive(child, self.observation(seq, at, state))
            raw = self.service.observe("ag95")
            self.assertIsNone(self.service.observe("other"))
            anchor = watch.feed(evidence.normalize("ag95", raw), at + 0.03) or anchor
        self.assertEqual(anchor, 480)
        link = raw["link_gen"]

        # A failed or timed-out query (invalid feedback) leaves no observation to reuse.
        child.receive(child, {"type": "feedback", "channel": "gripper",
                              "payload": invalid_payload("ag95", "Gripper state query timed out", device_id="ag95")})
        self.assertIsNone(self.service.observe("ag95"))

        # Losing the state service starts a new link; earlier observations no longer count.
        child.receive(child, self.observation(5, 0.45))
        child.receive(child, {"type": "graph", "graph": {**GRAPH, "gripper_service": False}, "owned": []})
        self.assertIsNone(self.service.observe("ag95"))
        child.receive(child, {"type": "graph", "graph": GRAPH, "owned": []})
        child.receive(child, self.observation(1, 0.55))
        self.assertGreater(self.service.observe("ag95")["link_gen"], link)

        self.assertEqual(self.ask("disconnect")[2]["phase"], "disconnected")
        self.assertIsNone(self.service.observe("ag95"))

    def test_unexpected_worker_exit_invalidates_feedback_and_reaps_process(self):
        self.ask("save", config={})
        self.ask("connect")
        self.sup.child.active = False
        self.service.poll()
        self.assertEqual(self.ask("status")[2]["phase"], "error")
        self.assertTrue(self.sup.stopped.wait(2))
        self.assertEqual(self.ask("status")[2]["gripper"]["state"], "unavailable")

    def test_close_reports_failed_driver_cleanup_even_after_worker_exits(self):
        self.ask("save", config={})
        self.ask("connect")
        self.sup.child.returncode = config.DRIVER_STOP_FAILED
        with self.assertRaisesRegex(ProcessError, "ROS shutdown"):
            self.service.close()
        self.assertTrue(self.sup.stopped.is_set())

    def test_disconnect_waits_for_in_progress_worker_cleanup(self):
        self.ask("save", config={})
        self.ask("connect")
        self.sup.child.active = False
        allow, answers = threading.Event(), queue.Queue()
        stop = self.sup.stop

        def delayed_stop(*args):
            if not allow.wait(2):
                raise AssertionError("Test did not release cleanup")
            return stop(*args)

        with patch.object(self.sup, "stop", side_effect=delayed_stop):
            self.service.poll()
            try:
                self.service.request({"action": "disconnect"}, lambda *answer: answers.put(answer))
                self.assertEqual(answers.get(timeout=2)[0], "accepted")
            finally:
                allow.set()
            status, _, state = answers.get(timeout=2)
            self.assertEqual((status, state["phase"]), ("applied", "disconnected"))


class WorkerSafetyTest(unittest.TestCase):
    def test_graph_requires_unique_correctly_typed_endpoints(self):
        node = Mock()
        node.get_publishers_info_by_topic.side_effect = lambda name: (
            [SimpleNamespace(topic_type="sensor_msgs/msg/JointState")] if name == "/joint_states_robot" else [])
        service = ("/gripper_get_state", ["std_srvs/srv/Trigger"])
        node.get_service_names_and_types.return_value = [service]
        node.get_node_names_and_namespaces.return_value = [("one", "/")]
        node.get_service_names_and_types_by_node.return_value = [service]
        self.assertEqual(graph_snapshot(node, config.DEFAULTS), GRAPH)
        self.assertEqual(driver_plan(GRAPH), [])
        self.assertEqual(driver_plan({"arm": False, "gripper": True, "gripper_service": False}), ["arm"])
        node.get_node_names_and_namespaces.return_value = [("one", "/"), ("two", "/")]
        with self.assertRaisesRegex(ValueError, "unique"):
            graph_snapshot(node, config.DEFAULTS)
        node.get_publishers_info_by_topic.side_effect = None
        node.get_publishers_info_by_topic.return_value = [SimpleNamespace(topic_type="std_msgs/msg/String")]
        with self.assertRaisesRegex(ValueError, "type"):
            graph_snapshot(node, config.DEFAULTS)

    def test_discovered_driver_plan_rejects_an_existing_selected_endpoint(self):
        self.assertEqual(driver_plan(GRAPH, targets=["arm"]), [])
        with self.assertRaisesRegex(ValueError, "endpoint is present"):
            driver_plan(GRAPH, targets=["arm"], require_missing=True)
        with self.assertRaisesRegex(ValueError, "endpoint is present"):
            driver_plan(GRAPH, targets=["gripper"], require_missing=True)
        self.assertEqual(driver_plan({**GRAPH, "arm": False}, targets=["arm"], require_missing=True), ["arm"])

    def test_disappearing_service_is_unavailable_during_observation(self):
        class Gone(Exception):
            pass

        node = Mock()
        node.get_publishers_info_by_topic.return_value = []
        node.get_service_names_and_types.return_value = [("/gripper_get_state", ["std_srvs/srv/Trigger"])]
        node.get_node_names_and_namespaces.return_value = [("removed", "/")]
        node.get_service_names_and_types_by_node.side_effect = Gone
        result = graph_snapshot(node, config.DEFAULTS, missing_node_errors=Gone, observing=True)
        self.assertFalse(result["gripper_service"])
        self.assertTrue(result["gripper_service_unknown"])
        with self.assertRaisesRegex(ValueError, "unique"):
            graph_snapshot(node, config.DEFAULTS, missing_node_errors=Gone)

    def test_known_unmapped_vendor_driver_and_swapped_port_abort_preflight(self):
        node = Mock()
        node.get_node_names_and_namespaces.return_value = [("dobot_bringup_ros2", "/")]
        node.get_service_names_and_types.return_value = []
        with self.assertRaisesRegex(ValueError, "Dobot"):
            guard_known_drivers(node, ["arm"])
        selected = config.validate_config({"gripper_port": PORT})
        with ExitStack() as stack, patch("core.ros2.worker.checked_port", return_value=(Path(PORT), 12)), \
                patch("core.ros2.worker._command") as command:
            with self.assertRaisesRegex(ValueError, "changed"):
                prepare_drivers(selected, ["gripper"], stack, 13)
            command.assert_not_called()
