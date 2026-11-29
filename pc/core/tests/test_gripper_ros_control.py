"""Real control/API path with a fake ROS worker/publisher. No ROS imports or devices."""
import tempfile
import threading
import time
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from core.application.runtime import ApplicationRuntime
from core.control.hold_policy import MotionSample
from core.gateway import Caller
from core.launcher.processes import wait_until
from core.ros2.config import validate_config
from core.ros2.gripper_control import CommandInbox, CommandSender, validate_control
from core.ros2.models import gripper_payload
from core.ros2 import worker


class Clock:
    value = 10.0
    def __call__(self): return self.value


class Publisher:
    count = 1
    def __init__(self): self.commands = []
    def get_subscription_count(self): return self.count
    def publish(self, message): self.commands.append(message.data)


def reading(position=500):
    return gripper_payload({"schema_version": 1, "init_state": 1, "grip_state": 2,
        "actual_position": position, "target_position": position, "force_percent": 30,
        "sample_stamp": {"sec": 10, "nanosec": 1}})


class InboxTest(unittest.TestCase):
    def setUp(self):
        self.clock, self.inbox, self.publisher = Clock(), CommandInbox(), Publisher()
        self.config = validate_control({"enabled": True})
        self.result = []
        self.message = {"type": "gripper_command", "command_id": "move-1", "generation": 3,
                        "position": 500, "force": 30, "expires_at": 10.2}

    def flush(self, **changes):
        args = dict(config=self.config, feedback=reading(), received_at=10,
                    publisher=self.publisher, string_type=SimpleNamespace,
                    send=lambda **result: self.result.append(result), clock=self.clock)
        self.inbox.publish(**{**args, **changes})

    def test_numeric_targets_encode_position_force_and_never_claim_physical_completion(self):
        self.inbox.accept(self.message); self.flush()
        self.assertEqual(self.publisher.commands, ["500,30"])
        self.assertEqual(self.result[-1]["outcome"], "published")
        self.assertFalse(self.result[-1]["observed"])

    def test_expired_inhibited_out_of_range_and_ambiguous_targets_never_publish(self):
        for changes in ({"expires_at": 9}, {"generation": 1}, {"position": 299}, {"force": 19},
                        {"force": True}, {"extra": "not accepted"}):
            with self.subTest(changes=changes):
                self.inbox.accept({"type": "gripper_inhibit", "generation": 2})
                self.inbox.accept({**self.message, **changes}); self.flush()
                self.assertEqual(self.result[-1]["outcome"], "rejected")
        for args in ({"received_at": 8}, {"feedback": {**reading(), "init_state": 0}},
                     {"exclusive": lambda: False}, {"config": validate_control({})}):
            self.inbox.accept(self.message); self.flush(**args)
            self.assertEqual(self.result[-1]["outcome"], "rejected")
        self.publisher.count = 2
        self.inbox.accept(self.message); self.flush()
        self.assertEqual(self.publisher.commands, [])

    def test_deadline_passed_during_route_check_is_distinct_from_route_failure(self):
        def route_check(_):
            self.clock.value = 10.21
            return True

        self.inbox.accept(self.message)
        self.flush(route_matches=route_check)
        self.assertTrue(self.result[-1]["not_published"])
        self.assertTrue(self.result[-1]["expired"])

        self.inbox.accept(self.message)
        self.flush(route_matches=lambda _: False)
        self.assertTrue(self.result[-1]["not_published"])
        self.assertNotIn("expired", self.result[-1])
        self.assertEqual(self.publisher.commands, [])

    def test_ag95_binds_control_automatically_and_other_drivers_stay_observation_only(self):
        automatic = validate_config({})["gripper_control"]
        self.assertTrue(automatic["enabled"])
        self.assertEqual((automatic["topic"], automatic["device_key"]), ("/gripper_cmd", "gripper0"))
        for driver in ("disabled", "custom"):
            self.assertFalse(validate_config({"gripper_driver": driver})["gripper_control"]["enabled"])
        for value in ({"enabled": True, "min_position": 1001}, {"min_force": 10},
                      {"enabled": 1}, {"topic": "/gripper_cmd; shell"}):
            with self.assertRaises(ValueError): validate_control(value)
        with self.assertRaises(ValueError):
            validate_config({"gripper_driver": "custom", "gripper_control": {"enabled": True}})
        with self.assertRaises(ValueError):
            validate_config({"gripper_control": {"enabled": True, "topic": "/gripper/state"}})

    def test_legacy_disabled_toggle_is_migrated_without_changing_saved_limits_or_route(self):
        previous = {"enabled": False, "topic": "/cell/gripper_cmd", "device_key": "gripper1",
                    "min_position": 400, "max_position": 900, "min_force": 30, "max_force": 70}
        current = validate_config({"gripper_control": previous})["gripper_control"]
        self.assertEqual(current, {**previous, "enabled": True})
        self.assertFalse(previous["enabled"])  # Normalization does not mutate a loaded profile.


