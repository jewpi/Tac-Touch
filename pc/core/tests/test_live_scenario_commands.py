"""Managed live command state machines with fake observations; no ROS or ports."""
import copy
from types import SimpleNamespace
import unittest

from core.application.execution import ControlHandover, ApplicationRuns
from core.application import grasp_observation as evidence
from core.application.scenario_library import template_info
from core.control.service import ControlService, ControlLimits
from core.launcher.run_state import AUTO_OPEN_GRIPPER


TARGET = "gripper:gripper0"


class Adapter:
    is_live = True

    def __init__(self, owner):
        self.owner, self.commands = owner, []
        self.requested_generation = self.acked_generation = 0
        self.ack_automatically = True

    def publish(self, command):
        self.commands.append(dict(command))
        return {"outcome": "published", "observed": False}

    def observation(self):
        reading = self.owner.reading
        if not evidence.fresh(reading, self.owner.now):
            return None
        return {**reading, "actual_position_raw": reading["actual_position"]}

    def publication(self):
        return {"command_id": self.commands[-1]["command_id"], "outcome": "published"} if self.commands else None

    def inhibit(self, generation):
        self.requested_generation = generation
        if self.ack_automatically:
            self.acked_generation = generation

    def inhibition_complete(self, generation):
        return self.acked_generation >= generation

    def inhibition_pending(self):
        return self.acked_generation < self.requested_generation


