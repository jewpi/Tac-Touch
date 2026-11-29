"""Durable FULL state and deduplication with a fake connection."""

from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

from core.application.diagnostic_store import DiagnosticStore
from core.application.motion_full_jobs import MotionFullJobs
from core.sensor.motion_v1 import FullEvent


SOURCE = "sensor:motion0"
ALIAS = "sensor:alias"


class Connection:
    full_ready = True
    port = "fake-motion"

    def __init__(self, on_request=lambda job_id: None):
        self.sent = []
        self.on_request = on_request

    def request_full(self, job_id):
        self.sent.append(job_id)
        self.on_request(job_id)


class MotionFullJobsTest(unittest.TestCase):
    def setUp(self):
        directory = TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.path = Path(directory.name)
        self.jobs = MotionFullJobs(self.path)
        self.connection = Connection()

    def start(self, request="request-1", source=SOURCE, connection=None):
        return self.jobs.start(request, "gui", source, connection or self.connection)["job_id"]

    def status(self, job_id):
        return self.jobs.status("gui", SOURCE, job_id)

    def emit(self, job_id, kind, fields=None, channels=(), source=SOURCE):
        self.jobs.event(source, FullEvent(kind, job_id, fields or {}, 1, 10, 0, channels))

    def terminal(self, job_id, result="complete", *, passes=1, fails=1):
        complete = result == "complete"
        self.emit(job_id, "terminal", {"result": result, "committed": int(complete), "incomplete": int(not complete),
                                      "pass": passes, "fail": fails, "not_tested": 0},
                  tuple((ch, "pass" if ch < passes else "fail") for ch in range(passes + fails)))

    def test_persists_intent_before_dispatch_and_returns_latest_duplicate_disconnected(self):
        def inspect_saved(job_id):
            snapshot = DiagnosticStore(self.path / "motion-full-intents.json").load()
            self.assertEqual(snapshot["jobs"][job_id]["state"], "pending")
            self.assertEqual(snapshot["requests"]["request-1"]["job_id"], job_id)

        self.connection = Connection(inspect_saved)
        job_id = self.start()
        self.assertRegex(job_id, r"^[0-9a-f]{32}$")
        self.emit(job_id, "ack", {"deadline_ms": 1000})
        self.emit(job_id, "channel", channels=((0, "pass"),))
        self.assertEqual(self.status(job_id)["channels"], [{"ch": 0, "verdict": "pass"}])
        self.assertEqual(self.jobs.start("request-1", "gui", SOURCE, None)["state"], "running")
        with self.assertRaises(ValueError):
            self.jobs.start("request-1", "other", SOURCE, None)
        with self.assertRaises(ValueError):
            self.jobs.start("request-1", "gui", ALIAS, None)
        with self.assertRaises(ValueError):
            self.jobs.status("other", SOURCE, job_id)
        self.assertEqual(self.connection.sent, [job_id])

    def test_latest_owned_job_follows_verified_alias_and_persisted_creation_order(self):
        physical = "usb:fixture"
        with patch("core.application.motion_full_jobs.uuid.uuid4") as identity:
            identity.return_value.hex = "f" * 32
            first = self.jobs.start("first", "gui", SOURCE, self.connection,
                                    physical_id=physical, connection_id="connection")["job_id"]
            self.emit(first, "ack", {"deadline_ms": 1000})
            self.terminal(first, passes=0, fails=2)
            identity.return_value.hex = "0" * 32
            second = self.jobs.start("second", "gui", SOURCE, self.connection,
                                     physical_id=physical, connection_id="connection")["job_id"]
        self.assertEqual(self.jobs.latest("gui", SOURCE)["job_id"], second)
        self.assertIsNone(self.jobs.latest("another", SOURCE))
        self.assertIsNone(self.jobs.latest("gui", ALIAS))
        self.assertIsNone(self.jobs.latest("gui", SOURCE, physical_id="usb:replacement"))
        self.assertIsNone(self.jobs.latest("gui", ALIAS, physical_id=physical,
                                            allows_source=lambda source: source == ALIAS))
        self.emit(second, "ack", {"deadline_ms": 1000})
        self.terminal(second, passes=0, fails=2)
        reloaded = MotionFullJobs(self.path)
        latest = reloaded.latest("gui", ALIAS, physical_id=physical, allows_source=lambda _: True)
        self.assertEqual((latest["job_id"], latest["source"]), (second, SOURCE))

    def test_only_matching_terminal_then_fresh_completes_sampling(self):
        job_id = self.start()
        self.emit(job_id, "ack", {"deadline_ms": 1000})
        self.emit(job_id, "fresh")
        self.assertEqual(self.status(job_id)["state"], "running")
        self.terminal(job_id)
        self.assertEqual(self.status(job_id)["state"], "awaiting_sample")
        self.assertFalse(self.jobs.blocks_input(SOURCE, self.connection.port))
        with self.assertRaises(ValueError):
            self.start("request-2")
        self.emit(job_id, "fresh", source=ALIAS)
        self.emit("a" * 32, "fresh")
        self.assertEqual(self.status(job_id)["state"], "awaiting_sample")
        self.emit(job_id, "fresh")
        self.assertEqual(self.status(job_id)["state"], "complete")
        self.assertEqual(MotionFullJobs(self.path).status("gui", SOURCE, job_id)["state"], "complete")

    def test_zero_qualified_is_terminal_and_new_explicit_job_is_allowed(self):
        job_id = self.start()
        self.emit(job_id, "ack", {"deadline_ms": 1000})
        self.terminal(job_id, passes=0, fails=2)
        self.assertEqual(self.status(job_id)["state"], "no_channels")
        self.assertFalse(self.jobs.blocks_input(SOURCE, self.connection.port))
        self.assertNotEqual(job_id, self.start("request-2"))

    def test_restart_blocks_unfinished_intent_for_source_and_port_alias(self):
        job_id = self.start()
        self.emit(job_id, "ack", {"deadline_ms": 1000})
        with self.assertRaises(ValueError):
            self.start("another", ALIAS)
        self.jobs = MotionFullJobs(self.path)
        self.assertEqual(self.jobs.start("request-1", "gui", SOURCE, None)["state"], "unknown")
        self.assertTrue(self.jobs.blocks_input(SOURCE, "new-port"))
        self.assertTrue(self.jobs.blocks_input(ALIAS, self.connection.port))
        self.assertFalse(self.jobs.blocks_input(ALIAS, "different-port"))
        with self.assertRaises(ValueError):
            self.start("another", ALIAS)
        self.emit(job_id, "fresh")
        self.assertEqual(self.status(job_id)["state"], "unknown")
        self.assertEqual(self.connection.sent, [job_id])

    def test_link_loss_and_incomplete_results_keep_protection(self):
        job_id = self.start()
        self.emit(job_id, "ack", {"deadline_ms": 1000})
        self.terminal(job_id)
        self.jobs.link_lost(SOURCE)
        self.assertEqual(self.status(job_id)["state"], "unknown")
        self.assertEqual(self.status(job_id)["result"], "complete")
        self.assertTrue(self.jobs.blocks_input(ALIAS, self.connection.port))

        self.connection.port = "another-port"
        failed_id = self.start("request-2", ALIAS)
        self.emit(failed_id, "ack", {"deadline_ms": 1000}, source=ALIAS)
        self.emit(failed_id, "terminal", {"result": "bus_error", "committed": 0, "incomplete": 1,
                                          "pass": 0, "fail": 1, "not_tested": 0},
                  ((0, "fail"),), source=ALIAS)
        self.jobs = MotionFullJobs(self.path)
        self.assertEqual(self.jobs.status("gui", ALIAS, failed_id)["state"], "failed")
        self.assertTrue(self.jobs.blocks_input(ALIAS, "renamed-port"))

    def test_rejected_incomplete_blocks_and_busy_rejection_allows_new_job(self):
        job_id = self.start()
        self.emit(job_id, "rejected", {"reason": "busy"})
        self.assertEqual(self.status(job_id)["state"], "rejected")
        self.assertFalse(self.jobs.blocks_input(SOURCE, self.connection.port))
        job_id = self.start("request-2")
        self.emit(job_id, "rejected", {"reason": "incomplete"})
        self.jobs = MotionFullJobs(self.path)
        self.assertTrue(self.jobs.blocks_input(SOURCE, self.connection.port))
        self.assertEqual(self.status(job_id)["reason"], "incomplete")
        with self.assertRaises(ValueError):
            self.start("request-3")

    def test_storage_failure_prevents_send_and_callback_error_retains_unknown(self):
        with patch.object(self.jobs._store, "save", side_effect=OSError("disk error")):
            with self.assertRaises(OSError):
                self.start()
        self.assertEqual(self.connection.sent, [])
        self.assertTrue(self.jobs.blocks_input(ALIAS, self.connection.port))

        self.jobs = MotionFullJobs(self.path)
        job_id = self.start()
        self.emit(job_id, "ack", {"deadline_ms": 1000})
        with patch.object(self.jobs._store, "save", side_effect=OSError("disk error")):
            self.terminal(job_id)
        self.assertEqual(self.status(job_id)["state"], "unknown")
        self.assertTrue(self.jobs.blocks_input(SOURCE, self.connection.port))
        self.assertEqual(MotionFullJobs(self.path).status("gui", SOURCE, job_id)["state"], "unknown")

    def test_uncertain_dispatch_returns_owned_job_without_retry(self):
        def fail_after_write(job_id):
            raise OSError("connection lost after write")

        self.connection = Connection(fail_after_write)
        job_id = self.start()
        self.assertEqual(self.status(job_id)["state"], "unknown")
        self.assertEqual(self.status(job_id)["reason"], "dispatch_uncertain")
        self.jobs = MotionFullJobs(self.path)
        self.assertEqual(self.start(), job_id)
        self.assertEqual(self.connection.sent, [job_id])

    def test_ineligible_connection_and_malformed_store_send_nothing(self):
        self.connection.full_ready = False
        with self.assertRaises(ValueError):
            self.start()
        self.assertFalse((self.path / "motion-full-intents.json").exists())
        (self.path / "motion-full-intents.json").write_text("{}")
        self.connection.full_ready = True
        self.jobs = MotionFullJobs(self.path)
        with self.assertRaises(OSError):
            self.start()
        self.assertTrue(self.jobs.blocks_input(SOURCE, self.connection.port))
        self.assertEqual(self.connection.sent, [])

    def test_physical_identity_keeps_protection_across_aliases_and_restart(self):
        physical = "usb:board"
        job_id = self.jobs.start("request-1", "gui", SOURCE, self.connection,
                                 physical_id=physical, connection_id="connection-1")["job_id"]
        self.assertTrue(self.jobs.active(physical_ids=(physical,)))
        self.assertTrue(self.jobs.interlocked(all_devices=True))
        self.assertFalse(self.jobs.allows_reconnect(ALIAS, "another-port", physical))
        self.assertEqual(self.jobs.repeat("request-1", "gui", SOURCE)["job_id"], job_id)
        self.assertIsNone(self.jobs.repeat("different-request", "gui", SOURCE))
        with self.assertRaises(ValueError):
            self.jobs.repeat("request-1", "another-owner", SOURCE)

        self.jobs = MotionFullJobs(self.path)
        self.assertFalse(self.jobs.active(all_devices=True))
        self.assertTrue(self.jobs.interlocked(physical_ids=(physical,)))
        self.assertTrue(self.jobs.blocks_input(ALIAS, "another-port", physical_id=physical))
        self.assertEqual(self.jobs.protected_sources(physical), (SOURCE,))
        self.assertTrue(self.jobs.allows_reconnect(ALIAS, "another-port", physical))
        self.assertFalse(self.jobs.allows_reconnect(SOURCE, "another-port", "usb:different"))
        self.assertTrue(self.jobs.allows_reconnect(ALIAS, "another-port", "usb:different"))
        self.connection.port = "another-port"
        with self.assertRaises(ValueError):
            self.jobs.start("request-2", "gui", ALIAS, self.connection,
                            physical_id=physical, connection_id="connection-2")

        recovery = dict(physical_id=physical, connection_id="connection-2", power_cycle_confirmed=True)
        for owner, changes in (("another-owner", {}), ("gui", {"power_cycle_confirmed": False}),
                               ("gui", {"connection_id": "connection-1"}), ("gui", {"physical_id": "usb:different"})):
            with self.subTest(owner=owner, changes=changes), self.assertRaises(ValueError):
                self.jobs.recover(owner, ALIAS, job_id, **(recovery | changes))
        result = self.jobs.recover("gui", ALIAS, job_id, **recovery)
        self.assertEqual((result["state"], result["recovered"]), ("unknown", True))
        self.assertEqual(self.connection.sent, [job_id])

        self.jobs = MotionFullJobs(self.path)
        self.assertFalse(self.jobs.interlocked(all_devices=True))
        self.assertTrue(self.status(job_id)["recovered"])
        self.assertEqual(self.status(job_id)["state"], "unknown")
        self.assertEqual(self.jobs.protected_sources(physical), ())
        new_job = self.jobs.start("request-2", "gui", ALIAS, self.connection,
                                  physical_id=physical, connection_id="connection-2")["job_id"]
        self.assertEqual(self.connection.sent, [job_id, new_job])
        self.jobs.link_lost(ALIAS)
        with self.assertRaises(ValueError):
            self.jobs.recover("gui", ALIAS, job_id, **recovery)
        self.assertTrue(self.jobs.blocks_input(ALIAS, "another-port", physical_id=physical))

    def test_legacy_mock_protection_is_separate_from_live_and_has_no_recovery_proof(self):
        job_id = self.start()
        self.jobs.link_lost(SOURCE)
        self.assertTrue(self.jobs.interlocked(sources=(SOURCE,)))
        self.assertFalse(self.jobs.allows_reconnect(SOURCE, self.connection.port, "usb:board"))
        with self.assertRaises(ValueError):
            self.jobs.recover("gui", SOURCE, job_id, physical_id="usb:board", connection_id="connection-2",
                              power_cycle_confirmed=True)

        live = MotionFullJobs(self.path, live=True)
        self.assertFalse(live.interlocked(all_devices=True))
        with self.assertRaises(ValueError):
            live.start("request-1", "gui", SOURCE, self.connection)
        new_job = live.start("request-1", "gui", SOURCE, self.connection,
                             physical_id="usb:board", connection_id="connection-1")["job_id"]
        self.assertNotEqual(new_job, job_id)
        self.assertTrue((self.path / "motion-full-live-intents.json").is_file())
        self.assertEqual(self.jobs.repeat("request-1", "gui", SOURCE)["job_id"], job_id)

    def test_recovery_save_failure_keeps_terminal_history_and_interlock(self):
        job_id = self.jobs.start("request-1", "gui", SOURCE, self.connection, physical_id="usb:board",
                                 connection_id="connection-1")["job_id"]
        self.emit(job_id, "ack", {"deadline_ms": 1000})
        self.terminal(job_id, "bus_error")
        with patch.object(self.jobs._store, "save", side_effect=OSError("disk error")):
            with self.assertRaises(OSError):
                self.jobs.recover("gui", ALIAS, job_id, physical_id="usb:board", connection_id="connection-2",
                                  power_cycle_confirmed=True)
        self.assertTrue(self.jobs.storage_failed)
        self.assertFalse(self.jobs.allows_reconnect(ALIAS, "another-port", "usb:board"))
        self.assertTrue(self.jobs.interlocked(all_devices=True))
        self.assertEqual(self.status(job_id)["result"], "bus_error")
        self.assertEqual(self.status(job_id)["state"], "failed")
        self.assertFalse(self.status(job_id)["recovered"])
        self.jobs = MotionFullJobs(self.path)
        self.assertTrue(self.jobs.blocks_input(ALIAS, "another-port", physical_id="usb:board"))
        self.assertFalse(self.status(job_id)["recovered"])

    def test_capacity_rejects_new_jobs_without_disturbing_existing_collection(self):
        job_id = self.start()
        self.emit(job_id, "ack", {"deadline_ms": 1000})
        self.terminal(job_id)
        self.emit(job_id, "fresh")
        intent = self.path / "motion-full-intents.json"
        saved = intent.read_bytes()
        for limit in ("MAX_JOBS", "MAX_REQUESTS"):
            with self.subTest(limit=limit), patch(f"core.application.diagnostic_store.{limit}", 1):
                with self.assertRaisesRegex(ValueError, "capacity exhausted"):
                    self.start("request-2")
                self.assertIsNone(self.jobs.repeat("request-2", "gui", SOURCE))
                self.assertEqual(self.jobs.repeat("request-1", "gui", SOURCE)["state"], "complete")
                self.assertFalse(self.jobs.storage_failed)
                self.assertFalse(self.jobs.blocks_input(SOURCE, self.connection.port))
                self.assertEqual(intent.read_bytes(), saved)
        self.assertEqual(self.connection.sent, [job_id])

    def test_recovery_rechecks_current_link_and_original_source_before_release(self):
        job_id = self.jobs.start("request-1", "gui", SOURCE, self.connection, physical_id="usb:board",
                                 connection_id="connection-1")["job_id"]
        self.jobs.link_lost(SOURCE)
        recovery = dict(physical_id="usb:board", connection_id="connection-2", power_cycle_confirmed=True)
        calls = []

        def refuse():
            calls.append("link")
            return False

        def permit():
            calls.append("link")
            return True

        original = lambda source: source == SOURCE
        alias_only = lambda source: source == ALIAS
        with self.assertRaisesRegex(ValueError, "job not found"):
            self.jobs.recover("gui", ALIAS, job_id, confirm_link=refuse, allows_source=alias_only, **recovery)
        self.assertEqual(calls, [])
        with self.assertRaisesRegex(ValueError, "eligible connection"):
            self.jobs.recover("gui", ALIAS, job_id, confirm_link=refuse, allows_source=original, **recovery)
        self.assertFalse(self.status(job_id)["recovered"])
        self.assertTrue(self.jobs.blocks_input(ALIAS, "new-port", physical_id="usb:board"))
        self.assertFalse(MotionFullJobs(self.path).status("gui", SOURCE, job_id)["recovered"])

        result = self.jobs.recover("gui", ALIAS, job_id, confirm_link=permit, allows_source=original, **recovery)
        self.assertTrue(result["recovered"])
        with self.assertRaisesRegex(ValueError, "job not found"):
            self.jobs.recover("gui", ALIAS, job_id, confirm_link=permit, allows_source=alias_only, **recovery)
        with self.assertRaisesRegex(ValueError, "eligible connection"):
            self.jobs.recover("gui", ALIAS, job_id, link_ready=lambda: False, confirm_link=permit,
                              allows_source=original, **recovery)
        self.assertTrue(self.jobs.recover("gui", ALIAS, job_id, link_ready=lambda: True, confirm_link=permit,
                                          allows_source=original, **recovery)["recovered"])
        self.assertEqual(calls, ["link", "link"])
        self.assertEqual(self.connection.sent, [job_id])

    def test_recovery_hint_requires_unambiguous_physical_scope_and_original_source(self):
        physical = "usb:board"
        job_id = self.jobs.start("first", "gui", SOURCE, self.connection,
                                 physical_id=physical, connection_id="original")["job_id"]
        self.jobs.link_lost(SOURCE)
        self.assertEqual(self.jobs.recovery_hint("gui", SOURCE), {"job_id": job_id, "ready": False})
        self.assertIsNone(self.jobs.recovery_hint("gui", SOURCE, physical_id="usb:replacement",
                                                 connection_id="new"))
        with self.assertRaisesRegex(ValueError, "same device"):
            self.jobs.recover("gui", SOURCE, job_id, physical_id="usb:replacement", connection_id="new",
                              power_cycle_confirmed=True)
        options = {"physical_id": physical, "connection_id": "new", "alternate_owner": "gui"}
        self.assertIsNone(self.jobs.recovery_hint("mcp", ALIAS, **options,
                                                 allows_source=lambda source: source == ALIAS))
        self.assertEqual(self.jobs.recovery_hint("mcp", ALIAS, **options), {"job_id": job_id, "ready": True})
        second = Connection()
        second.port = "other-port"
        self.jobs.start("second", "mcp", ALIAS, second, physical_id="usb:another", connection_id="other")
        self.assertIsNone(self.jobs.recovery_hint("mcp", ALIAS, **options))
        self.jobs.link_lost(ALIAS)
        self.assertIsNone(self.jobs.recovery_hint("mcp", ALIAS, **options))
        self.assertIsNone(self.jobs.recovery_hint("mcp", ALIAS, physical_id=physical,
                                                 alternate_owner="gui"))
