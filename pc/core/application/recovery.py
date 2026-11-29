"""Operator-confirmed equipment recovery, advanced by the normal application poll.

This cancels work and fences publication before requesting an arm recovery. It
never opens a gripper, initializes it, moves an arm to a pose or resumes a run.
"""
from __future__ import annotations

import copy
import re
import uuid

from . import grasp_observation as evidence

SOURCE = re.compile(r"(?:robot|gripper):[A-Za-z0-9_-]{1,64}")
MAX_JOBS = 64


class EquipmentRecovery:
    def __init__(self, runtime):
        self.runtime = runtime
        self.jobs = {}
        self.current = None

    @property
    def active(self):
        return self.current is not None and self.current["state"] == "running"

    @property
    def blocks_motion(self):
        return self.current is not None and self.current["state"] in ("running", "failed")

    def _now(self):
        return self.runtime.control.clock()

    @staticmethod
    def _body(body):
        if (not isinstance(body, dict)
                or set(body) != {"action", "command_id", "devices", "confirm_idle"}
                or body.get("action") != "start" or body.get("confirm_idle") is not True):
            raise ValueError("장비와 주변이 유휴 상태임을 확인한 뒤 복구를 요청하세요")
        command_id, devices = body["command_id"], body["devices"]
        if not isinstance(command_id, str) or not 1 <= len(command_id) <= 128:
            raise ValueError("복구 요청 식별자를 확인하세요")
        if (not isinstance(devices, dict) or set(devices) != {"robot", "gripper"}
                or any(not isinstance(source, str) or not SOURCE.fullmatch(source)
                       or not source.startswith(role + ":") for role, source in devices.items())):
            raise ValueError("복구할 로봇암과 그리퍼 출처를 지정하세요")
        return command_id, dict(devices)

    def approval_binding(self, body):
        _, devices = self._body(body)
        if self.runtime.mode not in ("live", "mock"):
            raise ValueError("기록 재생 중에는 장비를 복구할 수 없습니다")
        key = devices["gripper"].removeprefix("gripper:")
        state = self.runtime.control.status(key)
        if self.runtime.mode == "mock":
            return {"context": "mock", "devices": devices, "generation": state["generation"]}
        arm = self.runtime.ros.arm_recovery_binding()
        config = self.runtime.ros.snapshot().get("config") or {}
        candidates = [item for item in getattr(self.runtime, "workspace", {}).get("mechanisms", [])
                      if item.get("model", "").replace(" ", "").lower() == "nova2"]
        aliases = {"robot:" + str(value) for item in candidates
                   for value in (item.get("id"), item.get("name")) if value} if len(candidates) == 1 else set()
        if devices["robot"] not in aliases | {"robot:" + str(config.get("arm_id"))}:
            raise ValueError("설정된 Nova2 로봇암을 복구 대상으로 선택하세요")
        if devices["gripper"] != "gripper:" + str((config.get("gripper_control") or {}).get("device_key")):
            raise ValueError("설정된 그리퍼를 복구 대상으로 선택하세요")
        return {"context": "live", "devices": devices, "arm": arm,
                "gripper": self.runtime.ros.gripper_control_binding(), "generation": state["generation"]}

    def snapshot(self, caller=None):
        job = self.current
        if job is None:
            return {"job_id": None, "command_id": None, "state": "idle", "phase": "idle",
                    "detail": "", "devices": {}, "actions": [], "robot_mode": None, "error": None}
        if caller is not None and not all(caller.allows(source) for source in job["devices"].values()):
            raise ValueError("허용 범위 밖의 장비 복구 상태입니다")
        fields = ("job_id", "command_id", "state", "phase", "detail", "devices", "actions", "robot_mode", "error")
        return copy.deepcopy({name: job[name] for name in fields})

    def handle(self, body, reply, caller):
        try:
            action = body.get("action") if isinstance(body, dict) else None
            if action == "status" and set(body) == {"action"}:
                if "observe" not in caller.grants:
                    raise ValueError("장비 상태 조회 권한이 필요합니다")
                return reply("applied", "", self.snapshot(caller))
            if "drive" not in caller.grants or caller.run_id is not None:
                raise ValueError("장비 복구는 운전 권한이 있는 운영자만 요청할 수 있습니다")
            if getattr(self.runtime, "_closing", False):
                raise ValueError("앱 종료 중에는 장비 복구를 시작할 수 없습니다")
            with self.runtime._lock, self.runtime.scenarios._lock:
                self._start(body, reply, caller)
        except (ValueError, TypeError, KeyError) as exc:
            reply("rejected", str(exc))

    def _start(self, body, reply, caller):
        command_id, devices = self._body(body)
        if not all(caller.allows(source) for source in devices.values()):
            raise ValueError("허용 범위 밖의 장비입니다")
        prior = self.jobs.get(command_id)
        if prior is not None:
            if prior["owner"] != caller.caller_id or prior["devices"] != devices:
                raise ValueError("같은 복구 식별자의 대상 또는 운영자가 다릅니다")
            if prior["state"] == "running":
                if len(prior["replies"]) >= 16:
                    raise ValueError("복구 진행 상태를 조회하세요")
                prior["replies"].append(reply)
                return reply("accepted", "복구 진행 중", self.snapshot(caller))
            result = {name: copy.deepcopy(prior[name]) for name in self.snapshot()}
            return reply("applied" if prior["state"] == "succeeded" else "rejected", prior["detail"], result)
        if self.active:
            raise ValueError("장비 복구가 진행 중입니다")
        if len(self.jobs) >= MAX_JOBS:
            raise ValueError("복구 이력 한도에 도달했습니다. 앱을 다시 시작하세요")
        binding = self.approval_binding(body)
        manager = self.runtime.scenarios
        config = (self.runtime.ros.snapshot().get("config") or {}) if self.runtime.mode == "live" else {}
        candidates = [item for item in getattr(self.runtime, "workspace", {}).get("mechanisms", [])
                      if item.get("model", "").replace(" ", "").lower() == "nova2"]
        aliases = {"robot:" + str(value) for item in candidates
                   for value in (item.get("id"), item.get("name")) if value} if len(candidates) == 1 else set()
        selected = set(devices.values()) | aliases
        if config.get("arm_id"):
            selected.add("robot:" + str(config["arm_id"]))
        def same_arm(run):
            route = getattr(run, "arm_binding", None) or {}
            frozen = binding.get("arm") or {}
            return bool(route.get("namespace") and route.get("namespace") == frozen.get("route", {}).get("namespace")
                        and route.get("config_revision") == frozen.get("config_revision"))
        runs = [run for run in manager._runs.values()
                if (selected.intersection(run.resources) or same_arm(run))
                and any(value != "released" for value in run.resources.values())]
        for run in runs:
            if (not all(caller.allows(source) for source in run.resources)
                    or run.devices.get("gripper", devices["gripper"]) != devices["gripper"]):
                raise ValueError("연결된 다른 장비 작업의 복구 범위를 먼저 확인하세요")
        now = self._now()
        job = {"job_id": "recovery-" + uuid.uuid4().hex, "command_id": command_id,
               "state": "running", "phase": "stopping", "detail": "시나리오·보정 중지 및 이전 명령 차단 확인 중",
               "devices": devices, "actions": [], "robot_mode": None, "error": None,
               "owner": caller.caller_id, "binding": binding, "runs": runs, "replies": [reply],
               "started": now, "deadline": now + 45, "stage": "stopping", "history": []}
        self.current = self.jobs[command_id] = job
        try:
            for run in runs:
                if run.state not in ("succeeded", "failed", "cancelled", "attention_required"):
                    manager._begin_stop(run, "user")
            key = devices["gripper"].removeprefix("gripper:")
            unfinished = any(run.state in ("starting", "ready", "running", "stopping") for run in runs)
            owner = self.runtime.control.status(key).get("command_actor")
            if not unfinished or owner and not owner.startswith("scenario:"):
                generation = self.runtime.control.begin_equipment_recovery(key)
            else:
                generation = None
            # Normal run finalization can itself invalidate a generation. Fence
            # once more only after its bookkeeping and child exit have settled.
            job["generation"] = None if unfinished else generation
            self._emit()
            reply("accepted", job["detail"], self.snapshot())
        except Exception as exc:
            self._finish(False, str(exc))

    def _emit(self):
        self.runtime.emit("control/recovery", "core", self.snapshot(), int(self._now() * 1_000_000), None)

    def _phase(self, phase, detail):
        if (self.current["phase"], self.current["detail"]) != (phase, detail):
            self.current.update(phase=phase, detail=detail)
            self._emit()

    def poll(self):
        if not self.active:
            return
        with self.runtime._lock, self.runtime.scenarios._lock:
            try:
                self._poll()
            except Exception as exc:
                self._finish(False, str(exc) or type(exc).__name__)

    def _poll(self):
        job, now = self.current, self._now()
        if job["stage"] == "cancelling":
            result = self.runtime.ros.arm_recovery_status(job["job_id"], job["binding"]["arm"])
            if result.get("worker_stopped") is True:
                job["arm_stopped"] = True
                self._finish(False, job["cancel_reason"])
            return
        key = job["devices"]["gripper"].removeprefix("gripper:")
        if now >= job["deadline"]:
            raise ValueError("장비 복구 확인 시간이 초과됐습니다. 연결과 장비 상태를 확인하세요")
        if job["generation"] is not None and self.runtime.control.status(key)["generation"] != job["generation"]:
            raise ValueError("복구 중 그리퍼 제어 세대가 바뀌었습니다")
        if self.runtime.mode == "live":
            if (self.runtime.ros.arm_recovery_binding() != job["binding"]["arm"]
                    or self.runtime.ros.gripper_control_binding() != job["binding"]["gripper"]):
                raise ValueError("복구 중 ROS 연결 대상이 바뀌었습니다")
            reading = evidence.normalize(key, self.runtime.ros.observe_control(key))
            history = job["history"]
            if reading is not None and (not history or evidence.newer(history[-1], reading)):
                job["history"] = (history + [reading])[-8:]
        if job["stage"] == "stopping":
            if any(not run.child_exited or run.state in ("starting", "ready", "running", "stopping")
                   for run in job["runs"]):
                return
            if job["generation"] is None:
                job["generation"] = self.runtime.control.begin_equipment_recovery(key)
            if not self.runtime.control.recovery_fence_complete(key, job["generation"]):
                return
            job["fenced_at"] = now
            if self.runtime.mode == "mock":
                job.update(actions=["mock_stop", "mock_state_check"], robot_mode=5,
                           arm_evidence={"requested": True, "acknowledged": True, "observed_stopped": True,
                                         "observation_ref": "mock-recovery-stop", "error": None},
                           arm_completed=now, stage="gripper")
            else:
                job.update(stage="arm", arm_started=True, arm_stopped=False)
                self.runtime.ros.start_arm_recovery(job["job_id"], job["binding"]["arm"])
                self._phase("checking_arm", "로봇암 정지·알람·전원·활성 상태 확인 중")
        if job["stage"] == "arm":
            result = self.runtime.ros.arm_recovery_status(job["job_id"], job["binding"]["arm"])
            job.update(actions=list(result.get("actions", [])), robot_mode=result.get("robot_mode"))
            if result.get("worker_stopped") is True:
                job["arm_stopped"] = True
            if result.get("state") == "failed":
                raise ValueError(result.get("detail") or "로봇암 복구에 실패했습니다")
            self._phase(result.get("phase", "checking_arm"), result.get("detail") or "로봇암 복구 상태 확인 중")
            if result.get("state") != "succeeded" or result.get("worker_stopped") is not True:
                if result.get("state") == "succeeded":
                    self._phase("finishing_arm", "로봇암 복구 작업 정리 확인 중")
                return
            arm = result.get("stop_evidence") or {}
            if result.get("robot_mode") != 5 or arm.get("observed_stopped") is not True:
                raise ValueError("로봇암의 활성·정지 상태를 확인하지 못했습니다")
            job.update(arm_evidence=copy.deepcopy(arm), arm_completed=now, stage="gripper")
        if job["stage"] == "gripper":
            self._phase("checking_gripper", "그리퍼 초기화·정지 상태 확인 중")
            ready = self.runtime.mode == "mock" or (
                evidence.stopped(job["history"], now, job["fenced_at"])
                and all(obs["init_state"] == 1 and obs["grip_state"] in (1, 2, 3) for obs in job["history"][-2:]))
            if not ready:
                if now - job["arm_completed"] > 2:
                    raise ValueError("그리퍼의 최신 초기화·정지 상태가 없습니다. 드라이버와 그리퍼 상태를 확인하세요")
                return
            self._release(job, key)
            self._finish(True, "암·그리퍼 복구 완료 · 예약 해제 · 시나리오는 자동 재개하지 않습니다")

    def _release(self, job, key):
        manager = self.runtime.scenarios
        for run in job["runs"]:
            if not run.child_exited or any(manager._held.get(source) != run.run_id
                                           for source, state in run.resources.items() if state != "released"):
                raise ValueError("시나리오 종료 또는 장비 예약 상태가 바뀌었습니다")
        state = self.runtime.control.status(key)
        reservation = state["reserved_by"]
        if reservation is not None and reservation not in {"scenario:" + run.run_id for run in job["runs"]}:
            raise ValueError("다른 실행의 그리퍼 예약은 해제할 수 없습니다")
        self.runtime.control.finish_equipment_recovery(key, job["generation"], expected_reservation=reservation,
                                                      observed_stopped=self.runtime.mode == "live")
        for run in job["runs"]:
            for source in run.resources:
                if manager._held.get(source) == run.run_id:
                    del manager._held[source]
                run.resources[source] = "released"
            run.arm_evidence = copy.deepcopy(job["arm_evidence"])
            run.state, run.recovered_by = "failed", job["owner"]
            manager.handover.runs.pop(run.run_id, None)
            manager.handover.ending.pop(run.run_id, None)
            manager.handover.grasps.pop(run.devices.get("gripper"), None)

    def _finish(self, success, detail):
        job = self.current
        if not success and job.get("arm_started") and not job.get("arm_stopped"):
            if job["stage"] != "cancelling":
                job.update(stage="cancelling", cancel_reason=detail)
                try:
                    self.runtime.ros.cancel_arm_recovery(job["job_id"], job["binding"]["arm"])
                    stopped = self.runtime.ros.arm_recovery_status(job["job_id"], job["binding"]["arm"])
                    if stopped.get("worker_stopped") is True:
                        job["arm_stopped"] = True
                        return self._finish(False, detail)
                except Exception:
                    pass  # Keep the drive gate closed until cancellation is confirmed.
            self._phase("cancelling", "복구 중단 확인 중 · " + job["cancel_reason"])
            return
        job.update(state="succeeded" if success else "failed", phase="completed" if success else "failed",
                   detail=detail, error=None if success else detail)
        callbacks, job["replies"] = job["replies"], []
        self._emit()
        for reply in callbacks:
            reply("applied" if success else "rejected", detail, self.snapshot())

    def close(self):
        if self.active:
            self._finish(False, "앱 종료로 장비 복구를 중단했습니다")

    def finish_close(self):
        """Called only after RosService.close has stopped its recovery workers."""
        if self.active:
            self.current["arm_stopped"] = True
            self._finish(False, "앱 종료로 장비 복구를 중단했습니다")
