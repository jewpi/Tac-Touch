"""시나리오 등록 목록과 실행 ID (런처·시나리오 계약 1절).

실행 템플릿 목록은 배포·설치 설정이 소유한다. 사용자 이름·보정 프리셋은 application.scenario_library에서 관리한다. API로 임의 경로·셸 문자열·환경변수를 받아 실행하지 않는다.
"""

from __future__ import annotations

from dataclasses import dataclass
import json
import math
from pathlib import Path
import re
import sys
import uuid

ID_RE = re.compile(r"[a-z0-9][a-z0-9_.-]{0,63}")
ROLE_RE = re.compile(r"[a-z][a-z0-9_]{0,31}")
CONTEXTS = ("live", "replay", "mock")
ARG_TYPES = {"integer": int, "number": (int, float), "boolean": bool, "string": str}
JSON_SAFE_INT = 2**53 - 1
MAX_ARG_STRING = 256


def _finite_number(value) -> bool:
    if type(value) is int:  # 큰 정수는 float 변환에서 OverflowError가 나므로 범위로만 본다
        return abs(value) <= JSON_SAFE_INT
    return type(value) is float and math.isfinite(value)


@dataclass(frozen=True)
class ScenarioSpec:
    scenario_id: str
    version: str
    entrypoint: tuple[str, ...]  # 설치 때 검증한 실행 파일과 고정 인자. 셸을 거치지 않는다
    args_schema: dict  # {이름: {"type", "required"?, "min"?, "max"?, "max_length"?}}
    required_roles: tuple[str, ...]  # 예: ("robot", "gripper")
    contexts: tuple[str, ...]
    phases: tuple[str, ...]  # 허용 단계 순서. phase_changed는 다음 칸으로만 간다
    barrier_phase: str | None = None  # 이 단계로 가기 전 파지 인계 applied + 감지 준비가 필요하다(예: LIFT)
    listed: bool = True  # 표시용. False면 GUI 목록에서 숨긴다. 실행 권한은 막지 않는다(CLI·MCP start 가능)

    @classmethod
    def from_dict(cls, entry: dict, python: str = sys.executable) -> ScenarioSpec:
        if not isinstance(entry, dict):
            raise ValueError("등록 항목은 JSON 객체")
        sid, version = entry.get("scenario_id"), entry.get("version")
        if not isinstance(sid, str) or not ID_RE.fullmatch(sid):
            raise ValueError(f"scenario_id 형식: {sid!r}")
        if not isinstance(version, str) or not version:
            raise ValueError(f"{sid}: version 필요")
        argv = entry.get("entrypoint")
        if not isinstance(argv, list) or not argv or not all(isinstance(a, str) and a for a in argv):
            raise ValueError(f"{sid}: entrypoint는 비어 있지 않은 문자열 목록")
        argv = [python if a == "{python}" else a for a in argv]  # 설치 PC의 파이썬 경로만 치환한다
        if not Path(argv[0]).is_absolute() or not Path(argv[0]).is_file():
            raise ValueError(f"{sid}: entrypoint 실행 파일이 없거나 절대 경로가 아님")
        schema = entry.get("args_schema", {})
        if not isinstance(schema, dict):
            raise ValueError(f"{sid}: args_schema는 객체")
        for name, rule in schema.items():
            if not isinstance(rule, dict) or rule.get("type") not in ARG_TYPES:
                raise ValueError(f"{sid}: 인자 {name}의 type은 {sorted(ARG_TYPES)} 중 하나")
            for bound in ("min", "max"):
                if bound in rule and not _finite_number(rule[bound]):
                    raise ValueError(f"{sid}: 인자 {name}의 {bound}는 유한한 숫자")
            if "max_length" in rule:
                limit = rule["max_length"]
                if rule["type"] != "string" or type(limit) is not int or not 1 <= limit <= 4096:
                    raise ValueError(f"{sid}: 인자 {name}의 max_length는 문자열에 적용할 1~4096 사이 정수")
        roles = entry.get("required_roles")
        if not isinstance(roles, list) or not roles or not all(isinstance(r, str) and ROLE_RE.fullmatch(r)
                                                               for r in roles) or len(set(roles)) != len(roles):
            raise ValueError(f"{sid}: required_roles는 겹치지 않는 역할 이름 목록")
        contexts = entry.get("contexts")
        if not isinstance(contexts, list) or not contexts or not set(contexts) <= set(CONTEXTS):
            raise ValueError(f"{sid}: contexts는 {CONTEXTS} 중에서")
        phases = entry.get("phases")
        if not isinstance(phases, list) or not phases or not all(isinstance(p, str) and p for p in phases) \
                or len(set(phases)) != len(phases):
            raise ValueError(f"{sid}: phases는 겹치지 않는 단계 이름 목록")
        barrier = entry.get("barrier_phase")
        if barrier is not None and barrier not in phases[1:]:
            raise ValueError(f"{sid}: barrier_phase는 첫 단계가 아닌 phases 중 하나")
        listed = entry.get("listed", True)
        if type(listed) is not bool:
            raise ValueError(f"{sid}: listed는 true/false")
        return cls(sid, version, tuple(argv), dict(schema), tuple(roles), tuple(contexts), tuple(phases), barrier,
                   listed)

    def check_args(self, args) -> dict:
        """등록 스키마 밖 인자·누락·형식·범위를 거절한다. 검증한 사본을 돌려준다."""
        if not isinstance(args, dict):
            raise ValueError("args는 JSON 객체")
        extra = set(args) - set(self.args_schema)
        if extra:
            raise ValueError(f"등록되지 않은 인자: {sorted(extra)}")
        for name, rule in self.args_schema.items():
            if name not in args:
                if rule.get("required"):
                    raise ValueError(f"필수 인자 누락: {name}")
                continue
            value = args[name]
            kind = ARG_TYPES[rule["type"]]
            if type(value) is bool and rule["type"] != "boolean" or not isinstance(value, kind):
                raise ValueError(f"인자 {name}의 형식은 {rule['type']}")
            if isinstance(value, str) and len(value) > rule.get("max_length", MAX_ARG_STRING):
                raise ValueError(f"인자 {name}이 너무 김")
            if rule["type"] in ("integer", "number"):
                if not _finite_number(value):
                    raise ValueError(f"인자 {name}이 JSON 숫자 범위 밖")
                if "min" in rule and value < rule["min"] or "max" in rule and value > rule["max"]:
                    raise ValueError(f"인자 {name}이 허용 범위 밖")
        return dict(args)


