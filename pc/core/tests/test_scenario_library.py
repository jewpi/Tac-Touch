"""Portable saved-scenario tests: literal fixtures, no device or private source imports."""
import ast
import copy
import hashlib
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from core.application.scenario_library import (
    FORMAT, MAX_SOURCE_BYTES, ORIGINALS, ScenarioLibrary, inspect_file, validate_correction,
)
from core.gateway import Caller


def config(template="hold-arm-v1", args=None, correction=None):
    return '"""Managed scenario configuration."""\nSCENARIO = ' + repr({
        "format": FORMAT, "template_id": template, "args": args or {}, "correction": correction or {},
    }) + "\n"


def caller(*sources):
    return Caller("gui", "library-test", frozenset({"observe", "edit"}),
                  targets=frozenset(sources) if sources else None)


class ScenarioInspectionTest(unittest.TestCase):
    def test_default_demo_presets_start_from_current_and_isolate_the_comparison_settings(self):
        examples = Path(__file__).resolve().parents[2] / "scenarios" / "examples"
        names = (
            "demo_01_egg_light_off.py", "demo_03_egg_light_on.py",
            "demo_04_cylinder_water_off.py", "demo_05_cylinder_water_on.py",
        )
        profiles = [inspect_file(name, (examples / name).read_text(encoding="utf-8")) for name in names]
        self.assertEqual([p["template_id"] for p in profiles], ["pick-place-1cycle-v1"] * 2 + ["hold-arm-v1"] * 2)
        for profile in profiles:
            with self.subTest(file=profile["file_name"]):
                self.assertIs(profile["args"]["start_from_current"], True)
                self.assertNotIn("require_home", profile["args"])
                self.assertNotIn("auto_return_home", profile["args"])
        self.assertTrue(all(p["args"]["finish_at_place_above"] is True for p in profiles[:2]))
        self.assertTrue(all("finish_at_place_above" not in p["args"] for p in profiles[2:]))
        self.assertEqual([p["args"]["hold_seconds"] for p in profiles[2:]], [15, 15])
        self.assertTrue(all(p["args"]["release_after_hold"] is True for p in profiles[2:]))
        light, light_on, cylinder, cylinder_on = profiles
        self.assertEqual(cylinder["args"]["pick_joints"], "30.0000, -5.0000, 150.0000, -55.0000, -27.5000, 0.0300")
        self.assertEqual(cylinder["args"]["lift_joints"], "30.0000, -22.6712, 131.8037, -19.1325, -27.5000, 0.0300")
        self.assertNotIn("lift_waypoints", cylinder["args"])
        self.assertIs(cylinder["args"]["lower_at_lift_speed"], True)
        for off, on in ((light, light_on), (cylinder, cylinder_on)):
            self.assertEqual(off["args"], {**on["args"], "allow_grasp_loss": True})
            self.assertIs(off["correction"]["settings"]["enable_position_feedback"], False)
            self.assertEqual(on["correction"], {
                **off["correction"],
                "settings": {**off["correction"]["settings"], "enable_position_feedback": True},
            })

    def test_grasp_loss_option_requires_the_exact_off_demo_and_disabled_position_controls(self):
        off = {"enable_position_feedback": False, "enable_position_relaxation": False}
        for file_name, settings in (("demo_05_cylinder_water_on.py", off),
                                    ("demo_04_cylinder_water_off.py", {**off, "enable_position_feedback": True}),
                                    ("demo_04_cylinder_water_off.py", {**off, "enable_position_relaxation": True})):
            with self.subTest(file_name=file_name, settings=settings), self.assertRaisesRegex(ValueError, "보정 OFF"):
                inspect_file(file_name, config(args={"allow_grasp_loss": True}, correction={"settings": settings}))

    def test_literal_keeps_original_template_parameters_without_io(self):
        hold = inspect_file("내 Hold.py", config())
        pick = inspect_file("운반.py", config("pick-place-1cycle-v1"))
        self.assertEqual(hold["source_kind"], "managed_config")
        self.assertEqual((hold["args"]["grasp_position"], hold["args"]["initial_force"],
                          hold["args"]["hold_seconds"]), (363, 20, 0))
        self.assertNotIn("release_after_hold", hold["args"])
        self.assertEqual((hold["correction"]["force"], hold["correction"]["max_close_delta"],
                          hold["correction"]["settings"]["min_grip_position"]), (100, 16, 50))
        self.assertEqual((pick["args"]["grasp_position"], pick["args"]["initial_force"]), (355, 20))
        self.assertNotIn("auto_return_home", pick["args"])
        self.assertNotIn("finish_at_place_above", pick["args"])
        self.assertEqual((pick["correction"]["force"], pick["correction"]["max_close_delta"],
                          pick["correction"]["settings"]["min_grip_position"]), (100, 32, 300))
        self.assertEqual(pick["correction"]["settings"]["slip_trigger_score"], .2)
        self.assertEqual(pick["correction"]["settings"]["slip_confirm_sample_count"], 3)
        self.assertFalse(pick["correction"]["settings"]["enable_position_relaxation"])

    def test_code_imports_calls_extra_statements_and_unknown_templates_are_rejected_without_execution(self):
        with tempfile.TemporaryDirectory() as root:
            marker = Path(root) / "executed"
            statement = f"__import__('pathlib').Path({str(marker)!r}).write_text('bad')"
            sources = [statement, "SCENARIO = " + statement,
                       "import pathlib\n" + config(), config() + statement,
                       config("unknown-template"), config(args={"serial_port": "/dev/example"})]
            for source in sources:
                with self.subTest(source=source[:40]), self.assertRaises(ValueError):
                    inspect_file("scenario.py", source)
                self.assertFalse(marker.exists())

    def test_reviewed_digest_dispatch_is_pinned_and_does_not_execute_source(self):
        # Private originals stay outside the repository. Pin their reviewed digests,
        # then exercise the same approval-map dispatch with a synthetic source.
        self.assertEqual(ORIGINALS, {
            "77bea8c30510fa753411291e7153e23cad672276b568e5dc4947b2b365fd3063": "hold-arm-v1",
            "80b93b9be1656fd68bc639a6c1ca6959a98fb100178aea9add2e559e45bcd60f": "pick-place-1cycle-v1",
        })
        source = "raise AssertionError('Imported source must never execute')\n"
        digest = hashlib.sha256(source.encode("utf-8")).hexdigest()
        for template in ("hold-arm-v1", "pick-place-1cycle-v1"):
            with self.subTest(template=template), patch.dict(ORIGINALS, {digest: template}):
                result = inspect_file("renamed.py", "\ufeff" + source.replace("\n", "\r\n"))
                self.assertEqual((result["template_id"], result["source_kind"], result["source_sha256"]),
                                 (template, "reviewed_original", digest))

    def test_file_names_byte_limits_and_argument_bounds_are_checked(self):
        for name in ("/tmp/a.py", "..\\a.py", "a\x00.py", "a\n.py", "a.txt", "", "a" * 253 + ".py"):
            with self.subTest(name=name), self.assertRaises(ValueError):
                inspect_file(name, config())
        for content in ("", "#" * (MAX_SOURCE_BYTES + 1), "한" * (MAX_SOURCE_BYTES // 3 + 1)):
            with self.subTest(bytes=len(content.encode("utf-8"))), self.assertRaises(ValueError):
                inspect_file("a.py", content)
        for args in ({"grasp_position": True}, {"grasp_position": 1000}, {"hold_seconds": -1},
                     {"hold_seconds": float("inf")}, {"pause_seconds": 11},
                     {"open_position": 350, "grasp_position": 363}):
            with self.subTest(args=args), self.assertRaises(ValueError):
                inspect_file("a.py", config(args=args))
        with self.assertRaises(ValueError):
            inspect_file("a.py", config("pick-place-1cycle-v1", args={"grasp_position": 299}))
        for args in ({"auto_return_home": True}, {"finish_at_place_above": "true"}):
            with self.subTest(args=args), self.assertRaises(ValueError):
                inspect_file("a.py", config("pick-place-1cycle-v1", args=args))

    def test_invalid_policy_settings_and_unknown_fields_cannot_be_saved(self):
        for correction in ({"force": True}, {"force": 101}, {"max_close_delta": -1},
                           {"policy": "external-script"}, {"source": "gripper:other"},
                           {"settings": {"slip_confirm_sample_count": 0}},
                           {"settings": {"slip_trigger_score": 1}},
                           {"settings": {"min_grip_position": -1}},
                           {"settings": {"not_a_setting": 1}}, {"entrypoint": "/tmp/run.py"}):
            with self.subTest(correction=correction), self.assertRaises(ValueError):
                inspect_file("a.py", config(correction=correction))
        with self.assertRaises(ValueError):
            inspect_file("a.py", config(template=[]))

    def test_one_maximum_controls_both_session_and_score_policy_without_mutating_input(self):
        original = {"max_close_delta": 9, "settings": {"position_feedback_max_close_delta": 32,
                    "slip_trigger_score": .35, "slip_release_score": .35}}
        before = copy.deepcopy(original)
        result = inspect_file("a.py", config(correction=original))["correction"]
        self.assertEqual((result["max_close_delta"], result["settings"]["position_feedback_max_close_delta"]), (9, 9))
        self.assertEqual(result["settings"]["slip_confirm_sample_count"], 3)
        self.assertEqual(original, before)
        self.assertEqual(validate_correction({"policy": "bounded_step", "force": 20, "max_close_delta": 3}),
                         {"policy": "bounded_step", "force": 20, "max_close_delta": 3})


class ScenarioLibraryPersistenceTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.library = ScenarioLibrary(self.root)
        self.caller = caller()

    def save(self, **overrides):
        return self.library.save({"file_name": "hold.py", "content": config(), **overrides}, self.caller)

    def test_saved_home_file_keeps_its_joint_goal_across_reopen_without_changing_default(self):
        examples = Path(__file__).resolve().parents[2] / "scenarios" / "examples"
        default_file = examples / "return_home_managed.py"
        custom_file = examples / "return_home_current_pose.py"
        custom_content = custom_file.read_text(encoding="utf-8")
        angles = ast.literal_eval(ast.parse(custom_content).body[-1].value)["args"]["home_joints"]
        default = self.save(file_name=default_file.name, content=default_file.read_text(encoding="utf-8"))
        custom = self.save(file_name=custom_file.name, display_name="홈 복귀 · 저장한 자세", content=custom_content)
        reopened = ScenarioLibrary(self.root)
        self.assertEqual(reopened.get(default["scenario_id"])["args"], {})
        self.assertEqual(reopened.get(custom["scenario_id"])["args"], {"home_joints": angles})
        self.assertEqual(reopened.get(custom["scenario_id"])["correction"], {})

    def test_reimporting_calibrated_demo_position_keeps_current_pose_start(self):
        path = Path(__file__).resolve().parents[2] / "scenarios" / "examples" / "demo_01_egg_light_off.py"
        content = path.read_text(encoding="utf-8")
        original = self.save(file_name=path.name, content=content)
        source = ast.literal_eval(ast.parse(content).body[-1].value)
        previous_position = source["args"]["grasp_position"]
        new_position = previous_position + 1 if previous_position < 999 else previous_position - 1
        source["args"]["grasp_position"] = new_position
        calibrated = self.save(file_name=path.name, content="SCENARIO = " + repr(source))
        reopened = ScenarioLibrary(self.root)
        self.assertEqual(reopened.get(original["scenario_id"])["args"]["grasp_position"], previous_position)
        self.assertEqual(reopened.get(calibrated["scenario_id"])["args"]["grasp_position"], new_position)
        self.assertIs(reopened.get(calibrated["scenario_id"])["args"]["start_from_current"], True)

    def test_legacy_demo_calibration_and_revisions_are_preserved_without_rewriting_library(self):
        egg = self.save(file_name="renamed.py", display_name="보정 계란",
                        content=config("pick-place-1cycle-v1", {"require_home": True, "grasp_position": 358}),
                        correction={"force": 77})
        cylinder = self.save(content=config(args={"require_home": True}))
        generic = self.save(file_name="demo_01_egg_light_off.py",
                            content=config("pick-place-1cycle-v1", {"require_home": True}))
        data = json.loads(self.library.path.read_text(encoding="utf-8"))
        data["entries"][0]["source_sha256"] = "3cb9746d73de3770b0611d2ff9315dde934e86ef184361067335e0281d8c58d9"
        data["entries"][1]["source_sha256"] = "75010a121fff1d8d8a5d26ee820e54e0944ccb3d8dd129e23dddd9feeb71436d"
        self.library.path.write_text(json.dumps(data), encoding="utf-8")
        before = self.library.path.read_bytes()
        reopened = ScenarioLibrary(self.root)
        egg_loaded, cylinder_loaded, generic_loaded = reopened.list(self.caller)
        self.assertEqual(egg_loaded["args"], {**egg["args"], "auto_return_home": True, "finish_at_place_above": True})
        self.assertEqual(egg_loaded["correction"], egg["correction"])
        for field in ("scenario_id", "display_name", "revision", "file_name"):
            self.assertEqual(egg_loaded[field], egg[field])
        self.assertEqual(egg_loaded["phases"][-2:], ["RETURN_PLACE_ABOVE", "FINISHED"])
        self.assertEqual(cylinder_loaded["args"], {**cylinder["args"], "auto_return_home": True,
                                                  "hold_seconds": 30.0, "release_after_hold": True})
        self.assertEqual(generic_loaded["args"], generic["args"])
        self.assertEqual(generic_loaded["phases"][-2:], ["FINAL_RETURN_PICK_ABOVE1", "FINISHED"])
        self.assertEqual(reopened.get(egg["scenario_id"])["args"], egg_loaded["args"])
        self.assertEqual(self.library.path.read_bytes(), before)
        updated = reopened.save({"scenario_id": egg["scenario_id"], "expected_revision": egg["revision"],
                                 "args": {"grasp_position": 359}}, self.caller)
        self.assertEqual(updated["args"], {**egg_loaded["args"], "grasp_position": 359})

    def test_existing_auto_home_cylinders_use_timed_release_with_their_saved_calibration(self):
        off = self.save(display_name="실린더 OFF", content=config(args={
            "require_home": True, "auto_return_home": True, "grasp_position": 370, "initial_force": 25,
        }), correction={"force": 81, "settings": {"enable_position_feedback": False}})
        on = self.save(display_name="실린더 ON", content=config(args={
            "require_home": True, "auto_return_home": True, "grasp_position": 372, "initial_force": 26,
        }), correction={"force": 82, "settings": {"enable_position_feedback": True}})
        custom = self.save(file_name="demo_04_cylinder_water_off.py",
                           content=config(args={"hold_seconds": 10}))
        data = json.loads(self.library.path.read_text(encoding="utf-8"))
        data["entries"][0]["source_sha256"] = "c5344cf36970328869887f03d835a91bff15914481994d7332fbebd04f21ad84"
        data["entries"][1]["source_sha256"] = "c30322f5f17d80ea2291d25a39146d41544de5ff0810f428321348c86f87ab27"
        self.library.path.write_text(json.dumps(data), encoding="utf-8")
        before = self.library.path.read_bytes()
        reopened = ScenarioLibrary(self.root)
        off_loaded, on_loaded, custom_loaded = reopened.list(self.caller)
        for original, loaded in ((off, off_loaded), (on, on_loaded)):
            self.assertEqual(loaded["args"], {**original["args"], "hold_seconds": 30.0, "release_after_hold": True})
            for field in ("scenario_id", "display_name", "revision", "correction"):
                self.assertEqual(loaded[field], original[field])
            self.assertEqual(loaded["phases"][-3:], ["LOWER_TO_PICK", "RELEASE", "FINISHED"])
        self.assertEqual(custom_loaded, custom)
        self.assertEqual(self.library.path.read_bytes(), before)
        edited = reopened.save({"scenario_id": off["scenario_id"], "expected_revision": off["revision"],
                                "args": {"grasp_position": 371}}, self.caller)
        self.assertEqual(ScenarioLibrary(self.root).get(off["scenario_id"])["args"], edited["args"])

    def test_same_file_can_create_multiple_named_profiles_and_restart_preserves_them(self):
        first = self.save()
        second = self.save(display_name=" ", correction={"force": 80, "max_close_delta": 8})
        third = self.save(display_name="  원본 Hold  ")
        self.assertEqual([s["display_name"] for s in (first, second, third)],
                         ["자체 시나리오1", "자체 시나리오2", "원본 Hold"])
        self.assertEqual([s["scenario_id"] for s in (first, second, third)],
                         ["user-scenario-1", "user-scenario-2", "user-scenario-3"])
        restored = ScenarioLibrary(self.root)
        self.assertEqual(restored.list(self.caller), self.library.list(self.caller))
        self.assertEqual(restored.get(first["scenario_id"])["correction"]["max_close_delta"], 16)
        self.assertEqual(restored.get(second["scenario_id"])["correction"]["max_close_delta"], 8)
        self.assertEqual(restored.save({"file_name": "a.py", "content": config()}, self.caller)["display_name"],
                         "자체 시나리오4")
        saved_json = json.loads(self.library.path.read_text(encoding="utf-8"))
        self.assertNotIn("content", saved_json["entries"][0])
        self.assertNotIn("entrypoint", saved_json["entries"][0])

    def test_edit_keeps_file_snapshot_increments_revision_and_stale_edit_changes_nothing(self):
        first = self.save()
        updated = self.library.save({"scenario_id": first["scenario_id"], "expected_revision": 1,
                                     "display_name": "수정 Hold", "correction": {"max_close_delta": 7}}, self.caller)
        self.assertEqual((updated["revision"], updated["display_name"]), (2, "수정 Hold"))
        self.assertEqual(updated["source_sha256"], first["source_sha256"])
        self.assertEqual(updated["file_name"], "hold.py")
        self.assertEqual(updated["args"], first["args"])
        before = self.library.path.read_bytes()
        with self.assertRaises(ValueError):
            self.library.save({"scenario_id": first["scenario_id"], "expected_revision": 1,
                               "display_name": "stale"}, self.caller)
        self.assertEqual(self.library.path.read_bytes(), before)
        self.assertEqual(self.library.next_number, 2)
        self.assertEqual(self.library.get(first["scenario_id"])["display_name"], "수정 Hold")

    def test_partial_edit_keeps_saved_threshold_and_blank_name_uses_its_own_number(self):
        first = self.save(correction={"force": 90, "settings": {"slip_trigger_score": .4,
            "slip_release_score": .4, "position_relax_score_threshold": .4}})
        self.save()
        updated = self.library.save({"scenario_id": first["scenario_id"], "expected_revision": 1,
            "display_name": "", "correction": {"force": 80}}, self.caller)
        self.assertEqual(updated["display_name"], "자체 시나리오1")
        self.assertEqual(updated["correction"]["settings"]["slip_trigger_score"], .4)
        self.assertEqual(updated["correction"]["force"], 80)

    def test_corrupt_metadata_and_inconsistent_position_bounds_are_rejected(self):
        with self.assertRaises(ValueError):
            self.save(correction={"settings": {"min_grip_position": 360}, "max_close_delta": 16})
        self.save()
        data = json.loads(self.library.path.read_text(encoding="utf-8"))
        del data["entries"][0]["file_name"]
        self.library.path.write_text(json.dumps(data), encoding="utf-8")
        with self.assertRaises(ValueError):
            ScenarioLibrary(self.root)

    def test_saved_snapshots_and_views_are_independent_copies(self):
        result = self.save()
        sid = result["scenario_id"]
        result["correction"]["settings"]["slip_trigger_score"] = .99
        self.library.get(sid)["args"]["grasp_position"] = 999
        listed = self.library.list(self.caller)
        listed[0]["correction"]["force"] = 0
        self.assertEqual(self.library.get(sid)["correction"]["settings"]["slip_trigger_score"], .2)
        self.assertEqual(self.library.get(sid)["correction"]["force"], 100)
        self.assertEqual(self.library.get(sid)["args"]["grasp_position"], 363)

    def test_explicit_sources_are_authorized_on_create_edit_and_scoped_list(self):
        allowed = self.save(correction={"source": "sensor:allowed"})
        self.save(correction={"source": "sensor:other"})
        automatic = self.save()
        limited = caller("sensor:allowed")
        self.assertEqual([s["scenario_id"] for s in self.library.list(limited)],
                         [allowed["scenario_id"], automatic["scenario_id"]])
        before = self.library.path.read_bytes()
        with self.assertRaises(ValueError):
            self.library.save({"file_name": "a.py", "content": config(),
                               "correction": {"source": "sensor:other"}}, limited)
        with self.assertRaises(ValueError):
            self.library.save({"scenario_id": "user-scenario-2", "expected_revision": 1,
                               "correction": {"source": "sensor:allowed"}}, limited)
        self.assertEqual(self.library.path.read_bytes(), before)
        updated = self.library.save({"scenario_id": allowed["scenario_id"], "expected_revision": 1,
                                     "correction": {"force": 90}}, limited)
        self.assertNotIn("source", updated["correction"])

    def test_failed_atomic_write_preserves_existing_file_memory_and_next_number(self):
        first = self.save()
        before = self.library.path.read_bytes()
        with patch("core.application.scenario_library.atomic_json", side_effect=OSError("disk full")):
            with self.assertRaises(OSError):
                self.save(display_name="cannot save")
            with self.assertRaises(OSError):
                self.library.save({"scenario_id": first["scenario_id"], "expected_revision": 1,
                                   "display_name": "cannot update"}, self.caller)
        self.assertEqual(self.library.path.read_bytes(), before)
        self.assertEqual(self.library.next_number, 2)
        self.assertEqual(self.library.get(first["scenario_id"])["revision"], 1)
        self.assertEqual(ScenarioLibrary(self.root).list(self.caller), self.library.list(self.caller))

    def test_corrupt_persisted_revision_or_duplicate_ids_are_rejected(self):
        self.save()
        data = json.loads(self.library.path.read_text(encoding="utf-8"))
        for change in (lambda d: d["entries"][0].update(revision=True),
                       lambda d: d["entries"].append(copy.deepcopy(d["entries"][0])),
                       lambda d: d.update(next_number=1)):
            broken = copy.deepcopy(data)
            change(broken)
            self.library.path.write_text(json.dumps(broken), encoding="utf-8")
            with self.assertRaises(ValueError):
                ScenarioLibrary(self.root)


if __name__ == "__main__":
    unittest.main()
