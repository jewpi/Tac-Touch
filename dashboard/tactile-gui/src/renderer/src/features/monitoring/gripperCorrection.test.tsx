import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { ApplicationMessage } from '../../contracts/protocol'
import { emptyGripperHistory, GRIPPER_POINT_LIMIT, GRIPPER_WINDOW_US, gripperStepPath, gripperWindowPoints,
  isGripperTraceFresh, receiveGripperControl, selectGripperKey, setGripperHistoryTransport } from './gripperCorrection'
import { GripperCorrectionGraph, startGripperPlotClock } from './GripperCorrectionGraph'
import { projectRecordedGripperTracks, recordedGripperHistoryAt, selectRecordedGripperKey } from './recordedGripperHistory'

const message = (seq: number, position: number | null, extra: Record<string, unknown> = {}): Extract<ApplicationMessage, { topic: 'control/state' }> => ({
  type: 'msg', topic: 'control/state', source: 'gripper:gripper0', session: 'demo', seq, t_host_us: seq * 1_000_000,
  payload: { device_key: 'gripper0', generation: 2, execution_context: 'mock', target: position === null ? null : { position, force: 20 },
    observed_position: 490, correction: { start_us: 1_000_000, anchor_position: 500 }, ...extra }
})
const fixture = () => [500, 499, 498].reduce((h, p, i) => receiveGripperControl(h, message(i + 1, p)), emptyGripperHistory('demo'))

