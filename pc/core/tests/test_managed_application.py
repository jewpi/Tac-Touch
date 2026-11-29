"""MR !148 manages real application services with only synthetic hardware.

These tests use actual child processes and authenticated loopback WebSockets.
The old standalone scenario transport is deliberately not used.
"""
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest

from core.application.execution import demo_registry
from core.launcher.bridge import BackendBridge
from core.launcher.launcher import Launcher
from core.launcher.processes import wait_until
from core.launcher.ws_client import WsLink


TOKEN = "managed-test-" + "a" * 40
VIEWER = "managed-view-" + "b" * 40
ADMIN = "managed-admin-" + "c" * 40
PC = Path(__file__).resolve().parents[2]


class ManagedApplicationTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        tokens = self.root / "tokens.json"
        tokens.write_text(json.dumps({
            TOKEN: {"client": "gui", "caller_id": "gui-test", "grants": ["observe", "edit", "drive"]},
            VIEWER: {"client": "gui", "caller_id": "viewer", "grants": ["observe"]},
            ADMIN: {"client": "gui", "caller_id": "inspector", "grants": ["observe", "drive", "admin"]}}), encoding="utf-8")
        self.bridge = BackendBridge(demo_registry())
        argv = [sys.executable, "-m", "core.application", "--managed", "--demo", "--port", "0",
                "--data-dir", str(self.root / "data"), "--tokens", str(tokens)]
        self.launcher = Launcher(self.root / "state", argv, PC, dict(os.environ), ready_timeout_s=15,
                                 on_scenario_exit=self.bridge.on_scenario_exit,
                                 on_backend_message=self.bridge.on_backend_message)
        self.bridge.attach(self.launcher)
        self.launcher.open()
        self.addCleanup(self.launcher.close)
        self.launcher.start_backend()
        self.assertTrue(wait_until(lambda: self.bridge.gateway_url, 3))
        self.gui = self.connect(TOKEN)

    def connect(self, token):
        link = WsLink(self.bridge.gateway_url)
        self.addCleanup(link.close)
        link.hello(token, None, client="gui")
        return link

    def call(self, kind, body, link=None):
        return (link or self.gui).send(kind, body)

    def state(self, run_id):
        status, detail, result = self.call("scenario/request", {"action": "status", "run_id": run_id})
        self.assertEqual(status, "applied", detail)
        return result

    def recording_state(self):
        return self.call("app/state", {})[2]["recording"]

    def start(self, hold_s=1):
        result = self.call("scenario/request", {"action": "start", "scenario_id": "hold-v1",
            "args": {"hold_s": hold_s}, "devices": {"gripper": "gripper:gripper0"}, "context": "mock"})
        self.assertIn(result[0], ("accepted", "applied"), result)
        return result[2]["run_id"]

    def test_managed_child_uses_shared_control_and_authoritative_recording(self):
        recorded = self.call("record/request", {"action": "start"})
        # Recording operations are asynchronous; same req_id is retained by WsLink
        # only for events, so wait for the state rather than resubmitting start.
        self.assertIn(recorded[0], ("accepted", "applied"))
        self.assertTrue(wait_until(lambda: self.call("app/state", {})[2]["recording"]["active"], 3))
        recording_id = self.call("app/state", {})[2]["recording"]["recording_id"]
        run_id = self.start(.8)
        self.assertTrue(wait_until(lambda: self.state(run_id)["phase"] == "HOLD", 8, .02), self.state(run_id))
        state = self.call("control/request", {"action": "status", "device_key": "gripper0"})
        self.assertEqual(state[0], "applied")  # monitoring remains available during a reservation
        self.assertIsNotNone(state[2]["correction"])
        self.assertEqual(self.call("control/request", {"action": "claim", "device_key": "gripper0"})[0], "rejected")
        self.assertTrue(wait_until(lambda: self.state(run_id)["state"] == "succeeded", 8, .02), self.state(run_id))
        self.assertEqual(self.state(run_id)["resources"], {"gripper:gripper0": "released"})
        self.assertEqual(self.recording_state()["recording_id"], recording_id)
        self.assertTrue(self.recording_state()["active"])
        self.assertNotIn("origin", self.recording_state())
        self.call("record/request", {"action": "stop"})
        self.assertTrue(wait_until(lambda: not self.call("app/state", {})[2]["recording"]["active"], 3))
        session = json.loads((self.root / "data" / "recordings" / recording_id / "session.json").read_text(encoding="utf-8"))
        self.assertTrue(session)
        events = [json.loads(line) for line in (self.root / "data" / "recordings" / recording_id / "events.jsonl").read_text(encoding="utf-8").splitlines()]
        self.assertTrue(any(e["topic"] == "sensor/frame" for e in events))
        commands = [e for e in events if e["topic"] == "gripper/command"]
        self.assertTrue(commands)
        self.assertTrue(all(e["payload"]["execution_context"] == "mock" for e in commands))
        self.assertTrue(any(e["topic"] == "scenario/event" and e["run_id"] == run_id for e in events))
        self.assertTrue(any(e["topic"] == "scenario/state" and any(
            run["run_id"] == run_id for run in e["payload"]["runs"]) for e in events))

    def test_registered_arm_hold_child_runs_to_completion_with_mock_arm(self):
        devices = {"robot": "robot:arm0", "gripper": "gripper:gripper0"}
        result = self.call("scenario/request", {"action": "start", "scenario_id": "hold-arm-v1",
            "args": {"hold_seconds": .3}, "devices": devices, "context": "mock",
            # The demo fixture emits ordinary CSV. Its explicit mock policy must
            # not silently replace the production Hold template's Motion input.
            "correction": {"source": "sensor:demo", "policy": "bounded_step", "force": 100, "max_close_delta": 16}})
        self.assertIn(result[0], ("accepted", "applied"), result)
        run_id = result[2]["run_id"]
        self.assertTrue(wait_until(lambda: self.state(run_id)["state"] not in ("starting", "ready", "running",
                                                                              "stopping"), 15, .05), self.state(run_id))
        view = self.state(run_id)
        self.assertEqual((view["state"], view["phase"]), ("succeeded", "HOLD"), view)
        self.assertEqual(view["resources"], {"gripper:gripper0": "released", "robot:arm0": "released"})
        self.assertTrue(view["stop_evidence"]["robot:arm0"]["observed_stopped"])
        self.assertIsNone(self.call("control/request", {"action": "status", "device_key": "gripper0"})[2]["correction"])
        self.assertTrue(wait_until(lambda: not self.recording_state()["active"], 3))
        recording = self.recording_state()
        self.assertEqual(recording["origin"], "scenario")
        self.assertEqual(recording["scenario_runs"], [{"run_id": run_id, "scenario_id": "hold-arm-v1",
                                                        "display_name": "hold-arm-v1", "state": "succeeded"}])
        folder = self.root / "data" / "recordings" / recording["recording_id"]
        session = json.loads((folder / "session.json").read_text(encoding="utf-8"))
        self.assertTrue(session["complete"])
        self.assertEqual(session["scenario_runs"], recording["scenario_runs"])
        events = [json.loads(row) for row in (folder / "events.jsonl").read_text(encoding="utf-8").splitlines()]
        commands = [event for event in events if event["topic"] == "gripper/command"]
        self.assertTrue(commands)
        self.assertGreaterEqual(commands[0]["t_host_us"], session["started_t_host_us"])
        self.assertTrue(any(event["topic"] == "scenario/event" and event["payload"]["name"] == "run_stopped"
                            for event in events))
        self.assertTrue(any(event["topic"] == "scenario/state" and any(
            item["run_id"] == run_id and item["state"] == "succeeded" for item in event["payload"]["runs"])
                            for event in events))

    def test_pick_place_child_uses_backend_collection_correction_and_release(self):
        self.assertIn(self.call("record/request", {"action": "start"})[0], ("accepted", "applied"))
        self.assertTrue(wait_until(lambda: self.call("app/state", {})[2]["recording"]["active"], 3))
        recording = self.call("app/state", {})[2]["recording"]["recording_id"]
        correction = {"source": "sensor:demo", "policy": "bounded_step", "force": 100, "max_close_delta": 16}
        started = self.call("scenario/request", {"action": "start", "scenario_id": "pick-place-1cycle-v1",
            "args": {"pause_seconds": .01, "grasp_settle_seconds": .01}, "correction": correction,
            "devices": {"robot": "robot:arm0", "gripper": "gripper:gripper0"}, "context": "mock"})
        self.assertIn(started[0], ("accepted", "applied"), started)
        run_id = started[2]["run_id"]
        self.assertTrue(wait_until(lambda: self.state(run_id)["state"] in ("succeeded", "failed", "attention_required"),
                                  15, .02), self.state(run_id))
        state = self.state(run_id)
        self.assertEqual((state["state"], state["phase"], state["correction"]), ("succeeded", "FINISHED", correction), state)
        control = self.call("control/request", {"action": "status", "device_key": "gripper0"})[2]
        self.assertIsNone(control["correction"])
        self.assertEqual(control["target"]["position"], 1000)
        self.assertTrue(all(value == "released" for value in state["resources"].values()))
        self.call("record/request", {"action": "stop"})
        self.assertTrue(wait_until(lambda: not self.call("app/state", {})[2]["recording"]["active"], 3))
        events = [json.loads(line) for line in (self.root / "data/recordings" / recording / "events.jsonl").read_text(encoding="utf-8").splitlines()]
        steps = [(i, e["payload"]) for i, e in enumerate(events) if e["topic"] == "scenario/event" and e["run_id"] == run_id]
        commands = [(i, e["payload"]) for i, e in enumerate(events) if e["topic"] == "gripper/command"]
        self.assertEqual([body["data"]["target_ref"] for _, body in steps if body["name"] == "move_started"],
                         ["pose:pick_above", "pose:pick", "pose:lift", "pose:place_above", "pose:place", "pose:place_above", "pose:pick_above"])
        self.assertEqual([(body["position"], body["force"]) for _, body in commands[:4]],
                         [(1000, 20), (355, 20), (355, 20), (355, 100)])
        # Initial-force anchor locking precedes the reported grasp; the force
        # transition and handover both precede the first lift command.
        initial_grasp = next(i for i, body in steps if body["name"] == "initial_grasp")
        self.assertLess(commands[2][0], initial_grasp)
        self.assertLess(initial_grasp, commands[3][0])
        handed_over = next(i for i, body in steps if body["name"] == "grasp_ready")
        lift = next(i for i, body in steps if body["name"] == "move_started" and body["data"]["target_ref"] == "pose:lift")
        self.assertLess(commands[3][0], handed_over)
        self.assertLess(handed_over, lift)
        self.assertLess(next(i for i, body in steps if body["name"] == "release_requested"), commands[-1][0])
        self.assertEqual((commands[-1][1]["position"], commands[-1][1]["force"]), (1000, 100))
        self.assertTrue(any(e["topic"] == "sensor/frame" for e in events))

    def test_saved_egg_child_releases_then_finishes_above_placement(self):
        # This CSV fixture overrides the correction policy to bounded_step.
        path = PC / "scenarios/examples/demo_03_egg_light_on.py"
        correction = {"source": "sensor:demo", "policy": "bounded_step", "force": 100, "max_close_delta": 16}
        saved = self.call("scenario/library", {"action": "save", "file_name": path.name,
            "content": path.read_text(encoding="utf-8"), "correction": correction})
        self.assertEqual(saved[0], "applied", saved)
        self.assertEqual(saved[2]["phases"][-2:], ["RETURN_PLACE_ABOVE", "FINISHED"])
        self.assertIn(self.call("record/request", {"action": "start"})[0], ("accepted", "applied"))
        self.assertTrue(wait_until(lambda: self.call("app/state", {})[2]["recording"]["active"], 3))
        recording = self.call("app/state", {})[2]["recording"]["recording_id"]
        started = self.call("scenario/request", {"action": "start", "scenario_id": saved[2]["scenario_id"],
            "devices": {"robot": "robot:arm0", "gripper": "gripper:gripper0"}, "context": "mock"})
        self.assertIn(started[0], ("accepted", "applied"), started)
        run_id = started[2]["run_id"]
        self.assertTrue(wait_until(lambda: self.state(run_id)["state"] in ("succeeded", "failed", "attention_required"),
                                  15, .02), self.state(run_id))
        state = self.state(run_id)
        self.assertEqual((state["state"], state["phase"]), ("succeeded", "FINISHED"), state)
        self.assertTrue(all(value == "released" for value in state["resources"].values()))
        self.assertEqual(self.call("control/request", {"action": "status", "device_key": "gripper0"})[2]
                         ["target"]["position"], 1000)
        self.call("record/request", {"action": "stop"})
        self.assertTrue(wait_until(lambda: not self.call("app/state", {})[2]["recording"]["active"], 3))
        events_path = self.root / "data" / "recordings" / recording / "events.jsonl"
        events = [json.loads(line) for line in events_path.read_text(encoding="utf-8").splitlines()]
        moves = [e["payload"]["data"]["target_ref"] for e in events if e["topic"] == "scenario/event"
                 and e["run_id"] == run_id and e["payload"]["name"] == "move_started"]
        self.assertEqual(moves, ["pose:pick_above", "pose:pick", "pose:lift", "pose:place_above",
                                 "pose:place", "pose:place_above"])

    def test_builtin_return_home_rejects_unsaved_custom_target(self):
        reply = self.call("scenario/request", {"action": "start", "scenario_id": "return-home-v1",
            "args": {"home_joints": "75, 17, 94, -24, -90, -15"},
            "devices": {"robot": "robot:arm0", "gripper": "gripper:gripper0"}, "context": "mock"})
        self.assertEqual(reply[0], "rejected", reply)
        self.assertIn("관리형 파일로 저장", reply[1])
        self.assertEqual(self.call("scenario/request", {"action": "status"})[2]["runs"], [])

    def test_pick_place_bad_sensor_mapping_stops_before_motion_or_gripper_publication(self):
        started = self.call("scenario/request", {"action": "start", "scenario_id": "pick-place-1cycle-v1",
            "args": {}, "correction": {"source": "sensor:other"},
            "devices": {"robot": "robot:arm0", "gripper": "gripper:gripper0"}, "context": "mock"})
        self.assertIn(started[0], ("accepted", "applied"), started)
        run_id = started[2]["run_id"]
        self.assertTrue(wait_until(lambda: self.state(run_id)["state"] == "failed", 10, .02), self.state(run_id))
        self.assertIsNone(self.state(run_id)["phase"])
        self.assertIsNone(self.call("control/request", {"action": "status", "device_key": "gripper0"})[2]["target"])

    def test_manual_owner_prevents_partial_reservation_and_observe_cannot_start(self):
        self.assertEqual(self.call("control/request", {"action": "claim", "device_key": "gripper0"})[0], "applied")
        body = {"action": "start", "scenario_id": "hold-v1", "args": {},
                "devices": {"gripper": "gripper:gripper0"}, "context": "mock"}
        denied = self.call("scenario/request", body)
        self.assertEqual(denied[0], "rejected")
        self.assertEqual(self.call("scenario/request", {"action": "status"})[2]["runs"], [])
        viewer = self.connect(VIEWER)
        self.assertEqual(self.call("scenario/request", body, viewer)[0], "rejected")
        anonymous = WsLink(self.bridge.gateway_url)
        self.addCleanup(anonymous.close)
        # Providing a token registry closes the demo's no-token development path.
        self.assertEqual(anonymous._request("subscribe", {}, None)[0], "rejected")

    def test_dead_child_keeps_reservation_and_live_context_is_rejected(self):
        run_id = self.start(10)
        self.assertTrue(wait_until(lambda: self.state(run_id)["phase"] == "HOLD", 8, .02))
        self.launcher._sup.get("scenario-" + run_id).process.kill()
        self.assertTrue(wait_until(lambda: self.state(run_id)["state"] == "attention_required", 8, .02))
        self.assertTrue(wait_until(lambda: not self.recording_state()["active"], 3))
        self.assertEqual(self.recording_state()["scenario_runs"][0]["state"], "attention_required")
        self.assertEqual(self.state(run_id)["resources"]["gripper:gripper0"], "attention_required")
        self.assertEqual(self.call("control/request", {"action": "claim", "device_key": "gripper0"})[0], "rejected")
        self.assertEqual(self.call("scenario/request", {"action": "start", "scenario_id": "hold-v1", "args": {},
            "devices": {"gripper": "gripper:gripper0"}, "context": "live"})[0], "rejected")

    def test_automatic_recording_manual_stop_and_following_run(self):
        run_id = self.start(3)
        self.assertTrue(wait_until(lambda: self.state(run_id)["phase"] == "HOLD", 8, .02))
        active = self.recording_state()
        self.assertTrue(active["active"])
        self.assertEqual(active["scenario_runs"][0]["run_id"], run_id)
        self.call("record/request", {"action": "stop"})
        # Ordered recording-worker status observes any preceding manual stop attempt.
        self.assertTrue(self.call("record/request", {"action": "status"})[0] in ("accepted", "applied"))
        self.assertTrue(self.recording_state()["active"])
        self.assertIn(self.call("scenario/request", {"action": "stop", "run_id": run_id})[0],
                      ("accepted", "applied"))
        self.assertTrue(wait_until(lambda: self.state(run_id)["state"] == "cancelled", 8, .02))
        # The next request need not wait for the previous record's writer.
        following = self.start(.3)
        self.assertTrue(wait_until(lambda: self.state(following)["state"] == "succeeded", 8, .02))
        self.assertTrue(wait_until(lambda: not self.recording_state()["active"], 3))
        self.assertNotEqual(self.recording_state()["recording_id"], active["recording_id"])
        self.assertEqual(self.recording_state()["scenario_runs"][0]["run_id"], following)
        prior = self.root / "data" / "recordings" / active["recording_id"] / "session.json"
        self.assertEqual(json.loads(prior.read_text(encoding="utf-8"))["scenario_runs"][0]["state"], "cancelled")

    def test_explicit_admin_mock_recovery_after_dead_child_allows_only_a_new_run(self):
        run_id = self.start(10)
        self.assertTrue(wait_until(lambda: self.state(run_id)["phase"] == "HOLD", 8, .02))
        self.launcher._sup.get("scenario-" + run_id).process.kill()
        self.assertTrue(wait_until(lambda: self.state(run_id)["state"] == "attention_required", 8, .02))
        status = self.call("control/request", {"action": "status", "device_key": "gripper0"})[2]
        body = {"action": "recover", "run_id": run_id, "confirmation": "mock_equipment_stopped",
                "expected_generations": {"gripper:gripper0": status["generation"]}}
        self.assertEqual(self.call("scenario/request", body)[0], "rejected")
        inspector = self.connect(ADMIN)
        recovered = self.call("scenario/request", body, inspector)
        self.assertEqual(recovered[0], "applied")
        self.assertTrue(recovered[2]["recovered"])
        self.assertEqual(self.state(run_id)["state"], "failed")
        self.assertEqual(self.state(run_id)["resources"], {"gripper:gripper0": "released"})
        new_run = self.start(.1)
        self.assertNotEqual(new_run, run_id)
        self.assertTrue(wait_until(lambda: self.state(new_run)["state"] == "succeeded", 8, .02))


if __name__ == "__main__":
    unittest.main()
