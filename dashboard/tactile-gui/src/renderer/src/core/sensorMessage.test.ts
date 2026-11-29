import { describe, expect, it } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { ChannelSample, LinkPayload } from './mockCore'
import { cellVector, rawVector, readSensorMessage, sampleStatus, tipVector } from './sensorMessage'
import { appReducer, initialState, toView, type AppState, type SensorGroup } from '../state/app'
import { describeSensor, isLive } from '../model/status'
import { GraphPane, oneSource, SensorPane, ValuePane } from '../features/monitoring/SensorPane'
import { sensorDisplay } from '../features/monitoring/deadband'
import { DeviceSettingsDialog, connectStatus, reasonText } from '../features/devices/DeviceDialog'

const sample = (patch: Partial<ChannelSample> = {}): ChannelSample => ({
  channel_id: 0, dx: 0, dy: 0, read_ok: null, suspect_fail: false, tip_dx: 0, tip_dy: 0,
  frame_avg: 142, shutter: 37, iqa: 91, ...patch
})
const envelope = { type: 'msg', source: 'sensor:mcu0', session: 'example-35', seq: 1, t_host_us: 5038110021, t_device_ms: 123456, msg_ver: '0.1' }
const frame = (channels = [sample()], seq = 1) => ({ ...envelope, seq, topic: 'sensor/frame', payload: { source_profile: 'csv', sequence: null, channels } })
const link = (patch: Partial<LinkPayload> = {}) => ({
  ...envelope, t_device_ms: null, topic: 'sensor/link',
  payload: { state: 'connected', port: 'COM5', lost: 2, invalid_lines: 3, profile_unknown: false, channels: [0, 4, 5], ...patch }
})
const receive = (state: AppState, msg: unknown, at = '12:00:01'): AppState => appReducer(state, { type: 'core', msg, at })
const ready = (): AppState => receive(appReducer(initialState, { type: 'collector/request', key: 'mcu0', port: 'COM5', info: '' }), link())

