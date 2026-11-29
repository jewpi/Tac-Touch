"""Durable Motion FULL request ownership, result observation and recovery."""

from __future__ import annotations

from copy import deepcopy
from pathlib import Path
import re
import threading
import uuid

from . import diagnostic_store


_ACTIVE = {"pending", "running", "awaiting_sample"}
_STATES = _ACTIVE | {"complete", "no_channels", "failed", "unknown", "rejected"}
_JOB_ID = re.compile(r"[0-9a-f]{32}")
_VERDICTS = {"pass", "fail", "not_tested"}
_TERMINAL = {"result", "committed", "incomplete", *_VERDICTS}
_FAILURE_RESULTS = {"timeout", "bus_error", "disconnected", "transport_error"}


def _identified(value):
    return isinstance(value, str) and 1 <= len(value) <= 512


def _requires_recovery(job):
    return job["state"] in {"unknown", "failed"} or job["state"] == "rejected" and job["reason"] == "incomplete"


def _validate_job(job):
    request = job["request"]
    required = {"id", "req_id", "owner", "request", "port", "state", "channels", "fields", "reason"}
    optional = {"physical_id", "connection_id", "recovery_connection_id", "created_order"}
    if (not required <= job.keys() <= required | optional
            or not _JOB_ID.fullmatch(job["id"]) or set(request) != {"source"}
            or not isinstance(request["source"], str) or not request["source"].startswith("sensor:")
            or not isinstance(job["port"], str) or not job["port"] or job["state"] not in _STATES
            or not isinstance(job["channels"], list) or len(job["channels"]) > 8
            or not isinstance(job["fields"], dict)
            or job["reason"] is not None and not isinstance(job["reason"], str)):
        raise ValueError("invalid Motion FULL intent")
    if "created_order" in job and (type(job["created_order"]) is not int or job["created_order"] < 1):
        raise ValueError("invalid Motion FULL job creation order")
    physical_id, connection_id = job.get("physical_id"), job.get("connection_id")
    if (("physical_id" in job or "connection_id" in job)
            and not (_identified(physical_id) and _identified(connection_id))):
        raise ValueError("invalid Motion FULL physical identity")
    if "recovery_connection_id" in job:
        recovery_id = job["recovery_connection_id"]
        if (not physical_id or not _identified(recovery_id) or recovery_id == connection_id
                or not _requires_recovery(job)):
            raise ValueError("invalid Motion FULL recovery evidence")
    channels = job["channels"]
    for channel in channels:
        if (not isinstance(channel, dict) or set(channel) != {"ch", "verdict"}
                or type(channel["ch"]) is not int or not 0 <= channel["ch"] <= 31
                or channel["verdict"] not in _VERDICTS):
            raise ValueError("invalid Motion FULL channel evidence")
    if len({channel["ch"] for channel in channels}) != len(channels):
        raise ValueError("duplicate Motion FULL channel evidence")
    state, fields = job["state"], job["fields"]
    if fields.keys() - (_TERMINAL | {"deadline_ms"}):
        raise ValueError("unexpected Motion FULL intent fields")
    if "deadline_ms" in fields and (type(fields["deadline_ms"]) is not int or fields["deadline_ms"] <= 0):
        raise ValueError("invalid Motion FULL intent deadline")
    if state in {"awaiting_sample", "complete", "no_channels", "failed"} or fields.keys() & _TERMINAL:
        if (not _TERMINAL.issubset(fields)
                or fields["result"] not in _FAILURE_RESULTS | {"complete"}
                or any(type(fields[name]) is not int for name in _TERMINAL - {"result"})
                or any(fields[name] != sum(channel["verdict"] == name for channel in channels) for name in _VERDICTS)):
            raise ValueError("invalid Motion FULL terminal evidence")
        complete = fields["result"] == "complete"
        if (fields["committed"], fields["incomplete"]) != (int(complete), int(not complete)):
            raise ValueError("inconsistent Motion FULL terminal evidence")
        if (state in {"awaiting_sample", "complete"} and (not complete or fields["pass"] == 0)
                or state == "no_channels" and (not complete or fields["pass"] != 0)
                or state == "failed" and complete):
            raise ValueError("inconsistent Motion FULL intent state")
    if state in {"unknown", "rejected"} and not job["reason"]:
        raise ValueError("missing Motion FULL intent reason")


