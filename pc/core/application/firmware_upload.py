"""Registered sensor firmware and the local, prebuilt-image uploader."""

from __future__ import annotations

import hashlib
import json
import os
import re
import signal
import subprocess
import sys
import time
from dataclasses import dataclass
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Event

from core.sensor.headers import SensorHeader
from core.sensor.ports import ARDUINO_VID

from .firmware_display_layout import FirmwareDisplayLayout
from .giga_dfu import GIGA_CM7_ADDRESS, GIGA_DFU_PID, GigaDfuTarget, find_giga_dfu

NANO_BOARD = "nano33iot"
NANO_MODEL = "Arduino Nano 33 IoT"
NANO_FQBN = "arduino:samd:nano_33_iot"
NANO_RUNTIME_PID = 0x8057
NANO_BOOTLOADER_PID = 0x0057
GIGA_BOARD = "giga_r1_cm7"
GIGA_RUNTIME_PID = 0x0266
# With split=100_0, CM4 uses SDRAM and CM7 uses internal flash after the bootloader.
GIGA_CM7_MAX_IMAGE_BYTES = 0x08200000 - GIGA_CM7_ADDRESS


@dataclass(frozen=True)
class _UploadBoard:
    model: str
    suffix: str
    usb_ids: tuple[tuple[int, int], ...]
    max_image_bytes: int


_UPLOAD_BOARDS = {
    NANO_BOARD: _UploadBoard(NANO_MODEL, ".bin", ((ARDUINO_VID, NANO_RUNTIME_PID),), 256 * 1024),
    GIGA_BOARD: _UploadBoard("Arduino GIGA R1 WiFi (CM7)", ".bin", ((ARDUINO_VID, GIGA_RUNTIME_PID),),
                            GIGA_CM7_MAX_IMAGE_BYTES),
}


class FirmwareUploadError(ValueError):
    """A failure safe to display to the local operator."""


PROTOCOL_FORMATS = {"csv": "csv", "csv_v2": "csv_v2", "motion_legacy": "motion", "motion_v1": "motion"}


@dataclass(frozen=True)
class FirmwareProtocol:
    id: str
    channel_ids: tuple[int, ...] | None = None
    layout: str | None = None
    layout_rev: int | None = None
    aliases: tuple[tuple[str, int], ...] = ()

    def mismatch(self, header: SensorHeader | None) -> str | None:
        if header is None:
            return "지원되는 펌웨어 헤더를 확인할 수 없습니다."
        if header.protocol_id != self.id:
            return f"예상 프로토콜 {self.id}과 수신 프로토콜 {header.protocol_id}이 다릅니다."
        if self.channel_ids is not None and header.channel_ids != self.channel_ids:
            return "펌웨어 헤더의 채널 ID가 등록된 채널과 다릅니다."
        if self.layout is not None and (header.layout, header.layout_rev) != (self.layout, self.layout_rev):
            return "펌웨어 헤더의 배치 ID 또는 리비전이 등록된 값과 다릅니다."
        if header.aliases != self.aliases:
            return "펌웨어 헤더의 채널 별칭이 등록된 값과 다릅니다."
        return None


def _read_protocol(value, input_format):
    if not isinstance(value, dict) or value.keys() - {"id", "channel_ids", "layout", "layout_rev", "aliases"}:
        raise ValueError("invalid expected protocol")
    protocol_id = value.get("id")
    if not isinstance(protocol_id, str) or PROTOCOL_FORMATS.get(protocol_id) != input_format:
        raise ValueError("protocol ID does not match input format")
    channels = value.get("channel_ids")
    if "channel_ids" in value and (
        not isinstance(channels, list) or not 1 <= len(channels) <= 32
        or any(type(ch) is not int or not 0 <= ch <= 255 for ch in channels)
        or len(set(channels)) != len(channels)
    ):
        raise ValueError("invalid expected channel IDs")

    layout, revision = value.get("layout"), value.get("layout_rev")
    if {"layout", "layout_rev"} & value.keys() and (
        protocol_id != "motion_v1" or not isinstance(layout, str)
        or re.fullmatch(r"[A-Za-z0-9_-]{1,64}", layout) is None
        or type(revision) is not int or not 0 <= revision <= 0xFFFFFFFF
    ):
        raise ValueError("invalid expected layout")

    aliases = value.get("aliases", {})
    if not isinstance(aliases, dict) or len(aliases) > 32 or (
        aliases and protocol_id not in ("csv", "csv_v2")
    ) or any(
        re.fullmatch(r"[A-Za-z][A-Za-z0-9]{0,15}", label) is None
        or re.fullmatch(r"ch[0-9]+", label) is not None
        or type(ch) is not int or not 0 <= ch <= 255 or (channels is not None and ch not in channels)
        for label, ch in aliases.items()
    ) or len(set(aliases.values())) != len(aliases):
        raise ValueError("invalid channel aliases")
    return FirmwareProtocol(protocol_id, tuple(sorted(channels)) if channels is not None else None,
                            layout, revision, tuple(sorted(aliases.items())))


