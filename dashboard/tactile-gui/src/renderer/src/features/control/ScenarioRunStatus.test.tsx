import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { ScenarioRun } from '../../contracts/scenarios'
import { ScenarioRunStatus } from './ScenarioRunStatus'

const run: ScenarioRun = { run_id: 'r1', scenario_id: 'hold-arm-v1', state: 'running', context: 'live',
  devices: { robot: 'robot:arm' }, resources: { 'robot:arm': 'reserved' } }

describe('scenario run status', () => {
  it('shows the original failure phase independently of an observed arm stop and retained reservation', () => {
    const html = renderToStaticMarkup(<ScenarioRunStatus run={{ ...run, state: 'attention_required', phase: 'HOLD',
      stop_cause: 'disconnect', failure: { phase: 'GRASP', code: 'ROS_SERVICE_TIMEOUT', detail: 'RobotMode timed out' },
      resources: { 'robot:arm': 'attention_required' }, arm_evidence: { observed_stopped: true }
    }} />)
    expect(html).toContain('GRASP · ROS 서비스 응답 시간 초과 · RobotMode timed out')
    expect(html).toContain('팔 정지 관측 · 장비 예약 유지')
    expect(html).not.toContain('연결 또는 상태 확인 실패')
  })

  it('shows completion and grasp failure independently', () => {
    const ended: ScenarioRun = { ...run, state: 'succeeded', stop_cause: 'completed' }
    const html = renderToStaticMarkup(<ScenarioRunStatus run={{ ...ended, grasp_lost: true }} compact />)
    expect(html).toContain('실행 완료')
    expect(html).toContain('파지 실패')
    expect(html).not.toContain('정상 완료')
    expect(renderToStaticMarkup(<ScenarioRunStatus run={ended} />)).toContain('정상 완료')
  })

  it('preserves a separate execution failure after grasp loss', () => {
    const html = renderToStaticMarkup(<ScenarioRunStatus run={{ ...run, state: 'failed', grasp_lost: true,
      failure: { phase: 'HOLD', code: 'ROS_SERVICE_TIMEOUT', detail: 'RobotMode timed out' }
    }} />)
    expect(html).toContain('파지 실패')
    expect(html).toContain('HOLD · ROS 서비스 응답 시간 초과 · RobotMode timed out')
    expect(html).not.toContain('실행 완료')
  })

  it('shows a legacy user stop and does not infer stop from the request acknowledgement', () => {
    const html = renderToStaticMarkup(<ScenarioRunStatus run={{ ...run, state: 'stopping', phase: 'HOLD',
      stop_cause: 'user', stop_evidence: { 'robot:arm': { requested: true, acknowledged: true } },
      resources: { 'robot:arm': 'releasing' }
    }} />)
    expect(html).toContain('사용자 중지 요청')
    expect(html).toContain('팔 정지 미확인 · 장비 예약 해제 대기')
  })

  it('keeps a mounted arm reservation distinct from the arm role of the run', () => {
    const html = renderToStaticMarkup(<ScenarioRunStatus run={{ ...run, state: 'failed', stop_cause: 'error',
      devices: { gripper: 'gripper:g' }, resources: { 'robot:arm': 'released', 'gripper:g': 'released' }
    }} />)
    expect(html).toContain('장비 예약 해제')
    expect(html).not.toContain('팔 정지')
  })

  it('shows temporary sensor delay in GRASP and HOLD and clears it once stopping', () => {
    expect(renderToStaticMarkup(<ScenarioRunStatus run={{ ...run, phase: 'GRASP', sensor_wait: true }} />)).toContain('센서 입력 대기')
    expect(renderToStaticMarkup(<ScenarioRunStatus run={{ ...run, phase: 'HOLD', sensor_wait: true }} />)).toContain('보정 대기')
    expect(renderToStaticMarkup(<ScenarioRunStatus run={{ ...run, phase: 'HOLD', sensor_wait: false }} />)).not.toContain('보정 대기')
    expect(renderToStaticMarkup(<ScenarioRunStatus run={{ ...run, phase: 'HOLD', sensor_wait: true, state: 'stopping' }} />)).not.toContain('보정 대기')
  })
})
