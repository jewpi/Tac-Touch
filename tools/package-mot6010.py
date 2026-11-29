#!/usr/bin/env python3
"""Export the two MOT6010 sketches and their handoff documents, without Git data.

The default reads committed HEAD blobs and requires a clean checkout. --allow-dirty
is an explicitly marked pre-commit preview; it must not be presented as a release.
The internal profile preserves development evidence; --profile mentor exports a
self-contained handoff without internal collaboration data. Only Python's standard
library and Git are required. No device is opened.
"""

from __future__ import annotations

import argparse
from datetime import date
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import posixpath
import re
import subprocess
import sys
from urllib.parse import quote, unquote, urlsplit
import zipfile


REPOSITORY_URL = "https://example.invalid/internal"
SKETCHES = (
    "firmware/MOT6010_Nano_MultiRate_CSV",
    "firmware/MOT6010_GIGA_MultiRate_CSV",
)
HANDOFF = "docs/firmware/MOT6010-8채널-전달.md"
DOCUMENTS = (
    HANDOFF,
    "docs/firmware/MOT6010-8채널-하드웨어.md",
    "docs/firmware/MOT6010-8채널-펌웨어.md",
    "docs/firmware/MOT6010-8채널-CSV.md",
    "docs/firmware/센서-빌드-안내.md",
    "docs/validation/results/2026-10-29-MOT6010-8채널-CSV.md",
    "docs/validation/results/2026-10-30-MOT6010-Nano-GIGA-전달.md",
    "docs/validation/results/2026-10-30-MOT6010-CSV-v3.md",
)
PHOTOS = (
    "docs/firmware/assets/mot6010-8ch/nano-overview.jpg",
    "docs/firmware/assets/mot6010-8ch/nano-wiring.jpg",
)
EXPORT_TOOLS = ("tools/package-mot6010.py", "tools/test_package_mot6010.py")
COMMON_REQUIRED = (
    "README.md", "AutoSelectApp.h", "Config.h", "Types.h", "SensorProtocol.h",
    "SensorBus.h", "ScanMetrics.h", "CsvProtocol.h", "CsvOutput.h", "LogPort.h",
    "csv_schema.json", "examples/parse_csv.py", "examples/example_stream.csv",
    "tests/run.sh", "tests/README.md",
)
BOARD_REQUIRED = {
    SKETCHES[0]: ("NanoI2C.h", "NativeUsbTx.h"),
    SKETCHES[1]: ("GigaI2C.h", "GigaGpio.h", "GpioI2C.h", "GigaUsbTx.h"),
}
CORE_QUOTED_INCLUDES = {
    "USB/USBAPI.h", "USB/USBCore.h", "USB/SAMD21_USBDevice.h",
    "USB/PluggableUSBSerial.h",
}
SOURCE_SUFFIXES = {".ino", ".h", ".hpp", ".c", ".cpp", ".py", ".sh", ".md", ".json", ".csv"}
PROFILES = ("internal", "mentor")
MENTOR_DOCUMENTS = tuple(p for p in DOCUMENTS if "2026-10-29-" not in p)
MENTOR_REQUIRED = tuple(p for p in COMMON_REQUIRED if not p.startswith("tests/"))
AUDIENCE_MARKER = re.compile(r"^\s*<!-- mot6010:(internal|mentor):(start|end) -->\s*$")
MENTOR_FORBIDDEN = re.compile(
    r"\bjira\b|\bgitlab\b|atlassian\.net|lab\.ssafy\.com|S15P31C105-\d+|"
    r"(?:^|[\s/`(])(?:tests|tools)(?:[/\\]|\b)|MockI2C|MockTx|\.gitattributes|"
    r"(?:^|\n)(?:repository|commit|branch|source_state)=|"
    r'"(?:repository|commit|branch|source_state)"\s*:|\b[0-9a-f]{40}\b|'
    r"/home/|[A-Za-z]:\\Users\\",
    re.IGNORECASE,
)
MAX_FILE_BYTES = 24 * 1024 * 1024
MAX_TOTAL_BYTES = 96 * 1024 * 1024
LINK = re.compile(r"(?P<start>!?\[[^\]\n]*\]\()(?P<target><[^>\n]+>|[^\s)\n]+)(?P<end>(?:\s+['\"][^\n]*?['\"])?\))")
REFERENCE = re.compile(r"^(?P<start> {0,3}\[[^\]]+\]:\s*)(?P<target><[^>\n]+>|\S+)(?P<end>.*)$")


