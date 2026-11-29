"""Hold policy limits and publication boundaries, without device I/O."""
from dataclasses import replace
import unittest
from unittest.mock import patch

from core.control import ControlService, MockGripperAdapter
from core.control.hold_policy import (
    Evidence, FeedbackController, GripCommand, HoldCycle, HoldPolicySettings, MotionSample,
)


def sample(seq, now, score=1.0):
    row = {"slip_score": score, "sample_period_ms": 10, "overflow_count": 0,
           "slip_valid": 1, "slip_detected": int(score >= .2), "valid_count": 8,
           "left_fit_valid": 0, "right_fit_valid": 0}
    return MotionSample(row, now, now, seq, 1, .01)


class HoldPolicyValidationTests(unittest.TestCase):
    def test_rejects_invalid_policy_ranges(self):
        invalid = [
            ("feedback_settle_sec", 0), ("max_frame_period_ms", 0),
            ("max_sensor_sample_age_sec", 0), ("sensor_fault_abort_sec", 0),
            ("min_fit_baseline_mm", 0), ("position_relax_delay_sec", 0),
            ("position_relax_interval_sec", 0), ("position_relax_step", 0),
            ("position_feedback_max_close_delta", 0), ("slip_confirm_sample_count", 0),
            ("min_valid_sensor_count", 0), ("min_valid_sensor_count", 9),
            ("min_fit_sensor_count", 2), ("min_fit_sensor_count", 5),
            ("min_grip_position", 1001), ("position_relax_score_threshold", .21),
            ("translation_score_gain", .99), ("rotation_score_gain", .99),
            ("direction_aligned_gain", .99), ("direction_other_gain", .99),
        ]
        for name, value in invalid:
            with self.subTest(name=name, value=value), self.assertRaises(ValueError):
                settings = {name: value}
                if name == "position_feedback_max_close_delta":
                    settings["position_feedback_min_close_delta"] = 0
                HoldPolicySettings(**settings)

    def test_valid_edge_values_preserve_original_policy_contract(self):
        for fit_count in (3, 4):
            settings = HoldPolicySettings(min_fit_sensor_count=fit_count,
                min_valid_sensor_count=8, position_feedback_min_close_delta=0,
                position_relax_score_threshold=.2, source_time_guard_sec=0)
            self.assertEqual(settings.min_fit_sensor_count, fit_count)
        with self.assertRaises(ValueError):
            HoldPolicySettings(position_relax_step=True)
        with self.assertRaises(ValueError):
            HoldPolicySettings(feedback_settle_sec=float("inf"))

    def test_arm_rejects_incompatible_cycle_before_enabling(self):
        cases = [
            (HoldPolicySettings(min_grip_position=500, enable_position_relaxation=True), HoldCycle(363, 20, 16)),
            (HoldPolicySettings(min_grip_position=350), HoldCycle(363, 20, 16)),
            (HoldPolicySettings(), HoldCycle(363, 20, 8)),
            (HoldPolicySettings(), HoldCycle(363, 20, -1)),
            (HoldPolicySettings(), HoldCycle(363.0, 20, 16)),
            (HoldPolicySettings(), HoldCycle(363, 101, 16)),
            (HoldPolicySettings(), HoldCycle(1001, 20, 16)),
        ]
        for settings, cycle in cases:
            with self.subTest(cycle=cycle, minimum=settings.min_grip_position):
                policy = FeedbackController(settings)
                with self.assertRaises(ValueError):
                    policy.arm(cycle, 10)
                self.assertFalse(policy.enabled)
                self.assertIsNone(policy.propose(10))

    def test_failed_rearm_disarms_the_previous_cycle(self):
        policy = FeedbackController()
        policy.arm(HoldCycle(363, 20, 16), 10)
        with self.assertRaises(ValueError):
            policy.arm(HoldCycle(20, 20, 16), 11)
        self.assertFalse(policy.enabled)

    def test_targets_and_relaxation_stay_within_the_cycle(self):
        policy = FeedbackController(HoldPolicySettings(
            min_grip_position=347, enable_position_relaxation=True, position_relax_step=1000))
        policy.arm(HoldCycle(363, 20, 16), 10)
        for delta in (-1000, 0, 1, 16, 1000):
            with self.subTest(delta=delta):
                self.assertTrue(347 <= policy.target_position_for_close_delta(delta) <= 363)
        for seq, now in enumerate((10.1, 10.11, 10.12), 1):
            policy.ingest(sample(seq, now), now)
        close = policy.propose(10.12)
        self.assertEqual(close.position, 347)
        policy.commit(close, 10.12)
        # Quiet evidence after the settle interval permits return to the anchor.
        policy.ingest(sample(4, 11.8, 0), 11.8)
        policy.ingest(sample(5, 12.7, 0), 12.7)
        relax = policy.propose(12.7)
        self.assertEqual(relax.position, 363)
        policy.commit(relax, 12.7)
        self.assertIsNone(policy.propose(12.7))

    def test_commit_rejects_out_of_range_proposals_without_state_change(self):
        policy = FeedbackController()
        policy.arm(HoldCycle(363, 20, 16), 10)
        good = GripCommand(347, 20, "position", Evidence(1, 0, 0, 0, "raw"), 1)
        for value in (346, 364, True, 350.5):
            with self.subTest(position=value), self.assertRaises(ValueError):
                policy.commit(replace(good, position=value), 10.1)
            self.assertEqual((policy.position, policy.events), (363, 0))


