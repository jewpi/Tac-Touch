"""Device-free control contracts; timing uses a deterministic monotonic clock."""

import unittest

from ag16095.controller import ControlError, GripperController, SlipSample
from ag16095.driver import (
    AG16095,
    FORCE_COMMAND,
    INIT_COMMAND,
    POSITION_COMMAND,
    GripState,
    InitState,
    MockRegisters,
)
from ag16095.model import Calibration, ControlSettings
from ag16095.transport import TransportError


class FakeClock:
    def __init__(self):
        self.now_ns = 1_000_000_000

    def __call__(self):
        return self.now_ns

    def advance_ms(self, milliseconds):
        self.now_ns += round(milliseconds * 1_000_000)


class ConstantPolicy:
    def __init__(self, target):
        self.target = target

    def propose(self, sample, feedback, settings):
        return self.target


class ControllerTests(unittest.TestCase):
    def setUp(self):
        self.clock = FakeClock()
        self.registers = MockRegisters(
            self.clock, movement_ms=5.0, initialization_ms=5.0
        )
        self.driver = AG16095(self.registers, self.clock)
        self.controller = GripperController(
            self.driver,
            ControlSettings(
                closing_direction=-1,
                min_command_interval_ms=1.0,
                motion_timeout_ms=50.0,
            ),
            clock=self.clock,
        )
        self.sequence = 0

    def ready(self):
        self.controller.initialize()
        self.clock.advance_ms(5)
        status = self.controller.poll()
        self.assertEqual(status["initialization"], "READY")
        return status

    def auto(self):
        self.ready()
        return self.controller.set_mode("auto")

    def slip(self, *, slipping=True, valid=True, age_ms=0):
        self.sequence += 1
        return self.controller.on_slip(
            SlipSample(
                self.sequence,
                self.clock() - round(age_ms * 1_000_000),
                slipping,
                valid,
            )
        )

    def finish_move(self):
        self.clock.advance_ms(5)
        return self.controller.poll()

    def position_writes(self):
        return [value for address, value in self.registers.writes if address == POSITION_COMMAND]

    def delay_register_write(self, address, delay_ms, *, after_ack=False):
        write_register = self.registers.write_register

        def delayed_write(register, value, *, before_send=None):
            if register == address and not after_ack:
                self.clock.advance_ms(delay_ms)
            write_register(register, value, before_send=before_send)
            if register == address and after_ack:
                self.clock.advance_ms(delay_ms)

        self.registers.write_register = delayed_write

    def test_initialization_ack_does_not_mean_ready(self):
        acknowledged = self.controller.initialize()
        self.assertEqual(acknowledged["outcome"], "initialization_acknowledged")
        self.assertEqual(acknowledged["initialization"], "UNKNOWN")
        self.assertTrue(acknowledged["initialization_requested"])
        self.assertEqual(self.registers.writes, [(INIT_COMMAND, 1)])
        with self.assertRaises(ControlError):
            self.controller.move_raw(790)
        self.assertEqual(self.controller.status()["initialization"], "INITIALIZING")
        self.clock.advance_ms(5)
        ready = self.controller.poll()
        self.assertEqual(ready["initialization"], "READY")
        self.assertFalse(ready["initialization_requested"])
        self.assertEqual(self.position_writes(), [])

    def test_initialization_is_not_repeated_while_device_is_busy(self):
        self.controller.initialize()
        with self.assertRaises(ControlError):
            self.controller.initialize()
        self.assertEqual(self.registers.writes, [(INIT_COMMAND, 1)])

    def test_initialize_does_not_write_after_poll_latches_drop_fault(self):
        self.ready()
        self.registers.grip = GripState.DROPPED
        before = list(self.registers.writes)
        with self.assertRaises(ControlError):
            self.controller.initialize()
        self.assertEqual(self.controller.mode, "fault")
        self.assertEqual(self.controller.fault, "object_dropped")
        self.assertEqual(self.registers.writes, before)

    def test_policy_calculation_cannot_use_expired_sensor_or_feedback(self):
        self.auto()
        clock = self.clock

        class SlowPolicy:
            def propose(self, sample, feedback, settings):
                clock.advance_ms(100)
                return feedback.position_raw - 5

        self.controller.policy = SlowPolicy()
        self.assertEqual(self.slip()["reason"], "sensor_expired_during_policy")
        self.assertEqual(self.position_writes(), [])
        self.controller.poll()
        self.controller.configure({"max_sensor_age_ms": 1000})
        self.assertIn("feedback is stale", self.slip()["reason"])
        self.assertEqual(self.position_writes(), [])

    def test_sensor_expiry_during_force_ack_skips_position_and_requires_new_sample(self):
        self.auto()
        before = self.controller.status()
        last_command_ns = self.controller.last_command_ns
        self.delay_register_write(FORCE_COMMAND, 11, after_ack=True)
        result = self.slip()
        self.assertEqual(result, {
            "action": "not_sent", "reason": "sensor_expired_before_send",
            "force_applied_before_expiry": True, "physical_completion_ms": None,
        })
        self.assertEqual(self.registers.writes, [(INIT_COMMAND, 1), (FORCE_COMMAND, 20)])
        state = self.controller.status()
        self.assertEqual(state["mode"], "auto")
        self.assertIsNone(state["fault"])
        self.assertEqual(state["outcome"], "position_not_sent")
        self.assertEqual(state["not_sent_reason"], "sensor_expired_before_send")
        self.assertTrue(state["force_applied_before_expiry"])
        self.assertEqual(state["target_position_raw"], before["target_position_raw"])
        self.assertFalse(state["pending"])
        self.assertEqual(self.controller.last_command_ns, last_command_ns)
        self.assertEqual(state["corrections"], 0)
        self.assertEqual(state["total_correction_raw"], 0)
        self.assertIsNone(state["command_ack_latency_ms"])
        self.assertIsNone(state["completion_observed_latency_ms"])

        self.controller.poll()
        duplicate = self.controller.on_slip(SlipSample(self.sequence, self.clock(), True))
        self.assertEqual(duplicate["reason"], "duplicate_or_out_of_order")
        self.assertEqual(self.position_writes(), [])
        result = self.slip()
        self.assertEqual(result["action"], "command_acknowledged")
        self.assertEqual(self.position_writes(), [795])
        self.assertEqual([write for write in self.registers.writes if write[0] == FORCE_COMMAND],
                         [(FORCE_COMMAND, 20)])
        self.assertEqual(self.controller.corrections, 1)
        self.assertEqual(self.controller.total_correction_raw, 5)

    def test_feedback_expiry_during_force_ack_blocks_automatic_position(self):
        self.auto()
        self.controller.configure({"max_sensor_age_ms": 100, "max_feedback_age_ms": 10})
        self.delay_register_write(FORCE_COMMAND, 11, after_ack=True)
        result = self.slip()
        self.assertEqual(result["action"], "not_sent")
        self.assertEqual(result["reason"], "feedback_expired_before_send")
        self.assertTrue(result["force_applied_before_expiry"])
        self.assertEqual(self.position_writes(), [])
        self.assertEqual(self.controller.mode, "auto")
        self.assertIsNone(self.controller.fault)
        self.assertIsNone(self.controller.target_raw)
        self.assertIsNone(self.controller.pending)
        self.assertIsNone(self.controller.last_command_ns)
        self.assertEqual(self.controller.corrections, 0)
        self.assertEqual(self.controller.total_correction_raw, 0)

    def test_feedback_expiry_during_force_ack_blocks_manual_position(self):
        self.ready()
        self.controller.configure({"max_feedback_age_ms": 10})
        self.delay_register_write(FORCE_COMMAND, 11, after_ack=True)
        state = self.controller.move_raw(790)
        self.assertEqual(state["outcome"], "position_not_sent")
        self.assertEqual(state["not_sent_reason"], "feedback_expired_before_send")
        self.assertTrue(state["force_applied_before_expiry"])
        self.assertEqual(state["mode"], "manual")
        self.assertIsNone(state["fault"])
        self.assertIsNone(state["target_position_raw"])
        self.assertFalse(state["pending"])
        self.assertIsNone(self.controller.last_command_ns)
        self.assertEqual(self.position_writes(), [])

    def test_cached_force_still_checks_position_send_deadline_and_preserves_prior_move(self):
        self.auto()
        self.slip()
        before = self.finish_move()
        last_command_ns = self.controller.last_command_ns
        self.delay_register_write(POSITION_COMMAND, 11)
        result = self.slip()
        self.assertEqual(result["action"], "not_sent")
        self.assertEqual(result["reason"], "sensor_expired_before_send")
        self.assertFalse(result["force_applied_before_expiry"])
        state = self.controller.status()
        self.assertEqual(self.position_writes(), [795])
        self.assertEqual(state["target_position_raw"], before["target_position_raw"])
        self.assertEqual(state["measured_position_raw"], before["measured_position_raw"])
        self.assertFalse(state["pending"])
        self.assertEqual(self.controller.last_command_ns, last_command_ns)
        self.assertEqual(state["corrections"], 1)
        self.assertEqual(state["total_correction_raw"], 5)
        self.assertEqual(state["mode"], "auto")
        self.assertIsNone(state["fault"])

    def test_expiry_before_force_write_sends_neither_register(self):
        self.auto()
        before = list(self.registers.writes)
        self.delay_register_write(FORCE_COMMAND, 11)
        result = self.slip()
        self.assertEqual(result["action"], "not_sent")
        self.assertEqual(result["reason"], "sensor_expired_before_send")
        self.assertFalse(result["force_applied_before_expiry"])
        self.assertEqual(self.registers.writes, before)
        self.assertEqual(self.controller.mode, "auto")
        self.assertIsNone(self.controller.pending)
        self.assertEqual(self.controller.corrections, 0)
        self.assertEqual(self.controller.total_correction_raw, 0)

    def test_position_send_at_sensor_and_feedback_deadline_is_allowed(self):
        self.auto()
        self.controller.configure({"max_feedback_age_ms": 10})
        self.delay_register_write(FORCE_COMMAND, 10, after_ack=True)
        result = self.slip()
        self.assertEqual(result["action"], "command_acknowledged")
        self.assertEqual(result["command_ack_latency_ms"], 10.0)
        self.assertEqual(self.position_writes(), [795])
        self.assertTrue(self.controller.status()["pending"])
        self.assertEqual(self.controller.corrections, 1)
        self.assertEqual(self.controller.total_correction_raw, 5)

    def test_position_transport_error_still_latches_fault_after_force_ack(self):
        self.auto()
        write_register = self.registers.write_register

        def broken_write(register, value, *, before_send=None):
            if register == POSITION_COMMAND:
                raise TransportError("position response lost")
            write_register(register, value, before_send=before_send)

        self.registers.write_register = broken_write
        with self.assertRaises(ControlError):
            self.slip()
        state = self.controller.status()
        self.assertEqual(state["mode"], "fault")
        self.assertEqual(state["fault"], "position response lost")
        self.assertEqual(state["outcome"], "communication_uncertain")
        self.assertIsNone(state["not_sent_reason"])
        self.assertEqual(state["corrections"], 0)
        self.assertEqual(state["total_correction_raw"], 0)
        before = list(self.registers.writes)
        self.assertEqual(self.slip()["reason"], "auto_disabled")
        self.assertEqual(self.registers.writes, before)

    def test_late_completion_poll_cannot_bypass_observation_timeout(self):
        self.auto()
        self.slip()
        self.clock.advance_ms(100)
        status = self.controller.poll()
        self.assertEqual(status["mode"], "fault")
        self.assertEqual(status["fault"], "motion_observation_timeout")
        self.assertTrue(status["pending"])
        self.assertIsNone(status["completion_observed_latency_ms"])
        self.assertEqual(status["measured_position_raw"], 795)

    def test_ack_target_and_measured_position_stay_distinct(self):
        self.ready()
        status = self.controller.move_raw(790)
        self.assertEqual(status["outcome"], "command_acknowledged")
        self.assertEqual(status["target_position_raw"], 790)
        self.assertEqual(status["measured_position_raw"], 800)
        self.assertTrue(status["pending"])
        self.assertIsNone(status["physical_completion_ms"])
        self.assertIsNone(status["completion_observed_latency_ms"])
        moving = self.controller.poll()
        self.assertEqual(moving["grip_state"], "MOVING")
        self.assertEqual(moving["measured_position_raw"], 800)
        self.assertTrue(moving["pending"])
        completed = self.finish_move()
        self.assertEqual(completed["measured_position_raw"], 790)
        self.assertEqual(completed["outcome"], "target_observed")
        self.assertFalse(completed["pending"])
        self.assertIsNone(completed["physical_completion_ms"])

    def test_settings_are_published_together_without_hardware_writes(self):
        self.auto()
        original = self.controller.settings
        before = list(self.registers.writes)
        status = self.controller.configure({"force_percent": 70, "correction_step_raw": 4})
        self.assertEqual(status["config_version"], 2)
        self.assertIsNot(self.controller.settings, original)
        self.assertEqual(self.controller.settings.force_percent, 70)
        self.assertEqual(self.controller.settings.correction_step_raw, 4)
        self.assertEqual(original.force_percent, 20)
        self.assertEqual(self.registers.writes, before)
        result = self.slip()
        self.assertEqual(result["target_position_raw"], 796)
        self.assertEqual(self.registers.writes[-2:], [(FORCE_COMMAND, 70), (POSITION_COMMAND, 796)])

    def test_invalid_settings_edit_is_atomic(self):
        self.ready()
        invalid_changes = [
            {"force_percent": True},
            {"force_percent": 19},
            {"force_percent": 101},
            {"force_percent": 50, "correction_step_raw": True},
            {"force_percent": 50, "min_command_interval_ms": False},
            {"force_percent": 50, "max_sensor_age_ms": float("nan")},
            {"force_percent": 50, "motion_timeout_ms": float("inf")},
            {"force_percent": 50, "unknown_setting": 1},
            {"min_position_raw": 900, "max_position_raw": 800},
            {"closing_direction": 0},
        ]
        for changes in invalid_changes:
            with self.subTest(changes=changes):
                old_settings = self.controller.settings
                old_version = self.controller.config_version
                old_writes = list(self.registers.writes)
                with self.assertRaises(ValueError):
                    self.controller.configure(changes)
                self.assertIs(self.controller.settings, old_settings)
                self.assertEqual(self.controller.config_version, old_version)
                self.assertEqual(self.registers.writes, old_writes)

    def test_pending_target_cannot_be_excluded_by_new_limits(self):
        self.ready()
        self.controller.move_raw(790)
        old_settings = self.controller.settings
        with self.assertRaises(ControlError):
            self.controller.configure({"min_position_raw": 795})
        with self.assertRaises(ControlError):
            self.controller.configure({"closing_direction": 1})
        self.assertIs(self.controller.settings, old_settings)
        self.assertEqual(self.position_writes(), [790])

    def test_direction_cannot_change_in_auto_mode(self):
        self.auto()
        with self.assertRaises(ControlError):
            self.controller.configure({"closing_direction": 1})
        self.assertEqual(self.controller.settings.closing_direction, -1)

    def test_applied_budgets_cannot_be_reduced_below_used_amount(self):
        self.auto()
        self.slip()
        self.finish_move()
        with self.assertRaises(ControlError):
            self.controller.configure({"max_total_correction_raw": 4})
        self.slip()
        self.finish_move()
        with self.assertRaises(ControlError):
            self.controller.configure({"max_corrections": 1})
        self.assertEqual(self.controller.corrections, 2)
        self.assertEqual(self.controller.total_correction_raw, 10)

    def test_force_command_range_is_twenty_to_one_hundred(self):
        self.ready()
        self.driver.move_raw(790, 20)
        self.driver.move_raw(780, 100)
        self.assertEqual(
            self.registers.writes[-4:],
            [(FORCE_COMMAND, 20), (POSITION_COMMAND, 790),
             (FORCE_COMMAND, 100), (POSITION_COMMAND, 780)],
        )
        for force in (0, 19, 101, True, 20.0, float("nan")):
            with self.subTest(force=force):
                before = list(self.registers.writes)
                with self.assertRaises(ValueError):
                    self.driver.move_raw(770, force)
                self.assertEqual(self.registers.writes, before)

    def test_duplicate_and_out_of_order_sensor_samples_never_reissue(self):
        self.auto()
        self.slip()
        self.finish_move()
        for sequence in (1, 0):
            result = self.controller.on_slip(SlipSample(sequence, self.clock(), True))
            self.assertEqual(result, {"action": "ignored", "reason": "duplicate_or_out_of_order"})
        self.assertEqual(self.position_writes(), [795])
        self.assertEqual(self.controller.corrections, 1)

    def test_invalid_stale_future_and_non_slip_samples_are_ignored(self):
        self.auto()
        cases = [
            ({"valid": False}, "invalid_sensor"),
            ({"age_ms": 10.001}, "stale_or_future_sensor"),
            ({"age_ms": -0.001}, "stale_or_future_sensor"),
            ({"slipping": False}, "no_slip"),
        ]
        for options, reason in cases:
            with self.subTest(reason=reason, options=options):
                result = self.slip(**options)
                self.assertEqual(result, {"action": "ignored", "reason": reason})
        self.assertEqual(self.position_writes(), [])
        self.assertEqual(self.controller.corrections, 0)

    def test_sensor_sample_types_are_explicit(self):
        for values in (
            (True, self.clock(), True, True),
            (1, True, True, True),
            (1, self.clock(), 1, True),
            (1, self.clock(), True, 1),
        ):
            with self.subTest(values=values), self.assertRaises(ValueError):
                SlipSample(*values)

    def test_pending_move_requires_new_feedback_before_next_correction(self):
        self.auto()
        self.slip()
        self.assertEqual(self.controller.poll()["grip_state"], "MOVING")
        self.clock.advance_ms(6)
        # The simulated hardware has had enough time; the engine has not observed it.
        result = self.slip()
        self.assertEqual(result["action"], "ignored")
        self.assertIn("previous move needs new device feedback", result["reason"])
        self.assertEqual(self.position_writes(), [795])
        self.controller.poll()
        result = self.slip()
        self.assertEqual(result["target_position_raw"], 790)
        self.assertEqual(self.position_writes(), [795, 790])

    def test_external_motion_and_stale_feedback_block_automatic_move(self):
        self.auto()
        self.registers.grip = GripState.MOVING
        self.controller.poll()
        result = self.slip()
        self.assertIn("not stationary", result["reason"])
        self.registers.grip = GripState.AT_POSITION
        self.controller.poll()
        self.clock.advance_ms(51)
        result = self.slip()
        self.assertIn("feedback is stale", result["reason"])
        self.assertEqual(self.position_writes(), [])

    def test_command_interval_remains_a_gate_after_completion(self):
        self.auto()
        self.controller.configure({"min_command_interval_ms": 20})
        self.slip()
        self.finish_move()
        result = self.slip()
        self.assertIn("command interval", result["reason"])
        self.clock.advance_ms(15)
        result = self.slip()
        self.assertEqual(result["action"], "command_acknowledged")

    def test_correction_count_limit(self):
        self.auto()
        self.controller.configure({"max_corrections": 2})
        for target in (795, 790):
            self.assertEqual(self.slip()["target_position_raw"], target)
            self.finish_move()
        result = self.slip()
        self.assertEqual(result["reason"], "correction_count_limit")
        self.assertEqual(self.position_writes(), [795, 790])
        self.assertEqual(self.controller.corrections, 2)

    def test_total_correction_limit(self):
        self.auto()
        self.controller.configure({"max_total_correction_raw": 7})
        self.slip()
        self.finish_move()
        result = self.slip()
        self.assertEqual(result["reason"], "total_correction_limit")
        self.assertEqual(self.position_writes(), [795])
        self.assertEqual(self.controller.total_correction_raw, 5)

    def test_verified_closing_direction_is_required(self):
        self.ready()
        self.controller.configure({"closing_direction": None})
        with self.assertRaises(ControlError):
            self.controller.set_mode("auto")
        self.assertEqual(self.position_writes(), [])

    def test_positive_direction_tightens_towards_larger_raw(self):
        self.ready()
        self.controller.configure({"closing_direction": 1})
        self.controller.set_mode("auto")
        self.assertEqual(self.slip()["target_position_raw"], 805)
        self.assertEqual(self.controller.total_correction_raw, 5)

    def test_minimum_and_maximum_position_limits_block_corrections(self):
        self.ready()
        self.controller.configure({"min_position_raw": 796})
        self.controller.set_mode("auto")
        self.assertEqual(self.slip()["reason"], "position_limit")
        self.controller.set_mode("manual")
        self.controller.configure({"closing_direction": 1, "max_position_raw": 804})
        self.controller.set_mode("auto")
        self.assertEqual(self.slip()["reason"], "position_limit")
        self.assertEqual(self.position_writes(), [])
        self.assertEqual(self.controller.corrections, 0)

    def test_custom_policy_cannot_bypass_direction_step_or_raw_validation(self):
        self.auto()
        for target in (801, 800, 794, True, 795.0, -1, 1001):
            with self.subTest(target=target):
                self.controller.policy = ConstantPolicy(target)
                before = list(self.registers.writes)
                with self.assertRaises((ControlError, ValueError)):
                    self.slip()
                self.assertEqual(self.registers.writes, before)
                self.assertEqual(self.controller.corrections, 0)

    def test_custom_policy_cannot_bypass_position_or_total_budget(self):
        self.auto()
        self.controller.configure({"min_position_raw": 796})
        self.controller.policy = ConstantPolicy(795)
        self.assertEqual(self.slip()["reason"], "position_limit")
        self.controller.configure({"min_position_raw": 0, "max_total_correction_raw": 4})
        self.assertEqual(self.slip()["reason"], "total_correction_limit")
        self.assertEqual(self.position_writes(), [])

    def test_link_fault_is_latched_despite_feedback_and_mode_requests(self):
        self.auto()
        self.registers.connected = False
        with self.assertRaises(ControlError):
            self.controller.poll()
        self.assertEqual(self.controller.status()["mode"], "fault")
        self.registers.connected = True
        self.assertEqual(self.controller.poll()["mode"], "fault")
        before = list(self.registers.writes)
        for action in (
            lambda: self.controller.set_mode("manual"),
            lambda: self.controller.set_mode("auto"),
            lambda: self.controller.set_mode("inhibited"),
            lambda: self.controller.configure({"force_percent": 30}),
            lambda: self.controller.move_raw(790),
            self.controller.initialize,
            self.controller.inhibit,
        ):
            with self.subTest(action=action), self.assertRaises(ControlError):
                action()
        self.assertEqual(self.slip()["reason"], "auto_disabled")
        self.assertEqual(self.registers.writes, before)

    def test_inhibit_and_unsupported_stop_never_write_hardware(self):
        self.ready()
        before = list(self.registers.writes)
        self.assertEqual(self.controller.inhibit()["mode"], "inhibited")
        with self.assertRaises(ControlError):
            self.controller.move_raw(790)
        with self.assertRaises(ControlError):
            self.controller.stop()
        self.assertEqual(self.registers.writes, before)
        self.assertFalse(self.controller.status()["physical_stop_supported"])

    def test_inhibit_does_not_claim_to_cancel_an_in_progress_move(self):
        self.ready()
        self.controller.move_raw(790)
        before = list(self.registers.writes)
        self.controller.inhibit()
        self.assertTrue(self.controller.status()["pending"])
        self.assertEqual(self.registers.writes, before)
        completed = self.finish_move()
        self.assertEqual(completed["mode"], "inhibited")
        self.assertEqual(completed["measured_position_raw"], 790)
        self.assertEqual(completed["outcome"], "target_observed")

    def test_contact_before_target_is_not_reported_as_target_reached(self):
        self.auto()
        self.controller.configure({"correction_step_raw": 100, "max_total_correction_raw": 100})
        self.assertEqual(self.slip()["target_position_raw"], 700)
        self.controller.poll()  # Observe movement before a contact stop.
        self.clock.advance_ms(2)
        self.registers.position = 780
        self.registers.grip = GripState.HOLDING
        self.registers.due_ns = 0
        status = self.controller.poll()
        self.assertEqual(status["target_position_raw"], 700)
        self.assertEqual(status["measured_position_raw"], 780)
        self.assertEqual(status["outcome"], "contact_stop_observed")
        self.assertFalse(status["pending"])
        self.assertEqual(status["completion_observed_latency_ms"], 2.0)
        self.assertIsNone(status["physical_completion_ms"])

    def test_old_holding_state_without_observed_motion_does_not_complete(self):
        self.ready()
        self.controller.move_raw(790)
        self.registers.grip = GripState.HOLDING
        self.registers.due_ns = 0
        status = self.controller.poll()
        self.assertTrue(status["pending"])
        self.assertEqual(status["outcome"], "command_acknowledged")

    def test_target_reached_uses_exact_measured_position(self):
        self.ready()
        self.controller.move_raw(790)
        self.registers.grip = GripState.AT_POSITION
        self.registers.position = 791
        self.registers.due_ns = 0
        self.assertTrue(self.controller.poll()["pending"])
        self.registers.position = 790
        status = self.controller.poll()
        self.assertFalse(status["pending"])
        self.assertEqual(status["outcome"], "target_observed")

    def test_motion_observation_timeout_latches_fault(self):
        self.ready()
        self.controller.configure({"motion_timeout_ms": 10})
        self.registers.movement_ns = 100_000_000
        self.controller.move_raw(790)
        self.clock.advance_ms(10)
        self.assertEqual(self.controller.status()["mode"], "manual")
        self.clock.advance_ms(0.001)
        status = self.controller.status()
        self.assertEqual(status["mode"], "fault")
        self.assertEqual(status["fault"], "motion_observation_timeout")
        self.assertTrue(status["pending"])
        self.clock.advance_ms(100)
        self.assertEqual(self.controller.poll()["mode"], "fault")
        with self.assertRaises(ControlError):
            self.controller.set_mode("manual")
        self.assertEqual(self.position_writes(), [790])

    def test_no_calibration_never_invents_a_millimetre_mapping(self):
        self.ready()
        status = self.controller.move_raw(500)
        self.assertIsNone(status["measured_gap_mm"])
        self.assertIsNone(status["target_gap_mm"])
        with self.assertRaises(ControlError):
            self.controller.move_gap_mm(47.5)
        self.assertEqual(self.position_writes(), [500])

    def test_calibrated_gap_move_and_conflicting_direction(self):
        calibration = Calibration(((100, 5.0), (500, 20.0), (900, 90.0)))
        self.controller = GripperController(
            self.driver, ControlSettings(closing_direction=-1),
            calibration=calibration, clock=self.clock,
        )
        self.ready()
        status = self.controller.move_gap_mm(12.5)
        self.assertEqual(status["target_position_raw"], 300)
        self.assertEqual(status["target_gap_mm"], 12.5)
        self.assertEqual(status["measured_gap_mm"], 72.5)
        with self.assertRaises(ValueError):
            GripperController(
                self.driver, ControlSettings(closing_direction=1),
                calibration=calibration, clock=self.clock,
            )