class PackageError(ValueError):
    """An input cannot be exported as an unambiguous handoff package."""


def git(root: Path, *args: str) -> bytes:
    # Ignore inherited Git routing so a sibling checkout/index cannot be read.
    env = {key: value for key, value in os.environ.items() if not key.startswith("GIT_")}
    try:
        return subprocess.check_output(
            ["git", "--no-optional-locks", "-C", str(root), *args],
            env=env, stderr=subprocess.PIPE,
        )
    except (OSError, subprocess.CalledProcessError) as exc:
        raise PackageError("Git 조회 실패: 저장소 루트와 커밋된 HEAD를 확인하세요.") from exc


def safe_path(root: Path, relative: str) -> Path:
    name = PurePosixPath(relative)
    if name.is_absolute() or ".." in name.parts or "\\" in relative:
        raise PackageError(f"허용하지 않는 경로: {relative}")
    path = root.joinpath(*name.parts)
    cursor = root
    for part in name.parts:
        cursor = cursor / part
        if cursor.is_symlink():
            raise PackageError(f"심볼릭 링크는 포장하지 않습니다: {relative}")
    if not path.resolve().is_relative_to(root):
        raise PackageError(f"저장소 밖 경로: {relative}")
    return path


def allowed_sketch_file(relative: str, profile: str = "internal") -> bool:
    path = PurePosixPath(relative)
    for sketch in SKETCHES:
        if not relative.startswith(sketch + "/"):
            continue
        inner = path.relative_to(sketch)
        if any(part.startswith(".") for part in inner.parts):
            return profile == "internal" and str(inner) == ".gitattributes"
        if profile == "mentor" and "tests" in inner.parts:
            return False
        if profile == "mentor":
            if len(inner.parts) == 1:
                return inner.name in {"README.md", "csv_schema.json"} or inner.suffix in {".ino", ".h", ".hpp", ".cpp", ".c"}
            return inner.parts[0] == "examples" and inner.suffix in {".py", ".csv", ".json", ".md"}
        if len(inner.parts) > 1 and inner.parts[0] not in {"tests", "examples"}:
            return False
        return inner.suffix in SOURCE_SUFFIXES
    return False


def committed_tree(root: Path, commit: str) -> dict[str, tuple[str, str]]:
    result = {}
    for entry in git(root, "ls-tree", "-rz", commit).split(b"\0"):
        if not entry:
            continue
        header, name = entry.split(b"\t", 1)
        mode, kind, object_id = header.decode("ascii").split()
        if kind == "blob":
            result[name.decode("utf-8")] = (mode, object_id)
    return result


