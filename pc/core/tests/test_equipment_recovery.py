"""Operator recovery with real control fencing and synthetic ROS/observations."""
import copy
from dataclasses import replace
from pathlib import Path
import tempfile
import threading
import unittest
from unittest.mock import Mock

from core.application.execution import ApplicationRuns
from core.application.recovery import EquipmentRecovery
from core.application.runtime import ApplicationRuntime
from core.application.scenario_library import template_info
from core.gateway import Caller
from core.gateway.server import Gateway, MAX_TRACKED
from core.launcher.events import Reject
from core.launcher.processes import wait_until
from core.ros2.gripper_control import CommandSender, RosGripperAdapter
from . import test_live_scenario_commands as live_fixture
from .test_scenario_gripper_pending import MemoryConnection


ROBOT, GRIPPER = "robot:arm0", live_fixture.TARGET
DEVICES = {"robot": ROBOT, "gripper": GRIPPER}
OPERATOR = Caller("gui", "recovery-operator", frozenset({"observe", "drive"}))


class RecoveryRos:
    """The service results are synthetic; no ROS imports, ports or targets."""
    def __init__(self, rig):
        self.rig, self.started, self.cancelled = rig, [], []
        self.arm_binding = {"namespace": "/synthetic/srv", "revision": "first"}
        self.gripper_binding = {"endpoint_gid": "synthetic-gripper", "revision": "first"}
        self.result = {"state": "running", "phase": "checking_arm", "actions": ["Stop"],
                       "robot_mode": None, "detail": "synthetic arm state pending", "worker_stopped": False}

    def arm_recovery_binding(self):
        return copy.deepcopy(self.arm_binding)

    def gripper_control_binding(self):
        return copy.deepcopy(self.gripper_binding)

    def snapshot(self):
        return {"config": {"arm_id": "arm0", "gripper_control": {"device_key": "gripper0"}}}

    def observe_control(self, key):
        return copy.deepcopy(self.rig.reading)

    def start_arm_recovery(self, job_id, binding):
        self.started.append((job_id, copy.deepcopy(binding)))

    def arm_recovery_status(self, job_id, binding):
        return copy.deepcopy(self.result)

    def cancel_arm_recovery(self, job_id, binding):
        self.cancelled.append((job_id, copy.deepcopy(binding)))

    def complete(self, **changes):
        self.result = {"state": "succeeded", "phase": "completed", "actions": ["Stop"],
            "robot_mode": 5, "detail": "synthetic stopped and enabled state",
            "worker_stopped": True,
            "stop_evidence": {"requested": True, "acknowledged": True, "observed_stopped": True,
                              "observation_ref": "synthetic-arm-stop", "error": None}, **changes}


class EquipmentRecoveryTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.rig = rig = live_fixture.LiveScenarioCommandTest()
        rig.setUp()
        rig.runtime.data_dir, rig.runtime._lock = Path(directory.name), threading.RLock()
        rig.runtime.emit = Mock()
        self.manager = ApplicationRuns(rig.runtime, gripper_observer=lambda _: rig.reading)
        self.manager.handover, rig.port.manager = rig.port, self.manager
        self.manager._now = lambda: rig.now
        self.manager._runs = {rig.run.run_id: rig.run}
        self.manager._held = {source: rig.run.run_id for source in DEVICES.values()}
        rig.run.state, rig.run.context, rig.run.child_exited = "attention_required", "live", True
        rig.run.resources = {source: "attention_required" for source in DEVICES.values()}
        rig.run.start_permitted, rig.run.pending, rig.run.start_reply = True, None, None
        rig.run.stop_cause, rig.run.stop_evidence, rig.run.stop_replies = "child_exit", None, []
        rig.run.view = lambda: {"run_id": rig.run.run_id, "state": rig.run.state,
                               "resources": dict(rig.run.resources)}
        rig.runtime.scenarios = self.manager
        rig.runtime.ros = self.ros = RecoveryRos(rig)
        self.recovery = rig.runtime.recovery = EquipmentRecovery(rig.runtime)
        self.device = rig.control._devices["gripper0"]
        self.device.fault = "synthetic publication fault requiring inspection"
        rig.adapter.ack_automatically = False
        rig.adapter.recover_after_observed_stop = Mock()
        self.replies = []

    def body(self, **changes):
        return {"action": "start", "command_id": "recovery-first", "devices": dict(DEVICES),
                "confirm_idle": True, **changes}

    def request(self, body=None, caller=OPERATOR):
        replies = []
        self.recovery.handle(self.body() if body is None else body, lambda *args: replies.append(args), caller)
        self.replies.append(replies)
        return replies

    def sample(self, *, advance=.1, **changes):
        self.rig.sample(361, 20, advance=advance)
        self.rig.reading.update(changes)
        self.recovery.poll()

    def start_arm_stage(self):
        replies = self.request()
        self.assertEqual(replies[-1][0], "accepted")
        self.rig.adapter.acked_generation = self.rig.adapter.requested_generation
        self.recovery.poll()
        self.assertEqual(self.recovery.current["stage"], "arm")
        self.assertEqual(len(self.ros.started), 1)
        return replies

    def complete(self):
        self.ros.complete()
        self.sample()
        self.sample()

    def assert_reserved(self):
        self.assertEqual(self.manager._held, {source: self.rig.run.run_id for source in DEVICES.values()})
        self.assertEqual(set(self.rig.run.resources.values()), {"attention_required"})
        self.assertEqual(self.device.reserved_by, "scenario:" + self.rig.run.run_id)
        self.assertIsNotNone(self.device.fault)
        self.assertEqual(self.rig.adapter.commands, [])
        self.rig.adapter.recover_after_observed_stop.assert_not_called()

    def test_success_needs_child_exit_fence_arm_stop_and_two_distinct_fresh_gripper_samples(self):
        self.rig.run.child_exited = False
        replies = self.request()
        self.assertEqual(replies[-1][0], "accepted")
        generation = self.recovery.current["generation"]
        self.assertGreater(generation, 0)
        self.recovery.poll()
        self.assertEqual(self.ros.started, [])
        self.rig.run.child_exited = True
        self.recovery.poll()
        self.assertEqual(self.ros.started, [])  # The child alone does not acknowledge publication inhibition.
        self.rig.adapter.acked_generation = generation
        self.recovery.poll()
        self.ros.complete()
        self.sample()
        self.assertTrue(self.recovery.active)
        self.recovery.poll()  # Replaying the same observation is not a second sample.
        self.assertTrue(self.recovery.active)
        self.assert_reserved()
        self.sample()
        self.assertEqual([reply[0] for reply in replies], ["accepted", "applied"])
        self.assertEqual(replies[-1][2]["state"], "succeeded")
        self.assertEqual(self.manager._held, {})
        self.assertEqual(set(self.rig.run.resources.values()), {"released"})
        self.assertEqual(self.rig.run.state, "failed")
        self.assertEqual(self.rig.run.recovered_by, OPERATOR.caller_id)
        self.assertIsNone(self.device.reserved_by)
        self.assertIsNone(self.device.fault)
        self.assertIsNone(self.device.owner)
        self.assertIsNone(self.device.correction)
        self.assertGreater(self.device.generation, generation)
        self.assertEqual(self.rig.adapter.commands, [])
        self.assertEqual(len(self.ros.started), 1)
        self.assertEqual(replies[-1][2]["actions"], ["Stop"])
        self.assertEqual(self.recovery.current["replies"], [])
        self.rig.adapter.recover_after_observed_stop.assert_called_once_with(generation)

    def test_running_scenario_is_stopped_and_waits_for_child_exit_before_starting_arm_recovery(self):
        self.rig.run.state, self.rig.run.child_exited = "running", False
        self.rig.run.resources = {source: "reserved" for source in DEVICES.values()}
        replies = self.request()
        self.assertEqual(replies[-1][0], "accepted")
        self.assertEqual(self.rig.run.state, "stopping")
        self.assertEqual(set(self.rig.run.resources.values()), {"releasing"})
        self.rig.adapter.acked_generation = self.rig.adapter.requested_generation
        self.recovery.poll()
        self.assertEqual(self.ros.started, [])
        self.assertTrue(self.manager._held)
        self.assertEqual(self.rig.adapter.commands, [])

    def test_arm_only_runs_using_workspace_or_frozen_route_aliases_must_exit_before_recovery(self):
        for alias_kind in ("workspace", "frozen_route"):
            with self.subTest(alias_kind=alias_kind):
                self.setUp()
                alias = "robot:operator-arm-alias"
                run = copy.copy(self.rig.run)
                run.run_id, run.state, run.child_exited = "r-arm-only-alias", "running", False
                run.spec = template_info("return-home-v1")[0]
                run.devices, run.resources = {"robot": alias}, {alias: "reserved"}
                if alias_kind == "workspace":
                    self.rig.runtime.workspace = {"mechanisms": [
                        {"id": "workspace-arm", "name": "operator-arm-alias", "model": "Nova 2"}]}
                    run.arm_binding = {"namespace": "/different/srv", "config_revision": "different"}
                else:
                    self.ros.arm_binding = {"route": {"namespace": "/synthetic/srv"}, "config_revision": "fixture-rev"}
                    run.arm_binding = {"namespace": "/synthetic/srv", "config_revision": "fixture-rev"}
                self.manager._runs[run.run_id] = self.manager.handover.runs[run.run_id] = run
                self.manager._held[alias] = run.run_id
                self.assertEqual(self.request()[-1][0], "accepted")
                self.assertIn(run, self.recovery.current["runs"])
                self.assertEqual(run.state, "stopping")
                self.rig.adapter.acked_generation = self.rig.adapter.requested_generation
                self.recovery.poll()
                self.assertEqual(self.ros.started, [])
                self.assertEqual(self.manager._held[alias], run.run_id)
                self.manager.child_exited(run.run_id, 0)
                self.assertEqual(run.state, "attention_required")
                self.recovery.poll()
                self.assertEqual(self.ros.started, [])
                self.rig.adapter.acked_generation = self.rig.adapter.requested_generation
                self.recovery.poll()
                self.assertEqual(len(self.ros.started), 1)
                self.assertEqual(self.rig.adapter.commands, [])

    def test_active_run_finalization_precedes_the_recovery_fence_and_generation_stays_fixed_during_power_on(self):
        rig, run = self.rig, self.rig.run
        self.device.fault = None
        rig.control.claim("gripper0", "scenario:" + run.run_id)
        run.state, run.child_exited = "running", False
        run.resources = {source: "reserved" for source in DEVICES.values()}
        replies = self.request()
        self.assertEqual(replies[-1][0], "accepted")
        self.assertEqual(run.state, "stopping")
        self.assertIsNone(self.recovery.current["generation"])
        stop_generation = rig.port.ending[run.run_id]["gripper0"]
        self.assertEqual(self.device.generation, stop_generation)
        self.recovery.poll()
        self.assertEqual(self.ros.started, [])
        rig.adapter.acked_generation = stop_generation
        self.manager.poll()
        self.assertTrue(run.port_ended)
        self.assertEqual(run.state, "stopping")
        self.manager.child_exited(run.run_id, 0)
        self.assertEqual(run.state, "attention_required")
        finalized_generation = self.device.generation
        self.assertGreater(finalized_generation, stop_generation)
        self.recovery.poll()
        generation = self.recovery.current["generation"]
        self.assertGreater(generation, finalized_generation)
        self.assertEqual(self.ros.started, [])
        rig.adapter.acked_generation = generation
        self.recovery.poll()
        self.assertEqual(len(self.ros.started), 1)
        self.ros.result.update(phase="power_on", actions=["Stop", "PowerOn"],
                               detail="synthetic PowerOn response pending")
        for _ in range(15):
            rig.sample(361, 20, advance=1)
            self.manager.poll()
            self.recovery.poll()
            self.assertTrue(self.recovery.active)
            self.assertEqual(self.device.generation, generation)
            self.assertEqual(self.recovery.current["generation"], generation)
            self.assertEqual([reply[0] for reply in replies], ["accepted"])
        self.ros.complete(actions=["Stop", "PowerOn"])
        self.sample()
        self.assertEqual(replies[-1][0], "applied")
        self.assertEqual(self.manager._held, {})
        self.assertEqual(self.ros.cancelled, [])
        self.assertEqual(rig.adapter.commands, [])
        rig.adapter.recover_after_observed_stop.assert_called_once_with(generation)

    def test_success_keeps_reservations_and_gate_until_the_ros_worker_has_stopped(self):
        replies = self.start_arm_stage()
        self.ros.complete(worker_stopped=False)
        self.sample()
        self.sample()
        self.assertTrue(self.recovery.active)
        self.assertEqual([reply[0] for reply in replies], ["accepted"])
        self.assert_reserved()
        self.ros.result["worker_stopped"] = True
        self.sample()
        self.assertEqual(replies[-1][0], "applied")
        self.assertEqual(self.manager._held, {})

    def test_failure_cancels_the_worker_and_keeps_gate_until_worker_stop_confirmation(self):
        for failure in ("service", "binding", "deadline"):
            with self.subTest(failure=failure):
                self.setUp()
                replies = self.start_arm_stage()
                if failure == "service":
                    self.ros.complete(state="failed", detail="synthetic arm operation failed", worker_stopped=False)
                elif failure == "binding":
                    self.ros.gripper_binding["revision"] = "replaced"
                else:
                    self.rig.now += 45
                self.recovery.poll()
                self.assertTrue(self.recovery.active)
                self.assertEqual([reply[0] for reply in replies], ["accepted"])
                self.assertEqual(len(self.ros.cancelled), 1)
                self.assert_reserved()
                self.assertEqual(self.request(self.body(command_id="cannot-start-another"))[-1][0], "rejected")
                self.ros.result["worker_stopped"] = True
                self.recovery.poll()
                self.assertFalse(self.recovery.active)
                self.assertEqual(replies[-1][0], "rejected")
                self.assert_reserved()

    def test_recovery_blocks_new_control_and_scenario_work_but_allows_status(self):
        self.start_arm_stage()
        for kind, action in (("control/request", "claim"), ("control/request", "move"),
                             ("control/request", "open"), ("control/request", "grip"),
                             ("control/request", "prepare"), ("control/correction", "start")):
            with self.subTest(kind=kind, action=action):
                replies = []
                ApplicationRuntime._control_request(self.rig.runtime, kind,
                    {"action": action, "device_key": "gripper0"}, lambda *args: replies.append(args), OPERATOR)
                self.assertEqual(replies[-1][0], "rejected")
                self.assertIn("복구 중", replies[-1][1])
        replies = []
        ApplicationRuntime._control_request(self.rig.runtime, "control/request",
            {"action": "status", "device_key": "gripper0"}, lambda *args: replies.append(args), OPERATOR)
        self.assertEqual(replies[-1][0], "applied")
        with self.assertRaises(Reject) as error:
            self.manager._reserve({"action": "start", "scenario_id": "hold-arm-v1"}, lambda *args: None, OPERATOR)
        self.assertEqual(error.exception.code, "RECOVERY_IN_PROGRESS")
        self.assertEqual(self.rig.adapter.commands, [])

    def test_recovery_start_and_status_work_even_when_other_gateway_requests_fill_the_global_limit(self):
        gateway = Gateway("synthetic-recovery-session", {
            "control/request": lambda body, reply, caller: reply("accepted"),
            "control/recovery": self.recovery.handle})
        gateway._loop = type("ImmediateLoop", (), {
            "call_soon_threadsafe": lambda self, callback, *args: callback(*args)})()
        connection = MemoryConnection(gateway, OPERATOR)
        for index in range(MAX_TRACKED):
            self.assertEqual(connection.link.send("control/request", {"action": "move", "index": index})[0], "accepted")
        self.assertEqual(len(gateway._requests), MAX_TRACKED)
        self.assertEqual(connection.link.send("control/request", {"action": "move", "index": "full"})[0], "rejected")
        self.assertEqual(connection.link.send("control/recovery", self.body())[0], "accepted")
        self.assertEqual(connection.link.send("control/recovery", {"action": "status"})[0], "applied")
        self.assertEqual(len(gateway._requests), MAX_TRACKED)
        self.assertTrue(self.recovery.active)
        self.assertEqual(self.rig.adapter.commands, [])

    def test_missing_child_exit_or_fence_ack_times_out_without_releasing_reservations(self):
        for blocker in ("child", "fence"):
            with self.subTest(blocker=blocker):
                self.setUp()
                replies = self.request()
                if blocker == "child":
                    self.rig.run.child_exited = False
                    self.rig.adapter.acked_generation = self.rig.adapter.requested_generation
                self.recovery.poll()
                self.assertEqual(self.ros.started, [])
                self.rig.now += 45
                self.recovery.poll()
                self.assertEqual(replies[-1][0], "rejected")
                self.assertEqual(replies[-1][2]["state"], "failed")
                self.assert_reserved()

    def test_failed_arm_service_or_missing_stopped_enabled_evidence_keeps_reservations(self):
        for outcome in ({"state": "failed", "detail": "synthetic Stop rejected"},
                        {"robot_mode": 4}, {"stop_evidence": {"observed_stopped": False}}):
            with self.subTest(outcome=outcome):
                self.setUp()
                replies = self.start_arm_stage()
                self.ros.complete(**outcome)
                self.sample()
                self.assertEqual(replies[-1][0], "rejected")
                self.assert_reserved()

    def test_uninitialized_moving_stale_or_duplicate_gripper_evidence_never_releases_reservations(self):
        for bad in ("uninitialized", "moving", "stale", "duplicate"):
            with self.subTest(evidence=bad):
                self.setUp()
                replies = self.start_arm_stage()
                self.ros.complete()
                if bad == "duplicate":
                    self.sample()
                    for _ in range(24):
                        self.rig.now += .1
                        self.recovery.poll()
                else:
                    for _ in range(25):
                        changes = {"init_state": 0} if bad == "uninitialized" else \
                            {"grip_state": 0} if bad == "moving" else \
                            {"requested_mono_s": self.rig.now - 1, "received_mono_s": self.rig.now - 1}
                        self.sample(**changes)
                self.assertEqual(replies[-1][0], "rejected")
                self.assert_reserved()

    def test_route_or_control_generation_change_rejects_without_clearing_the_old_reservation(self):
        for changed in ("arm", "gripper", "generation"):
            with self.subTest(changed=changed):
                self.setUp()
                replies = self.start_arm_stage()
                if changed == "arm":
                    self.ros.arm_binding["revision"] = "replacement"
                elif changed == "gripper":
                    self.ros.gripper_binding["revision"] = "replacement"
                else:
                    self.device.generation += 1
                self.recovery.poll()
                self.assertTrue(self.recovery.active)
                self.assertEqual(len(self.ros.cancelled), 1)
                self.ros.result["worker_stopped"] = True
                self.recovery.poll()
                self.assertEqual(replies[-1][0], "rejected")
                self.assert_reserved()

    def test_confirmation_scope_and_operator_grants_are_checked_before_any_job_or_inhibition(self):
        cases = ((self.body(confirm_idle=False), OPERATOR),
                 (self.body(), replace(OPERATOR, grants=frozenset({"observe"}))),
                 (self.body(), replace(OPERATOR, targets=frozenset({ROBOT}))),
                 (self.body(), Caller("scenario", "child", OPERATOR.grants, "r-live")),
                 (self.body(devices={**DEVICES, "robot": "robot:other"}), OPERATOR),
                 ({**self.body(), "unexpected": True}, OPERATOR))
        for body, caller in cases:
            with self.subTest(body=body, caller=caller):
                self.assertEqual(self.request(body, caller)[-1][0], "rejected")
                self.assertIsNone(self.recovery.current)
                self.assertEqual(self.rig.adapter.requested_generation, 0)
                self.assertEqual(self.ros.started, [])
                self.assert_reserved()

    def test_duplicate_command_is_one_job_and_all_callbacks_receive_the_final_result(self):
        first = self.start_arm_stage()
        duplicate = self.request()
        self.assertEqual(duplicate[-1][0], "accepted")
        self.assertEqual(self.request(self.body(command_id="another"))[-1][0], "rejected")
        self.assertEqual(self.request(self.body(devices={**DEVICES, "gripper": "gripper:other"}))[-1][0], "rejected")
        self.assertEqual(self.request(caller=replace(OPERATOR, caller_id="another-operator"))[-1][0], "rejected")
        self.complete()
        self.assertEqual([reply[0] for reply in first], ["accepted", "applied"])
        self.assertEqual([reply[0] for reply in duplicate], ["accepted", "applied"])
        self.assertEqual(first[-1][2], duplicate[-1][2])
        generation = self.device.generation
        self.assertEqual(self.request()[-1][0], "applied")
        self.assertEqual(self.device.generation, generation)
        self.assertEqual(len(self.ros.started), 1)
        self.assertEqual(self.rig.adapter.commands, [])

    def test_status_requires_observe_and_scope_and_returns_a_copy(self):
        self.start_arm_stage()
        status = self.request({"action": "status"})[-1]
        self.assertEqual(status[0], "applied")
        status[2]["devices"].clear()
        self.assertEqual(self.recovery.current["devices"], DEVICES)
        self.assertEqual(self.request({"action": "status"},
            replace(OPERATOR, grants=frozenset({"drive"})))[-1][0], "rejected")
        self.assertEqual(self.request({"action": "status"},
            replace(OPERATOR, targets=frozenset({ROBOT})))[-1][0], "rejected")

    def test_close_rejects_every_pending_callback_and_keeps_reservations(self):
        first = self.start_arm_stage()
        duplicate = self.request()
        self.recovery.close()
        self.assertTrue(self.recovery.active)
        self.assertEqual([reply[0] for reply in first], ["accepted"])
        self.assertEqual(len(self.ros.cancelled), 1)
        self.assert_reserved()
        self.ros.result["worker_stopped"] = True
        self.recovery.poll()
        self.assertEqual([reply[0] for reply in first], ["accepted", "rejected"])
        self.assertEqual([reply[0] for reply in duplicate], ["accepted", "rejected"])
        self.assertEqual(self.recovery.current["replies"], [])
        self.recovery.close()
        self.assertEqual(len(first), 2)
        self.assert_reserved()

    def test_runtime_close_delivers_final_callbacks_after_ros_workers_have_been_closed(self):
        self.start_arm_stage()
        callback_states = []
        self.recovery.handle(self.body(), lambda status, *args: callback_states.append(
            (status, self.ros.result["worker_stopped"])), OPERATOR)

        def close_ros():
            self.ros.result["worker_stopped"] = True

        closer = type("RuntimeCloseFixture", (), {})()
        closer._lock, closer.recovery = threading.RLock(), self.recovery
        closer.ros = type("RosCloseFixture", (), {"close": lambda _: close_ros()})()
        for name in ("firmware", "scenarios", "control", "devices", "recording"):
            setattr(closer, name, Mock())
        closer._record_worker, closer._record_reader = Mock(), Mock()
        closer._scenario_record_ends = {}
        ApplicationRuntime.close(closer)
        self.assertEqual(callback_states, [("accepted", False), ("rejected", True)])
        self.assertFalse(self.recovery.active)
        self.assertEqual(len(self.ros.cancelled), 1)
        self.assert_reserved()

    def test_sender_publication_fault_can_send_a_new_recovery_fence_and_clear_only_after_ack_and_proof(self):
        sent = []
        fence_sent = threading.Event()

        def send(binding, message):
            sent.append(dict(message))
            if message["type"] == "gripper_command":
                return False  # Synthetic pipe failure, not a real target publication.
            fence_sent.set()
            return True

        self.ros._clock = lambda: self.rig.now
        self.ros.send_gripper_command = send
        self.ros.register_gripper_sender = lambda *args: None
        self.ros.gripper_control_state = lambda _: {
            "available": True, "detail": "", "observation": copy.deepcopy(self.rig.reading)}
        adapter = RosGripperAdapter(self.ros, self.ros.gripper_control_binding())
        self.addCleanup(adapter.close)
        self.rig.control.configure_device("gripper0", adapter, self.device.limits)
        command = {"command_id": "synthetic-failed-target", "generation": self.device.generation,
                   "position": 361, "force": 20, "expires_at": self.rig.now + .25}
        adapter.sender.submit(command)
        self.assertTrue(wait_until(lambda: adapter.sender.snapshot()["fault"] is not None, 1))
        with self.assertRaises(ValueError):
            adapter.sender.submit({**command, "command_id": "blocked-after-fault"})
        with self.assertRaisesRegex(ValueError, "Fresh initialized non-moving"):
            adapter.recover_after_observed_stop(self.device.generation + 1)
        replies = self.request()
        self.assertEqual(replies[-1][0], "accepted")
        generation = self.recovery.current["generation"]
        self.assertTrue(fence_sent.wait(1))
        self.assertEqual(sent[-1], {"type": "gripper_inhibit", "generation": generation})
        self.recovery.poll()
        self.assertEqual(self.ros.started, [])
        self.assertIsNotNone(adapter.sender.snapshot()["fault"])
        adapter.sender.acknowledge({"type": "gripper_inhibit_result", "generation": generation, "outcome": "inhibited"})
        self.assertTrue(adapter.recovery_inhibition_complete(generation))
        self.assertFalse(adapter.inhibition_complete(generation))
        self.assertIsNotNone(adapter.sender.snapshot()["fault"])
        self.recovery.poll()
        self.ros.complete()
        self.sample()
        self.assertTrue(self.recovery.active)
        self.assertIsNotNone(adapter.sender.snapshot()["fault"])
        self.sample()
        self.assertEqual(replies[-1][0], "applied")
        self.assertIsNone(adapter.sender.snapshot()["fault"])
        self.assertIsNone(self.device.fault)
        self.assertIsNone(self.device.reserved_by)
        self.assertEqual([message["type"] for message in sent], ["gripper_command", "gripper_inhibit"])

    def test_initialized_stable_lost_feedback_recovers_without_restoring_a_grasp_or_sending_a_target(self):
        sent, registered = [], {}

        def send(binding, message):
            sent.append(dict(message))
            if message["type"] == "gripper_inhibit":
                registered["sender"].acknowledge({"type": "gripper_inhibit_result",
                    "generation": message["generation"], "outcome": "inhibited"})
            return True

        self.ros._clock = lambda: self.rig.now
        self.ros.send_gripper_command = send
        self.ros.register_gripper_sender = lambda binding, sender: registered.update(sender=sender)
        self.ros.gripper_control_state = lambda _: {
            "available": True, "detail": "", "observation": copy.deepcopy(self.rig.reading)}
        adapter = RosGripperAdapter(self.ros, self.ros.gripper_control_binding())
        self.addCleanup(adapter.close)
        self.rig.control.configure_device("gripper0", adapter, self.device.limits)
        adapter.sender._fault = "synthetic old publication fault"
        self.device.target = {"position": 363, "force": 20, "command_id": "old-target"}
        self.rig.port.grasps[GRIPPER] = {"run_id": self.rig.run.run_id, "grasp_id": "old-grasp",
            "managed_live": True, "link_gen": 1, "failure": "object was lost"}
        replies = self.request()
        generation = self.recovery.current["generation"]
        self.assertTrue(wait_until(lambda: adapter.recovery_inhibition_complete(generation), 1))
        self.recovery.poll()
        self.ros.complete()
        self.sample(grip_state=3)
        self.assertTrue(self.recovery.active)
        self.sample(grip_state=3)
        self.assertEqual(replies[-1][0], "applied")
        self.assertEqual(self.rig.run.state, "failed")
        self.assertEqual(self.rig.run.recovered_by, OPERATOR.caller_id)
        self.assertIsNone(self.device.target)
        self.assertIsNone(self.device.fault)
        self.assertIsNone(adapter.sender.snapshot()["fault"])
        self.assertNotIn(GRIPPER, self.rig.port.grasps)
        self.assertEqual(self.manager._held, {})
        self.assertEqual(self.rig.adapter.commands, [])
        self.assertEqual([message["type"] for message in sent], ["gripper_inhibit"])

    def test_a_faulted_sender_restarts_a_dead_writer_to_send_recovery_inhibition(self):
        sent, arrived = [], threading.Event()

        def send(message):
            sent.append(message)
            arrived.set()
            return True

        sender = CommandSender(send, lambda: None, clock=lambda: self.rig.now)
        self.addCleanup(sender.close)
        old_writer = threading.Thread(target=lambda: None)
        old_writer.start()
        old_writer.join()
        sender._thread, sender._fault = old_writer, "synthetic old writer failure"
        sender.inhibit(7)
        self.assertTrue(arrived.wait(1))
        self.assertIsNot(sender._thread, old_writer)
        self.assertEqual(sent, [{"type": "gripper_inhibit", "generation": 7}])
        self.assertIsNotNone(sender.snapshot()["fault"])
        sender.acknowledge({"type": "gripper_inhibit_result", "generation": 7, "outcome": "inhibited"})
        self.assertTrue(sender.recovery_inhibition_complete(7))
        self.assertIsNotNone(sender.snapshot()["fault"])


if __name__ == "__main__":
    unittest.main()
