"""Saved, backend-managed scenario presets. Imported Python is parsed, never executed.

Only the two reviewed originals or a literal SCENARIO configuration select an
installed template. Neither a source path nor imported code becomes an entrypoint.
"""
from __future__ import annotations

import ast
import copy
from dataclasses import asdict
import hashlib
import json
from pathlib import Path
import re

from core.control.hold_policy import FeedbackController, HoldCycle, HoldPolicySettings
from core.control.service import integer
from core.launcher.registry import ScenarioSpec
from core.launcher.run_state import scenario_phases
from core.profiles.service import atomic_json

FORMAT = "tactile-managed-scenario-v1"
MAX_SOURCE_BYTES = 128 * 1024
MAX_ENTRIES = 100
SAVED_ID = re.compile(r"user-scenario-([1-9][0-9]{0,5})")
SENSOR = re.compile(r"sensor:[A-Za-z0-9_-]{1,64}")
GRASP_LOSS_DEMOS = {
    "demo_01_egg_light_off.py": "pick-place-1cycle-v1",
    "demo_04_cylinder_water_off.py": "hold-arm-v1",
}
# SHA-256 of the user-supplied, reviewed sources, with BOM/CRLF normalized.
# Renaming an original is allowed; editing its behavior requires a managed config.
ORIGINALS = {
    "77bea8c30510fa753411291e7153e23cad672276b568e5dc4947b2b365fd3063": "hold-arm-v1",
    "80b93b9be1656fd68bc639a6c1ca6959a98fb100178aea9add2e559e45bcd60f": "pick-place-1cycle-v1",
}

# Exact shipped 379 preset contents, including the auto-home cylinder revision.
# The digest survives renaming and normal calibration through the library API.
LEGACY_DEMO_TEMPLATES = {
    "3cb9746d73de3770b0611d2ff9315dde934e86ef184361067335e0281d8c58d9": "pick-place-1cycle-v1",
    "2bff9eb16677455396040e1f68d3607eb8cfecd75852f652b50d916e83453d05": "pick-place-1cycle-v1",
    "a2596f6d0a4c3f3686d3639b5d0a53d35dd9646ee3af4c4909984f0d67ac3f0a": "pick-place-1cycle-v1",
    "75010a121fff1d8d8a5d26ee820e54e0944ccb3d8dd129e23dddd9feeb71436d": "hold-arm-v1",
    "18726d7500831ee1ab8f9df3fde4acf98bb974a177a2a2510e9be4bb3cb0cbb0": "hold-arm-v1",
    "c5344cf36970328869887f03d835a91bff15914481994d7332fbebd04f21ad84": "hold-arm-v1",
    "c30322f5f17d80ea2291d25a39146d41544de5ff0810f428321348c86f87ab27": "hold-arm-v1",
}


def _effective_entry(entry):
    """Apply new defaults to the five reviewed presets without rewriting saved profiles."""
    result = copy.deepcopy(entry)
    template = result["template_id"]
    if (result["source_kind"] == "managed_config"
            and LEGACY_DEMO_TEMPLATES.get(result["source_sha256"]) == template):
        args = result["args"]
        if args.get("require_home") is True:
            args.setdefault("auto_return_home", True)
        if template == "pick-place-1cycle-v1":
            args.setdefault("finish_at_place_above", True)
        elif args.get("hold_seconds") == 0 and "release_after_hold" not in args:
            args.update(hold_seconds=30.0, release_after_hold=True)
    return result


def template_info(template_id):
    from scenarios import hold, pick_place_1cycle, return_home
    modules = {"hold-arm-v1": (hold, hold.HoldPlan),
               "pick-place-1cycle-v1": (pick_place_1cycle, pick_place_1cycle.PickPlacePlan),
               "return-home-v1": (return_home, return_home.ReturnHomePlan)}
    if not isinstance(template_id, str) or template_id not in modules:
        raise ValueError("지원하는 관리형 시나리오는 Hold, Pick-place, 초기 위치 복귀입니다")
    module, plan = modules[template_id]
    return ScenarioSpec.from_dict(module.SPEC), plan, copy.deepcopy(module.CORRECTION_DEFAULTS)


