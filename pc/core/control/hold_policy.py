"""Pure Motion policy extracted from the reviewed Hold script at commit 6b2ef73.

Preserves score/anchor, freshness, overflow, cooldown and relaxation decisions.
Only settings injection replaces module globals. No serial, ROS, GUI, logging or
scenario imports. Commands are proposals; commit() means publication, not motion.
The source-clock/parser adapter must provide the MotionSample timing contract.
"""
from __future__ import annotations

import math
from dataclasses import dataclass


class ExperimentFault(RuntimeError):
    pass


@dataclass(frozen=True)
class HoldCycle:
    grasp_position: int
    feedback_force_limit: int
    max_position_close_delta: int


@dataclass(frozen=True)
class MotionSample:
    row: dict[str, float]
    received: float
    source_time: float
    seq: int
    gap: int
    interval_sec: float

    def age(self, now):
        return max(now - self.received, now - self.source_time)


@dataclass(frozen=True)
class HoldPolicySettings:
    direction_aligned_gain: float = 1.0
    direction_other_gain: float = 1.0
    direction_reference_deg: float = -90.0
    enable_direction_weighting: bool = False
    enable_position_feedback: bool = True
    enable_position_relaxation: bool = False
    feedback_full_score: float = 1.0
    feedback_settle_sec: float = 1.5
    max_fit_age_us: int = 50000
    max_fit_relative_error: float = 0.3
    max_fit_residual_cps: float = 25.0
    max_frame_period_ms: float = 50.0
    max_sensor_sample_age_sec: float = 0.2
    min_fit_baseline_mm: float = 2.0
    min_fit_sensor_count: int = 3
    min_grip_position: int = 50
    min_valid_sensor_count: int = 2
    overflow_abort_sec: float = 0.5
    overflow_policy: str = 'hold'
    position_feedback_max_close_delta: int = 16
    position_feedback_min_close_delta: int = 1
    position_relax_delay_sec: float = 0.8
    position_relax_interval_sec: float = 0.4
    position_relax_require_arduino_release: bool = False
    position_relax_score_threshold: float = 0.2
    position_relax_step: int = 1
    require_arduino_slip_flag: bool = False
    rotation_score_gain: float = 1.0
    sensor_fault_abort_sec: float = 0.75
    slip_confirm_sample_count: int = 3
    slip_release_score: float = 0.2
    slip_trigger_score: float = 0.2
    source_time_guard_sec: float = 0.05
    translation_score_gain: float = 1.0
    use_motion_component_scores: bool = False

    def __post_init__(self):
        for name, value in self.__dict__.items():
            expected = self.__annotations__[name]
            if expected == "int" and type(value) is not int or expected == "bool" and type(value) is not bool:
                raise ValueError(f"Invalid policy setting type: {name}")
            if expected == "float" and (isinstance(value, bool) or not isinstance(value, (int, float))):
                raise ValueError(f"Invalid policy setting type: {name}")
            if expected == "str" and not isinstance(value, str):
                raise ValueError(f"Invalid policy setting type: {name}")
            if isinstance(value, (int, float)) and not isinstance(value, bool):
                if not math.isfinite(value) or value < 0 and name != "direction_reference_deg":
                    raise ValueError(f"Invalid policy setting: {name}")
        if not 0 <= self.slip_release_score <= self.slip_trigger_score < self.feedback_full_score <= 1:
            raise ValueError("Invalid score thresholds")
        if not 0 <= self.position_relax_score_threshold <= self.slip_trigger_score:
            raise ValueError("Invalid relaxation threshold")
        for name in ("feedback_settle_sec", "max_frame_period_ms", "max_sensor_sample_age_sec",
                     "sensor_fault_abort_sec", "min_fit_baseline_mm", "position_relax_delay_sec",
                     "position_relax_interval_sec"):
            if getattr(self, name) <= 0:
                raise ValueError(f"Policy setting must be positive: {name}")
        for name in ("position_relax_step", "position_feedback_max_close_delta", "slip_confirm_sample_count"):
            if getattr(self, name) < 1:
                raise ValueError(f"Policy setting must be at least one: {name}")
        if self.position_feedback_min_close_delta > self.position_feedback_max_close_delta:
            raise ValueError("Invalid correction bounds")
        if not 1 <= self.min_valid_sensor_count <= 8 or not 3 <= self.min_fit_sensor_count <= 4:
            raise ValueError("Invalid sensor count")
        if not 0 <= self.min_grip_position <= 1000:
            raise ValueError("Invalid minimum grip position")
        if min(self.translation_score_gain, self.rotation_score_gain,
               self.direction_aligned_gain, self.direction_other_gain) < 1:
            raise ValueError("Motion score gains must be at least one")
        if self.overflow_policy not in ("hold", "stop"):
            raise ValueError("Invalid overflow policy")


