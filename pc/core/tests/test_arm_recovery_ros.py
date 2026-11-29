"""Recovery contracts with fake clocks, DDS graphs and calls; no ROS or hardware."""
import copy
import io
import tempfile
import threading
import unittest
from types import SimpleNamespace
from unittest.mock import Mock, patch

from core.ros2.config import revision, validate_config
from core.ros2.gripper_control import CommandInbox
from core.ros2.recovery import (
    RecoveryCancellation, RecoveryCancelled, RecoveryInbox, RecoverySequence, SERVICES, call_service,
    initial_status, robot_mode,
)
from core.ros2.service import RosService
from core.ros2.worker import arm_recovery_route, stop_requested

ROUTE = {"namespace": "/selected/srv", "node_name": "selected", "node_namespace": "/",
         "state_gid": "01" * 16}
CONFIG = validate_config({})
BINDING = {"generation": 7, "config_revision": revision(CONFIG), "arm_id": "nova2", "route": ROUTE}


class Clock:
    def __init__(self):
        self.now = 0.0

    def __call__(self):
        return self.now

    def sleep(self, value):
        self.now += value


class SequenceTest(unittest.TestCase):
    def sequence(self, modes, *, hook=lambda name: None, route=lambda: True, cancelled=lambda: False):
        clock, calls, updates = Clock(), [], []
        values = iter(modes)
        last = [None]

        def call(name, timeout, check):
            check()
            calls.append((name, timeout))
            hook(name)
            if name != "RobotMode":
                return SimpleNamespace(res=0)
            last[0] = next(values, last[0])
            return SimpleNamespace(res=0, robot_return="{" + str(last[0]) + "}")

        sequence = RecoverySequence(call, route, cancelled, updates.append, clock=clock, sleep=clock.sleep)
        return sequence, calls, clock, updates

    def test_already_idle_only_stops_and_requires_three_observations(self):
        seq, calls, clock, _ = self.sequence([5, 5, 5])
        status = seq.run()
        self.assertEqual(status["state"], "succeeded")
        self.assertEqual(status["actions"], ["Stop"])
        self.assertEqual([name for name, _ in calls], ["Stop", "RobotMode", "RobotMode", "RobotMode"])
        self.assertGreaterEqual(clock(), .2)
        self.assertTrue(status["stop_evidence"]["observed_stopped"])
        self.assertEqual(status["stop_evidence"]["observation_ref"], "RobotMode:5x3")

    def test_conditional_writes_are_each_sent_once_and_power_transition_is_polled(self):
        seq, calls, _, _ = self.sequence([9, 3, 3, 1, 4, 4, 5, 5, 5])
        status = seq.run()
        self.assertEqual(status["state"], "succeeded")
        self.assertEqual(status["actions"], ["Stop", "ClearError", "PowerOn", "EnableRobot"])
        self.assertTrue(all(0 < timeout <= 3 for _, timeout in calls))

    def test_disabled_skips_power_and_clear(self):
        seq, _, _, _ = self.sequence([4, 5, 5, 5])
        self.assertEqual(seq.run()["actions"], ["Stop", "EnableRobot"])

    def test_unknown_drag_collision_running_and_brake_modes_fail_without_more_writes(self):
        for mode in (0, 1, 2, 6, 7, 8, 10, 11, 99):
            with self.subTest(mode=mode):
                seq, _, _, _ = self.sequence([mode])
                status = seq.run()
                self.assertEqual(status["state"], "failed")
                self.assertEqual(status["actions"], ["Stop"])

    def test_alarm_does_not_loop_clear_error(self):
        seq, _, clock, _ = self.sequence([9])
        status = seq.run()
        self.assertEqual(status["state"], "failed")
        self.assertEqual(status["actions"], ["Stop", "ClearError"])
        self.assertLessEqual(clock(), 3.01)

    def test_power_on_wait_is_bounded_and_never_enables_without_observed_disabled(self):
        seq, _, clock, _ = self.sequence([3])
        status = seq.run()
        self.assertEqual(status["state"], "failed")
        self.assertEqual(status["actions"], ["Stop", "PowerOn"])
        self.assertLessEqual(clock(), 15.01)

    def test_alarm_reappearing_after_enable_does_not_clear_or_reenable(self):
        seq, _, _, _ = self.sequence([4, 9])
        status = seq.run()
        self.assertEqual(status["state"], "failed")
        self.assertEqual(status["actions"], ["Stop", "EnableRobot"])

    def test_cancellation_and_endpoint_replacement_prevent_later_dispatch(self):
        for cancellation in (True, False):
            changed = [False]
            seq, calls, _, _ = self.sequence([3], hook=lambda name: changed.__setitem__(0, name == "PowerOn"),
                route=lambda: not changed[0] or cancellation, cancelled=lambda: changed[0] and cancellation)
            status = seq.run()
            self.assertEqual(status["state"], "failed")
            self.assertEqual([name for name, _ in calls], ["Stop", "RobotMode", "PowerOn"])

    def test_unavailable_route_or_cancellation_before_start_sends_nothing(self):
        for route, cancelled in ((lambda: False, lambda: False), (lambda: True, lambda: True)):
            seq, calls, _, _ = self.sequence([5], route=route, cancelled=cancelled)
            self.assertEqual(seq.run()["state"], "failed")
            self.assertFalse(calls)

    def test_service_error_timeout_and_missing_res_never_succeed(self):
        for response in (None, SimpleNamespace(res=False), SimpleNamespace(res=1), SimpleNamespace()):
            updates = []
            seq = RecoverySequence(lambda *_: response, lambda: True, lambda: False, updates.append)
            self.assertEqual(seq.run()["state"], "failed")
            self.assertFalse(updates[-1]["stop_evidence"]["acknowledged"])
        seq = RecoverySequence(Mock(side_effect=TimeoutError("Stop service timeout")), lambda: True, lambda: False, lambda _: None)
        self.assertIn("timeout", seq.run()["detail"])

    def test_total_deadline_is_shared_by_all_calls(self):
        clock, calls = Clock(), []
        modes = iter([9, 3, 1, 4, 4, 5, 5, 5])

        def call(name, timeout, check):
            calls.append(name)
            clock.sleep(min(2.9, timeout))
            check()
            return SimpleNamespace(res=0, robot_return="{" + str(next(modes)) + "}") if name == "RobotMode" else SimpleNamespace(res=0)

        status = RecoverySequence(call, lambda: True, lambda: False, lambda _: None, clock=clock, sleep=clock.sleep).run()
        self.assertLessEqual(clock(), 30)
        self.assertEqual(status["state"], "failed")

    def test_robot_mode_accepts_driver_payload_and_zero_error_envelope_only(self):
        for value in ("{5}", "0,{5},RobotMode();"):
            self.assertEqual(robot_mode(SimpleNamespace(robot_return=value)), 5)
        for value in (None, "5", "{5.0}", "{nan}", "{5,6}", "-1,{5},RobotMode();", "{5}garbage"):
            with self.subTest(value=value), self.assertRaises(ValueError):
                robot_mode(SimpleNamespace(robot_return=value))