def collect_sources(root: Path, commit: str, preview: bool,
                    profile: str = "internal") -> tuple[dict[str, bytes], set[str]]:
    tree = committed_tree(root, commit)
    fixed = set((MENTOR_DOCUMENTS + PHOTOS) if profile == "mentor" else (DOCUMENTS + PHOTOS + EXPORT_TOOLS))
    candidates = set(tree)
    if preview:
        for sketch in SKETCHES:
            top = safe_path(root, sketch)
            if not top.is_dir():
                raise PackageError(f"필수 스케치 폴더 누락: {sketch}")
            for directory, dirs, files in os.walk(top, followlinks=False):
                current = Path(directory)
                for child in dirs + files:
                    candidate = current / child
                    if candidate.is_symlink():
                        raise PackageError(f"심볼릭 링크는 포장하지 않습니다: {candidate.relative_to(root)}")
                omitted = {"build", "__pycache__", "node_modules"}
                if profile == "mentor":
                    omitted.add("tests")
                dirs[:] = [d for d in dirs if not d.startswith(".") and d not in omitted]
                candidates.update(str((current / f).relative_to(root).as_posix()) for f in files)
    selected = fixed | {p for p in candidates if allowed_sketch_file(p, profile)}
    for sketch in SKETCHES:
        common = MENTOR_REQUIRED if profile == "mentor" else COMMON_REQUIRED
        required = [f"{sketch}/{name}" for name in common + BOARD_REQUIRED[sketch]]
        required.append(f"{sketch}/{PurePosixPath(sketch).name}.ino")
        if any(p not in selected for p in required):
            raise PackageError(f"필수 스케치 파일 목록 누락: {sketch}")
        selected.update(required)
    sources = {}
    for relative in sorted(selected):
        path = safe_path(root, relative)
        if preview:
            if not path.is_file():
                raise PackageError(f"필수 파일 누락: {relative}")
            if path.stat().st_size > MAX_FILE_BYTES:
                raise PackageError(f"파일 크기 상한 초과: {relative}")
            data = path.read_bytes()
        else:
            if relative not in tree:
                raise PackageError(f"HEAD에 필수 파일 없음: {relative}")
            mode, object_id = tree[relative]
            if mode not in {"100644", "100755"}:
                raise PackageError(f"일반 파일이 아닌 Git 항목: {relative}")
            data = git(root, "cat-file", "blob", object_id)
        if len(data) > MAX_FILE_BYTES:
            raise PackageError(f"파일 크기 상한 초과: {relative}")
        sources[relative] = data
    if sum(map(len, sources.values())) > MAX_TOTAL_BYTES:
        raise PackageError("묶음 크기 상한 초과")
    for relative, data in sources.items():
        if PurePosixPath(relative).suffix not in {".ino", ".h", ".hpp", ".cpp", ".c"}:
            continue
        includes = re.findall(rb'^\s*#\s*include\s+"([^"\r\n]+)"', data, re.MULTILINE)
        for raw in includes:
            include = raw.decode("utf-8")
            if include in CORE_QUOTED_INCLUDES:
                continue
            resolved = posixpath.normpath(posixpath.join(posixpath.dirname(relative), include))
            if resolved not in sources:
                raise PackageError(f"로컬 include 누락: {relative} -> {include}")
    known = set(tree) | set(sources)
    return sources, known


def render_profile_markdown(data: bytes, profile: str, source: str = "document") -> bytes:
    """Select explicitly authored audience blocks; never guess which prose to redact."""
    if profile not in PROFILES:
        raise PackageError("지원하지 않는 전달 프로필")
    lines, active = [], None
    for line in data.decode("utf-8-sig").replace("\r\n", "\n").splitlines(keepends=True):
        marker = AUDIENCE_MARKER.fullmatch(line)
        if marker:
            audience, operation = marker.groups()
            if operation == "start":
                if active is not None:
                    raise PackageError(f"중첩 audience 마커: {source}")
                active = audience
            else:
                if active != audience:
                    raise PackageError(f"짝이 맞지 않는 audience 마커: {source}")
                active = None
        elif "<!-- mot6010:" in line:
            raise PackageError(f"지원하지 않는 audience 마커: {source}")
        elif active is None or active == profile:
            lines.append(line)
    if active is not None:
        raise PackageError(f"닫히지 않은 audience 마커: {source}")
    return "".join(lines).encode("utf-8")


def validate_mentor_files(files: dict[str, bytes]) -> None:
    """Fail closed on unselected development paths and internal collaboration data."""
    for name, data in files.items():
        path = PurePosixPath(name)
        if {"tests", "tools"}.intersection(path.parts) or path.name == ".gitattributes":
            raise PackageError(f"외부 전달 프로필에 허용하지 않는 경로: {name}")
        if name not in set(MENTOR_DOCUMENTS + PHOTOS + ("README.md", "VERSION.txt", "MANIFEST.json")) and not allowed_sketch_file(name, "mentor"):
            raise PackageError(f"외부 전달 프로필의 선정 대상이 아닌 파일: {name}")
        if path.suffix.lower() in SOURCE_SUFFIXES | {".txt"}:
            try:
                text = data.decode("utf-8")
            except UnicodeError as exc:
                raise PackageError(f"외부 전달 텍스트의 UTF-8 형식 오류: {name}") from exc
            if MENTOR_FORBIDDEN.search(text):
                # Only name the file, never echo a potentially private source line.
                raise PackageError(f"외부 전달 문서 또는 메타데이터에 내부 정보 잔여: {name}")


