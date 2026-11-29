"""Managed live admission checks collection before spawning; no ROS or ports."""
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from core.application.__main__ import compose
from core.application.scenario_library import template_info
from core.gateway.server import Caller
from core.tests.test_application_handover import Spawner, Watch


class ScenarioSensorPreflightTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.runtime, _, _ = compose(data_dir=Path(temporary.name), demo=True,
            execution={"watch": Watch(), "spawner": Spawner()})
        self.addCleanup(self.runtime.close)
        self.runtime.mode = "live"
        self.manager = self.runtime.scenarios
        self.manager.live_admission = lambda spec, devices: {"robot_source": devices["robot"]}
        self.caller = Caller("gui", "test-gui", frozenset({"observe", "drive"}))

    def start(self, scenario_id, **options):
        spec, _, _ = template_info(scenario_id)
        self.manager.registry[scenario_id] = spec
        answers = []
        self.manager.handlers()["scenario/request"]({"action": "start", "scenario_id": scenario_id,
            "devices": {"robot": "robot:arm0", "gripper": "gripper:gripper0"},
            "context": "live", "args": {}, **options}, lambda *answer: answers.append(answer), self.caller)
        return answers[-1]

    def test_disconnected_sensor_rejects_both_templates_without_a_run_or_reservation(self):
        with patch.object(self.runtime, "correction_sources", return_value=["sensor:mcu0"]), \
                patch.object(self.runtime, "source_ready", return_value={"ready": False,
                    "detail": "센서 연결과 입력 헤더를 확인하세요"}), \
                patch.object(self.manager.handover, "reserve") as reserve, \
                patch.object(self.manager.spawner, "spawn") as spawn:
            for scenario_id in ("hold-arm-v1", "pick-place-1cycle-v1"):
                with self.subTest(scenario_id=scenario_id):
                    answer = self.start(scenario_id)
                    self.assertEqual(answer[0], "rejected")
                    self.assertIn("센서 연결과 입력 헤더", answer[1])
                    self.assertEqual(self.manager._held, {})
                    self.assertEqual(self.manager._runs, {})
            reserve.assert_not_called()
            spawn.assert_not_called()

    def test_wrong_format_rejects_before_reserving_the_gripper(self):
        with patch.object(self.runtime, "correction_sources", return_value=["sensor:mcu0"]), \
                patch.object(self.runtime, "source_ready", return_value={"ready": True,
                    "input_format": "csv"}), patch.object(self.manager.handover, "reserve") as reserve:
            answer = self.start("hold-arm-v1")
        self.assertEqual(answer[0], "rejected")
        self.assertIn("input format", answer[1])
        self.assertEqual(self.manager._held, {})
        self.assertEqual(self.manager._runs, {})
        reserve.assert_not_called()

    def test_ready_motion_source_can_start_after_a_failed_preflight(self):
        with patch.object(self.runtime, "correction_sources", return_value=["sensor:mcu0"]), \
                patch.object(self.runtime, "source_ready", side_effect=[
                    {"ready": False, "detail": "sensor disconnected"},
                    {"ready": True, "input_format": "motion"}]), \
                patch.object(self.runtime, "authorize_scenario"), \
                patch.object(self.manager.spawner, "spawn") as spawn:
            self.assertEqual(self.start("hold-arm-v1")[0], "rejected")
            answer = self.start("hold-arm-v1")
        self.assertEqual(answer[0], "accepted", answer)
        self.assertEqual(len(self.manager._runs), 1)
        spawn.assert_called_once()

    def test_explicit_sensor_selection_is_kept_with_multiple_assigned_boards(self):
        with patch.object(self.runtime, "correction_sources", return_value=["sensor:mcu0", "sensor:other"]), \
                patch.object(self.runtime, "source_ready", return_value={"ready": True,
                    "input_format": "motion"}) as ready, patch.object(self.runtime, "authorize_scenario"), \
                patch.object(self.manager.spawner, "spawn") as spawn:
            answer = self.start("hold-arm-v1", correction={"source": "sensor:other",
                "policy": "hold_motion", "force": 100, "max_close_delta": 16})
        self.assertEqual(answer[0], "accepted", answer)
        ready.assert_called_once_with("sensor:other")
        self.assertEqual(spawn.call_args.args[0]["correction"]["source"], "sensor:other")