describe('gripper command-target history', () => {
  it('records real target changes, preserves observation separately, and ignores heartbeat duplicates', () => {
    let history = fixture()
    history = receiveGripperControl(history, message(4, 498))
    expect(history.devices.gripper0.points.map((p) => p.position)).toEqual([500, 499, 498])
    expect(history.devices.gripper0).toMatchObject({ position: 498, observed: 490, anchor: 500, active: true, mock: true })
    const stopped = receiveGripperControl(history, message(5, null, { correction: null }))
    expect(stopped.devices.gripper0).toMatchObject({ position: 498, active: false })
    expect(stopped.devices.gripper0.points).toEqual(history.devices.gripper0.points)
  })

  it('keeps previous commands at the next correction cycle and rejects stale sessions and sequences', () => {
    const old = fixture()
    expect(receiveGripperControl(old, message(1, 900))).toBe(old)
    expect(receiveGripperControl(old, { ...message(4, 900), session: 'previous' })).toBe(old)
    expect(receiveGripperControl(old, { ...message(4, 900), t_host_us: 1 })).toBe(old)
    const next = receiveGripperControl(old, message(4, 600, { generation: 4, correction: { start_us: 4_000_000, anchor_position: 600 } }))
    expect(next.devices.gripper0.points.map((p) => p.position)).toEqual([500, 499, 498, 600])
    expect(next.segments.gripper0).toHaveLength(1)
    expect(next.devices.gripper0.anchor).toBe(600)
    expect(emptyGripperHistory('new-session').devices).toEqual({})
  })

  it('bounds history memory and never chooses an arbitrary gripper when several are present', () => {
    let history = emptyGripperHistory('demo')
    for (let i = 1; i <= 400; i++) history = receiveGripperControl(history, message(i, 500 - i))
    expect(history.devices.gripper0.points).toHaveLength(GRIPPER_POINT_LIMIT)
    const other = { ...message(401, 333), payload: { ...message(401, 333).payload, device_key: 'other' } }
    history = receiveGripperControl(history, other)
    expect(selectGripperKey(history)).toBe('')
    expect(selectGripperKey(history, undefined, 'gripper0')).toBe('gripper0')
    expect(selectGripperKey(history, 'other')).toBe('other')
  })

  it('draws commands as steps instead of interpolating physical motion', () => {
    expect(gripperStepPath(fixture().devices.gripper0.points, (t) => t / 1_000_000, (p) => p))
      .toBe('M1.00,500.00 H2.00V499.00 H3.00V498.00')
  })

  it('scrolls a fixed 30-second window with a flat current target and no incoming messages', () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'performance'] })
    const history = fixture()
    const points = history.segments.gripper0[0].points
    vi.advanceTimersByTime(4_000)
    let path = ''
    const stop = startGripperPlotClock((rendererMs) => {
      const toUs = rendererMs * 1_000
      const fromUs = toUs - GRIPPER_WINDOW_US
      path = gripperStepPath(gripperWindowPoints(points, fromUs), (t) => (t - fromUs) / 1_000_000, (p) => p, toUs)
    })
    try {
      expect(path).toBe('M27.00,500.00 H28.00V499.00 H29.00V498.00 H30.00')
      vi.advanceTimersByTime(5_000)
      expect(path).toBe('M22.00,500.00 H23.00V499.00 H24.00V498.00 H30.00')
      vi.advanceTimersByTime(30_000)
      expect(path).toBe('M0.00,498.00 H30.00')
      expect(history.devices.gripper0.points).toEqual(fixture().devices.gripper0.points)
      expect(history.devices.gripper0.observed).toBe(490)
      stop()
      vi.advanceTimersByTime(5_000)
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      stop()
      vi.useRealTimers()
    }
  })

  it('carries the earlier target to the window boundary and keeps the next exact step', () => {
    expect(gripperWindowPoints(fixture().devices.gripper0.points, 2_500_000)).toEqual([
      { atUs: 2_500_000, position: 499 }, { atUs: 3_000_000, position: 498 },
    ])
    expect(gripperWindowPoints(fixture().devices.gripper0.points, 2_000_000)).toEqual([
      { atUs: 2_000_000, position: 499 }, { atUs: 3_000_000, position: 498 },
    ])
  })

  it('freezes through an extended disconnect then waits for the first valid same-Core snapshot before drawing again', () => {
    const initial = receiveGripperControl(setGripperHistoryTransport(emptyGripperHistory(), 'ready', 'demo', 0), message(3, 498), 1_000)
    const closing = setGripperHistoryTransport(initial, 'closed', '', 4_000)
    const opening = setGripperHistoryTransport(closing, 'open', '', 37_000)
    expect(opening.frozenAtUs).toBe(4_000_000)
    expect(opening.segments.gripper0).toEqual(closing.segments.gripper0)
    expect(isGripperTraceFresh(opening, 'gripper0')).toBe(false)
    expect(receiveGripperControl(opening, message(4, 450), 37_000)).toBe(opening)

    const reconnect = setGripperHistoryTransport(closing, 'ready', 'demo', 7_000)
    expect(reconnect.devices.gripper0).toEqual(closing.devices.gripper0)
    expect(reconnect.segments.gripper0).toHaveLength(1)
    expect(isGripperTraceFresh(reconnect, 'gripper0')).toBe(false)
    expect(receiveGripperControl(reconnect, message(3, 999), 8_000)).toBe(reconnect)
    const renewed = receiveGripperControl(reconnect, message(3, 498), 9_000)
    expect(isGripperTraceFresh(renewed, 'gripper0')).toBe(true)
    expect(renewed.devices.gripper0.points).toEqual([{ atUs: 3_000_000, position: 498 }])
    expect(renewed.segments.gripper0.map(({ startUs, endUs }) => [startUs, endUs])).toEqual([
      [1_000_000, 4_000_000], [9_000_000, null],
    ])

    const lateReconnect = setGripperHistoryTransport(opening, 'ready', 'demo', 40_000)
    expect(lateReconnect.segments.gripper0).toBeUndefined()
  })

  it('caps chart points across rapid repeated reconnects even within one 30-second window', () => {
    let history = emptyGripperHistory()
    for (let i = 0; i < GRIPPER_POINT_LIMIT + 10; i++) {
      history = setGripperHistoryTransport(history, 'ready', 'demo', i * 10)
      history = receiveGripperControl(history, message(i + 1, 500 + i), i * 10 + 2)
      history = setGripperHistoryTransport(history, 'closed', '', i * 10 + 3)
    }
    expect(history.segments.gripper0.reduce((total, segment) => total + segment.points.length, 0)).toBe(GRIPPER_POINT_LIMIT)
    expect(history.devices.gripper0.points).toHaveLength(GRIPPER_POINT_LIMIT)
  })
})