describe('-38 sensor boundary and display state', () => {
  it('preserves E1 zero, raw/tip, null placement, quality and original envelope without requiring extensions', () => {
    const msg = frame([sample(), sample({ channel_id: 4, dx: 4, dy: -1, tip_dx: -4, tip_dy: -1 }),
      sample({ channel_id: 5, dx: 2, dy: 3, tip_dx: null, tip_dy: null })])
    const state = receive(ready(), msg)
    expect(state.collectors[0].frame).toEqual(msg)
    expect(state.collectors[0].linkInfo).toEqual(link().payload)
    expect(rawVector(state.values.mcu0[0])).toEqual({ dx: 0, dy: 0 })
    expect(state.traceFrames.mcu0[0][0]).toBe(0)
    expect(tipVector(state.values.mcu0[4])).toEqual({ dx: -4, dy: -1 })
    expect(tipVector(state.values.mcu0[5])).toBeNull()
    expect(rawVector(state.values.mcu0[5])).toEqual({ dx: 2, dy: 3 })
    expect(sampleStatus(state.values.mcu0[5])).toContain('배치 미확인')
  })

  it('reads raw channels from older unconfigured recordings with no tip axes', () => {
    const msg = frame([sample({ dx: 3, dy: -2, tip_dx: undefined, tip_dy: undefined })])
    const state = receive(ready(), { ...msg, payload: { ...msg.payload, normalization_status: 'unconfigured' } })
    expect(rawVector(state.values.mcu0[0])).toEqual({ dx: 3, dy: -2 })
    expect(tipVector(state.values.mcu0[0])).toBeNull()
  })

  it.each([
    ['empty channels (E2)', { ...frame(), payload: { source_profile: 'csv', channels: [] } }],
    ['bad numeric type (E3)', { ...frame(), payload: { source_profile: 'csv', channels: [{ ...sample(), dx: 'bad' }] } }],
    ['duplicate ids', frame([sample(), sample()])],
    ['nonfinite raw', frame([sample({ dx: NaN })])],
    ['half-null tip', frame([sample({ tip_dx: null })])],
    ['missing read state', frame([sample({ read_ok: undefined })])],
    ['unsafe time', { ...frame(), t_host_us: Number.MAX_SAFE_INTEGER + 1 }],
    ['missing version', { ...frame(), msg_ver: undefined }],
    ['missing message type', { ...frame(), type: undefined }],
    ['negative sequence', { ...frame(), seq: -1 }]
  ])('rejects %s without replacing the last valid frame/time/history', (_name, msg) => {
    const before = receive(ready(), frame())
    const after = receive(before, msg, '12:00:99')
    expect(after.values).toBe(before.values)
    expect(after.traceFrames).toBe(before.traceFrames)
    expect(after.collectors[0].frame).toBe(before.collectors[0].frame)
    expect(after.collectors[0].lastFrameAt).toBe('12:00:01')
    expect(toView(after, true).data).toBe('error')
    expect(isLive(toView(after, true))).toBe(false)
  })

  it('shows an input error before the first valid frame too', () => {
    expect(describeSensor(toView(receive(ready(), frame([])), true)).text).toContain('빈 센서 프레임')
  })

  it.each([
    { ...frame(), msg_ver: 'future' },
    { ...frame(), payload: { ...frame().payload, source_profile: 'ext1' } }
  ])('retains unsupported inputs as an error rather than normal zero', (msg) => {
    expect(readSensorMessage(msg).kind).toBe('unsupported')
    const state = receive(ready(), msg)
    expect(isLive(toView(state, true))).toBe(false)
    expect(describeSensor(toView(state, true)).text).toContain('미지원')
  })

  it('ignores unrelated topics and unregistered sources without treating them as frames', () => {
    const state = ready()
    expect(receive(state, { ...envelope, topic: 'config/layout', payload: {} })).toBe(state)
    expect(receive(state, { ...envelope, topic: 'detect/result', payload: {} })).toBe(state)
    expect(receive(state, { ...frame(), source: 'sensor:mcu9' })).toBe(state)
  })

  it('propagates profile_unknown and waits for a confirmed header and a new frame', () => {
    let state = receive(ready(), frame())
    state = receive(state, link({ profile_unknown: true }))
    expect(toView(state, true).link.profile_unknown).toBe(true)
    expect(describeSensor(toView(state, true)).text).toContain('프로필')
    expect(receive(state, frame([sample({ dx: 9 })], 2))).toBe(state)
    state = receive(state, link())
    expect(toView(state, true).data).toBe('none')
    expect(isLive(toView(receive(state, frame([sample()], 2)), true))).toBe(true)
  })

  it('removes missing current channels and preserves the frame slots across failure and recovery', () => {
    let state = receive(ready(), frame([sample(), sample({ channel_id: 4, dx: 3 })]))
    state = receive(state, frame([sample()], 2))
    expect(state.values.mcu0[4]).toBeUndefined()
    expect(state.traceFrames.mcu0).toEqual([{ 0: 0, 4: 3 }, { 0: 0 }])
    state = receive(state, frame([sample({ read_ok: false })], 3))
    expect(rawVector(state.values.mcu0[0])).toBeNull()
    expect(state.traceFrames.mcu0.at(-1)).toEqual({})
    state = receive(state, frame([sample({ dx: 3, dy: 4 })], 4))
    expect(state.traceFrames.mcu0).toEqual([{ 0: 0, 4: 3 }, { 0: 0 }, {}, { 0: 5 }])
  })

  it('keeps a five-second receive-time window, with timestamps on unavailable samples', () => {
    const timed = (state: AppState, msg: unknown, atMs: number): AppState =>
      appReducer(state, { type: 'core', msg, at: '12:00:01', atMs })
    let state = timed(ready(), frame([sample({ dx: 3 })], 1), 0.001)
    const displayed = sensorDisplay(state, 5)
    expect(displayed.traceFrames.mcu0).toEqual([{ 0: 0, atUs: 1 }])
    expect(displayed.traceClockUs).toBe(1)

    state = timed(state, frame([sample({ read_ok: false })], 2), 100)
    state = timed(state, frame([sample({ dx: 6 })], 3), 5100)
    expect(state.traceClockUs).toBe(5_100_000)
    expect(state.traceFrames.mcu0).toEqual([{ atUs: 100_000 }, { 0: 6, atUs: 5_100_000 }])
  })

  it('keeps suspected failure separate and gives explicit success priority (Q6)', () => {
    const suspected = sample({ suspect_fail: true, iqa: 255 })
    expect(rawVector(suspected)).toBeNull()
    expect(sampleStatus(suspected)).toContain('실패 의심')
    expect(rawVector({ ...suspected, read_ok: true })).toEqual({ dx: 0, dy: 0 })
    expect(sampleStatus({ ...suspected, read_ok: true })).toBe('읽기 성공 보고')
  })

  it('accepts csv_v2 invalid sentinels as diagnostic values, excluding them from current charts', () => {
    const msg = frame([sample({ read_ok: false, dx: -32768, dy: -32768, tip_dx: null, tip_dy: null, frame_avg: -1, shutter: -1, iqa: -1, status: 0 })])
    msg.payload.source_profile = 'csv_v2'
    const state = receive(ready(), msg)
    expect(state.collectors[0].frame).toEqual(msg)
    expect(state.values.mcu0[0].dx).toBe(-32768)
    expect(rawVector(state.values.mcu0[0])).toBeNull()
    expect(state.traceFrames.mcu0).toEqual([{}])
  })

  it.each(['disconnected', 'no_data', 'connecting'] as const)('requires a fresh frame after %s → connected', (stateName) => {
    let state = receive(ready(), frame())
    state = receive(state, link({ state: stateName }))
    expect(isLive(toView(state, true))).toBe(false)
    state = receive(state, link())
    expect(toView(state, true).data).toBe('none')
    state = receive(state, frame([sample({ dx: 3 })], 2))
    expect(isLive(toView(state, true))).toBe(true)
    expect(state.traceFrames.mcu0).toEqual([{ 0: 3 }])
  })

  it('does not infer elapsed-time freshness, and rejects older frames or another session', () => {
    const state = receive(ready(), frame([sample()], 10))
    expect(receive(state, frame([sample({ dx: 9 })], 9))).toBe(state)
    const changed = receive(state, { ...frame(), session: 'another-core' })
    expect(changed.values).toBe(state.values)
    expect(describeSensor(toView(changed, true)).text).toContain('동기화 대기')
    expect(toView(state, true).data).toBe('fresh') // no invented local timeout
  })

  it('preserves an explicitly empty channel list on header change and waits for new data', () => {
    const state = receive(receive(ready(), frame()), link({ channels: [] }))
    expect(state.collectors[0].channels).toEqual([])
    expect(isLive(toView(state, true))).toBe(false)
    const noExtra = link()
    delete (noExtra.payload as Partial<LinkPayload>).channels
    expect(readSensorMessage(noExtra).kind).toBe('message') // channels is not a required wire field
  })
})