def rewrite_markdown(data: bytes, source: str, destination: str,
                     included: set[str], known: set[str], commit: str,
                     root: Path, profile: str = "internal") -> bytes:
    def rewrite(match: re.Match[str]) -> str:
        original = match["target"]
        angle = original.startswith("<") and original.endswith(">")
        target = original[1:-1] if angle else original
        url = urlsplit(target)
        if url.scheme or url.netloc or not url.path:
            return match.group(0)
        decoded = unquote(url.path)
        if decoded.startswith("/") or "\\" in decoded:
            raise PackageError(f"문서의 로컬 절대 경로: {source}")
        resolved = posixpath.normpath(posixpath.join(posixpath.dirname(source), decoded))
        if resolved == ".." or resolved.startswith("../"):
            raise PackageError(f"문서가 저장소 밖을 참조함: {source}")
        if resolved in included:
            rewritten = posixpath.relpath(resolved, posixpath.dirname(destination) or ".")
        else:
            if profile == "mentor":
                raise PackageError(f"외부 전달 문서 링크 대상 미포함: {source} -> {resolved}")
            is_directory = any(p.startswith(resolved.rstrip("/") + "/") for p in known)
            if resolved not in known and not is_directory:
                # A preview can link to a newly added but intentionally omitted document.
                path = safe_path(root, resolved)
                if not path.exists():
                    raise PackageError(f"문서 링크 대상 누락: {source} -> {resolved}")
                is_directory = path.is_dir()
            kind = "tree" if is_directory else "blob"
            rewritten = f"{REPOSITORY_URL}/-/{kind}/{commit}/{quote(resolved, safe='/')}"
        if url.query:
            rewritten += "?" + url.query
        if url.fragment:
            rewritten += "#" + url.fragment
        if angle or " " in rewritten:
            rewritten = "<" + rewritten + ">"
        return match["start"] + rewritten + match["end"]

    lines, fence = [], None
    for line in data.decode("utf-8-sig").replace("\r\n", "\n").splitlines(keepends=True):
        marker = re.match(r"^ {0,3}(`{3,}|~{3,})", line)
        if marker:
            token = marker[1]
            if fence is None:
                fence = token
            elif token[0] == fence[0] and len(token) >= len(fence):
                fence = None
            lines.append(line)
        elif fence is not None:
            lines.append(line)
        else:
            updated = LINK.sub(rewrite, line)
            lines.append(REFERENCE.sub(rewrite, updated))
    return "".join(lines).encode("utf-8")


def sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def archive_profile(manifest: dict) -> str:
    # Original internal manifests predate profiles. Also accept the manually
    # prepared, hash-only mentor manifests without inventing a commit for them.
    profile = manifest.get("profile", "internal" if "commit" in manifest else "mentor")
    if profile not in PROFILES:
        raise PackageError("ZIP manifest의 전달 프로필 오류")
    return profile


def validate_manifest(manifest: object) -> str:
    if not isinstance(manifest, dict) or not isinstance(manifest.get("files"), dict):
        raise PackageError("ZIP manifest 형식 오류")
    if type(manifest.get("format")) is not int or manifest["format"] != 1:
        raise PackageError("ZIP manifest 버전 오류")
    try:
        if not isinstance(manifest.get("package_date"), str):
            raise ValueError
        if date.fromisoformat(manifest["package_date"]).isoformat() != manifest["package_date"]:
            raise ValueError
    except ValueError as exc:
        raise PackageError("ZIP manifest 날짜 오류") from exc
    profile = archive_profile(manifest)
    if profile == "mentor":
        allowed = {"format", "profile", "package_state", "package_date", "package", "files"}
        if set(manifest) - allowed:
            raise PackageError("외부 전달 manifest에 허용하지 않는 메타데이터")
        if "profile" in manifest or "package_state" in manifest:
            state = manifest.get("package_state")
            if not isinstance(state, str) or state not in {"RELEASE", "PREVIEW"}:
                raise PackageError("외부 전달 manifest의 배포 상태 오류")
    for relative, record in manifest["files"].items():
        if not isinstance(relative, str) or not relative or "\\" in relative:
            raise PackageError("ZIP manifest 파일 경로 오류")
        path = PurePosixPath(relative)
        if not path.parts or path.is_absolute() or ".." in path.parts or path.as_posix() != relative or relative.endswith("/"):
            raise PackageError("ZIP manifest 파일 경로 오류")
        if not isinstance(record, dict) or set(record) != {"bytes", "sha256"}:
            raise PackageError("ZIP manifest 파일 기록 오류")
        if type(record["bytes"]) is not int or not 0 <= record["bytes"] <= MAX_FILE_BYTES:
            raise PackageError("ZIP manifest 파일 크기 오류")
        if not isinstance(record["sha256"], str) or not re.fullmatch(r"[0-9a-f]{64}", record["sha256"]):
            raise PackageError("ZIP manifest SHA256 형식 오류")
    return profile