class FeedbackCommandTest(unittest.TestCase):
    """Exercise the real worker's receive -> GUI flush -> command-check order."""
    def setUp(self):
        self.clock, self.publisher = Clock(), Publisher()
        self.feedback = worker.Feedback(SimpleNamespace(create_client=lambda *args: None),
                                        None, validate_config({}))
        self.graph = {"arm": False, "gripper": True, "gripper_service": False}
        self.feedback.set_graph(self.graph)

    def update(self, payload):
        with patch.object(worker.time, "monotonic", self.clock):
            self.feedback.update("gripper", payload)

    def flush_and_publish(self):
        with patch.object(worker, "send") as send:
            self.feedback.flush(self.clock())
            sent = send.call_count
        self.assertFalse(self.feedback.latest)  # GUI updates must stay coalesced.
        inbox, results = CommandInbox(), []
        inbox.accept({"type": "gripper_command", "command_id": "after-flush", "generation": 1,
                      "position": 500, "force": 30, "expires_at": self.clock() + .2})
        inbox.publish(validate_control({"enabled": True}),
            self.feedback.observed.get("gripper"),
            self.feedback.received.get("gripper"), self.publisher, SimpleNamespace,
            lambda **result: results.append(result), clock=self.clock)
        return sent, results[-1]

    def test_fresh_initialized_feedback_remains_usable_after_gui_flush(self):
        self.update(reading())
        sent, result = self.flush_and_publish()
        self.assertEqual(sent, 1)
        self.assertEqual(result["outcome"], "published", result)
        self.assertEqual(self.publisher.commands, ["500,30"])
        self.assertFalse(result["observed"])
        self.clock.value += .1
        sent, result = self.flush_and_publish()
        self.assertEqual(sent, 0)  # Reusing the observation must not re-emit a GUI frame.
        self.assertEqual(result["outcome"], "published", result)

    def test_flush_does_not_revive_stale_invalid_uninitialized_or_removed_feedback(self):
        for failure in ("stale", "duplicate_stamp", "invalid", "uninitialized", "removed"):
            with self.subTest(failure=failure):
                self.setUp()
                self.update(reading())
                if failure in ("stale", "duplicate_stamp"):
                    self.clock.value += 1.6
                    if failure == "duplicate_stamp":
                        self.update(reading())
                elif failure == "invalid":
                    self.update({**reading(), "valid": False})
                elif failure == "uninitialized":
                    self.update({**reading(), "init_state": 0,
                                 "sample_stamp": {"sec": 10, "nanosec": 2}})
                else:
                    self.feedback.set_graph({**self.graph, "gripper": False})
                _, result = self.flush_and_publish()
                self.assertEqual(result["outcome"], "rejected", result)
                self.assertEqual(self.publisher.commands, [])


class SenderTest(unittest.TestCase):
    def test_stalled_pipe_does_not_block_control_and_late_command_expires(self):
        entered, release, completed = threading.Event(), threading.Event(), threading.Event()
        clock = Clock(); inbox = CommandInbox(); publisher = Publisher(); results = []
        def send(message):
            entered.set(); release.wait(2)
            inbox.accept(message)
            inbox.publish(validate_control({"enabled": True}), reading(), clock(), publisher,
                          SimpleNamespace, lambda **result: results.append(result), clock=clock)
            completed.set()
            return True
        sender = CommandSender(send, lambda: None, clock=clock)
        self.addCleanup(sender.close); self.addCleanup(release.set)
        start = time.monotonic()
        outcome = sender.submit({"command_id": "one", "generation": 1, "position": 500, "force": 20, "expires_at": 15})
        self.assertLess(time.monotonic() - start, .2)
        self.assertEqual(outcome["outcome"], "queued")
        self.assertTrue(entered.wait(1))
        with self.assertRaises(ValueError):
            sender.submit({"command_id": "two", "generation": 1, "position": 499, "force": 20, "expires_at": 15})
        clock.value = 11.1
        self.assertIsNotNone(sender.snapshot()["fault"])
        release.set(); self.assertTrue(completed.wait(1))
        self.assertEqual(publisher.commands, [])
        self.assertEqual(results[-1]["outcome"], "rejected")


class RuntimeRosGripperTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory(); self.addCleanup(temporary.cleanup)
        self.runtime = ApplicationRuntime(lambda _: None, data_dir=Path(temporary.name), mode="live",
            opener=lambda _: self.fail("A serial device must never be opened"))
        self.clock, self.publisher, self.inbox = Clock(), Publisher(), CommandInbox()
        self.service = self.runtime.ros
        self.service._clock = self.clock; self.runtime.control.clock = self.clock
        self.service._config = validate_config({})  # No extra UI toggle/configuration is required.
        self.service._phase, self.service._generation = "connected", 1
        self.service._graph = {"arm": False, "gripper": True, "gripper_service": False}
        self.service._gripper_route = {"node_name": "gripper_node", "node_namespace": "/",
                                       "command_gid": "01" * 24, "state_gid": "02" * 24}
        self.child = SimpleNamespace(alive=lambda: True, returncode=0, send=self.send)
        self.service._child = self.child
        self.service._sup = SimpleNamespace(stop=lambda *args: True)
        self.feedback()
        self.runtime.control.source_ready = lambda _: {"ready": True, "seq": 0, "connection_generation": 1, "input_format": "csv"}
        self.runtime.workspace = {"mechanisms": [{"id": "g", "name": "gripper0", "model": "AG-160-95", "links": []}],
            "groups": [{"id": "S1", "name": "S1", "board": "a", "rows": 1, "cols": 2,
                        "channels": [0, 1], "kinds": {"0": "shear", "1": "shear"}, "mechanismId": "g", "link": "tip"}]}
        self.runtime.poll()
        self.assertTrue(wait_until(lambda: not self.runtime.control._devices["gripper0"].adapter.inhibition_pending(), 1))
        self.caller = Caller("gui", "test-operator", frozenset({"observe", "edit", "drive"}))
        self.addCleanup(self.runtime.close)

    def feedback(self, position=500):
        self.service._message(1, {"type": "feedback", "channel": "gripper", "payload": reading(position)})

    def send(self, message):
        self.inbox.accept(message, send=lambda **result: self.service._message(1, result))
        self.inbox.publish(self.service._config["gripper_control"], self.service._feedback.get("gripper"),
            self.service._samples.get("gripper"), self.publisher, SimpleNamespace,
            lambda **result: self.service._message(1, result), clock=self.clock)
        return True

    def call(self, kind, body, caller=None):
        answers = []
        self.runtime.handlers()[kind](body, lambda *answer: answers.append(answer), caller or self.caller)
        self.assertTrue(answers)
        return answers[-1]

    def claim(self):
        result = self.call("control/request", {"action": "claim", "device_key": "gripper0"})
        self.assertEqual(result[0], "applied", result)
        return result[2]["generation"]

    def test_gui_manual_move_and_automatic_correction_share_gripper_cmd_and_ownership(self):
        self.assertEqual(self.publisher.commands, [])  # Connecting/configuring never sends a target.
        generation = self.claim()
        result = self.call("control/request", {"action": "move", "device_key": "gripper0", "generation": generation,
            "position": 500, "force": 30, "command_id": "manual"})
        self.assertEqual(result[0], "applied", result)
        self.assertFalse(result[2]["physical_completion"])
        self.assertTrue(wait_until(lambda: self.publisher.commands == ["500,30"], 1))
        started = self.call("control/correction", {"action": "start", "device_key": "gripper0", "generation": generation,
            "source": "sensor:a", "policy": "bounded_step", "anchor_position": 500, "force": 100, "max_close_delta": 16})
        self.assertIn(started[0], ("accepted", "applied"), started)
        self.assertTrue(wait_until(lambda: not self.runtime.control.status("gripper0")["inhibition_pending"], 1))
        self.clock.value += .01
        self.runtime.control.on_detection({"execution_context": "live", "payload": {
            "src_source": "sensor:a", "src_seq": 1, "t_host_us": int(self.clock()*1e6), "connection_generation": 1,
            "tip": "left", "state": "slip", "actionable": True, "onset_src_seq": 1}})
        self.assertTrue(wait_until(lambda: self.publisher.commands[-1] == "499,100", 1))
        blocked = self.call("control/request", {"action": "move", "device_key": "gripper0", "generation": generation,
            "position": 600, "force": 30, "command_id": "conflict"})
        self.assertEqual(blocked[0], "rejected")
        self.assertEqual(self.publisher.commands, ["500,30", "499,100"])
        self.runtime.control.invalidate_source("sensor:a")
        self.assertIsNone(self.runtime.control.status("gripper0")["correction"])

    def test_scope_limits_feedback_and_connection_changes_block_new_commands(self):
        viewer = Caller("gui", "viewer", frozenset({"observe", "edit"}))
        self.assertEqual(self.call("control/request", {"action": "claim"}, viewer)[0], "rejected")
        self.assertEqual(self.call("ros/request", {"action": "save", "config": self.service._config}, viewer)[0], "rejected")
        generation = self.claim()
        result = self.call("control/request", {"action": "move", "generation": generation, "position": 299,
                                               "force": 20, "command_id": "range"})
        self.assertEqual(result[0], "rejected")
        approved = self.runtime.mcp_action_binding("control/request", {"action": "claim"})
        self.service._generation = 2
        answers = []
        self.runtime.run_mcp_action("control/request", {"action": "claim"}, True, approved,
            lambda: self.fail("An old ROS binding was used after approval"), lambda *answer: answers.append(answer))
        self.assertEqual(answers[0][0], "rejected")
        self.runtime.poll()
        self.assertIsNone(self.runtime.control.status("gripper0")["owner"])
        self.assertEqual(self.publisher.commands, [])

    def test_hold_motion_publishes_bounded_target_and_stop_returns_manual_ownership(self):
        self.runtime.control.source_ready = lambda _: {"ready": True, "device_seq": 0,
            "connection_generation": 1, "input_format": "motion"}
        started = self.call("control/correction", {"action": "start", "device_key": "gripper0",
            "generation": self.claim(), "source": "sensor:a", "policy": "hold_motion",
            "anchor_position": 500, "force": 30, "max_close_delta": 16})
        self.assertIn(started[0], ("accepted", "applied"), started)
        self.assertTrue(wait_until(lambda: not self.runtime.control.status("gripper0")["inhibition_pending"], 1))
        row = {"slip_score": 1, "sample_period_ms": 10, "overflow_count": 0,
               "slip_valid": 1, "slip_detected": 1, "valid_count": 8,
               "left_fit_valid": 0, "right_fit_valid": 0}
        for seq, now in ((1, 10.1), (2, 10.11), (3, 10.12)):
            self.clock.value = now
            self.runtime.control.on_motion("sensor:a", MotionSample(row, now, now, seq, 1, .01),
                                           connection_generation=1)
        self.assertTrue(wait_until(lambda: self.publisher.commands == ["484,30"], 1))
        stopped = self.call("control/correction", {"action": "stop", "device_key": "gripper0",
                                                   "generation": started[2]["generation"]})
        self.assertIn(stopped[0], ("accepted", "applied"), stopped)
        self.assertTrue(wait_until(lambda: self.runtime.control.status("gripper0")["owner"] == self.caller.caller_id, 1))
        self.assertFalse(self.runtime.control.status("gripper0")["inhibition_pending"])
        self.clock.value = 10.13
        self.runtime.control.on_motion("sensor:a", MotionSample(row, 10.13, 10.13, 4, 1, .01),
                                       connection_generation=1)
        self.assertEqual(self.publisher.commands, ["484,30"])

    def test_stale_feedback_stops_correction_and_cannot_replay_a_target(self):
        generation = self.claim()
        self.clock.value += 2
        self.runtime.control.tick()
        self.assertIsNone(self.runtime.control.status("gripper0")["owner"])
        result = self.call("control/request", {"action": "move", "generation": generation,
            "position": 500, "force": 20, "command_id": "stale"})
        self.assertEqual(result[0], "rejected")
        self.assertEqual(self.publisher.commands, [])

    def test_automatic_control_normalization_cannot_bypass_save_drive_permission(self):
        viewer = Caller("gui", "viewer", frozenset({"observe", "edit"}))
        self.service._config = validate_config({"gripper_driver": "disabled"})
        for config in ({"gripper_driver": "ag95"},
                       {"gripper_driver": "ag95", "gripper_control": {"enabled": False}}):
            with self.subTest(config=config):
                result = self.call("ros/request", {"action": "save", "config": config}, viewer)
                self.assertEqual(result[0], "rejected")
                self.assertIn("운전 권한", result[1])
        self.assertEqual(self.publisher.commands, [])


if __name__ == "__main__":
    unittest.main()