def validate_correction(value, defaults=None):
    """A saved preset changes no active policy or verified equipment limits."""
    if not isinstance(value, dict) or set(value) - {"source", "policy", "force", "max_close_delta", "settings"}:
        raise ValueError("시나리오 보정 설정의 항목을 확인하세요")
    result = copy.deepcopy(defaults or {})
    old_settings = result.pop("settings", {})
    result.update(copy.deepcopy(value))
    if "source" in result and (not isinstance(result["source"], str) or not SENSOR.fullmatch(result["source"])):
        raise ValueError("보정 센서 출처는 sensor:장치이름 형식입니다")
    if "policy" in result and result["policy"] not in ("hold_motion", "bounded_step"):
        raise ValueError("지원하지 않는 보정 정책입니다")
    if "force" in result:
        integer(result["force"], "force", 0, 100)
    if "max_close_delta" in result:
        integer(result["max_close_delta"], "max_close_delta", 0, 1000)
    settings = value.get("settings", {})
    if not isinstance(settings, dict):
        raise ValueError("Motion 보정 설정은 객체여야 합니다")
    settings = {**old_settings, **settings}
    if result.get("policy") == "bounded_step":
        if value.get("settings"):
            raise ValueError("Motion 설정은 hold_motion 정책에서만 사용할 수 있습니다")
        result.pop("settings", None)
    elif settings or result.get("policy") == "hold_motion":
        # The one user-visible maximum is also the score policy's maximum.
        if "max_close_delta" in result:
            settings["position_feedback_max_close_delta"] = result["max_close_delta"]
        try:
            result["settings"] = asdict(HoldPolicySettings(**settings))
        except TypeError as exc:
            raise ValueError("지원하지 않는 Motion 보정 설정입니다") from exc
    return result


def validate_args(template_id, args):
    spec, plan, _ = template_info(template_id)
    if not isinstance(args, dict):
        raise ValueError("시나리오 인자는 객체여야 합니다")
    checked = spec.check_args(args)
    # Keep previously absent optional poses and switches absent in saved profiles.
    optional_switches = ("auto_return_home", "finish_at_place_above", "release_after_hold", "start_from_current",
                         "allow_grasp_loss", "lower_at_lift_speed")
    return {name: value for name, value in asdict(plan(**checked)).items()
            if value is not None and (name in checked or name not in optional_switches)}


def template_correction(template_id, value, defaults=None):
    if template_id == "return-home-v1":
        if value != {}:
            raise ValueError("초기 위치 복귀 시나리오는 그리퍼 보정 설정을 사용하지 않습니다")
        return {}
    return validate_correction(value, defaults)


def allows_grasp_loss(template_id, file_name, correction):
    settings = correction.get("settings", {})
    return (GRASP_LOSS_DEMOS.get(file_name) == template_id and correction.get("policy") == "hold_motion"
            and settings.get("enable_position_feedback") is False
            and settings.get("enable_position_relaxation") is False)


def validate_profile(template_id, file_name, args, correction):
    if args.get("allow_grasp_loss") is True and not allows_grasp_loss(template_id, file_name, correction):
        raise ValueError("파지 실패 후 계속 진행은 보정 OFF 계란·실린더 시연 설정에서만 허용됩니다")
    if correction.get("policy") == "hold_motion":
        FeedbackController(HoldPolicySettings(**correction["settings"])).arm(
            HoldCycle(args["grasp_position"], correction["force"], correction["max_close_delta"]), 0)


