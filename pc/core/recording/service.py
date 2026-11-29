"""Bounded asynchronous JSONL writer and paged read API.

An overflow fails the recording visibly; it never silently becomes a complete
experiment. Reading a recording only returns data and never dispatches commands.
"""

from __future__ import annotations

import json
import math
import os
import queue
import re
import threading
import time
import uuid
from collections import OrderedDict
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path

from core.detection.model import SlipState
from core.profiles.service import atomic_json, key

PAGE_BYTES = 128 * 1024
INDEX_STRIDE = 256
SEARCH_SCAN_LIMIT = 2048
MAX_SAFE_INTEGER = (1 << 53) - 1
TOPIC_PATTERN = re.compile(r"[A-Za-z][A-Za-z0-9_./-]{0,79}")


def _finite_number(value):
    result = float(value)
    if not math.isfinite(result):
        raise ValueError("Recording numbers must be finite")
    return result


def _check_depth(event):
    # Keep a malformed event far below parser/transport recursion limits.
    pending = [(event, 0)]
    while pending:
        value, depth = pending.pop()
        if depth > 64:
            raise ValueError("Recording event nesting is too deep")
        if isinstance(value, (dict, list)):
            pending.extend((item, depth + 1) for item in (value.values() if isinstance(value, dict) else value))


def _read_line(stream):
    """Consume one physical line without allocating an unbounded event."""
    line = stream.readline(PAGE_BYTES + 1)
    if len(line) <= PAGE_BYTES:
        return line
    while line and not line.endswith(b"\n"):
        line = stream.readline(PAGE_BYTES + 1)
    return None


def _decode_event(line):
    event = json.loads(line, parse_float=_finite_number, parse_constant=_finite_number)
    if not isinstance(event, dict):
        raise ValueError("event must be an object")
    _check_depth(event)
    return event


@dataclass
class _Index:
    signature: tuple
    anchors: list[int] = field(default_factory=list)
    rows: int = 0
    end: int = 0

    @property
    def complete(self):
        return self.end >= self.signature[2]

    def read(self, stream, position):
        start = stream.tell()
        line = _read_line(stream)
        if position == self.rows and line != b"":
            if position % INDEX_STRIDE == 0:
                self.anchors.append(start)
            self.rows += 1
            self.end = stream.tell()
        return line

    def seek(self, stream, position):
        if position == self.rows:
            stream.seek(self.end)
            return 0
        block = position // INDEX_STRIDE
        stream.seek(self.anchors[block])
        distance = position - block * INDEX_STRIDE
        for _ in range(distance):
            _read_line(stream)
        return distance

    def extend(self, stream, through=None):
        stream.seek(self.end)
        while not self.complete and (through is None or self.rows < through):
            if self.read(stream, self.rows) == b"":
                raise ValueError("기록 파일 크기가 조회 중에 바뀌었습니다")


def _safe_uint(value):
    return type(value) is int and 0 <= value <= MAX_SAFE_INTEGER


def _label(value):
    return isinstance(value, str) and 0 < len(value) <= 128


