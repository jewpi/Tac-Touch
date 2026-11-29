"""Linux desktop runtime paths and supervised shutdown confirmation."""
import io
import json
import os
from pathlib import Path
import shutil
import stat
import subprocess
import sys
import tempfile
import time
import unittest
from contextlib import ExitStack, contextmanager, redirect_stderr
from unittest.mock import Mock, patch

if sys.platform != "linux":
    raise unittest.SkipTest("Linux desktop sockets")

from core.application import desktop


class DesktopFirmwareTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory(prefix="tactile desktop ")
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.pc = self.root / "AppImage mount" / "pc"
        self.bundle = self.pc.parent / "firmware-tools"
        self.data = self.root / "app data"
        self.state = self.root / "managed state"

    def stage_tools(self, bundle_id):
        (self.bundle / "nano" / "data").mkdir(parents=True, exist_ok=True)
        (self.bundle / "giga").mkdir(parents=True, exist_ok=True)
        (self.bundle / "bundle-id").write_text(bundle_id, encoding="ascii")
        for path in (self.bundle / "nano" / "arduino-cli", self.bundle / "giga" / "dfu-util"):
            path.write_text("fixture", encoding="ascii")
            path.chmod(0o755)

    def test_defaults_create_the_registration_directory_and_preserve_its_manifest(self):
        with patch.dict(os.environ, {}, clear=True):
            env = desktop._firmware_environment(self.pc, self.data, self.state, Mock())
            firmware = Path(env["TACTILE_FIRMWARE_DIR"])
            self.assertEqual(firmware, self.data / "firmware")
            self.assertTrue(firmware.is_dir())
            manifest = firmware / "manifest.json"
            manifest.write_text('{"images":[]}', encoding="utf-8")
            desktop._firmware_environment(self.pc, self.data, self.state, Mock())
        self.assertEqual(manifest.read_text(encoding="utf-8"), '{"images":[]}')
        self.assertNotIn("TACTILE_DFU_UTIL", env)

    def test_bundle_survives_mount_removal_and_resolves_absolute_nano_config(self):
        self.stage_tools("a" * 64)
        with patch.dict(os.environ, {}, clear=True):
            env = desktop._firmware_environment(self.pc, self.data, self.state, Mock())
        shutil.rmtree(self.bundle)
        for key in ("TACTILE_ARDUINO_CLI", "TACTILE_DFU_UTIL"):
            executable = Path(env[key])
            self.assertTrue(executable.is_relative_to(self.state))
            self.assertTrue(os.access(executable, os.X_OK))
        config = Path(env["TACTILE_ARDUINO_CONFIG"])
        directories = json.loads(config.read_text(encoding="utf-8"))["directories"]
        self.assertEqual(directories, {key: str(config.parent / key) for key in ("data", "downloads", "user")})
        self.assertEqual(stat.S_IMODE((config.parent / "data").stat().st_mode), 0o700)

    def test_overrides_take_precedence_and_new_bundle_replaces_the_old_cache(self):
        self.stage_tools("a" * 64)
        overrides = {"TACTILE_DFU_UTIL": "", "TACTILE_FIRMWARE_DIR": "/override/firmware",
                     "TACTILE_ARDUINO_CONFIG": "/override/config.yaml"}
        with patch.dict(os.environ, overrides, clear=True):
            first = desktop._firmware_environment(self.pc, self.data, self.state, Mock())
            self.stage_tools("b" * 64)
            second = desktop._firmware_environment(self.pc, self.data, self.state, Mock())
        self.assertFalse((self.data / "firmware").exists())
        self.assertFalse(Path(first["TACTILE_ARDUINO_CLI"]).exists())
        self.assertTrue(Path(second["TACTILE_ARDUINO_CLI"]).exists())
        self.assertEqual({key: second[key] for key in overrides}, overrides)

    def test_invalid_tool_bundle_keeps_the_firmware_default_and_logs_failure(self):
        self.stage_tools("../invalid")
        log = Mock()
        with patch.dict(os.environ, {}, clear=True):
            env = desktop._firmware_environment(self.pc, self.data, self.state, log)
        self.assertEqual(env["TACTILE_FIRMWARE_DIR"], str(self.data / "firmware"))
        self.assertNotIn("TACTILE_ARDUINO_CLI", env)
        log.assert_called_once()


