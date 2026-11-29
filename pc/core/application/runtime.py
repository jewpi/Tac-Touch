"""Composition root for headless services; no dependency on an Electron window.

Sensor events are normalized and recorded before the gateway coalesces them.
Slow recording reads/close operations use one bounded command worker. Devices
and processing remain owned by the runtime when a GUI connection disappears.
"""

from __future__ import annotations

import copy
import json
import queue
import threading
import uuid
from concurrent.futures import ThreadPoolExecutor
from dataclasses import asdict
from pathlib import Path

from core.detection.config import DetectionConfig
from core.detection.detector import Detector
from core.detection.model import ControlMode, SensorFrame, layout_from_payload
from core.detection.validity import split_valid
from core.gateway.server import (DESKTOP_CALLER, DESKTOP_MCP_ADVANCED, DESKTOP_MCP_CALLER,
                                 DESKTOP_MCP_DIAGNOSTIC, DESKTOP_MCP_FIRMWARE, DESKTOP_MCP_OPERATE,
                                 Stamper)
from core.profiles import ProfileStore, validate_profile, validate_installation
from core.profiles.service import atomic_json, key
from core.recording import RecordingService
from core.ros2.service import RosService
from core.sensor.headers import SensorHeader
from core.sensor.line_reader import now_us
from core.sensor.ports import usb_physical_identity
from .devices import Devices
from .firmware_jobs import FirmwareJobs, has_usable_sample, same_port, usb_identity
from .firmware_upload import GIGA_BOARD, FirmwareImage, FirmwareUploadError, FirmwareUploader
from .motion_full_jobs import MotionFullJobs
from .workspace import correction_assignment, validate_workspace


