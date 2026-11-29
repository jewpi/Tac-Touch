"""복귀 시나리오의 저장·실물 승인·예약 계약. 합성 상태만 쓰고 장비를 열지 않는다."""
import copy
import json
from pathlib import Path
import tempfile
import threading
from types import SimpleNamespace
import unittest
from unittest.mock import Mock

from core.application.execution import ApplicationRuns
from core.application.runtime import ApplicationRuntime
from core.application.scenario_library import ScenarioLibrary, inspect_file
from core.control.service import ControlLimits, ControlService
from core.launcher.liveness import ManagementWatch
from core.launcher.mock import Caller
from core.launcher.registry import ScenarioSpec
from core.ros2.config import revision, validate_config
from core.tests.test_runs import Clock, OBSERVED, Spawner, TIMING
from scenarios import return_home

ROBOT, GRIPPER = "robot:arm_a", "gripper:gripper0"
DEVICES = {"robot": ROBOT, "gripper": GRIPPER}
GUI = Caller("gui", "home-backend", frozenset({"observe", "edit", "drive", "admin"}))
EXAMPLE = Path(return_home.__file__).parent / "examples" / "return_home_managed.py"


class ReturnHomeLibraryTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.directory = Path(temporary.name)
        self.source = EXAMPLE.read_text(encoding="utf-8")
        self.library = ScenarioLibrary(self.directory)

    def save(self, **changes):
        return self.library.save({"file_name": EXAMPLE.name, "content": self.source, **changes}, GUI)

    def test_real_example_inspects_saves_and_reloads_without_sensor_or_correction_settings(self):
        inspected = inspect_file(EXAMPLE.name, self.source)
        self.assertEqual(inspected["template_id"], "return-home-v1")
        self.assertEqual(inspected["args"], {})
        self.assertEqual(inspected["correction"], {})
        saved = self.save(display_name="초기 위치 복귀")
        self.assertEqual(saved["required_roles"], ["robot", "gripper"])
        self.assertEqual(saved["correction"], {})
        self.assertEqual(saved["args"], {})
        restored = ScenarioLibrary(self.directory)
        self.assertEqual(restored.list(GUI), self.library.list(GUI))
        self.assertEqual(restored.get(saved["scenario_id"])["correction"], {})
        renamed = restored.save({"scenario_id": saved["scenario_id"], "expected_revision": 1,
                                 "display_name": "복귀 이름 변경", "correction": {}}, GUI)
        self.assertEqual(renamed["correction"], {})
        self.assertEqual(ScenarioLibrary(self.directory).get(saved["scenario_id"])["revision"], 2)

    def test_import_and_save_reject_any_injected_gripper_correction_without_changing_saved_data(self):
        saved = self.save()
        before = self.library.path.read_bytes()
        for correction in ({"source": "sensor:giga"}, {"force": 20}, {"max_close_delta": 0},
                           {"policy": "bounded_step"}, {"settings": {}}, None, []):
            with self.subTest(correction=correction):
                source = "SCENARIO = " + repr({"format": "tactile-managed-scenario-v1",
                    "template_id": "return-home-v1", "args": {}, "correction": correction})
                with self.assertRaises(ValueError):
                    inspect_file(EXAMPLE.name, source)
                with self.assertRaises(ValueError):
                    self.library.save({"scenario_id": saved["scenario_id"], "expected_revision": 1,
                                       "correction": correction}, GUI)
                self.assertEqual(self.library.path.read_bytes(), before)
                self.assertEqual(self.library.get(saved["scenario_id"])["revision"], 1)

    def test_reload_rejects_correction_injected_into_persisted_home_entry(self):
        self.save()
        data = json.loads(self.library.path.read_text(encoding="utf-8"))
        data["entries"][0]["correction"] = {"source": "sensor:giga"}
        self.library.path.write_text(json.dumps(data), encoding="utf-8")
        with self.assertRaises(ValueError):
            ScenarioLibrary(self.directory)