describe('recorded gripper correction history', () => {
  it('uses elapsed recording positions for forward and backward seeks without reading future states', () => {
    const tracks = projectRecordedGripperTracks([
      message(2, 499, { observed_position: 496 }), message(4, 497, { observed_position: 492 }),
      message(5, 497, { correction: null, observed_position: 491 }),
    ], 1_000_000)
    const at = (time: number) => recordedGripperHistoryAt(tracks, time)
    expect(at(0).devices).toEqual({})
    expect(at(0).segments.gripper0).toEqual([])
    expect(at(4_000_000).devices.gripper0).toMatchObject({
      position: 497, anchor: 500, observed: 491, active: false,
      points: [{ atUs: 1_000_000, position: 499 }, { atUs: 3_000_000, position: 497 }],
    })
    const rewind = at(1_500_000)
    expect(rewind.frozenAtUs).toBe(1_500_000)
    expect(rewind.devices.gripper0).toMatchObject({
      position: 499, anchor: 500, observed: 496, active: true, points: [{ atUs: 1_000_000, position: 499 }],
    })
    expect(at(1_500_000)).toEqual(rewind)
  })

  it('leaves a gap for unconfigured and missing-target states, and rejects a mismatched device envelope', () => {
    const tracks = projectRecordedGripperTracks([
      message(1, 500), { ...message(2, 999), source: 'gripper:wrong' },
      message(3, 500, { adapter: 'unconfigured' }),
      message(4, null, { correction: null, observed_position: 491 }),
      message(5, 495, { correction: null, observed_position: 490 }),
    ], 0)
    const unavailable = recordedGripperHistoryAt(tracks, 3_500_000)
    expect(unavailable.devices).toEqual({})
    expect(unavailable.segments.gripper0[0]).toMatchObject({ endUs: 3_000_000, points: [{ atUs: 1_000_000, position: 500 }] })
    const actualOnly = recordedGripperHistoryAt(tracks, 4_000_000)
    expect(actualOnly.devices.gripper0).toMatchObject({ position: null, observed: 491, anchor: null })
    const resumed = recordedGripperHistoryAt(tracks, 6_000_000)
    expect(resumed.devices.gripper0).toMatchObject({ position: 495, anchor: null })
    expect(resumed.segments.gripper0.map(({ startUs, endUs }) => [startUs, endUs])).toEqual([[1_000_000, 3_000_000], [5_000_000, null]])
  })

  it('names all recorded devices before the first reading without combining them or guessing a selection', () => {
    const tracks = projectRecordedGripperTracks([
      message(1, 500),
      { ...message(2, 700, { device_key: 'other', observed_position: 690 }), source: 'gripper:other' },
      { ...message(3, 999), topic: 'gripper/command' },
    ], 0)
    const initial = recordedGripperHistoryAt(tracks, 0)
    expect(selectRecordedGripperKey(initial)).toBe('')
    expect(selectRecordedGripperKey(initial, 'unrecorded', 'other')).toBe('other')
    expect(selectRecordedGripperKey(initial, 'gripper0', 'other')).toBe('gripper0')
    const later = recordedGripperHistoryAt(tracks, 3_000_000)
    expect(later.devices.gripper0.position).toBe(500)
    expect(later.devices.other).toMatchObject({ position: 700, observed: 690 })
  })

  it('preserves a step that began before the latest 30-second window and resets the sequence with a new Core session', () => {
    const tracks = projectRecordedGripperTracks([
      message(1, 500), { ...message(1, 499), session: 'next', t_host_us: 35_000_000 },
    ], 0)
    const history = recordedGripperHistoryAt(tracks, 36_000_000)
    expect(history.segments.gripper0.map(({ session, startUs, endUs }) => [session, startUs, endUs])).toEqual([
      ['demo', 1_000_000, 35_000_000], ['next', 35_000_000, null],
    ])
    expect(gripperWindowPoints(history.segments.gripper0[0].points, 6_000_000)).toEqual([{ atUs: 6_000_000, position: 500 }])
  })
})