class ApplicationRuntime:
    def __init__(self, publish, forget=lambda topic, source=None: None, *, data_dir: Path,
                 session: str | None = None, mode="live", gripper_adapter=None, launcher=None,
                 recording_queue_size=4096, execution=None, allow_mcp_ros=False,
                 mock_full_enabled=False, firmware_uploader=None, firmware_prepare=None,
                 firmware_clock=None, **device_options):
        if mode not in ("live", "replay", "mock"):
            raise ValueError("mode must be live, replay or mock")
        if mock_full_enabled and mode != "mock":
            raise ValueError("FULL requests can only be enabled in mock mode")
        self.mode = mode
        self.allow_mcp_ros = allow_mcp_ros is True
        self.session = session or "s-" + uuid.uuid4().hex
        self._publish, self._forget = publish, forget
        self._stamp = Stamper(mode)
        self._lock = threading.RLock()
        self._owner_thread = threading.get_ident()
        self._pending_events = queue.Queue(maxsize=4096)
        self._event_overflow = False
        self._closing = False
        self._links: dict[str, dict] = {}
        self._formats: dict[str, str] = {}
        self._generations: dict[str, int] = {}
        self._source_sequences: dict[str, tuple[int, int | None]] = {}
        self._last_frame_us: dict[str, int] = {}
        self._valid_channels: dict[str, set[int]] = {}
        self._excluded_channels: dict[str, set[int]] = {}
        self._valid_after_us: dict[str, int] = {}
        self._control_sources: dict[str, str] = {}
        self._detectors: dict[str, Detector] = {}
        self.data_dir = Path(data_dir)
        self.profiles = ProfileStore(self.data_dir)
        path = self.data_dir / "workspace.json"
        self.workspace = validate_workspace(json.loads(path.read_text(encoding="utf-8"))) if path.exists() else {"mechanisms": [], "groups": []}
        self.recording = RecordingService(self.data_dir, recording_queue_size)
        self._record_worker = ThreadPoolExecutor(max_workers=1, thread_name_prefix="record-requests")
        self._record_pending = threading.BoundedSemaphore(8)
        self._record_reader = ThreadPoolExecutor(max_workers=1, thread_name_prefix="record-reads")
        self._record_reads_pending = threading.BoundedSemaphore(8)
        self._record_signature = None
        self._record_starting = False
        self._scenario_record_starts = []
        self._scenario_record_ends = {}
        self._scenario_record_barrier = 0
        self.config = DetectionConfig()
        self.devices = Devices(self.emit, self.forget, on_motion=self._motion_sample,
                               on_fault=self._sensor_fault, on_full=self._motion_full_event,
                               mock_full_enabled=mock_full_enabled, live_full_enabled=mode == "live",
                               **device_options)
        self.motion_full_jobs = (MotionFullJobs(self.data_dir, live=mode == "live")
                                 if mock_full_enabled or mode == "live" else None)
        self._full_storage_reported = False
        uploader = firmware_uploader if firmware_uploader is not None else FirmwareUploader.from_environment()
        firmware_options = {}
        if firmware_prepare is not None:
            firmware_options["prepare"] = firmware_prepare
        if firmware_clock is not None:
            firmware_options["clock"] = firmware_clock
        self.firmware = FirmwareJobs(uploader, self.devices.available_ports, **firmware_options)
        self._firmware_device_ids = {}
        self._display_layout_images: dict[str, tuple[FirmwareImage, SensorHeader | None, str | None]] = {}
        self.ros = RosService(self.data_dir, self.emit, mode, sensor_ports=self._sensor_ports)
        self._control_authorizations = set()
        self._ros_control_binding = self._ros_control_key = None
        from core.control import ControlService
        from .execution import ApplicationRuns
        self.control = ControlService(self.emit, adapter=gripper_adapter, context=mode, source_ready=self.source_ready,
                                      live_authorizer=lambda actor, key: (actor, key) in self._control_authorizations)
        execution_options = dict(execution or {})
        if self.ros.snapshot(include_config=False)["phase"] != "disabled":
            # Use the ROS state query as handover evidence when live ROS is available.
            execution_options.setdefault("gripper_observer", self.ros.observe_control)
        self.scenarios = ApplicationRuns(self, **execution_options)
        from .recovery import EquipmentRecovery
        self.recovery = EquipmentRecovery(self)
        self._rebuild_detectors()

    def start(self) -> None:
        self.emit("app/state", "core", self.snapshot(), now_us())
        self.emit("config/layout", "core", self._correction_layout(), now_us())
        self.emit("config/state", "core", asdict(self.config), now_us())
        self._record_state()

    def snapshot(self) -> dict:
        with self._lock:
            devices = [{"device_key": source.removeprefix("sensor:"), **copy.deepcopy(link),
                        "input_format": self._formats.get(source) or link.get("input_format"), "generation": self._generations.get(source, 0)}
                       for source, link in sorted(self._links.items())]
            return {"mode": self.mode, "devices": devices, "profiles": self.profiles.list(),
                    "installations": self.profiles.installations(), "workspace": copy.deepcopy(self.workspace),
                    "correction_inputs": self.correction_inputs(),
                    "recording": self.recording.state(), "recording_dir": str(self.recording.root.resolve()),
                    "config": asdict(self.config)}

    def handlers(self) -> dict:
        handlers = {**self.devices.handlers(),
                    "device/forget": self._forget_device,
                    "app/state": lambda body, reply: reply("applied", "", self.snapshot()),
                    "app/workspace": self._workspace_request, "profile/request": self._profile_request,
                    "config/request": self._config_request, "record/request": self._record_request}
        out = {kind: self._guard(handler, kind) for kind, handler in handlers.items()}
        out["diagnostic/request"] = self._diagnostic_request
        out["ros/request"] = self._ros_request
        for kind in ("firmware/options", "firmware/status", "firmware/upload", "firmware/view"):
            out[kind] = lambda body, reply, caller, k=kind: self._firmware_request(k, body, reply, caller)
        out.update(self.scenarios.handlers())
        out["control/recovery"] = self.recovery.handle
        for kind in ("control/request", "control/correction"):
            out[kind] = lambda body, reply, caller, k=kind: self._control_request(k, body, reply, caller)
        return out

    def _sensor_ports(self):
        return tuple(conn.port for conn in self.devices.connections.values()
                     if conn.port and conn.state != "disconnected") + self.firmware.reserved_ports()

    def scenario_live_binding(self, spec, devices):
        """Freeze the observed routes required by an installed managed template."""
        if self.mode != "live" or spec.scenario_id not in ("hold-arm-v1", "pick-place-1cycle-v1", "return-home-v1"):
            raise ValueError("Live execution requires an installed managed template")
        state = self.ros.snapshot()
        config = state.get("config") or {}
        route = state.get("arm_route")
        if (state.get("phase") != "connected" or config.get("arm_driver") != "nova2"
                or config.get("gripper_driver") != "ag95" or not route
                or state.get("arm", {}).get("state") != "receiving"):
            raise ValueError("Connect the configured Nova2 and wait for arm state and move/stop services")
        robot = devices.get("robot", "")
        candidates = [m for m in self.workspace["mechanisms"]
                      if m.get("model", "").replace(" ", "").lower() == "nova2"]
        names = {"robot:" + str(value) for m in candidates for value in (m.get("id"), m.get("name")) if value}
        configured_source = "robot:" + str(config.get("arm_id"))
        if len(candidates) != 1 or robot not in names | {configured_source}:
            raise ValueError("Choose the single configured Nova2 workspace arm for this run")
        binding = {"robot_source": robot, "namespace": route["namespace"],
                   "config_revision": state["config_revision"], "ros_config": copy.deepcopy(config),
                   "arm_route": copy.deepcopy(route)}
        gripper_binding = self.ros.gripper_control_binding()
        control = config.get("gripper_control") or {}
        if (devices.get("gripper") != "gripper:" + str(control.get("device_key"))
                or gripper_binding is None or not self.ros.gripper_control_state(gripper_binding)["available"]):
            raise ValueError("Select the connected AG95 and wait for fresh initialized feedback")
        return {**binding, "gripper_binding": list(gripper_binding)}

    def authorize_scenario(self, actor, key, enable=True):
        """Authorize only a live run's reserved gripper; never grant a general GUI identity."""
        identity = (actor, key)
        if not enable:
            self._control_authorizations.discard(identity)
            return
        run_id = actor.removeprefix("scenario:") if isinstance(actor, str) else ""
        run = self.scenarios._runs.get(run_id)
        state = self.control.status(key)
        binding = self.ros.gripper_control_binding()
        if (self.mode != "live" or not actor.startswith("scenario:") or run is None or run.context != "live"
                or run.devices.get("gripper") != "gripper:" + key or state.get("reserved_by") != actor
                or binding is None or not self.ros.gripper_control_state(binding)["available"]):
            raise ValueError("Live gripper permission requires the current run reservation and fresh ROS binding")
        self._control_authorizations.add(identity)

    def _remember_firmware_device(self, device_key, port):
        self._firmware_device_ids.pop(device_key, None)
        if not self.firmware.uploader.images:
            return
        try:
            for candidate in self.devices.available_ports():
                if same_port(port, candidate["path"]):
                    identity = usb_identity(candidate)
                    if identity[2] and identity[3]:
                        self._firmware_device_ids[device_key] = identity
                    break
        except (OSError, RuntimeError):
            # A discovery failure does not undo a working sensor connection.
            pass

    def _firmware_device_for_port(self, port):
        keys = self._firmware_device_keys(usb_identity(port))
        return keys[0] if len(keys) == 1 else None

    def _firmware_device_keys(self, identity):
        return [key for key, registered in self._firmware_device_ids.items() if registered == identity]

    def _firmware_source_physical_id(self, device_key):
        connection = self.devices.connections.get(device_key)
        physical_id = getattr(connection, "physical_id", None)
        registered = self._firmware_device_ids.get(device_key)
        if physical_id is not None or registered is None:
            return physical_id
        vid, pid, _, serial = registered
        return usb_physical_identity(vid, pid, serial)

    def _firmware_holds_source(self, source):
        if self.firmware.target is None:
            return False
        device_key = source.removeprefix("sensor:")
        return self.firmware.holds(device_key, physical_id=self._firmware_source_physical_id(device_key))

    def _registered_sensor_image(self, body):
        port = body.get("port")
        if self.mode != "live" or not isinstance(port, str):
            return None
        images = [image for image in self.firmware.uploader.images if image.expected_protocol is not None
                  and (image.display_layout is not None or image.expected_protocol.aliases)]
        if not images:
            return None
        try:
            ports = self.devices.available_ports()
        except (OSError, RuntimeError):
            return None  # Optional display metadata must not prevent the existing connection.
        candidates = [candidate for candidate in ports if same_port(port, candidate["path"])]
        if len(candidates) != 1:
            return None
        candidate = candidates[0]
        identity = usb_identity(candidate)
        if not identity[2] or not identity[3] or sum(usb_identity(p)[2] == identity[2] for p in ports) != 1:
            return None
        for image in images:
            if (image.matches_port(candidate)
                    and (image.input_format == "motion") == (body.get("input_format") == "motion")):
                return image, candidate, identity
        return None

    def _new_board_display_image(self, body, registered):
        device_key = body.get("device_key")
        if registered is None or not isinstance(device_key, str) or f"sensor:{device_key}" in self._links:
            return None
        image, candidate, identity = registered
        protocol = image.expected_protocol
        if image.display_layout is None or protocol is None:
            return None
        verified = self.firmware.verified_display_upload
        matches_upload = verified is not None and verified[0].image == image and verified[0].matches(candidate)
        if image.board == GIGA_BOARD and matches_upload and verified[0].device_key is None:
            # An explicit GUI or MCP connection can take over a verified, previously unregistered GIGA.
            return identity, (image, verified[1], self.firmware.latest["id"])
        if body.get("auto_layout") is not True:
            return None
        named_channels = {channel for _, channel in protocol.aliases}
        named_layout = bool(named_channels) and named_channels == set(protocol.channel_ids or ())
        if named_layout or (protocol.id == "motion_v1" and protocol.layout is not None):
            return identity, (image, None, None)
        if matches_upload:
            return identity, (image, verified[1], None)
        return None

    def _board_display_fields(self, source, payload):
        device_key = source.removeprefix("sensor:")
        registration = self._display_layout_images.get(device_key)
        if registration is None:
            verified = self.firmware.verified_display_upload
            if verified is None:
                return {}
            target, verified_header = verified
            job = self.firmware.latest
            if (target.image.board != GIGA_BOARD or target.device_key != device_key
                    or job["connection_generation"] != self._generations.get(source)
                    or self._links.get(source, {}).get("state") != "connected"):
                return {}
            registration = target.image, verified_header, job["id"]
        image, verified_header, job_id = registration
        if job_id is not None and (self._installation(source) or self._workspace_has_board_group(device_key)):
            if self._display_layout_images.pop(device_key, None) is None:
                self.firmware.verified_display_upload = None
            return {}
        connection = self.devices.connections.get(device_key)
        header = getattr(connection, "sensor_header", None)
        protocol, display_layout = image.expected_protocol, image.display_layout
        if (payload.get("source_profile") != image.input_format or protocol is None or display_layout is None
                or protocol.mismatch(header) or (verified_header is not None and header != verified_header)
                or not has_usable_sample(payload, image.input_format)):
            return {}
        fields = {"display_layout": display_layout.as_payload()}
        if job_id is not None:
            fields["display_layout_job_id"] = job_id
        return fields

    def _firmware_request(self, kind, body, reply, caller):
        mcp_read = caller is DESKTOP_MCP_CALLER and kind in ("firmware/options", "firmware/status")
        mcp_upload = caller is DESKTOP_MCP_FIRMWARE and kind == "firmware/upload"
        if caller is not DESKTOP_CALLER and not (mcp_read or mcp_upload):
            return reply("rejected", "펌웨어 업로드는 인증된 로컬 앱에서 사용할 수 있습니다.")
        fields = {"firmware/upload": {"port", "target_id"}, "firmware/view": {"id"}}.get(kind, set())
        if mcp_read and kind == "firmware/status" and "id" in body and isinstance(body["id"], str):
            fields = {"id"}
        if set(body) != fields:
            return reply("rejected", "펌웨어 요청 형식이 올바르지 않습니다.")
        with self._lock:
            if self._closing:
                return reply("rejected", "백엔드 종료 중")
            try:
                if kind == "firmware/status":
                    job = self.firmware.latest
                    if "id" in body and (job is None or job["id"] != body["id"]):
                        return reply("rejected", "The requested firmware job is no longer the latest result",
                                     {"code": "FIRMWARE_JOB_UNAVAILABLE"})
                    return reply("applied", "", copy.copy(job))
                if kind == "firmware/view":
                    return reply("applied", "", self._firmware_view(body["id"]))
                if kind == "firmware/options":
                    if self.mode != "live":
                        return reply("applied", "", {"options": [], "reason": "실시간 장치에만 펌웨어를 업로드할 수 있습니다."})
                    options = self.firmware.options(self._firmware_device_for_port)
                    reason = self.firmware.uploader.reason
                    if not reason and not options:
                        reason = "식별 가능한 지원 보드를 찾을 수 없습니다."
                    return reply("applied", "", {"options": options, "reason": reason})
                target = self._firmware_upload_target(body)
                return reply("applied", "펌웨어 업로드를 시작했습니다.", self.firmware.start(target))
            except (OSError, RuntimeError, ValueError) as exc:
                detail = str(exc) if isinstance(exc, FirmwareUploadError) else "펌웨어 작업 대상을 확인하지 못했습니다."
                return reply("rejected", detail)

    def _firmware_upload_target(self, body):
        if self.mode != "live":
            raise FirmwareUploadError("실시간 장치에만 펌웨어를 업로드할 수 있습니다.")
        if self.firmware.target is not None:
            raise FirmwareUploadError("펌웨어 업로드 작업이 이미 진행 중입니다.")
        port, target_id = body["port"], body["target_id"]
        if not isinstance(port, str) or not isinstance(target_id, str):
            raise FirmwareUploadError("펌웨어 업로드 대상을 확인해 주세요.")
        target = self.firmware.targets(self._firmware_device_for_port).get(target_id)
        if target is None or target.port != port:
            raise FirmwareUploadError("선택한 보드가 바뀌었거나 사라졌습니다. 대상을 다시 확인해 주세요.")
        self._check_firmware_full_interlock(target, port)
        device_keys = {target.device_key} if target.device_key is not None else set()
        physical_id = target.physical_id
        if physical_id is not None:
            known_devices = self._firmware_device_ids.keys() | self.devices.connections.keys()
            device_keys.update(key for key in known_devices if self._firmware_source_physical_id(key) == physical_id)
        if self.ros.port_reserved(port) or any(
            connection.state != "disconnected" and (key in device_keys or same_port(port, connection.port))
            for key, connection in self.devices.connections.items()
        ):
            raise FirmwareUploadError("보드 연결을 해제해 포트를 반환한 뒤 업로드해 주세요.")
        if self._record_starting or self.recording.state()["active"]:
            raise FirmwareUploadError("기록을 종료한 뒤 업로드해 주세요.")
        installations = {f"sensor:{key}": self._installation(f"sensor:{key}") for key in device_keys}
        for source, installation in installations.items():
            if self.scenarios.holder(source) or (installation and installation.get("gripper_id")
                    and self.scenarios.holder(f"gripper:{installation['gripper_id']}")):
                raise FirmwareUploadError("대상 보드를 사용하는 시나리오를 종료해 주세요.")
        if installations and any((state.get("correction") or {}).get("source") in installations
                                 for state in self.control.status().values()):
            raise FirmwareUploadError("대상 보드의 보정을 종료한 뒤 업로드해 주세요.")
        for installation in installations.values():
            if not installation:
                continue
            profile = self.profiles.get(installation["profile_id"], installation["version"])
            if profile["input_format"] != target.image.input_format:
                raise FirmwareUploadError("현재 제품 프로필과 등록 펌웨어의 수신 형식이 다릅니다.")
            expected = target.image.expected_protocol
            if expected and expected.channel_ids is not None and not {
                sensor["channel_id"] for sensor in profile["sensors"]
            }.issubset(expected.channel_ids):
                raise FirmwareUploadError("현재 제품 프로필에 필요한 채널이 등록 펌웨어에 없습니다.")
        return target

    def _check_firmware_full_interlock(self, target, port):
        jobs = self.motion_full_jobs
        if jobs is None:
            return
        sources = (f"sensor:{target.device_key}",) if target.device_key is not None else ()
        physical_id = target.physical_id
        if jobs.interlocked(sources=sources, physical_ids=(physical_id,), ports=(target.port, port),
                            all_devices=physical_id is None):
            raise FirmwareUploadError("대상 보드에서 Motion FULL이 진행 중이거나 복구가 필요합니다.")

    def _firmware_view(self, job_id):
        if self.mode != "live":
            raise FirmwareUploadError("실시간 장치에서 센서 보기를 사용할 수 있습니다.")
        target, candidate = self.firmware.view_port(job_id)
        path = candidate["path"]
        keys = self._firmware_device_keys(usb_identity(candidate))
        if len(keys) > 1:
            raise FirmwareUploadError("이 보드에 등록된 장치 이름을 하나로 식별할 수 없습니다.")
        key = keys[0] if keys else None
        if self.ros.port_reserved(path):
            raise FirmwareUploadError("그리퍼 브링업이 이 포트를 사용 중입니다.")
        for current_key, connection in self.devices.connections.items():
            if connection.state != "disconnected" and (current_key == key or same_port(path, connection.port)):
                if current_key != key or not same_port(path, connection.port):
                    raise FirmwareUploadError("수신을 확인한 보드의 포트 또는 장치 이름이 사용 중입니다.")
        return {"id": job_id, "port": path, "device_key": key, "input_format": target.image.input_format}

    def _open_firmware_receiver(self, target, port):
        self._check_firmware_full_interlock(target, port)
        if self.ros.port_reserved(port) or any(
            same_port(port, conn.port) for conn in self.devices.connections.values() if conn.state != "disconnected"
        ):
            raise FirmwareUploadError("수신 확인에 필요한 포트가 사용 중입니다.")
        protocol = target.image.expected_protocol
        settings = {"aliases": dict(protocol.aliases), "verify_header": self.firmware.header_validator()} if protocol else {}
        if target.device_key is None:
            return self.devices.open_probe(port, target.image.input_format, self.firmware.observe_frame, **settings)
        body = {"role": "collector", "device_key": target.device_key, "port": port,
                "input_format": target.image.input_format}
        statuses = []
        self.devices.connect(body, lambda status, *_: statuses.append(status), **settings)
        if not statuses or statuses[-1] != "applied":
            raise FirmwareUploadError("대상 보드의 연결을 복원하지 못했습니다.")
        self.firmware.bind_generation(self._generations.get(f"sensor:{target.device_key}"))
        return self.devices.connections[target.device_key]

    def _diagnostic_request(self, body, reply, caller, request_id):
        with self._lock:
            if self._closing:
                return reply("rejected", "Motion FULL requests are disabled")
            try:
                action = body.get("action")
                device_key = key(body.get("device_key"), "device_key")
                source = "sensor:" + device_key
                if (caller is None or caller.run_id is not None or caller.caller_id == "dev-open"
                        or not caller.allows(source)):
                    return reply("rejected", "Caller is not authorized for this sensor")
                can_run = self._can_run_motion_full(caller)
                if action == "inspect" and set(body) == {"action", "device_key"} and "observe" in caller.grants:
                    result = self._inspect_motion_full(device_key, source, caller)
                elif self.motion_full_jobs is None:
                    return reply("rejected", "Motion FULL requests are disabled")
                elif (action == "status" and set(body) == {"action", "device_key", "job_id"}
                      and "observe" in caller.grants):
                    result = self.motion_full_jobs.status(caller.caller_id, source, body["job_id"])
                elif action == "start" and set(body) == {"action", "device_key"} and can_run:
                    result = self._start_motion_full(request_id, caller, source, device_key)
                elif (action == "recover" and set(body) == {"action", "device_key", "job_id", "power_cycle_confirmed"}
                      and can_run):
                    if body["power_cycle_confirmed"] is not True:
                        raise ValueError("Explicit power-cycle confirmation is required")
                    connection = self._verified_full_connection(device_key, caller)
                    result = self.motion_full_jobs.recover(
                        caller.caller_id, source, body["job_id"], physical_id=connection.physical_id,
                        connection_id=connection.connection_id, power_cycle_confirmed=True,
                        link_ready=lambda: connection.power_cycle_confirmation_ready,
                        confirm_link=connection.confirm_power_cycle, on_recovered=connection.fence_recovered_input,
                        alternate_owner=self._managed_recovery_counterpart(caller), allows_source=caller.allows)
                else:
                    return reply("rejected", "Unsupported or unauthorized diagnostic request")
            except (ValueError, TypeError, OSError) as exc:
                return reply("rejected", str(exc))
            return reply("applied", "", result)

    @staticmethod
    def _can_run_motion_full(caller):
        return bool(caller.grants & {"admin", "diagnostic"})

    @staticmethod
    def _managed_recovery_counterpart(caller):
        if caller is DESKTOP_CALLER:
            return DESKTOP_MCP_DIAGNOSTIC.caller_id
        if caller is DESKTOP_MCP_DIAGNOSTIC:
            return DESKTOP_CALLER.caller_id
        return None

    @staticmethod
    def _motion_full_supported(connection):
        header = getattr(connection, "sensor_header", None)
        return bool(header and header.protocol_id == "motion_v1"
                    and header.layout == "mot6010_mux" and header.layout_rev == 1)

    def _inspect_motion_full(self, device_key, source, caller):
        connection = self.devices.connections.get(device_key)
        supported = self._motion_full_supported(connection)
        jobs = self.motion_full_jobs
        physical_id = None
        recovery_connection_id = None
        can_run = self._can_run_motion_full(caller)
        reason = None
        try:
            if jobs is None:
                raise ValueError("Motion FULL requests are disabled")
            physical_id = self._current_motion_physical_id(connection)
            self._require_verified_full_connection(device_key, connection, physical_id, caller)
            if not can_run:
                raise ValueError("Motion FULL requires diagnostic permission")
            if connection.power_cycle_confirmation_ready:
                recovery_connection_id = connection.connection_id
            self._require_motion_full_admission(source, connection)
        except (ValueError, OSError) as exc:
            reason = str(exc)
        job = (jobs.latest(caller.caller_id, source, physical_id=physical_id, allows_source=caller.allows)
               if jobs is not None else None)
        recovery = (jobs.recovery_hint(caller.caller_id, source, physical_id=physical_id,
                                       connection_id=recovery_connection_id,
                                       alternate_owner=self._managed_recovery_counterpart(caller),
                                       allows_source=caller.allows)
                    if jobs is not None and can_run else None)
        return {"supported": supported, "available": reason is None, "reason": reason,
                "interlocked": self._full_interlocked(source), "job": job, "recovery": recovery}

    def _current_motion_physical_id(self, connection):
        physical_id = getattr(connection, "physical_id", None)
        if (physical_id and connection.state in ("connected", "no_data")
                and self.devices.physical_identity(connection.port) == physical_id):
            return physical_id
        return None

    def _verified_full_connection(self, device_key, caller):
        connection = self.devices.connections.get(device_key)
        self._require_verified_full_connection(device_key, connection, self._current_motion_physical_id(connection),
                                               caller)
        return connection

    def _require_verified_full_connection(self, device_key, connection, physical_id, caller):
        if not physical_id or not connection.full_header_ready:
            raise ValueError("A verified Motion v1 device and current header are required")
        if connection.sensor_header.layout == "uno_r3_demo":
            raise ValueError("The Uno R3 test firmware only supports Motion v1 reception")
        if not self._motion_full_supported(connection):
            raise ValueError("This sensor firmware does not support Motion FULL")
        self._require_protected_sensor_access(physical_id, caller)
        if self.firmware.holds(device_key, connection.port, physical_id=physical_id):
            raise ValueError("Sensor firmware upload or reception verification is in progress")

    def _require_protected_sensor_access(self, physical_id, caller):
        sources = self.motion_full_jobs.protected_sources(physical_id)
        if sources and (caller is None or not all(caller.allows(source) for source in sources)):
            raise ValueError("Caller is not authorized for every affected sensor")

    def _start_motion_full(self, request_id, caller, source, device_key):
        jobs = self.motion_full_jobs
        existing = jobs.repeat(request_id, caller.caller_id, source)
        if existing is not None:
            return existing
        connection = self._verified_full_connection(device_key, caller)
        self._require_motion_full_admission(source, connection)
        return jobs.start(request_id, caller.caller_id, source, connection,
                          physical_id=connection.physical_id, connection_id=connection.connection_id)

    def _require_motion_full_admission(self, source, connection):
        if self._full_interlocked(active_only=True):
            raise ValueError("Motion FULL is active")
        # The current application permits FULL only while viewing sensors.
        # Gripper and scenario reservations have no complete sensor mapping.
        if (self._record_starting or self.recording.state()["active"] or self.scenarios.has_reservations()
                or any(state["owner"] or state["reserved_by"] or state["correction"] or state["fault"]
                       for state in self.control.status().values())
                or self.ros.snapshot(include_config=False)["phase"] in ("starting", "connecting")
                or self.ros.port_reserved(connection.port)):
            raise ValueError("Motion FULL requires sensor-only operation")
        self.motion_full_jobs.check_start(source, connection, physical_id=connection.physical_id,
                                          connection_id=connection.connection_id)

    def _full_interlocked(self, source=None, *, active_only=False):
        jobs = self.motion_full_jobs
        if jobs is None:
            return False
        check = jobs.active if active_only else jobs.interlocked
        if source is None:
            return check(all_devices=True)
        connection = self.devices.connections.get(source.removeprefix("sensor:"))
        return check(sources=(source,), physical_ids=(getattr(connection, "physical_id", None),),
                     ports=(getattr(connection, "port", None),))

    def _ros_request(self, body, reply, caller):
        # A ROS profile can source a local workspace and start host processes.
        # Keep these operations with the authenticated local desktop caller.
        action = body.get("action")
        if action == "start_discovered" and caller is not DESKTOP_MCP_OPERATE:
            return reply("rejected", "Discovered driver startup requires managed MCP approval")
        limited_mcp = (caller is DESKTOP_MCP_OPERATE
                       and action in ("status", "disconnect_observer", "discover",
                                      "observe_discovered", "start_discovered"))
        authorized_mcp = (self.allow_mcp_ros and caller.client == "mcp" and caller is not DESKTOP_MCP_OPERATE
                          and caller.caller_id != "dev-open" and caller.run_id is None and caller.targets is None
                          and body.get("action") in ("options", "status", "save", "check", "connect", "start", "disconnect"))
        if (not limited_mcp and not authorized_mcp and caller is not DESKTOP_MCP_ADVANCED
                and (caller.client != "gui" or caller.run_id is not None or caller.targets is not None
                or caller.caller_id == "dev-open")):
            return reply("rejected", "ROS 설정은 인증된 로컬 GUI에서 사용할 수 있습니다")
        with self._lock:
            if self._closing:
                return reply("rejected", "백엔드 종료 중")
            if action in ("start", "connect", "start_discovered", "observe_discovered") and self._full_interlocked():
                return reply("rejected", "Motion FULL is active or requires recovery")
            try:
                if action == "save":
                    from core.ros2.config import validate_config
                    config = validate_config(body.get("config"))
                    current = self.ros.snapshot().get("config") or {}
                    if ((config["gripper_control"]["enabled"]
                         or (current.get("gripper_control") or {}).get("enabled")) and "drive" not in caller.grants):
                        return reply("rejected", "그리퍼 제어 설정에는 운전 권한이 필요합니다")
                self.ros.request(body, reply)
            except (ValueError, TypeError, KeyError, OSError) as exc:
                reply("rejected", str(exc))

    def mcp_action_binding(self, kind, body):
        """Capture the current target of a managed operation before approval."""
        with self._lock:
            if kind == "control/recovery" and body.get("action") == "start":
                return self.recovery.approval_binding(body)
            if kind in ("control/request", "control/correction"):
                if kind == "control/correction" and body.get("action") == "start":
                    source = body.get("source")
                    return (self.ros.gripper_control_binding(), body.get("device_key", "gripper0"),
                            self.correction_binding(source), self._generations.get(source))
                return self.ros.gripper_control_binding(), body.get("device_key", "gripper0")
            if kind == "diagnostic/request" and body.get("action") in ("start", "recover"):
                fields = {"action", "device_key"}
                if body["action"] == "recover":
                    fields.update({"job_id", "power_cycle_confirmed"})
                    if body.get("power_cycle_confirmed") is not True:
                        raise ValueError("Explicit power-cycle confirmation is required")
                if self._closing or set(body) != fields:
                    raise ValueError("Invalid Motion FULL approval request")
                device_key = key(body.get("device_key"), "device_key")
                connection = self.devices.connections.get(device_key)
                physical_id = getattr(connection, "physical_id", None)
                if (not physical_id or not connection.full_header_ready or not self._motion_full_supported(connection)
                        or self.devices.physical_identity(connection.port) != physical_id):
                    raise ValueError("A supported Motion v1 device and current header are required")
                return physical_id, connection.connection_id, self._generations.get(f"sensor:{device_key}", 0)
            if kind == "firmware/upload":
                if self._closing or set(body) != {"port", "target_id"}:
                    raise FirmwareUploadError("펌웨어 업로드 대상을 확인해 주세요.")
                try:
                    target = self._firmware_upload_target(body)
                except (OSError, RuntimeError) as exc:
                    raise FirmwareUploadError("펌웨어 작업 대상을 확인하지 못했습니다.") from exc
                return {"board": target.image.board, "model": target.image.model,
                        "version": target.image.version, "port": target.port}
            if kind == "ros/request":
                if body.get("action") == "disconnect":
                    return self.ros.mcp_disconnect_binding()
                if body.get("action") == "start_discovered":
                    return self.ros.mcp_discovered_start_binding(body)
            if kind not in ("device/connect", "device/disconnect", "profile/request"):
                return None
            device_key = key(body.get("device_key"), "device_key")
            source = "sensor:" + device_key
            link = self._links.get(source, {})
            connection = self.devices.connections.get(device_key)
            return (
                self._generations.get(source, 0), link.get("state"), link.get("port"),
                tuple(link.get("channels") or ()), link.get("profile_unknown"),
                getattr(connection, "port", None), getattr(connection, "state", None),
                self._installation(source) if kind == "profile/request" else None,
            )

    def run_mcp_action(self, kind, body, approved, binding, invoke, reply):
        if kind == "control/recovery" and body.get("action") == "start":
            if not approved or binding is None:
                return reply("rejected", "Approval is required", {"code": "APPROVAL_REQUIRED"})
        if self.mode == "live" and kind == "control/correction" and body.get("action") == "start":
            if not approved or binding is None:
                return reply("rejected", "Approval is required", {"code": "APPROVAL_REQUIRED"})
        if kind == "diagnostic/request" and body.get("action") in ("start", "recover"):
            if not approved or binding is None:
                return reply("rejected", "Approval is required", {"code": "APPROVAL_REQUIRED"})
            with self._lock:
                try:
                    current = self.mcp_action_binding(kind, body)
                except (OSError, RuntimeError, ValueError):
                    current = None
                if current != binding:
                    return reply("rejected", "The Motion FULL target changed after approval preparation",
                                 {"code": "APPROVAL_TARGET_CHANGED"})
                return invoke()
        if kind == "firmware/upload":
            if not approved or binding is None:
                return reply("rejected", "Approval is required", {"code": "APPROVAL_REQUIRED"})
            with self._lock:
                try:
                    current = self.mcp_action_binding(kind, body)
                except (OSError, RuntimeError, ValueError) as exc:
                    detail = str(exc) if isinstance(exc, FirmwareUploadError) else "The firmware target is unavailable"
                    return reply("rejected", detail, {"code": "APPROVAL_TARGET_CHANGED"})
                if current != binding:
                    return reply("rejected", "The firmware target changed after approval preparation",
                                 {"code": "APPROVAL_TARGET_CHANGED"})
                return invoke()
        if kind == "ros/request":
            # Follow the existing application -> ROS lock order.
            if body.get("action") == "disconnect":
                with self._lock:
                    return self.ros.run_mcp_disconnect(approved, binding, invoke, reply)
            if body.get("action") == "start_discovered":
                with self._lock:
                    return self.ros.run_mcp_discovered_start(body, approved, binding, invoke, reply)
        if binding is None:
            return invoke()
        with self._lock:
            if binding != self.mcp_action_binding(kind, body):
                return reply("rejected", "The operation target changed after approval preparation",
                             {"code": "APPROVAL_TARGET_CHANGED"})
            return invoke()

    def _control_request(self, kind, body, reply, caller):
        with self._lock, self.scenarios._lock:
            if ((self.recovery.blocks_motion or self._closing)
                    and body.get("action", "status") not in ("status", "release", "inhibit", "stop")):
                return reply("rejected", "장비 복구 중이거나 복구 확인이 필요해 새 그리퍼 명령을 보낼 수 없습니다")
            if body.get("action", "status") == "status":
                selected = body.get("device_key")
                if selected is not None:
                    if not caller.allows("gripper:" + str(selected)):
                        return reply("rejected", "Caller is not authorized for this gripper")
                    return reply("applied", "", self.control.status(selected))
                result = self.control.status()
                return reply("applied", "", {key: value for key, value in result.items()
                                              if caller.allows("gripper:" + key)})
            key = body.get("device_key", "gripper0")
            target = body.get("target_source", "gripper:" + str(key))
            scenario_action = kind == "control/request" and body.get("action") in ("grip", "open", "prepare")
            if (not scenario_action or "device_key" in body) and target != "gripper:" + str(key):
                return reply("rejected", "target_source and device_key disagree")
            if not caller.allows(target):
                return reply("rejected", "Caller is not authorized for this gripper")
            if body.get("action") not in ("stop", "release", "inhibit") and self._full_interlocked():
                return reply("rejected", "Motion FULL is active or requires recovery")
            if scenario_action:
                return self.scenarios.grip_handler(body, reply, caller)
            if caller.run_id:
                return reply("rejected", "Scenario commands must use the registered grip and handover contract")
            if self.scenarios.holder(target):
                return reply("rejected", "Gripper is reserved by a scenario or requires attention")
            if kind == "control/correction" and body.get("source") and not caller.allows(body["source"]):
                return reply("rejected", "Caller is not authorized for this sensor")
            if self.mode == "live":
                if caller.caller_id == "dev-open" or "drive" not in caller.grants:
                    return reply("rejected", "Authenticated drive permission is required for the live gripper")
                if kind == "control/correction" and body.get("action") == "start":
                    binding = self.correction_binding(body.get("source"))
                    if binding["status"] != "assigned":
                        return reply("rejected", binding["detail"])
                    if binding.get("gripper_id") != key:
                        return reply("rejected", "선택한 센서가 배정된 그리퍼와 제어 대상이 다릅니다")
                self._control_authorizations.add((caller.caller_id, key))
            try:
                return self.control.handlers(caller.caller_id)[kind](body, reply)
            finally:
                state = self.control.status().get(key, {})
                self._prune_control_authorizations(key, state.get("command_actor"))

    def _prune_control_authorizations(self, key, owner):
        self._control_authorizations.intersection_update(
            {(actor, device) for actor, device in self._control_authorizations
             if device != key or actor == owner})

    def _sync_ros_gripper(self):
        if self.mode != "live":
            return
        binding = self.ros.gripper_control_binding()
        if binding == self._ros_control_binding:
            return
        if self._ros_control_key is not None:
            self.control.configure_device(self._ros_control_key, None)
        self._control_authorizations.clear()
        self._ros_control_binding, self._ros_control_key = None, None
        if binding is not None:
            from core.control import ControlLimits
            from core.ros2.gripper_control import RosGripperAdapter
            config = self.ros.gripper_control_state(binding)["config"]
            limits = ControlLimits(**{name: config[name] for name in ("min_position", "max_position", "min_force", "max_force")},
                                   verified=True)  # Validated preset/config bounds; not a claim of mechanical validation.
            try:
                adapter = RosGripperAdapter(self.ros, binding)
            except ValueError:
                return  # A concurrent disconnect/reconnect won the binding check; retry on the next poll.
            self.control.configure_device(config["device_key"], adapter, limits)
            self._ros_control_binding = binding
            self._ros_control_key = config["device_key"]

    def _sensor_fault(self, source, reason):
        self._valid_channels.pop(source, None)
        self._valid_after_us[source] = now_us()
        self.control.invalidate_source(source, reason)
        detector = self._detectors.get(source)
        if detector:
            detector.reset(source)

    def _motion_full_event(self, source, event):
        if self.motion_full_jobs is not None:
            self.motion_full_jobs.event(source, event)
        if (event.kind in {"boundary", "error"}
                or event.kind == "rejected" and event.fields.get("reason") == "incomplete"):
            self._sensor_fault(source, event.detail or "Motion FULL input boundary")
            self._last_frame_us.pop(source, None)
            self._source_sequences.pop(source, None)
            self.forget("sensor/frame", source)
            self.forget("detect/result", source.replace("sensor:", "detect:"))
            if event.t_host_us:
                self._valid_after_us[source] = event.t_host_us

    def source_ready(self, source):
        binding = self.correction_binding(source)
        link = self._links.get(source, {})
        connection = self.devices.connections.get(source.removeprefix("sensor:"))
        detail = ""
        ready = binding["status"] == "assigned"
        if not ready:
            detail = binding["detail"]
        elif link.get("state") != "connected" or link.get("profile_unknown"):
            ready, detail = False, "센서 연결과 입력 헤더를 확인하세요"
        elif not getattr(connection, "hold_compatible", True) or self._full_interlocked(source) or self._firmware_holds_source(source):
            ready, detail = False, "현재 Motion 입력 또는 점검 상태는 보정에 사용할 수 없습니다"
        channels = binding["channels"]
        counts = {channel["tip"].split("/", 1)[-1]: 0 for channel in channels}
        if ready:
            selected = {channel["channel_id"] for channel in channels}
            available = set(link.get("channels", []))
            ready = bool(channels) and self._formats.get(source) == binding["input_format"] and selected.issubset(available)
            if binding["origin"] == "workspace" and binding["input_format"] == "motion":
                ready = ready and selected == available  # Motion scores cover the complete board.
            if not ready:
                detail = "센서 배정 채널과 연결된 입력 형식을 확인하세요. Motion은 보드 전체 채널을 같은 그리퍼에 배정해야 합니다"
            for channel in channels:
                if channel["channel_id"] in self._valid_channels.get(source, set()):
                    counts[channel["tip"].split("/", 1)[-1]] += 1
            if ready and not all(count >= self.config.min_valid_channels for count in counts.values()):
                ready, detail = False, "센서 그룹별 유효 전단 값이 부족합니다. 입력 축 정보와 센서 상태를 확인하세요"
        seq, device_seq = self._source_sequences.get(source, (-1, None))
        measured = self._last_frame_us.get(source)
        sample_age_us = None if measured is None else now_us() - measured
        after_boundary = measured is not None and measured >= self._valid_after_us.get(source, 0)
        fresh = after_boundary and sample_age_us is not None and 0 <= sample_age_us <= 200_000
        freshness_only = bool(ready and seq >= 0 and after_boundary and sample_age_us is not None
                              and sample_age_us > 200_000)
        if ready and (not fresh or seq < 0):
            ready, detail = False, "현재 배정 이후의 최신 센서 값을 기다리고 있습니다"
        return {"ready": ready and seq >= 0, "freshness_only": freshness_only, "sample_age_us": sample_age_us,
                "link_state": link.get("state"), "connection_generation": self._generations.get(source, 0),
                "seq": seq, "device_seq": device_seq, "input_format": self._formats.get(source),
                "valid_channels_by_tip": counts, "min_valid_channels": self.config.min_valid_channels,
                "assignment_revision": binding.get("revision"), "detail": detail}

    def _forget_device(self, body, reply):
        if body.get("role") != "collector":
            raise ValueError("Only collector devices can be forgotten")
        device_key = key(body.get("device_key"), "device_key")
        source = "sensor:" + device_key
        connection = self.devices.connections.get(device_key)
        link = self._links.get(source)
        if (connection is not None and connection.state != "disconnected"
                or link is not None and link.get("state") != "disconnected"):
            raise ValueError("Disconnect the collector before removing it")
        self.devices.connections.pop(device_key, None)
        self._firmware_device_ids.pop(device_key, None)
        self._sensor_fault(source, "collector removed")
        for values in (self._links, self._formats, self._source_sequences, self._last_frame_us,
                       self._valid_channels, self._excluded_channels, self._valid_after_us):
            values.pop(source, None)
        # Keep the connection generation monotonic if the same key is added again.
        for topic in ("sensor/link", "sensor/frame", "sensor/diagnostic"):
            self.forget(topic, source)
        self.forget("detect/result", source.replace("sensor:", "detect:"))
        self.emit("app/state", "core", self.snapshot())
        reply("applied", "Collector removed; saved profiles and workspace are preserved", {"device_key": device_key})

    def _motion_sample(self, source, sample):
        with self._lock:
            connection = self.devices.connections.get(source.removeprefix("sensor:"))
            if not getattr(connection, "hold_compatible", True) or self._firmware_holds_source(source):
                return
            binding = self.correction_binding(source)
            # Invalid/overflow samples still reach an armed policy's hold/abort timers.
            if (binding["status"] == "assigned" and binding["input_format"] == "motion"
                    and self._links.get(source, {}).get("state") == "connected"
                    and sample.received * 1e6 > self._valid_after_us.get(source, 0)
                    and not self._full_interlocked(source)):
                self.control.on_motion(source, sample, connection_generation=self._generations.get(source, 0),
                                       execution_context=self.mode)

    def _guard(self, handler, kind=None):
        def call(body, reply, caller=None):
            with self._lock:
                if self._closing:
                    return reply("rejected", "백엔드 종료 중")
                try:
                    if caller is not None:
                        device_key = body.get("device_key")
                        if device_key is not None and not caller.allows("sensor:" + str(device_key)):
                            return reply("rejected", "Caller is not authorized for this sensor")
                        if kind in ("app/state", "app/workspace", "profile/request", "record/request", "config/request") and caller.targets is not None:
                            return reply("rejected", "Application-wide operation requires an unscoped caller")
                    if kind == "device/connect":
                        self._check_full_port_change(body, caller)
                        if self.ros.port_reserved(body.get("port")):
                            return reply("rejected", "그리퍼 브링업이 이 포트를 사용 중입니다")
                    if kind == "device/disconnect" and body.get("role") == "collector":
                        source = "sensor:" + key(body.get("device_key"), "device_key")
                        if self._full_interlocked(source, active_only=True):
                            return reply("rejected", "Motion FULL is active")
                    if (kind == "device/forget"
                            or kind == "profile/request" and body.get("action") in ("apply", "unapply")):
                        source = "sensor:" + key(body.get("device_key"), "device_key")
                        if self._full_interlocked(source):
                            return reply("rejected", "Motion FULL is active or requires recovery")
                    if (kind == "app/workspace" and body.get("action") != "get" and self._full_interlocked()):
                        return reply("rejected", "Motion FULL is active or requires recovery")
                    if (kind in ("device/connect", "device/disconnect", "device/forget")
                            or kind == "profile/request" and body.get("action") in ("apply", "unapply")):
                        port = body.get("port") if kind == "device/connect" else None
                        if self.firmware.holds(body.get("device_key"), port if isinstance(port, str) else None):
                            return reply("rejected", "대상 보드의 펌웨어 작업이 진행 중입니다.")
                    if kind == "device/connect" and body.get("role") == "collector":
                        firmware_view = None
                        if "firmware_job_id" in body:
                            if caller is not DESKTOP_CALLER:
                                return reply("rejected", "펌웨어 확인 장치 연결은 인증된 로컬 앱에서 사용할 수 있습니다.")
                            firmware_view = self._firmware_view(body["firmware_job_id"])
                            candidate_key = body.get("device_key")
                            saved_key = firmware_view["device_key"]
                            expected_format = firmware_view["input_format"]
                            formats = ("csv", "csv_v2") if expected_format == "csv_v2" else (expected_format,)
                            if (body.get("port") != firmware_view["port"]
                                    or body.get("input_format") not in formats
                                    or (saved_key is not None and saved_key != candidate_key)
                                    or (saved_key is None and f"sensor:{candidate_key}" in self._links)):
                                return reply("rejected", "보드 포트·장치 이름·수신 형식이 달라졌습니다. 업로드 결과에서 센서 보기를 다시 열어 주세요.")
                            if (candidate_key in self.devices.connections
                                    and self.devices.connections[candidate_key].state != "disconnected"):
                                return reply("rejected", "이 보드는 이미 연결되어 있습니다.")
                        registered = self._registered_sensor_image(body)
                        display = self._new_board_display_image(body, registered)

                        def connected(status, detail="", result=None):
                            if status == "applied":
                                key = body["device_key"]
                                self._remember_firmware_device(key, body["port"])
                                if display is not None and self._firmware_device_ids.get(key) == display[0]:
                                    self._display_layout_images[key] = display[1]
                                verified = self.firmware.verified_display_upload
                                if (registered is not None and verified is not None
                                        and self._firmware_device_ids.get(key) == registered[2]
                                        and verified[0].matches(registered[1])):
                                    # The first explicit same-board connection consumes the upload proof.
                                    self.firmware.verified_display_upload = None
                            elif status == "rejected" and firmware_view is not None and body.get("device_key") in self.devices.connections:
                                # Keep the chosen key when the same board is still present but opening the port failed.
                                try:
                                    _, candidate = self.firmware.view_port(firmware_view["id"])
                                except (OSError, RuntimeError, ValueError):
                                    pass
                                else:
                                    if candidate["path"] == firmware_view["port"]:
                                        self._firmware_device_ids[body["device_key"]] = usb_identity(candidate)
                            if result is None:
                                reply(status, detail)
                            else:
                                reply(status, detail, result)

                        protocol = registered[0].expected_protocol if registered else None
                        if protocol and protocol.aliases:
                            return handler(body, connected, aliases=dict(protocol.aliases),
                                           accept_alias_header=lambda header: protocol.mismatch(header) is None)
                        return handler(body, connected)
                    handler(body, reply)
                except (ValueError, TypeError, KeyError, OSError) as exc:
                    reply("rejected", str(exc))
        return call

    def _check_full_port_change(self, body, caller):
        jobs = self.motion_full_jobs
        port = body.get("port")
        if jobs is None or not isinstance(port, str) or not jobs.interlocked(all_devices=True):
            return
        source = "sensor:" + key(body.get("device_key"), "device_key")
        requested_motion = body.get("input_format") == "motion"
        if jobs.storage_failed and not requested_motion:
            return  # A receive-only CSV connection cannot send FULL.
        physical_id = self.devices.physical_identity(port)
        if requested_motion and physical_id is None:
            raise ValueError("Motion FULL recovery requires an identified device")
        if not jobs.interlocked(sources=(source,), physical_ids=(physical_id,), ports=(port,)):
            return
        if not requested_motion or not jobs.allows_reconnect(source, port, physical_id):
            raise ValueError("Motion FULL is active or requires recovery on the same device")
        self._require_protected_sensor_access(physical_id, caller)

    def forget(self, topic, source=None):
        self._forget(topic, source)

    def emit(self, topic, source, payload, t_host_us=None, t_device_ms=None, *, run_id=None) -> None:
        if threading.get_ident() != self._owner_thread:
            # Control/scenario workers can emit while holding their own locks.
            # Queueing avoids an inverse runtime→control / control→runtime lock order.
            try:
                self._pending_events.put_nowait((topic, source, copy.deepcopy(payload), t_host_us or now_us(), t_device_ms, run_id))
            except queue.Full:
                self._event_overflow = True
            return
        with self._lock:
            t_host_us = now_us() if t_host_us is None else t_host_us
            payload = copy.deepcopy(payload)
            owner = payload.get("owner")
            correction = payload.get("correction")
            if isinstance(correction, dict):
                owner = correction.get("return_owner", owner)
            if isinstance(owner, str) and owner.startswith("scenario:"):
                run_id = run_id or owner.removeprefix("scenario:")
            if hasattr(self, "scenarios"):
                target = source if source.startswith("gripper:") else next(
                    (key for key, value in self._control_sources.items() if value == payload.get("src_source")), None)
                entry = self.scenarios.handover.grasps.get(target)
                if entry:
                    run_id = run_id or entry["run_id"]
                    payload.update(grasp_id=entry["grasp_id"], handover_gen=entry["handover_gen"])
            if run_id:
                payload["run_id"] = run_id
            if topic == "sensor/link":
                if self.motion_full_jobs is not None and payload["state"] in {"connecting", "disconnected"}:
                    self.motion_full_jobs.link_lost(source)
                connection = self.devices.connections.get(source.removeprefix("sensor:"))
                previous = self._links.get(source)
                previous_format = previous.get("input_format") if previous and payload["state"] == "disconnected" else None
                payload["input_format"] = payload.get("input_format") or getattr(connection, "requested_format", None) or previous_format
                link_fields = ("state", "port", "channels", "missing_channels", "profile_unknown", "input_format", "detail")
                link_changed = previous is None or any(previous.get(field) != payload.get(field) for field in link_fields)
                self._links[source] = payload
                if payload["state"] in ("connecting", "disconnected"):
                    self._display_layout_images.pop(source.removeprefix("sensor:"), None)
                if payload["state"] == "connecting":
                    self._generations[source] = self._generations.get(source, 0) + 1
                    self._formats.pop(source, None)
                    self._source_sequences.pop(source, None)
                    self._last_frame_us.pop(source, None)
                    self._valid_channels.pop(source, None)
                if previous != payload and (payload["state"] != "connected" or not previous or previous["state"] != "connected"):
                    detector = self._detectors.get(source)
                    if detector:
                        detector.reset(source)
                    if hasattr(self, "control"):
                        self.control.invalidate_source(source, "센서 연결 상태 변경")
                    self.forget("sensor/frame", source)
                    self.forget("detect/result", source.replace("sensor:", "detect:"))
            elif topic == "sensor/frame":
                if self.motion_full_jobs is not None and payload.get("motion_wire_version") == 1:
                    connection = self.devices.connections.get(source.removeprefix("sensor:"))
                    if self.motion_full_jobs.blocks_input(source, getattr(connection, "port", None),
                                                          physical_id=getattr(connection, "physical_id", None)):
                        return
                target = self.firmware.target
                if (target is not None and target.device_key is not None and source == f"sensor:{target.device_key}"
                        and self._links.get(source, {}).get("port") == self.firmware.latest["port"]):
                    self.firmware.observe_frame(payload, self._generations.get(source))
                self._formats[source] = payload.get("source_profile", "")
                payload = self._normalize(source, payload)
                excluded = {ch["channel_id"] for ch in payload["channels"] if payload.get("source_profile") == "csv_v2"
                            and type(ch.get("status")) is int and ch["status"] & 256}
                if excluded != self._excluded_channels.get(source, set()):
                    self._excluded_channels[source] = excluded
                    self._sensor_fault(source, "initial channel selection changed")
                    self._rebuild_detectors(source)
            message = {**self._stamp(topic, source, payload, t_host_us, t_device_ms,
                                    self._generations.get(source, payload.get("connection_generation")), run_id or payload.get("run_id")),
                       "type": "msg", "session": self.session, "msg_ver": "0.2", "execution_context": self.mode}
            self.recording.append(message)
            display_fields = self._board_display_fields(source, payload) if topic == "sensor/frame" else {}
            self._publish({**message, "payload": {**payload, **display_fields}} if display_fields else message)
            if topic == "sensor/frame":
                self._source_sequences[source] = (message["seq"], payload.get("sequence"))
                self._last_frame_us[source] = t_host_us
                detector = self._detectors.get(source)
                self._valid_channels[source] = set()
                # The verification frame confirms reception; subsequent frames feed detection and correction.
                if payload.get("normalization_status") == "applied" and not self._firmware_holds_source(source):
                    checked = copy.deepcopy(message)
                    for channel in checked["payload"]["channels"]:
                        if channel.get("tip_dx") is None or channel.get("tip_dy") is None:
                            channel["read_ok"] = False
                    frame = SensorFrame.from_message(checked)
                    self._valid_channels[source] = {channel.channel_id for channel in split_valid(frame.channels)[0]}
                    for result in detector.process(frame) if detector else ():
                        result_payload = {**result.to_payload(), "t_host_us": result.t_host_us,
                                          "connection_generation": self._generations.get(source, 0)}
                        if "source_time_us" in payload:
                            result_payload["source_time_us"] = payload["source_time_us"]
                        self.emit("detect/result", source.replace("sensor:", "detect:"), result_payload, now_us(), result.t_device_ms)
            elif topic == "detect/result":
                self.control.on_detection(message)
            elif topic == "control/state":
                self._prune_control_authorizations(source.removeprefix("gripper:"), payload.get("command_actor"))
                previous_source = self._control_sources.pop(source, None)
                correction = payload.get("correction")
                if correction:
                    self._control_sources[source] = correction["source"]
                elif previous_source in self._detectors:
                    self._detectors[previous_source].set_mode(ControlMode.from_message({"payload": {
                        "mode": "stopped", "since_t_host_us": t_host_us}}))
            elif topic == "control/mode":
                detector = self._detectors.get(self._control_sources.get(source))
                if detector:
                    detector.set_mode(ControlMode.from_message(message))
            elif topic == "sensor/link" and link_changed:
                # Configuration snapshots only follow state/header changes, never each frame.
                self.emit("app/state", "core", self.snapshot(), now_us())

    def _installation(self, source):
        return next((i for i in self.profiles.installations() if f"sensor:{i['device_key']}" == source), None)

    def correction_binding(self, source):
        if not isinstance(source, str) or not source.startswith("sensor:"):
            return {"origin": "unconfigured", "status": "blocked", "channels": [], "groups": [],
                    "detail": "보정에 사용할 센서 출처를 선택하세요"}
        config = self.ros.snapshot().get("config") or {}
        gripper = (config.get("gripper_control") or {}).get("device_key", "gripper0")
        binding = correction_assignment(self.workspace, source, gripper)
        if binding is not None:
            binding["input_format"] = self._links.get(source, {}).get("input_format") or self._formats.get(source)
            return binding
        installation = self._installation(source)
        if installation is not None:
            profile = self.profiles.get(installation["profile_id"], installation["version"])
            return {"origin": "profile", "status": "assigned", "detail": "기존 제품 프로필 사용",
                    "gripper_id": installation["gripper_id"], "mechanism_id": installation["mechanism_id"],
                    "input_format": profile["input_format"], "revision": json.dumps(installation, sort_keys=True),
                    "groups": sorted({s["group"] for s in profile["sensors"]}),
                    "channels": [{"source": source, "channel_id": s["channel_id"],
                                  "tip": f"{installation['device_key']}/{s['group']}"} for s in profile["sensors"]]}
        return {"origin": "unconfigured", "status": "blocked", "channels": [], "groups": [],
                "detail": "센서 설정에서 이 보드의 센서 그룹을 사용할 그리퍼에 배정하세요"}

    def correction_inputs(self):
        boards = {group["board"] for group in self.workspace["groups"]}
        boards.update(i["device_key"] for i in self.profiles.installations())
        boards.update(source.removeprefix("sensor:") for source in self._links)
        return {board: self.correction_binding("sensor:" + board) for board in sorted(boards)}

    def correction_sources(self, gripper):
        return ["sensor:" + board for board, binding in self.correction_inputs().items()
                if binding["status"] == "assigned" and binding.get("gripper_id") == gripper]

    def _correction_layout(self):
        legacy = self.profiles.layout()
        workspace_sources = {"sensor:" + group["board"] for group in self.workspace["groups"]}
        channels = [c for c in legacy["channels"] if c["source"] not in workspace_sources]
        versions = [legacy["layout_version"]]
        for source in sorted(workspace_sources):
            binding = self.correction_binding(source)
            versions.append(f"{source}:{binding['revision']}")
            if binding["status"] == "assigned":
                channels.extend(binding["channels"])
        return {**legacy, "layout_version": "|".join(versions), "channels": channels,
                "workspace_sources": sorted(workspace_sources)}

    def _normalize(self, source, payload):
        installation = self._installation(source)
        payload["connection_generation"] = self._generations.get(source, 0)
        payload["execution_context"] = self.mode
        binding = self.correction_binding(source)
        if binding["origin"] == "workspace":
            allowed = {ch["channel_id"] for ch in binding["channels"]} if binding["status"] == "assigned" else set()
            compatible = payload.get("source_profile") == binding["input_format"] and payload.get("motion_wire_version") != 1
            for channel in payload["channels"]:
                # Motion/explicit adapter axes are already normalized. Display mount
                # rotations are never used to invent or rotate optical sensor axes.
                if channel["channel_id"] not in allowed or not compatible:
                    channel["tip_dx"] = channel["tip_dy"] = None
                else:
                    channel.setdefault("tip_dx", None)
                    channel.setdefault("tip_dy", None)
            payload["normalization_status"] = "applied" if allowed and compatible else "unconfigured"
            payload["normalization_origin"] = "workspace"
            payload["workspace_groups"] = binding["groups"]
            return payload
        if installation is None:
            for channel in payload["channels"]:
                channel.setdefault("tip_dx", None)
                channel.setdefault("tip_dy", None)
            payload["normalization_status"] = "unconfigured"
            return payload
        profile = self.profiles.get(installation["profile_id"], installation["version"])
        if payload.get("source_profile") != profile["input_format"] or payload.get("motion_wire_version") == 1:
            # No Motion v1 layout/algorithm pair is approved for this product profile.
            for channel in payload["channels"]:
                channel["tip_dx"] = channel["tip_dy"] = None
            payload["normalization_status"] = "incompatible"
            return payload
        by_id = {sensor["channel_id"]: sensor for sensor in profile["sensors"]}
        for channel in payload["channels"]:
            if profile["input_format"] == "csv_v2" and type(channel.get("status")) is int and channel["status"] & 256:
                channel["read_ok"] = False
            sensor = by_id.get(channel["channel_id"])
            if sensor is None:
                channel["tip_dx"] = channel["tip_dy"] = None
            elif profile["input_format"] != "motion":
                # Motion has already been transformed by the MCU; do not rotate twice.
                channel["tip_dx"] = channel["dx"] * sensor["x_sign"]
                channel["tip_dy"] = channel["dy"] * sensor["y_sign"]
        payload["normalization_status"] = "applied"
        payload["profile_id"], payload["profile_version"] = profile["id"], profile["version"]
        return payload

    def _rebuild_detectors(self, source=None):
        layout = self._correction_layout()
        sources = {channel["source"] for channel in layout["channels"]} | set(self._detectors)
        for target in sources if source is None else {source}:
            subset = {"channels": [ch for ch in layout["channels"] if ch["source"] == target
                                   and ch["channel_id"] not in self._excluded_channels.get(target, set())]}
            if subset["channels"]:
                self._detectors[target] = Detector(layout_from_payload(subset), self.config)
            else:
                self._detectors.pop(target, None)
            self.forget("detect/result", target.replace("sensor:", "detect:"))

    def _profile_request(self, body, reply):
        action = body.get("action")
        if action == "list":
            result = self.profiles.list()
        elif action == "validate":
            result = validate_profile(body.get("profile"))
        elif action == "get":
            result = self.profiles.get(body.get("profile_id"), body.get("version"))
        elif action == "save":
            result = self.profiles.save(body.get("profile"))
            self.emit("app/state", "core", self.snapshot(), now_us())
        elif action == "unapply":
            if self._record_starting or self.recording.state()["active"]:
                raise ValueError("기록을 종료한 뒤 프로필을 해제해야 함")
            device_key = key(body.get("device_key"), "device_key")
            source = f"sensor:{device_key}"
            def unapply():
                self.profiles.uninstall(device_key)
                self._valid_after_us[source] = now_us()
                self._source_sequences.pop(source, None)
                self._rebuild_detectors(source)
            self.control.reconfigure_source(source, unapply, "제품 프로필 해제")
            self.forget("sensor/frame", source)
            layout = self._correction_layout()
            self.emit("config/layout", "core", layout, now_us())
            self.emit("app/state", "core", self.snapshot(), now_us())
            result = {"device_key": device_key, "layout": layout}
        elif action == "apply":
            if self._record_starting or self.recording.state()["active"]:
                raise ValueError("기록을 종료한 뒤 프로필을 적용해야 함")
            installation = validate_installation(body)
            profile = self.profiles.get(installation["profile_id"], installation["version"])
            source = f"sensor:{installation['device_key']}"
            link = self._links.get(source)
            if not link or link["state"] != "connected" or link.get("profile_unknown"):
                raise ValueError("연결된 센서의 헤더를 먼저 확인해야 함")
            if not {s["channel_id"] for s in profile["sensors"]}.issubset(set(link.get("channels", []))):
                raise ValueError("프로필 채널이 연결된 센서 헤더와 맞지 않음")
            detected = self._formats.get(source)
            conn = self.devices.connections.get(installation["device_key"])
            detected = detected or (conn.input_format if conn else None)
            if detected != profile["input_format"]:
                raise ValueError("프로필 입력 형식이 센서와 맞지 않음")
            # Persist first. Failed validation/write leaves the old mapping and runtime intact.
            def apply():
                installed = self.profiles.install(installation)
                self._valid_after_us[source] = now_us()
                self._source_sequences.pop(source, None)
                self._rebuild_detectors(source)
                return installed
            result = self.control.reconfigure_source(source, apply, "제품 프로필 적용")
            self.forget("sensor/frame", source)
            layout = self._correction_layout()
            self.emit("config/layout", "core", layout, now_us())
            self.emit("app/state", "core", self.snapshot(), now_us())
            result = {"installation": result, "layout": layout}
        else:
            raise ValueError("지원하지 않는 프로필 요청")
        reply("applied", "", result)

    def _workspace_has_board_group(self, device_key):
        return any(group["board"] == device_key for group in self.workspace["groups"])

    def _workspace_request(self, body, reply):
        if body.get("action") == "save":
            value = validate_workspace(body.get("workspace"))
            if value != self.workspace:
                sources = {"sensor:" + group["board"] for workspace in (self.workspace, value) for group in workspace["groups"]}
                def apply():
                    atomic_json(self.data_dir / "workspace.json", value)
                    self.workspace = value
                self.control.reconfigure_sources(sources, apply, "센서 배정 변경")
                for source in sources:
                    self._valid_after_us[source] = now_us()
                    self._valid_channels.pop(source, None)
                    self._source_sequences.pop(source, None)
                    self._last_frame_us.pop(source, None)
                    self.forget("sensor/frame", source)
                    self.forget("detect/result", source.replace("sensor:", "detect:"))
                    self._rebuild_detectors(source)
                self.emit("config/layout", "core", self._correction_layout(), now_us())
            for group in value["groups"]:
                device_key = group["board"]
                registration = self._display_layout_images.get(device_key)
                if registration is not None and registration[2] is not None:
                    self._display_layout_images.pop(device_key)
            verified = self.firmware.verified_display_upload
            if verified is not None:
                target, _ = verified
                if target.image.board == GIGA_BOARD and self._workspace_has_board_group(target.device_key):
                    # Once a group is saved, its later removal must not reoffer the same upload's layout.
                    self.firmware.verified_display_upload = None
            self.emit("app/state", "core", self.snapshot(), now_us())
        elif body.get("action") != "get":
            raise ValueError("지원하지 않는 작업 공간 요청")
        reply("applied", "", copy.deepcopy(self.workspace))

    def _config_request(self, body, reply):
        if body.get("action") == "status":
            return reply("applied", "", asdict(self.config))
        raise ValueError("감지 설정 적용은 전용 정책 계약 구현 전입니다")

    def _record_request(self, body, reply):
        action = body.get("action")
        starting = action == "start"
        if starting and self._full_interlocked():
            return reply("rejected", "Motion FULL is active or requires recovery")
        if starting and self.firmware.target is not None:
            return reply("rejected", "펌웨어 업로드가 끝난 뒤 기록을 시작해 주세요.")
        if starting and self._record_starting:
            return reply("rejected", "기록 시작 중")
        read = action in ("list", "get", "search")
        worker = self._record_reader if read else self._record_worker
        pending = self._record_reads_pending if read else self._record_pending
        if not pending.acquire(blocking=False):
            return reply("rejected", "기록 요청 큐 포화")
        if starting:
            self._record_starting = True
        reply("accepted", "기록 작업 접수")
        try:
            worker.submit(self._record_action, copy.deepcopy(body), reply, pending)
        except RuntimeError as exc:
            if starting:
                self._record_starting = False
            pending.release()
            reply("rejected", str(exc))

    def _record_action(self, body, reply, pending):
        try:
            action = body.get("action")
            if action == "start":
                # Admission already reserved the boundary before handing off to this worker.
                try:
                    snapshot = self.snapshot()
                    result = self.recording.start(snapshot)
                finally:
                    with self._lock:
                        self._record_starting = False
            elif action == "stop":
                current = self.recording.state()
                if current["active"] and current.get("origin") == "scenario":
                    raise ValueError("시나리오 자동 기록은 실행이 끝나면 종료됩니다.")
                result = self.recording.stop()
            elif action == "status":
                result = self.recording.state()
            elif action == "list":
                return reply("applied", "", self.recording.list())
            elif action == "get":
                return reply("applied", "", self.recording.get(
                    body.get("recording_id"), body.get("offset", 0), body.get("limit", 500),
                    include_total=body.get("include_total", True)))
            elif action == "search":
                return reply("applied", "", self.recording.search(
                    body.get("recording_id"), offset=body.get("offset", 0), limit=body.get("limit", 20),
                    from_us=body.get("from_us"), to_us=body.get("to_us"), device_key=body.get("device_key"),
                    topic=body.get("topic"), detection_state=body.get("detection_state")))
            else:
                raise ValueError("지원하지 않는 기록 요청")
            self._publish_recording_state()
            reply("applied", "", result)
        except Exception as exc:
            reply("rejected", str(exc))
        finally:
            pending.release()

    def prepare_scenario_recording(self, run, launch):
        with self._lock:
            self._scenario_record_starts.append((run, launch))

    def finish_scenario_recording(self, run_id, state):
        with self._lock:
            self._scenario_record_ends[run_id] = state
            self._scenario_record_barrier = self._pending_events.qsize()

    def _schedule_scenario_recording(self):
        # This runs after scenario/state is published. Drain earlier queued
        # observations before sealing, and close a finished record before opening
        # one for a subsequent run.
        if self._scenario_record_ends:
            if self._scenario_record_barrier:
                return
            ended, self._scenario_record_ends = self._scenario_record_ends, {}
            self._record_worker.submit(self._close_scenario_recording, ended)
        starts, self._scenario_record_starts = self._scenario_record_starts, []
        for run, launch in starts:
            self._record_worker.submit(self._open_scenario_recording, run, launch)

    def _open_scenario_recording(self, run, launch):
        owned_start = False
        try:
            snapshot = None
            with self._lock:
                if self._closing or run.state != "starting":
                    return
                current = self.recording.state()
                if current["active"] and current.get("origin") != "scenario":
                    return
                if not current["active"]:
                    if self._full_interlocked() or self.firmware.target is not None:
                        raise ValueError("센서 점검 또는 펌웨어 업로드 중에는 기록을 시작할 수 없습니다.")
                    owned_start = not self._record_starting
                    self._record_starting = True
                    snapshot = self.snapshot()
                saved = run.saved_scenario or {}
                scenario_run = {"run_id": run.run_id, "scenario_id": saved.get("scenario_id", run.spec.scenario_id),
                                "display_name": saved.get("display_name", run.spec.scenario_id)}
            if snapshot is not None:
                self.recording.start(snapshot, scenario_run=scenario_run)
            elif not self.recording.join_scenario(scenario_run):
                raise ValueError("이전 자동 기록의 쓰기가 끝나지 않았습니다.")
            self._publish_recording_state()
        except Exception as exc:
            self.emit("app/error", "core", {"detail": f"시나리오 자동 기록 시작 실패: {exc}"})
        finally:
            if owned_start:
                with self._lock:
                    self._record_starting = False
            launch()

    def _close_scenario_recording(self, ended):
        try:
            if self.recording.finish_scenarios(ended) is not None:
                self._publish_recording_state()
        except Exception as exc:
            self.emit("app/error", "core", {"detail": f"시나리오 자동 기록 종료 실패: {exc}"})

    def _publish_recording_state(self):
        self._record_state()
        self.emit("app/state", "core", self.snapshot(), now_us())

    def _record_state(self):
        state = self.recording.state()
        self._record_signature = (state["state"], state["recording_id"], state["dropped"], state["detail"])
        self.emit("record/state", "core", state, now_us())

    def _drain_pending_events(self, limit):
        for _ in range(limit):
            try:
                args = self._pending_events.get_nowait()
            except queue.Empty:
                break
            self._scenario_record_barrier = max(0, self._scenario_record_barrier - 1)
            self.emit(*args[:5], run_id=args[5])

    def poll(self):
        self.ros.poll()
        with self._lock:
            self._sync_ros_gripper()
            self._drain_pending_events(200)
            if self._event_overflow:
                self._event_overflow = False
                self.recording.fail("백엔드 이벤트 큐 포화")
                for source in tuple(self._links):
                    self.control.invalidate_source(source, "백엔드 이벤트 큐 포화")
                self.emit("app/error", "core", {"detail": "백엔드 이벤트 큐 포화: 기록 불완전, 보정 중단"}, now_us())
            self.devices.poll()
            self.firmware.poll(self._open_firmware_receiver)
            if (self.motion_full_jobs is not None and self.motion_full_jobs.storage_failed
                    and not self._full_storage_reported):
                self._full_storage_reported = True
                self.emit("app/error", "core", {"detail": "Motion FULL 작업 저장 오류로 실행과 Motion 입력을 보류합니다"})
            self.control.tick()
            state = self.recording.state()
            signature = (state["state"], state["recording_id"], state["dropped"], state["detail"])
            if signature != self._record_signature:
                self._record_state()
            poll = getattr(self.scenarios, "poll", None)
            if poll:
                poll()
            self._schedule_scenario_recording()
            self.recovery.poll()

    def close(self):
        with self._lock:
            self._closing = True
        ros_closed = False
        try:
            self.recovery.close()
            self.ros.close()
            ros_closed = True
        finally:
            if ros_closed:
                self.recovery.finish_close()
            self.firmware.close()
            self.scenarios.close()
            self._record_worker.shutdown(wait=True)
            self._record_reader.shutdown(wait=True)
            self.control.close()
            self.devices.close()
            with self._lock:
                ended, self._scenario_record_ends = self._scenario_record_ends, {}
                if ended:
                    self._drain_pending_events(self._pending_events.qsize())
                    self.scenarios.publish_state()
            if ended:
                self.recording.finish_scenarios(ended)
            self.recording.close()