@dataclass(frozen=True)
class FirmwareImage:
    board: str
    model: str
    version: str
    input_format: str
    path: Path
    sha256: str
    expected_protocol: FirmwareProtocol | None = None
    display_layout: FirmwareDisplayLayout | None = None

    def matches_port(self, port_info: dict) -> bool:
        board = _UPLOAD_BOARDS.get(self.board)
        return board is not None and (port_info.get("vid"), port_info.get("pid")) in board.usb_ids

    def read_verified(self) -> bytes:
        board = _UPLOAD_BOARDS.get(self.board)
        if board is None:
            raise FirmwareUploadError("지원하지 않는 업로드 보드입니다.")
        try:
            with self.path.open("rb") as stream:
                contents = stream.read(board.max_image_bytes + 1)
        except OSError as exc:
            raise FirmwareUploadError("등록한 펌웨어 파일을 읽을 수 없습니다.") from exc
        if not contents or len(contents) > board.max_image_bytes:
            raise FirmwareUploadError("등록한 펌웨어 파일 크기가 올바르지 않습니다.")
        if hashlib.sha256(contents).hexdigest() != self.sha256:
            raise FirmwareUploadError("등록한 펌웨어 파일의 해시가 일치하지 않습니다.")
        return contents


def _read_images(directory: Path) -> tuple[FirmwareImage, ...]:
    if not directory.is_absolute():
        raise ValueError("firmware directory must be absolute")
    directory = directory.resolve(strict=True)
    manifest = json.loads((directory / "manifest.json").read_text(encoding="utf-8"))
    if not isinstance(manifest, dict) or not isinstance(manifest.get("images"), list):
        raise ValueError("firmware manifest must have an images list")

    images = []
    registered = set()
    for item in manifest["images"]:
        board_id = item.get("board") if isinstance(item, dict) else None
        if board_id == "uno_r3":
            # Older catalogs can contain the retired test fixture alongside a production image.
            continue
        board = _UPLOAD_BOARDS.get(board_id) if isinstance(board_id, str) else None
        if board is None or board_id in registered:
            raise ValueError("only one image per supported board is allowed")
        version = item.get("version")
        input_format = item.get("input_format")
        digest = item.get("sha256")
        filename = item.get("file")
        if (
            not isinstance(version, str) or not 1 <= len(version) <= 64
            or not version.isprintable() or not version.strip()
            or input_format not in ("csv", "csv_v2", "motion")
            or not isinstance(digest, str) or len(digest) != 64
            or any(char not in "0123456789abcdef" for char in digest)
            or not isinstance(filename, str) or not filename.endswith(board.suffix)
            or Path(filename).name != filename
        ):
            raise ValueError("invalid firmware metadata")
        path = (directory / filename).resolve(strict=True)
        if path.parent != directory or not path.is_file():
            raise ValueError("firmware file must be in the registered directory")
        protocol = _read_protocol(item["expected_protocol"], input_format) if "expected_protocol" in item else None
        display_layout = None
        if "display_layout" in item:
            if protocol is None or (protocol.id == "motion_v1" and protocol.layout is None):
                raise ValueError("display layout requires a registered protocol and Motion v1 layout revision")
            display_layout = FirmwareDisplayLayout.from_manifest(item["display_layout"], protocol.channel_ids)
        images.append(FirmwareImage(board_id, board.model, version, input_format, path, digest, protocol, display_layout))
        registered.add(board_id)
    return tuple(images)