def verify_archive(path: Path) -> dict:
    with zipfile.ZipFile(path) as archive:
        names = archive.namelist()
        if len(names) > 2000 or len(names) != len(set(names)):
            raise PackageError("ZIP 중복 항목 또는 파일 수 상한 초과")
        infos = archive.infolist()
        if any(info.file_size > MAX_FILE_BYTES for info in infos) or sum(info.file_size for info in infos) > MAX_TOTAL_BYTES:
            raise PackageError("ZIP 크기 상한 초과")
        if any((info.external_attr >> 16) & 0o170000 not in {0, 0o100000} for info in infos):
            raise PackageError("ZIP에 일반 파일이 아닌 항목이 있습니다.")
        if archive.testzip() is not None:
            raise PackageError("ZIP 중복 항목 또는 CRC 오류")
        for name in names:
            if PurePosixPath(name).is_absolute() or ".." in PurePosixPath(name).parts or "\\" in name:
                raise PackageError("ZIP 내부 경로 오류")
        manifests = [n for n in names if n.count("/") == 1 and n.endswith("/MANIFEST.json")]
        if len(manifests) != 1:
            raise PackageError("ZIP 최상위 manifest가 하나여야 합니다.")
        manifest_path = manifests[0]
        prefix = manifest_path.rsplit("/", 1)[0] + "/"
        try:
            manifest = json.loads(archive.read(manifest_path))
        except (ValueError, UnicodeError) as exc:
            raise PackageError("ZIP manifest JSON 형식 오류") from exc
        profile = validate_manifest(manifest)
        expected = {prefix + relative for relative in manifest["files"]}
        if set(names) != expected | {manifest_path}:
            raise PackageError("ZIP 파일 목록과 manifest 불일치")
        for relative, record in manifest["files"].items():
            data = archive.read(prefix + relative)
            if len(data) != record["bytes"] or sha256(data) != record["sha256"]:
                raise PackageError(f"ZIP 파일 해시 불일치: {relative}")
        if profile == "mentor":
            expected_prefix = f"MOT6010_Nano_GIGA_{manifest['package_date']}"
            if manifest.get("package_state") == "PREVIEW":
                expected_prefix += "_PREVIEW"
            if prefix != expected_prefix + "/":
                raise PackageError("외부 전달 ZIP의 최상위 경로와 날짜·배포 상태 불일치")
            files = {name[len(prefix):]: archive.read(name) for name in names}
            validate_mentor_files(files)
            if "profile" in manifest:
                try:
                    version = dict(line.split("=", 1) for line in files["VERSION.txt"].decode("utf-8").splitlines() if "=" in line)
                except (KeyError, UnicodeError) as exc:
                    raise PackageError("외부 전달 VERSION 형식 오류") from exc
                if any(version.get(key) != manifest[key] for key in ("profile", "package_state", "package_date")):
                    raise PackageError("외부 전달 VERSION과 manifest의 배포 상태 불일치")
        return manifest


