import type { ReactElement } from 'react'
import { object, type ScenarioRun } from '../../contracts/scenarios'
import type { Tone } from '../../model/status'
import { StateChip } from '../../shared/ui/Dialog'

const RUN_STATE: Record<ScenarioRun['state'], [Tone, string]> = {
  starting: ['muted', '시작 중'], ready: ['muted', '준비됨'], running: ['ok', '실행 중'], stopping: ['muted', '중지 중'],
  succeeded: ['muted', '완료'], cancelled: ['muted', '취소됨'], failed: ['alert', '실패'], attention_required: ['warn', '확인 필요'],
}

const STOP_LABEL = new Map([
  ['completed', '정상 완료'],
  ['user', '사용자 중지 요청'],
  ['cancelled', '취소'],
  ['shutdown', '앱 종료'],
  ['disconnect', '연결 또는 상태 확인 실패'],
  ['child_exit', '시나리오 프로세스 종료'],
  ['forced_exit', '시나리오 프로세스 강제 종료'],
  ['launcher_lost', '런처 연결 끊김'],
  ['ready_timeout', '실행 준비 시간 초과'],
  ['error', '실행 오류'],
  ['home_not_reached', '홈 도착 미확인'],
  ['start_state_unconfirmed', '시작 준비 미확인'],
])

const FAILURE_LABEL = new Map([
  ['ARM_ARRIVAL_TIMEOUT', '팔 목표 자세 도착 시간 초과'],
  ['ARM_NOT_STATIONARY', '팔 정지 상태 미확인'],
  ['ARM_STATUS_INVALID', '팔 상태 응답 오류'],
  ['ARM_STOP_UNCONFIRMED', '팔 정지 미확인'],
  ['EQUIPMENT_BINDING_CHANGED', '장비 연결 또는 실행 대상 변경'],
  ['EQUIPMENT_NOT_READY', '장비 준비 상태 미확인'],
  ['GRASP_LOST', '파지 상태 상실'],
  ['GRIPPER_ANCHOR_FAILED', '그리퍼 기준 위치 확인 실패'],
  ['GRIPPER_ANCHOR_TIMEOUT', '그리퍼 기준 위치 확인 시간 초과'],
  ['GRIPPER_CONNECTION_CHANGED', '그리퍼 연결 변경'],
  ['GRIPPER_FORCE_FAILED', '그리퍼 보정 힘 전환 실패'],
  ['GRIPPER_FORCE_TIMEOUT', '그리퍼 보정 힘 전환 시간 초과'],
  ['GRIPPER_INHIBITION_FAILED', '이전 그리퍼 명령 차단 실패'],
  ['GRIPPER_INHIBITION_TIMEOUT', '이전 그리퍼 명령 차단 시간 초과'],
  ['GRIPPER_INITIAL_FAILED', '그리퍼 최초 파지 실패'],
  ['GRIPPER_INITIAL_TIMEOUT', '그리퍼 최초 파지 시간 초과'],
  ['GRIPPER_NOT_READY', '그리퍼 준비 또는 파지 상태 미확인'],
  ['GRIPPER_OPEN_FAILED', '그리퍼 열기 실패'],
  ['GRIPPER_OPEN_TIMEOUT', '그리퍼 열기 시간 초과'],
  ['GRIPPER_OWNERSHIP_CHANGED', '그리퍼 제어권 변경'],
  ['GRIPPER_STOP_UNCONFIRMED', '이전 그리퍼 명령 차단 미확인'],
  ['GRIPPER_TARGET_CHANGED', '그리퍼 목표 변경'],
  ['HANDOVER_FAILED', '그리퍼 제어권 인계 실패'],
  ['HANDOVER_REJECTED', '그리퍼 제어권 인계 거절'],
  ['HOME_NOT_REACHED', '홈 도착 미확인'],
  ['HOME_OPEN_UNCONFIRMED', '홈 복귀 전 그리퍼 열기 미확인'],
  ['START_STATE_UNCONFIRMED', '시작 준비 미확인'],
  ['LAUNCHER_LOST', '런처 연결 끊김'],
  ['LIFT_PREPARATION_TIMEOUT', '들어올리기 준비 시간 초과'],
  ['ROS_SERVICE_TIMEOUT', 'ROS 서비스 응답 시간 초과'],
  ['ROS_SERVICE_UNAVAILABLE', 'ROS 서비스 연결 불가'],
  ['ROS_SERVICE_FAILED', 'ROS 서비스 요청 실패'],
  ['SCENARIO_CONNECTION_LOST', '시나리오 연결 끊김'],
  ['SCENARIO_ERROR', '실행 오류'],
  ['SCENARIO_PROCESS_EXIT', '시나리오 프로세스 비정상 종료'],
  ['SCENARIO_PROCESS_FORCED_EXIT', '시나리오 프로세스 강제 종료'],
  ['SCENARIO_READY_TIMEOUT', '실행 준비 시간 초과'],
  ['SCENARIO_REJECTED', '시나리오 진행 요청 거절'],
  ['SCENARIO_STOP_TIMEOUT', '시나리오 프로세스 종료 시간 초과'],
  ['SENSOR_ASSIGNMENT_CHANGED', '센서 배정 또는 입력 형식 변경'],
  ['SENSOR_CONNECTION_CHANGED', '센서 연결 변경'],
  ['SENSOR_CONNECTION_LOST', '센서 연결 끊김'],
  ['SENSOR_INPUT_NOT_READY', '보정에 필요한 센서 입력 미확인'],
  ['SENSOR_INPUT_STALE', '센서 입력 최신성 기준 초과'],
  ['SENSOR_INPUT_TIMEOUT', '유효한 센서 입력 대기 시간 초과'],
])

