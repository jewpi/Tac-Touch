"""Generic ROS contracts and lifecycle using fake graph/process objects only."""
import io
import json
import signal
import subprocess
import sys
import tempfile
import threading
import unittest
from contextlib import ExitStack
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, call, patch

from core.ros2.config import validate_config
from core.ros2.models import invalid_payload, joint_state_payload
from core.ros2 import worker

PORT = '/dev/serial/by-id/synthetic-gripper'


def custom(**overrides):
    return validate_config({'arm_driver': 'custom', 'gripper_driver': 'custom',
        'arm_topic': '/arm/joints', 'gripper_topic': '/hand/joints',
        'arm_launch': {'package': 'robot_driver', 'entry': 'arm.launch.py', 'arguments': {}},
        'gripper_launch': {'package': 'hand_driver', 'entry': 'hand_launch.py', 'arguments': {}},
        **overrides})


def graph_node(topics=None):
    node = Mock()
    node.get_publishers_info_by_topic.side_effect = lambda name: [SimpleNamespace(topic_type=t) for t in (topics or {}).get(name, [])]
    node.get_service_names_and_types.return_value = []
    node.get_node_names_and_namespaces.return_value = []
    return node


class GenericFeedbackTest(unittest.TestCase):
    def test_unknown_positions_preserve_names_without_claiming_model_or_units(self):
        result = joint_state_payload(['shoulder', 'finger_slide'], [1.2, 0.008], {'sec': 1, 'nanosec': 2}, 'my_arm')
        self.assertEqual(result['model'], 'joint_state')
        self.assertEqual(result['device_id'], 'my_arm')
        self.assertEqual(result['joint_positions'], {'shoulder': 1.2, 'finger_slide': 0.008})
        self.assertEqual(result['position_unit'], 'unknown')
        self.assertNotIn('joint_position_rad', result)
        for names, values in [([], []), (['x', 'x'], [0, 1]), (['x'], []), (['x'], [float('nan')]), (['x'], [True]), (['a'] * 257, [0] * 257)]:
            with self.subTest(names=names[:2]), self.assertRaises(ValueError):
                joint_state_payload(names, values, {'sec': 1, 'nanosec': 0}, 'arm')
        self.assertEqual(invalid_payload('joint_state', 'lost', device_id='arm')['joint_positions'], {})

    def test_custom_gripper_uses_joint_state_and_never_creates_or_queries_trigger(self):
        node = Mock()
        feedback = worker.Feedback(node, Mock(), custom())
        node.create_client.assert_not_called()
        feedback.set_graph({'arm': True, 'gripper': True, 'gripper_service': False})
        sample = SimpleNamespace(name=['finger'], position=[0.04], header=SimpleNamespace(stamp=SimpleNamespace(sec=1, nanosec=0)))
        feedback.gripper(sample)
        self.assertEqual(feedback.latest['gripper']['model'], 'joint_state')
        self.assertEqual(feedback.latest['gripper']['device_id'], 'gripper')
        feedback.query(100)
        sample.position = [float('inf')]
        feedback.gripper(sample)
        self.assertFalse(feedback.latest['gripper']['valid'])

    def test_graph_is_typed_unique_and_ignores_disabled_role(self):
        selected = custom(arm_driver='disabled', arm_launch=None)
        node = graph_node({'/arm/joints': ['bad', 'bad'], '/hand/joints': [worker.JOINT_TYPE]})
        self.assertEqual(worker.graph_snapshot(node, selected), {'arm': False, 'gripper': True, 'gripper_service': False})
        node.get_publishers_info_by_topic.assert_called_once_with('/hand/joints')
        for types in ([worker.GRIPPER_TYPE], [worker.JOINT_TYPE, worker.JOINT_TYPE]):
            with self.subTest(types=types), self.assertRaises(ValueError):
                worker.graph_snapshot(graph_node({'/hand/joints': types}), selected)
        self.assertEqual(worker.driver_plan({'arm': True, 'gripper': True, 'gripper_service': False}, custom()), [])
        self.assertEqual(worker.driver_plan({'arm': False, 'gripper': False, 'gripper_service': False}, custom(), ['arm']), ['arm'])
        with self.assertRaises(ValueError):
            worker.driver_plan({'arm': False, 'gripper': False, 'gripper_service': False}, selected, ['arm'])