describe('gripper correction graph', () => {
  const render = (connected = true, replaying = false) => renderToStaticMarkup(createElement(GripperCorrectionGraph, {
    data: { history: fixture(), connected, replaying }
  }))
  it('keeps the same 0–1000 axis across live, empty and recorded graphs', () => {
    const tracks = projectRecordedGripperTracks([message(1, 750)], 0)
    const recorded = renderToStaticMarkup(createElement(GripperCorrectionGraph, {
      data: { history: fixture(), connected: false, replaying: true, replayHistory: recordedGripperHistoryAt(tracks, 2_000_000) },
    }))
    for (const html of [render(), render(true, true), recorded]) {
      expect(html).toContain('<text x="36" y="120" text-anchor="end">0</text>')
      expect(html).toContain('<text x="36" y="70" text-anchor="end">500</text>')
      expect(html).toContain('<text x="36" y="20" text-anchor="end">1,000</text>')
    }
    expect(render()).toContain('y1="66" x2="960" y2="66" class="gripper-graph-anchor"')
    expect(recorded).toContain('cy="41" r="4" class="gripper-graph-dot"')
  })
  it('labels the command target, closing delta and actual observation with their distinct meanings', () => {
    const html = render()
    expect(html).toContain('그리퍼 보정 그래프')
    expect(html).toContain('498')
    expect(html).toContain('추가 조임 2')
    expect(html).toContain('관측 위치 490')
    expect(html).toContain('실제 도착 미확인')
    expect(html).toContain('모의')
    expect(html).toContain('−30초')
    expect(html).toContain('현재')
    expect(html).toContain('cx="960"')
    expect(html).not.toMatch(/NaN|Infinity/)
  })
  it('labels disconnected values and excludes live positions from recording replay', () => {
    expect(render(false)).toContain('연결 끊김 · 마지막 수신값')
    const html = render(true, true)
    expect(html).toContain('기록된 그리퍼 보정 데이터가 없습니다.')
    expect(html).not.toContain('498')
    expect(html).not.toContain('490')
    expect(html).not.toContain('gripper-graph-line')
  })

  it('renders the recorded target and actual position at the cursor without a live connection', () => {
    const tracks = projectRecordedGripperTracks([
      message(1, 499, { observed_position: 495 }), message(3, 497, { observed_position: 493 }),
    ], 0)
    const html = renderToStaticMarkup(createElement(GripperCorrectionGraph, {
      data: { history: fixture(), connected: false, replaying: true, replayHistory: recordedGripperHistoryAt(tracks, 2_000_000) },
    }))
    expect(html).toContain('<strong>499</strong>')
    expect(html).toContain('추가 조임 1')
    expect(html).toContain('기록된 관측 위치 495')
    expect(html).toContain('재생 위치')
    expect(html).toContain('class="gripper-graph-line"')
    expect(html).not.toContain('관측 위치 490')
    expect(html).not.toContain('<strong>497</strong>')
  })

  it('shows an archived curve after Core restart without presenting its readings as current or joining the new line', () => {
    vi.useFakeTimers({ toFake: ['performance'] })
    try {
      const closing = setGripperHistoryTransport(fixture(), 'closed', '', 4_000)
      const waiting = setGripperHistoryTransport(closing, 'ready', 'next', 7_000)
      const plot = (history: ReturnType<typeof emptyGripperHistory>) => renderToStaticMarkup(createElement(GripperCorrectionGraph, {
        data: { history, connected: true, replaying: false }
      }))
      expect(plot(waiting)).toContain('class="gripper-graph-line"')
      expect(plot(waiting)).toContain('그리퍼 상태 수신 대기')
      expect(plot(waiting)).not.toContain('관측 위치 490')
      expect(waiting.devices.gripper0).toBeUndefined()
      const fresh = receiveGripperControl(waiting, { ...message(1, 700, { observed_position: 692 }), session: 'next' }, 9_000)
      expect(plot(fresh)).toContain('관측 위치 692')
      expect(plot(fresh)).toContain('Core 재시작')
      expect(plot(fresh).match(/class="gripper-graph-line"/g)).toHaveLength(2)
      expect(fresh.devices.gripper0.points).toEqual([{ atUs: 1_000_000, position: 700 }])
      expect(fresh.segments.gripper0.map(({ startUs, endUs }) => [startUs, endUs])).toEqual([
        [1_000_000, 4_000_000], [9_000_000, null],
      ])
    } finally {
      vi.useRealTimers()
    }
  })
})