export function ScenarioRunStatus({ run, compact = false }: { run: ScenarioRun; compact?: boolean }): ReactElement {
  const [tone, label] = RUN_STATE[run.state]
  const graspLost = run.grasp_lost === true
  const completedWithGraspLoss = run.state === 'succeeded' && graspLost
  const active = run.state === 'ready' || run.state === 'running'
  const sensorWait = active && run.sensor_wait
    ? (run.phase === 'HOLD' ? '보정 대기' : '센서 입력 대기')
    : null
  const resources = Object.entries(run.resources ?? {})
  const robot = run.devices ? run.devices.robot : resources.find(([source]) => source.startsWith('robot:'))?.[0]
  const childStop = robot ? run.stop_evidence?.[robot] : null
  const armStopped = (object(childStop) && childStop.observed_stopped === true) || run.arm_evidence?.observed_stopped === true
  const stoppingOrEnded = run.state !== 'starting' && !active
  const stopStatus = stoppingOrEnded && robot && run.start_permitted !== false
    ? `팔 정지 ${armStopped ? '관측' : '미확인'}${run.context === 'mock' ? ' (모의)' : ''}`
    : null
  const reservation = stoppingOrEnded && resources.length ? (
    resources.every(([, status]) => status === 'released') ? '장비 예약 해제'
      : resources.some(([, status]) => status === 'releasing') ? '장비 예약 해제 대기' : '장비 예약 유지'
  ) : null
  const failure = run.failure ? FAILURE_LABEL.get(run.failure.code) ?? run.failure.code : null
  const stopLabel = run.stop_cause && (!run.failure || ['user', 'shutdown', 'cancelled'].includes(run.stop_cause))
    && !(completedWithGraspLoss && run.stop_cause === 'completed')
    ? (STOP_LABEL.get(run.stop_cause) ?? run.stop_cause)
    : null

  return <span>
    {run.display_name ?? run.scenario_id} <StateChip tone={tone} text={completedWithGraspLoss ? '실행 완료' : label} /> {run.phase ?? ''}
    {graspLost && <StateChip tone="warn" text="파지 실패" />}
    {sensorWait && <small role="status">{sensorWait}</small>}
    {stopLabel && <small>{stopLabel}</small>}
    {run.failure && <small title={run.failure.code}>
      {run.failure.phase && <>{run.failure.phase} · </>}{failure}{run.failure.detail && <> · {run.failure.detail}</>}
    </small>}
    {(stopStatus || reservation) && <small>{[stopStatus, reservation].filter(Boolean).join(' · ')}</small>}
    {run.recovered && <small>{run.context === 'live' ? '장비 복구 완료' : '모의 복구 완료'} · 자동 재개하지 않음</small>}
    {!compact && !!resources.length && <small>{resources.map(([target, status]) => `${target}: ${status}`).join(' · ')}</small>}
  </span>
}
