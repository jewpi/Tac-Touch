"""Offline exporter checks using a small, isolated Git repository."""

import importlib.util
import copy
import errno
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest import mock
import zipfile


SPEC = importlib.util.spec_from_file_location("package_mot6010", Path(__file__).with_name("package-mot6010.py"))
package = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(package)


class PackageTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="mot6010-package-test-")
        self.addCleanup(self.temp.cleanup)
        self.base = Path(self.temp.name)
        self.root = self.base / "repo"
        self.root.mkdir()
        self.run_git("init", "-q")
        self.run_git("config", "user.name", "Package Test")
        self.run_git("config", "user.email", "test@example.invalid")
        header = ["time_ms"] + [f"ch{n}_{field}" for n in range(8) for field in ("dx", "dy", "frame_avg", "shutter", "iqa", "status")]
        schema = {"version": 3, "field_count": 49, "header": header}
        for sketch in package.SKETCHES:
            for name in package.COMMON_REQUIRED + package.BOARD_REQUIRED[sketch]:
                self.write(f"{sketch}/{name}", "fixture\n")
            self.write(f"{sketch}/{Path(sketch).name}.ino", "void setup() {}\nvoid loop() {}\n")
            self.write(f"{sketch}/csv_schema.json", json.dumps(schema))
            self.write(f"{sketch}/README.md", "# Board\n\n[CSV](../../docs/firmware/MOT6010-8채널-CSV.md)\n")
        for name in package.DOCUMENTS:
            self.write(name, "# Fixture\n")
        for name in package.PHOTOS:
            self.write(name, b"JPEG fixture")
        for name in package.EXPORT_TOOLS:
            self.write(name, "# package fixture\n")
        self.write("docs/workflows/omitted.md", "# Outside handoff\n")
        self.write(package.HANDOFF, "# Handoff\n\n[Hardware](MOT6010-8채널-하드웨어.md#pins)\n"
                   "![Photo](assets/mot6010-8ch/nano-overview.jpg)\n"
                   "[Policy](../workflows/omitted.md)\n"
                   "[Absolute](https://example.invalid/a)\n"
                   "\n```md\n[Literal](not-a-file.md)\n```\n")
        self.commit()

    def run_git(self, *args):
        return subprocess.check_output(["git", "-C", str(self.root), *args], stderr=subprocess.PIPE)

    def write(self, name, data):
        path = self.root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data.encode("utf-8") if isinstance(data, str) else data)

    def commit(self):
        self.run_git("add", ".")
        self.run_git("commit", "-qm", "fixture")

    def export(self, name="out.zip", **kwargs):
        output = self.base / name
        return output, package.create_package(self.root, output, "2026-10-30", **kwargs)

    def read(self, output, suffix):
        with zipfile.ZipFile(output) as archive:
            matches = [name for name in archive.namelist() if name.split("/", 1)[1] == suffix]
            self.assertEqual(len(matches), 1)
            return archive.read(matches[0])

    def mentor_fixture(self):
        text = (self.root / package.HANDOFF).read_text(encoding="utf-8")
        text = text.replace("[Policy](../workflows/omitted.md)\n",
                            "<!-- mot6010:internal:start -->\n"
                            "[Policy](../workflows/omitted.md)\n"
                            "Jira S15P31C105-181\n"
                            "<!-- mot6010:internal:end -->\n"
                            "<!-- mot6010:mentor:start -->\nPublic handoff.\n"
                            "<!-- mot6010:mentor:end -->\n")
        self.write(package.HANDOFF, text)

    def rewrite_archive(self, source, name, change):
        with zipfile.ZipFile(source) as archive:
            files = {n: archive.read(n) for n in archive.namelist()}
        manifest_name = next(n for n in files if n.endswith("/MANIFEST.json"))
        manifest = json.loads(files[manifest_name])
        change(files, manifest, manifest_name.rsplit("/", 1)[0] + "/")
        files[manifest_name] = json.dumps(manifest).encode()
        output = self.base / name
        with zipfile.ZipFile(output, "w") as archive:
            for path, data in files.items():
                archive.writestr(path, data)
        return output

    def test_clean_export_is_reproducible_and_self_verified(self):
        first, result = self.export()
        second, _ = self.export("again.zip")
        self.assertEqual(first.read_bytes(), second.read_bytes())
        manifest = package.verify_archive(first)
        self.assertEqual(manifest["source_state"], "COMMITTED_HEAD")
        self.assertEqual(result["sha256"], package.sha256(first.read_bytes()))
        self.assertIn(result["sha256"], Path(str(first) + ".sha256").read_text(encoding="utf-8"))
        self.assertEqual(manifest["source_sha256"][package.PHOTOS[0]], package.sha256(b"JPEG fixture"))

    def test_readme_rebases_links_and_pins_omitted_documents(self):
        output, result = self.export()
        readme = self.read(output, "README.md").decode()
        self.assertIn("(docs/firmware/MOT6010-8채널-하드웨어.md#pins)", readme)
        self.assertIn("(docs/firmware/assets/mot6010-8ch/nano-overview.jpg)", readme)
        self.assertIn(f"/-/blob/{result['commit']}/docs/workflows/omitted.md", readme)
        self.assertIn("[Literal](not-a-file.md)", readme)
        self.assertIn("https://example.invalid/a", readme)

    def test_nested_documents_keep_internal_links_local(self):
        output, _ = self.export()
        doc = self.read(output, package.HANDOFF).decode()
        self.assertIn("[Hardware](MOT6010-8채널-하드웨어.md#pins)", doc)
        board = self.read(output, package.SKETCHES[0] + "/README.md").decode()
        self.assertIn("../../docs/firmware/MOT6010-8채널-CSV.md", board)

    def test_reference_definitions_and_angle_paths_are_rebased(self):
        data = b'[sample]: <MOT6010-8CH.md> "title"\n'
        rewritten = package.rewrite_markdown(data, "docs/firmware/entry.md", "README.md",
                                              {"docs/firmware/MOT6010-8CH.md"}, set(), "a" * 40, self.root)
        self.assertEqual(rewritten, b'[sample]: <docs/firmware/MOT6010-8CH.md> "title"\n')

    def test_dirty_checkout_requires_explicit_preview(self):
        self.write(package.HANDOFF, "# New worktree content\n")
        with self.assertRaisesRegex(package.PackageError, "clean HEAD"):
            self.export()
        output, result = self.export(allow_dirty=True)
        self.assertEqual(result["source_state"], "WORKTREE_DIRTY_PREVIEW")
        self.assertIn(b"New worktree content", self.read(output, "README.md"))
        self.assertIn(b"WORKTREE_DIRTY_PREVIEW", self.read(output, "VERSION.txt"))

    def test_preview_omits_logs_builds_and_personal_hidden_files(self):
        sketch = package.SKETCHES[0]
        self.write(f"{sketch}/.env", "private fixture")
        self.write(f"{sketch}/build/Config.h", "build fixture")
        self.write(f"{sketch}/tests/__pycache__/temporary.pyc", b"cache")
        self.write(f"{sketch}/tests/run.log", "log fixture")
        self.write("personal.md", "outside fixture")
        output, _ = self.export(allow_dirty=True)
        with zipfile.ZipFile(output) as archive:
            names = archive.namelist()
            for forbidden in ("/.env", "/build/", "/__pycache__/", "run.log", "personal.md"):
                self.assertFalse(any(forbidden in name for name in names))

    def test_missing_required_sketch_file_is_rejected(self):
        (self.root / package.SKETCHES[1] / "Config.h").unlink()
        with self.assertRaisesRegex(package.PackageError, "누락"):
            self.export(allow_dirty=True)

    def test_missing_board_backend_and_new_local_includes_are_rejected(self):
        for sketch, required in package.BOARD_REQUIRED.items():
            for name in required:
                with self.subTest(name=name):
                    path = self.root / sketch / name
                    original = path.read_bytes()
                    path.unlink()
                    with self.assertRaisesRegex(package.PackageError, "누락"):
                        self.export(allow_dirty=True)
                    path.write_bytes(original)
        self.write(package.SKETCHES[1] + "/GigaI2C.h", '#include "MissingLocal.h"\n')
        with self.assertRaisesRegex(package.PackageError, "include 누락"):
            self.export(allow_dirty=True)

    def test_core_includes_are_not_mistaken_for_missing_local_headers(self):
        self.write(package.SKETCHES[0] + "/NativeUsbTx.h", '#include "USB/USBAPI.h"\n')
        output, _ = self.export(allow_dirty=True)
        package.verify_archive(output)

    def symlink_or_skip(self, source, target):
        try:
            source.symlink_to(target)
        except (OSError, NotImplementedError) as error:
            unavailable = (isinstance(error, NotImplementedError)
                           or getattr(error, "errno", None) in (errno.EACCES, errno.EPERM, errno.ENOTSUP)
                           or getattr(error, "winerror", None) in (1, 50, 1314))
            if sys.platform == "win32" and unavailable:
                self.skipTest(f"Windows cannot create test symlinks: {error}")
            raise

    def test_symlink_skip_only_covers_windows_environment_limits(self):
        privilege_error = OSError(errno.EPERM, "privilege unavailable")
        privilege_error.winerror = 1314
        cases = (
            ("win32", privilege_error, unittest.SkipTest),
            ("win32", OSError(errno.ENOTSUP, "unsupported filesystem"), unittest.SkipTest),
            ("win32", NotImplementedError("symlinks unavailable"), unittest.SkipTest),
            ("win32", FileNotFoundError(errno.ENOENT, "missing parent"), FileNotFoundError),
            ("win32", OSError(errno.EIO, "unexpected I/O failure"), OSError),
            ("linux", PermissionError(errno.EACCES, "permission denied"), PermissionError),
        )
        for platform, error, expected in cases:
            with self.subTest(platform=platform, error=error), \
                    mock.patch.object(sys, "platform", platform), \
                    mock.patch.object(Path, "symlink_to", side_effect=error):
                with self.assertRaises(expected) as caught:
                    self.symlink_or_skip(self.root / "link", "target")
                if expected is not unittest.SkipTest:
                    self.assertIs(caught.exception, error)

    def test_source_symlinks_are_rejected_before_reading(self):
        source = self.root / package.SKETCHES[1] / "Config.h"
        source.unlink()
        self.symlink_or_skip(source, self.root / package.SKETCHES[0] / "Config.h")
        with self.assertRaisesRegex(package.PackageError, "심볼릭"):
            self.export(allow_dirty=True)

    def test_committed_symlinks_are_rejected(self):
        source = self.root / package.SKETCHES[1] / "Config.h"
        source.unlink()
        self.symlink_or_skip(source, "../MOT6010_Nano_MultiRate_CSV/Config.h")
        self.commit()
        with self.assertRaises(package.PackageError):
            self.export()

    def test_traversal_and_missing_markdown_targets_are_rejected(self):
        for target in ("../../../outside.md", "missing.md", "/home/example.md"):
            with self.subTest(target=target):
                self.write(package.HANDOFF, f"[bad]({target})\n")
                with self.assertRaises(package.PackageError):
                    self.export(allow_dirty=True)

    def test_output_inside_repository_and_overwrite_are_rejected(self):
        with self.assertRaisesRegex(package.PackageError, "저장소 밖"):
            package.create_package(self.root, self.root / "out.zip", "2026-10-30")
        output, _ = self.export()
        original = output.read_bytes()
        with self.assertRaisesRegex(package.PackageError, "덮어쓰지"):
            self.export()
        self.assertEqual(output.read_bytes(), original)

    def test_unicode_output_names_have_readable_sha256_sidecar(self):
        output, result = self.export("전달본.zip")
        sidecar = Path(str(output) + ".sha256").read_text(encoding="utf-8")
        self.assertEqual(sidecar, result["sha256"] + "  전달본.zip\n")

    def test_board_schema_mismatch_is_rejected(self):
        path = f"{package.SKETCHES[1]}/csv_schema.json"
        schema = json.loads((self.root / path).read_text(encoding="utf-8"))
        schema["header"][0] = "different_time"
        self.write(path, json.dumps(schema))
        with self.assertRaisesRegex(package.PackageError, "헤더가 다릅니다"):
            self.export(allow_dirty=True)

    def test_protocol_metadata_matches_each_supported_schema(self):
        for version, description in ((2, "legacy sentinels"), (3, "zero-filled")):
            with self.subTest(version=version):
                for sketch in package.SKETCHES:
                    path = f"{sketch}/csv_schema.json"
                    schema = json.loads((self.root / path).read_text(encoding="utf-8"))
                    schema["version"] = version
                    self.write(path, json.dumps(schema))
                output, _ = self.export(f"v{version}.zip", allow_dirty=True)
                metadata = self.read(output, "VERSION.txt").decode()
                self.assertIn(f"CSV v{version}, 49 integer fields", metadata)
                self.assertIn(f"invalid_fields={description}", metadata)
                verification = next(line for line in metadata.splitlines() if line.startswith("verification="))
                self.assertIn("2026-10-30-MOT6010-Nano-GIGA-전달.md", verification)
                if version == 3:
                    self.assertIn("2026-10-30-MOT6010-CSV-v3.md", verification)
                else:
                    self.assertNotIn("MOT6010-CSV-v3.md", verification)

    def test_mixed_or_unsupported_protocol_versions_are_rejected(self):
        path = f"{package.SKETCHES[1]}/csv_schema.json"
        schema = json.loads((self.root / path).read_text(encoding="utf-8"))
        for version, message in ((2, "버전이 다릅니다"), (4, "v2/v3")):
            with self.subTest(version=version):
                schema["version"] = version
                self.write(path, json.dumps(schema))
                with self.assertRaisesRegex(package.PackageError, message):
                    self.export(allow_dirty=True)

    def test_manifest_detects_corruption_and_unlisted_entries(self):
        output, _ = self.export()
        with zipfile.ZipFile(output) as archive:
            files = {name: archive.read(name) for name in archive.namelist()}
        for kind in ("tamper", "extra"):
            candidate = self.base / f"{kind}.zip"
            modified = dict(files)
            if kind == "tamper":
                key = next(k for k in modified if k.endswith("/VERSION.txt"))
                modified[key] += b"tampered"
            else:
                prefix = next(iter(modified)).split("/", 1)[0]
                modified[f"{prefix}/extra.txt"] = b"extra"
            with zipfile.ZipFile(candidate, "w") as archive:
                for name, data in modified.items():
                    archive.writestr(name, data)
            with self.assertRaises(package.PackageError):
                package.verify_archive(candidate)

    def test_explicit_internal_profile_preserves_default_export(self):
        first, _ = self.export()
        second, _ = self.export("explicit.zip", profile="internal")
        self.assertEqual(first.read_bytes(), second.read_bytes())

    def test_mentor_export_is_reproducible_self_contained_and_preserves_sources(self):
        self.mentor_fixture()
        for sketch in package.SKETCHES:
            self.write(sketch + "/.gitattributes", "* text eol=lf\n")
        self.commit()
        first, result = self.export(profile="mentor")
        second, _ = self.export("mentor-again.zip", profile="mentor")
        self.assertEqual(first.read_bytes(), second.read_bytes())
        manifest = package.verify_archive(first)
        self.assertEqual(manifest["profile"], "mentor")
        self.assertEqual(manifest["package_state"], "RELEASE")
        self.assertFalse({"commit", "source_state", "repository", "source_sha256"} & set(manifest))
        with zipfile.ZipFile(first) as archive:
            names = archive.namelist()
            self.assertTrue(all(n.startswith("MOT6010_Nano_GIGA_2026-10-30/") for n in names))
            self.assertFalse(any(term in n for n in names for term in ("/tests/", "/tools/", ".gitattributes", "2026-10-29-")))
        self.assertNotIn(result["commit"].encode(), self.read(first, "VERSION.txt"))
        self.assertIn(b"package_state=RELEASE", self.read(first, "VERSION.txt"))
        for name in manifest["files"]:
            if (name.startswith("firmware/") and not name.endswith(".md")) or name in package.PHOTOS:
                self.assertEqual(self.read(first, name), (self.root / name).read_bytes(), name)
        text = self.read(first, "README.md").decode()
        self.assertIn("Public handoff.", text)
        self.assertNotIn("Policy", text)
        self.assertNotIn("mot6010:", text)
        self.assertIn("docs/firmware/MOT6010-8채널-하드웨어.md#pins", text)

    def test_audience_blocks_select_each_profile_and_reject_invalid_markers(self):
        source = (b"common\n<!-- mot6010:internal:start -->\ninside\n<!-- mot6010:internal:end -->\n"
                  b"<!-- mot6010:mentor:start -->\noutside\n<!-- mot6010:mentor:end -->\n")
        self.assertEqual(package.render_profile_markdown(source, "internal"), b"common\ninside\n")
        self.assertEqual(package.render_profile_markdown(source, "mentor"), b"common\noutside\n")
        invalid = (
            b"<!-- mot6010:mentor:start -->\n",
            b"<!-- mot6010:mentor:end -->\n",
            b"<!-- mot6010:mentor:start -->\n<!-- mot6010:internal:end -->\n",
            b"<!-- mot6010:mentor:start -->\n<!-- mot6010:internal:start -->\n",
            b"<!-- mot6010:other:start -->\n",
            b"<!-- mot6010:mentor:start --> trailing\n",
        )
        for text in invalid:
            for profile in package.PROFILES:
                with self.subTest(text=text, profile=profile), self.assertRaises(package.PackageError):
                    package.render_profile_markdown(text, profile)

    def test_mentor_omitted_inline_and_reference_links_fail_instead_of_becoming_internal_urls(self):
        for text in ("[Policy](../workflows/omitted.md)\n", "[policy]: ../workflows/omitted.md\n"):
            self.write(package.HANDOFF, text)
            with self.assertRaisesRegex(package.PackageError, "링크 대상 미포함"):
                self.export(profile="mentor", allow_dirty=True)
            self.assertFalse((self.base / "out.zip").exists())

    def test_mentor_does_not_require_development_files_but_internal_still_does(self):
        self.mentor_fixture()
        for sketch in package.SKETCHES:
            for name in ("tests/run.sh", "tests/README.md"):
                (self.root / sketch / name).unlink()
        output, _ = self.export(profile="mentor", allow_dirty=True)
        package.verify_archive(output)
        with self.assertRaisesRegex(package.PackageError, "누락"):
            self.export("internal.zip", allow_dirty=True)

    def test_mentor_requires_production_headers_and_all_local_includes(self):
        self.mentor_fixture()
        required = self.root / package.SKETCHES[1] / "Config.h"
        original = required.read_bytes()
        required.unlink()
        with self.assertRaisesRegex(package.PackageError, "누락"):
            self.export(profile="mentor", allow_dirty=True)
        required.write_bytes(original)
        self.write(package.SKETCHES[1] + "/GigaI2C.h", '#include "MissingLocal.h"\n')
        with self.assertRaisesRegex(package.PackageError, "include 누락"):
            self.export(profile="mentor", allow_dirty=True)

    def test_mentor_preview_is_explicit_without_source_commit_metadata(self):
        self.mentor_fixture()
        output, result = self.export(profile="mentor", allow_dirty=True)
        manifest = package.verify_archive(output)
        self.assertEqual(manifest["package_state"], "PREVIEW")
        self.assertIn(b"package_state=PREVIEW", self.read(output, "VERSION.txt"))
        with zipfile.ZipFile(output) as archive:
            self.assertTrue(all(n.startswith("MOT6010_Nano_GIGA_2026-10-30_PREVIEW/") for n in archive.namelist()))
        self.assertNotIn(result["commit"], json.dumps(manifest))

    def test_mentor_internal_text_is_rejected_without_echoing_private_lines(self):
        self.mentor_fixture()
        filename = "docs/firmware/MOT6010-8채널-하드웨어.md"
        for value in ("Jira", "GitLab", "https://example.invalid/internal", "S15P31C105-181", "tests/run.sh",
                      "MockI2C", '"commit": "private"', "/home/example/notes", "a" * 40):
            with self.subTest(value=value):
                self.write(filename, "# Public\n" + value + "\n")
                with self.assertRaisesRegex(package.PackageError, "내부 정보 잔여") as error:
                    self.export(profile="mentor", allow_dirty=True)
                self.assertNotIn(value, str(error.exception))
                self.assertFalse((self.base / "out.zip").exists())

    def test_mentor_keeps_ordinary_commit_comment_and_omits_personal_root_files(self):
        self.mentor_fixture()
        name = package.SKETCHES[0] + "/AutoSelectApp.h"
        self.write(name, "// commit a completed sensor frame\n")
        self.write(package.SKETCHES[0] + "/personal.py", "private = True\n")
        self.write(package.SKETCHES[0] + "/.env", "private = True\n")
        output, _ = self.export(profile="mentor", allow_dirty=True)
        self.assertEqual(self.read(output, name), (self.root / name).read_bytes())
        with zipfile.ZipFile(output) as archive:
            self.assertFalse(any(n.endswith(("personal.py", ".env")) for n in archive.namelist()))

    def test_mentor_omits_committed_hidden_files_with_otherwise_allowed_suffixes(self):
        self.mentor_fixture()
        sketch = package.SKETCHES[0]
        hidden = (".private.h", ".private.cpp", ".private.ino", "examples/.private.csv",
                  "examples/.private.json", "examples/.private/notes.csv", ".private/Config.h")
        for name in hidden:
            self.write(sketch + "/" + name, "fixture\n")
        self.write(sketch + "/.gitattributes", "* text eol=lf\n")
        self.commit()
        output, _ = self.export(profile="mentor")
        with zipfile.ZipFile(output) as archive:
            self.assertFalse(any(part.startswith(".") for name in archive.namelist()
                                 for part in Path(name).parts))
        internal, _ = self.export("internal-hidden.zip", profile="internal")
        self.assertEqual(self.read(internal, sketch + "/.gitattributes"), b"* text eol=lf\n")
        with zipfile.ZipFile(internal) as archive:
            for name in hidden:
                self.assertFalse(any(path.endswith("/" + name) for path in archive.namelist()))

    def test_mentor_verify_rejects_rehashed_internal_text_paths_and_metadata(self):
        self.mentor_fixture()
        output, _ = self.export(profile="mentor", allow_dirty=True)
        def text_leak(files, manifest, prefix):
            files[prefix + "README.md"] = b"GitLab private notes\n"
            manifest["files"]["README.md"] = {"bytes": len(files[prefix + "README.md"]), "sha256": package.sha256(files[prefix + "README.md"])}
        def path_leak(files, manifest, prefix):
            files[prefix + "tests/readme.md"] = b"private\n"
            manifest["files"]["tests/readme.md"] = {"bytes": 8, "sha256": package.sha256(b"private\n")}
        def metadata_leak(files, manifest, prefix):
            manifest["commit"] = "a" * 40
        for name, change in (("text", text_leak), ("path", path_leak), ("metadata", metadata_leak)):
            candidate = self.rewrite_archive(output, name + ".zip", change)
            with self.subTest(name=name), self.assertRaises(package.PackageError):
                package.verify_archive(candidate)

    def test_malformed_manifest_is_reported_as_package_error(self):
        self.mentor_fixture()
        output, _ = self.export(profile="mentor", allow_dirty=True)
        with zipfile.ZipFile(output) as archive:
            files = {n: archive.read(n) for n in archive.namelist()}
        manifest_name = next(n for n in files if n.endswith("/MANIFEST.json"))
        original = json.loads(files[manifest_name])
        invalid = [[], {"files": []}]
        for key, value in (("format", True), ("package_date", []), ("profile", "unknown"),
                           ("package_state", []), ("files", [])):
            item = copy.deepcopy(original); item[key] = value; invalid.append(item)
        filename = next(iter(original["files"]))
        for record in (None, {}, {"bytes": "4", "sha256": "a" * 64}, {"bytes": True, "sha256": "a" * 64},
                       {"bytes": 4, "sha256": []}, {"bytes": 4, "sha256": "short"}):
            item = copy.deepcopy(original); item["files"][filename] = record; invalid.append(item)
        for index, item in enumerate(invalid):
            candidate = self.base / f"malformed-{index}.zip"
            modified = dict(files); modified[manifest_name] = json.dumps(item).encode()
            with zipfile.ZipFile(candidate, "w") as archive:
                for name, data in modified.items(): archive.writestr(name, data)
            with self.subTest(index=index), self.assertRaises(package.PackageError):
                package.verify_archive(candidate)

    def test_mentor_verify_cli_works_without_git_and_rejects_generation_options(self):
        self.mentor_fixture()
        output, _ = self.export(profile="mentor", allow_dirty=True)
        command = [sys.executable, str(Path(package.__file__).resolve()), "--verify", str(output)]
        result = subprocess.run(command, cwd=self.base, capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        data = json.loads(result.stdout)
        self.assertEqual(data["profile"], "mentor")
        self.assertEqual(data["package_state"], "PREVIEW")
        self.assertNotIn("commit", data)
        invalid = subprocess.run(command + ["--profile", "mentor"], capture_output=True, text=True)
        self.assertEqual(invalid.returncode, 2)
        self.assertNotIn("Traceback", invalid.stderr)

    def test_unknown_profile_is_rejected_before_creating_output(self):
        with self.assertRaisesRegex(package.PackageError, "프로필"):
            self.export(profile="unknown")
        self.assertFalse((self.base / "out.zip").exists())

    def test_mentor_verify_rejects_internal_prefix_and_preview_state_conflicts(self):
        self.mentor_fixture()
        output, _ = self.export(profile="mentor", allow_dirty=True)
        with zipfile.ZipFile(output) as archive:
            files = {n: archive.read(n) for n in archive.namelist()}
        for prefix in ("S15P31C105-181_" + "a" * 40, "MOT6010_Nano_GIGA_2026-10-30",
                       "MOT6010_Nano_GIGA_2026-10-29_PREVIEW"):
            candidate = self.base / (str(len(prefix)) + "-prefix.zip")
            with zipfile.ZipFile(candidate, "w") as archive:
                for n, data in files.items(): archive.writestr(prefix + "/" + n.split("/", 1)[1], data)
            with self.subTest(prefix=prefix), self.assertRaisesRegex(package.PackageError, "최상위 경로"):
                package.verify_archive(candidate)
        def change_version(files, manifest, prefix):
            data = files[prefix + "VERSION.txt"].replace(b"package_state=PREVIEW", b"package_state=RELEASE")
            files[prefix + "VERSION.txt"] = data
            manifest["files"]["VERSION.txt"] = {"bytes": len(data), "sha256": package.sha256(data)}
        candidate = self.rewrite_archive(output, "version-state.zip", change_version)
        with self.assertRaisesRegex(package.PackageError, "VERSION과 manifest"):
            package.verify_archive(candidate)

    def test_legacy_hash_only_mentor_manifest_remains_verifiable(self):
        self.mentor_fixture()
        self.commit()
        output, _ = self.export(profile="mentor")
        def legacy(files, manifest, prefix):
            manifest.pop("profile"); manifest.pop("package_state")
        candidate = self.rewrite_archive(output, "legacy.zip", legacy)
        self.assertEqual(package.archive_profile(package.verify_archive(candidate)), "mentor")


if __name__ == "__main__":
    unittest.main()
