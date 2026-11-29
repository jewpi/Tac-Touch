"""판정 설정값. 기본값은 감지 판정 규칙 6절의 설계용 예시이며 실측 근거가 없다."""

from __future__ import annotations

from dataclasses import dataclass


@dataclass(frozen=True)
class DetectionConfig:
    suspect_threshold: float = 12.0  # counts/스캔
    slip_threshold: float = 25.0  # counts/스캔
    suspect_hold: int = 2  # 스캔
    slip_hold: int = 3  # 스캔
    release_hold: int = 5  # 스캔
    min_valid_channels: int = 1  # 손가락당
    grip_settle_ms: int = 200  # 파지 직후 보정 보류 시간. 설계용 예시이며 그리퍼 제어 담당과 협의 전
    gap_reset_scans: int = 10  # 무효로 횟수를 유지했거나 판정 불가인 스캔이 이만큼 이어지면 새로 센다. 실측 전 임시값
    warmup_scans: int = 1  # 초기화 직후 세지 않는 스캔 수
    config_version: str = "design-example-0"

    def __post_init__(self) -> None:
        if not 0 < self.suspect_threshold <= self.slip_threshold:
            raise ValueError("0 < suspect_threshold <= slip_threshold 이어야 한다")
        if self.grip_settle_ms < 0:
            raise ValueError("grip_settle_ms는 0 이상이어야 한다")
        if self.warmup_scans < 0:
            raise ValueError("warmup_scans는 0 이상이어야 한다")
        for name in ("suspect_hold", "slip_hold", "release_hold", "min_valid_channels", "gap_reset_scans"):
            if getattr(self, name) < 1:
                raise ValueError(f"{name}는 1 이상이어야 한다")