describe('-38 received samples → existing panels', () => {
  const group: SensorGroup = { id: 's1', name: 'S1', board: 'mcu0', channels: [0, 4, 5], kinds: {}, rows: 1, cols: 3, mechanismId: null, link: null }
  const actions = { onClose: () => {} }

  it('projects one radial deadband onto current values and history without modifying received data', () => {
    const message = frame([
      sample({ dx: 3, dy: 4, tip_dx: -3, tip_dy: 4 }),
      sample({ channel_id: 4, dx: -4, dy: -4, tip_dx: null, tip_dy: null }),
      sample({ channel_id: 5, dx: 1, dy: 0, read_ok: false })
    ])
    const state = receive(ready(), message)
    const displayed = sensorDisplay({
      ...state,
      values: { ...state.values, mcu1: { 0: { dx: 0, dy: -5 } } },
      traceFrames: { ...state.traceFrames, mcu1: [{ 0: 6 }, { 0: 5 }] }
    }, 5)

    expect(displayed.values.mcu0[0]).toMatchObject({ dx: 0, dy: 0, tip_dx: 0, tip_dy: 0, iqa: 91 })
    expect(displayed.values.mcu0[4]).toBe(state.values.mcu0[4])
    expect(displayed.values.mcu0[5]).toBe(state.values.mcu0[5])
    expect(displayed.values.mcu1[0]).toEqual({ dx: 0, dy: 0 })
    expect(displayed.traceFrames.mcu0).toEqual([{ 0: 0, 4: Math.hypot(4, 4) }])
    expect(displayed.traceFrames.mcu1).toEqual([{ 0: 6 }, { 0: 0 }])

    const props = { ...oneSource(group, displayed.values.mcu0, true), actions }
    const html = renderToStaticMarkup(createElement(ValuePane, props))
    expect(html).toContain('>0.0</b>')
    expect(html).toContain('>5.7</b>')
    expect(html).toContain('>읽기 실패</b>')
    const graph = renderToStaticMarkup(createElement(GraphPane, {
      group, data: { ...displayed, groups: [group] }, live: () => true, actions, onSelect: () => {}
    }))
    expect(graph).toContain('>0.0</b>')
    expect(graph).not.toContain('>5.0</b>')

    expect(state.values.mcu0[0]).toMatchObject({ dx: 3, dy: 4, tip_dx: -3, tip_dy: 4 })
    expect(state.traceFrames.mcu0).toEqual([{ 0: 5, 4: Math.hypot(4, 4) }])
    expect(displayed.collectors[0].frame).toEqual(message)
    expect(sensorDisplay(state, 4).traceFrames.mcu0[0][0]).toBe(5)
    expect(sensorDisplay(state, 6).traceFrames.mcu0[0][4]).toBe(0)
    expect(sensorDisplay(state, 0)).toBe(state)
  })

  it('shows a valid zero, a failed read in the value spot and no data as —', () => {
    const state = receive(ready(), frame([sample(), sample({ channel_id: 4, read_ok: false, dx: 9 })]))
    const html = renderToStaticMarkup(createElement(ValuePane, { ...oneSource(group, state.values.mcu0, true), actions }))
    expect(html).toContain('>0.0</b>')
    expect(html).toContain('>읽기 실패</b>')  // ch4: raw 9는 보이지 않는다
    expect(html).not.toContain('>9.0</b>')
    expect(html.match(/>—<\/b>/g)).toHaveLength(1)  // ch5: 데이터 없음
  })

  const sigma = (channels: ChannelSample[]): string =>
    renderToStaticMarkup(createElement(SensorPane, { ...oneSource(group, receive(ready(), frame(channels)).values.mcu0, true), actions }))

  it('the 1×1 합성 never averages placed tip with unplaced raw (!95 리뷰: 다른 좌표계)', () => {
    const html = sigma([sample({ dx: 4, dy: 0, tip_dx: -4, tip_dy: 0 }), sample({ channel_id: 4, dx: 4, dy: 0, tip_dx: null, tip_dy: null })])
    expect(html).toContain('Σ ch0·ch4·ch5 합성')
    expect(html).not.toContain('dx</small>+0.0')  // 혼합 평균이면 0이 된다
    expect(html).toContain('dx</small>—')
  })

  it('the 1×1 합성 averages all-tip cells, or all-raw cells marked raw, and leaves failed reads out', () => {
    const tip = sigma([sample({ dx: 4, dy: -1, tip_dx: -4, tip_dy: -1 }), sample({ channel_id: 4, dx: 2, dy: 3, tip_dx: -2, tip_dy: 3 }),
      sample({ channel_id: 5, read_ok: false, dx: 9, dy: 9 })])
    expect(tip).toContain('Σ ch0·ch4·ch5 합성<')
    expect(tip).toContain('dx</small>−3.0')  // (−4 − 2) / 2, ch5 실패 제외
    expect(tip).toContain('aria-label="크기"')  // 크기 아이콘
    expect(tip).toContain('</svg>3.2</span>')  // √(3² + 1²), dx·dy 위 크기 표시
    const raw = sigma([sample({ dx: 4, dy: -1, tip_dx: null, tip_dy: null }), sample({ channel_id: 4, dx: 2, dy: 3, tip_dx: null, tip_dy: null })])
    expect(raw).toContain('Σ ch0·ch4·ch5 합성 · raw')
    expect(raw).toContain('dx</small>+3.0')
  })

  it('draws no line for a failed read in the graph', () => {
    const state = receive(ready(), frame([sample({ read_ok: false })]))
    const html = renderToStaticMarkup(createElement(GraphPane, {
      group, data: { ...state, groups: [group] }, live: () => true, actions, onSelect: () => {}
    }))
    expect(html).toContain('이동량 그래프')
    expect(html).toContain('표시할 데이터 없음')
    expect(html).not.toContain('<polyline')
  })

  const polylinePoints = (html: string): number[][][] =>
    [...html.matchAll(/<polyline[^>]* points="([^"]+)"/g)].map((match) =>
      match[1].split(' ').map((point) => point.split(',').map(Number)))

  const plotHeights = (html: string): number[][] =>
    polylinePoints(html).map((points) => points.map(([, y]) => y))

  const partialFrames = [
    [sample(), sample({ channel_id: 4, dx: 6 }), sample({ channel_id: 5 })],
    [sample({ dx: 6 }), sample({ channel_id: 4, dx: 6 }), sample({ channel_id: 5 })],
    [sample({ dx: 2 }), sample({ channel_id: 4, dx: 9, read_ok: false }), sample({ channel_id: 5, dx: 2 })],
    [sample({ dx: 4 }), sample({ channel_id: 5 })],
    [sample({ dx: 6 }), sample({ channel_id: 4, dx: 3 }), sample({ channel_id: 5 })],
    [sample({ dx: 6 }), sample({ channel_id: 4, dx: 6 }), sample({ channel_id: 5 })]
  ]

  it.each(['group', 'board'] as const)('preserves the %s frame means through partial reads and recovery', (by) => {
    const graph = (state: AppState): string => renderToStaticMarkup(createElement(GraphPane, {
      group,
      selection: { by, kind: 'shear', items: [by === 'group' ? group.id : group.board] },
      data: { ...state, groups: [group] },
      live: () => true,
      actions,
      onSelect: () => {}
    }))
    let state = receive(ready(), frame(partialFrames[0]))
    state = receive(state, frame(partialFrames[1], 2))
    const normal = graph(state)
    expect(normal).not.toContain('부분 수신')
    expect(plotHeights(normal)).toEqual([[140, 110]])

    state = receive(state, frame(partialFrames[2], 3))
    const failed = graph(state)
    expect(failed).toContain('부분 수신')
    expect(failed).toContain('>2.0</b>')
    expect(plotHeights(failed)).toEqual([[140, 110, 140]])
    expect(state.values.mcu0[4]).toMatchObject({ dx: 9, read_ok: false })

    state = receive(state, frame(partialFrames[3], 4))
    expect(plotHeights(graph(state))).toEqual([[140, 110, 140, 140]])
    expect(state.values.mcu0[4]).toBeUndefined()

    state = receive(state, frame(partialFrames[4], 5))
    const firstRecovery = graph(state)
    expect(firstRecovery).toContain('부분 수신')
    expect(firstRecovery).toContain('>3.0</b>')
    expect(plotHeights(firstRecovery)).toEqual([[140, 110, 140, 140, 125]])

    state = receive(state, frame(partialFrames[5], 6))
    expect(plotHeights(graph(state))).toEqual([[140, 110, 140, 140, 125, 110]])
  })

  it('retains both valid channel segments without bridging failed and omitted samples', () => {
    const state = partialFrames.reduce((current, channels, index) => receive(current, frame(channels, index + 1)), ready())
    const html = renderToStaticMarkup(createElement(GraphPane, {
      group,
      selection: { by: 'channel', kind: 'shear', items: ['mcu0:4'] },
      data: { ...state, groups: [group] },
      live: () => true,
      actions,
      onSelect: () => {}
    }))
    expect(plotHeights(html)).toEqual([[80, 80], [125, 80]])
    const [[first, second], [fifth, sixth]] = polylinePoints(html)
    expect(fifth[0] - second[0]).toBeCloseTo(3 * (sixth[0] - fifth[0]))
    expect(second[0] - first[0]).toBeCloseTo(sixth[0] - fifth[0])
  })

  it('keeps isolated group samples when a frame has no valid channels', () => {
    const failed = sample({ read_ok: false })
    let state = receive(ready(), frame(partialFrames[0]))
    state = receive(state, frame([failed], 2))
    state = receive(state, frame(partialFrames[1], 3))
    const html = renderToStaticMarkup(createElement(GraphPane, {
      group,
      selection: { by: 'group', kind: 'shear', items: [group.id] },
      data: { ...state, groups: [group] },
      live: () => true,
      actions,
      onSelect: () => {}
    }))
    expect(html).not.toContain('표시할 데이터 없음')
    expect(polylinePoints(html)).toEqual([])
    expect(html.match(/<line\b[^>]* stroke="var\(--series-1\)"/g)).toHaveLength(2)
  })

  it('the graph legend shows — for a board that is not live, only that board (!95 리뷰)', () => {
    const state = receive(ready(), frame([sample({ dx: 3, dy: 4 })]))
    const graph = (live: boolean): string => renderToStaticMarkup(createElement(GraphPane, {
      group, data: { ...state, groups: [group] }, live: () => live, actions, onSelect: () => {}
    }))
    expect(graph(true)).toContain('>5.0</b>')
    const dead = graph(false)
    expect(dead).not.toContain('>5.0</b>')
    expect(dead).toContain('마지막 유효 데이터')
  })

  it('shows original clocks separately from GUI receipt and does not announce receiving on reconnect', () => {
    let state = receive(ready(), frame())
    state = receive(receive(state, link({ state: 'disconnected' })), link())
    const html = renderToStaticMarkup(createElement(DeviceSettingsDialog, {
      state, dispatch: () => {}, call: () => {}, onBuild: () => {}, onAddSensor: () => {}, onClose: () => {}
    }))
    expect(html).toContain('데이터 대기')
    expect(html).toContain('PC 단조 μs')
    expect(html).toContain('5038110021')
    expect(html).toContain('123456')
    expect(html).not.toContain('수신 중')
  })
})

