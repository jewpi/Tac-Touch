"""② 채널별 이동량과 ③ 손가락 대표값 (감지 판정 규칙 3절 ②·③·⑥)."""

from __future__ import annotations

import math
from collections.abc import Sequence
from dataclasses import dataclass

from .model import ChannelKey, ChannelSample


def magnitude(sample: ChannelSample) -> float:
    """방향과 무관한 이동 크기 √(dx²+dy²), 단위 counts. 축 부호와 상관없이 같다."""
    return math.hypot(sample.tip_dx, sample.tip_dy)


@dataclass(frozen=True)
class TipMotion:
    """한 손가락의 유효 채널로 계산한 이동량."""

    samples: tuple[ChannelSample, ...]
    magnitudes: tuple[float, ...]

    @property
    def peak_v(self) -> float | None:
        return max(self.magnitudes) if self.magnitudes else None

    @property
    def peak_channel(self) -> ChannelKey | None:
        peak = self.peak_v
        # samples는 키 순서라 크기가 같으면 키가 작은 채널이 먼저 나온다(재생할 때마다 같은 결과).
        for s, v in zip(self.samples, self.magnitudes):
            if v == peak:
                return s.key
        return None

    def over(self, threshold: float) -> tuple[ChannelSample, ...]:
        """기준 이상으로 움직인 채널."""
        return tuple(s for s, v in zip(self.samples, self.magnitudes) if v >= threshold)


def tip_motion(valid_samples: Sequence[ChannelSample]) -> TipMotion:
    samples = tuple(sorted(valid_samples, key=lambda s: s.key))
    return TipMotion(samples, tuple(magnitude(s) for s in samples))


def direction(samples: Sequence[ChannelSample]) -> tuple[float, float] | None:
    """채널들의 평균 (tip_dx, tip_dy). 손가락 좌표 기준이며 다시 반전하지 않는다."""
    if not samples:
        return None
    n = len(samples)
    return (sum(s.tip_dx for s in samples) / n, sum(s.tip_dy for s in samples) / n)
