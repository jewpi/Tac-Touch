import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { isLive } from '../../model/status'
import { initialState, toView, type AppState, type Mechanism, type SensorGroup, type Values } from '../../state/app'
import type { FeedbackEntry, FeedbackStore } from '../../state/feedback'
import { Sidebar } from './Sidebar'

const group: SensorGroup = {
  id: 'S1', name: '왼쪽', board: 'mcu0', mechanismId: 'gripper0', link: 'tip',
  channels: [0, 1, 2, 3], rows: 2, cols: 2, kinds: {}
}
const board: AppState['collectors'][number] = {
  key: group.board, name: group.board, port: 'mock', info: '', link: 'connected',
  channels: group.channels, layout: [], lastFrameAt: '12:30:05', data: 'fresh'
}
const invalid = { dx: 0, dy: 0, read_ok: false }
const valid = { dx: 0, dy: 0, read_ok: true }

function renderSidebar(values: Values, collector = board): string {
  const state: AppState = {
    ...initialState,
    mechanisms: [{
      id: 'gripper0', name: '그리퍼', model: 'AG-160-95', links: ['tip'],
      control: { state: 'none', port: null }
    }],
    collectors: [collector],
    groups: [group],
    values: { [collector.key]: values }
  }
  return renderState(state)
}

function renderState(state: AppState): string {
  return renderToStaticMarkup(<Sidebar state={state} live={(key) => isLive(toView(state, true, null, key))}
    current={new Set()} width={300} onOpen={() => {}} onSettings={() => {}} onAttach={() => {}} onDetach={() => {}} />)
}

describe('sidebar sensor group status', () => {
  it('shows receiving in both locations when at least one current channel is valid', () => {
    for (const values of [
      { 0: invalid, 1: valid, 2: invalid, 3: invalid },
      { 0: valid, 1: valid, 2: valid, 3: valid }
    ]) {
      const html = renderSidebar(values)
      expect(html.match(/class="tree-status ok" role="img" aria-label="수신 중"/g)).toHaveLength(2)
    }
  })

  it('shows no current value when all channels in the group are unusable', () => {
    const html = renderSidebar({ 0: invalid, 1: invalid, 2: invalid, 3: invalid, 4: valid })
    expect(html.match(/class="tree-status none" role="img" aria-label="현재 값 없음"/g)).toHaveLength(2)
  })

  it('keeps both groups gray for stale or disconnected boards with retained samples', () => {
    for (const collector of [{ ...board, data: 'stale' }, { ...board, link: 'disconnected' }] as const) {
      const html = renderSidebar({ 1: valid }, collector)
      expect(html.match(/class="tree-status none" role="img" aria-label="현재 값 없음"/g)).toHaveLength(2)
    }
  })
})

const arm: Mechanism = { id: 'arm0', name: '로봇팔', model: 'Nova 2', links: [], control: { state: 'none', port: null } }
const gripper: Mechanism = { ...arm, id: 'gripper0', name: '그리퍼', model: 'AG-160-95' }
const ros: FeedbackEntry = {
  source: 'robot:arm', model: 'nova2', origin: 'ros', context: 'live', session: 'demo', seq: 1,
  status: 'fresh', receivedAtMs: 100, detail: null,
  latest: {
    schema_version: 1, model: 'nova2', device_id: 'arm', origin: 'ros', source_freshness: 'unverified',
    valid: true, transport_state: 'receiving', joint_position_rad: { joint1: 0 }, sample_stamp: { sec: 1, nanosec: 0 }
  }
}
const rosGripper: FeedbackEntry = { ...ros, source: 'gripper:hand', model: 'ag95',
  latest: { ...ros.latest!, model: 'ag95', device_id: 'hand', joint_position_rad: { gripper_finger1_joint: 0 } } }

function mechanismStatus(mechanisms: Mechanism[], entries: FeedbackEntry[], transport: FeedbackStore['transport'] = 'ready'): string[] {
  const html = renderState({ ...initialState, mechanisms, feedback: {
    session: ros.session, transport, entries: Object.fromEntries(entries.map((entry) => [entry.source, entry]))
  } })
  return [...html.matchAll(/class="tree-status ([^"]+)" role="img" aria-label="([^"]+)"/g)]
    .map(([, health, label]) => `${health}: ${label}`)
}

describe('sidebar mechanism status', () => {
  it('shows fresh live ROS feedback for the associated arm and gripper', () => {
    expect(mechanismStatus([arm, gripper], [ros, rosGripper])).toEqual(['ok: ROS 상태 수신 중', 'ok: ROS 상태 수신 중'])
    expect(mechanismStatus([arm, gripper], [ros])).toEqual(['ok: ROS 상태 수신 중', 'none: 제어 미연결'])
  })

  it('lights only the mechanism with the selected source if matching would be ambiguous', () => {
    const secondArm = { ...arm, id: 'arm1', name: '다른 로봇팔' }
    expect(mechanismStatus([arm, secondArm], [ros])).toEqual(['none: 제어 미연결', 'none: 제어 미연결'])
    expect(mechanismStatus([{ ...arm, feedbackSource: ros.source }, secondArm], [ros]))
      .toEqual(['ok: ROS 상태 수신 중', 'none: 제어 미연결'])
    expect(mechanismStatus([{ ...arm, feedbackSource: 'robot:missing' }, { ...gripper, feedbackSource: null }], [ros, rosGripper]))
      .toEqual(['none: 제어 미연결', 'none: 제어 미연결'])
  })

  it('keeps stale, disconnected and recorded feedback gray and preserves the mock connection', () => {
    expect(mechanismStatus([arm], [{ ...ros, status: 'stale' }])).toEqual(['none: 제어 미연결'])
    expect(mechanismStatus([arm], [ros], 'closed')).toEqual(['none: 제어 미연결'])
    expect(mechanismStatus([arm], [{ ...ros, context: 'replay' }])).toEqual(['none: 제어 미연결'])
    expect(mechanismStatus([{ ...arm, control: { state: 'mock', port: null } }], [])).toEqual(['ok: 제어 연결됨(모의)'])
  })
})
