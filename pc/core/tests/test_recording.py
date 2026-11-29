"""The recorder stores original events and reports loss instead of silently truncating."""

import tempfile
import json
import threading
import unittest
from pathlib import Path
from unittest.mock import patch

from core.recording import RecordingService
from core.recording.service import PAGE_BYTES, _read_line


class RecordingTest(unittest.TestCase):
    def test_overlapping_runs_share_record_and_only_finish_matching_members(self):
        with tempfile.TemporaryDirectory() as tmp:
            recorder = RecordingService(Path(tmp))
            first = {"run_id": "first", "scenario_id": "hold", "display_name": "Hold"}
            second = {"run_id": "second", "scenario_id": "place", "display_name": "Place"}
            identity = recorder.start({}, scenario_run=first)["recording_id"]
            self.assertTrue(recorder.join_scenario(second))
            self.assertTrue(recorder.join_scenario(second))
            self.assertTrue(recorder.finish_scenarios({"unrelated": "failed"})["active"])
            self.assertTrue(recorder.finish_scenarios({"first": "succeeded"})["active"])
            self.assertEqual(recorder.list()[0]["scenario_runs"], [{**first, "state": "succeeded"}, second])
            self.assertFalse(recorder.finish_scenarios({"second": "failed"})["active"])
            self.assertEqual(recorder.get(identity)["metadata"]["scenario_runs"],
                             [{**first, "state": "succeeded"}, {**second, "state": "failed"}])

    def test_duration_survives_status_reconnect_and_stops_at_recording_boundary(self):
        with tempfile.TemporaryDirectory() as tmp, patch("core.recording.service.time.monotonic_ns") as clock:
            recorder = RecordingService(Path(tmp))
            clock.return_value = 1_000_000_000
            identity = recorder.start({})["recording_id"]
            clock.return_value = 3_500_000_000
            self.assertEqual(recorder.state()["duration_us"], 2_500_000)
            clock.return_value = 4_000_000_000
            recorder.stop()
            clock.return_value = 9_000_000_000
            self.assertEqual(recorder.state()["duration_us"], 3_000_000)
            self.assertEqual(recorder.get(identity)["metadata"]["duration_us"], 3_000_000)

    def test_preserves_event_envelope_and_configuration(self):
        with tempfile.TemporaryDirectory() as tmp:
            recorder = RecordingService(Path(tmp))
            state = recorder.start({"profiles": [{"version": "1"}], "mode": "replay"})
            event = {"topic": "sensor/frame", "source": "sensor:a", "seq": 13, "t_host_us": 100,
                     "t_device_ms": 10, "payload": {"channels": [{"dx": 0}]}}
            recorder.append(event)
            event["payload"]["channels"][0]["dx"] = 99
            recorder.stop()
            result = recorder.get(state["recording_id"])
            self.assertTrue(result["metadata"]["complete"])
            self.assertEqual(result["metadata"]["snapshot"]["mode"], "replay")
            self.assertEqual(result["events"][0]["payload"]["channels"][0]["dx"], 0)
            self.assertEqual(result["events"][0]["t_host_us"], 100)

    def test_overflow_marks_incomplete_and_has_bounded_memory(self):
        entered, proceed = threading.Event(), threading.Event()

        class Blocked(RecordingService):
            def _write(self, stream, pending):
                entered.set()
                proceed.wait(2)
                super()._write(stream, pending)

        with tempfile.TemporaryDirectory() as tmp:
            recorder = Blocked(Path(tmp), queue_size=1)
            state = recorder.start({})
            self.assertTrue(entered.wait(1))
            recorder.append({"seq": 0})
            recorder.append({"seq": 1})
            self.assertEqual(recorder.state()["state"], "error")
            self.assertEqual(recorder._queue.qsize(), 1)
            proceed.set()
            recorder.stop()
            result = recorder.get(state["recording_id"])
            self.assertFalse(result["metadata"]["complete"])
            self.assertEqual(result["metadata"]["dropped"], 1)

    def test_paging_bounds_bytes_and_count_without_skipping_events(self):
        with tempfile.TemporaryDirectory() as tmp:
            recorder = RecordingService(Path(tmp))
            identity = recorder.start({})["recording_id"]
            for i in range(12):
                recorder.append({"seq": i, "value": "x" * 30000})
            recorder.stop()
            events, offset = [], 0
            while offset is not None:
                page = recorder.get(identity, offset, 1000)
                self.assertLessEqual(len(page["events"]), 4)
                events.extend(page["events"])
                offset = page["next_offset"]
            self.assertEqual([e["seq"] for e in events], list(range(12)))
            with self.assertRaises(ValueError):
                recorder.get("../outside")

    def test_cannot_read_active_record_or_relabel_upstream_loss(self):
        with tempfile.TemporaryDirectory() as tmp:
            recorder = RecordingService(Path(tmp))
            identity = recorder.start({})["recording_id"]
            with self.assertRaises(ValueError):
                recorder.get(identity)
            recorder.fail("upstream event lost")
            recorder.stop()
            result = recorder.get(identity)
            self.assertFalse(result["metadata"]["complete"])
            self.assertFalse(recorder.state()["active"])

    def test_bad_and_oversized_lines_do_not_block_valid_events_or_change_original(self):
        with tempfile.TemporaryDirectory() as tmp:
            recorder = RecordingService(Path(tmp))
            identity = recorder.start({})["recording_id"]
            recorder.stop()
            path = recorder.root / identity / "events.jsonl"
            content = (b'{"seq":0}\ninvalid\n' + json.dumps({"value": "x" * PAGE_BYTES}).encode()
                       + b'\n{"seq":3}\n{"seq":')
            path.write_bytes(content)
            first = recorder.get(identity, 0, 3)
            self.assertEqual(first["events"], [{"seq": 0}])
            self.assertEqual(first["next_offset"], 3)
            self.assertEqual(first["skipped"], [{"offset": 1, "reason": "invalid_event"},
                                                {"offset": 2, "reason": "event_too_large"}])
            last = recorder.get(identity, first["next_offset"], 3)
            self.assertEqual(last["events"], [{"seq": 3}])
            self.assertIsNone(last["next_offset"])
            self.assertTrue(last["truncated"])
            self.assertEqual(last["total"], 5)
            self.assertEqual(last["skipped"], [{"offset": 4, "reason": "truncated"}])
            self.assertEqual(path.read_bytes(), content)

    def test_cached_pages_seek_without_rescanning_and_external_changes_invalidate_index(self):
        with tempfile.TemporaryDirectory() as tmp:
            recorder = RecordingService(Path(tmp))
            identity = recorder.start({})["recording_id"]
            recorder.stop()
            path = recorder.root / identity / "events.jsonl"
            path.write_text(''.join(json.dumps({"seq": i}) + '\n' for i in range(2000)))
            self.assertEqual(recorder.get(identity, 0, 2)["total"], 2000)
            with patch("core.recording.service._read_line", wraps=_read_line) as read:
                page = recorder.get(identity, 1700, 2)
                self.assertEqual(page["events"], [{"seq": 1700}, {"seq": 1701}])
                self.assertLess(read.call_count, 260)
            with path.open("ab") as stream:
                stream.write(b'{"seq":2000}\n')
            page = recorder.get(identity, 2000)
            self.assertEqual(page["total"], 2001)
            self.assertEqual(page["events"], [{"seq": 2000}])
            self.assertIsNone(recorder.get(identity, 9999)["next_offset"])

    def test_page_of_only_skipped_lines_still_advances(self):
        with tempfile.TemporaryDirectory() as tmp:
            recorder = RecordingService(Path(tmp))
            identity = recorder.start({})["recording_id"]
            recorder.stop()
            (recorder.root / identity / "events.jsonl").write_bytes(b'\xff\n[]\n{"seq":2}\n')
            page = recorder.get(identity, 0, 2)
            self.assertEqual(page["events"], [])
            self.assertEqual(page["next_offset"], 2)
            self.assertEqual(len(page["skipped"]), 2)
            self.assertEqual(recorder.get(identity, 2)["events"], [{"seq": 2}])

    def test_nonfinite_or_deep_json_does_not_block_a_page(self):
        with tempfile.TemporaryDirectory() as tmp:
            recorder = RecordingService(Path(tmp))
            identity = recorder.start({})["recording_id"]
            recorder.stop()
            invalid = [b'{"v":NaN}', b'{"v":Infinity}', b'{"v":1e400}',
                       b'{"v":' + b'[' * 2000 + b'0' + b']' * 2000 + b'}']
            (recorder.root / identity / "events.jsonl").write_bytes(b'\n'.join(invalid + [b'{"seq":4}']) + b'\n')
            page = recorder.get(identity)
            self.assertEqual(page["events"], [{"seq": 4}])
            self.assertEqual([item["reason"] for item in page["skipped"]], ["invalid_event"] * 4)
            json.dumps(page, allow_nan=False)

    def test_search_matches_time_device_and_detection_preserves_physical_offsets(self):
        with tempfile.TemporaryDirectory() as tmp, patch("core.recording.service.time.monotonic_ns", return_value=1_000_000):
            recorder = RecordingService(Path(tmp))
            identity = recorder.start({})["recording_id"]
            recorder.stop()
            path = recorder.root / identity / "events.jsonl"

            def frame(at):
                return {"topic": "sensor/frame", "source": "sensor:a", "t_host_us": at,
                        "payload": {"channels": [{"dx": 42}]}}

            def detect(at, device, state, sequence):
                return {"topic": "detect/result", "source": "detect:" + device, "t_host_us": at,
                        "payload": {"src_source": "sensor:" + device, "state": state, "tip": "right",
                                    "actionable": False, "src_seq": sequence}}

            events = [frame(1100), None, detect(1120, "b", "slip", 5), detect(1140, "a", "normal", 8),
                      detect(1150, "a", "slip", 10), detect(1160, "a", "slip", 11),
                      detect(1190, "a", "slip", 14), frame(999)]
            data = b"".join((b"invalid" if event is None else json.dumps(event).encode()) + b"\n" for event in events)
            path.write_bytes(data)
            query = {"from_us": 150, "to_us": 160, "device_key": "a", "detection_state": "slip", "limit": 1}
            with patch("core.recording.service.SEARCH_SCAN_LIMIT", 3):
                first = recorder.search(identity, **query)
                self.assertEqual((first["matches"], first["scanned"], first["skipped"], first["next_offset"]), ([], 3, 1, 3))
                second = recorder.search(identity, offset=first["next_offset"], **query)
                self.assertEqual(second["matches"], [{"event_index": 4, "elapsed_us": 150, "t_host_us": 1150,
                    "topic": "detect/result", "source": "detect:a", "sensor_source": "sensor:a",
                    "detection_state": "slip", "tip": "right", "actionable": False, "src_seq": 10}])
                third = recorder.search(identity, offset=second["next_offset"], **query)
                self.assertEqual([(event["event_index"], event["elapsed_us"]) for event in third["matches"]], [(5, 160)])
                last = recorder.search(identity, offset=third["next_offset"], **query)
                self.assertEqual((last["matches"], last["next_offset"], last["total"]), ([], None, 8))
            frames = recorder.search(identity, from_us=0, to_us=100, device_key="a", topic="sensor/frame")
            self.assertEqual(frames["recording_id"], identity)
            self.assertTrue(frames["complete"])
            self.assertEqual([(event["event_index"], event["elapsed_us"]) for event in frames["matches"]], [(0, 100), (7, 0)])
            self.assertTrue(all("payload" not in event for event in frames["matches"]))
            self.assertEqual(path.read_bytes(), data)

    def test_search_rejects_active_recording_and_invalid_filters(self):
        with tempfile.TemporaryDirectory() as tmp:
            recorder = RecordingService(Path(tmp))
            identity = recorder.start({})["recording_id"]
            with self.assertRaisesRegex(ValueError, "기록 종료"):
                recorder.search(identity)
            recorder.stop()
            with self.assertRaisesRegex(ValueError, "from_us"):
                recorder.search(identity, from_us=2, to_us=1)
            with self.assertRaisesRegex(ValueError, "detection_state"):
                recorder.search(identity, topic="sensor/frame", detection_state="slip")
            with self.assertRaises(ValueError):
                recorder.search("../outside")

    def test_cold_search_and_chart_pages_read_only_needed_lines(self):
        with tempfile.TemporaryDirectory() as tmp:
            recorder = RecordingService(Path(tmp))
            identity = recorder.start({})["recording_id"]
            recorder.stop()
            path = recorder.root / identity / "events.jsonl"
            with path.open("wb") as stream:
                stream.write(b'{"topic":"sensor/frame","source":"sensor:a","t_host_us":1000}\n' * 200_001)
            with patch("core.recording.service._read_line", wraps=_read_line) as read:
                first = recorder.search(identity, limit=1)
                self.assertEqual(first["matches"][0]["event_index"], 0)
                self.assertEqual(first["next_offset"], 1)
                self.assertEqual(read.call_count, 1)
                first_page = recorder.get(identity, limit=4, include_total=False)
                self.assertEqual(len(first_page["events"]), 4)
                self.assertIsNone(first_page["total"])
                self.assertEqual(read.call_count, 5)
                read.reset_mock()
                seek = recorder.search(identity, offset=200_000)
                self.assertTrue(seek["indexing"])
                self.assertEqual(seek["next_offset"], 200_000)
                self.assertLessEqual(read.call_count, 2048)
            while seek["indexing"]:
                seek = recorder.search(identity, offset=seek["next_offset"])
            self.assertEqual(seek["matches"][0]["event_index"], 200_000)
            self.assertEqual(seek["total"], 200_001)
            with patch("core.recording.service._read_line", wraps=_read_line) as read:
                last_page = recorder.get(identity, offset=199_999, limit=4, include_total=False)
                self.assertEqual(len(last_page["events"]), 2)
                self.assertIsNone(last_page["next_offset"])
                self.assertLessEqual(read.call_count, 258)

    def test_atomic_repair_between_open_and_index_cannot_poison_cache(self):
        with tempfile.TemporaryDirectory() as tmp:
            recorder = RecordingService(Path(tmp))
            identity = recorder.start({})["recording_id"]
            recorder.stop()
            path = recorder.root / identity / "events.jsonl"
            path.write_bytes(b'{"old":true}\n')
            replacement = path.with_suffix('.new')
            replacement.write_bytes(b'{"new":true}\n' * 300)
            original_index = recorder._index

            def replace_then_index(recording_id, stream):
                replacement.replace(path)
                return original_index(recording_id, stream)

            with patch.object(recorder, "_index", side_effect=replace_then_index):
                self.assertEqual(recorder.get(identity)["events"], [{"old": True}])
            page = recorder.get(identity, 299)
            self.assertEqual(page["total"], 300)
            self.assertEqual(page["events"], [{"new": True}])
