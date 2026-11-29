"""-329 live branch with a mock observation adapter: no hardware, ROS or listening ports.

The fixture starts a mock run (the launcher still rejects live starts with
LIVE_NOT_SUPPORTED), then switches the runtime, run and gripper to a fake live
adapter so ControlHandover's observed branch is exercised directly.
"""
from pathlib import Path
import tempfile
import time
import unittest

from core.application import grasp_observation as evidence
from core.application.__main__ import compose
from core.application.execution import demo_registry
from core.control.service import ControlLimits
from core.gateway.server import Caller

TARGET = "gripper:gripper0"


class Watch:
    def alive(self):
        return True

    def request(self):
        return None


class Spawner:
    def __init__(self):
        self.started, self.stopped = [], []

    def spawn(self, run):
        self.started.append(run["run_id"])

    def stop(self, run_id):
        self.stopped.append(run_id)


class LiveFake:
    is_live = True

    def __init__(self, observer, clock):
        self.commands, self.observer, self.clock = [], observer, clock

    def observation(self):
        reading = self.observer("gripper0")
        if reading is None or self.clock() - reading["received_mono_s"] > .3:
            return None
        return {**reading, "actual_position_raw": reading["actual_position"]}

    def publish(self, command):
        self.commands.append(dict(command))
        return {"outcome": "published", "observed": False}


class Observer:
    """Mock observation adapter in the agreed normalized form (agreement 1)."""

    def __init__(self, clock):
        self.clock, self.reading = clock, None

    def __call__(self, key):
        return self.reading if self.reading and self.reading["device_key"] == key else None

    def set(self, seq, *, grip_state=2, position=480, link_gen=1, init_state=1, age=0.0):
        t = self.clock[0] - age
        self.reading = {"device_key": "gripper0", "schema_version": 1, "link_gen": link_gen, "obs_seq": seq,
                        "requested_mono_s": t, "received_mono_s": t, "init_state": init_state,
                        "grip_state": grip_state, "actual_position": position, "target_position": 500,
                        "force_percent": 20}


class LiveHandoverObservationTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.clock = [time.monotonic()]
        self.observer = Observer(self.clock)
        self.spawner = Spawner()
        self.runtime, _, source = compose(data_dir=Path(temporary.name), demo=True, execution={
            "registry": demo_registry(), "watch": Watch(), "spawner": self.spawner,
            "gripper_observer": self.observer})
        self.addCleanup(self.runtime.close)
        source.tick()
        self.manager, self.port = self.runtime.scenarios, self.runtime.scenarios.handover
        self.manager._now = self.runtime.control.clock = lambda: self.clock[0]
        self.admin = Caller("gui", "inspector", frozenset({"observe", "drive", "admin"}))
        answers = []
        self.manager.handlers()["scenario/request"]({"action": "start", "scenario_id": "hold-v1", "args": {},
            "devices": {"gripper": TARGET}, "context": "mock"}, lambda *a: answers.append(a), self.admin)
        self.run = self.manager._runs[answers[-1][2]["run_id"]]
        self.run.state, self.run.start_permitted = "running", True
        self.run.hb_confirmed, self.run.hb_last_valid = True, self.manager._now()
        self.child = Caller("scenario", "child", frozenset({"observe", "drive"}), run_id=self.run.run_id)
        # Switch to the observed live branch with a verified, authorized fake adapter.
        self.runtime.mode = self.runtime.control.context = self.run.context = "live"
        self.adapter = LiveFake(self.observer, lambda: self.clock[0])
        device = self.runtime.control._devices["gripper0"]
        device.adapter, device.limits = self.adapter, ControlLimits(verified=True)
        self.runtime.control.live_authorizer = lambda actor, key: True

    def grip(self):
        answers = []
        self.manager.grip_handler({"target_source": TARGET, "action": "grip"}, lambda *a: answers.append(a), self.child)
        return answers[-1]

    def step(self, seq, advance=.1, **reading):
        self.clock[0] += advance
        self.observer.set(seq, **reading)
        self.manager.poll()

    def confirm(self):
        self.assertEqual(self.grip()[0], "accepted")
        self.step(1, grip_state=0)  # the fingers move after the request: a new grasp attempt
        for seq in (2, 3, 4):
            self.step(seq)
        status, _, result = self.grip()
        self.assertEqual(status, "applied")
        return result["grasp_id"], result["handover_gen"]

    def ready(self, grasp, inputs=None):
        ready = self.runtime.source_ready("sensor:demo")
        if inputs is None:
            inputs = [{"source": "sensor:demo", "link_gen": ready["connection_generation"], "seq": ready["seq"]}]
        return self.port.request(self.run.run_id, "grasp_ready", TARGET, *grasp,
                                 {"observation_ref": "obs", "inputs": inputs})

    def test_without_observer_live_grip_stays_rejected(self):
        self.port.observer = None
        self.assertEqual(self.grip()[0], "rejected")
        self.assertEqual(self.adapter.commands, [])

    def test_replay_rejects_even_with_observer(self):
        self.runtime.mode = "replay"
        self.assertEqual(self.grip()[0], "rejected")
        self.assertEqual(self.adapter.commands, [])

    def test_pre_request_holding_needs_a_state_change_then_three_distinct_holdings(self):
        self.step(9)  # already HOLDING at 480 before the request (review !182 P2-1)
        self.clock[0] += .05
        self.assertEqual(self.grip(), ("accepted", "Waiting for observed initial grasp", {"pending": True}))
        for seq in (10, 11, 12, 13):
            self.step(seq)  # unchanged HOLDING is not a new grasp
        self.assertEqual(self.grip()[0], "accepted")
        self.assertIsNone(self.port.current_grasp(TARGET))
        self.step(14, grip_state=0)  # the fingers move: a new attempt
        self.step(15)
        self.step(15, advance=.05)  # duplicate response; keeps the window well inside 300 ms
        self.step(16)
        self.assertEqual(self.grip()[0], "accepted")
        self.step(17)
        status, _, result = self.grip()
        self.assertEqual(status, "applied")
        self.assertEqual(self.port.current_grasp(TARGET), (result["grasp_id"], 0))
        self.assertEqual(self.port.grasps[TARGET]["anchor"], 480)
        self.assertEqual(len(self.adapter.commands), 1)  # status queries never re-command

    def test_position_change_from_the_baseline_is_a_new_grasp(self):
        self.step(1, position=600)  # HOLDING something else before the request
        self.clock[0] += .05
        self.grip()
        for seq in (2, 3, 4):
            self.step(seq, position=480)
        self.assertEqual(self.grip()[0], "applied")

    def test_stale_baseline_is_not_used_to_infer_a_state_change(self):
        self.step(1, grip_state=1, position=800)  # open, but 500 ms old at the request (review !182 2nd P2)
        self.clock[0] += .5
        self.grip()
        for seq in (2, 3, 4):
            self.step(seq)  # HOLDING 480 may have formed during the gap
        self.assertEqual(self.grip()[0], "accepted")
        self.assertIsNone(self.port.current_grasp(TARGET))
        self.step(5, grip_state=0)
        for seq in (6, 7, 8):
            self.step(seq)
        self.assertEqual(self.grip()[0], "applied")

    def test_stale_moving_and_link_change_restart_the_window(self):
        self.grip()
        self.step(1)  # no baseline: HOLDING alone is not evidence
        self.step(2, age=.4)  # older than 300 ms
        self.step(3, grip_state=0)  # moving
        self.step(4)
        self.step(5)
        self.step(1, link_gen=2)  # new link: window and state change restart on that link
        self.step(2, link_gen=2)
        self.step(3, link_gen=2)
        self.step(4, link_gen=2)
        self.assertIsNone(self.port.current_grasp(TARGET))
        self.step(5, link_gen=2, grip_state=0)
        for seq in (6, 7, 8):
            self.step(seq, link_gen=2)
        self.assertEqual(self.grip()[0], "applied")
        self.assertEqual(self.port.grasps[TARGET]["link_gen"], 2)

    def test_lost_object_rejects_the_grasp(self):
        self.grip()
        self.step(1, grip_state=0)
        self.step(2)
        self.step(3, grip_state=3)
        self.step(4)
        self.step(5)
        for _ in range(2):  # repeated queries stay rejected and never re-command
            self.assertEqual(self.grip()[:2], ("rejected", "grip_state reports the object was lost"))
        self.assertIsNone(self.port.current_grasp(TARGET))
        self.assertEqual(len(self.adapter.commands), 1)  # no automatic opening or retry

    def test_loss_after_the_grasp_is_issued_ends_it(self):
        grasp = self.confirm()
        self.step(5, grip_state=3)  # review !182 P2-2
        self.step(6)
        self.assertEqual(self.grip()[0], "rejected")
        self.assertIsNone(self.port.current_grasp(TARGET))
        self.assertEqual(self.ready(grasp), "rejected")
        self.assertIsNone(self.runtime.control.status("gripper0")["correction"])
        self.assertEqual(len(self.adapter.commands), 1)

    def test_loss_during_correction_stops_the_run_without_opening(self):
        grasp = self.confirm()
        self.step(5)
        self.assertEqual(self.ready(grasp), "applied")
        self.run.handed_over = grasp[0]
        commands = len(self.adapter.commands)
        self.step(6, grip_state=3)
        self.assertEqual(self.run.state, "stopping")
        self.assertEqual(len(self.adapter.commands), commands)

    def test_grasp_ready_rejects_an_anchor_without_closing_margin(self):
        device = self.runtime.control._devices["gripper0"]
        device.limits = ControlLimits(min_position=480, verified=True)  # review !182 P3-1
        grasp = self.confirm()
        self.step(5)
        self.assertEqual(self.ready(grasp), "rejected")
        self.assertIsNone(self.runtime.control.status("gripper0")["correction"])

    def test_grasp_ready_uses_observed_anchor_with_fresh_holding(self):
        grasp = self.confirm()
        self.step(5, position=478)
        self.assertEqual(self.ready(grasp), "applied")
        correction = self.runtime.control.status("gripper0")["correction"]
        self.assertEqual((correction["anchor_position"], correction["max_close_delta"]), (480, 16))

    def test_grasp_ready_without_fresh_holding_observation_is_rejected(self):
        grasp = self.confirm()
        self.clock[0] += .4
        self.assertEqual(self.ready(grasp), "rejected")
        self.assertIsNone(self.runtime.control.status("gripper0")["correction"])

    def test_grasp_ready_needs_input_boundaries(self):
        grasp = self.confirm()
        self.assertEqual(self.ready(grasp, inputs=[]), "rejected")
        self.assertIsNone(self.runtime.control.status("gripper0")["correction"])

    def recover(self, confirmation="observed_equipment_stopped"):
        answers = []
        self.manager.handlers()["scenario/request"]({"action": "recover", "run_id": self.run.run_id,
            "expected_generations": {TARGET: self.runtime.control.status("gripper0")["generation"]},
            "confirmation": confirmation}, lambda *a: answers.append(a), self.admin)
        return answers[-1]

    def test_recovery_needs_fresh_non_moving_observations_after_stop(self):
        self.confirm()
        self.manager._begin_stop(self.run, "disconnect")
        self.manager.child_exited(self.run.run_id, 1)
        self.assertEqual(self.run.state, "attention_required")
        commands, started = len(self.adapter.commands), list(self.spawner.started)
        self.assertEqual(self.recover()[2]["error_code"], "STOP_UNCONFIRMED")  # only pre-stop evidence
        self.step(5)
        self.assertEqual(self.recover()[2]["error_code"], "STOP_UNCONFIRMED")  # one observation
        self.step(6, grip_state=0)
        self.assertEqual(self.recover()[2]["error_code"], "STOP_UNCONFIRMED")  # moving
        self.step(7)
        self.step(8)
        self.assertEqual(self.recover("mock_equipment_stopped")[2]["error_code"], "CONFIRMATION_REQUIRED")
        self.clock[0] += .4
        self.assertEqual(self.recover()[2]["error_code"], "STOP_UNCONFIRMED")  # stale
        self.step(9)
        self.step(10)
        status, _, view = self.recover()
        self.assertEqual(status, "applied")
        self.assertEqual((view["state"], view["resources"]), ("failed", {TARGET: "released"}))
        self.assertEqual(len(self.adapter.commands), commands)  # no open, no resume
        self.assertEqual(self.spawner.started, started)

    def test_recovery_without_observer_stays_unsupported(self):
        self.confirm()
        self.manager._begin_stop(self.run, "disconnect")
        self.manager.child_exited(self.run.run_id, 1)
        self.port.observer = None
        self.assertEqual(self.recover()[2]["error_code"], "RECOVERY_NOT_SUPPORTED")