class RouteTest(unittest.TestCase):
    def node(self):
        services = {ROUTE["namespace"] + "/" + name: ["dobot_msgs_v4/srv/" + name] for name in SERVICES}
        node = Mock()
        node.get_publishers_info_by_topic.return_value = [SimpleNamespace(topic_type="sensor_msgs/msg/JointState",
            node_name="selected", node_namespace="/", endpoint_gid=bytes.fromhex(ROUTE["state_gid"]))]
        node.get_node_names_and_namespaces.return_value = [("selected", "/")]
        node.get_service_names_and_types_by_node.side_effect = lambda *_: list(services.items())
        return node, services

    def test_route_requires_all_typed_services_from_one_provider_and_state_gid(self):
        node, services = self.node()
        self.assertEqual(arm_recovery_route(node, CONFIG), ROUTE)
        for name in SERVICES:
            path = ROUTE["namespace"] + "/" + name
            before = services.pop(path)
            self.assertIsNone(arm_recovery_route(node, CONFIG))
            services[path] = before
        node.get_node_names_and_namespaces.return_value.append(("other", "/"))
        self.assertIsNone(arm_recovery_route(node, CONFIG))

    def test_same_name_restart_changes_binding_and_duplicate_identity_is_rejected(self):
        node, _ = self.node()
        node.get_publishers_info_by_topic.return_value[0].endpoint_gid = bytes([2] * 16)
        self.assertNotEqual(arm_recovery_route(node, CONFIG), ROUTE)
        node.get_node_names_and_namespaces.return_value.append(("selected", "/"))
        self.assertIsNone(arm_recovery_route(node, CONFIG))


