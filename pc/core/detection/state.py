"""④ 연속 판정 횟수와 ⑤ 손가락 상태 (감지 판정 규칙 3절 ④·⑤, 4절)."""

from __future__ import annotations

from dataclasses import dataclass

from .config import DetectionConfig
from .model import FrameRef, SlipState


@dataclass
class TipCounters:
    suspect_count: int = 0
    slip_count: int = 0
    release_count: int = 0
    latched: SlipState = SlipState.NORMAL  # 판정 불가와 무관하게 유지하는 정상·의심·미끄러짐
    suspect_onset: FrameRef | None = None  # suspect_count를 0에서 1로 만든 프레임
    slip_onset: FrameRef | None = None  # slip_count를 0에서 1로 만든 프레임
    latched_onset: FrameRef | None = None  # 지금의 의심·미끄러짐을 확정한 연속 구간의 첫 프레임
    gap_count: int = 0  # 무효 채널 때문에 횟수를 유지했거나 판정 불가였던 연속 스캔 수
    warmup_left: int = 0  # 초기화 뒤 아직 세지 않을 스캔 수


class TipTracker:
    """손가락 하나의 연속 판정 상태. 스캔마다 update()를 한 번 부른다."""

    def __init__(self, config: DetectionConfig) -> None:
        self.config = config
        self.counters = TipCounters()

    def reset(self, warmup: bool = True) -> None:
        """연속 상태를 처음으로 되돌린다. warmup이면 이어지는 첫 스캔(warmup_scans)을 세지 않는다."""
        self.counters = TipCounters(warmup_left=self.config.warmup_scans if warmup else 0)

    @property
    def onset(self) -> FrameRef | None:
        """지금 의심·미끄러짐이면 그 연속 구간의 첫 프레임, 정상이면 None."""
        return self.counters.latched_onset

    def update(
        self, peak_v: float | None, valid_channels: int, has_invalid: bool, ref: FrameRef | None = None,
    ) -> SlipState:
        cfg, c = self.config, self.counters

        # 판단 근거가 부족하면 횟수를 건드리지 않고 판정 불가만 낸다. 미끄러짐으로 바꾸지 않는다.
        if peak_v is None or valid_channels < cfg.min_valid_channels:
            self._count_gap()
            return SlipState.UNDETERMINED

        if c.warmup_left > 0:
            # 끊긴 동안의 움직임이 첫 dx·dy에 한꺼번에 들어와 튈 수 있어 세지 않는다.
            c.warmup_left -= 1
            return c.latched

        above_suspect = peak_v >= cfg.suspect_threshold
        c.suspect_count, c.suspect_onset = _step(c.suspect_count, c.suspect_onset, above_suspect, has_invalid, ref)
        c.slip_count, c.slip_onset = _step(
            c.slip_count, c.slip_onset, peak_v >= cfg.slip_threshold, has_invalid, ref)

        # 복귀는 유효 채널의 대표값만 본다(4절). 무효 채널이 계속돼도 정상으로 돌아올 수 있어야 한다.
        c.release_count = 0 if above_suspect else c.release_count + 1

        if c.slip_count >= cfg.slip_hold:
            if c.latched is not SlipState.SLIP:
                c.latched_onset = c.slip_onset
            c.latched = SlipState.SLIP  # 미끄러짐이 의심보다 우선한다
        elif c.suspect_count >= cfg.suspect_hold and c.latched is SlipState.NORMAL:
            c.latched = SlipState.SUSPECT
            c.latched_onset = c.suspect_onset
        if c.latched is not SlipState.NORMAL and c.release_count >= cfg.release_hold:
            # 유지하던 횟수를 비워야 복귀 직후 한 번 튀었다고 바로 다시 미끄러짐이 되지 않는다.
            self.counters = TipCounters()
            return SlipState.NORMAL

        if has_invalid and not above_suspect:
            # 횟수를 유지만 한 스캔. 오래 이어지면 끊기기 전 횟수와 새 값이 이어 붙지 않게 새로 센다.
            if self._count_gap():
                return SlipState.NORMAL
        else:
            c.gap_count = 0
        return c.latched

    def _count_gap(self) -> bool:
        self.counters.gap_count += 1
        if self.counters.gap_count < self.config.gap_reset_scans:
            return False
        self.reset()
        return True


def _step(
    count: int, onset: FrameRef | None, above: bool, has_invalid: bool, ref: FrameRef | None,
) -> tuple[int, FrameRef | None]:
    if above:
        return count + 1, onset if count else ref
    # 기준을 넘던 채널이 읽기 실패로 빠졌을 수 있어 0으로 되돌리지 않는다.
    if has_invalid:
        return count, onset
    return 0, None
