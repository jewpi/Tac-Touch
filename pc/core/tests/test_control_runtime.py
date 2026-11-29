"""Headless control boundaries with deterministic clocks and no hardware."""
import unittest

from core.control import ControlError, ControlLimits, ControlService, MockGripperAdapter
from core.control.hold_policy import FeedbackController, HoldCycle, MotionSample, HoldPolicySettings


class Clock:
    def __init__(self):
        self.value = 10.0

    def __call__(self):
        return self.value


class QueuedCorrectionAdapter(MockGripperAdapter):
    result = None

    def publish(self, command):
        super().publish(command)
        if command["command_id"].startswith(("motion:", "correction:")):
            self.result = {"command_id": command["command_id"], "outcome": "queued"}
            return self.result
        return {"outcome": "mock_published"}

    def publication(self):
        return self.result

    def pending(self):
        return self.result is not None and self.result["outcome"] == "queued"


class ControlTests(unittest.TestCase):
    def setUp(self):
        self.clock = Clock()
        self.events = []
        self.adapter = MockGripperAdapter()
        self.control = ControlService(lambda *args: self.events.append(args), self.adapter, clock=self.clock, source_ready=lambda source: True)

    def claim(self, key="gripper0", actor="gui"):
        return self.control.claim(key, actor)["generation"]

    def move(self, generation, **changes):
        values = dict(position=500, force=20, command_id="first")
        values.update(changes)
        return self.control.move("gripper0", "gui", generation, **values)

    def test_unconfigured_live_device_is_rejected(self):
        control = ControlService(lambda *args: None)
        with self.assertRaisesRegex(ControlError, "not configured"):
            control.claim("gripper0", "gui")

    def test_move_is_idempotent_and_publication_is_not_observation(self):
        generation = self.claim()
        first = self.move(generation)
        self.assertEqual(first, self.move(generation))
        self.assertEqual(len(self.adapter.commands), 1)
        self.assertFalse(first["physical_completion"])
        self.assertIsNone(self.control.status("gripper0")["observed_position"])
        with self.assertRaisesRegex(ControlError, "different contents"):
            self.move(generation, position=400)

    def test_owner_limits_expiration_and_untrusted_actor(self):
        generation = self.claim()
        with self.assertRaises(ControlError):
            self.control.claim("gripper0", "other")
        with self.assertRaises(ControlError):
            self.move(generation, force=True)
        replies = []
        self.control.handlers("other")["control/request"]({"action": "move", "owner": "gui", "generation": generation,
            "position": 400, "force": 20, "command_id": "forged"}, lambda *x: replies.append(x))
        self.assertEqual(replies[-1][0], "rejected")
        self.clock.value += 5
        with self.assertRaises(ControlError):
            self.move(generation)
        self.assertFalse(self.adapter.commands)

    def test_replay_rejects_live_adapter_even_with_verified_limits(self):
        class LiveAdapter(MockGripperAdapter):
            is_live = True
        live = LiveAdapter()
        control = ControlService(lambda *args: None, context="replay", clock=self.clock)
        control.register_device("real", live, ControlLimits(verified=True))
        with self.assertRaisesRegex(ControlError, "Replay"):
            control.claim("real", "gui")
        self.assertEqual(live.commands, [])

    def test_handoff_invalidates_old_commands_and_source_only(self):
        generation = self.claim()
        corrected = self.control.start_correction("gripper0", "gui", generation,
            {"source": "sensor:a", "anchor_position": 500, "force": 20})
        with self.assertRaises(ControlError):
            self.move(generation)
        # Original caller may renew its delegated lease, but cannot move it.
        self.control.renew("gripper0", "gui", corrected["generation"])
        self.control.register_device("second", MockGripperAdapter())
        second = self.claim("second")
        self.control.start_correction("second", "gui", second,
            {"source": "sensor:b", "anchor_position": 500, "force": 20})
        self.control.invalidate_source("sensor:a", "reconnected")
        self.assertIsNone(self.control.status("gripper0")["correction"])
        self.assertIsNotNone(self.control.status("second")["correction"])

    def test_detection_rejects_prestart_stale_duplicate_and_wrong_context(self):
        generation = self.claim()
        started = self.control.start_correction("gripper0", "gui", generation,
            {"source": "sensor:a", "anchor_position": 500, "force": 20, "max_close_delta": 2})
        payload = {"src_source": "sensor:a", "src_seq": 1, "t_host_us": 9_999_999,
                   "actionable": True, "state": "slip"}
        self.control.on_detection({"payload": payload})
        self.clock.value += 0.1
        payload["t_host_us"] = 10_100_000
        self.control.on_detection({"execution_context": "replay", "payload": payload})
        self.assertFalse(self.adapter.commands)
        self.control.on_detection({"payload": payload})
        self.control.on_detection({"payload": payload})
        self.assertEqual(len(self.adapter.commands), 1)
        self.assertEqual(self.adapter.commands[0]["position"], 499)
        self.clock.value += 0.3
        payload["src_seq"] = 2
        self.control.on_detection({"payload": payload})
        self.assertEqual(len(self.adapter.commands), 1)
        stopped = self.control.stop_correction("gripper0", "gui", started["generation"])
        with self.assertRaises(ControlError):
            self.move(started["generation"])
        self.move(stopped["generation"])

    def test_adapter_error_latches_uncertain_outcome(self):
        class Broken(MockGripperAdapter):
            def publish(self, command):
                raise OSError("lost transport")
        control = ControlService(lambda *x: None, Broken(), clock=self.clock)
        generation = control.claim("gripper0", "gui")["generation"]
        with self.assertRaisesRegex(ControlError, "uncertain"):
            control.move("gripper0", "gui", generation, position=500, force=20, command_id="x")
        with self.assertRaisesRegex(ControlError, "inspection"):
            control.claim("gripper0", "gui")

    def test_profile_readiness_and_source_generation_are_checked_inside_service(self):
        self.control.source_ready = lambda source: False
        generation = self.claim()
        with self.assertRaisesRegex(ControlError, "not ready"):
            self.control.start_correction("gripper0", "gui", generation,
                {"source": "sensor:a", "anchor_position": 500, "force": 20})
        self.control.source_ready = lambda source: {"ready": True, "seq": 20, "connection_generation": 3}
        self.control.start_correction("gripper0", "gui", generation,
            {"source": "sensor:a", "anchor_position": 500, "force": 20})
        self.clock.value += .1
        payload = {"src_source": "sensor:a", "src_seq": 21, "t_host_us": 10_100_000,
                   "actionable": True, "state": "slip", "connection_generation": 2}
        self.control.on_detection({"payload": payload})
        self.assertFalse(self.adapter.commands)
        payload["connection_generation"] = 3
        self.control.on_detection({"payload": payload})
        self.assertEqual(len(self.adapter.commands), 1)

    def test_standalone_correction_renews_from_fresh_input_and_expires_without_it(self):
        generation = self.claim()
        self.control.start_correction("gripper0", "gui", generation,
            {"source": "sensor:a", "anchor_position": 500, "force": 20})
        for seq in range(60):
            self.clock.value += .1
            self.control.on_detection({"payload": {"src_source": "sensor:a", "src_seq": seq,
                "t_host_us": int(self.clock.value * 1e6), "actionable": True, "state": "normal"}})
            self.control.tick()
        self.assertIsNotNone(self.control.status("gripper0")["correction"])
        self.clock.value += .8
        self.control.tick()
        self.assertIsNone(self.control.status("gripper0")["correction"])

    def test_verified_limits_alone_do_not_authorize_live_commands(self):
        class LiveAdapter(MockGripperAdapter):
            is_live = True
        self.control.register_device("live", LiveAdapter(), ControlLimits(verified=True))
        with self.assertRaisesRegex(ControlError, "authorization"):
            self.control.claim("live", "gui")

    def test_motion_start_sequence_handles_uint32_wrap(self):
        self.control.source_ready = lambda source: {"ready": True, "device_seq": 0xFFFFFFFD,
            "seq": 100, "connection_generation": 1, "input_format": "motion"}
        generation = self.claim()
        self.control.start_correction("gripper0", "gui", generation,
            {"source": "sensor:a", "anchor_position": 500, "force": 20, "policy": "hold_motion"})
        row = {"slip_score": 1, "sample_period_ms": 10, "overflow_count": 0,
               "slip_valid": 1, "slip_detected": 1, "valid_count": 8,
               "left_fit_valid": 0, "right_fit_valid": 0}
        for seq, now in ((0xFFFFFFFF, 10.1), (0, 10.11), (1, 10.12)):
            self.clock.value = now
            self.control.on_motion("sensor:a", MotionSample(row, now, now, seq, 1, .01), connection_generation=1)
        self.assertEqual(len(self.adapter.commands), 1)
        self.assertEqual(self.adapter.commands[0]["position"], 484)

    def start_managed_motion(self):
        self.control.source_ready = lambda _: {"ready": True, "device_seq": 0,
            "connection_generation": 1, "input_format": "motion"}
        actor = "scenario:test"
        generation = self.claim(actor=actor)
        self.control.move("gripper0", actor, generation, position=500, force=30, command_id="fixed-grasp")
        return self.control.start_correction("gripper0", actor, generation,
            {"source": "sensor:a", "anchor_position": 500, "force": 30, "policy": "hold_motion"})

    def feed_slip_motion(self, seq, now, source_time=None):
        self.clock.value = now
        row = {"slip_score": 1, "sample_period_ms": 10, "overflow_count": 0,
               "slip_valid": 1, "slip_detected": 1, "valid_count": 8,
               "left_fit_valid": 0, "right_fit_valid": 0}
        self.control.on_motion("sensor:a", MotionSample(row, now, source_time or now, seq, 1, .01),
                               connection_generation=1)

    def test_managed_motion_delay_resets_consecutive_evidence_without_a_timer_tick(self):
        self.start_managed_motion()
        self.feed_slip_motion(1, 10.10)
        self.feed_slip_motion(2, 10.11)
        self.feed_slip_motion(3, 10.32)
        self.feed_slip_motion(4, 10.33)
        self.assertEqual(len(self.adapter.commands), 1)
        self.feed_slip_motion(5, 10.34)
        self.assertEqual(self.adapter.commands[-1]["position"], 484)
        self.assertEqual(len(self.adapter.commands), 2)

    def test_managed_motion_expired_before_publish_retains_held_target_and_ownership(self):
        adapter = QueuedCorrectionAdapter()
        self.control.configure_device("gripper0", adapter)
        started = self.start_managed_motion()
        self.feed_slip_motion(1, 10.10)
        self.feed_slip_motion(2, 10.11)
        self.feed_slip_motion(3, 10.13, source_time=10.12)
        self.assertAlmostEqual(adapter.commands[-1]["expires_at"], 10.32)
        self.assertEqual(self.control.status("gripper0")["correction"]["position"], 500)

        self.clock.value = 10.33
        adapter.result = {**adapter.result, "outcome": "rejected", "not_published": True, "expired": True}
        self.control.tick()
        held = self.control.status("gripper0")
        self.assertEqual((held["owner"], held["generation"]), (started["owner"], started["generation"]))
        self.assertEqual(held["target"]["command_id"], "fixed-grasp")
        self.assertEqual(held["correction"]["position"], 500)

        self.feed_slip_motion(4, 10.34)
        self.feed_slip_motion(5, 10.35)
        self.assertEqual(len(adapter.commands), 2)
        self.feed_slip_motion(6, 10.36)
        adapter.result = {**adapter.result, "outcome": "published"}
        resumed = self.control.status("gripper0")
        self.assertEqual((resumed["correction"]["position"], resumed["correction"]["last_seq"]), (484, 6))

    def test_managed_bounded_step_counts_onset_once_after_confirmed_publication(self):
        adapter = QueuedCorrectionAdapter()
        self.control.configure_device("gripper0", adapter)
        actor = "scenario:test"
        generation = self.claim(actor=actor)
        self.control.move("gripper0", actor, generation, position=500, force=30, command_id="fixed-grasp")
        started = self.control.start_correction("gripper0", actor, generation,
            {"source": "sensor:a", "anchor_position": 500, "force": 30, "policy": "bounded_step"})

        def feed(seq, now, *, onset=1, state="slip"):
            self.clock.value = now
            measured = int(now * 1_000_000)
            self.control.on_detection({"payload": {"src_source": "sensor:a", "src_seq": seq,
                "t_host_us": measured, "source_time_us": measured - 20_000,
                "state": state, "actionable": True, "tip": "left", "onset_src_seq": onset}})

        feed(1, 10.10)
        self.assertAlmostEqual(adapter.commands[-1]["expires_at"], 10.28)
        self.clock.value = 10.29
        adapter.result = {**adapter.result, "outcome": "rejected", "expired": True, "not_published": True}
        state = self.control.status("gripper0")
        self.assertEqual((state["generation"], state["correction"]["position"]), (started["generation"], 500))
        self.assertEqual(state["target"]["command_id"], "fixed-grasp")

        feed(2, 10.30)
        feed(3, 10.31, state="normal")
        adapter.result = {**adapter.result, "outcome": "published"}
        feed(4, 10.32)
        self.assertEqual([command["position"] for command in adapter.commands], [500, 499, 499])
        feed(5, 10.33, onset=5)
        self.assertEqual(adapter.commands[-1]["position"], 498)
        adapter.result = {**adapter.result, "outcome": "rejected", "not_published": True}
        self.assertIsNone(self.control.status("gripper0")["correction"])

    def test_profile_commit_failure_preserves_grant_success_revokes_it(self):
        generation = self.claim()
        self.control.start_correction("gripper0", "gui", generation,
            {"source": "sensor:a", "anchor_position": 500, "force": 20})
        def fail():
            raise ValueError("disk failed")
        with self.assertRaises(ValueError):
            self.control.reconfigure_source("sensor:a", fail)
        self.assertIsNotNone(self.control.status("gripper0")["correction"])
        self.assertEqual(self.control.reconfigure_source("sensor:a", lambda: "version-2"), "version-2")
        self.assertIsNone(self.control.status("gripper0")["correction"])

    def test_mock_reset_clears_fault_without_publishing(self):
        self.control.reserve("gripper0", "scenario")
        self.control.unreserve("gripper0", "scenario")
        before = self.control.status("gripper0")
        self.assertEqual(before["fault"], "scenario state uncertain")
        self.events.clear()
        replies = []
        self.control.handlers()["control/request"]({"action": "reset", "device_key": "gripper0"},
                                                   lambda *x: replies.append(x))
        self.assertEqual(replies[-1][0], "applied")
        state = replies[-1][2]
        self.assertIsNone(state["fault"])
        self.assertIsNone(state["reserved_by"])
        self.assertEqual(state["generation"], before["generation"] + 1)
        self.assertEqual(self.events[0][0], "control/state")
        self.assertFalse(self.adapter.commands)
        self.claim()

    def test_reset_rejects_live_unknown_and_owned_devices(self):
        class LiveAdapter(MockGripperAdapter):
            is_live = True
        live = LiveAdapter()
        self.control.register_device("live", live, ControlLimits(verified=True))
        with self.assertRaisesRegex(ControlError, "not supported"):
            self.control.reset("live")
        with self.assertRaisesRegex(ControlError, "Unknown gripper"):
            self.control.reset("missing")
        self.claim()
        with self.assertRaisesRegex(ControlError, "Release command ownership"):
            self.control.reset("gripper0")
        self.assertFalse(live.commands or self.adapter.commands)

    def test_reset_keeps_a_running_scenario_reservation(self):
        self.control.reserve("gripper0", "scenario:hold-1")
        with self.assertRaisesRegex(ControlError, "running scenario"):
            self.control.reset("gripper0")
        self.assertEqual(self.control.status("gripper0")["reserved_by"], "scenario:hold-1")
        with self.assertRaisesRegex(ControlError, "in use"):
            self.control.reserve("gripper0", "other")


