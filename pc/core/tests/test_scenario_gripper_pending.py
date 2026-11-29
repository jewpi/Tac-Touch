"""Gateway/WsLink request lifetimes with synthetic feedback and no sockets."""
import json
import threading
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from core.application.execution import ApplicationRuns
from core.gateway.server import Caller, Gateway, MAX_TRACKED
from core.launcher.events import Reject
from core.launcher.scenario_client import AppGripper
from core.launcher.ws_client import WsLink
from . import test_live_scenario_commands as live_fixture


class MemoryConnection:
    """Exercise real request bookkeeping while replacing only frame delivery."""
    def __init__(self, gateway, caller):
        self.gateway, self.requests, self.responses = gateway, [], []
        token = "synthetic-" + caller.caller_id
        gateway._tokens[token] = caller
        self.client = type("MemoryClient", (), {})()
        self.client.__dict__.update(desktop=False, token=None, subscribed=False,
            sent={}, buffered=lambda: 0, close=lambda *args: None, send=self.receive)
        gateway._clients.add(self.client)
        self.link = WsLink.__new__(WsLink)
        self.link.timeout_s, self.link.session, self.link._scenario = .1, None, False
        self.link._lock = threading.Lock()
        self.link._waiting, self.link._ids = {}, {}
        self.link._closed = threading.Event()
        self.link._send_frame = self.send
        self.link.hello(token, caller.run_id, caller.client)

    def send(self, payload, deadline):
        self.requests.append(json.loads(payload))
        self.gateway._on_text(self.client, payload.decode())

    def receive(self, text):
        response = json.loads(text)
        self.responses.append(response)
        if response.get("type") == "res":
            with self.link._lock:
                for event, box in self.link._waiting.get(response.get("req_id"), []):
                    box.append(response)
                    event.set()


