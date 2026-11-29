"""scenario/event 본문 형식 검사와 거절 오류 (런처·시나리오 계약 4절). 실행 상태와 대조하는 검사는 runs.py가 한다."""

from __future__ import annotations

JSON_SAFE_INT = 2**53 - 1
MAX_TEXT = 256
EVENT_FIELDS = ("run_id", "event_seq", "name", "phase", "target_source", "robot_source", "grasp_id", "handover_gen",
                "occurred_mono_us", "data")
DATA_FIELDS = {"phase_changed": ("from_phase", "to_phase"), "move_started": ("move_id", "target_ref"),
               "move_arrived": ("move_id", "observation_ref"),
               "initial_grasp": ("observation_ref", "approved_target_ref"),
               "grasp_ready": ("observation_ref", "inputs"), "release_requested": ("observation_ref",),
               "run_stopped": ("reason", "stop_evidence"), "error": ("code", "detail", "related_event_seq")}
TEXT_DATA = ("to_phase", "move_id", "target_ref", "observation_ref", "approved_target_ref", "code")
STOP_REASONS = ("completed", "cancelled", "backend_lost", "error")


class Reject(Exception):
    """요청 거절. code는 result.error_code, extra는 result에 함께 싣는 실제 상태."""

    def __init__(self, code: str, detail: str, **extra) -> None:
        super().__init__(detail)
        self.code, self.detail, self.extra = code, detail, extra


def uint(value) -> bool:
    return type(value) is int and 0 <= value <= JSON_SAFE_INT


def text(value) -> bool:
    return isinstance(value, str) and 0 < len(value) <= MAX_TEXT


def check_event_shape(body) -> None:
    """필드 집합·타입·이름별 data를 검사한다. 허용 밖 필드는 거절한다."""
    if not isinstance(body, dict) or set(body) != set(EVENT_FIELDS):
        raise Reject("BAD_EVENT", f"필드는 {list(EVENT_FIELDS)}")
    if not text(body["run_id"]) or not uint(body["event_seq"]) or not uint(body["occurred_mono_us"]):
        raise Reject("BAD_EVENT", "run_id 문자열, event_seq·occurred_mono_us는 0 이상의 JSON 안전 정수")
    if not (body["phase"] is None or text(body["phase"])) or \
            not (body["target_source"] is None or text(body["target_source"])) or \
            not (body["robot_source"] is None or text(body["robot_source"])):
        raise Reject("BAD_EVENT", "phase·target_source·robot_source 형식")
    if not (body["grasp_id"] is None or text(body["grasp_id"])) or \
            not (body["handover_gen"] is None or uint(body["handover_gen"])):
        raise Reject("BAD_EVENT", "grasp_id·handover_gen 형식")
    name, data = body["name"], body["data"]
    if not isinstance(name, str) or name not in DATA_FIELDS:
        raise Reject("BAD_EVENT", f"알 수 없는 이벤트 이름: {name!r}")
    if body["target_source"] is None and (not text(body["robot_source"])
            or name in ("initial_grasp", "grasp_ready", "release_requested")
            or body["grasp_id"] is not None or body["handover_gen"] is not None):
        raise Reject("BAD_EVENT", "그리퍼 없는 이벤트에는 팔 출처가 필요하며 파지·인계 정보를 실을 수 없습니다")
    fields = set(DATA_FIELDS[name])
    if name == "run_stopped" and isinstance(data, dict) and "failure" in data:
        fields.add("failure")
    if not isinstance(data, dict) or set(data) != fields:
        raise Reject("BAD_EVENT", f"{name}의 data 필드는 {list(DATA_FIELDS[name])}")
    for key in TEXT_DATA:
        if key in data and not text(data[key]):
            raise Reject("BAD_EVENT", f"data.{key}는 비어 있지 않은 문자열")
    if name == "phase_changed" and not (data["from_phase"] is None or text(data["from_phase"])):
        raise Reject("BAD_EVENT", "data.from_phase 형식")
    if name == "grasp_ready":
        inputs = data["inputs"]
        if not isinstance(inputs, list) or not all(
                isinstance(i, dict) and set(i) == {"source", "link_gen", "seq"} and text(i["source"])
                and uint(i["link_gen"]) and uint(i["seq"]) for i in inputs):
            raise Reject("BAD_EVENT", "data.inputs는 {source, link_gen, seq} 목록")
    if name == "run_stopped" and (not isinstance(data["reason"], str) or data["reason"] not in STOP_REASONS
                                  or not isinstance(data["stop_evidence"], dict)):
        raise Reject("BAD_EVENT", f"reason은 {STOP_REASONS} 중 하나, stop_evidence는 객체")
    if name == "run_stopped" and "failure" in data:
        failure = data["failure"]
        if (data["reason"] != "error" or not isinstance(failure, dict) or set(failure) != {"code", "detail"}
                or not text(failure["code"]) or not text(failure["detail"])):
            raise Reject("BAD_EVENT", "실패로 종료하는 경우에만 data.failure에 code와 detail을 제공할 수 있습니다")
    if name == "error" and (not isinstance(data["detail"], str) or len(data["detail"]) > MAX_TEXT or
                            not (data["related_event_seq"] is None or uint(data["related_event_seq"]))):
        raise Reject("BAD_EVENT", "error의 detail·related_event_seq 형식")
