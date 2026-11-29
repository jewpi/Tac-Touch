"""스캔 하나를 받아 손가락별 판정 결과를 낸다 (감지 판정 규칙 3절 ①~⑥, 5절 출력 조건).

실행 중 설정 변경(S15P31C105-60)은 아직 없다. 연속 상태 초기화는 reset()으로 코어가 부른다(4절 초기화).
"""

from __future__ import annotations

from collections import defaultdict
from collections.abc import Mapping

from .config import DetectionConfig
from .model import (
    MANUAL, NOT_GRIPPING, SETTLING, ChannelKey, ControlMode, DetectResult, GripMode, SensorFrame, SlipState,
)
from .motion import direction, tip_motion
from .state import TipTracker
from .validity import split_valid


class Detector:
    def __init__(self, layout: Mapping[ChannelKey, str], config: DetectionConfig | None = None) -> None:
        """layout: config/layout의 (source, channel_id) → tip 대응."""
        self.config = config or DetectionConfig()
        self._layout = dict(layout)
        self._expected: dict[str, set[ChannelKey]] = defaultdict(set)
        for key, tip in self._layout.items():
            self._expected[tip].add(key)
        self._trackers = {tip: TipTracker(self.config) for tip in self._expected}
        self._mode: ControlMode | None = None
        self._was_actionable = {tip: False for tip in self._expected}

    def reset(self, source: str | None = None) -> None:
        """연속 판정 상태를 처음으로 되돌린다. 이어지는 첫 스캔(warmup_scans)은 세지 않는다.

        코어가 no_data·재연결(sensor/link.state가 connected로 돌아옴)·MCU 재시작 의심·설정 교체 때 부른다.
        source를 주면 그 장치 채널이 속한 손가락만, 없으면 전부 초기화한다.
        """
        for tip, keys in self._expected.items():
            if source is None or any(key[0] == source for key in keys):
                self._trackers[tip].reset()

    def set_mode(self, mode: ControlMode) -> None:
        """control/mode를 받을 때마다 부른다. 받기 전에는 파지 중이 아닌 것으로 본다."""
        self._mode = mode

    def _permission(self, t_host_us: int) -> tuple[bool, str | None]:
        """자동 보정 허용 여부와 억제 이유 (감지 판정 규칙 5절)."""
        mode = self._mode
        if mode is None or mode.mode in (GripMode.RELEASING, GripMode.STOPPED):
            return False, NOT_GRIPPING
        if mode.mode is GripMode.MANUAL:
            return False, MANUAL
        if t_host_us - mode.since_t_host_us < self.config.grip_settle_ms * 1000:
            return False, SETTLING
        return True, None

    def process(self, frame: SensorFrame) -> list[DetectResult]:
        """frame을 보낸 장치(src_source)에 속한 손가락만 판정한다. 다른 장치의 손가락은 그 장치의 프레임에서 판정한다.

        감시는 파지 모드와 상관없이 계속하고, 판정 결과도 매번 낸다. 보정 허용 여부만 actionable로 구분한다.
        """
        actionable, reason = self._permission(frame.t_host_us)
        by_tip = defaultdict(list)
        for sample in frame.channels:
            tip = self._layout.get(sample.key)
            if tip is not None:  # 배치에 없는 채널은 어느 손가락인지 몰라 판정에 쓰지 않는다
                by_tip[tip].append(sample)

        received = {s.key for s in frame.channels}
        results = []
        for tip in sorted(self._trackers):
            expected = {key for key in self._expected[tip] if key[0] == frame.src_source}
            if not expected:
                continue
            samples = by_tip[tip]
            valid, invalid = split_valid(samples)
            # 배치에는 있는데 이번 스캔에 오지 않은 채널도 무효로 본다.
            missing = bool(expected - received)
            if actionable and not self._was_actionable[tip]:
                # 물체에 다가가거나 잡는 동안 쌓인 횟수로 바로 보정하지 않도록, 보정이 허용되는 첫 스캔에서 새로 센다.
                # 데이터가 끊긴 것은 아니므로 첫 스캔부터 센다.
                self._trackers[tip].reset(warmup=False)
            self._was_actionable[tip] = actionable
            motion = tip_motion(valid)
            tracker = self._trackers[tip]
            state = tracker.update(
                motion.peak_v, len(valid), bool(invalid) or missing, (frame.src_source, frame.src_seq))
            onset = tracker.onset if state in (SlipState.SUSPECT, SlipState.SLIP) else None

            over = motion.over(self.config.suspect_threshold)
            dir_xy = direction(over)
            results.append(DetectResult(
                tip=tip,
                state=state,
                peak_v=motion.peak_v,
                peak_channel=motion.peak_channel,
                over_channels=tuple(s.key for s in over),
                dir_dx=dir_xy[0] if dir_xy else None,
                dir_dy=dir_xy[1] if dir_xy else None,
                valid_channels=len(valid),
                config_version=self.config.config_version,
                src_source=frame.src_source,
                src_seq=frame.src_seq,
                t_host_us=frame.t_host_us,
                t_device_ms=frame.t_device_ms,
                actionable=actionable,
                suppress_reason=reason,
                onset_src_source=onset[0] if onset else None,
                onset_src_seq=onset[1] if onset else None,
            ))
        return results
