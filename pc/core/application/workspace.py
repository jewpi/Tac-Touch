"""Persist only validated installation drafts, never UI/runtime authority."""

import copy
import hashlib
import json
import re

from core.profiles.service import key, vector

MY_FEEDBACK_PART_ID = re.compile(r"[A-Za-z0-9_]{1,256}")
MAX_MY_FEEDBACK_PARTS = 64


def correction_assignment(workspace, source, gripper_key="gripper0"):
    """Resolve existing board/group assignments; display rotations never define sensor axes."""
    board = source.removeprefix("sensor:")
    groups = [g for g in workspace["groups"] if g["board"] == board]
    if not groups:
        return None  # Preserve the separate legacy profile path only for boards without workspace groups.
    result = {"origin": "workspace", "source": source, "status": "blocked", "gripper_id": None,
              "mechanism_id": None, "groups": [g["id"] for g in groups], "channels": [], "detail": ""}
    result["revision"] = hashlib.sha256(json.dumps(
        {"groups": groups, "mechanisms": workspace["mechanisms"], "gripper_key": gripper_key},
        sort_keys=True, separators=(",", ":")).encode()).hexdigest()
    def blocked(detail):
        return {**result, "detail": detail}
    if any(not g.get("mechanismId") or not g.get("link") for g in groups):
        return blocked("이 보드의 센서 그룹을 모두 사용할 그리퍼의 링크에 배정하세요")
    targets = {g["mechanismId"] for g in groups}
    if len(targets) != 1:
        return blocked("한 보드의 보정 센서를 여러 기구에 나눠 배정할 수 없습니다")
    mechanisms = workspace["mechanisms"]
    mechanism = next((m for m in mechanisms if m["id"] in targets), None)
    candidates = [m for m in mechanisms if m["model"].casefold() in ("ag95", "ag-160-95")
                  or str(m.get("feedbackSource", "")).startswith("gripper:")]
    if mechanism not in candidates:
        return blocked("센서 그룹을 로봇팔이 아닌 제어할 그리퍼 기구에 배정하세요")
    named = [m for m in candidates if gripper_key in (m["id"], m["name"])]
    observed = [m for m in candidates if m.get("feedbackSource") == "gripper:ag95"]
    selected = named if named else observed if observed else candidates
    if len(selected) != 1 or selected[0]["id"] != mechanism["id"]:
        return blocked("제어할 그리퍼 기구를 구분할 수 없습니다. 기구 이름이나 그리퍼 상태 수신원을 확인하세요")
    for group in groups:
        for channel in group["channels"]:
            if group.get("kinds", {}).get(str(channel)) != "shear":
                return blocked("자동 보정에는 전단 센서 채널로 구성한 그룹이 필요합니다")
            result["channels"].append({"source": source, "channel_id": channel, "tip": f"{board}/{group['id']}"})
    return {**result, "status": "assigned", "gripper_id": gripper_key,
            "mechanism_id": mechanism["id"], "detail": "기존 센서 배정 사용"}


def text(value, name, maximum=128):
    if not isinstance(value, str) or not value.strip() or not 1 <= len(value) <= maximum:
        raise ValueError(f"{name}: 문자열 1~{maximum}자 필요")
    return value


def texts(values, name):
    if not isinstance(values, list) or len(values) > 256:
        raise ValueError(f"{name}: 문자열 배열 최대 256개")
    return [text(value, name) for value in values]


def feedback_source(value, name):
    role, _, identity = text(value, name, 72).partition(":")
    if role not in ("robot", "gripper"):
        raise ValueError("기구 상태 수신원은 robot 또는 gripper여야 합니다")
    return f"{role}:{key(identity, name)}"


def validate_my_feedback_sources(model, sources):
    name = "mechanism.myFeedbackSources"
    if not model.startswith("my:") or not isinstance(sources, dict) or len(sources) > MAX_MY_FEEDBACK_PARTS:
        raise ValueError(f"{name}: MY 기구의 부품별 수신원 객체 필요")
    seen = set()
    for part, source in sources.items():
        if not isinstance(part, str) or not MY_FEEDBACK_PART_ID.fullmatch(part):
            raise ValueError(f"{name}: 올바른 부품 관절 ID 필요")
        source = feedback_source(source, name)
        if source in seen:
            raise ValueError(f"{name}: 같은 기구에서 수신원 중복 지정 불가")
        seen.add(source)