class InboxTest(unittest.TestCase):
    def test_duplicate_ipc_before_during_after_completion_never_reexecutes(self):
        inbox, replies = RecoveryInbox(CONFIG, threading.Event()), []
        message = {"type": "arm_recovery", "job_id": "job1", "binding": BINDING}
        send = lambda **value: replies.append(value)
        entered, release, done = threading.Event(), threading.Event(), threading.Event()
        executions = []

        def execute(binding, update, cancellation):
            executions.append(binding)
            entered.set()
            release.wait(1)
            update({**initial_status(), "state": "failed", "phase": "failed"})
            done.set()

        self.assertFalse(inbox.accept([], send=send))
        inbox.accept(message, send=send)
        inbox.accept(message, send=send)
        inbox.launch(execute, send=send)
        self.assertTrue(entered.wait(1))
        inbox.accept(message, send=send)
        inbox.launch(execute, send=send)
        inbox.accept({**message, "job_id": "other"}, send=send)
        self.assertEqual(replies[-1]["status"]["state"], "failed")
        release.set()
        self.assertTrue(done.wait(1))
        inbox.accept(message, send=send)
        inbox.launch(execute, send=send)
        inbox.close()
        self.assertEqual(len(executions), 1)

    def test_stdin_keeps_gripper_generation_inhibition_independent_of_recovery(self):
        stop, lost, replies = threading.Event(), threading.Event(), []
        inbox, commands = RecoveryInbox(CONFIG, stop), CommandInbox()
        with patch("core.ros2.worker.send", side_effect=lambda **value: replies.append(value)):
            stop_requested(io.BytesIO(b'[]\n{"type":"gripper_inhibit","generation":9}\n{"type":"stop"}\n'),
                           stop, lost, commands, inbox)
        self.assertTrue(stop.is_set())
        self.assertFalse(lost.is_set())
        self.assertEqual(replies[0]["type"], "gripper_inhibit_result")
        self.assertEqual(commands.minimum_generation, 9)

    def test_close_cancels_thread_without_retry(self):
        stop, entered = threading.Event(), threading.Event()
        inbox, results = RecoveryInbox(CONFIG, stop), []
        inbox.accept({"type": "arm_recovery", "job_id": "job1", "binding": BINDING}, send=lambda **_: None)

        def execute(binding, update, cancellation):
            def call(name, timeout, check):
                entered.set()
                stop.wait(1)
                check()
            RecoverySequence(call, lambda: True, stop.is_set, update).run()

        inbox.launch(execute, send=lambda **value: results.append(value))
        self.assertTrue(entered.wait(1))
        inbox.close()
        self.assertEqual(results[-1]["status"]["state"], "failed")
        self.assertEqual(results[-1]["status"]["actions"], ["Stop"])
        self.assertTrue(results[-1]["status"]["worker_stopped"])

    def test_cancel_before_launch_is_terminal_and_never_calls_executor(self):
        inbox, replies = RecoveryInbox(CONFIG, threading.Event()), []
        message = {"type": "arm_recovery", "job_id": "job1", "binding": BINDING}
        send = lambda **value: replies.append(value)
        inbox.accept(message, send=send)
        inbox.accept({**message, "type": "arm_recovery_cancel"}, send=send)
        execute = Mock()
        inbox.launch(execute, send=send)
        execute.assert_not_called()

    def test_cancel_before_start_fences_a_delayed_start_with_the_same_id(self):
        inbox, replies = RecoveryInbox(CONFIG, threading.Event()), []
        message = {"type": "arm_recovery", "job_id": "job1", "binding": BINDING}
        send = lambda **value: replies.append(value)
        inbox.accept({**message, "type": "arm_recovery_cancel"}, send=send)
        self.assertTrue(replies[-1]["status"]["worker_stopped"])
        inbox.accept(message, send=send)
        execute = Mock()
        inbox.launch(execute, send=send)
        execute.assert_not_called()
        self.assertEqual(replies[-1]["status"]["phase"], "cancelled")
        self.assertTrue(replies[-1]["status"]["worker_stopped"])
        inbox.accept(message, send=send)
        inbox.launch(execute, send=send)
        execute.assert_not_called()

    def test_cancel_running_job_stays_nonterminal_until_executor_cleanup_finishes(self):
        inbox, replies = RecoveryInbox(CONFIG, threading.Event()), []
        message = {"type": "arm_recovery", "job_id": "job1", "binding": BINDING}
        send = lambda **value: replies.append(value)
        entered, finishing, release = (threading.Event() for _ in range(3))

        def execute(binding, update, cancellation):
            entered.set()
            cancellation.event.wait(1)
            update({**initial_status(), "state": "failed", "phase": "cancelled"})
            finishing.set()
            release.wait(1)  # Represents node/executor cleanup after the sequence result.

        inbox.accept(message, send=send)
        inbox.launch(execute, send=send)
        self.assertTrue(entered.wait(1))
        inbox.accept({**message, "type": "arm_recovery_cancel"}, send=send)
        self.assertTrue(finishing.wait(1))
        self.assertFalse(replies[-1]["status"]["worker_stopped"])
        release.set()
        inbox._thread.join(1)
        self.assertEqual(replies[-1]["status"]["phase"], "cancelled")
        self.assertTrue(replies[-1]["status"]["worker_stopped"])


