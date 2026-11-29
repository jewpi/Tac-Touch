from __future__ import annotations

import hashlib
import json
import os
import subprocess
import sys
import tempfile
import unittest
from dataclasses import replace
from pathlib import Path
from unittest.mock import Mock, patch

from core.application.firmware_jobs import FirmwareJobs
from core.application.firmware_upload import (
    GIGA_BOARD, GIGA_CM7_MAX_IMAGE_BYTES, FirmwareUploadError, FirmwareUploader, _run_upload,
)
from core.application.giga_dfu import GigaDfuTarget, find_giga_dfu


GIGA_SERIAL = "0123456789ABCDEF01234567"
GIGA_DFU_TARGET = GigaDfuTarget("2-1.3", 12, GIGA_SERIAL)


class FirmwareUploaderTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.image = self.root / "sensor.bin"
        self.image.write_bytes(b"fixture")
        self.cli = self.root / "arduino-cli"
        self.cli.touch(mode=0o700)
        self.config = self.root / "arduino-cli.yaml"
        self.config.touch()
        self.dfu_util = self.root / "dfu-util"
        self.dfu_util.touch(mode=0o700)
        self.metadata = {
            "board": "nano33iot",
            "version": "mock-1",
            "input_format": "motion",
            "file": self.image.name,
            "sha256": hashlib.sha256(b"fixture").hexdigest(),
            "expected_protocol": {"id": "motion_v1", "layout": "mot6010_mux", "layout_rev": 1,
                                  "channel_ids": list(range(8))},
        }
        self.giga_metadata = {
            **self.metadata,
            "board": GIGA_BOARD,
            "display_layout": {"rows": 2, "cols": 4, "channels": [0, 2, 4, 6, 1, 3, 5, 7]},
        }
        env = patch.dict(os.environ, {
            "TACTILE_FIRMWARE_DIR": str(self.root),
            "TACTILE_ARDUINO_CLI": str(self.cli),
            "TACTILE_ARDUINO_CONFIG": str(self.config),
            "TACTILE_DFU_UTIL": str(self.dfu_util),
        })
        env.start()
        self.addCleanup(env.stop)

    def load(self, *entries):
        (self.root / "manifest.json").write_text(json.dumps({"images": entries}), encoding="utf-8")
        return FirmwareUploader.from_environment()

    def test_absent_or_empty_catalog_disables_upload(self):
        self.assertFalse(FirmwareUploader.from_environment().images)
        self.assertFalse(self.load().images)

    def test_registered_board_matches_only_its_runtime_usb_id(self):
        image, = self.load(self.metadata).images
        self.assertTrue(image.matches_port({"vid": 0x2341, "pid": 0x8057}))
        self.assertFalse(image.matches_port({"vid": 0x2341, "pid": 0x0057}))
        self.assertFalse(image.matches_port({"vid": 0x2341, "pid": 0x0266}))
        giga, = self.load(self.giga_metadata).images
        self.assertTrue(giga.matches_port({"vid": 0x2341, "pid": 0x0266}))
        self.assertFalse(giga.matches_port({"vid": 0x2341, "pid": 0x0366}))
        self.assertFalse(giga.matches_port({"vid": 0x2341, "pid": 0x8057}))
        self.assertFalse(self.load({**self.metadata, "board": "unknown"}).images)

    @patch("core.application.firmware_upload.sys.platform", "linux")
    def test_tool_readiness_is_independent_and_giga_requires_a_registered_grid(self):
        self.assertEqual(self.load({**self.metadata, "board": GIGA_BOARD}).ready_images, ())
        with patch("core.application.firmware_upload.sys.platform", "win32"):
            self.assertEqual(self.load(self.giga_metadata).ready_images, ())
        self.config.unlink()
        uploader = self.load(self.metadata, self.giga_metadata)
        self.assertEqual([image.board for image in uploader.ready_images], [GIGA_BOARD])
        self.assertEqual(uploader.reason, "")
        self.config.touch()
        self.dfu_util.unlink()
        uploader = self.load(self.metadata, self.giga_metadata)
        self.assertEqual([image.board for image in uploader.ready_images], ["nano33iot"])
        self.assertEqual(uploader.reason, "")

    def test_giga_size_is_limited_to_the_cm7_application_flash_range(self):
        for size in (256 * 1024 + 1, GIGA_CM7_MAX_IMAGE_BYTES + 1):
            image_bytes = b"x" * size
            self.image.write_bytes(image_bytes)
            digest = hashlib.sha256(image_bytes).hexdigest()
            nano, giga = self.load({**self.metadata, "sha256": digest},
                                   {**self.giga_metadata, "sha256": digest}).images
            with self.assertRaisesRegex(FirmwareUploadError, "크기"):
                nano.read_verified()
            if size <= GIGA_CM7_MAX_IMAGE_BYTES:
                self.assertEqual(giga.read_verified(), image_bytes)
            else:
                with self.assertRaisesRegex(FirmwareUploadError, "크기"):
                    giga.read_verified()

    def test_one_image_per_supported_board_and_board_specific_file_type(self):
        self.image.with_suffix(".hex").write_bytes(b"fixture")
        self.assertFalse(self.load(self.metadata, self.metadata).images)
        self.assertFalse(self.load({**self.metadata, "file": "sensor.hex"}).images)

    def test_display_layout_must_place_exact_expected_channels(self):
        display = {"rows": 1, "cols": 2, "channels": [3, 0]}
        protocol = {**self.metadata["expected_protocol"], "channel_ids": [0, 3]}
        catalog = {**self.metadata, "expected_protocol": protocol,
                   "display_layout": display}
        image, = self.load(catalog).images
        self.assertEqual(image.display_layout.as_payload(), display)
        self.assertFalse(self.load({**catalog, "expected_protocol": {"id": "motion_v1"}}).images)
        for bad in ({**display, "channels": [0, 0]}, {**display, "rows": 2}, {**display, "channels": [0, 4]}):
            with self.subTest(bad=bad):
                self.assertFalse(self.load({**catalog, "display_layout": bad}).images)

    def test_missing_uploader_and_path_escape_are_rejected(self):
        self.assertFalse(self.load({**self.metadata, "file": "../sensor.bin"}).images)
        self.cli.unlink()
        uploader = self.load(self.metadata)
        image, = uploader.images
        self.assertIn("준비되지", uploader.reason)
        with self.assertRaises(FirmwareUploadError):
            uploader.upload(image, "/dev/ttyACM9")

    def test_optional_expected_protocol_validates_aliases_and_family(self):
        protocol = {"id": "csv_v2", "channel_ids": [4, 0], "aliases": {"UL": 0, "UR": 4}}
        csv_metadata = {**self.metadata, "input_format": "csv_v2"}
        image, = self.load({**csv_metadata, "expected_protocol": protocol}).images
        self.assertEqual(image.expected_protocol.channel_ids, (0, 4))
        self.assertEqual(image.expected_protocol.aliases, (("UL", 0), ("UR", 4)))
        for invalid in (
            {"id": "motion_v1"}, {**protocol, "aliases": {"UL": 0, "UR": 0}},
            {**protocol, "layout": "sensor"}, {**protocol, "channel_ids": [False, 4]},
        ):
            with self.subTest(invalid=invalid):
                self.assertFalse(self.load({**csv_metadata, "expected_protocol": invalid}).images)

    @patch("core.application.firmware_upload._run_upload")
    def test_nonproduction_protocols_keep_receive_metadata_without_upload(self, run):
        port = {"path": "/dev/ttyACM9", "vid": 0x2341, "pid": 0x8057, "location": "2-1",
                "serial_number": "nano"}
        legacy = {"id": "csv_v2", "channel_ids": [0], "aliases": {"UL": 0}}
        display = {"rows": 1, "cols": 1, "channels": [0]}
        missing_protocol = dict(self.metadata)
        del missing_protocol["expected_protocol"]
        for entry in (
            missing_protocol,
            {**self.metadata, "expected_protocol": {"id": "motion_legacy"}},
            {**self.metadata, "expected_protocol": {"id": "motion_v1", "layout": "uno_r3_demo", "layout_rev": 1}},
            {**self.metadata, "input_format": "csv_v2", "expected_protocol": legacy, "display_layout": display},
        ):
            with self.subTest(entry=entry):
                uploader = self.load(entry)
                image, = uploader.images
                self.assertTrue(image.matches_port(port))
                self.assertEqual(uploader.uploadable_images, ())
                # Inject usable tooling to check the image rule independently of the availability reason.
                uploader = FirmwareUploader(uploader.images, cli=self.cli, config=self.config)
                jobs = FirmwareJobs(uploader, lambda: [port])
                self.addCleanup(jobs.close)
                self.assertEqual(jobs.options(lambda _: None), [])
                with self.assertRaises(FirmwareUploadError):
                    uploader.upload(image, port["path"])
        self.assertEqual(image.expected_protocol.aliases, (("UL", 0),))
        self.assertEqual(image.display_layout.as_payload(), display)
        run.assert_not_called()

    @patch("core.application.firmware_upload._run_upload")
    def test_verifies_and_passes_immutable_copy_with_fixed_arguments(self, run):
        uploader = self.load(self.metadata)

        def inspect_command(command, *, cwd, timeout, stopping):
            self.assertEqual(command[:4], [str(self.cli), "--config-file", str(self.config), "upload"])
            self.assertIn("arduino:samd:nano_33_iot", command)
            self.assertIn("/dev/ttyACM9", command)
            self.assertIn("upload.use_1200bps_touch=false", command)
            self.assertIn("upload.wait_for_upload_port=false", command)
            self.assertEqual(command[command.index("--protocol") + 1], "serial")
            self.assertIn("--verify", command)
            path = Path(command[command.index("--input-file") + 1])
            self.assertNotEqual(path, self.image)
            self.assertEqual(cwd, path.parent)
            self.assertEqual(path.read_bytes(), b"fixture")
            self.assertGreater(timeout, 0)

        run.side_effect = inspect_command
        uploader.upload(uploader.images[0], "/dev/ttyACM9")
        run.assert_called_once()

    @patch("core.application.firmware_upload._run_upload")
    def test_image_changed_after_loading_is_rejected(self, run):
        uploader = self.load(self.metadata)
        self.image.write_bytes(b"changed")
        with self.assertRaisesRegex(FirmwareUploadError, "해시"):
            uploader.upload(uploader.images[0], "/dev/ttyACM9")
        run.assert_not_called()

    @patch("core.application.firmware_upload._run_upload")
    @patch("core.application.firmware_upload.find_giga_dfu")
    @patch("core.application.firmware_upload.sys.platform", "linux")
    def test_giga_dfu_flashes_the_immutable_image_to_the_bound_usb_endpoint(self, discover, run):
        uploader = self.load(self.giga_metadata)
        giga, = uploader.ready_images
        discover.return_value = GIGA_DFU_TARGET

        def inspect_command(command, *, cwd, timeout, stopping):
            path = Path(command[-1])
            self.assertEqual(command[:-1], [
                str(self.dfu_util), "--device", ",2341:0366", "--path", "2-1.3", "--devnum", "12",
                "--serial", GIGA_SERIAL, "--alt", "0", "--dfuse-address", "0x08040000:leave", "--download",
            ])
            self.assertEqual(path.parent, cwd)
            self.assertNotEqual(path, self.image)
            self.assertEqual(path.read_bytes(), b"fixture")

        run.side_effect = inspect_command
        uploader.upload(giga, GIGA_DFU_TARGET)
        discover.assert_called_once_with(GIGA_DFU_TARGET.location)
        run.assert_called_once()

    @patch("core.application.firmware_upload._run_upload")
    @patch("core.application.firmware_upload.find_giga_dfu")
    @patch("core.application.firmware_upload.sys.platform", "linux")
    def test_giga_dfu_rejects_changed_or_missing_endpoint(self, discover, run):
        uploader = self.load(self.giga_metadata)
        for observed in (None, replace(GIGA_DFU_TARGET, device_number=13),
                         replace(GIGA_DFU_TARGET, serial_number="F" * 24)):
            with self.subTest(observed=observed):
                discover.return_value = observed
                with self.assertRaisesRegex(FirmwareUploadError, "DFU 장치"):
                    uploader.upload(uploader.images[0], GIGA_DFU_TARGET)
        run.assert_not_called()

    def test_linux_dfu_discovery_reads_only_the_selected_topology(self):
        endpoint = self.root / GIGA_DFU_TARGET.location
        endpoint.mkdir()
        attrs = {"idVendor": "2341", "idProduct": "0366", "devnum": "12", "serial": GIGA_SERIAL}
        for name, value in attrs.items():
            (endpoint / name).write_text(value + "\n", encoding="ascii")
        self.assertEqual(find_giga_dfu(endpoint.name, root=self.root), GIGA_DFU_TARGET)
        for location in ("2-2", "../2-1.3", "2-1.3:1.0"):
            self.assertIsNone(find_giga_dfu(location, root=self.root))
        for name, invalid in (("idProduct", "0266"), ("devnum", "0"), ("serial", "")):
            with self.subTest(name=name):
                (endpoint / name).write_text(invalid, encoding="ascii")
                self.assertIsNone(find_giga_dfu(endpoint.name, root=self.root))
                (endpoint / name).write_text(attrs[name], encoding="ascii")

    @patch("core.application.firmware_upload._run_upload")
    def test_retired_uno_entry_is_ignored_without_hiding_nano(self, run):
        uno_entry = {**self.metadata, "board": "uno_r3", "file": "old-uno.hex"}
        self.assertFalse(self.load(uno_entry).images)
        uploader = self.load(uno_entry, self.metadata)
        nano, = uploader.uploadable_images
        for vid in (0x2341, 0x2A03):
            self.assertFalse(nano.matches_port({"vid": vid, "pid": 0x0043}))
        uno = replace(nano, board="uno_r3")
        uploader = FirmwareUploader((nano, uno), cli=self.cli, config=self.config)
        with self.assertRaises(FirmwareUploadError):
            uploader.upload(uno, "/dev/ttyACM2")
        run.assert_not_called()

    @patch("core.application.firmware_upload.os.killpg")
    @patch("core.application.firmware_upload.subprocess.Popen")
    def test_timeout_terminates_uploader_group_before_returning(self, popen, killpg):
        child = popen.return_value.__enter__.return_value
        child.wait.side_effect = [subprocess.TimeoutExpired("cli", 1), -9]
        with patch.dict(os.environ, {"ARDUINO_DIRECTORIES_DATA": "override"}):
            with self.assertRaisesRegex(FirmwareUploadError, "초과"):
                _run_upload(["cli"], cwd=self.root, timeout=1)
        self.assertEqual(child.wait.call_count, 2)
        killpg.assert_called_once()
        self.assertTrue(popen.call_args.kwargs["start_new_session"])
        self.assertNotIn("ARDUINO_DIRECTORIES_DATA", popen.call_args.kwargs["env"])


    @patch("core.application.firmware_upload.os.killpg")
    @patch("core.application.firmware_upload.subprocess.Popen")
    def test_orderly_shutdown_terminates_uploader_group_before_returning(self, popen, killpg):
        child = popen.return_value.__enter__.return_value
        child.wait.side_effect = [subprocess.TimeoutExpired("cli", 0.2), -9]
        stopping = Mock()
        stopping.is_set.side_effect = [False, False, True]
        with self.assertRaisesRegex(FirmwareUploadError, "종료"):
            _run_upload(["cli"], cwd=self.root, timeout=10, stopping=stopping)
        self.assertEqual(child.wait.call_count, 2)
        killpg.assert_called_once()

    def test_executes_a_fake_cli_in_the_private_image_directory(self):
        self.cli.write_text(
            f"#!{sys.executable}\n"
            "import sys\n"
            "from pathlib import Path\n"
            "args = sys.argv[1:]\n"
            "path = Path(args[args.index('--input-file') + 1])\n"
            "if path.parent != Path.cwd() or path.read_bytes() != b'fixture':\n"
            "    sys.exit(1)\n",
            encoding="utf-8",
        )
        uploader = self.load(self.metadata)
        uploader.upload(uploader.images[0], "/dev/ttyACM9")
