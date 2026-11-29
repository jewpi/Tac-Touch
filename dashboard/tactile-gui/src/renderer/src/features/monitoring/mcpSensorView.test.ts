import { describe, expect, it } from 'vitest'
import { initialState, type AppState, type SensorGroup } from '../../state/app'
import { readLiveChartSeries, resolveMcpSensorGroup, snapshotMcpSensor } from './mcpSensorView'

const group: SensorGroup = {
  id: 'S1', name: '왼쪽', board: 'demo', mechanismId: 'gripper1', link: 'tip',
  channels: [2, 0, 1], rows: 1, cols: 3, kinds: {}
}
const other = { ...group, id: 'S2', mechanismId: 'gripper2' }

describe('resolveMcpSensorGroup', () => {
  const groups = [group, other]

  it('uses an exact ID or a unique scoped name', () => {
    expect(resolveMcpSensorGroup(groups, { groupId: 'S2' }, {})).toBe(other)
    expect(resolveMcpSensorGroup(groups, { name: '왼쪽', mechanismId: 'gripper1' }, {})).toBe(group)
    expect(() => resolveMcpSensorGroup(groups, { groupId: 'S2', mechanismId: 'gripper1' }, {})).toThrow('INVALID_ARGUMENTS')
  })

  it('defaults to the active sensor then a single group on the selected mechanism', () => {
    expect(resolveMcpSensorGroup(groups, {}, { activeSensorId: 'S2', mechanismId: 'gripper1' })).toBe(other)
    expect(resolveMcpSensorGroup(groups, {}, { mechanismId: 'gripper1' })).toBe(group)
    expect(() => resolveMcpSensorGroup(groups, {}, {})).toThrow('TARGET_REQUIRED')
    expect(() => resolveMcpSensorGroup(groups, { name: '왼쪽' }, {})).toThrow('TARGET_AMBIGUOUS')
    expect(() => resolveMcpSensorGroup([...groups, { ...group, id: 'S3' }], {}, { mechanismId: 'gripper1' })).toThrow('TARGET_AMBIGUOUS')
  })
})

describe('snapshotMcpSensor', () => {
  const collector: AppState['collectors'][number] = {
    key: 'demo', name: 'demo', port: 'mock', info: '', link: 'connected',
    channels: [0, 1, 2, 3], layout: [], lastFrameAt: '12:30:05', data: 'fresh',
    frame: { type: 'msg', topic: 'sensor/frame', source: 'sensor:demo', context: 'mock', t_host_us: 9000, t_device_ms: 12,
      payload: { source_profile: 'csv_v2', channels: [] } }
  }
  const state: AppState = {
    ...initialState, collectors: [collector],
    values: { demo: { 0: { dx: -32768, dy: -32768, read_ok: false }, 2: { dx: 3, dy: 4, read_ok: true }, 3: { dx: 7, dy: 8 } } }
  }

  it('returns configured channels in cell order with reported validity and genuine timestamps', () => {
    const result = snapshotMcpSensor(state, group, { connected: true, mock: false })
    expect(result.status).toBe('sensor_snapshot')
    expect(result.sampleView).toBe('raw')
    expect(result).not.toHaveProperty('displayDeadbandCounts')
    expect(result.source).toMatchObject({ mode: 'live', sensorSource: 'sensor:demo', inputContext: 'mock', profile: 'csv_v2' })
    expect(result.timestamps).toMatchObject({ hostUs: 9000, deviceMs: 12, receivedLocalTime: '12:30:05' })
    expect(result.samples).toEqual([
      { channelId: 2, sample: { dx: 3, dy: 4, read_ok: true }, usable: true },
      { channelId: 0, sample: { dx: -32768, dy: -32768, read_ok: false }, usable: false },
      { channelId: 1, sample: null, usable: false }
    ])
  })

  it('uses the display threshold only for display samples without altering the raw stream', () => {
    const options = { connected: true, mock: false, displayDeadbandCounts: 5 }
    const display = snapshotMcpSensor(state, group, { ...options, sampleView: 'display' })
    expect(display).toMatchObject({ sampleView: 'display', displayDeadbandCounts: 5 })
    expect(display.samples).toEqual([
      { channelId: 2, sample: { dx: 0, dy: 0, read_ok: true }, usable: true },
      { channelId: 0, sample: { dx: -32768, dy: -32768, read_ok: false }, usable: false },
      { channelId: 1, sample: null, usable: false }
    ])
    const raw = snapshotMcpSensor(state, group, { ...options, sampleView: 'raw' })
    expect(raw.samples[0]).toEqual({ channelId: 2, sample: { dx: 3, dy: 4, read_ok: true }, usable: true })
    const reset = snapshotMcpSensor(state, group, { ...options, sampleView: 'display', displayDeadbandCounts: 0 })
    expect(reset.samples).toEqual(raw.samples)
  })

  it('withholds cached values after disconnect or when no new stream is valid', () => {
    const disconnected = snapshotMcpSensor({ ...state, collectors: [{ ...collector, link: 'disconnected' }] }, group, { connected: true, mock: false })
    expect(disconnected).toMatchObject({ status: 'no_data', data: 'stale' })
    expect(disconnected.samples.every(({ sample }) => sample === null)).toBe(true)
    expect(disconnected.timestamps.hostUs).toBeUndefined()
    const coreDisconnected = snapshotMcpSensor(state, group, { connected: false, mock: false })
    expect(coreDisconnected.status).toBe('no_data')
  })

  it('uses replay cursor time without borrowing a live frame or mock context', () => {
    const result = snapshotMcpSensor(state, group, { connected: false, mock: true, replayCursorUs: 0 })
    expect(result).toMatchObject({ status: 'sensor_snapshot', source: { mode: 'replay', inputContext: undefined }, timestamps: { cursorUs: 0 } })
    expect(result.timestamps.hostUs).toBeUndefined()
    expect(result.timestamps.receivedLocalTime).toBeUndefined()
  })
})

describe('readLiveChartSeries', () => {
  const state: AppState = {
    ...initialState, groups: [group],
    collectors: [{ key: 'demo', name: 'demo', port: 'mock', info: '', link: 'connected',
      channels: [0, 1, 2], layout: [], lastFrameAt: '12:30:05', data: 'fresh' }],
    traceFrames: { demo: [{ 2: 5, 0: 3 }, {}, { 2: 0 }, { 0: 4, 1: 8 }] }
  }

  it('keeps the recent frame window and returns numeric samples without gaps', () => {
    const result = readLiveChartSeries(state, { kind: 'get_live_chart_series', by: 'channel', sourceId: 'demo:2', limit: 3 }, true, 0)
    expect(result).toMatchObject({ status: 'live_chart_series', samples: [0] })
  })

  it('averages valid channels within each frame and omits frames without valid channels', () => {
    const result = readLiveChartSeries(state, { kind: 'get_live_chart_series', by: 'group', sourceId: group.id }, true, 0)
    expect(result).toMatchObject({ status: 'live_chart_series', samples: [4, 0, 6] })
  })
})