def load_registry(path: Path, python: str = sys.executable) -> dict[str, ScenarioSpec]:
    """{"scenarios": [항목, ...]} → {scenario_id: ScenarioSpec}. 형식이 하나라도 틀리면 전체를 거절한다."""
    data = json.loads(Path(path).read_text(encoding="utf-8"))
    entries = data.get("scenarios") if isinstance(data, dict) else None
    if not isinstance(entries, list):
        raise ValueError('등록 목록은 {"scenarios": [...]}')
    specs = [ScenarioSpec.from_dict(e, python) for e in entries]
    registry = {s.scenario_id: s for s in specs}
    if len(registry) != len(specs):
        raise ValueError("scenario_id가 겹침")
    return registry


def check_mounts(mounts) -> dict[str, str]:
    """설치 매핑의 장착 관계 {그리퍼 source: 팔 source}. 팔 하나에 그리퍼 하나, 같은 source가 양쪽에 오지 않는다."""
    if not isinstance(mounts, dict) or not all(isinstance(g, str) and g and isinstance(r, str) and r
                                               for g, r in mounts.items()):
        raise ValueError("mounts는 {그리퍼 source: 팔 source} 객체")
    if len(set(mounts.values())) != len(mounts) or set(mounts) & set(mounts.values()):
        raise ValueError("mounts: 팔 하나에 그리퍼 하나, 같은 source가 그리퍼·팔 양쪽에 올 수 없음")
    return dict(mounts)


def new_run_id() -> str:
    """실행마다 새로 발급한다. "r" + UUID 문자열."""
    return "r" + str(uuid.uuid4())
