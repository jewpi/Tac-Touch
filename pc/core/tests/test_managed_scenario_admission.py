"""Live admission and observation waits, entirely with fake state and calls."""
import copy
from dataclasses import replace
from pathlib import Path
import threading
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from core.application.managed import registry_options
from core.launcher.bridge import live_scenario_command
from core.launcher.launcher import Launcher
from core.launcher.registry import ScenarioSpec
from core.launcher.scenario import Blocked, EventRejected
from core.launcher.scenario_client import AppGripper
from core.ros2.config import revision, validate_config
from core.tests import test_runs as runs_fixture
from core.tests.test_runs import DEVICES, GUI, OBSERVED
from scenarios import hold, pick_place_1cycle


def live_run():
    config = validate_config({})
    return {"context": "live", "devices": {"robot": "robot:arm0", "gripper": "gripper:gripper0"},
            "arm_binding": {"robot_source": "robot:arm0", "namespace": "/selected/srv",
                            "config_revision": revision(config), "ros_config": config,
                            "arm_route": {"namespace": "/selected/srv"}}}


class AdmissionTest(unittest.TestCase):
    def fixture(self):
        case = runs_fixture.RunManagerTest()
        case.setUp()
        self.addCleanup(case.doCleanups)
        case.launcher_ok()
        return case

    def test_live_default_registry_contains_only_installed_templates(self):
        registry, _ = registry_options(None)
        self.assertEqual(set(registry), {"hold-arm-v1", "pick-place-1cycle-v1", "return-home-v1"})
        self.assertTrue(all("live" in spec.contexts for spec in registry.values()))

    def test_admission_freezes_binding_and_rejects_before_reserving_on_failure(self):
        case = self.fixture()
        spec = ScenarioSpec.from_dict(hold.SPEC)
        case.rm.registry = {spec.scenario_id: spec}
        body = {"action": "start", "scenario_id": spec.scenario_id, "devices": DEVICES,
                "args": {}, "context": "live"}
        self.assertEqual(case.call("scenario/request", body, GUI)[-1][2]["error_code"], "LIVE_NOT_SUPPORTED")
        self.assertEqual(case.rm._held, {})
        def unavailable(spec, devices):
            raise ValueError("Fresh gripper feedback is unavailable")
        case.rm.live_admission = unavailable
        self.assertEqual(case.call("scenario/request", body, GUI)[-1][2]["error_code"], "LIVE_NOT_READY")
        self.assertEqual(case.spawner.spawned, [])
        self.assertEqual(case.rm._held, {})
        binding = {"robot_source": DEVICES["robot"], "namespace": "/selected/srv"}
        case.rm.live_admission = lambda spec, devices: binding
        result = case.call("scenario/request", body, GUI)[-1]
        self.assertEqual(result[0], "accepted")
        snapshot = case.spawner.spawned[-1]
        binding["namespace"] = "/changed/srv"
        self.assertEqual(snapshot["arm_binding"]["namespace"], "/selected/srv")
        self.assertEqual(case.rm._runs[result[2]["run_id"]].arm_binding["namespace"], "/selected/srv")

    def test_child_arm_uses_the_frozen_namespace_and_never_a_default_live_address(self):
        run = live_run()
        with patch.object(hold, "RosArmAdapter") as adapter:
            hold.make_arm(run)
            adapter.assert_called_once_with("/selected/srv", poses=hold.POSES)
        with patch.object(pick_place_1cycle, "PickPlaceArm") as adapter:
            pick_place_1cycle.make_arm(run)
            adapter.assert_called_once_with("/selected/srv")
        for changed in ({"robot_source": "robot:other"}, {"config_revision": "stale"},
                        {"namespace": "../other"}, {"arm_route": {"namespace": "/other"}}):
            bad = copy.deepcopy(run)
            bad["arm_binding"].update(changed)
            with self.subTest(changed=changed), patch.object(hold, "RosArmAdapter") as adapter:
                with self.assertRaises(ValueError):
                    hold.make_arm(bad)
                adapter.assert_not_called()

    def test_live_child_reuses_trusted_ros_setup_overlay_and_system_python(self):
        spec = ScenarioSpec.from_dict(hold.SPEC)
        command = ["/bin/bash", "--noprofile", "--norc", "-c", "fixed-safe-wrapper", "tactile-ros",
                   "/underlay/setup.bash", "/overlay/setup.bash", "humble", "/usr/bin/python3", "-u",
                   "-m", "core.ros2.worker"]
        clean = {"PATH": "/usr/bin:/bin", "ROS_DOMAIN_ID": "0"}
        with patch("core.ros2.config.worker_command", return_value=(command, clean)) as prepare:
            argv, env = live_scenario_command(spec, live_run())
        self.assertEqual(argv, command[:-2] + ["-m", "scenarios.hold"])
        self.assertEqual(env, clean)
        self.assertEqual(prepare.call_args.args[0], live_run()["arm_binding"]["ros_config"])
        with patch("core.ros2.config.worker_command") as prepare:
            for altered in (replace(spec, entrypoint=(spec.entrypoint[0], "-c", "untrusted()")),
                            replace(spec, scenario_id="other")):
                with self.assertRaises(ValueError):
                    live_scenario_command(altered, live_run())
            prepare.assert_not_called()

    def test_launcher_replaces_inherited_python_overlay_for_a_live_child(self):
        launcher = Launcher.__new__(Launcher)
        launcher._life, launcher._lock = threading.Lock(), threading.Lock()
        launcher._instance, launcher._shutting_down = object(), False
        launcher.backend_state, launcher.backend_gen = "ready", "b-test"
        launcher.launch_gen, launcher.cwd = "l-test", Path("/fake/pc")
        launcher.env = {"PYTHONHOME": "/wrong", "AMENT_PREFIX_PATH": "/wrong-overlay"}
        captured = {}
        def start(name, argv, cwd, env, callback):
            captured.update(env)
            return object()
        launcher._sup = SimpleNamespace(start=start)
        launcher.start_scenario("r-test", ["/usr/bin/python3"], {"TACTILE_RUN_TOKEN": "fake-test-token"},
                                "b-test", environment={"PATH": "/usr/bin:/bin"})
        self.assertNotIn("PYTHONHOME", captured)
        self.assertNotIn("AMENT_PREFIX_PATH", captured)
        self.assertEqual(captured["TACTILE_RUN_TOKEN"], "fake-test-token")
        self.assertEqual(captured["TACTILE_RUN_ID"], "r-test")

    def test_clean_child_exit_waits_for_fence_ack_and_then_releases_reservations(self):
        case = self.fixture()
        run_id = case.running()
        case.gripper.end_run = lambda _: False
        case.gripper.end_pending = lambda _: True
        case.call("scenario/request", {"action": "stop", "run_id": run_id}, GUI)
        case.event(run_id, "run_stopped", {"reason": "cancelled", "stop_evidence": {DEVICES["robot"]: OBSERVED}})
        case.rm.child_exited(run_id, 0)
        self.assertEqual(case.rm.run(run_id)["state"], "stopping")
        case.rm._runs[run_id].port_ended = True  # backend polling observed the worker receipt
        case.rm.tick()
        self.assertEqual(case.rm.run(run_id)["state"], "cancelled")

    def test_fence_ack_wait_has_a_deadline_and_never_recovers_after_expiry(self):
        case = self.fixture()
        run_id = case.running()
        case.gripper.end_run = lambda _: False
        case.gripper.end_pending = lambda _: True
        case.call("scenario/request", {"action": "stop", "run_id": run_id}, GUI)
        case.event(run_id, "run_stopped", {"reason": "cancelled", "stop_evidence": {DEVICES["robot"]: OBSERVED}})
        case.rm.child_exited(run_id, 0)
        case.advance(case.rm.timing.stop_s)
        case.rm._try_finish(case.rm._runs[run_id])
        self.assertEqual(case.rm.run(run_id)["state"], "attention_required")
        case.rm._runs[run_id].port_ended = True
        case.rm.tick()
        self.assertEqual(case.rm.run(run_id)["state"], "attention_required")