describe('-38 channel cells without core placement (10/30 실물: 실물 모드 게이트웨이는 tip_dx를 보내지 않음)', () => {
  const v2 = (channels: ChannelSample[], seq = 1) => ({ ...frame(channels, seq), payload: { source_profile: 'csv_v2', sequence: null, channels } })
  const one: SensorGroup = { id: 's2', name: 'S2', board: 'mcu0', channels: [2], kinds: {}, rows: 1, cols: 1, mechanismId: null, link: null }
  const actions = { onClose: () => {} }

  it('a failed read (read_ok false, -32768) never becomes a cell vector', () => {
    expect(cellVector(sample({ read_ok: false, dx: -32768, dy: -32768, tip_dx: null, tip_dy: null, status: 2 }))).toBeNull()
  })

  it('a valid unplaced channel falls back to its raw chip axes and is marked raw; placed uses tip', () => {
    expect(cellVector(sample({ read_ok: true, dx: 3, dy: -1, tip_dx: null, tip_dy: null }))).toEqual({ vector: { dx: 3, dy: -1 }, raw: true })
    expect(cellVector(sample({ read_ok: true, dx: 3, dy: -1, tip_dx: -3, tip_dy: -1 }))).toEqual({ vector: { dx: -3, dy: -1 }, raw: false })
  })

  it('a 1×1 sensor shows the raw cell, and the failed channel shows no arrow (실물 화면 재현)', () => {
    const state = receive(ready(), link({ channels: [0, 2] }))
    const ok = receive(state, v2([sample({ read_ok: true, dx: 3, dy: -1, tip_dx: null, tip_dy: null, status: 3 }),
      sample({ channel_id: 2, read_ok: true, dx: 2, dy: 1, tip_dx: null, tip_dy: null, status: 3 })]))
    expect(renderToStaticMarkup(createElement(SensorPane, { ...oneSource(one, ok.values.mcu0, true), actions }))).toContain('ch2 · raw')
    const failed = receive(ok, v2([sample({ read_ok: true, dx: 3, dy: -1, tip_dx: null, tip_dy: null, status: 3 }),
      sample({ channel_id: 2, read_ok: false, dx: -32768, dy: -32768, tip_dx: null, tip_dy: null, status: 2 })], 2))
    const html = renderToStaticMarkup(createElement(SensorPane, { ...oneSource(one, failed.values.mcu0, true), actions }))
    expect(html).toContain('<span class="vector-values">읽기 실패</span>')  // dx·dy 자리에 실패 표시
    expect(html).not.toContain('dx</small>−32768')
    expect(html).toContain('vector-view empty')
    // 데이터가 아예 없으면 실패가 아니라 빈 값이다
    const none = renderToStaticMarkup(createElement(SensorPane, { ...oneSource(one, {}, true), actions }))
    expect(none).toContain('dx</small>—')
    expect(none).not.toContain('<span class="vector-values">읽기 실패')
  })
})