def inspect_file(file_name, content):
    if (not isinstance(file_name, str) or not 1 <= len(file_name) <= 255
            or file_name in (".", "..") or any(c in file_name for c in ("/", "\\", "\x00"))
            or any(ord(c) < 32 for c in file_name) or not file_name.lower().endswith(".py")):
        raise ValueError("경로가 아닌 Python 파일 이름(.py)을 선택하세요")
    if not isinstance(content, str) or not content or len(content.encode("utf-8")) > MAX_SOURCE_BYTES:
        raise ValueError("Python 시나리오 파일은 비어 있지 않은 128 KiB 이하 파일이어야 합니다")
    normalized = content.lstrip("\ufeff").replace("\r\n", "\n")
    digest = hashlib.sha256(normalized.encode("utf-8")).hexdigest()
    template_id = ORIGINALS.get(digest)
    source_kind = "reviewed_original" if template_id else "managed_config"
    if template_id:
        args, correction = {}, {}
    else:
        try:
            module = ast.parse(normalized)
            statements = list(module.body)
            if statements and isinstance(statements[0], ast.Expr) and isinstance(statements[0].value, ast.Constant) \
                    and isinstance(statements[0].value.value, str):
                statements.pop(0)
            if (len(statements) != 1 or not isinstance(statements[0], ast.Assign)
                    or len(statements[0].targets) != 1 or not isinstance(statements[0].targets[0], ast.Name)
                    or statements[0].targets[0].id != "SCENARIO"):
                raise ValueError("SCENARIO 리터럴 설정이 필요합니다")
            data = ast.literal_eval(statements[0].value)
            if (not isinstance(data, dict) or set(data) - {"format", "template_id", "args", "correction"}
                    or data.get("format") != FORMAT):
                raise ValueError("관리형 시나리오 형식이 다릅니다")
            template_id, args, correction = data.get("template_id"), data.get("args", {}), data.get("correction", {})
        except (SyntaxError, ValueError, TypeError, RecursionError, MemoryError) as exc:
            raise ValueError("검토된 원본 또는 SCENARIO 설정 파일을 사용하세요. 센서·그리퍼를 직접 제어하는 "
                             "임의 Python 코드는 등록하지 않습니다. pc/scenarios/examples 예제를 참고하세요") from exc
    _, _, defaults = template_info(template_id)
    args, correction = validate_args(template_id, args), template_correction(template_id, correction, defaults)
    validate_profile(template_id, file_name, args, correction)
    return {"file_name": file_name, "template_id": template_id, "args": args,
            "correction": correction, "source_kind": source_kind, "source_sha256": digest}