class ReturnHomeLiveBindingTest(unittest.TestCase):
    def setUp(self):
        self.config = validate_config({"gripper_driver": "ag95"})
        self.state = {"phase": "connected", "config": self.config,
                      "config_revision": revision(self.config), "arm": {"state": "receiving"},
                      "arm_route": {"namespace": "/selected/srv", "node": "selected-arm"}}
        self.ros = SimpleNamespace(snapshot=Mock(return_value=self.state),
            gripper_control_binding=Mock(return_value=("test-gripper-binding",)),
            gripper_control_state=Mock(return_value={"available": True}))
        self.runtime = ApplicationRuntime.__new__(ApplicationRuntime)
        self.runtime.mode, self.runtime.ros = "live", self.ros
        self.runtime.workspace = {"mechanisms": [{"id": "arm_a", "name": "선택한 팔", "model": "Nova 2"}]}
        self.spec = ScenarioSpec.from_dict(return_home.SPEC)

    def test_binding_freezes_the_observed_arm_and_gripper_routes_and_config(self):
        binding = self.runtime.scenario_live_binding(self.spec, DEVICES)
        self.assertEqual(binding["robot_source"], ROBOT)
        self.assertEqual(binding["namespace"], "/selected/srv")
        self.assertEqual(binding["config_revision"], revision(self.config))
        self.assertEqual(binding["gripper_binding"], ["test-gripper-binding"])
        self.ros.gripper_control_state.assert_called_once_with(("test-gripper-binding",))
        self.state["arm_route"]["namespace"] = "/replacement/srv"
        self.config["arm_topic"] = "/replacement/state"
        self.assertEqual(binding["arm_route"]["namespace"], "/selected/srv")
        self.assertNotEqual(binding["ros_config"]["arm_topic"], self.config["arm_topic"])

    def test_missing_arm_observation_route_or_wrong_robot_is_rejected(self):
        for change, devices in (({"phase": "disconnected"}, DEVICES),
                                ({"arm": {"state": "stale"}}, DEVICES),
                                ({"arm_route": None}, DEVICES), ({}, {"robot": "robot:other"})):
            with self.subTest(change=change, devices=devices):
                before = copy.deepcopy(self.state)
                self.state.update(change)
                with self.assertRaises(ValueError):
                    self.runtime.scenario_live_binding(self.spec, devices)
                self.state.clear()
                self.state.update(before)
        self.ros.gripper_control_binding.assert_not_called()
        self.ros.gripper_control_state.assert_not_called()

    def test_return_home_requires_the_configured_gripper_and_current_observation(self):
        with self.assertRaises(ValueError):
            self.runtime.scenario_live_binding(self.spec, {**DEVICES, "gripper": "gripper:other"})
        self.ros.gripper_control_state.return_value = {"available": False}
        with self.assertRaises(ValueError):
            self.runtime.scenario_live_binding(self.spec, DEVICES)


class FakeGripperAdapter:
    """Record synthetic publication and expose the inhibition state."""
    is_live = True

    def __init__(self):
        self.pending_inhibition = False
        self.inhibited = []
        self.commands = []

    def publish(self, command):
        self.commands.append(dict(command))
        return {"outcome": "published", "observed": False}

    def inhibition_pending(self):
        return self.pending_inhibition

    def inhibit(self, generation):
        self.inhibited.append(generation)


class ReturnHomeApplicationRunsTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.clock, self.spawner = Clock(), Spawner()
        self.authorize = Mock()
        self.sensor = Mock(side_effect=AssertionError("Return-home does not need a sensor"))
        self.binding = {"robot_source": ROBOT, "namespace": "/selected/srv", "revision": "first"}
        self.adapter = FakeGripperAdapter()
        self.control = ControlService(lambda *_: None, context="live", clock=self.clock,
                                      live_authorizer=lambda actor, key: self.authorize.call_args.args == (actor, key, True))
        self.control.configure_device("gripper0", self.adapter, ControlLimits(300, 1000, 27, 100, verified=True))
        self.seq = 0
        self.sample(400, 27, advance=0)
        self.runtime = SimpleNamespace(mode="live", data_dir=Path(temporary.name), _lock=threading.RLock(),
            emit=Mock(), control=self.control, _full_interlocked=lambda: False,
            source_ready=self.sensor, correction_sources=self.sensor, authorize_scenario=self.authorize,
            scenario_live_binding=lambda *_: copy.deepcopy(self.binding))
        self.watch = ManagementWatch("l-home", "b-home", TIMING, self.clock)
        spec = ScenarioSpec.from_dict(return_home.SPEC)
        self.manager = ApplicationRuns(self.runtime, registry={spec.scenario_id: spec}, spawner=self.spawner,
                                       watch=self.watch, timing=TIMING, mounts={GRIPPER: ROBOT},
                                       gripper_observer=lambda _: self.reading)
        self.manager._now, self.manager._last_tick = self.clock, self.clock()
        request = self.manager.launcher_request()
        self.manager.launcher_answer({**request, "type": "mgmt_hb_res", "state": "ok"})
        self.manager.tick()

    def call(self, kind, body, caller=GUI):
        replies = []
        handler = self.manager.grip_handler if kind == "control/request" else self.manager.handlers()[kind]
        handler(body, lambda *r: replies.append(r), caller)
        return replies[-1]

    def sample(self, position, force, *, advance=.1, state=1, target=None):
        self.clock.t += advance
        self.seq += 1
        self.reading = {"device_key": "gripper0", "schema_version": 1, "valid": True, "init_state": 1,
                        "link_gen": 1, "obs_seq": self.seq, "requested_mono_s": self.clock(),
                        "received_mono_s": self.clock(), "grip_state": state, "actual_position": position,
                        "target_position": position if target is None else target, "force_percent": force}

    def open_body(self, **updates):
        return {"action": "open", "target_source": GRIPPER, "position": 1000, "force": 27,
                "command_id": "test-open", **updates}

    def open_phase(self, run_id, child):
        self.assertEqual(self.event(run_id, child, "phase_changed",
                                    {"from_phase": None, "to_phase": "OPEN_GRIPPER"}, "OPEN_GRIPPER")[0], "applied")
        self.manager.handover.observe()

    def confirm_opening(self, child):
        request = self.open_body()
        self.assertEqual(self.call("control/request", request, child)[0], "accepted")
        for _ in range(5):
            self.sample(1000, 27)
            self.manager.poll()
        opened = self.call("control/request", request, child)
        self.assertEqual(opened[0], "applied")
        self.assertTrue(opened[2]["observed"])
        self.assertEqual(len(self.adapter.commands), 1)

    def start(self, **changes):
        return self.call("scenario/request", {"action": "start", "scenario_id": "return-home-v1",
            "args": {}, "devices": DEVICES, "context": "live", **changes})

    def running(self, **changes):
        status, detail, result = self.start(**changes)
        self.assertEqual(status, "accepted", detail)
        run_id = result["run_id"]
        child = Caller("scenario", "home-child", frozenset({"observe", "drive"}), run_id)
        first = self.call("scenario/heartbeat", {"run_id": run_id, "heartbeat_seq": 0,
            "challenge": "home-0", "reply_to": None, "state": "running"}, child)
        self.call("scenario/heartbeat", {"run_id": run_id, "heartbeat_seq": 1,
            "challenge": "home-1", "reply_to": first[2]["backend_challenge"], "state": "running"}, child)
        ready = self.call("scenario/request", {"action": "ready", "run_id": run_id,
                          "readiness_ref": "synthetic-ready"}, child)
        self.assertEqual(ready[0], "applied")
        return run_id, child

    def event(self, run_id, child, name, data, phase=None):
        run = self.manager._runs[run_id]
        return self.call("scenario/event", {"run_id": run_id, "event_seq": run.next_seq,
            "name": name, "phase": run.phase if phase is None else phase,
            "target_source": GRIPPER, "robot_source": ROBOT, "grasp_id": None, "handover_gen": None,
            "occurred_mono_us": int(self.clock() * 1_000_000), "data": data}, child)

    def test_both_devices_are_reserved_without_sensor_checks_or_arming_correction(self):
        run_id, child = self.running()
        self.assertEqual(self.manager.run(run_id)["resources"], {GRIPPER: "reserved", ROBOT: "reserved"})
        self.assertEqual(self.manager.holder(GRIPPER), run_id)
        self.assertEqual(self.manager.holder(ROBOT), run_id)
        self.assertEqual(self.control.status("gripper0")["reserved_by"], "scenario:" + run_id)
        self.assertIsNone(self.control.status("gripper0")["correction"])
        self.assertEqual(self.spawner.spawned[-1]["correction"], {})
        self.assertEqual(self.spawner.spawned[-1]["devices"], DEVICES)
        self.manager.poll()
        self.sensor.assert_not_called()
        self.authorize.assert_called_once_with("scenario:" + run_id, "gripper0", True)
        self.assertEqual(self.call("control/request", self.open_body(action="grip"), child)[0], "rejected")
        self.assertEqual(self.call("control/request", self.open_body(), child)[0], "rejected")
        self.assertEqual(self.adapter.commands, [])

    def test_normal_observed_completion_needs_opening_arm_arrival_and_child_exit(self):
        run_id, child = self.running()
        self.open_phase(run_id, child)
        ready = self.call("control/request", {"action": "prepare", "target_source": GRIPPER}, child)
        self.assertEqual(ready[2]["open_force"], 27)
        self.confirm_opening(child)
        events = (("phase_changed", {"from_phase": "OPEN_GRIPPER", "to_phase": "RETURN_HOME"}, "RETURN_HOME"),
                  ("move_started", {"move_id": "home-1", "target_ref": "pose:home"}, None),
                  ("move_arrived", {"move_id": "home-1", "observation_ref": "GetAngle:synthetic-home"}, None),
                  ("phase_changed", {"from_phase": "RETURN_HOME", "to_phase": "HOME_REACHED"}, "HOME_REACHED"),
                  ("run_stopped", {"reason": "completed", "stop_evidence": {ROBOT: OBSERVED}}, None))
        for name, data, phase in events:
            self.assertEqual(self.event(run_id, child, name, data, phase)[0], "applied")
        self.assertEqual(self.manager.run(run_id)["state"], "stopping")
        self.assertIn("gripper0", self.manager.handover.ending[run_id])
        self.assertTrue(self.manager.handover.end_complete(run_id))
        self.assertFalse(self.manager.handover.end_pending(run_id))
        self.assertTrue(self.manager._runs[run_id].port_ended)
        self.assertEqual(self.manager.holder(GRIPPER), run_id)
        self.manager.child_exited(run_id, 0)
        self.assertEqual(self.manager.run(run_id)["state"], "succeeded")
        self.assertEqual(set(self.manager.run(run_id)["resources"].values()), {"released"})
        self.assertIsNone(self.manager.holder(GRIPPER))
        self.assertIsNone(self.control.status("gripper0")["reserved_by"])
        self.sensor.assert_not_called()
        self.authorize.assert_called_with("scenario:" + run_id, "gripper0", False)

    def test_arm_move_is_blocked_until_opening_is_observed_and_gripper_is_settled(self):
        run_id, child = self.running()
        self.open_phase(run_id, child)
        transition = {"from_phase": "OPEN_GRIPPER", "to_phase": "RETURN_HOME"}
        self.assertEqual(self.call("control/request", self.open_body(position=990), child)[0], "rejected")
        self.assertEqual(self.adapter.commands, [])
        self.assertEqual(self.call("control/request", self.open_body(), child)[0], "accepted")
        for _ in range(5):
            self.sample(1000, 27, state=0)
            self.manager.poll()
        blocked = self.event(run_id, child, "phase_changed", transition, "RETURN_HOME")
        self.assertEqual(blocked[2]["error_code"], "HOME_OPEN_UNCONFIRMED")
        self.assertEqual(self.event(run_id, child, "move_started", {"move_id": "m1", "target_ref": "pose:home"})[0], "rejected")
        self.assertEqual(self.manager.run(run_id)["phase"], "OPEN_GRIPPER")
        self.assertEqual(len(self.adapter.commands), 1)

    def test_stop_during_opening_rejects_pending_command_and_arm_phase(self):
        run_id, child = self.running()
        self.open_phase(run_id, child)
        replies = []
        self.manager.grip_handler(self.open_body(), lambda *res: replies.append(res), child)
        self.assertEqual(replies[0][0], "accepted")
        self.assertEqual(self.call("scenario/request", {"action": "stop", "run_id": run_id})[0], "accepted")
        self.assertEqual(replies[-1][2]["error_code"], "RUN_STOPPED")
        self.assertEqual(self.event(run_id, child, "phase_changed",
                                    {"from_phase": "OPEN_GRIPPER", "to_phase": "RETURN_HOME"}, "RETURN_HOME")[0], "rejected")
        self.assertEqual(len(self.adapter.commands), 1)

    def test_arm_arrival_requires_fresh_settled_gripper_home_observation_to_complete(self):
        run_id, child = self.running()
        self.open_phase(run_id, child)
        self.confirm_opening(child)
        for name, data, phase in (
            ("phase_changed", {"from_phase": "OPEN_GRIPPER", "to_phase": "RETURN_HOME"}, "RETURN_HOME"),
            ("move_started", {"move_id": "home-1", "target_ref": "pose:home"}, None),
            ("move_arrived", {"move_id": "home-1", "observation_ref": "GetAngle:synthetic-home"}, None),
        ):
            self.assertEqual(self.event(run_id, child, name, data, phase)[0], "applied")
        arrival = {"from_phase": "RETURN_HOME", "to_phase": "HOME_REACHED"}
        self.clock.t += .4
        stale = self.event(run_id, child, "phase_changed", arrival, "HOME_REACHED")
        self.assertEqual(stale[2]["error_code"], "HOME_OPEN_UNCONFIRMED")
        self.sample(1000, 27, state=2)
        holding = self.event(run_id, child, "phase_changed", arrival, "HOME_REACHED")
        self.assertEqual(holding[2]["error_code"], "HOME_OPEN_UNCONFIRMED")
        self.assertEqual(self.manager.run(run_id)["phase"], "RETURN_HOME")
        self.sample(998, 27, target=1000)
        self.assertEqual(self.event(run_id, child, "phase_changed", arrival, "HOME_REACHED")[0], "applied")

    def test_missing_arm_stop_observation_keeps_the_bundle_for_inspection(self):
        run_id, child = self.running()
        self.event(run_id, child, "run_stopped", {"reason": "cancelled", "stop_evidence": {}})
        self.manager.child_exited(run_id, 0)
        self.assertEqual(self.manager.run(run_id)["state"], "attention_required")
        self.assertEqual(self.manager.holder(GRIPPER), run_id)
        self.authorize.assert_called_with("scenario:" + run_id, "gripper0", False)

    def test_failed_run_needs_both_arm_and_gripper_stop_evidence_before_recovering(self):
        run_id, _ = self.running()
        self.manager.child_exited(run_id, 1)
        self.assertEqual(self.manager.run(run_id)["state"], "attention_required")
        body = {"action": "recover", "run_id": run_id, "confirmation": "observed_equipment_stopped",
                "expected_generations": {GRIPPER: self.control.status("gripper0")["generation"]}}
        rejected = self.call("scenario/request", body)
        self.assertEqual((rejected[0], rejected[2]["error_code"]), ("rejected", "STOP_UNCONFIRMED"))
        self.assertEqual(self.manager.holder(GRIPPER), run_id)
        # Synthetic result of the independent arm-stop observer, taken after the failure.
        self.manager._runs[run_id].arm_evidence = copy.deepcopy(OBSERVED)
        self.assertEqual(self.call("scenario/request", body)[2]["error_code"], "STOP_UNCONFIRMED")
        for _ in range(2):
            self.sample(400, 27)
            self.manager.handover.observe()
        recovered = self.call("scenario/request", body)
        self.assertEqual(recovered[0], "applied", recovered[1])
        self.assertEqual(self.manager.run(run_id)["state"], "failed")
        self.assertEqual(self.manager.run(run_id)["recovered_by"], GUI.caller_id)
        self.assertEqual(set(self.manager.run(run_id)["resources"].values()), {"released"})
        self.assertIsNone(self.manager.holder(GRIPPER))
        self.assertIsNone(self.control.status("gripper0")["reserved_by"])
        self.sensor.assert_not_called()

    def test_saved_home_entry_uses_its_fixed_empty_settings_at_admission(self):
        saved = self.manager.library.save({"file_name": EXAMPLE.name,
            "content": EXAMPLE.read_text(encoding="utf-8"), "display_name": "초기 위치 복귀"}, GUI)
        run_id, _ = self.running(scenario_id=saved["scenario_id"])
        run = self.manager._runs[run_id]
        self.assertEqual(run.spec.scenario_id, "return-home-v1")
        self.assertEqual(run.args, {})
        self.assertEqual(run.correction, {})
        self.assertEqual(run.saved_scenario["scenario_id"], saved["scenario_id"])
        self.sensor.assert_not_called()

    def test_correction_injection_is_rejected_before_reserving_or_spawning(self):
        result = self.start(correction={"source": "sensor:giga"})
        self.assertEqual((result[0], result[2]["error_code"]), ("rejected", "BAD_CORRECTION"))
        self.assertEqual(self.manager._held, {})
        self.assertEqual(self.manager._runs, {})
        self.assertEqual(self.spawner.spawned, [])

    def test_mounted_gripper_owner_correction_pending_inhibition_and_fault_prevent_admission(self):
        adapter = self.adapter
        device = self.control._devices["gripper0"]
        for blocker in ("owner", "reserved_by", "correction", "inhibition_pending", "fault"):
            with self.subTest(blocker=blocker):
                device.owner, device.reserved_by, device.correction, device.fault = None, None, None, None
                device.expires_at = self.clock() + 10
                adapter.pending_inhibition = False
                if blocker == "correction":
                    device.correction = {"return_owner": "other-controller"}
                elif blocker == "inhibition_pending":
                    adapter.pending_inhibition = True
                else:
                    setattr(device, blocker, "other-controller")
                result = self.start()
                self.assertEqual((result[0], result[2]["error_code"]), ("rejected", "RESOURCE_CONFLICT"))
                self.assertEqual(self.manager._held, {})
                self.assertEqual(self.manager._runs, {})
                self.assertEqual(self.spawner.spawned, [])
                self.assertEqual(adapter.inhibited, [])
        self.sensor.assert_not_called()
        self.authorize.assert_not_called()


if __name__ == "__main__":
    unittest.main()