def create_package(root: Path, output: Path, package_date: str | None = None,
                   allow_dirty: bool = False, profile: str = "internal") -> dict:
    if profile not in PROFILES:
        raise PackageError("지원하지 않는 전달 프로필")
    root = root.resolve()
    output = output.absolute()
    if output.suffix.lower() != ".zip":
        raise PackageError("--output은 .zip 파일이어야 합니다.")
    if output.is_symlink() or output.resolve().is_relative_to(root):
        raise PackageError("출력은 저장소 밖의 일반 파일 경로여야 합니다.")
    sidecar = Path(str(output) + ".sha256")
    if output.exists() or sidecar.exists():
        raise PackageError("기존 ZIP 또는 SHA256 파일을 덮어쓰지 않습니다.")
    commit = git(root, "rev-parse", "HEAD").decode("ascii").strip()
    dirty = bool(git(root, "status", "--porcelain", "--untracked-files=normal"))
    if dirty and not allow_dirty:
        raise PackageError("정식 묶음은 clean HEAD만 허용합니다. 검증용은 --allow-dirty를 사용하세요.")
    stamp = package_date or git(root, "show", "-s", "--format=%cs", commit).decode("ascii").strip()
    try:
        parsed_date = date.fromisoformat(stamp)
    except ValueError as exc:
        raise PackageError("날짜는 YYYY-MM-DD 형식이어야 합니다.") from exc
    if not 1980 <= parsed_date.year <= 2107:
        raise PackageError("ZIP 날짜는 1980~2107년 범위여야 합니다.")
    state = "WORKTREE_DIRTY_PREVIEW" if dirty else "COMMITTED_HEAD"
    sources, known = collect_sources(root, commit, dirty, profile)
    schemas = [json.loads(sources[f"{p}/csv_schema.json"]) for p in SKETCHES]
    if any(s.get("version") not in (2, 3) or s.get("field_count") != 49 or len(s.get("header", [])) != 49 for s in schemas):
        raise PackageError("지원하는 수집 시험용 v2/v3 49필드 스키마가 아닙니다.")
    protocol_version = schemas[0]["version"]
    if any(s["version"] != protocol_version for s in schemas):
        raise PackageError("Nano/GIGA 시험 프로토콜 버전이 다릅니다.")
    if schemas[0]["header"] != schemas[1]["header"]:
        raise PackageError("Nano/GIGA 시험 헤더가 다릅니다.")
    files = dict(sources)
    included = set(files)
    for name, data in sources.items():
        if name.endswith(".md"):
            selected = render_profile_markdown(data, profile, name)
            files[name] = rewrite_markdown(selected, name, name, included, known, commit, root, profile)
    selected_handoff = render_profile_markdown(sources[HANDOFF], profile, HANDOFF)
    files["README.md"] = rewrite_markdown(selected_handoff, HANDOFF, "README.md", included, known, commit, root, profile)
    invalid_fields = ("zero-filled; validity comes from status bits 1 (motion) and 2 (quality)"
                      if protocol_version == 3 else
                      "legacy sentinels -32768 (motion), -1 (quality); inspect status bits")
    verification = ("docs/validation/results/2026-10-30-MOT6010-CSV-v3.md; prior board checks: "
                    "docs/validation/results/2026-10-30-MOT6010-Nano-GIGA-전달.md"
                    if protocol_version == 3 else
                    "docs/validation/results/2026-10-30-MOT6010-Nano-GIGA-전달.md")
    version = (
        f"repository={REPOSITORY_URL}\ncommit={commit}\nsource_state={state}\npackage_date={stamp}\n"
        f"protocol=MOT6010 MultiRate CSV v{protocol_version}, 49 integer fields, collection trial only\n"
        f"invalid_fields={invalid_fields}\n"
        "motion_raw_range=-2048..2047; status_active_mask=1919; reserved_bit=128\n"
        "nano=Arduino Nano 33 IoT; arduino:samd@1.8.14; existing acquisition reference\n"
        "giga=Arduino GIGA R1 WiFi; arduino:mbed_giga@4.6.0; intermediate port; hardware not verified\n"
        f"verification=see {verification}\n"
        "future=Review the promised existing production code before integrating slip detection and revising CSV.\n"
        "Both sketches currently exclude slip detection. Compilation and mocks do not establish physical timing/recovery.\n"
    )
    files["VERSION.txt"] = version.encode("utf-8")
    manifest = {
        "format": 1, "repository": REPOSITORY_URL, "commit": commit,
        "source_state": state, "package_date": stamp,
        "files": {p: {"bytes": len(data), "sha256": sha256(data)} for p, data in sorted(files.items())},
        "source_sha256": {p: sha256(data) for p, data in sorted(sources.items())},
    }
    prefix = f"MOT6010_Nano_GIGA_{stamp}_{commit[:12]}" + ("_PREVIEW" if dirty else "")
    if profile == "mentor":
        package_state = "PREVIEW" if dirty else "RELEASE"
        general_version = version.split("protocol=", 1)[1]
        files["VERSION.txt"] = (
            f"package=MOT6010 Nano/GIGA collection handoff\nprofile=mentor\n"
            f"package_state={package_state}\npackage_date={stamp}\nprotocol={general_version}"
        ).encode("utf-8")
        manifest = {
            "format": 1, "profile": "mentor", "package_state": package_state,
            "package_date": stamp,
            "files": {p: {"bytes": len(data), "sha256": sha256(data)} for p, data in sorted(files.items())},
        }
        prefix = f"MOT6010_Nano_GIGA_{stamp}" + ("_PREVIEW" if dirty else "")
    files["MANIFEST.json"] = (json.dumps(manifest, ensure_ascii=False, indent=2) + "\n").encode("utf-8")
    if profile == "mentor":
        validate_mentor_files(files)
    output.parent.mkdir(parents=True, exist_ok=True)
    created = False
    sidecar_created = False
    try:
        with output.open("xb") as stream:
            created = True
            with zipfile.ZipFile(stream, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=9) as archive:
                for name, data in sorted(files.items()):
                    info = zipfile.ZipInfo(f"{prefix}/{name}", (parsed_date.year, parsed_date.month, parsed_date.day, 0, 0, 0))
                    info.create_system = 3
                    info.external_attr = (0o100755 if name.endswith(".sh") else 0o100644) << 16
                    info.compress_type = zipfile.ZIP_DEFLATED
                    archive.writestr(info, data)
        verify_archive(output)
        digest = sha256(output.read_bytes())
        with sidecar.open("x", encoding="utf-8") as stream:
            sidecar_created = True
            stream.write(f"{digest}  {output.name}\n")
    except BaseException:
        if created:
            output.unlink(missing_ok=True)
        if sidecar_created:
            sidecar.unlink(missing_ok=True)
        raise
    return {"output": str(output), "sha256": digest, "files": len(files), "commit": commit, "source_state": state, "profile": profile}


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, help="저장소 밖의 새 ZIP 파일 경로")
    parser.add_argument("--date", dest="package_date", help="재현용 YYYY-MM-DD (기본: HEAD 커밋 날짜)")
    parser.add_argument("--allow-dirty", action="store_true", help="검증용 미커밋 미리보기, PREVIEW로 명시")
    parser.add_argument("--profile", choices=PROFILES, help="생성 프로필 (기본 internal, 외부 전달은 mentor)")
    parser.add_argument("--verify", type=Path, help="기존 ZIP의 CRC·파일 목록·manifest SHA256만 검사")
    args = parser.parse_args()
    try:
        if args.verify:
            if args.output or args.allow_dirty or args.package_date or args.profile:
                parser.error("--verify는 생성 옵션과 함께 사용하지 않습니다.")
            manifest = verify_archive(args.verify)
            result = {"verified": str(args.verify), "files": len(manifest["files"]), "profile": archive_profile(manifest)}
            for key in ("commit", "source_state", "package_state"):
                if key in manifest:
                    result[key] = manifest[key]
        else:
            if not args.output:
                parser.error("--output 또는 --verify가 필요합니다.")
            result = create_package(Path(__file__).resolve().parents[1], args.output, args.package_date, args.allow_dirty,
                                    args.profile or "internal")
        print(json.dumps(result, ensure_ascii=False))
        return 0
    except (PackageError, OSError, UnicodeError, json.JSONDecodeError, zipfile.BadZipFile) as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