class EvidenceRulesTest(unittest.TestCase):
    def obs(self, seq, t, **extra):
        raw = {"device_key": "g", "schema_version": 1, "link_gen": 1, "obs_seq": seq, "requested_mono_s": t,
               "received_mono_s": t, "init_state": 1, "grip_state": 2, "actual_position": 400,
               "target_position": 500, "force_percent": 20, **extra}
        return evidence.normalize("g", raw)

    def test_rejects_malformed_or_future_readings(self):
        self.assertIsNone(self.obs(1, float("inf")))
        self.assertIsNone(self.obs(1, 1.0, received_mono_s=.5))
        self.assertIsNone(self.obs(1, 1.0, grip_state=7))
        self.assertIsNone(evidence.normalize("other", {"device_key": "g"}))
        self.assertFalse(evidence.fresh(self.obs(1, 2.0), now=1.0))

    def test_window_samples_must_all_stay_fresh(self):
        watch = evidence.GraspWatch(0.0, 0, 1000)
        watch.feed(self.obs(0, .9, grip_state=0), .9)  # state change after the request
        watch.feed(self.obs(1, 1.0), 1.0)
        watch.feed(self.obs(2, 1.5), 1.5)  # the first sample is now 0.5 s old
        self.assertIsNone(watch.feed(self.obs(3, 1.6), 1.6))
        self.assertEqual(watch.feed(self.obs(4, 1.7), 1.7), 400)

    def test_duplicate_after_reset_is_not_new_evidence(self):
        watch = evidence.GraspWatch(0.0, 0, 1000)
        watch.feed(self.obs(10, 1.0), 1.0)
        watch.feed(self.obs(11, 1.1, grip_state=0), 1.1)
        watch.feed(self.obs(10, 1.15), 1.15)  # late duplicate after the moving reset
        watch.feed(self.obs(12, 1.2), 1.2)
        self.assertIsNone(watch.feed(self.obs(13, 1.3), 1.3))
        self.assertEqual(watch.feed(self.obs(14, 1.4), 1.4), 400)


class RosObserverWiringTest(unittest.TestCase):
    """-374: the app injects the ROS state cache as the observer only where ROS can run."""

    def runtime(self, mode):
        from core.application.runtime import ApplicationRuntime

        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        runtime = ApplicationRuntime(lambda message: None, data_dir=Path(tmp.name), mode=mode,
                                     ports=lambda: [], opener=lambda port: self.fail("hardware must not open"))
        self.addCleanup(runtime.close)
        return runtime

    def test_live_linux_runtime_uses_the_ros_cache_and_mock_does_not(self):
        live = self.runtime("live")
        expected = live.ros.observe_control if live.ros.snapshot(include_config=False)["phase"] != "disabled" else None
        self.assertEqual(live.scenarios.handover.observer, expected)
        self.assertIsNone(live.ros.observe("ag95"))  # nothing connected: no evidence
        self.assertIsNone(self.runtime("mock").scenarios.handover.observer)


if __name__ == "__main__":
    unittest.main()