class ScenarioGripperPendingTest(unittest.TestCase):
    def setUp(self):
        self.rig = rig = live_fixture.LiveScenarioCommandTest()
        rig.setUp()
        rig.run.phase, rig.run.state, rig.run.context = "GRASP", "running", "live"
        rig.run.phases = rig.run.spec.phases
        rig.run.pending, rig.run.grasped = None, None
        rig.run.child_exited, rig.run.start_permitted = False, True
        rig.run.stop_cause, rig.run.start_reply, rig.run.stop_replies = None, None, []
        rig.run.stop_evidence, rig.run.failure = None, None
        rig.run.sensor_wait, rig.run.open_move = False, None
        rig.run.view = lambda: {"run_id": rig.run.run_id, "state": rig.run.state,
                                "sensor_wait": rig.run.sensor_wait, "failure": rig.run.failure}
        self.manager = manager = ApplicationRuns.__new__(ApplicationRuns)
        manager.runtime, manager.handover = rig.runtime, rig.port
        manager._lock, manager._now = threading.RLock(), lambda: rig.now
        manager._runs, manager._held = {rig.run.run_id: rig.run}, {live_fixture.TARGET: rig.run.run_id}
        manager._gripper_pending, manager._state_signature = {}, None
        manager._automatic_recording, manager._unspawned = False, set()
        manager.launcher = SimpleNamespace(alive=lambda: True)
        manager.tick = lambda: None  # Heartbeat/lifecycle timing is covered by RunManager tests.
        manager.spawner, manager.arm_stop = SimpleNamespace(stop=lambda _: None), None
        rig.runtime.emit = lambda *args: None
        rig.port.manager = manager
        self.caller = Caller("scenario", "memory-child", frozenset({"observe", "drive"}),
                             rig.run.run_id, frozenset({live_fixture.TARGET}))
        self.gateway = Gateway("memory-session", {"control/request": manager.grip_handler,
            "app/state": lambda body, reply, caller: reply("applied", "", {"ready": True})})
        self.gateway._loop = SimpleNamespace(call_soon_threadsafe=lambda callback, *args: callback(*args))
        self.connection = MemoryConnection(self.gateway, self.caller)

    def command(self, action="grip", command_id="initial"):
        if action == "open":
            self.rig.run.phase = "OPEN_BEFORE_PICK"
        return {"action": action, "target_source": live_fixture.TARGET,
                "position": 1000 if action == "open" else 363, "force": 20, "command_id": command_id}

    def advance(self, seconds, settle_after=(float("inf"),)):
        rig = self.rig
        command = rig.adapter.commands[-1]
        watch = rig.port.live_commands[(rig.run.run_id, command["command_id"])]["watch"]
        settled = rig.now + seconds - watch.requested_at + 1e-9 >= settle_after[len(rig.adapter.commands) - 1]
        rig.sample(command["position"], command["force"],
            actual=361 if command["position"] == 363 else command["position"],
            state=1 if settled else 0, advance=seconds)
        rig.port.renew_run(rig.run.run_id)
        rig.control.tick()
        self.manager.poll()

    def test_over_256_grasp_polls_share_one_request_and_other_connections_can_still_read(self):
        events, reads = [], []
        observer = MemoryConnection(self.gateway, Caller("gui", "memory-observer", frozenset({"observe"})))

        def advance(seconds):
            self.advance(seconds, (9.3, 9.3))
            polls = [request for request in self.connection.requests if request["kind"] == "control/request"]
            if len(polls) == 300:
                self.assertEqual(len(self.gateway._requests), 1)
                reads.append(observer.link.send("app/state", {}))

        runner = SimpleNamespace(gripper=live_fixture.TARGET, check=lambda: None,
                                 event=lambda *args: events.append(args))
        gripper = AppGripper(runner, self.connection.link, "live", clock=lambda: self.rig.now, sleep=advance)
        started = self.rig.now
        self.assertTrue(gripper.grip(363, 20)[0])
        polls = [request for request in self.connection.requests if request["kind"] == "control/request"]
        self.assertGreater(len(polls), MAX_TRACKED)
        self.assertEqual(len({request["req_id"] for request in polls}), 1)
        self.assertAlmostEqual(self.rig.now - started, 18.8)
        self.assertEqual([answer[0] for answer in reads], ["applied"])
        self.assertEqual(self.manager._gripper_pending, {})
        self.assertEqual(len(self.rig.adapter.commands), 2)
        self.assertEqual([event[0] for event in events], ["initial_grasp"])
        self.assertTrue(self.gateway._requests[polls[0]["req_id"]].last["result"]["observed"])
        for _ in range(MAX_TRACKED + 1):
            self.assertEqual(observer.link.send("app/state", {})[0], "applied")
        self.assertLessEqual(len(self.gateway._requests), MAX_TRACKED)

    def test_original_open_request_gets_a_final_observed_reply_without_client_repolling(self):
        self.assertEqual(self.connection.link.send("control/request", self.command("open"))[0], "accepted")
        for _ in range(5):
            self.advance(.1, (.2,))
        self.assertEqual([response["status"] for response in self.connection.responses],
                         ["applied", "accepted", "applied"])
        self.assertTrue(self.connection.responses[-1]["result"]["observed"])
        self.assertEqual(self.manager._gripper_pending, {})
        self.assertEqual(len(self.rig.adapter.commands), 1)

    def test_original_request_is_finally_rejected_on_backend_observation_timeout(self):
        self.assertEqual(self.connection.link.send("control/request", self.command())[0], "accepted")
        for _ in range(201):
            self.advance(.05)
        self.assertEqual(self.connection.responses[-1]["status"], "rejected")
        self.assertIn("observation timed out", self.connection.responses[-1]["detail"])
        self.assertEqual(self.connection.responses[-1]["result"]["error_code"], "GRIPPER_INITIAL_TIMEOUT")
        self.assertEqual(self.rig.run.failure["code"], "GRIPPER_INITIAL_TIMEOUT")
        self.assertEqual(self.manager._gripper_pending, {})
        self.assertEqual(len(self.rig.adapter.commands), 1)

    def test_short_grasp_sensor_delay_pauses_original_request_until_fresh_sample(self):
        rig = self.rig
        rig.port.prepare(live_fixture.TARGET, rig.run.run_id)
        rig.set_sensor_stale()
        self.assertEqual(self.connection.link.send("control/request", self.command())[0], "accepted")
        self.manager.poll()
        self.assertTrue(rig.run.sensor_wait)
        self.assertEqual(rig.adapter.commands, [])
        rig.restore_sensor()
        self.manager.poll()
        for _ in range(10):
            self.advance(.1, (.2, .2))
            if self.connection.responses[-1]["status"] == "applied":
                break
        self.assertEqual(self.connection.responses[-1]["status"], "applied")
        self.assertIsNone(rig.run.failure)
        self.assertFalse(rig.run.sensor_wait)
        self.assertEqual([c["command_id"] for c in rig.adapter.commands], ["initial", "anchor:initial"])

    def confirm_handover(self):
        rig = self.rig
        grasp = rig.confirmed_grip()
        self.assertEqual(rig.handover(grasp), "accepted")
        for _ in range(5):
            rig.sample(363, 100)
            if rig.port.status(rig.run.run_id, "grasp_ready", *grasp) == "applied":
                rig.run.handed_over = grasp[0]
                return grasp
        self.fail("No correction handover")

    def test_lift_requires_fresh_input_at_transition_and_before_move(self):
        rig = self.rig
        grasp = self.confirm_handover()
        transition = {"name": "phase_changed", "data": {"from_phase": "GRASP", "to_phase": "LIFT"},
                      "phase": "LIFT", "target_source": live_fixture.TARGET, "robot_source": rig.run.devices["robot"],
                      "grasp_id": None, "handover_gen": None}
        rig.set_sensor_stale()
        self.manager.poll()
        self.assertTrue(rig.run.sensor_wait)
        with self.assertRaises(Reject) as failure:
            self.manager._check_event_context(rig.run, transition)
        self.assertEqual(failure.exception.code, "BARRIER")
        rig.restore_sensor()
        self.manager._check_event_context(rig.run, transition)
        rig.run.phase = "LIFT"
        rig.set_sensor_stale()
        move = {**transition, "name": "move_started", "grasp_id": grasp[0], "handover_gen": grasp[1],
                "data": {"move_id": "m1", "target_ref": "pose:lift"}}
        with self.assertRaises(Reject) as failure:
            self.manager._check_event_context(rig.run, move)
        self.assertEqual(failure.exception.code, "SENSOR_INPUT_STALE")
        self.manager.poll()
        self.assertEqual((rig.run.state, rig.run.failure["phase"], rig.run.failure["code"]),
                         ("stopping", "LIFT", "SENSOR_INPUT_STALE"))

    def test_hold_wait_is_bounded_and_never_hides_a_changed_sensor_or_lost_grasp(self):
        for case, expected in (("persistent", "SENSOR_INPUT_TIMEOUT"),
                               ("changed", "SENSOR_CONNECTION_CHANGED"), ("lost_grasp", "GRASP_LOST")):
            with self.subTest(case=case):
                self.setUp()
                rig = self.rig
                self.confirm_handover()
                rig.run.phase = "HOLD"
                rig.set_sensor_stale(749_999)
                self.manager.poll()
                self.assertEqual(rig.run.state, "running")
                self.assertTrue(rig.run.sensor_wait)
                rig.restore_sensor()
                self.manager.poll()
                self.assertFalse(rig.run.sensor_wait)
                self.assertIsNone(rig.run.failure)
                if case == "persistent":
                    rig.set_sensor_stale(750_000)
                elif case == "changed":
                    rig.set_sensor_stale(connection_generation=4)
                else:
                    rig.set_sensor_stale()
                    rig.sample(363, 100, state=3)
                self.manager.poll()
                self.assertEqual((rig.run.state, rig.run.failure["phase"], rig.run.failure["code"]),
                                 ("stopping", "HOLD", expected))
                self.assertFalse(rig.run.sensor_wait)
                self.assertEqual(len(rig.adapter.commands), 3)

    def test_finite_hold_can_stop_correction_during_short_delay_and_wait_for_exact_fence(self):
        rig = self.rig
        grasp = self.confirm_handover()
        rig.run.phase = "HOLD"
        rig.set_sensor_stale()
        self.manager.poll()
        self.assertTrue(rig.run.sensor_wait)
        rig.adapter.ack_automatically = False
        self.assertEqual(rig.port.request(rig.run.run_id, "release_requested", live_fixture.TARGET, *grasp,
                         {"observation_ref": "hold-elapsed"}), "accepted")
        fence = rig.adapter.requested_generation
        self.assertGreater(fence, rig.adapter.acked_generation)
        self.assertIsNone(rig.control.status("gripper0")["correction"])
        answers = []
        rig.run.pending = {"name": "release_requested", "grasp_id": grasp[0], "gen": grasp[1],
                           "event_seq": 1, "replies": [lambda *result: answers.append(result)]}
        self.manager.poll()
        self.manager._poll_pending(rig.run)
        self.assertEqual(rig.run.state, "running")
        self.assertEqual(answers, [])
        rig.adapter.acked_generation = fence
        self.manager._poll_pending(rig.run)
        self.assertEqual(answers[-1][0], "applied")
        self.assertIsNone(rig.run.handed_over)
        self.assertIsNone(rig.run.failure)
        self.assertFalse(rig.run.sensor_wait)
        self.assertEqual(len(rig.adapter.commands), 3)

    def test_stop_child_exit_and_application_close_reject_pending_callbacks(self):
        for reason in ("stop", "child_exit", "close"):
            with self.subTest(reason=reason):
                self.setUp()
                self.assertEqual(self.connection.link.send("control/request", self.command())[0], "accepted")
                if reason == "stop":
                    self.manager._begin_stop(self.rig.run, "user")
                elif reason == "child_exit":
                    self.manager.child_exited(self.rig.run.run_id, 1)
                else:
                    self.manager.close()
                self.assertEqual(self.connection.responses[-1]["status"], "rejected")
                self.assertEqual(self.connection.responses[-1]["result"]["error_code"], "RUN_STOPPED")
                self.assertEqual(self.manager._gripper_pending, {})
                self.assertEqual(len(self.rig.adapter.commands), 1)

    def test_background_errors_reject_the_original_request_instead_of_leaving_it_pending(self):
        self.assertEqual(self.connection.link.send("control/request", self.command())[0], "accepted")
        with patch.object(self.manager, "_gripper_result", side_effect=OSError("synthetic observer failure")):
            self.manager.poll()
        self.assertEqual(self.connection.responses[-1]["status"], "rejected")
        self.assertIn("synthetic observer failure", self.connection.responses[-1]["detail"])
        self.assertEqual(self.manager._gripper_pending, {})
        self.assertEqual(len(self.rig.adapter.commands), 1)

    def test_changed_binding_rejects_the_original_request_without_republishing(self):
        self.assertEqual(self.connection.link.send("control/request", self.command())[0], "accepted")
        self.rig.route["revision"] = "replaced"
        self.manager.poll()
        self.assertEqual(self.connection.responses[-1]["status"], "rejected")
        self.assertEqual(self.manager._gripper_pending, {})
        self.assertEqual(len(self.rig.adapter.commands), 1)

    def test_separate_matching_requests_all_receive_the_same_final_observation(self):
        body = self.command("open")
        self.assertEqual(self.connection.link.send("control/request", body, req_id="first")[0], "accepted")
        self.assertEqual(self.connection.link.send("control/request", body, req_id="second")[0], "accepted")
        changed = {**body, "force": 30}
        self.assertEqual(self.connection.link.send("control/request", changed, req_id="different")[0], "rejected")
        self.assertEqual(len(self.manager._gripper_pending), 1)
        for _ in range(5):
            self.advance(.1, (.2,))
        first, second = (self.gateway._requests[request_id].last for request_id in ("first", "second"))
        self.assertEqual(first["status"], "applied")
        self.assertEqual(first["result"], second["result"])
        self.assertEqual(self.manager._gripper_pending, {})
        self.assertEqual(len(self.rig.adapter.commands), 1)

    def test_request_reuse_is_limited_to_scenario_commands_with_a_command_identity(self):
        gateway = Gateway("memory-session", {"control/request": lambda body, reply, caller: reply("accepted")})
        gateway._loop = SimpleNamespace(call_soon_threadsafe=lambda callback, *args: callback(*args))
        for client in ("scenario", "gui", "mcp"):
            caller = Caller(client, "memory-" + client, frozenset({"drive"}),
                            "r-test" if client == "scenario" else None)
            connection = MemoryConnection(gateway, caller)
            for action, command_id in (("open", "id-open"), ("grip", "id-grip"),
                                       ("prepare", "id-prepare"), ("grip", None)):
                with self.subTest(client=client, action=action, command_id=command_id):
                    body = {"action": action, "target_source": live_fixture.TARGET}
                    if command_id is not None:
                        body["command_id"] = command_id
                    connection.link.send("control/request", body)
                    connection.link.send("control/request", body)
                    same_id = connection.requests[-1]["req_id"] == connection.requests[-2]["req_id"]
                    self.assertEqual(same_id, client == "scenario" and action in ("open", "grip")
                                     and command_id is not None)


if __name__ == "__main__":
    unittest.main()