class CalibrationTests(unittest.TestCase):
    def test_increasing_calibration_interpolates_each_segment(self):
        calibration = Calibration(((100, 5), (500, 20), (900, 90)))
        self.assertEqual(calibration.closing_direction, -1)
        self.assertEqual(calibration.gap_mm(100), 5)
        self.assertEqual(calibration.gap_mm(300), 12.5)
        self.assertEqual(calibration.gap_mm(700), 55)
        self.assertEqual(calibration.position_raw(12.5), 300)
        self.assertEqual(calibration.position_raw(55), 700)

    def test_decreasing_calibration_interpolates_without_assuming_direction(self):
        calibration = Calibration(((100, 90), (500, 50), (900, 5)))
        self.assertEqual(calibration.closing_direction, 1)
        self.assertEqual(calibration.gap_mm(300), 70)
        self.assertEqual(calibration.gap_mm(700), 27.5)
        self.assertEqual(calibration.position_raw(70), 300)
        self.assertEqual(calibration.position_raw(27.5), 700)

    def test_unmeasured_ranges_are_not_extrapolated(self):
        calibration = Calibration(((100, 5), (900, 90)))
        self.assertIsNone(calibration.gap_mm(0))
        self.assertIsNone(calibration.gap_mm(1000))
        for gap in (0, 95):
            with self.subTest(gap=gap), self.assertRaises(ValueError):
                calibration.position_raw(gap)

    def test_calibration_rejects_invalid_points_and_query_types(self):
        invalid_points = (
            ((0, 0),),
            ((100, 5), (100, 90)),
            ((900, 5), (100, 90)),
            ((0, 5), (500, 20), (1000, 10)),
            ((0, 5), (1000, 5)),
            ((False, 5), (1000, 90)),
            ((0, float("nan")), (1000, 90)),
        )
        for points in invalid_points:
            with self.subTest(points=points), self.assertRaises(ValueError):
                Calibration(points)
        calibration = Calibration(((0, 0), (1000, 95)))
        for raw in (True, 500.0, -1, 1001):
            with self.subTest(raw=raw), self.assertRaises(ValueError):
                calibration.gap_mm(raw)
        for gap in (True, float("nan"), float("inf")):
            with self.subTest(gap=gap), self.assertRaises(ValueError):
                calibration.position_raw(gap)


class DriverFeedbackTests(unittest.TestCase):
    def test_invalid_register_feedback_is_a_transport_error(self):
        class InvalidRegisters:
            def __init__(self, values):
                self.values = values

            def read_registers(self, address, count):
                return self.values

        for values in ([1, 1], [3, 1, 800], [1, 4, 800], [1, 1, 1001], [True, 1, 800]):
            with self.subTest(values=values), self.assertRaises(TransportError):
                AG16095(InvalidRegisters(values), FakeClock()).read_feedback()


if __name__ == "__main__":
    unittest.main()
