"""Managed pose settings verified with synthetic inputs and a test-only template."""

from dataclasses import dataclass
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

from core.application.scenario_library import FORMAT, ScenarioLibrary, inspect_file
from core.gateway import Caller
from core.launcher.registry import ScenarioSpec


TEMPLATE_ID = "hold-arm-v1"
FILE_NAME = "synthetic_hold.py"


@dataclass(frozen=True)
class SyntheticHoldPlan:
    pick_joints: str | None = None
    lift_joints: str | None = None
    lift_waypoints: str | None = None


def managed_config(args):
    return "SCENARIO = " + repr({"format": FORMAT, "template_id": TEMPLATE_ID, "args": args})


class ManagedHoldPosesTest(unittest.TestCase):
    def setUp(self):
        spec = ScenarioSpec.from_dict({
            "scenario_id": TEMPLATE_ID,
            "version": "1",
            "entrypoint": ["{python}", "--version"],
            "args_schema": {
                "pick_joints": {"type": "string", "max_length": 32},
                "lift_joints": {"type": "string", "max_length": 32},
                "lift_waypoints": {"type": "string", "max_length": 128},
            },
            "required_roles": ["robot"],
            "contexts": ["mock"],
            "phases": ["ready", "hold"],
        })
        defaults = {"policy": "bounded_step", "force": 1, "max_close_delta": 1}
        template_info = patch(
            "core.application.scenario_library.template_info",
            return_value=(spec, SyntheticHoldPlan, defaults),
        )
        template_info.start()
        self.addCleanup(template_info.stop)

    def test_waypoints_keep_order_through_inspection_save_and_reload(self):
        caller = Caller("gui", "synthetic-pose-test", frozenset({"observe", "edit"}))
        args = {
            "pick_joints": "1,2,3,4,5,6",
            "lift_joints": "3,4,5,6,7,8",
            "lift_waypoints": "2,3,4,5,6,7; 3,4,5,6,7,8",
        }
        content = managed_config(args)
        inspected = inspect_file(FILE_NAME, content)
        self.assertEqual(inspected["args"], args)

        with TemporaryDirectory() as root:
            saved = ScenarioLibrary(root).save({"file_name": FILE_NAME, "content": content}, caller)
            restored = ScenarioLibrary(root).get(saved["scenario_id"])
            self.assertEqual(restored["args"], args)

    def test_absent_waypoints_stay_absent(self):
        args = {"pick_joints": "1,2,3,4,5,6"}
        inspected = inspect_file(FILE_NAME, managed_config(args))
        self.assertEqual(inspected["args"], args)

    def test_invalid_pose_values_are_rejected_before_registration(self):
        for args in ({"pick_joints": [1, 2, 3]}, {"lift_joints": "0" * 33}, {"lift_waypoints": "0" * 129}):
            with self.subTest(args=args), self.assertRaises(ValueError):
                inspect_file(FILE_NAME, managed_config(args))