def _run_upload(
    command: list[str], *, cwd: Path, timeout: float, stopping: Event | None = None,
) -> None:
    # The CLI can launch a board uploader. Reap it before returning a timeout
    # or releasing the reservation during an orderly backend shutdown.
    if stopping is not None and stopping.is_set():
        raise FirmwareUploadError("앱이 종료 중입니다.")
    env = {name: value for name, value in os.environ.items() if not name.startswith("ARDUINO_")}
    with subprocess.Popen(
        command, cwd=cwd, env=env, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL, start_new_session=True,
    ) as process:
        deadline = time.monotonic() + timeout
        try:
            while True:
                if stopping is not None and stopping.is_set():
                    raise FirmwareUploadError("앱 종료로 펌웨어 업로드가 중단되었습니다.")
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise subprocess.TimeoutExpired(command, timeout)
                try:
                    result = process.wait(timeout=remaining if stopping is None else min(remaining, 0.2))
                    break
                except subprocess.TimeoutExpired:
                    if stopping is None:
                        raise
        except (subprocess.TimeoutExpired, FirmwareUploadError) as exc:
            try:
                os.killpg(process.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            process.wait()
            if isinstance(exc, subprocess.TimeoutExpired):
                raise FirmwareUploadError("펌웨어 업로드 시간이 초과되었습니다.") from None
            raise
        if result:
            raise FirmwareUploadError(f"업로더가 오류 코드 {result}로 종료되었습니다.")


class FirmwareUploader:
    def __init__(
        self, images: tuple[FirmwareImage, ...] = (), *,
        cli: Path | None = None, config: Path | None = None, dfu_util: Path | None = None, reason: str = "",
    ) -> None:
        self.images = images
        self.reason = reason
        self._cli = cli
        self._config = config
        self._dfu_util = dfu_util

    @property
    def uploadable_images(self) -> tuple[FirmwareImage, ...]:
        # Motion v1 release images must implement the FULL contract. Older
        # registrations can still provide receive aliases and layout metadata.
        return tuple(image for image in self.images
                     if image.board in _UPLOAD_BOARDS and image.input_format == "motion"
                     and image.expected_protocol is not None and image.expected_protocol.id == "motion_v1"
                     and image.expected_protocol.layout != "uno_r3_demo"
                     and (image.board != GIGA_BOARD or image.display_layout is not None))

    @property
    def ready_images(self) -> tuple[FirmwareImage, ...]:
        return tuple(image for image in self.uploadable_images
                     if (self._dfu_util is not None if image.board == GIGA_BOARD
                         else self._cli is not None and self._config is not None))

    @classmethod
    def from_environment(cls) -> FirmwareUploader:
        directory = os.environ.get("TACTILE_FIRMWARE_DIR")
        if not directory:
            return cls(reason="설치 가능한 펌웨어가 없습니다.")
        try:
            images = _read_images(Path(directory))
        except FileNotFoundError:
            return cls(reason="등록한 펌웨어 목록 또는 파일을 찾을 수 없습니다.")
        except (OSError, ValueError, TypeError, RuntimeError):
            return cls(reason="등록한 펌웨어 목록을 읽을 수 없습니다.")
        if not images:
            return cls(reason="설치 가능한 펌웨어가 없습니다.")

        cli = Path(os.environ.get("TACTILE_ARDUINO_CLI", ""))
        config = Path(os.environ.get("TACTILE_ARDUINO_CONFIG", ""))
        dfu_util = Path(os.environ.get("TACTILE_DFU_UTIL", ""))
        uploader = cls(
            images,
            cli=cli if _is_executable(cli) else None,
            config=config if config.is_absolute() and config.is_file() else None,
            dfu_util=dfu_util if sys.platform == "linux" and _is_executable(dfu_util) else None,
        )
        if not uploader.uploadable_images:
            uploader.reason = "등록한 Motion v1 업로드용 펌웨어가 없습니다."
        elif not uploader.ready_images:
            uploader.reason = "펌웨어 업로더가 준비되지 않았습니다."
        return uploader

    def upload(self, image: FirmwareImage, port: str | GigaDfuTarget, *, stopping: Event | None = None) -> None:
        """Write a verified image to the specific bootloader identified by the job."""
        if image not in self.ready_images:
            raise FirmwareUploadError("펌웨어 업로더 또는 이미지가 등록되지 않았습니다.")
        board = _UPLOAD_BOARDS[image.board]
        contents = image.read_verified()
        try:
            # Flash the bytes that were hashed even if the registered file is
            # replaced while the uploader is running.
            with TemporaryDirectory(prefix="tactile-firmware-") as temporary:
                verified = Path(temporary) / ("firmware" + board.suffix)
                verified.write_bytes(contents)
                command = (self._giga_command(port, verified) if image.board == GIGA_BOARD
                           else self._nano_command(port, verified))
                _run_upload(command, cwd=verified.parent, timeout=90, stopping=stopping)
        except OSError as exc:
            raise FirmwareUploadError("펌웨어 업로더를 실행할 수 없습니다.") from exc

    def _nano_command(self, port, image_path):
        if not isinstance(port, str) or not port.startswith("/dev/") or not Path(port).is_absolute():
            raise FirmwareUploadError("업로드 포트가 올바르지 않습니다.")
        return [
            str(self._cli), "--config-file", str(self._config), "upload",
            "--fqbn", NANO_FQBN, "--port", port, "--protocol", "serial",
            "--input-file", str(image_path),
            "--upload-property", "upload.use_1200bps_touch=false",
            "--upload-property", "upload.wait_for_upload_port=false",
            "--verify",
        ]

    def _giga_command(self, target, image_path):
        if not isinstance(target, GigaDfuTarget) or find_giga_dfu(target.location) != target:
            raise FirmwareUploadError("선택한 GIGA의 DFU 장치가 바뀌었거나 사라졌습니다.")
        # A fixed raw-download address makes dfu-util reject DfuSe containers with embedded addresses.
        return [
            str(self._dfu_util), "--device", f",{ARDUINO_VID:04x}:{GIGA_DFU_PID:04x}",
            "--path", target.location, "--devnum", str(target.device_number), "--serial", target.serial_number,
            "--alt", "0", "--dfuse-address", f"0x{GIGA_CM7_ADDRESS:08x}:leave", "--download", str(image_path),
        ]


def _is_executable(path: Path) -> bool:
    return path.is_absolute() and path.is_file() and os.access(path, os.X_OK)