class LiveScenarioCommandTest(unittest.TestCase):
    def setUp(self):
        self.now, self.seq, self.reading = 10.0, 0, None
        self.route = {"robot_source": "robot:arm0", "revision": "first"}
        self.ready = {"ready": True, "input_format": "motion", "connection_generation": 3,
                      "assignment_revision": "fixture-1", "seq": 12, "device_seq": 12}
        self.authorizations = []
        self.runtime = SimpleNamespace(mode="live", source_ready=lambda _: dict(self.ready),
            correction_sources=lambda _: ["sensor:giga"],
            authorize_scenario=lambda *args: self.authorizations.append(args),
            scenario_live_binding=lambda *_: copy.deepcopy(self.route))
        self.adapter = Adapter(self)
        self.control = self.runtime.control = ControlService(lambda *args: None, self.adapter, context="live",
            clock=lambda: self.now, source_ready=self.runtime.source_ready, live_authorizer=lambda *_: True)
        self.control._devices["gripper0"].limits = ControlLimits(300, 1000, 20, 100, verified=True)
        self.port = ControlHandover(self.runtime, lambda _: self.reading)
        self.port.manager = SimpleNamespace(_now=lambda: self.now)
        spec, plan_type, correction = template_info("hold-arm-v1")
        self.run = SimpleNamespace(run_id="r-live", spec=spec, args=vars(plan_type()), correction=correction,
            resources={TARGET: "reserved"}, devices={"robot": "robot:arm0", "gripper": TARGET},
            arm_binding=copy.deepcopy(self.route), state="running", phase="OPEN_BEFORE_PICK",
            handed_over=None, failure=None, grasp_lost=False)
        self.port.reserve(self.run)
        self.sample(1000, 20, advance=0)

    def sample(self, position, force, *, actual=None, state=1, advance=.1, link_gen=1, target=None):
        self.now += advance
        self.seq += 1
        self.reading = {"device_key": "gripper0", "schema_version": 1, "valid": True,
            "link_gen": link_gen, "obs_seq": self.seq, "requested_mono_s": self.now,
            "received_mono_s": self.now, "init_state": 1, "grip_state": state,
            "actual_position": position if actual is None else actual,
            "target_position": position if target is None else target, "force_percent": force}
        self.port.observe()

    def grip(self, command_id="initial"):
        self.run.phase = "GRASP"
        return self.port.grip(TARGET, self.run.run_id, position=self.run.args["grasp_position"], force=20, command_id=command_id)

    def confirmed_grip(self):
        self.assertEqual(self.grip(), (None, 0))
        for _ in range(12):
            self.sample(self.run.args["grasp_position"], 20)
            answer = self.grip()
            if answer[0] is not None:
                return answer
        self.fail("The fake fixed-position grasp did not settle")

    def handover(self, grasp):
        entry = self.port.grasps[TARGET]
        data = {"observation_ref": entry["observation_ref"], "inputs": copy.deepcopy(entry["inputs"])}
        return self.port.request(self.run.run_id, "grasp_ready", TARGET, *grasp, data)

    def test_auto_home_only_opens_an_observed_stationary_non_holding_gripper(self):
        self.assertIsNone(self.port.auto_home_open_force(TARGET, self.run.run_id))
        self.sample(423, 20)
        self.assertEqual(self.port.auto_home_open_force(TARGET, self.run.run_id), 20)
        for state in (evidence.MOVING, evidence.HOLDING, evidence.LOST):
            with self.subTest(state=state):
                self.sample(423, 20, state=state)
                with self.assertRaises(ValueError):
                    self.port.auto_home_open_force(TARGET, self.run.run_id)
        self.sample(423, 20, target=551)
        with self.assertRaises(ValueError):
            self.port.auto_home_open_force(TARGET, self.run.run_id)
        self.sample(423, 20)
        self.now += 1
        with self.assertRaises(ValueError):
            self.port.auto_home_open_force(TARGET, self.run.run_id)
        self.assertEqual(self.adapter.commands, [])

    def test_auto_home_open_publishes_once_and_requires_observed_completion(self):
        self.sample(423, 20)
        self.run.phase = AUTO_OPEN_GRIPPER
        self.run.auto_home_open_force = 20
        with self.assertRaisesRegex(ValueError, "registered home target"):
            self.port.open(TARGET, self.run.run_id, force=21, command_id="open")
        with self.assertRaises(ValueError):
            self.port.require_home_opening(self.run)
        self.assertIsNone(self.port.open(TARGET, self.run.run_id, command_id="open"))
        self.sample(720, 20, target=1000, state=evidence.MOVING)
        self.assertIsNone(self.port.open(TARGET, self.run.run_id, command_id="open"))
        with self.assertRaisesRegex(ValueError, "only issue one"):
            self.port.open(TARGET, self.run.run_id, command_id="other")
        with self.assertRaises(ValueError):
            self.port.require_home_opening(self.run)
        for _ in range(5):
            self.sample(1000, 20)
            opened = self.port.open(TARGET, self.run.run_id, command_id="open")
        self.assertTrue(opened["observed"])
        self.port.require_home_opening(self.run)
        self.assertEqual(len(self.adapter.commands), 1)

    def test_auto_home_after_stopped_cylinder_opens_before_confirming_home(self):
        self.sample(347, 100, state=evidence.HOLDING)
        self.port.remember_stopped_cylinder(self.run)
        self.assertEqual(self.port.auto_home_open_force(TARGET, self.run.run_id), 20)
        with self.assertRaises(ValueError):
            self.port.verify_home(TARGET, self.run.run_id)
        self.run.phase = AUTO_OPEN_GRIPPER
        self.run.auto_home_open_force = 20
        self.assertIsNone(self.port.open(TARGET, self.run.run_id, command_id="open"))
        self.assertNotIn(TARGET, self.port.stopped_cylinders)
        with self.assertRaises(ValueError):
            self.port.require_home_opening(self.run)
        for _ in range(5):
            self.sample(1000, 20)
            opened = self.port.open(TARGET, self.run.run_id, command_id="open")
        self.assertTrue(opened["observed"])
        self.port.require_home_opening(self.run)
        self.assertEqual(len(self.adapter.commands), 1)

    def test_stopped_cylinder_permission_is_bound_to_fresh_matching_gripper_state(self):
        self.sample(347, 100, state=evidence.HOLDING)
        self.port.remember_stopped_cylinder(self.run)
        for kwargs in ({"link_gen": 2}, {"target": 349}, {"actual": 351}, {"state": evidence.MOVING}):
            with self.subTest(kwargs=kwargs):
                self.sample(347, 100, **({"state": evidence.HOLDING} | kwargs))
                with self.assertRaises(ValueError):
                    self.port.auto_home_open_force(TARGET, self.run.run_id)
        self.sample(347, 100, state=evidence.HOLDING)
        actor = self.port.actor(self.run.run_id)
        self.control.claim("gripper0", actor)
        with self.assertRaises(ValueError):
            self.port.auto_home_open_force(TARGET, self.run.run_id)
        self.assertEqual(self.adapter.commands, [])

    def test_open_ack_is_pending_until_three_distinct_new_observations(self):
        self.assertIsNone(self.port.open(TARGET, self.run.run_id, command_id="open"))
        for _ in range(3):
            self.assertIsNone(self.port.open(TARGET, self.run.run_id, command_id="open"))
        self.assertEqual(len(self.adapter.commands), 1)
        for _ in range(5):
            self.sample(1000, 20)
            result = self.port.open(TARGET, self.run.run_id, command_id="open")
            if result is not None:
                break
        self.assertTrue(result["observed"])
        self.assertEqual(result["context"], "live")
        self.assertEqual(len(self.adapter.commands), 1)

    def test_original_grip_and_anchor_are_separate_observed_commands(self):
        grasp = self.confirmed_grip()
        self.assertEqual([(c["position"], c["force"]) for c in self.adapter.commands], [(363, 20), (363, 20)])
        self.assertEqual(self.grip(), grasp)
        self.assertEqual(len(self.adapter.commands), 2)
        self.assertEqual(self.port.grasps[TARGET]["inputs"], [{"source": "sensor:giga", "link_gen": 3, "seq": 12}])
        self.assertEqual(self.authorizations, [("scenario:r-live", "gripper0", True)])

    def test_force_transition_must_be_observed_before_correction_and_lift(self):
        grasp = self.confirmed_grip()
        self.assertEqual(self.handover(grasp), "accepted")
        self.assertIsNone(self.control.status("gripper0")["correction"])
        for _ in range(3):
            self.sample(363, 20)  # old force is fresh, but does not confirm force=100
            self.assertEqual(self.port.status(self.run.run_id, "grasp_ready", *grasp), "accepted")
        for _ in range(5):
            self.sample(363, 100)
            result = self.port.status(self.run.run_id, "grasp_ready", *grasp)
            if result == "applied":
                break
        self.assertEqual(result, "applied")
        correction = self.control.status("gripper0")["correction"]
        self.assertEqual((correction["policy"], correction["force"], correction["max_close_delta"]), ("hold_motion", 100, 16))
        self.assertTrue(self.port.detect_ready(TARGET))
        self.assertEqual(len(self.adapter.commands), 3)

    def set_sensor_stale(self, age=300_000, **changes):
        self.ready.update({"ready": False, "freshness_only": True, "sample_age_us": age, **changes})

    def restore_sensor(self):
        self.ready.update(ready=True, freshness_only=False, sample_age_us=20_000)

    def test_short_delay_between_anchor_and_force_waits_without_reissuing_commands(self):
        grasp = self.confirmed_grip()
        self.set_sensor_stale()
        self.assertEqual(self.handover(grasp), "accepted")
        self.assertTrue(self.run.sensor_wait)
        self.assertEqual(len(self.adapter.commands), 2)  # no force transition on stale input
        self.restore_sensor()
        self.assertEqual(self.port.status(self.run.run_id, "grasp_ready", *grasp), "accepted")
        self.assertEqual(len(self.adapter.commands), 3)
        self.set_sensor_stale()
        for _ in range(5):
            self.sample(363, 100)
            self.assertEqual(self.port.status(self.run.run_id, "grasp_ready", *grasp), "accepted")
        self.assertEqual(len(self.adapter.commands), 3)  # same force/anchor publication is still observed
        self.assertIsNone(self.control.status("gripper0")["correction"])
        self.restore_sensor()
        self.assertEqual(self.port.status(self.run.run_id, "grasp_ready", *grasp), "applied")
        self.assertFalse(self.run.sensor_wait)
        self.assertEqual(len(self.adapter.commands), 3)

    def test_grasp_loss_after_initial_position_stops_before_waiting_anchor_can_publish(self):
        self.use_grasp_loss_demo("hold-arm-v1", "demo_04_cylinder_water_off.py")
        self.assertEqual(self.grip(), (None, 0))
        self.set_sensor_stale()
        for _ in range(5):
            self.sample(363, 20)
            self.assertEqual(self.grip(), (None, 0))
        self.assertIn(TARGET, self.port.grasps)
        self.sample(363, 20, state=3)
        self.restore_sensor()
        with self.assertRaisesRegex(ValueError, "lost grasp"):
            self.grip()
        self.assertFalse(self.run.grasp_lost)
        self.assertEqual([c["command_id"] for c in self.adapter.commands], ["initial"])

    def test_changed_target_body_or_arm_binding_never_republishes(self):
        self.assertEqual(self.grip(), (None, 0))
        with self.assertRaisesRegex(ValueError, "registered run plan"):
            self.port.grip(TARGET, self.run.run_id, position=400, force=20, command_id="initial")
        self.route["revision"] = "replacement"
        with self.assertRaisesRegex(ValueError, "route changed"):
            self.grip()
        self.assertEqual(len(self.adapter.commands), 1)

    def test_connection_replacement_or_elapsed_feedback_never_confirms_an_open(self):
        self.assertIsNone(self.port.open(TARGET, self.run.run_id, command_id="open"))
        self.sample(1000, 20, link_gen=2)
        with self.assertRaisesRegex(ValueError, "connection changed"):
            self.port.open(TARGET, self.run.run_id, command_id="open")
        self.assertEqual(len(self.adapter.commands), 1)

    def test_sensor_assignment_change_prevents_force_transition(self):
        grasp = self.confirmed_grip()
        self.ready["assignment_revision"] = "replacement"
        self.assertEqual(self.handover(grasp), "rejected")
        self.assertEqual(len(self.adapter.commands), 2)

    def test_end_waits_for_inhibition_ack_and_revokes_live_run_permission(self):
        self.confirmed_grip()
        self.adapter.ack_automatically = False
        self.assertFalse(self.port.end_run(self.run.run_id))
        self.assertTrue(self.port.end_pending(self.run.run_id))
        self.assertEqual(self.authorizations[-1], ("scenario:r-live", "gripper0", False))
        self.adapter.acked_generation = self.adapter.requested_generation
        self.assertTrue(self.port.end_complete(self.run.run_id))
        self.assertFalse(self.port.end_pending(self.run.run_id))

    def test_end_before_first_command_still_requests_and_waits_for_inhibition(self):
        self.assertIsNone(self.control.status("gripper0")["owner"])
        self.adapter.ack_automatically = False
        self.assertFalse(self.port.end_run(self.run.run_id))
        self.assertGreater(self.adapter.requested_generation, 0)
        self.assertTrue(self.port.end_pending(self.run.run_id))
        self.assertEqual(self.adapter.commands, [])
        self.adapter.acked_generation = self.adapter.requested_generation
        self.assertTrue(self.port.end_complete(self.run.run_id))
        self.assertEqual(self.adapter.commands, [])

    def test_release_request_gets_a_final_reply_only_after_the_exact_fence_ack(self):
        self.confirmed_grip()
        self.adapter.ack_automatically = False
        answers = []
        status = self.control.status("gripper0")
        self.control.handlers("scenario:r-live")["control/request"](
            {"action": "release", "generation": status["generation"]}, lambda *answer: answers.append(answer))
        self.assertEqual([answer[0] for answer in answers], ["accepted"])
        self.assertTrue(answers[-1][2]["inhibition_pending"])
        self.control.tick()
        self.assertEqual(len(answers), 1)
        self.adapter.acked_generation = self.adapter.requested_generation
        self.control.tick()
        self.assertEqual([answer[0] for answer in answers], ["accepted", "applied"])
        self.assertFalse(answers[-1][2]["inhibition_pending"])
        self.assertIsNone(answers[-1][2]["owner"])

    def test_correction_stop_request_gets_final_reply_and_returns_the_owner(self):
        self.confirmed_grip()
        actor = "scenario:r-live"
        status = self.control.start_correction("gripper0", actor,
            self.control.status("gripper0")["generation"], {"source": "sensor:giga", "policy": "hold_motion",
                "anchor_position": 363, "force": 100, "max_close_delta": 16})
        self.adapter.ack_automatically = False
        answers = []
        self.control.handlers(actor)["control/correction"](
            {"action": "stop", "generation": status["generation"]}, lambda *answer: answers.append(answer))
        self.assertEqual([answer[0] for answer in answers], ["accepted"])
        self.adapter.acked_generation = self.adapter.requested_generation
        # ACK can arrive after tick's device refresh, just before pending replies settle.
        self.control._settle_inhibition_replies()
        self.assertEqual([answer[0] for answer in answers], ["accepted", "applied"])
        self.assertEqual(answers[-1][2]["owner"], actor)
        self.assertIsNone(answers[-1][2]["correction"])

    def test_missing_fence_ack_has_a_final_timeout_response(self):
        self.confirmed_grip()
        self.adapter.ack_automatically = False
        answers = []
        self.control.handlers("scenario:r-live")["control/request"](
            {"action": "release", "generation": self.control.status("gripper0")["generation"]},
            lambda *answer: answers.append(answer))
        self.now += 3.1
        self.control.tick()
        self.assertEqual([answer[0] for answer in answers], ["accepted", "rejected"])
        self.assertIn("timeout", answers[-1][1])
        self.control.tick()
        self.assertEqual(len(answers), 2)

    def test_new_generation_cannot_confirm_an_old_release(self):
        self.confirmed_grip()
        self.adapter.ack_automatically = False
        answers = []
        self.control.handlers("scenario:r-live")["control/request"](
            {"action": "release", "generation": self.control.status("gripper0")["generation"]},
            lambda *answer: answers.append(answer))
        self.control.inhibit_actor("scenario:r-live", "new stop")
        self.adapter.acked_generation = self.adapter.requested_generation
        self.control.tick()
        self.assertEqual([answer[0] for answer in answers], ["accepted", "rejected"])
        self.assertIn("generation changed", answers[-1][1])

    def test_first_feedback_delay_does_not_latch_a_permanent_fault(self):
        ready = [False]
        calls = []
        def health():
            calls.append(ready[0])
            return {"error": None if ready[0] else "Waiting for initial feedback", "temporary": not ready[0]}
        self.adapter.health = health
        self.adapter.error = lambda: None if ready[0] else "Waiting for initial feedback"
        self.assertIsNone(self.control.status("gripper0")["fault"])
        self.assertEqual(calls, [False])  # one coherent classification per state lookup
        with self.assertRaisesRegex(ValueError, "initial feedback"):
            self.control.claim("gripper0", "scenario:r-live")
        ready[0] = True
        self.assertEqual(self.control.claim("gripper0", "scenario:r-live")["owner"], "scenario:r-live")
        self.assertIsNone(self.control.status("gripper0")["fault"])

    def test_live_api_result_contains_observed_grasp_and_sensor_boundary(self):
        grasp = self.confirmed_grip()
        manager = SimpleNamespace(runtime=self.runtime, handover=self.port,
            _runs={self.run.run_id: self.run}, _need=lambda *args: None,
            grip_for=lambda caller, target, operation: operation(target))
        caller = SimpleNamespace(run_id=self.run.run_id, allows=lambda _: True)
        answers = []
        ApplicationRuns.grip_handler(manager, {"action": "grip", "target_source": TARGET,
            "position": 363, "force": 20, "command_id": "initial"}, lambda *answer: answers.append(answer), caller)
        status, _, result = answers[-1]
        self.assertEqual(status, "applied")
        self.assertEqual((result["grasp_id"], result["handover_gen"]), grasp)
        self.assertEqual((result["context"], result["observed"]), ("live", True))
        self.assertTrue(result["observation_ref"])
        self.assertEqual(result["inputs"][0]["source"], "sensor:giga")

    def test_pick_place_return_waits_for_ack_then_opens_with_the_correction_force(self):
        spec, plan_type, correction = template_info("pick-place-1cycle-v1")
        self.run.spec, self.run.args, self.run.correction = spec, vars(plan_type()), correction
        self._assert_observed_open_after_fence()

    def test_cylinder_open_requires_placement_ack_and_observed_release(self):
        self.run.args.update(hold_seconds=30, release_after_hold=True)
        self.run.phase = "RELEASE"
        self.run.hold_placement_ref = None
        with self.assertRaisesRegex(ValueError, "return to the pick position"):
            self.port.open(TARGET, self.run.run_id, force=100, command_id="release-open")
        self.run.hold_placement_ref = "observed-placement"
        self._assert_observed_open_after_fence()
        self.port.require_opening(self.run, 1000)

    def use_grasp_loss_demo(self, template_id, file_name):
        spec, plan_type, correction = template_info(template_id)
        correction["settings"].update(enable_position_feedback=False, enable_position_relaxation=False)
        self.run.spec, self.run.args, self.run.correction = spec, vars(plan_type()), correction
        self.run.args["allow_grasp_loss"] = True
        self.run.saved_scenario = {"file_name": file_name}

    def test_egg_off_records_loss_and_completes_observed_release(self):
        self.use_grasp_loss_demo("pick-place-1cycle-v1", "demo_01_egg_light_off.py")
        self._assert_observed_open_after_fence(grasp_loss_phase="TRANSFER")

    def test_cylinder_off_records_loss_and_completes_observed_release(self):
        self.use_grasp_loss_demo("hold-arm-v1", "demo_04_cylinder_water_off.py")
        self.run.args.update(hold_seconds=15, release_after_hold=True)
        self.run.hold_placement_ref = "observed-placement"
        self._assert_observed_open_after_fence(grasp_loss_phase="HOLD")
        self.port.require_opening(self.run, 1000)

    def test_feedback_on_preserves_the_grasp_loss_failure(self):
        self.use_grasp_loss_demo("hold-arm-v1", "demo_04_cylinder_water_off.py")
        self.run.correction["settings"]["enable_position_feedback"] = True
        self.run.args["allow_grasp_loss"] = False
        self.confirmed_handover()
        self.run.phase = "HOLD"
        self.sample(self.run.args["grasp_position"], 100, state=evidence.LOST)
        with self.assertRaisesRegex(ValueError, "lost grasp"):
            self.port.monitor_grasp(self.run)
        self.assertFalse(self.run.grasp_lost)

    def test_connection_change_still_fails_after_recorded_grasp_loss(self):
        self.use_grasp_loss_demo("hold-arm-v1", "demo_04_cylinder_water_off.py")
        grasp = self.confirmed_handover()
        self.run.phase = "HOLD"
        self.sample(self.run.args["grasp_position"], 100, state=evidence.LOST)
        self.assertTrue(self.run.grasp_lost)
        self.now += .4
        self.port.observe()  # the previously accepted loss report has remained cached
        self.assertEqual(self.port.current_grasp(TARGET), grasp)
        self.sample(self.run.args["grasp_position"], 100, state=evidence.LOST, link_gen=2)
        with self.assertRaisesRegex(ValueError, "connection changed"):
            self.port.monitor_grasp(self.run)

    def test_final_open_waits_through_loss_without_suppressing_timeout(self):
        watch = evidence.CommandWatch(self.now, 1000, 100, 1, wait_through_grasp_loss=True)
        for _ in range(4):
            self.sample(1000, 100, state=evidence.LOST)
            self.assertIsNone(watch.feed(self.reading, self.now))
        self.assertIsNone(watch.failure)
        watch.feed(None, self.now + evidence.COMMAND_OBSERVATION_TIMEOUT_S)
        self.assertEqual(watch.failure_code, "TIMEOUT")

    def confirmed_handover(self):
        grasp = self.confirmed_grip()
        self.assertEqual(self.handover(grasp), "accepted")
        for _ in range(5):
            self.sample(self.run.args["grasp_position"], 100)
            if self.port.status(self.run.run_id, "grasp_ready", *grasp) == "applied":
                self.run.handed_over = grasp[0]
                return grasp
        self.fail("The fake handover did not settle")

    def _assert_observed_open_after_fence(self, *, grasp_loss_phase=None):
        grasp = self.confirmed_handover()
        if grasp_loss_phase is not None:
            self.run.phase = grasp_loss_phase
            self.sample(self.run.args["grasp_position"], 100, state=evidence.LOST)
            self.port.monitor_grasp(self.run)
            self.assertTrue(self.run.grasp_lost)
            self.assertEqual(self.port.current_grasp(TARGET), grasp)
        self.run.phase = "RELEASE"
        self.adapter.ack_automatically = False
        self.assertEqual(self.port.request(self.run.run_id, "release_requested", TARGET, *grasp,
                                          {"observation_ref": "observed-placement"}), "accepted")
        with self.assertRaises(ValueError):
            self.port.open(TARGET, self.run.run_id, force=100, command_id="release-open")
        self.adapter.acked_generation = self.adapter.requested_generation
        self.assertEqual(self.port.status(self.run.run_id, "release_requested", *grasp), "applied")
        self.run.handed_over = None
        self.assertIsNone(self.port.open(TARGET, self.run.run_id, force=100, command_id="release-open"))
        if grasp_loss_phase is not None:
            for _ in range(4):
                self.sample(1000, 100, state=evidence.LOST)
                self.assertIsNone(self.port.open(TARGET, self.run.run_id, force=100, command_id="release-open"))
        for _ in range(5):
            self.sample(1000, 100)
            result = self.port.open(TARGET, self.run.run_id, force=100, command_id="release-open")
            if result is not None:
                break
        self.assertTrue(result["observed"])
        self.assertEqual((self.adapter.commands[-1]["position"], self.adapter.commands[-1]["force"]), (1000, 100))
        count = len(self.adapter.commands)
        self.assertEqual(self.port.open(TARGET, self.run.run_id, force=100, command_id="release-open"), result)
        self.assertEqual(len(self.adapter.commands), count)


if __name__ == "__main__":
    unittest.main()