def validate_workspace(value):
    if not isinstance(value, dict) or set(value) - {"mechanisms", "groups"}:
        raise ValueError("workspace는 mechanisms와 groups로 구성")
    result = copy.deepcopy({"mechanisms": value.get("mechanisms", []), "groups": value.get("groups", [])})
    for name, maximum in (("mechanisms", 64), ("groups", 256)):
        items = result[name]
        if not isinstance(items, list) or len(items) > maximum or any(not isinstance(item, dict) for item in items):
            raise ValueError(f"workspace.{name}: 객체 배열, 최대 {maximum}개")
        identities = [key(item.get("id"), f"{name}.id") for item in items]
        if len(set(identities)) != len(identities):
            raise ValueError(f"workspace.{name}: 고유한 id 필요")
    mechanisms = {item["id"]: item for item in result["mechanisms"]}
    for item in mechanisms.values():
        text(item.get("name"), "mechanism.name", 120)
        model = text(item.get("model"), "mechanism.model", 160)
        texts(item.get("links"), "mechanism.links")
        if "emptied" in item:
            texts(item["emptied"], "mechanism.emptied")
        feedback = item.get("feedbackSource")
        if feedback is not None:
            feedback_source(feedback, "mechanism.feedbackSource")
        if "myFeedbackSources" in item:
            validate_my_feedback_sources(model, item["myFeedbackSources"])
        control = item.get("control", {"state": "none", "port": None})
        if not isinstance(control, dict) or control.get("state") not in ("none", "connecting", "mock"):
            raise ValueError("mechanism.control 형식 오류")
        if control.get("port") is not None:
            text(control["port"], "control.port", 512)
        item["control"] = {"state": "none", "port": None}
        parent = item.get("parent")
        if parent is not None:
            if not isinstance(parent, dict) or parent.get("id") not in mechanisms or parent["id"] == item["id"]:
                raise ValueError("기구의 부모가 없거나 자기 자신임")
            if mechanisms[parent["id"]].get("parent") is not None:
                raise ValueError("기구 장착은 한 단계만 지원하며 순환할 수 없음")
            text(parent.get("link"), "parent.link")
            for field in ("xyz", "rpy"):
                if field in parent:
                    vector(parent[field], f"parent.{field}")
    occupied = set()
    for group in result["groups"]:
        text(group.get("name"), "group.name", 120)
        key(group.get("board"), "group.board")
        for field in ("rows", "cols"):
            if type(group.get(field)) is not int or not 1 <= group[field] <= 256:
                raise ValueError(f"group.{field}: 1~256 정수 필요")
        channels = group.get("channels")
        if not isinstance(channels, list) or not 1 <= len(channels) <= min(256, group["rows"] * group["cols"]):
            raise ValueError("group.channels 수가 격자 크기와 맞지 않음")
        if any(type(channel) is not int or not 0 <= channel <= 255 for channel in channels) or len(set(channels)) != len(channels):
            raise ValueError("group.channels: 중복 없는 0~255 정수 필요")
        for channel in channels:
            slot = (group["board"], channel)
            if slot in occupied:
                raise ValueError("수집 보드의 채널이 여러 그룹에 중복 배정됨")
            occupied.add(slot)
        kinds = group.get("kinds")
        if not isinstance(kinds, dict) or len(kinds) > 256 or any(not str(channel).isdigit() or not 0 <= int(channel) <= 255 or str(int(channel)) != str(channel) or
                kind not in ("shear", "pressure", "force", "vibration", "temperature") for channel, kind in kinds.items()):
            raise ValueError("group.kinds 형식 오류")
        if "mechanismId" not in group or "link" not in group:
            raise ValueError("group.mechanismId와 link는 문자열 또는 null로 명시")
        if group.get("mechanismId") is not None and group["mechanismId"] not in mechanisms:
            raise ValueError("그룹을 배정한 기구가 없음")
        for field in ("link", "slot"):
            if group.get(field) is not None:
                text(group[field], f"group.{field}")
        mount = group.get("mount")
        if mount is not None:
            if not isinstance(mount, dict) or mount.get("face") not in ("+X", "-X", "+Y", "-Y", "+Z", "-Z"):
                raise ValueError("group.mount.face 형식 오류")
            text(mount.get("link"), "group.mount.link")
            vector(mount.get("position"), "group.mount.position")
            vector(mount.get("rotation"), "group.mount.rotation")
            if group.get("mechanismId") is None or group.get("link") != mount["link"]:
                raise ValueError("group.mount는 배정된 기구·링크와 일치해야 함")
        if "product" in group:
            raise ValueError("제품 센서 배치는 installations 정본으로 저장")
    if len(json.dumps(result, allow_nan=False).encode("utf-8")) > 48 * 1024:
        raise ValueError("workspace 최대 크기는 48 KiB")
    return result