class Ag95QueryTest(unittest.TestCase):
    def setUp(self):
        node = Mock()
        node.get_clock.return_value.now.return_value.to_msg.return_value = SimpleNamespace(sec=10, nanosec=0)
        self.feedback = worker.Feedback(node, Mock(), validate_config({}))
        self.client = node.create_client.return_value
        self.client.service_is_ready.return_value = True
        self.graph = {"arm": False, "gripper": False, "gripper_service": True}
        self.feedback.set_graph(self.graph)
        self.old = Mock()
        self.new = Mock()
        self.old.done.return_value = self.new.done.return_value = False
        self.client.call_async.side_effect = [self.old, self.new]

    @staticmethod
    def reading(position):
        return {"schema_version": 1, "init_state": 1, "grip_state": 0,
                "actual_position": position, "target_position": position, "force_percent": 20}

    def complete(self, pending, position):
        pending.done.return_value = True
        pending.result.return_value = SimpleNamespace(success=True, message=json.dumps(self.reading(position)))

    def test_nonresponding_request_is_removed_and_retried_at_bounded_rate(self):
        self.feedback.query(0)
        self.feedback.query(worker.QUERY_TIMEOUT - 0.01)
        self.client.call_async.assert_called_once()
        self.client.remove_pending_request.assert_not_called()
        self.feedback.query(worker.QUERY_TIMEOUT)
        self.client.remove_pending_request.assert_called_once_with(self.old)
        self.assertFalse(self.feedback.latest["gripper"]["valid"])
        retry = worker.QUERY_TIMEOUT + worker.QUERY_PERIOD
        self.feedback.query(retry - 0.01)
        self.client.call_async.assert_called_once()
        self.feedback.query(retry)
        self.assertEqual(self.client.call_async.call_count, 2)

        self.complete(self.old, 100)
        self.complete(self.new, 900)
        self.feedback.query(retry + 0.01)
        self.old.result.assert_not_called()
        self.assertEqual(self.feedback.latest["gripper"]["actual_position_raw"], 900)

    def test_each_service_reply_is_an_ordered_observation_at_the_query_period(self):
        replies = [Mock(), Mock(), Mock()]
        self.client.call_async.side_effect = replies
        with patch.object(worker, "send") as send:
            for index, pending in enumerate(replies):
                start = index * worker.QUERY_PERIOD
                self.feedback.query(start)
                self.complete(pending, 480 + index)
                self.feedback.query(start + 0.02)
        sent = [c.kwargs for c in send.call_args_list if c.kwargs.get("type") == "observation"]
        self.assertEqual([o["obs_seq"] for o in sent], [1, 2, 3])
        self.assertEqual([o["reading"]["actual_position"] for o in sent], [480, 481, 482])
        for index, o in enumerate(sent):
            self.assertAlmostEqual(o["requested_mono_s"], index * worker.QUERY_PERIOD)
            self.assertAlmostEqual(o["received_mono_s"], index * worker.QUERY_PERIOD + 0.02)
        # Three replies fit inside the -329 300ms freshness window.
        self.assertLessEqual(sent[-1]["received_mono_s"] - sent[0]["requested_mono_s"], 0.3)

    def test_failed_reply_is_not_an_observation(self):
        with patch.object(worker, "send") as send:
            self.feedback.query(0)
            self.old.done.return_value = True
            self.old.result.return_value = SimpleNamespace(success=False, message="")
            self.feedback.query(0.02)
        self.assertFalse(any(c.kwargs.get("type") == "observation" for c in send.call_args_list))
        self.assertFalse(self.feedback.latest["gripper"]["valid"])

    def test_successful_reply_reporting_invalid_state_is_not_an_observation(self):
        with patch.object(worker, "send") as send:
            self.feedback.query(0)
            self.old.done.return_value = True
            self.old.result.return_value = SimpleNamespace(success=True, message=json.dumps(
                {"schema_version": 1, "valid": False, "detail": "gripper not initialized"}))
            self.feedback.query(0.02)
        self.assertFalse(any(c.kwargs.get("type") == "observation" for c in send.call_args_list))
        self.assertEqual(self.feedback.obs_seq, 0)
        self.assertFalse(self.feedback.latest["gripper"]["valid"])

    def test_restarted_provider_can_reply_without_finishing_old_request(self):
        self.feedback.query(0)
        self.feedback.set_graph({**self.graph, "gripper_service": False})
        self.client.remove_pending_request.assert_called_once_with(self.old)
        self.feedback.set_graph(self.graph)
        self.feedback.query(worker.QUERY_PERIOD - 0.01)
        self.client.call_async.assert_called_once()
        self.feedback.query(worker.QUERY_PERIOD)
        self.complete(self.new, 750)
        self.feedback.query(worker.QUERY_PERIOD + 0.01)
        self.assertEqual(self.feedback.latest["gripper"]["actual_position_raw"], 750)
        self.old.result.assert_not_called()

    def test_topic_and_service_observations_coexist_without_reusing_old_query(self):
        self.feedback.query(0)
        self.feedback.set_graph({**self.graph, "gripper": True})
        self.client.remove_pending_request.assert_called_once_with(self.old)
        self.feedback.gripper(SimpleNamespace(data=json.dumps({
            **self.reading(500), "sample_stamp": {"sec": 1, "nanosec": 0},
        })))
        self.complete(self.old, 100)
        self.feedback.query(2)
        self.old.result.assert_not_called()
        self.assertEqual(self.client.call_async.call_count, 2)
        self.assertEqual(self.feedback.latest["gripper"]["actual_position_raw"], 500)
        self.complete(self.new, 510)
        with patch.object(worker, "send") as sent:
            self.feedback.query(2.01)
        self.assertEqual(sent.call_args.kwargs["type"], "observation")
        self.assertEqual(self.feedback.latest["gripper"]["actual_position_raw"], 510)


