"""Profiles preserve coordinates and version identity across save/apply/restart."""

import copy
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from core.profiles import ProfileStore, validate_profile, validate_installation


def profile(format="csv"):
    return {"schema_version": 1, "id": "tip-a", "version": "1.0", "name": "Test tip",
            "coordinate_frame": "tip", "length_unit": "mm", "rotation_unit": "deg", "input_format": format,
            "sensors": [{"sensor_id": "left-0", "channel_id": 0, "group": "left", "row": 0, "col": 0,
                         "x_sign": -1, "y_sign": 1, "position": [1.5, 2, 3], "rotation": [0, 90, 0]}]}


class ProfileTest(unittest.TestCase):
    def test_round_trip_and_mount_are_independent(self):
        with tempfile.TemporaryDirectory() as tmp:
            store = ProfileStore(Path(tmp))
            saved = store.save(profile())
            installation = store.install({"profile_id": saved["id"], "version": saved["version"], "device_key": "a",
                                          "mount": {"link": "finger", "position": [30, 0, 0], "rotation": [0, 0, 180]}})
            restored = ProfileStore(Path(tmp))
            self.assertEqual(restored.get("tip-a", "1.0"), saved)
            self.assertEqual(restored.installations(), [installation])
            self.assertEqual(restored.layout()["channels"][0]["position"], [1.5, 2, 3])
            self.assertEqual(restored.layout()["channels"][0]["x_sign"], -1)

    def test_version_is_immutable(self):
        with tempfile.TemporaryDirectory() as tmp:
            store = ProfileStore(Path(tmp))
            store.save(profile())
            changed = profile()
            changed["sensors"][0]["position"][0] = 40
            with self.assertRaises(ValueError):
                store.save(changed)
            self.assertEqual(store.get("tip-a", "1.0"), profile())
            changed["version"] = "1.1"
            store.save(changed)
            self.assertEqual(len(store.list()), 2)

    def test_rejects_paths_nonfinite_duplicate_cells_and_unknown_units(self):
        for field, value in (("id", "../tip"), ("version", "../1"), ("length_unit", "m"), ("schema_version", True)):
            candidate = profile()
            candidate[field] = value
            with self.subTest(field=field), self.assertRaises(ValueError):
                validate_profile(candidate)
        candidate = profile()
        candidate["sensors"][0]["position"][0] = float("nan")
        with self.assertRaises(ValueError):
            validate_profile(candidate)
        candidate = profile()
        candidate["sensors"].append(copy.deepcopy(candidate["sensors"][0]))
        with self.assertRaises(ValueError):
            validate_profile(candidate)
        with self.assertRaises(ValueError):
            validate_installation({"device_key": "a", "profile_id": "../a", "version": "1"})

    def test_same_group_names_on_two_devices_are_namespaced(self):
        with tempfile.TemporaryDirectory() as tmp:
            store = ProfileStore(Path(tmp))
            store.save(profile())
            for key in ("a", "b"):
                store.install({"profile_id": "tip-a", "version": "1.0", "device_key": key})
            self.assertEqual({c["tip"] for c in store.layout()["channels"]}, {"a/left", "b/left"})


class ProfileCaseIdentityTest(unittest.TestCase):
    """Cross-platform policy tests; these do not emulate a Windows filesystem."""

    def test_case_aliases_are_rejected_before_writing_and_preserve_installation(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "프로필 저장 테스트"
            store = ProfileStore(root)
            original = dict(profile(), id="Demo", version="V1")
            store.save(original)
            installation = store.install({"device_key": "a", "profile_id": "Demo", "version": "V1"})
            before = {p.name: p.read_bytes() for p in (root / "profiles").iterdir()}
            installation_bytes = (root / "installations.json").read_bytes()
            for profile_id, profile_version in (("demo", "V1"), ("Demo", "v1"), ("demo", "v1")):
                with self.subTest(id=profile_id, version=profile_version):
                    candidate = dict(original, id=profile_id, version=profile_version)
                    with patch("core.profiles.service.atomic_json") as write:
                        with self.assertRaisesRegex(ValueError, "대소문자 충돌"):
                            store.save(candidate)
                        write.assert_not_called()
                    self.assertEqual(store.list(), [original])
                    self.assertEqual(store.installations(), [installation])
            self.assertEqual({p.name: p.read_bytes() for p in (root / "profiles").iterdir()}, before)
            self.assertEqual((root / "installations.json").read_bytes(), installation_bytes)
            restored = ProfileStore(root)
            self.assertEqual(restored.get("Demo", "V1"), original)
            self.assertEqual(restored.installations(), [installation])
            self.assertEqual(restored.layout()["channels"][0]["source"], "sensor:a")
            with self.assertRaisesRegex(ValueError, "대소문자 충돌"):
                restored.save(dict(original, id="demo"))

    def test_existing_uppercase_identity_and_new_distinct_version_round_trip(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            directory = root / "profiles"
            directory.mkdir()
            original = dict(profile(), id="Demo", version="V1")
            # The previous format is loaded directly; no rename or lowercase migration.
            path = directory / "4-Demo-V1.json"
            path.write_text(json.dumps(original), encoding="utf-8")
            (root / "installations.json").write_text(json.dumps([
                {"device_key": "a", "profile_id": "Demo", "version": "V1"}
            ]), encoding="utf-8")
            before = path.read_bytes()
            store = ProfileStore(root)
            with patch("core.profiles.service.atomic_json") as write:
                self.assertEqual(store.save(original), original)
                write.assert_not_called()
            newer = dict(original, version="V2")
            store.save(newer)
            restored = ProfileStore(root)
            self.assertEqual(restored.get("Demo", "V1"), original)
            self.assertEqual(restored.get("Demo", "V2"), newer)
            self.assertEqual(restored.installations()[0]["profile_id"], "Demo")
            self.assertEqual(restored.installations()[0]["version"], "V1")
            self.assertEqual(path.read_bytes(), before)

    def test_startup_refuses_legacy_collisions_without_rewriting_files(self):
        for alias in ({"id": "demo"}, {"version": "v1"}, {"name": "Conflicting content"}):
            with self.subTest(alias=alias), tempfile.TemporaryDirectory() as tmp:
                directory = Path(tmp) / "profiles"
                directory.mkdir()
                original = dict(profile(), id="Demo", version="V1")
                # Distinct filenames let the loader check migrated legacy metadata
                # on both case-sensitive and case-insensitive filesystems.
                for name, value in (("legacy-a.json", original), ("legacy-b.json", dict(original, **alias))):
                    (directory / name).write_text(json.dumps(value), encoding="utf-8")
                before = {p.name: p.read_bytes() for p in directory.iterdir()}
                with self.assertRaises(ValueError):
                    ProfileStore(Path(tmp))
                self.assertEqual({p.name: p.read_bytes() for p in directory.iterdir()}, before)

    def test_failed_save_does_not_reserve_a_case_spelling(self):
        with tempfile.TemporaryDirectory() as tmp:
            store = ProfileStore(Path(tmp))
            original = dict(profile(), id="Demo", version="V1")
            with patch("core.profiles.service.atomic_json", side_effect=OSError("write failed")):
                with self.assertRaises(OSError):
                    store.save(original)
            self.assertEqual(store.list(), [])
            replacement = dict(original, id="demo", version="v1")
            self.assertEqual(store.save(replacement), replacement)
            self.assertEqual(ProfileStore(Path(tmp)).get("demo", "v1"), replacement)
