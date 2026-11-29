"""Virtual-time managed grasp deadlines; no ROS, ports or wall-clock waits."""
import copy
from types import SimpleNamespace
import unittest

from core.application.execution import ApplicationRuns
from core.launcher.scenario import EventRejected
from core.launcher.scenario_client import AppGripper
from . import test_live_scenario_commands as live_fixture


class ScenarioGripperTimeoutTest(unittest.TestCase):
    def managed_client(self, settle_after):
        rig = live_fixture.LiveScenarioCommandTest()
        rig.setUp()
        rig.run.phase = "GRASP"
        requests, events = [], []
        target = live_fixture.TARGET
        manager = SimpleNamespace(handover=rig.port, runtime=rig.runtime,
            _runs={rig.run.run_id: rig.run}, _need=lambda *_: None,
            grip_for=lambda caller, source, operation: operation(source))
        caller = SimpleNamespace(run_id=rig.run.run_id, allows=lambda source: source == target)

        def send(topic, body):
            self.assertEqual(topic, "control/request")
            requests.append(copy.deepcopy(body))
            self.assertEqual(events, [])
            replies = []
            ApplicationRuns.grip_handler(manager, body, lambda *answer: replies.append(answer), caller)
            status, detail, *result = replies[-1]
            return status, detail, result[0] if result else None

        def advance(seconds):
            command = rig.adapter.commands[-1]
            watch = rig.port.live_commands[(rig.run.run_id, command["command_id"])]["watch"]
            elapsed = rig.now + seconds - watch.requested_at
            settled = elapsed + 1e-9 >= settle_after[len(rig.adapter.commands) - 1]
            rig.sample(command["position"], command["force"],
                       actual=361 if command["position"] == 363 else command["position"],
                       state=1 if settled else 0, advance=seconds)
            rig.port.renew_run(rig.run.run_id)
            rig.control.tick()

        runner = SimpleNamespace(gripper=target, check=lambda: None,
                                 event=lambda *args: events.append(args))
        client = AppGripper(runner, SimpleNamespace(send=send), "live",
                            clock=lambda: rig.now, sleep=advance)
        return rig, client, requests, events

    def test_slow_initial_grasp_leaves_a_full_observation_window_for_the_anchor(self):
        rig, client, requests, events = self.managed_client((9.3, .7))
        started = rig.now

        grasp = client.grip(363, 20)

        initial_id = requests[0]["command_id"]
        initial = rig.port.live_commands[(rig.run.run_id, initial_id)]["watch"]
        anchor = rig.port.live_commands[(rig.run.run_id, "anchor:" + initial_id)]["watch"]
        self.assertAlmostEqual(anchor.requested_at - started, 9.4)
        self.assertAlmostEqual(rig.now - started, 10.2)
        self.assertIsNotNone(initial.observation)
        self.assertIsNotNone(anchor.observation)
        self.assertEqual([(command["position"], command["force"]) for command in rig.adapter.commands],
                         [(363, 20), (361, 20)])
        self.assertTrue(all(body == requests[0] for body in requests))
        self.assertEqual(grasp, (rig.port.grasps[live_fixture.TARGET]["grasp_id"], 0))
        self.assertEqual([event[0] for event in events], ["initial_grasp"])
        self.assertEqual(client.observation, rig.port.grasps[live_fixture.TARGET]["observation_ref"])

    def test_each_backend_command_still_rejects_after_ten_seconds_without_arrival(self):
        for stage, settle_after, command_count in (
                ("initial", (float("inf"),), 1),
                ("anchor", (.2, float("inf")), 2)):
            with self.subTest(stage=stage):
                rig, client, requests, events = self.managed_client(settle_after)
                with self.assertRaisesRegex(EventRejected, "Gripper command observation timed out"):
                    client.grip(363, 20)
                command_id = rig.adapter.commands[-1]["command_id"]
                watch = rig.port.live_commands[(rig.run.run_id, command_id)]["watch"]
                self.assertGreater(rig.now - watch.requested_at, 10)
                self.assertLessEqual(rig.now - watch.requested_at, 10.05 + 1e-9)
                self.assertEqual(len(rig.adapter.commands), command_count)
                self.assertTrue(all(body == requests[0] for body in requests))
                self.assertEqual(events, [])
                self.assertIsNone(client.grasp)

    def test_default_pending_request_deadlines_cover_both_grip_stages(self):
        for action, expected_seconds in (("grip", 21), ("open", 10), ("prepare", 10)):
            with self.subTest(action=action):
                now, requests, events = [0.0], [], []
                runner = SimpleNamespace(gripper=live_fixture.TARGET, check=lambda: None,
                                         event=lambda *args: events.append(args))

                def send(topic, body):
                    requests.append(copy.deepcopy(body))
                    return "accepted", "waiting", {"pending": True, "context": "live"}

                client = AppGripper(runner, SimpleNamespace(send=send), "live",
                    clock=lambda: now[0], sleep=lambda seconds: now.__setitem__(0, now[0] + seconds))
                with self.assertRaises(EventRejected) as error:
                    if action == "grip":
                        client.grip(363, 20)
                    else:
                        getattr(client, action)()
                self.assertEqual(error.exception.code, "OBSERVATION_TIMEOUT")
                self.assertAlmostEqual(now[0], expected_seconds)
                self.assertTrue(all(body == requests[0] for body in requests))
                self.assertEqual(events, [])


if __name__ == "__main__":
    unittest.main()