def valid_count_fit(row, board, settings):

    def f(s):
        return row[board + '_' + s]
    fields = ('fit_error_cps', 'fit_error_rel', 'fit_age_us', 'fit_baseline_mm', 'translation_score', 'rotation_score', 'translation_speed_cps', 'rotation_speed_cps')
    return f('fit_valid') == 1 and f('timing_valid') == 1 and (f('alignment_used') == 1) and (f('vector_count') >= settings.min_fit_sensor_count) and all((math.isfinite(f(s)) for s in fields)) and (0 <= f('fit_age_us') <= settings.max_fit_age_us) and (f('fit_baseline_mm') >= settings.min_fit_baseline_mm) and (0 <= f('translation_score') <= 1) and (0 <= f('rotation_score') <= 1) and (f('translation_speed_cps') >= 0) and (f('rotation_speed_cps') >= 0) and (f('fit_error_cps') >= 0) and (f('fit_error_rel') >= 0) and (f('fit_error_cps') <= settings.max_fit_residual_cps + 0.001 or f('fit_error_rel') <= settings.max_fit_relative_error + 0.001)


@dataclass(frozen=True)
class Evidence:
    score: float
    translation_score: float
    rotation_score: float
    fit_count: int
    kind: str


def motion_evidence(sample, settings):
    row = sample.row
    score = row['slip_score']
    translation = rotation = 0.0
    fit_count = 0
    for b in ('left', 'right'):
        if not valid_count_fit(row, b, settings):
            continue
        fit_count += 1
        gain = settings.translation_score_gain
        angle = row[b + '_direction_deg']
        direction_ok = row[b + '_direction_valid'] == 1 and math.isfinite(angle)
        if row['metric_enabled']:
            direction_ok &= row[b + '_physical_valid'] == 1 and row[b + '_direction_is_metric'] == 1
        if settings.enable_direction_weighting and direction_ok:
            alignment = max(0.0, math.cos(math.radians(angle - settings.direction_reference_deg)))
            gain *= settings.direction_other_gain + alignment * (settings.direction_aligned_gain - settings.direction_other_gain)
        translation = max(translation, min(1.0, row[b + '_translation_score'] * gain))
        rotation = max(rotation, min(1.0, row[b + '_rotation_score'] * settings.rotation_score_gain))
    if settings.use_motion_component_scores:
        score = max(score, translation, rotation)
    kind = 'raw' if not fit_count else 'rotation' if rotation > translation else 'translation'
    return Evidence(min(1.0, score), translation, rotation, fit_count, kind)


@dataclass(frozen=True)
class GripCommand:
    position: int
    force: int
    kind: str
    evidence: Evidence
    source_seq: int


