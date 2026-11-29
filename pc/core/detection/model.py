"""감지 모듈의 입력·출력 데이터.

필드 이름은 docs/architecture/데이터-형식.md 4.2절의 sensor/frame, detect/result를 따른다.
"""

from __future__ import annotations

from dataclasses import dataclass
from enum import Enum

# 채널은 (source, channel_id)로 찾는다. 장치가 2대면 channel_id만으로는 겹친다(데이터 형식 3절).
ChannelKey = tuple[str, int]
# 원본 sensor/frame 참조: (src_source, src_seq)
FrameRef = tuple[str, int]


class SlipState(str, Enum):
    NORMAL = "normal"
    SUSPECT = "suspect"
    SLIP = "slip"
    UNDETERMINED = "undetermined"


class GripMode(str, Enum):
    """control/mode의 mode (데이터 형식 4.2절). 보정 정책(그리퍼 제어 담당)이 만든다."""

    GRIPPING = "gripping"
    RELEASING = "releasing"
    STOPPED = "stopped"
    MANUAL = "manual"


# actionable=false일 때의 이유 (데이터 형식 4.2절)
NOT_GRIPPING = "not_gripping"
SETTLING = "settling"
MANUAL = "manual"


@dataclass(frozen=True)
class ControlMode:
    """현재 파지 모드와 그 모드로 바뀐 PC 시각."""

    mode: GripMode
    since_t_host_us: int

    @classmethod
    def from_message(cls, message: dict) -> ControlMode:
        payload = message["payload"]
        return cls(GripMode(payload["mode"]), payload["since_t_host_us"])


@dataclass(frozen=True)
class ChannelSample:
    """한 스캔의 채널 하나. tip_dx·tip_dy는 센서 어댑터가 축 부호를 적용한 값이다."""

    source: str
    channel_id: int
    tip_dx: int
    tip_dy: int
    read_ok: bool | None = None
    suspect_fail: bool = False
    quality_state: str = "not_evaluated"

    @property
    def key(self) -> ChannelKey:
        return (self.source, self.channel_id)


@dataclass(frozen=True)
class SensorFrame:
    """센서 어댑터가 넘기는 한 스캔. src_source·src_seq는 원본 sensor/frame 메시지의 source·seq다."""

    src_source: str
    src_seq: int
    t_host_us: int
    t_device_ms: int | None
    channels: tuple[ChannelSample, ...]

    @classmethod
    def from_message(cls, message: dict) -> SensorFrame:
        """sensor/frame 메시지(공통 필드 + payload)를 그대로 받는다. 채널의 source는 메시지의 source다."""
        source = message["source"]
        channels = tuple(
            ChannelSample(
                source=source,
                channel_id=ch["channel_id"],
                tip_dx=ch["tip_dx"],
                tip_dy=ch["tip_dy"],
                read_ok=_read_ok(ch.get("read_ok")),
                suspect_fail=ch.get("suspect_fail", False),
                quality_state=ch.get("quality_state", "not_evaluated"),
            )
            for ch in message["payload"]["channels"]
        )
        return cls(source, message["seq"], message["t_host_us"], message.get("t_device_ms"), channels)


def _read_ok(value) -> bool | None:
    """read_ok를 true/false/모름(None)으로 맞춘다. 재생 CSV의 1/0·빈 칸도 받는다(데이터 형식 5절)."""
    if value is None or value == "":
        return None
    if isinstance(value, bool):
        return value
    if value in (1, "1", "true", "True"):
        return True
    if value in (0, "0", "false", "False"):
        return False
    raise ValueError(f"read_ok 값을 알 수 없다: {value!r}")


def layout_from_payload(payload: dict) -> dict[ChannelKey, str]:
    """config/layout payload에서 (source, channel_id) → tip 대응을 만든다. 채널 수는 고정하지 않는다."""
    return {(ch["source"], ch["channel_id"]): ch["tip"] for ch in payload["channels"]}


@dataclass(frozen=True)
class DetectResult:
    """손가락(tip) 하나의 판정 결과.

    state는 파지 모드와 상관없이 매번 낸다(기록·화면용). 자동 보정에 써도 되는지는 actionable로 알린다.
    """

    tip: str
    state: SlipState
    peak_v: float | None
    peak_channel: ChannelKey | None
    over_channels: tuple[ChannelKey, ...]
    dir_dx: float | None
    dir_dy: float | None
    valid_channels: int
    config_version: str
    src_source: str
    src_seq: int
    t_host_us: int
    t_device_ms: int | None
    actionable: bool = False
    suppress_reason: str | None = NOT_GRIPPING
    # 의심·미끄러짐을 확정한 연속 구간의 첫 프레임. 지연을 첫 후보 입력부터 잴 때 쓴다(-46). 정상·판정 불가면 None.
    onset_src_source: str | None = None
    onset_src_seq: int | None = None

    def to_payload(self) -> dict:
        """detect/result 메시지의 payload 모양으로 바꾼다."""

        def ref(key: ChannelKey) -> dict:
            return {"source": key[0], "channel_id": key[1]}

        return {
            "tip": self.tip,
            "state": self.state.value,
            "actionable": self.actionable,
            "suppress_reason": self.suppress_reason,
            "peak_v": self.peak_v,
            "peak_channel": ref(self.peak_channel) if self.peak_channel else None,
            "over_channels": [ref(k) for k in self.over_channels],
            "dir_dx": self.dir_dx,
            "dir_dy": self.dir_dy,
            "valid_channels": self.valid_channels,
            "config_version": self.config_version,
            "src_source": self.src_source,
            "src_seq": self.src_seq,
            "onset_src_source": self.onset_src_source,
            "onset_src_seq": self.onset_src_seq,
        }