class HoldPolicyTests(unittest.TestCase):
    def sample(self, seq, time, score=1.0):
        row = {"slip_score": score, "sample_period_ms": 10, "overflow_count": 0,
               "slip_valid": 1, "slip_detected": 1, "valid_count": 8,
               "left_fit_valid": 0, "right_fit_valid": 0}
        return MotionSample(row, time, time, seq, 1, .01)

    def test_preserves_anchor_score_cooldown_and_commit_boundary(self):
        policy = FeedbackController()
        policy.arm(HoldCycle(500, 20, 16), 10.0)
        self.assertEqual(policy.score_close_delta(.2), 1)
        self.assertEqual(policy.score_close_delta(1), 16)
        # Pre-start measurement interval must not enter the confirmation count.
        policy.ingest(self.sample(1, 10.03), 10.03)
        self.assertEqual(policy.count, 0)
        for seq, time in [(2, 10.1), (3, 10.11), (4, 10.12)]:
            policy.ingest(self.sample(seq, time), time)
        proposal = policy.propose(10.12)
        self.assertEqual(proposal.position, 484)
        self.assertEqual(policy.events, 0)
        self.assertEqual(policy.position, 500)
        policy.commit(proposal, 10.12)
        self.assertEqual(policy.events, 1)
        policy.ingest(self.sample(5, 10.13), 10.13)
        self.assertIsNone(policy.propose(10.13))

    def test_settings_are_per_policy_and_invalid_values_rejected(self):
        first = FeedbackController(HoldPolicySettings(position_feedback_max_close_delta=4))
        second = FeedbackController()
        self.assertEqual(first.score_close_delta(1), 4)
        self.assertEqual(second.score_close_delta(1), 16)
        with self.assertRaises(ValueError):
            HoldPolicySettings(feedback_full_score=.1)


if __name__ == "__main__":
    unittest.main()