class FeedbackController:
    """광센서 피드백 상태만 계산합니다. 장치 연결, 대기, 파일 저장, ROS 호출은 하지 않습니다."""

    def __init__(self, settings=None):
        self.settings = settings or HoldPolicySettings()
        self.enabled = False
        self.cycle = None
        self.latest = None
        self.last_seq = None
        self.evidence = None
        self.bad_reason = 'awaiting data'
        self.count = 0
        self.active_slip = False
        self.position = self.force = self.events = self.relax_events = 0
        self.epoch = self.last_good = self.cooldown_until = 0.0
        self.quiet_since = self.last_relax_at = 0.0
        self.saturated_since = self.overflow_since = None

    def arm(self, cycle, now):
        # Failed re-arming must not leave the previous cycle active.
        self.__init__(self.settings)
        if not isinstance(cycle, HoldCycle) or any(type(value) is not int for value in (
                cycle.grasp_position, cycle.feedback_force_limit, cycle.max_position_close_delta)):
            raise ValueError("Hold cycle requires integer position, force and close delta")
        if not self.settings.min_grip_position <= cycle.grasp_position <= 1000:
            raise ValueError("Hold anchor is below the minimum grip position or out of range")
        if not 0 <= cycle.feedback_force_limit <= 100:
            raise ValueError("Hold force limit is out of range")
        if not (self.settings.position_feedback_max_close_delta <= cycle.max_position_close_delta
                <= cycle.grasp_position - self.settings.min_grip_position):
            raise ValueError("Hold close delta conflicts with policy or position bounds")
        if isinstance(now, bool) or not isinstance(now, (int, float)) or not math.isfinite(now):
            raise ValueError("Hold start time must be finite")
        self.enabled = True
        self.cycle = cycle
        self.position, self.force = (cycle.grasp_position, cycle.feedback_force_limit)
        self.epoch = self.last_good = self.cooldown_until = now

    def disarm(self):
        self.enabled = False
        self.count = 0

    def invalidate(self, reason):
        self.count = 0
        self.active_slip = False
        self.evidence = None
        self.bad_reason = reason
        self.quiet_since = 0.0
        self.saturated_since = None

    def ingest(self, sample, now):
        if not self.enabled:
            return
        if self.last_seq == sample.seq:
            return
        self.last_seq, self.latest = (sample.seq, sample)
        row = sample.row
        if sample.gap != 1:
            self.invalidate('sample gap')
        if sample.age(now) > self.settings.max_sensor_sample_age_sec or sample.age(now) < -0.01:
            self.invalidate('stale measurement')
            return
        if row['sample_period_ms'] <= 0 or row['sample_period_ms'] > self.settings.max_frame_period_ms:
            self.invalidate('scan period out of range')
            return
        overflow = row['overflow_count'] > 0
        if overflow and self.settings.overflow_policy == 'stop':
            raise ExperimentFault('MOT6010 overflow: measurement magnitude is unreliable')
        if not row['slip_valid'] or row['slip_detected'] < 0 or row['valid_count'] < (1 if overflow else self.settings.min_valid_sensor_count):
            self.invalidate('insufficient valid optical data')
            return
        self.last_good = now
        self.bad_reason = ''
        if overflow:
            if self.overflow_since is None:
                self.overflow_since = now
            if now - self.overflow_since >= self.settings.overflow_abort_sec:
                raise ExperimentFault('광센서 overflow가 지속됩니다')
            self.invalidate('광센서 overflow: Position 조임/이완 보류')
            return
        else:
            self.overflow_since = None
        if sample.source_time - sample.interval_sec - self.settings.source_time_guard_sec < self.cooldown_until:
            self.count = 0
            self.evidence = None
            return
        evidence = motion_evidence(sample, self.settings)
        self.evidence = evidence
        if evidence.score < self.settings.slip_release_score:
            self.active_slip = False
        elif evidence.score >= self.settings.slip_trigger_score:
            self.active_slip = True
        qualifies = evidence.score >= self.settings.slip_trigger_score and (not self.settings.require_arduino_slip_flag or row['slip_detected'] == 1)
        quiet = self.settings.enable_position_relaxation and row['overflow_count'] == 0 and (evidence.score < self.settings.position_relax_score_threshold) and (not self.settings.position_relax_require_arduino_release or row['slip_detected'] == 0)
        if quiet:
            if self.quiet_since == 0.0:
                self.quiet_since = now
        else:
            self.quiet_since = 0.0
        if not qualifies:
            self.count = 0
            self.saturated_since = None
        else:
            self.count = min(self.settings.slip_confirm_sample_count, self.count + 1)

    def score_close_delta(self, score):
        if score < self.settings.slip_trigger_score:
            return 0
        if score >= self.settings.feedback_full_score:
            return self.settings.position_feedback_max_close_delta
        levels = self.settings.position_feedback_max_close_delta - self.settings.position_feedback_min_close_delta + 1
        ratio = (score - self.settings.slip_trigger_score) / (self.settings.feedback_full_score - self.settings.slip_trigger_score)
        level = math.floor(ratio * levels + 1e-09)
        return min(self.settings.position_feedback_max_close_delta, self.settings.position_feedback_min_close_delta + level)

    @staticmethod
    def command_kind(before_position, before_force, after_position, after_force):
        force_changed = after_force != before_force
        position_changed = after_position != before_position
        if force_changed and position_changed:
            return 'force_position'
        if force_changed:
            return 'force'
        if position_changed:
            return 'position'
        return ''

    def target_position_for_close_delta(self, close_delta):
        c = self.cycle
        bounded_delta = max(0, min(c.max_position_close_delta, int(close_delta)))
        floor = max(self.settings.min_grip_position, c.grasp_position - c.max_position_close_delta)
        # Even a contradictory floor must never turn a close proposal into
        # an opening beyond the grasp anchor; arm() rejects that configuration.
        return min(c.grasp_position, max(floor, c.grasp_position - bounded_delta))

    def propose(self, now):
        if not self.enabled:
            return None
        if now - self.last_good >= self.settings.sensor_fault_abort_sec:
            raise ExperimentFault('광센서 데이터를 사용할 수 없습니다: ' + (self.bad_reason or '입력 중단'))
        if self.latest is None or self.latest.age(now) > self.settings.max_sensor_sample_age_sec:
            self.invalidate('오래된 측정값')
            return None
        if now < self.cooldown_until:
            return None
        if self.count < self.settings.slip_confirm_sample_count or self.evidence is None:
            return self.propose_relaxation(now)
        if not self.settings.enable_position_feedback or self.latest.row['overflow_count']:
            return None
        c, evidence = (self.cycle, self.evidence)
        close_delta = self.score_close_delta(evidence.score)
        position = self.target_position_for_close_delta(close_delta)
        if not self.settings.enable_position_relaxation:
            position = min(position, self.position)
        if position == self.position:
            return None
        return GripCommand(position, c.feedback_force_limit, 'position', evidence, self.latest.seq)

    def propose_relaxation(self, now):
        if self.events <= 0 or not self.settings.enable_position_relaxation or self.latest is None or (self.evidence is None):
            return None
        if self.quiet_since == 0.0 or now - self.quiet_since < self.settings.position_relax_delay_sec:
            return None
        if now - self.last_relax_at < self.settings.position_relax_interval_sec:
            return None
        if self.position >= self.cycle.grasp_position:
            return None
        target_position = min(self.cycle.grasp_position, self.position + self.settings.position_relax_step)
        return GripCommand(target_position, self.force, 'relax_position', self.evidence, self.latest.seq)

    def commit(self, command, now):
        if not self.enabled or self.cycle is None:
            raise ValueError("Hold policy is not armed")
        floor = max(self.settings.min_grip_position,
                    self.cycle.grasp_position - self.cycle.max_position_close_delta)
        if type(command.position) is not int or not floor <= command.position <= self.cycle.grasp_position:
            raise ValueError("Hold command is outside the correction position bounds")
        self.position, self.force = (command.position, command.force)
        if command.kind == 'relax_position':
            self.relax_events += 1
            self.last_relax_at = now
            return
        self.events += 1
        self.cooldown_until = now + self.settings.feedback_settle_sec
        self.quiet_since = 0.0
        self.count = 0
        self.evidence = None
        self.saturated_since = None