describe('-38 connection status shows the core reason (10/30 실물: 포트 점유·USB 분리)', () => {
  // 10/30 이 PC에서 실제로 받은 문장(Windows 한국어 메시지)
  const busy = "SerialException: could not open port 'COM7': PermissionError(13, '액세스가 거부되었습니다.', None, 5)"
  const unplugged = "SerialException: ClearCommError failed (PermissionError(13, '장치가 명령을 인식하지 않습니다.', None, 22))"
  const noReply = "SerialException: could not open port 'COM3': OSError(22, '세마포 제한 시간이 만료되었습니다.', None, 121)"
  const missing = "SerialException: could not open port 'COM9': FileNotFoundError(2, '지정된 파일을 찾을 수 없습니다.', None, 2)"

  it('a disconnect with a core reason shows it as a sentence the user can act on', () => {
    const state = receive(ready(), link({ state: 'disconnected', detail: busy }))
    expect(connectStatus(state.collectors[0])).toEqual({ state: 'warn', title: '연결이 끊겼습니다', detail: reasonText(busy) })
    expect(reasonText(busy)).toContain('다른 프로그램')
    expect(reasonText(unplugged)).toContain('USB가 분리됐습니다')
    expect(reasonText(noReply)).toContain('장치 응답 없음')
    expect(reasonText(missing)).toContain('포트를 찾을 수 없습니다')
    expect(reasonText('RuntimeError: 실물 시리얼 수신에는 pyserial이 필요하다')).toContain('pyserial')
    expect(reasonText('SomethingNew: 처음 보는 오류')).toBe('SomethingNew: 처음 보는 오류')  // 모르면 원문 그대로
  })

  it('a normal 해제 (detail null) keeps the port-closed text', () => {
    const state = receive(ready(), link({ state: 'disconnected', detail: null }))
    expect(connectStatus(state.collectors[0]).detail).toBe('COM5 포트가 닫혔습니다')
  })

  it('a non-text detail is an input error, not shown', () => {
    const state = receive(ready(), link({ state: 'disconnected', detail: 13 as unknown as string }))
    expect(state.collectors[0].data).toBe('error')
  })
})

describe('0.2 sensor envelope', () => {
  it('accepts and preserves explicit execution, run and link identity', () => {
    const message = { ...frame(), msg_ver: '0.2', context: 'mock', run_id: null, link_gen: 3 }
    expect(readSensorMessage(message)).toEqual({ kind: 'message', message })
  })
  it.each([{ context: 'unknown' }, { run_id: undefined }, { link_gen: -1 }])('rejects malformed expanded fields %j', (patch) => {
    expect(readSensorMessage({ ...frame(), msg_ver: '0.2', context: 'live', run_id: null, link_gen: 3, ...patch }).kind).toBe('error')
  })
})
