"""Control handover identities, loss propagation and reservation boundaries."""
from pathlib import Path
import tempfile
import time
import unittest
from unittest.mock import patch

from core.application.__main__ import compose, demo_lines
from core.application.execution import demo_registry
from core.application.sources import CsvReplaySource
from core.gateway.server import Caller


class Watch:
    def alive(self):
        return True

    def request(self):
        return None


class Spawner:
    def __init__(self):
        self.stopped = []

    def spawn(self, run):
        pass

    def stop(self, run_id):
        self.stopped.append(run_id)


class ApplicationHandoverTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.spawner = Spawner()
        self.runtime, _, self.source = compose(data_dir=Path(self.tmp.name), source_lines=demo_lines(), demo=True,
            execution={"registry": demo_registry(), "watch": Watch(), "spawner": self.spawner})
        self.addCleanup(self.runtime.close)
        self.source.tick()
        self.manager = self.runtime.scenarios
        self.port = self.manager.handover
        self.gui = Caller("gui", "gui", frozenset({"observe", "drive"}))

    def start(self):
        results = []
        self.manager.handlers()["scenario/request"]({"action": "start", "scenario_id": "hold-v1", "args": {},
            "devices": {"gripper": "gripper:gripper0"}, "context": "mock"}, lambda *r: results.append(r), self.gui)
        self.assertEqual(results[-1][0], "accepted")
        run = self.manager._runs[results[-1][2]["run_id"]]
        # This fixture starts after the handshake/ready barrier; the real
        # child and handshake flow is covered by test_managed_application.
        run.state, run.start_permitted = "running", True
        run.hb_confirmed, run.hb_last_valid = True, self.manager._now()
        return run

    def handover(self, run):
        grasp = self.port.grip("gripper:gripper0", run.run_id)
        self.assertEqual(self.port.request(run.run_id, "grasp_ready", "gripper:gripper0", *grasp,
                                           {"observation_ref": "mock", "inputs": []}), "applied")
        run.handed_over = grasp[0]
        return grasp

    def test_external_grasp_identity_survives_internal_generation_changes_and_duplicate(self):
        run = self.start()
        grasp = self.handover(run)
        generation = self.runtime.control.status("gripper0")["generation"]
        self.assertEqual(self.port.current_grasp("gripper:gripper0"), grasp)
        self.assertEqual(self.port.request(run.run_id, "grasp_ready", "gripper:gripper0", *grasp,
                                           {"observation_ref": "mock", "inputs": []}), "applied")
        self.assertEqual(self.runtime.control.status("gripper0")["generation"], generation)
        self.assertEqual(self.port.request(run.run_id, "grasp_ready", "gripper:gripper0", *grasp,
                                           {"observation_ref": "different", "inputs": []}), "rejected")
        self.assertEqual(self.port.request(run.run_id, "release_requested", "gripper:gripper0", *grasp,
                                           {"observation_ref": "release"}), "applied")
        self.assertEqual(self.port.current_grasp("gripper:gripper0"), grasp)
        self.assertGreater(self.runtime.control.status("gripper0")["generation"], generation)

    def test_correction_loss_stops_run_and_keeps_uncertain_reservation(self):
        run = self.start()
        self.handover(run)
        self.runtime.control.invalidate_source("sensor:demo", "test sensor loss")
        self.manager.poll()
        self.assertEqual(run.state, "stopping")
        self.assertIn(run.run_id, self.spawner.stopped)
        self.manager.child_exited(run.run_id, 0)
        self.assertEqual(run.state, "attention_required")
        self.assertEqual(self.manager.holder("gripper:gripper0"), run.run_id)
        self.assertEqual(self.runtime.control.status("gripper0")["reserved_by"], "scenario:" + run.run_id)

    def test_normal_release_does_not_look_like_correction_loss(self):
        run = self.start()
        grasp = self.handover(run)
        self.assertEqual(self.port.request(run.run_id, "release_requested", "gripper:gripper0", *grasp,
                                           {"observation_ref": "release"}), "applied")
        run.handed_over = None
        self.manager.poll()
        self.assertEqual(run.state, "running")

    def test_demo_hold_continues_past_two_old_sample_windows(self):
        clock = [time.monotonic()]
        self.runtime.control.clock = lambda: clock[0]
        self.manager._now = lambda: clock[0]
        frames = []
        with patch("core.application.sources.now_us", side_effect=lambda: int(clock[0] * 1_000_000)), \
             patch("core.application.runtime.now_us", side_effect=lambda: int(clock[0] * 1_000_000)), \
             patch.object(self.runtime, "_publish", side_effect=lambda m: frames.append(
                 (m["seq"], m["t_device_ms"], m["payload"]["time_ms"])) if m["topic"] == "sensor/frame" else None):
            run = self.start()
            self.handover(run)
            generation = self.runtime.control.status("gripper0")["generation"]
            caller = Caller("scenario", "child", frozenset({"observe", "drive"}), run_id=run.run_id)
            # Advance twenty seconds of 100 Hz input and actual heartbeat exchanges,
            # without a wall-clock sleep or modifying the running desktop backend.
            for sample in range(2001):
                clock[0] += .01
                self.source.tick()
                self.runtime.poll()
                if sample % 25 == 0:
                    result = []
                    self.manager.handlers()["scenario/heartbeat"]({"run_id": run.run_id,
                        "heartbeat_seq": sample, "challenge": str(sample), "reply_to": run.hb_backend_challenge},
                        lambda *r: result.append(r), caller)
                    self.assertEqual(result[-1][0], "applied")
            state = self.runtime.control.status("gripper0")
            self.assertEqual(run.state, "running")
            self.assertEqual(self.spawner.stopped, [])
            self.assertEqual(state["generation"], generation)
            self.assertIsNotNone(state["correction"])
            self.assertEqual([f[1] for f in frames], list(range(10, 20_020, 10)))
            self.assertTrue(all(a[0] + 1 == b[0] for a, b in zip(frames, frames[1:])))
            self.assertTrue(all(device_time == payload_time for _, device_time, payload_time in frames))

    def test_csv_replay_wrap_still_invalidates_control_and_stops_run(self):
        replay = CsvReplaySource(self.runtime, demo_lines()[:3], "finite.csv", "demo")
        replay.tick()
        replay.tick()
        run = self.start()
        self.handover(run)
        replay.tick()  # Real CSV replay rewinds after its two frames.
        self.manager.poll()
        self.assertIsNone(self.runtime.control.status("gripper0")["correction"])
        self.assertEqual((run.state, run.stop_cause), ("stopping", "disconnect"))
        self.assertIn(run.run_id, self.spawner.stopped)
        self.manager.child_exited(run.run_id, 0)
        self.assertEqual(run.resources["gripper:gripper0"], "attention_required")

    def test_scoped_status_filters_other_devices_and_ignores_reservation_for_observation(self):
        from core.control import MockGripperAdapter
        self.runtime.control.register_device("other", MockGripperAdapter())
        self.start()
        viewer = Caller("mcp", "scoped-view", frozenset({"observe"}), targets=frozenset({"gripper:gripper0"}))
        result = []
        self.runtime.handlers()["control/request"]({"action": "status"}, lambda *r: result.append(r), viewer)
        self.assertEqual(result[-1][0], "applied")
        self.assertEqual(set(result[-1][2]), {"gripper0"})


if __name__ == "__main__":
    unittest.main()