class DriverShutdownTest(unittest.TestCase):
    def test_shared_grace_and_force_attempt_do_not_skip_other_child(self):
        fast, stuck = Mock(), Mock()
        fast.poll.return_value = stuck.poll.return_value = None
        stuck.wait.side_effect = [
            subprocess.TimeoutExpired("test-driver", 11), subprocess.TimeoutExpired("test-driver", 1),
        ]
        with patch.object(worker.time, "monotonic", side_effect=[100, 100, 111]):
            with self.assertRaises(worker.DriverShutdownIncomplete):
                worker._stop_drivers([fast, stuck])
        for child in (fast, stuck):
            child.send_signal.assert_called_once_with(signal.SIGINT)
        self.assertEqual(stuck.wait.call_args_list, [call(11), call(1)])
        stuck.kill.assert_called_once_with()
        fast.wait.assert_called_once_with(0)

    def test_worker_exit_marks_forced_cleanup_without_driver_details(self):
        configure = io.BytesIO(b'{"type":"configure","action":"connect","config":{}}\n')
        with patch.object(worker.os, "fdopen", return_value=configure), \
                patch.object(worker.threading, "Thread"), \
                patch.object(worker, "run", side_effect=worker.DriverShutdownIncomplete("private details")), \
                patch.object(worker, "send") as send:
            self.assertEqual(worker.main(), worker.DRIVER_STOP_FAILED)
        self.assertEqual(worker.DRIVER_STOP_FAILED, 2)
        send.assert_called_once_with(type="error", detail="ROS driver shutdown required forced cleanup")


class LaunchTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        for package, entry in [('robot_driver', 'arm.launch.py'), ('hand_driver', 'hand_launch.py')]:
            path = self.root / 'share' / package / 'launch' / entry
            path.parent.mkdir(parents=True)
            path.write_text('# Synthetic launch fixture, never executed\n')
            path.chmod(0o644)
        packages = SimpleNamespace(get_package_share_directory=lambda package: str(self.root / 'share' / package),
            get_packages_with_prefixes=lambda: {'robot_driver': str(self.root), 'hand_driver': str(self.root)})
        self.patch = patch.dict(sys.modules, {'ament_index_python': SimpleNamespace(), 'ament_index_python.packages': packages})
        self.patch.start()
        self.addCleanup(self.patch.stop)

    def test_installed_launch_fixed_argv_named_arguments_and_preflight(self):
        config = custom(arm_launch={'package': 'robot_driver', 'entry': 'arm.launch.py', 'arguments': {'robot_ip': '192.0.2.4', 'use_sim_time': 'false'}})
        self.assertEqual(worker.driver_argv(config, 'arm'), ['ros2', 'launch', 'robot_driver', 'arm.launch.py', 'robot_ip:=192.0.2.4', 'use_sim_time:=false'])
        for entry in ['../arm.launch.py', 'missing.launch.py']:
            config['arm_launch']['entry'] = entry
            with self.subTest(entry=entry), self.assertRaises(ValueError):
                worker.driver_argv(config, 'arm')
        config['arm_launch']['entry'] = 'arm.launch.py'
        (self.root / 'share/robot_driver/launch/arm.launch.py').chmod(0o666)
        with self.assertRaisesRegex(ValueError, 'trusted'):
            worker.driver_argv(config, 'arm')

    def test_serial_placeholder_requires_stable_identity_and_occupancy(self):
        config = custom(gripper_port=PORT, gripper_launch={'package': 'hand_driver', 'entry': 'hand_launch.py', 'arguments': {'port': '$SERIAL_PORT'}})
        self.assertEqual(worker.driver_argv(config, 'gripper')[-1], 'port:=' + PORT)
        with ExitStack() as stack, patch.object(worker, '_lock_resource'), patch.object(worker, 'checked_port', return_value=(Path(PORT), 17)), patch.object(worker, '_check_unoccupied') as occupied:
            with self.assertRaisesRegex(ValueError, 'changed'):
                worker.prepare_drivers(config, ['gripper'], stack, 18)
            occupied.assert_not_called()
            worker.prepare_drivers(config, ['gripper'], stack, 17)
            occupied.assert_called_once_with(Path(PORT))
        with ExitStack() as stack, patch.object(worker, '_lock_resource'), patch.object(worker, 'checked_port') as checked:
            worker.prepare_drivers(custom(), ['arm'], stack, None)
            checked.assert_not_called()

    def test_occupancy_probe_passes_resolved_device_without_option_separator(self):
        device = self.root / "ttyUSB0"
        device.touch()
        alias = self.root / "gripper-adapter"
        alias.symlink_to(device)
        with patch.object(worker, "_command", return_value=SimpleNamespace(returncode=1, stderr="")) as probe:
            worker._check_unoccupied(alias)
        probe.assert_called_once_with(["/usr/bin/fuser", str(device)])

    def test_shared_recipe_is_rejected_before_starting_two_roles(self):
        config = custom()
        config['gripper_launch'] = config['arm_launch']
        with ExitStack() as stack, patch.object(worker, '_lock_resource') as lock:
            with self.assertRaisesRegex(ValueError, 'one selected role'):
                worker.prepare_drivers(config, ['arm', 'gripper'], stack, None)
            lock.assert_not_called()
        with self.assertRaisesRegex(ValueError, 'observe an existing'):
            worker.guard_shared_launch(config, ['gripper'], {'arm': True, 'gripper': False})
        worker.guard_shared_launch(config, ['arm'], {'arm': False, 'gripper': False})

    def test_discovery_is_typed_bounded_and_only_lists_installed_launch_files(self):
        node = graph_node()
        node.get_topic_names_and_types.return_value = [(f'/joints_{i}', [worker.JOINT_TYPE]) for i in range(300)] + [('/gripper', [worker.GRIPPER_TYPE]), ('/wrong', ['unrelated'])]
        node.get_service_names_and_types.return_value = [('/state', [worker.SERVICE_TYPE]), ('/other', ['wrong'])]
        result = worker.discover(node)
        self.assertEqual(len(result['arm_topics']), 256)
        self.assertEqual(result['gripper_joint_topics'], result['arm_topics'])
        self.assertEqual(result['gripper_topics'], ['/gripper'])
        self.assertEqual(result['gripper_services'], ['/state'])
        self.assertEqual(result['launch_files'], [{'package': 'hand_driver', 'entry': 'hand_launch.py'}, {'package': 'robot_driver', 'entry': 'arm.launch.py'}])

    def test_run_starts_only_selected_role_observes_both_and_cleans_child(self):
        config, stop = custom(), threading.Event()
        started = []
        node = graph_node()
        node.get_publishers_info_by_topic.side_effect = lambda topic: [SimpleNamespace(topic_type=worker.JOINT_TYPE)] if started and topic == '/arm/joints' else []
        child = Mock()
        child.poll.return_value = None
        child.wait.return_value = 0
        executor = Mock()
        ros = SimpleNamespace(init=Mock(), shutdown=Mock(), ok=lambda: True,
                              node=SimpleNamespace(Node=lambda *args, **kwargs: node))
        modules = {'rclpy': ros, 'rclpy.executors': SimpleNamespace(SingleThreadedExecutor=lambda: executor),
            'rclpy.qos': SimpleNamespace(qos_profile_sensor_data=object()),
            'sensor_msgs.msg': SimpleNamespace(JointState=type('JointState', (), {})),
            'std_msgs.msg': SimpleNamespace(String=type('String', (), {})),
            'std_srvs.srv': SimpleNamespace(Trigger=type('Trigger', (), {}))}
        def launch(argv, **kwargs):
            started.append(argv)
            return child
        def send(**message):
            if message['type'] == 'ready':
                self.assertEqual(message['owned'], ['arm'])
                stop.set()
        with patch.dict(sys.modules, modules), patch.object(worker, 'GRAPH_WAIT', 0), patch.object(worker, '_lock_resource'), patch.object(worker.subprocess, 'Popen', side_effect=launch), patch.object(worker, 'send', side_effect=send):
            worker.run(config, 'start', stop, targets=['arm'])
        self.assertEqual(started, [['ros2', 'launch', 'robot_driver', 'arm.launch.py']])
        self.assertEqual(node.create_subscription.call_count, 2)
        node.create_client.assert_not_called()
        child.send_signal.assert_called_once_with(signal.SIGINT)
        node.destroy_node.assert_called_once()
        ros.shutdown.assert_called_once()

        # A matching external endpoint is observed, even when the user selected Start.
        started.clear()
        child.reset_mock()
        node.reset_mock()
        stop.clear()
        node.get_publishers_info_by_topic.side_effect = lambda topic: [SimpleNamespace(topic_type=worker.JOINT_TYPE)]
        def existing_ready(**message):
            if message['type'] == 'ready':
                self.assertEqual(message['owned'], [])
                stop.set()
        with patch.dict(sys.modules, modules), patch.object(worker, 'GRAPH_WAIT', 0), patch.object(worker, '_lock_resource'), patch.object(worker.subprocess, 'Popen', side_effect=launch) as popen, patch.object(worker, 'send', side_effect=existing_ready):
            worker.run(config, 'start', stop, targets=['arm'])
        popen.assert_not_called()
        child.send_signal.assert_not_called()
        self.assertEqual(node.create_subscription.call_count, 2)