class RecordingService:
    def __init__(self, root: Path, queue_size: int = 4096):
        if queue_size < 1:
            raise ValueError("queue_size must be positive")
        self.root = Path(root) / "recordings"
        self.queue_size = queue_size
        self._transition = threading.Lock()
        self._lock = threading.RLock()
        self._queue: queue.Queue | None = None
        self._worker: threading.Thread | None = None
        self._metadata: dict | None = None
        self._state = "idle"
        self._events = 0
        self._dropped = 0
        self._detail = ""
        self._accepting = False
        self._ended_t_host_us: int | None = None
        self._read_lock = threading.RLock()
        self._indexes = OrderedDict()

    def state(self) -> dict:
        with self._lock:
            duration_us = 0
            if self._metadata:
                end = self._ended_t_host_us if self._ended_t_host_us is not None else time.monotonic_ns() // 1000
                duration_us = max(0, end - self._metadata["started_t_host_us"])
            origin = ({"origin": "scenario", "scenario_runs": [dict(run) for run in self._metadata["scenario_runs"]]}
                      if self._metadata and self._metadata.get("origin") == "scenario" else {})
            return {"state": self._state, "active": self._worker is not None,
                    "recording_id": self._metadata["id"] if self._metadata else None,
                    "events": self._events, "dropped": self._dropped, "detail": self._detail,
                    "duration_us": duration_us, **origin}

    def start(self, snapshot: dict, *, scenario_run: dict | None = None) -> dict:
        with self._transition:
            with self._lock:
                if self._worker is not None:
                    raise ValueError("진행 중인 기록을 먼저 종료해야 함")
            identity = "r-" + uuid.uuid4().hex
            folder = self.root / identity
            folder.mkdir(parents=True)
            metadata = {"schema_version": 1, "id": identity, "recording_id": identity,
                        "started_at": datetime.now(timezone.utc).isoformat(),
                        "started_t_host_us": time.monotonic_ns() // 1000, "snapshot": snapshot,
                        "complete": False, "events": 0, "dropped": 0}
            if scenario_run is not None:
                metadata.update(origin="scenario", scenario_runs=[dict(scenario_run)])
            stream = (folder / "events.jsonl").open("x", encoding="utf-8")
            try:
                atomic_json(folder / "session.json", metadata)
            except (OSError, TypeError, ValueError):
                stream.close()
                raise
            with self._lock:
                self._metadata = metadata
                self._events = self._dropped = 0
                self._detail = ""
                self._state = "recording"
                self._accepting = True
                self._ended_t_host_us = None
                self._queue = queue.Queue(self.queue_size)
                self._worker = threading.Thread(target=self._write, args=(stream, self._queue), daemon=True, name="tactile-recorder")
                self._worker.start()
                return self.state()

    def join_scenario(self, scenario_run: dict) -> bool:
        """Extend the current automatic recording to a concurrently admitted run."""
        with self._lock:
            if self._state == "recording" and self._accepting and self._metadata.get("origin") == "scenario":
                runs = self._metadata["scenario_runs"]
                if not any(run["run_id"] == scenario_run["run_id"] for run in runs):
                    runs.append(dict(scenario_run))
                return True
            return False

    def finish_scenarios(self, ended: dict[str, str]) -> dict | None:
        with self._transition:
            with self._lock:
                if self._worker is None or self._metadata.get("origin") != "scenario":
                    return None
                runs = self._metadata["scenario_runs"]
                for run in runs:
                    if run["run_id"] in ended:
                        run.setdefault("state", ended[run["run_id"]])
                if not all("state" in run for run in runs):
                    return self.state()
            return self._stop()

    def append(self, message: dict) -> None:
        # Serialize on ingestion to freeze mutable payloads and retain original time.
        with self._lock:
            if self._worker is None or not self._accepting:
                return
            if self._state == "error":
                return
            try:
                line = json.dumps(message, ensure_ascii=False, separators=(",", ":"), allow_nan=False)
                self._queue.put_nowait(line)
            except (queue.Full, ValueError, TypeError) as exc:
                self._dropped += 1
                self._state = "error"
                self._detail = "기록 큐 포화" if isinstance(exc, queue.Full) else f"기록 직렬화 실패: {exc}"

    def fail(self, detail):
        """Mark a running recording incomplete when an upstream queue lost events."""
        with self._lock:
            if self._worker is not None:
                self._state = "error"
                self._dropped += 1
                self._detail = detail

    def _write(self, stream, pending: queue.Queue) -> None:
        try:
            while True:
                line = pending.get()
                try:
                    if line is None:
                        break
                    stream.write(line + "\n")
                    with self._lock:
                        self._events += 1
                finally:
                    pending.task_done()
            stream.flush()
        except Exception as exc:
            with self._lock:
                self._state = "error"
                self._detail = f"기록 쓰기 실패: {exc}"
        finally:
            stream.close()

    def stop(self) -> dict:
        with self._transition:
            return self._stop()

    def _stop(self) -> dict:
        with self._lock:
            worker, pending = self._worker, self._queue
            self._accepting = False
            if worker is not None and self._ended_t_host_us is None:
                self._ended_t_host_us = time.monotonic_ns() // 1000
        if worker is None:
            return self.state()
        try:
            if worker.is_alive():
                pending.put(None, timeout=1)
                worker.join(timeout=5)
            if worker.is_alive():
                raise TimeoutError("기록 파일 닫힘 확인 시간 초과")
        except (queue.Full, TimeoutError) as exc:
            with self._lock:
                self._state, self._detail = "error", str(exc)
            raise ValueError(self._detail) from exc
        with self._lock:
            dropped = self._dropped + pending.qsize()
            self._dropped = dropped
            complete = self._state != "error" and dropped == 0
            metadata = {**self._metadata, "ended_at": datetime.now(timezone.utc).isoformat(),
                        "ended_t_host_us": self._ended_t_host_us, "duration_us": self.state()["duration_us"],
                        "complete": complete, "events": self._events, "dropped": dropped, "detail": self._detail}
        try:
            atomic_json(self.root / metadata["id"] / "session.json", metadata)
        except OSError as exc:
            with self._lock:
                self._state, self._detail = "error", f"기록 메타데이터 저장 실패: {exc}"
                self._worker = None
                self._queue = None
            raise
        with self._lock:
            self._metadata = metadata
            self._worker = None
            self._queue = None
            if complete:
                self._state = "idle"
            return self.state()

    def list(self) -> list[dict]:
        result = []
        for path in sorted(self.root.glob("*/session.json"), reverse=True):
            try:
                value = json.loads(path.read_text(encoding="utf-8"))
                result.append({k: v for k, v in value.items() if k != "snapshot"})
            except (OSError, ValueError):
                continue
        active = self.state()
        if active["active"] and active.get("origin") == "scenario":
            for item in result:
                if item.get("recording_id") == active["recording_id"]:
                    item["scenario_runs"] = active["scenario_runs"]
                    break
        return result

    def get(self, identity, offset=0, limit=500, *, include_total=True) -> dict:
        key(identity, "recording_id")
        if not _safe_uint(offset) or type(limit) is not int or not 1 <= limit <= 1000:
            raise ValueError("offset >= 0, limit은 1~1000 정수")
        if type(include_total) is not bool:
            raise ValueError("include_total must be a boolean")
        with self._lock:
            if self._worker is not None and self._metadata["id"] == identity:
                raise ValueError("기록 종료 후 읽을 수 있음")
        folder = self.root / identity
        try:
            metadata = json.loads((folder / "session.json").read_text(encoding="utf-8"))
            events, skipped, page_bytes = [], [], 0
            path = folder / "events.jsonl"
            with self._read_lock, path.open("rb") as stream:
                if include_total:
                    index = self._index(identity, stream)
                else:
                    index = self._cached_index(identity, stream)
                    index.extend(stream, offset)
                position = min(offset, index.rows)
                index.seek(stream, position)
                # The limit also bounds malformed/oversized lines consumed per request.
                while (position < index.rows or not index.complete) and len(events) + len(skipped) < limit:
                    line = index.read(stream, position)
                    if line == b"":
                        raise ValueError("기록 파일 크기가 조회 중에 바뀌었습니다")
                    if line is None:
                        skipped.append({"offset": position, "reason": "event_too_large"})
                    else:
                        try:
                            event = _decode_event(line)
                        except (ValueError, UnicodeError, RecursionError):
                            reason = "truncated" if not line.endswith(b"\n") else "invalid_event"
                            skipped.append({"offset": position, "reason": reason})
                        else:
                            if page_bytes + len(line) > PAGE_BYTES:
                                break
                            events.append(event)
                            page_bytes += len(line)
                    position += 1
        except FileNotFoundError as exc:
            raise ValueError("기록을 찾을 수 없음") from exc
        return {"metadata": metadata, "events": events, "total": index.rows if index.complete else None,
                "next_offset": position if position < index.rows or not index.complete else None, "skipped": skipped,
                "truncated": any(item["reason"] == "truncated" for item in skipped)}

    def search(self, identity, *, offset=0, limit=20, from_us=None, to_us=None,
               device_key=None, topic=None, detection_state=None) -> dict:
        """Search a closed recording by host elapsed time and return physical event locators."""
        key(identity, "recording_id")
        if not _safe_uint(offset) or type(limit) is not int or not 1 <= limit <= 40:
            raise ValueError("offset must be nonnegative and limit must be 1–40")
        if any(value is not None and not _safe_uint(value) for value in (from_us, to_us)):
            raise ValueError("from_us and to_us must be nonnegative elapsed microseconds")
        if from_us is not None and to_us is not None and from_us > to_us:
            raise ValueError("from_us must be at or before to_us")
        sensor_filter = "sensor:" + key(device_key, "device_key") if device_key is not None else None
        if topic is not None and (not isinstance(topic, str) or not TOPIC_PATTERN.fullmatch(topic)):
            raise ValueError("topic must be an exact recorded topic name")
        if detection_state is not None:
            SlipState(detection_state)
            if topic not in (None, "detect/result"):
                raise ValueError("detection_state requires topic detect/result when topic is specified")
            topic = "detect/result"
        with self._lock:
            if self._worker is not None and self._metadata["id"] == identity:
                raise ValueError("기록 종료 후 읽을 수 있음")

        folder = self.root / identity
        matches, skipped = [], 0
        try:
            metadata = json.loads((folder / "session.json").read_text(encoding="utf-8"))
            started = metadata.get("started_t_host_us") if isinstance(metadata, dict) else None
            if not _safe_uint(started):
                raise ValueError("Recording has no valid host start timestamp for playback")
            with self._read_lock, (folder / "events.jsonl").open("rb") as stream:
                index = self._cached_index(identity, stream)
                # Extend only the missing prefix. A cold random seek may need
                # multiple requests, while sequential searches index as they read.
                previous_rows = index.rows
                index.extend(stream, min(offset, previous_rows + SEARCH_SCAN_LIMIT))
                budget = SEARCH_SCAN_LIMIT - (index.rows - previous_rows)
                first = position = min(offset, index.rows)
                if position == offset:
                    budget -= index.seek(stream, position)
                else:
                    budget = 0
                while (position < index.rows or not index.complete) and position - first < budget and len(matches) < limit:
                    event_index = position
                    line = index.read(stream, position)
                    if line == b"":
                        raise ValueError("기록 파일 크기가 조회 중에 바뀌었습니다")
                    position += 1
                    try:
                        if not line:
                            raise ValueError("Missing or oversized event")
                        event = _decode_event(line)
                        host_time, event_topic, source = (event.get(field) for field in ("t_host_us", "topic", "source"))
                        if not _safe_uint(host_time) or not _label(event_topic) or not _label(source):
                            raise ValueError("Event is missing its timestamp, topic or source")
                    except (ValueError, UnicodeError, RecursionError):
                        skipped += 1
                        continue
                    elapsed = max(0, host_time - started)
                    if ((from_us is not None and elapsed < from_us) or (to_us is not None and elapsed > to_us)
                            or (topic is not None and topic != event_topic)):
                        continue
                    payload = event.get("payload")
                    detector = payload if event_topic == "detect/result" and isinstance(payload, dict) else {}
                    src_source = detector.get("src_source")
                    sensor_source = source if source.startswith("sensor:") else None
                    if sensor_source is None and _label(src_source) and src_source.startswith("sensor:"):
                        sensor_source = src_source
                    state = detector.get("state")
                    if (sensor_filter is not None and sensor_filter != sensor_source
                            or detection_state is not None and detection_state != state):
                        continue
                    match = {"event_index": event_index, "elapsed_us": elapsed, "t_host_us": host_time,
                             "topic": event_topic, "source": source}
                    if sensor_source is not None:
                        match["sensor_source"] = sensor_source
                    if _label(state):
                        match["detection_state"] = state
                    if _label(detector.get("tip")):
                        match["tip"] = detector["tip"]
                    if type(detector.get("actionable")) is bool:
                        match["actionable"] = detector["actionable"]
                    if _safe_uint(detector.get("src_seq")):
                        match["src_seq"] = detector["src_seq"]
                    matches.append(match)
        except FileNotFoundError as exc:
            raise ValueError("기록을 찾을 수 없음") from exc
        return {"recording_id": identity, "matches": matches,
                "next_offset": max(position, offset) if position < index.rows or not index.complete else None,
                "scanned": position - first, "skipped": skipped, "total": index.rows if index.complete else None,
                "indexing": budget <= 0 and position == first and (position < index.rows or not index.complete),
                "complete": metadata.get("complete") is True}

    def _cached_index(self, identity, stream):
        """Reuse sparse checkpoints until an external repair changes the file."""
        stat = os.fstat(stream.fileno())
        signature = (stat.st_dev, stat.st_ino, stat.st_size, stat.st_mtime_ns)
        cached = self._indexes.get(identity)
        if cached is None or cached.signature != signature:
            cached = self._indexes[identity] = _Index(signature)
        self._indexes.move_to_end(identity)
        while len(self._indexes) > 8:
            self._indexes.popitem(last=False)
        return cached

    def _index(self, identity, stream):
        index = self._cached_index(identity, stream)
        index.extend(stream)
        return index

    close = stop