class HoldPublicationTests(unittest.TestCase):
    def setUp(self):
        self.now = 10.0
        self.adapter = MockGripperAdapter()
        self.control = ControlService(lambda *args: None, self.adapter,
            clock=lambda: self.now, source_ready=lambda source: True)
        self.generation = self.control.claim("gripper0", "gui")["generation"]

    def start(self, **changes):
        body = {"source": "sensor:a", "anchor_position": 363, "force": 20,
                "max_close_delta": 16, "policy": "hold_motion"}
        body.update(changes)
        return self.control.start_correction("gripper0", "gui", self.generation, body)

    def test_invalid_start_preserves_owner_generation_and_lease(self):
        before = self.control.status("gripper0")
        for settings in (
            {"min_grip_position": 500, "enable_position_relaxation": True},
            {"min_grip_position": 350}, {"position_relax_step": 0},
        ):
            with self.subTest(settings=settings), self.assertRaises(ValueError):
                self.start(settings=settings)
            self.assertEqual(self.control.status("gripper0"), before)
        self.assertEqual(self.adapter.commands, [])

    def test_invalid_policy_proposal_never_publishes_and_revokes_correction(self):
        for position in (364, 346):
            with self.subTest(position=position):
                self.setUp()
                self.start()
                controller = self.control._devices["gripper0"].correction["controller"]
                command = GripCommand(position, 20, "position", Evidence(1, 0, 0, 0, "raw"), 1)
                self.now = 10.1
                with patch.object(controller, "propose", return_value=command):
                    self.control.on_motion("sensor:a", sample(1, self.now))
                self.assertEqual(self.adapter.commands, [])
                state = self.control.status("gripper0")
                self.assertIsNone(state["correction"])
                self.assertIsNone(state["owner"])

    def test_normal_relaxation_returns_to_anchor_without_opening_further(self):
        self.start(settings={"enable_position_relaxation": True, "position_relax_step": 1000})
        for seq in range(1, 31):
            self.now = 10 + seq / 10
            self.control.on_motion("sensor:a", sample(seq, self.now, 1 if seq <= 3 else 0))
        self.assertEqual([c["position"] for c in self.adapter.commands], [347, 363])
        self.assertTrue(all(347 <= c["position"] <= 363 for c in self.adapter.commands))
        self.assertIsNotNone(self.control.status("gripper0")["correction"])


if __name__ == "__main__":
    unittest.main()