class MotionFullJobs:
    """Single-owner job service. The caller enforces authorization and admission."""

    def __init__(self, data_dir, *, live=False):
        self._lock = threading.RLock()
        self._live = live
        filename = "motion-full-live-intents.json" if live else "motion-full-intents.json"
        self._store = diagnostic_store.DiagnosticStore(Path(data_dir) / filename)
        self._data = {"version": 1, "jobs": {}, "requests": {}}
        self._storage_failed = False
        self._created_order = 0
        try:
            snapshot = self._store.load()
            for job in snapshot["jobs"].values():
                _validate_job(job)
                if live and "physical_id" not in job:
                    raise ValueError("live Motion FULL intent has no physical identity")
            self._data = snapshot
            self._created_order = max((job.get("created_order", 0) for job in snapshot["jobs"].values()), default=0)
            unfinished = [job for job in self._data["jobs"].values() if job["state"] in _ACTIVE]
            for job in unfinished:
                job.update(state="unknown", reason="backend_restarted")
            if unfinished:
                self._save()
        except (OSError, ValueError, TypeError, KeyError):
            self._storage_failed = True

    def _save(self, changed=None):
        try:
            self._store.save(self._data)
        except (OSError, ValueError, TypeError) as exc:
            self._storage_failed = True
            for job in self._data["jobs"].values():
                if job is changed or job["state"] in _ACTIVE:
                    job.update(state="unknown", reason="intent_storage_failure")
            raise OSError("Motion FULL intent storage unavailable") from exc

    @staticmethod
    def _view(job):
        view = {"job_id": job["id"], "source": job["request"]["source"], "state": job["state"],
                "channels": deepcopy(job["channels"]), "recovered": "recovery_connection_id" in job, **job["fields"]}
        if job["reason"] is not None:
            view["reason"] = job["reason"]
        return view

    @staticmethod
    def _matches(job, sources, physical_ids, ports):
        physical_id = job.get("physical_id")
        return (job["request"]["source"] in sources or job["port"] in ports
                or physical_id is not None and physical_id in physical_ids)

    @staticmethod
    def _protected(job):
        return "recovery_connection_id" not in job and _requires_recovery(job)

    @property
    def storage_failed(self):
        with self._lock:
            return self._storage_failed

    def _scoped_jobs(self, sources, physical_ids, ports, all_devices=False):
        return (job for job in self._data["jobs"].values()
                if all_devices or self._matches(job, sources, physical_ids, ports))

    def interlocked(self, *, sources=(), physical_ids=(), ports=(), all_devices=False):
        with self._lock:
            return self._storage_failed or any(
                job["state"] in _ACTIVE or self._protected(job)
                for job in self._scoped_jobs(sources, physical_ids, ports, all_devices))

    def active(self, *, sources=(), physical_ids=(), ports=(), all_devices=False):
        with self._lock:
            return any(job["state"] in _ACTIVE
                       for job in self._scoped_jobs(sources, physical_ids, ports, all_devices))

    def blocks_input(self, source, port, *, physical_id=None):
        with self._lock:
            return self._storage_failed or any(
                self._protected(job) for job in self._scoped_jobs((source,), (physical_id,), (port,)))

    def allows_reconnect(self, source, port, physical_id):
        with self._lock:
            return not self._storage_failed and all(
                job["state"] not in _ACTIVE
                and (not self._protected(job) or _identified(physical_id) and job.get("physical_id") == physical_id)
                for job in self._scoped_jobs((source,), (physical_id,), (port,)))

    def protected_sources(self, physical_id):
        if not _identified(physical_id):
            return ()
        with self._lock:
            return tuple(sorted({job["request"]["source"] for job in self._scoped_jobs((), (physical_id,), ())
                                 if job["state"] in _ACTIVE or self._protected(job)}))

    def repeat(self, request_id, owner, source):
        if (not all(isinstance(value, str) and 1 <= len(value) <= 128
                    for value in (request_id, owner, source)) or not source.startswith("sensor:")):
            raise ValueError("invalid Motion FULL request identity")
        with self._lock:
            previous = self._data["requests"].get(request_id)
            if previous is None:
                return None
            if previous["owner"] != [owner, None] or previous["request"] != {"source": source}:
                raise ValueError("Motion FULL request identity conflict")
            return self._view(self._data["jobs"][previous["job_id"]])

    def check_start(self, source, connection, *, physical_id=None, connection_id=None):
        """Validate the current job/transport admission without creating an intent."""
        with self._lock:
            if self._storage_failed:
                raise OSError("Motion FULL intent storage unavailable")
            if ((self._live or physical_id is not None or connection_id is not None)
                    and not (_identified(physical_id) and _identified(connection_id))):
                raise ValueError("Motion FULL requires trusted physical and connection identity")
            port = getattr(connection, "port", None)
            if self.interlocked(sources=(source,), physical_ids=(physical_id,), ports=(port,)):
                raise ValueError("Motion FULL is active or requires recovery")
            if not isinstance(port, str) or not port or not getattr(connection, "full_ready", False):
                raise ValueError("Motion FULL requires an eligible connection")
            if (len(self._data["jobs"]) >= diagnostic_store.MAX_JOBS
                    or len(self._data["requests"]) >= diagnostic_store.MAX_REQUESTS):
                raise ValueError("Motion FULL intent capacity exhausted")
            return port

    def start(self, request_id, owner, source, connection, *, physical_id=None, connection_id=None):
        with self._lock:
            previous = self.repeat(request_id, owner, source)
            if previous is not None:
                return previous
            port = self.check_start(source, connection, physical_id=physical_id, connection_id=connection_id)
            jobs, requests = self._data["jobs"], self._data["requests"]
            owner_key, request = [owner, None], {"source": source}
            job_id = uuid.uuid4().hex
            if job_id in jobs:
                raise ValueError("duplicate Motion FULL job identity")
            self._created_order += 1
            job = {"id": job_id, "req_id": request_id, "owner": owner_key, "request": request, "port": port,
                   "state": "pending", "channels": [], "fields": {}, "reason": None,
                   "created_order": self._created_order}
            if physical_id is not None:
                job.update(physical_id=physical_id, connection_id=connection_id)
            jobs[job_id] = job
            requests[request_id] = {"owner": owner_key, "request": request, "job_id": job_id}
            self._save(job)  # A saved pending job may have reached the wire, even after a crash.
            try:
                connection.request_full(job_id)
            except ValueError as exc:
                # MotionConnection validation rejects before writer submission.
                job.update(state="rejected", reason=str(exc) or "dispatch_rejected")
                self._save(job)
                raise
            except (OSError, RuntimeError):
                job.update(state="unknown", reason="dispatch_uncertain")
                try:
                    self._save(job)
                except OSError:
                    pass  # The original intent and in-memory protection remain.
            return self._view(job)

    def latest(self, owner, source, *, physical_id=None, allows_source=None):
        with self._lock:
            jobs = [job for job in self._scoped_jobs((source,), (physical_id,), ())
                    if job["owner"] == [owner, None]
                    and (physical_id is None or job.get("physical_id") in (None, physical_id))
                    and (allows_source is None or allows_source(job["request"]["source"]))]
            current = [job for job in jobs if job["state"] in _ACTIVE or self._protected(job)]
            candidates = current or jobs
            if len(candidates) == 1:
                return self._view(candidates[0])
            # Older snapshots were saved in UUID order and cannot prove recency.
            newest = max(candidates, key=lambda job: job.get("created_order", 0), default=None)
            return self._view(newest) if newest is not None and "created_order" in newest else None

    def status(self, owner, source, job_id):
        if not isinstance(job_id, str):
            raise ValueError("Motion FULL job not found")
        with self._lock:
            job = self._data["jobs"].get(job_id)
            if not job or job["owner"] != [owner, None] or job["request"]["source"] != source:
                raise ValueError("Motion FULL job not found")
            return self._view(job)

    @staticmethod
    def _allows_recovery(job, owner, alternate_owner, allows_source):
        return ((job["owner"] == [owner, None]
                 or alternate_owner is not None and job["owner"] == [alternate_owner, None])
                and (allows_source is None or allows_source(job["request"]["source"])))

    def _recovery_conflicts(self, job, source):
        related = self._scoped_jobs((source, job["request"]["source"]), (job["physical_id"],), (job["port"],))
        return any(other is not job and (other["state"] in _ACTIVE or self._protected(other))
                   for other in related)

    def _check_recovery(self, job, source, physical_id, connection_id):
        if (not _identified(physical_id) or not _identified(connection_id)
                or job.get("physical_id") != physical_id or job.get("connection_id") == connection_id):
            raise ValueError("Motion FULL recovery requires the same device on a new connection")
        if self._recovery_conflicts(job, source):
            raise ValueError("Motion FULL recovery cannot overlap another protected job")
        repeated = job.get("recovery_connection_id") == connection_id
        if not repeated and not self._protected(job):
            raise ValueError("Motion FULL job has no unresolved protection")
        return repeated

    def recovery_hint(self, owner, source, *, physical_id=None, connection_id=None, alternate_owner=None,
                      allows_source=None):
        """Return the minimum information needed to reconnect and confirm recovery."""
        with self._lock:
            if self._storage_failed:
                return None
            candidates = [job for job in self._scoped_jobs((source,), (physical_id,), ())
                          if self._protected(job)]
            if len(candidates) != 1:
                return None
            job, = candidates
            if (not _identified(job.get("physical_id"))
                    or physical_id is not None and job["physical_id"] != physical_id
                    or not self._allows_recovery(job, owner, alternate_owner, allows_source)
                    or self._recovery_conflicts(job, source)):
                return None
            ready = _identified(physical_id) and _identified(connection_id) and job["connection_id"] != connection_id
            return {"job_id": job["id"], "ready": ready}

    def recover(self, owner, source, job_id, *, physical_id, connection_id, power_cycle_confirmed,
                link_ready=None, confirm_link=None, on_recovered=None, alternate_owner=None, allows_source=None):
        """Release stored protection after the runtime verifies a new open v1 link."""
        if power_cycle_confirmed is not True:
            raise ValueError("Motion FULL recovery requires explicit power-cycle confirmation")
        if (not _identified(physical_id) or not _identified(connection_id)
                or not isinstance(source, str) or not source.startswith("sensor:") or not isinstance(job_id, str)):
            raise ValueError("Motion FULL recovery requires trusted identity")
        with self._lock:
            if self._storage_failed:
                raise OSError("Motion FULL intent storage unavailable")
            job = self._data["jobs"].get(job_id)
            if not job or not self._allows_recovery(job, owner, alternate_owner, allows_source):
                raise ValueError("Motion FULL job not found")
            repeated = self._check_recovery(job, source, physical_id, connection_id)
            if link_ready is not None and not link_ready():
                raise ValueError("Motion FULL recovery requires the current eligible connection")
            if not repeated:
                if confirm_link is not None and not confirm_link():
                    raise ValueError("Motion FULL recovery requires the current eligible connection")
                job["recovery_connection_id"] = connection_id
                try:
                    self._save()
                except OSError:
                    del job["recovery_connection_id"]
                    raise
                if on_recovered is not None:
                    on_recovered()
            if job["owner"] == [owner, None]:
                return self._view(job)
            return {"job_id": job_id, "recovered": True}

    def event(self, source, event):
        with self._lock:
            job = self._data["jobs"].get(event.request_id)
            if self._storage_failed or not job or job["request"]["source"] != source or job["state"] not in _ACTIVE:
                return
            state, kind = job["state"], event.kind
            if kind == "ack" and state == "pending":
                job["fields"]["deadline_ms"] = event.fields["deadline_ms"]
                job["state"] = "running"
                return
            if kind == "channel" and state == "running":
                job["channels"] = [{"ch": ch, "verdict": verdict} for ch, verdict in event.channels]
                return
            if kind == "terminal" and state == "running":
                job["fields"].update(event.fields)
                job["channels"] = [{"ch": ch, "verdict": verdict} for ch, verdict in event.channels]
                if event.fields["result"] != "complete":
                    job["state"] = "failed"
                else:
                    job["state"] = "awaiting_sample" if event.fields["pass"] else "no_channels"
            elif kind == "fresh" and state == "awaiting_sample":
                job["state"] = "complete"
            elif kind == "rejected" and state == "pending":
                job.update(state="rejected", reason=event.fields["reason"])
            elif kind == "error":
                job.update(state="unknown", reason=event.detail or "transport_uncertain")
            else:
                return
            try:
                self._save(job)
            except OSError:
                pass  # Keep polling the transport. _save retained protection.

    def link_lost(self, source):
        with self._lock:
            unfinished = [job for job in self._data["jobs"].values()
                          if job["request"]["source"] == source and job["state"] in _ACTIVE]
            for job in unfinished:
                job.update(state="unknown", reason="link_lost")
            if unfinished and not self._storage_failed:
                try:
                    self._save()
                except OSError:
                    pass