class ScenarioLibrary:
    def __init__(self, root):
        self.path = Path(root) / "scenarios" / "library.json"
        self.entries = {}
        self.next_number = 1
        if self.path.exists():
            data = json.loads(self.path.read_text(encoding="utf-8"))
            if (not isinstance(data, dict) or data.get("format") != FORMAT
                    or type(data.get("next_number")) is not int or data["next_number"] < 1
                    or not isinstance(data.get("entries"), list) or len(data["entries"]) > MAX_ENTRIES):
                raise ValueError("저장된 시나리오 목록의 형식이 올바르지 않습니다")
            for entry in data["entries"]:
                self._check_entry(entry)
                sid = entry["scenario_id"]
                if sid in self.entries:
                    raise ValueError("저장된 시나리오 ID가 중복됩니다")
                self.entries[sid] = copy.deepcopy(entry)
            self.next_number = data["next_number"]
            if any(int(SAVED_ID.fullmatch(sid)[1]) >= self.next_number for sid in self.entries):
                raise ValueError("저장된 시나리오 번호가 올바르지 않습니다")

    @staticmethod
    def _check_entry(entry):
        if (not isinstance(entry, dict) or not isinstance(entry.get("scenario_id"), str)
                or not SAVED_ID.fullmatch(entry["scenario_id"]) or type(entry.get("revision")) is not int
                or entry["revision"] < 1 or not isinstance(entry.get("display_name"), str)
                or not 1 <= len(entry["display_name"].strip()) <= 100
                or any(ord(c) < 32 for c in entry["display_name"])
                or not isinstance(entry.get("file_name"), str) or not 1 <= len(entry["file_name"]) <= 255
                or not entry["file_name"].lower().endswith(".py")
                or any(c in entry["file_name"] for c in ("/", "\\", "\x00"))
                or any(ord(c) < 32 for c in entry["file_name"])
                or entry.get("source_kind") not in ("reviewed_original", "managed_config")
                or not isinstance(entry.get("source_sha256"), str)
                or not re.fullmatch(r"[a-f0-9]{64}", entry["source_sha256"])):
            raise ValueError("저장된 시나리오 정보가 올바르지 않습니다")
        normalized = validate_args(entry.get("template_id"), entry.get("args"))
        correction = template_correction(entry.get("template_id"), entry.get("correction"))
        if entry.get("template_id") != "return-home-v1" and not {"policy", "force", "max_close_delta"} <= correction.keys():
            raise ValueError("저장된 시나리오 보정 설정이 누락됐습니다")
        if normalized != entry["args"] or correction != entry["correction"]:
            raise ValueError("저장된 시나리오 설정이 올바르지 않습니다")
        validate_profile(entry["template_id"], entry["file_name"], normalized, correction)

    def get(self, sid):
        entry = self.entries.get(sid) if isinstance(sid, str) else None
        return _effective_entry(entry) if entry is not None else None

    def view(self, entry):
        entry = _effective_entry(entry)
        spec, _, _ = template_info(entry["template_id"])
        auto_home = entry["args"].get("auto_return_home") is True
        phases = scenario_phases(spec, entry["args"], auto_home_active=auto_home, auto_open_active=auto_home)
        return {**entry, "saved": True, "listed": True, "version": str(entry["revision"]),
                "args_schema": copy.deepcopy(spec.args_schema), "required_roles": list(spec.required_roles),
                "contexts": list(spec.contexts), "phases": list(phases)}

    def list(self, caller):
        return [self.view(entry) for entry in self.entries.values()
                if "source" not in entry["correction"] or caller.allows(entry["correction"]["source"])]

    def _entry_for_edit(self, body, caller):
        entry = self.get(body.get("scenario_id"))
        if entry is None:
            raise ValueError("저장된 시나리오를 찾을 수 없습니다. 목록을 다시 불러오세요")
        source = entry["correction"].get("source")
        if source and not caller.allows(source):
            raise ValueError("허용 범위 밖의 보정 센서입니다")
        expected_revision = body.get("expected_revision")
        if type(expected_revision) is not int or expected_revision != entry["revision"]:
            raise ValueError("시나리오 설정이 변경됐습니다. 목록을 다시 불러오세요")
        return entry

    def _store(self, entries, next_number):
        atomic_json(self.path, {"format": FORMAT, "next_number": next_number, "entries": list(entries.values())})
        self.entries, self.next_number = entries, next_number

    def save(self, body, caller):
        sid = body.get("scenario_id")
        previous = self._entry_for_edit(body, caller) if sid is not None else None
        replaces_file = "content" in body or "file_name" in body
        args_patch = body.get("args")
        if "args" in body:
            if previous is None or previous["template_id"] not in ("hold-arm-v1", "pick-place-1cycle-v1"):
                raise ValueError("저장된 Hold·Pick-place 시나리오의 파지 인자만 편집할 수 있습니다")
            if replaces_file:
                raise ValueError("시나리오 파일 교체와 파지 인자 편집을 한 요청에서 할 수 없습니다")
            if not isinstance(args_patch, dict) or not args_patch or set(args_patch) - {"grasp_position", "initial_force"}:
                raise ValueError("파지 위치와 초기 파지 힘만 편집할 수 있습니다")
        if replaces_file:
            draft = inspect_file(body.get("file_name"), body.get("content"))
        elif previous is not None:
            draft = {k: copy.deepcopy(previous[k]) for k in (
                "template_id", "file_name", "args", "correction", "source_kind", "source_sha256")}
            if args_patch is not None:
                draft["args"] = validate_args(draft["template_id"], {**draft["args"], **args_patch})
        else:
            raise ValueError("등록할 Python 파일을 먼저 불러오세요")
        # Preserve other saved policy values when updating a subset. An omitted
        # source means use the current unique workspace assignment, not an old source.
        if "correction" in body:
            defaults = copy.deepcopy(draft["correction"])
            defaults.pop("source", None)
            draft["correction"] = template_correction(draft["template_id"], body["correction"], defaults)
        source = draft["correction"].get("source")
        if source and not caller.allows(source):
            raise ValueError("허용 범위 밖의 보정 센서입니다")
        name = body.get("display_name", previous["display_name"] if previous else "")
        if not isinstance(name, str) or len(name.strip()) > 100 or any(ord(c) < 32 for c in name):
            raise ValueError("시나리오 이름은 100자 이내로 입력하세요")
        if previous is None and len(self.entries) >= MAX_ENTRIES:
            raise ValueError("저장 시나리오는 최대 100개입니다")
        number = int(SAVED_ID.fullmatch(sid)[1]) if previous else self.next_number
        entry = {**draft, "scenario_id": sid if previous else f"user-scenario-{number}",
                 "display_name": name.strip() or f"자체 시나리오{number}",
                 "revision": previous["revision"] + 1 if previous else 1}
        self._check_entry(entry)
        entries = {**self.entries, entry["scenario_id"]: entry}
        next_number = self.next_number if previous else number + 1
        self._store(entries, next_number)
        return self.view(entry)

    def delete(self, body, caller):
        entry = self._entry_for_edit(body, caller)
        sid = entry["scenario_id"]
        entries = dict(self.entries)
        del entries[sid]
        self._store(entries, self.next_number)
        return {"scenario_id": sid, "revision": entry["revision"]}
