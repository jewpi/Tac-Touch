"""① 채널 유효성 판단 (감지 판정 규칙 3절 ①).

판정에서 뺄 채널만 고른다. dx·dy가 0이라는 이유만으로는 빼지 않는다(정상 0일 수 있음).
"""

from __future__ import annotations

from collections.abc import Iterable

from .model import ChannelSample

READ_FAIL = "read_fail"  # 장치가 읽기 실패를 알려 줌(read_ok=false)
SUSPECT_FAIL = "suspect_fail"  # (0,0,0,0,255) 조합. 실패로 확정하지 않지만 판정에서는 뺀다
LOW_QUALITY = "low_quality"  # 합의된 품질 기준으로 low 판정을 받음


def invalid_reason(sample: ChannelSample) -> str | None:
    """채널을 판정에서 빼야 하면 이유를, 써도 되면 None을 돌려준다."""
    if sample.read_ok is False:
        return READ_FAIL
    # 장치가 성공을 명시했으면 숫자 조합만으로 실패로 덮어쓰지 않는다(센서 출력 예제 Q6).
    if sample.suspect_fail and sample.read_ok is not True:
        return SUSPECT_FAIL
    # not_evaluated·no_policy는 IQA 기준(OPEN-03)이 없다는 뜻이라 거르지 않는다.
    if sample.quality_state == "low":
        return LOW_QUALITY
    return None


def split_valid(
    samples: Iterable[ChannelSample],
) -> tuple[list[ChannelSample], list[tuple[ChannelSample, str]]]:
    """유효 채널 목록과 (무효 채널, 이유) 목록으로 나눈다."""
    valid: list[ChannelSample] = []
    invalid: list[tuple[ChannelSample, str]] = []
    for sample in samples:
        reason = invalid_reason(sample)
        if reason is None:
            valid.append(sample)
        else:
            invalid.append((sample, reason))
    return valid, invalid