class DesktopMcpIntegrationTest(unittest.TestCase):
    def test_running_demo_provides_distinct_roles_on_one_socket_and_reuses_it(self):
        with tempfile.TemporaryDirectory(dir='/tmp') as root:
            env = {**os.environ, 'XDG_RUNTIME_DIR': root, 'XDG_STATE_HOME': root + '/state',
                   'XDG_DATA_HOME': root + '/data'}
            command = [sys.executable, '-m', 'core.application.desktop', '--demo']
            def run(*args):
                return subprocess.run(command + list(args), cwd=Path(__file__).resolve().parents[2],
                                      env=env, capture_output=True, text=True, timeout=60)
            self.assertNotEqual(run('--mcp-connect').returncode, 0)
            started = run('--ensure')
            self.assertEqual(started.returncode, 0, started.stderr)
            try:
                first, second = run('--mcp-connect'), run('--mcp-connect')
                self.assertEqual(first.returncode, 0, first.stderr)
                self.assertEqual(second.returncode, 0, second.stderr)
                one, two = json.loads(first.stdout), json.loads(second.stdout)
                self.assertEqual(one, two)
                self.assertEqual(one['mode'], 'mock')
                gui = json.loads(started.stdout)
                self.assertEqual(one['socket'], gui['socket'])
                self.assertNotEqual(one['token'], gui['token'])
                self.assertEqual(gui, json.loads(run('--ensure').stdout))
                self.assertGreaterEqual(len(one['token']), 32)
                gui_credential = desktop._token_path(Path(gui['socket']), "gui")
                hidden = gui_credential.with_suffix(".hidden")
                gui_credential.rename(hidden)
                try:
                    self.assertEqual(one, json.loads(run('--mcp-connect').stdout))
                    self.assertNotEqual(run('--ensure').returncode, 0)
                finally:
                    hidden.rename(gui_credential)
            finally:
                stopped = run('--stop')
                self.assertEqual(stopped.returncode, 0, stopped.stderr)
            self.assertNotEqual(run('--mcp-connect').returncode, 0)


class DesktopLifecycleTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory(dir="/tmp")
        self.addCleanup(temporary.cleanup)
        self.runtime = Path(temporary.name)
        self.state = self.runtime / "state"
        self.state.mkdir()
        self.supervisor = self.state / "managed-demo"
        self.supervisor.mkdir()
        environ = patch.dict(os.environ, {"XDG_RUNTIME_DIR": str(self.runtime)})
        environ.start()
        self.addCleanup(environ.stop)
        self.path = desktop.desktop_socket(demo=True)
        desktop._write_desktop_tokens(self.path)

    def test_mode_socket_paths_are_separate_and_private(self):
        live = desktop.desktop_socket(demo=False)
        self.assertEqual(live, self.runtime / "tactile-app" / "live.sock")
        self.assertEqual(self.path, live.with_name("demo.sock"))
        self.assertEqual(stat.S_IMODE(self.path.parent.stat().st_mode), 0o700)

    def test_incompatible_path_is_not_replaced(self):
        target = self.runtime / "other"
        target.touch()
        self.path.symlink_to(target)
        with patch.object(desktop, "_launch") as launch:
            with self.assertRaises(desktop.LaunchError):
                desktop.ensure_backend(self.runtime, self.runtime, self.state, demo=True)
            launch.assert_not_called()
        self.assertTrue(self.path.is_symlink())
        self.assertTrue(target.exists())

    def test_legacy_launcher_lock_blocks_new_backend(self):
        with patch.object(desktop, "_launch") as launch, self._launcher_lock():
            with self.assertRaisesRegex(desktop.LaunchError, "already active"):
                desktop.ensure_backend(self.runtime, self.runtime, self.state, demo=True)
            launch.assert_not_called()

    def test_stale_socket_is_removed_only_with_no_launcher(self):
        self.path.touch()
        info = self.path.stat()
        with (patch.object(desktop, "_socket_identity", return_value=(info.st_dev, info.st_ino)),
              patch.object(desktop, "_connect", side_effect=ConnectionRefusedError),
              patch.object(desktop, "_launch", side_effect=desktop.LaunchError("launch was attempted")) as launch):
            with self._launcher_lock():
                with self.assertRaisesRegex(desktop.LaunchError, "already active"):
                    desktop.ensure_backend(self.runtime, self.runtime, self.state, demo=True)
            self.assertTrue(self.path.exists())
            launch.assert_not_called()
            with self.assertRaisesRegex(desktop.LaunchError, "launch was attempted"):
                desktop.ensure_backend(self.runtime, self.runtime, self.state, demo=True)
            self.assertFalse(self.path.exists())
            launch.assert_called_once()

    def test_compatible_socket_requires_an_active_supervisor(self):
        with patch.object(desktop, "_connect", self._connection(Mock())):
            with self.assertRaisesRegex(desktop.LaunchError, "active launcher"):
                desktop.ensure_backend(self.runtime, self.runtime, self.state, demo=True)
        with patch.object(desktop, "_connect", self._connection(Mock())), self._launcher_lock():
            self.assertEqual(desktop.ensure_backend(self.runtime, self.runtime, self.state, demo=True), self.path)

    def test_stop_receipt_alone_does_not_confirm_shutdown(self):
        for ok in (True, False):
            with self.subTest(ok=ok):
                def reply(stop_id):
                    desktop.write_stop_result(self.path, stop_id, ok)
                    return {"status": "accepted"}

                with patch.object(desktop, "_connect", self._connection(reply)), self._launcher_lock():
                    with self.assertRaisesRegex(desktop.LaunchError, "could not be confirmed"):
                        desktop.stop_backend(self.state, demo=True, timeout=.1)

    def test_stop_uses_receipt_if_backend_closes_the_connection(self):
        with self._launcher_lock() as release:
            def reply(stop_id):
                desktop.write_stop_result(self.path, stop_id, True)
                release()
                raise ConnectionResetError

            with patch.object(desktop, "_connect", self._connection(reply)):
                desktop.stop_backend(self.state, demo=True)

    def test_stopped_incomplete_receipt_is_reported_on_retries(self):
        with self._launcher_lock() as release:
            def reply(stop_id):
                desktop.write_stop_result(self.path, stop_id, False)
                release()
                return {"status": "accepted"}

            with patch.object(desktop, "_connect", self._connection(reply)):
                self.assertEqual(self._run_stop(), 2)
        self.assertEqual(self._run_stop(), 2)

    def test_retry_does_not_confirm_failed_receipt_while_launcher_is_active(self):
        desktop.write_stop_result(self.path, "a" * 32, False)
        with self._launcher_lock():
            self.assertEqual(self._run_stop(), 1)
        self.assertEqual(self._run_stop(), 2)

    def test_failed_startup_preserves_failed_stop_receipt(self):
        desktop.write_stop_result(self.path, "a" * 32, False)
        with patch.object(desktop, "_launch", return_value=Mock(poll=Mock(return_value=1))):
            with self.assertRaisesRegex(desktop.LaunchError, "exited during startup"):
                desktop.ensure_backend(self.runtime, self.runtime, self.state, demo=True)
        self.assertEqual(self._run_stop(), 2)

    def test_fresh_startup_clears_previous_receipt_after_readiness(self):
        desktop.write_stop_result(self.path, "a" * 32, False)
        (self.supervisor / "launcher.lock").touch()
        existing = self._connection(Mock())
        with ExitStack() as supervisor:
            def launch(*_args):
                # A newly launched supervisor can acquire its lock immediately.
                supervisor.enter_context(self._launcher_lock())
                self.assertEqual(desktop._stop_receipt(self.path), ("a" * 32, False))
                return Mock()

            @contextmanager
            def connect(path, deadline):
                if not start.called:
                    raise FileNotFoundError
                with existing(path, deadline) as link:
                    yield link

            with patch.object(desktop, "_launch", side_effect=launch) as start, patch.object(desktop, "_connect", connect):
                self.assertEqual(desktop.ensure_backend(self.runtime, self.runtime, self.state, demo=True), self.path)
        self.assertIsNone(desktop._stop_receipt(self.path))
        self.assertEqual(self._run_stop(), 0)

    def _run_stop(self):
        with patch.object(desktop, "user_paths", return_value=(self.state, self.runtime)), redirect_stderr(io.StringIO()):
            return desktop.main(["--demo", "--stop"])

    @contextmanager
    def _launcher_lock(self):
        with ExitStack() as stack:
            stack.enter_context(desktop.exclusive_lock(self.supervisor / "launcher.lock", time.monotonic() + 1))
            yield stack.close

    @staticmethod
    def _connection(stop):
        @contextmanager
        def connect(_path, _deadline):
            def request(kind, body, _deadline):
                if kind == "client/hello":
                    return {"status": "applied", "result": {"client": body["client"]}}
                if kind == "subscribe":
                    return {"status": "applied"}
                if body["action"] == "status":
                    return {"status": "applied", "result": {"service": "desktop", "mode": "mock"}}
                return stop(body["stop_id"])

            yield Mock(request=request)

        return connect


class DesktopFramingTest(unittest.TestCase):
    def test_maximum_length_line_with_lf_in_next_read(self):
        response = {"type": "res", "req_id": "request", "session": "session", "status": "applied"}
        encoded = json.dumps(response).encode()
        line = encoded.ljust(desktop.MAX_LINE_BYTES, b" ") + b"\n"
        stream = Mock()
        cursor = 0

        def receive(count):
            nonlocal cursor
            chunk = line[cursor:cursor + count]
            cursor += len(chunk)
            return chunk

        stream.recv.side_effect = receive
        with patch.object(desktop.uuid, "uuid4", return_value=Mock(hex="request")):
            self.assertEqual(desktop._DesktopLink(stream).request("subscribe", {}, time.monotonic() + 1), response)


if __name__ == "__main__":
    unittest.main()
