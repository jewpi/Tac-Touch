"""Bounded diagnostic intent snapshots; no measurements or command replay.

One runtime owns this file. The service must serialize read/modify/save and
stop transmission after *any* save error, including a directory fsync failure
after replacement: persistence may already have happened in that window.
"""

from __future__ import annotations

import hashlib
import hmac
import json
import os
from pathlib import Path
import tempfile


MAX_BYTES = 8 * 1024 * 1024
MAX_JOBS = 4096
MAX_REQUESTS = 16384


def _canonical(value):
    return json.dumps(value, ensure_ascii=False, allow_nan=False, sort_keys=True,
                      separators=(",", ":")).encode("utf-8")


def _object(pairs):
    value = {}
    for name, item in pairs:
        if name in value:
            raise ValueError("duplicate diagnostic JSON key")
        value[name] = item
    return value


def _constant(_):
    raise ValueError("non-finite diagnostic JSON number")


def _fsync_directory(path):
    directory = os.open(path, os.O_RDONLY | getattr(os, "O_DIRECTORY", 0))
    try:
        os.fsync(directory)
    finally:
        os.close(directory)


def _durable_parent(path):
    """Create from an existing directory, syncing each new child's entry.

    Existing parent symlinks to directories follow the filesystem's normal
    path semantics. A dangling symlink or non-directory ancestor fails closed.
    The data directory is private to the runtime; concurrent path replacement
    by another process is outside this single-owner store contract.
    """
    missing = []
    ancestor = path
    while not ancestor.exists():
        missing.append(ancestor)
        ancestor = ancestor.parent
    if not ancestor.is_dir():
        raise NotADirectoryError("diagnostic intent parent is not a directory")
    for directory in reversed(missing):
        directory.mkdir(exist_ok=True)
        # The new directory may contain an intent later, so its own entry must
        # already survive a crash before the first writer submission is allowed.
        _fsync_directory(directory.parent)


def _text(value, name):
    if not isinstance(value, str) or not 1 <= len(value) <= 128:
        raise ValueError(f"invalid diagnostic {name}")


def _owner(value):
    if not isinstance(value, list) or len(value) != 2:
        raise ValueError("invalid diagnostic owner")
    _text(value[0], "caller")
    if value[1] is not None:
        _text(value[1], "run")


def validate_snapshot(value):
    """Validate identity/index integrity while allowing service-owned fields."""
    if (not isinstance(value, dict) or set(value) != {"version", "jobs", "requests"}
            or type(value["version"]) is not int or value["version"] != 1):
        raise ValueError("unsupported diagnostic snapshot")
    jobs, requests = value["jobs"], value["requests"]
    if not isinstance(jobs, dict) or not isinstance(requests, dict):
        raise ValueError("invalid diagnostic maps")
    if len(jobs) > MAX_JOBS or len(requests) > MAX_REQUESTS:
        raise ValueError("diagnostic intent capacity exhausted; IDs cannot be evicted")
    for job_id, job in jobs.items():
        _text(job_id, "job id")
        if not isinstance(job, dict) or job.get("id") != job_id:
            raise ValueError("diagnostic job identity mismatch")
        _owner(job.get("owner"))
        _text(job.get("req_id"), "request id")
        if not isinstance(job.get("request"), dict):
            raise ValueError("invalid normalized diagnostic request")
    for req_id, request in requests.items():
        _text(req_id, "request id")
        if (not isinstance(request, dict)
                or set(request) != {"owner", "request", "job_id"}
                or not isinstance(request["request"], dict)):
            raise ValueError("invalid diagnostic request index")
        _owner(request["owner"])
        job_id = request["job_id"]
        if not isinstance(job_id, str) or job_id not in jobs:
            raise ValueError("diagnostic request refers to missing job")
        if request["owner"] != jobs[job_id]["owner"]:
            raise ValueError("diagnostic request owner mismatch")
    for job_id, job in jobs.items():
        initial = requests.get(job["req_id"])
        if (initial is None or initial["job_id"] != job_id
                or initial["request"] != job["request"]):
            raise ValueError("diagnostic job is missing its initial request")
    return value


class DiagnosticStore:
    def __init__(self, path):
        self.path = Path(path)
        self._seen = False

    def load(self):
        try:
            with self.path.open("rb") as stream:
                raw = stream.read(MAX_BYTES + 1)
        except FileNotFoundError:
            if self._seen:
                raise ValueError("diagnostic intent disappeared; recovery required")
            return {"version": 1, "jobs": {}, "requests": {}}
        self._seen = True
        if len(raw) > MAX_BYTES:
            raise ValueError("diagnostic intent exceeds size bound")
        wrapper = json.loads(raw.decode("utf-8"), object_pairs_hook=_object,
                             parse_constant=_constant)
        if (not isinstance(wrapper, dict) or set(wrapper) != {"sha256", "snapshot"}
                or not isinstance(wrapper["sha256"], str)
                or len(wrapper["sha256"]) != 64
                or any(c not in "0123456789abcdef" for c in wrapper["sha256"])):
            raise ValueError("invalid diagnostic intent envelope")
        snapshot = validate_snapshot(wrapper["snapshot"])
        digest = hashlib.sha256(_canonical(snapshot)).hexdigest()
        if not hmac.compare_digest(wrapper["sha256"], digest):
            raise ValueError("diagnostic intent checksum mismatch")
        return snapshot

    def save(self, snapshot):
        if self._seen and not self.path.exists():
            raise ValueError("diagnostic intent disappeared; recovery required")
        validate_snapshot(snapshot)
        payload = _canonical(snapshot)
        raw = _canonical({"snapshot": snapshot,
                          "sha256": hashlib.sha256(payload).hexdigest()}) + b"\n"
        if len(raw) > MAX_BYTES:
            raise ValueError("diagnostic intent exceeds size bound")
        _durable_parent(self.path.parent)
        temporary = None
        try:
            fd, temporary = tempfile.mkstemp(prefix="." + self.path.name + ".",
                                              suffix=".tmp", dir=self.path.parent)
            with os.fdopen(fd, "wb") as stream:
                stream.write(raw)
                stream.flush()
                os.fsync(stream.fileno())
            os.replace(temporary, self.path)
            self._seen = True
            temporary = None
            # Atomic rename alone does not guarantee directory-entry durability.
            _fsync_directory(self.path.parent)
        finally:
            if temporary is not None:
                try:
                    os.unlink(temporary)
                except FileNotFoundError:
                    pass