class ServiceCallTest(unittest.TestCase):
    def test_changed_route_still_awaits_an_issued_service_result_before_returning_failure(self):
        clock, cancellation = Clock(), RecoveryCancellation()
        client, future = Mock(), Mock()
        client.service_is_ready.return_value = True
        client.call_async.return_value = future
        future.done.side_effect = lambda: clock() >= .06

        def check():
            if clock() > 0:
                raise ValueError("route changed")

        with self.assertRaisesRegex(ValueError, "route changed"):
            call_service(client, object(), SimpleNamespace(spin_once=lambda **kw: clock.sleep(kw["timeout_sec"])),
                         3, check, cancellation, clock=clock)
        self.assertGreaterEqual(clock(), .06)
        client.remove_pending_request.assert_not_called()

    def test_cancellation_waits_for_an_issued_future_and_prevents_the_next_dispatch(self):
        clock, cancellation = Clock(), RecoveryCancellation()
        client = Mock()
        client.service_is_ready.return_value = True
        future = Mock()
        future.done.side_effect = lambda: clock() >= .06
        client.call_async.return_value = future

        def spin(*, timeout_sec):
            cancellation.cancel()
            clock.sleep(timeout_sec)

        def check():
            if cancellation.is_set():
                raise RecoveryCancelled("cancelled")

        executor = SimpleNamespace(spin_once=spin)
        with self.assertRaises(RecoveryCancelled):
            call_service(client, object(), executor, 3, check, cancellation, clock=clock)
        self.assertGreaterEqual(clock(), .06)
        self.assertLess(clock(), 3)
        client.remove_pending_request.assert_not_called()
        with self.assertRaises(RecoveryCancelled):
            call_service(client, object(), executor, 3, check, cancellation, clock=clock)
        self.assertEqual(client.call_async.call_count, 1)

    def test_unanswered_issued_call_has_its_original_timeout_after_cancellation(self):
        clock, cancellation = Clock(), RecoveryCancellation()
        client, future = Mock(), Mock()
        client.service_is_ready.return_value = True
        future.done.return_value = False
        client.call_async.return_value = future

        def spin(*, timeout_sec):
            cancellation.cancel()
            clock.sleep(timeout_sec)

        def check():
            if cancellation.is_set():
                raise RecoveryCancelled("cancelled")

        with self.assertRaises(TimeoutError):
            call_service(client, object(), SimpleNamespace(spin_once=spin), 3, check, cancellation, clock=clock)
        self.assertEqual(clock(), 3)
        client.remove_pending_request.assert_called_once_with(future)
        future.cancel.assert_called_once()

    def test_cancel_receipt_serializes_with_dispatch_and_blocks_every_later_call(self):
        cancellation = RecoveryCancellation()
        dispatched, release, cancelled = (threading.Event() for _ in range(3))

        def dispatch():
            dispatched.set()
            release.wait(1)

        writer = threading.Thread(target=lambda: cancellation.dispatch(dispatch))
        writer.start()
        self.assertTrue(dispatched.wait(1))
        receiver = threading.Thread(target=lambda: (cancellation.cancel(), cancelled.set()))
        receiver.start()
        self.assertFalse(cancelled.wait(.02))
        release.set()
        writer.join(1)
        receiver.join(1)
        self.assertTrue(cancelled.is_set())
        with self.assertRaises(RecoveryCancelled):
            cancellation.dispatch(lambda: self.fail("post-cancel dispatch"))


class ServiceTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.clock = Clock()
        self.service = RosService(temporary.name, lambda *_: None, "live", clock=self.clock)
        self.child = SimpleNamespace(alive=lambda: True, send=Mock(return_value=True))
        self.service._config = copy.deepcopy(CONFIG)
        self.service._generation = 7
        self.service._phase = "connected"
        self.service._graph = {"arm": True}
        self.service._arm_recovery_route = copy.deepcopy(ROUTE)
        self.service._child = self.child

    def test_binding_roundtrip_and_duplicate_start_sends_only_once(self):
        binding = self.service.arm_recovery_binding()
        self.assertEqual(binding, BINDING)
        self.service.start_arm_recovery("job", binding)
        self.service.start_arm_recovery("job", binding)
        self.child.send.assert_called_once()
        self.assertEqual(self.service.arm_recovery_status("job", binding)["state"], "running")
        binding["route"]["state_gid"] = "02" * 16
        self.assertEqual(self.service.arm_recovery_binding(), BINDING)

    def test_disconnected_or_changed_target_cannot_dispatch(self):
        self.service._phase = "disconnected"
        with self.assertRaises(ValueError):
            self.service.arm_recovery_binding()
        self.service._phase = "connected"
        changed = {**BINDING, "config_revision": "0" * 64}
        with self.assertRaises(ValueError):
            self.service.start_arm_recovery("job", changed)
        self.child.send.assert_not_called()

    def test_endpoint_change_fails_status_and_late_success_cannot_clear_failure(self):
        self.service.start_arm_recovery("job", BINDING)
        self.service._arm_recovery_route["state_gid"] = "02" * 16
        self.assertEqual(self.service.arm_recovery_status("job", BINDING)["state"], "failed")
        self.service._arm_recovery_route = copy.deepcopy(ROUTE)
        status = {**initial_status(), "state": "succeeded", "phase": "completed", "actions": ["Stop"], "robot_mode": 5,
                  "stop_evidence": {"requested": True, "acknowledged": True, "observed_stopped": True,
                                    "observation_ref": "RobotMode:5x3", "error": None}}
        self.service._message(7, {"type": "arm_recovery_status", "job_id": "job", "binding": BINDING, "status": status})
        self.assertEqual(self.service.arm_recovery_status("job", BINDING)["state"], "failed")

    def test_result_requires_stop_ack_and_observed_idle(self):
        self.service.start_arm_recovery("job", BINDING)
        malformed = {**initial_status(), "state": "succeeded", "robot_mode": 5}
        self.service._message(7, {"type": "arm_recovery_status", "job_id": "job", "binding": BINDING, "status": malformed})
        self.assertEqual(self.service.arm_recovery_status("job", BINDING)["state"], "running")
        self.clock.sleep(32)
        self.assertEqual(self.service.arm_recovery_status("job", BINDING)["state"], "failed")

    def test_worker_success_roundtrips_only_for_the_current_job_and_generation(self):
        self.service._arm_recovery_route = None
        self.service._message(7, {"type": "arm_recovery_route", "binding": ROUTE})
        self.service.start_arm_recovery("job", BINDING)
        status = {**initial_status(), "state": "succeeded", "phase": "completed", "actions": ["Stop"], "robot_mode": 5,
                  "stop_evidence": {"requested": True, "acknowledged": True, "observed_stopped": True,
                                    "observation_ref": "RobotMode:5x3", "error": None}}
        message = {"type": "arm_recovery_status", "job_id": "job", "binding": BINDING, "status": status}
        self.service._message(6, message)
        self.assertEqual(self.service.arm_recovery_status("job", BINDING)["state"], "running")
        self.service._message(7, message)
        self.assertEqual(self.service.arm_recovery_status("job", BINDING), status)

    def test_cancellation_uses_the_original_worker_and_waits_for_thread_stop_after_route_change(self):
        self.service.start_arm_recovery("job", BINDING)
        self.service._arm_recovery_route["state_gid"] = "02" * 16
        status = self.service.arm_recovery_status("job", BINDING)
        self.assertEqual(status["state"], "failed")
        self.assertFalse(status["worker_stopped"])
        self.service._generation = 8
        self.service._child = SimpleNamespace(alive=lambda: True, send=Mock())
        self.service.cancel_arm_recovery("job", BINDING)
        self.assertEqual(self.child.send.call_args.args[0]["type"], "arm_recovery_cancel")
        self.service._child.send.assert_not_called()
        self.assertEqual(self.service.arm_recovery_status("job", BINDING)["phase"], "cancelling")
        stopped = {**initial_status(), "state": "failed", "phase": "cancelled", "worker_stopped": True}
        self.service._message(7, {"type": "arm_recovery_status", "job_id": "job", "binding": BINDING, "status": stopped})
        final = self.service.arm_recovery_status("job", BINDING)
        self.assertEqual(final["phase"], "cancelled")
        self.assertTrue(final["worker_stopped"])

    def test_process_exit_is_thread_stop_evidence_but_cached_route_failure_is_not(self):
        self.service.start_arm_recovery("job", BINDING)
        self.service._arm_recovery_route = None
        self.assertFalse(self.service.arm_recovery_status("job", BINDING)["worker_stopped"])
        self.child.alive = lambda: False
        self.assertTrue(self.service.arm_recovery_status("job", BINDING)["worker_stopped"])


if __name__ == "__main__":
    unittest.main()