class AppGripperWaitTest(unittest.TestCase):
    def runner(self):
        events = []
        return SimpleNamespace(gripper="gripper:gripper0", check=lambda: None,
                               event=lambda *args: events.append(args)), events

    def observed(self):
        return {"context": "live", "observed": True, "grasp_id": "g-observed", "handover_gen": 4,
                "observation_ref": "ros-observation:5"}

    def test_accepted_grasp_polls_one_command_until_observed_before_reporting_initial_grasp(self):
        runner, events = self.runner()
        requests, tick = [], [0.0]
        answers = [("accepted", "waiting", {"pending": True, "context": "live"})] * 2
        answers.append(("applied", "", self.observed()))
        def send(kind, body):
            requests.append(copy.deepcopy(body))
            self.assertEqual(events, [])
            return answers.pop(0)
        client = AppGripper(runner, SimpleNamespace(send=send), "live", clock=lambda: tick[0],
                            sleep=lambda delay: tick.__setitem__(0, tick[0] + delay))
        self.assertEqual(client.grip(363, 20), ("g-observed", 4))
        self.assertEqual(len(requests), 3)
        self.assertTrue(all(body == requests[0] for body in requests))
        self.assertTrue(requests[0]["command_id"])
        self.assertEqual([event[0] for event in events], ["initial_grasp"])

    def test_published_without_observation_cannot_authorize_initial_grasp(self):
        runner, events = self.runner()
        result = {**self.observed(), "observed": False, "publication": "published"}
        link = SimpleNamespace(send=lambda *args: ("applied", "", result))
        with self.assertRaises(EventRejected):
            AppGripper(runner, link, "live").grip(363, 20)
        self.assertEqual(events, [])

    def test_pending_observation_timeout_does_not_report_a_grasp(self):
        runner, events = self.runner()
        tick, requests = [0.0], []
        def send(kind, body):
            requests.append(copy.deepcopy(body))
            return "accepted", "waiting", {"pending": True, "context": "live"}
        client = AppGripper(runner, SimpleNamespace(send=send), "live", wait_s=.1, interval_s=.05,
                            clock=lambda: tick[0], sleep=lambda delay: tick.__setitem__(0, tick[0] + delay))
        with self.assertRaises(EventRejected) as error:
            client.grip(363, 20)
        self.assertEqual(error.exception.code, "OBSERVATION_TIMEOUT")
        self.assertEqual(events, [])
        self.assertEqual(tick[0], .1)
        self.assertTrue(all(body == requests[0] for body in requests))

    def test_stop_during_pending_open_sends_no_additional_target(self):
        runner, events = self.runner()
        cancelled, requests = [False], []
        def check():
            if cancelled[0]:
                raise Blocked("operator stop")
        runner.check = check
        def send(kind, body):
            requests.append(body)
            cancelled[0] = True
            return "accepted", "waiting", {"pending": True}
        with self.assertRaises(Blocked):
            AppGripper(runner, SimpleNamespace(send=send), "live").open()
        self.assertEqual(len(requests), 1)
        self.assertEqual(events, [])
