import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApplicationClient } from '../api/client'
import type { ProductProfile } from '../contracts/products'
import type { ApplicationMessage, Res } from '../contracts/protocol'
import { createMockCore } from './mockCore'
import { appReducer, initialState, PRESETS } from '../state/app'
import { workspaceOf } from '../app/snapshot'

const profile: ProductProfile = {
  schema_version: 1, id: 'tip', version: '1', name: 'Tip', input_format: 'csv_v2', coordinate_frame: 'tip', length_unit: 'mm', rotation_unit: 'deg',
  sensors: [{ sensor_id: 's0', channel_id: 0, group: 'left', row: 0, col: 0, x_sign: -1, y_sign: 1, position: [0, 1, 2], rotation: [0, 0, 90] }]
}
const setup = (maxRecordedEvents = 1000) => {
  vi.useFakeTimers()
  const core = createMockCore({ stepMs: 1, frameMs: 1, maxRecordedEvents })
  const client = createApplicationClient(core)
  const request = (kind: string, body: Record<string, unknown> = {}): Res => {
    let result: Res | undefined
    client.request(kind, body, (response) => { result = response })
    return result!
  }
  const connect = (): void => {
    request('device/connect', { role: 'collector', device_key: 'board', port: 'COM5' })
    vi.advanceTimersByTime(4)
  }
  return { client, request, connect }
}
afterEach(() => vi.useRealTimers())

describe('mock application services', () => {
  it('reports no recording folder, as it keeps recordings in memory only', () => {
    const { request } = setup()
    expect(request('app/state').result).toMatchObject({ recording_dir: null })
  })

  it('forgets only a disconnected source without deleting saved workspace or profiles', () => {
    const { client, request, connect } = setup()
    connect()
    const workspace = { mechanisms: [], groups: [{ id: 'S1', name: 'S1', board: 'board', channels: [0], kinds: {}, rows: 1, cols: 1, mechanismId: null, link: null }] }
    request('app/workspace', { action: 'save', workspace })
    request('profile/request', { action: 'save', profile })
    expect(request('device/forget', { role: 'collector', device_key: 'board' }).status).toBe('rejected')
    request('device/disconnect', { role: 'collector', device_key: 'board' })
    expect(request('device/forget', { role: 'collector', device_key: 'board' })).toMatchObject({ status: 'applied', result: { forgotten: true } })
    expect(request('app/state')).toMatchObject({ result: { devices: [], workspace, profiles: [profile] } })
    expect(request('profile/request', { action: 'list' })).toMatchObject({ result: [profile] })
    client.dispose()
  })

  it('hydrates an empty workspace before edits so connecting a board cannot erase a new mechanism', () => {
    const { client, request, connect } = setup()
    let state = initialState
    let hydrated = false
    const off = client.subscribe((message) => {
      if (message.type === 'core') hydrated = false
      else if (message.type === 'msg' && message.topic === 'app/state') {
        state = appReducer(state, { type: 'runtime/snapshot', payload: message.payload, hydrateWorkspace: !hydrated })
        hydrated = true
      }
    }, true)
    // No app/state request or device event is necessary to establish the initial workspace.
    expect(hydrated).toBe(true)
    state = appReducer(state, { type: 'mechanism/add', preset: PRESETS[0], name: '새 기구' })
    // Even a board connection before the debounced workspace save keeps the local edit.
    connect()
    expect(state.mechanisms.map((m) => m.name)).toEqual(['새 기구'])
    const workspace = workspaceOf(state)
    expect(request('app/workspace', { action: 'save', workspace }).status).toBe('applied')
    expect(request('app/state')).toMatchObject({ result: { workspace } })
    off()
    client.dispose()
  })

  it('returns shared app state and preserves workspace independently of a view', () => {
    const { client, request } = setup()
    const workspace = { mechanisms: [{ id: 'arm', name: 'Arm', model: 'Nova 2', links: [] }], groups: [] }
    expect(request('app/workspace', { action: 'save', workspace })).toMatchObject({ status: 'applied', result: workspace })
    expect(request('app/workspace', { action: 'save', workspace: { mechanisms: [{ id: 'broken' }], groups: [] } }).status).toBe('rejected')
    expect(request('app/state')).toMatchObject({ result: { mode: 'mock', workspace, recording: { state: 'idle' } } })
    expect([...client.getState().messages.values()].some((message) => message.topic === 'app/state')).toBe(true)
    client.dispose()
  })

  it('validates immutable profiles and applies only existing compatible channels', () => {
    const { client, request, connect } = setup()
    connect()
    expect(request('profile/request', { action: 'save', profile })).toMatchObject({ status: 'applied', result: profile })
    expect(request('profile/request', { action: 'save', profile: { ...profile, name: 'changed' } }).status).toBe('rejected')
    expect(request('profile/request', { action: 'validate', profile: { ...profile, sensors: [...profile.sensors, profile.sensors[0]] } }).status).toBe('rejected')
    const installation = { profile_id: 'tip', version: '1', device_key: 'board', mechanism_id: 'arm', gripper_id: null, mount: { link: 'tip', position: [1, 2, 3], rotation: [0, 0, 0] } }
    expect(request('profile/request', { action: 'apply', ...installation })).toMatchObject({ status: 'applied', result: { installation } })
    expect(request('app/state')).toMatchObject({ result: { installations: [installation] } })
    const samples: ApplicationMessage[] = []
    client.subscribe((message) => { if (message.type === 'msg') samples.push(message) })
    vi.advanceTimersByTime(2)
    const frame = samples.find((message) => message.topic === 'sensor/frame')
    if (frame?.topic !== 'sensor/frame') throw new Error('No frame')
    expect(frame.payload.channels[0].tip_dx).toBe(-frame.payload.channels[0].dx!)
    client.dispose()
  })

  it('records original backend envelopes, snapshots and paged results with no GUI recorder', () => {
    const { client, request, connect } = setup()
    connect()
    const started = request('record/request', { action: 'start' }).result as { recording_id: string }
    vi.advanceTimersByTime(5)
    expect(request('record/request', { action: 'get', recording_id: started.recording_id }).status).toBe('rejected')
    expect(request('record/request', { action: 'status' })).toMatchObject({ result: { state: 'recording', active: true, duration_us: 5000 } })
    expect(request('record/request', { action: 'stop' })).toMatchObject({ result: { state: 'idle', active: false, duration_us: 5000, events: 5 } })
    const page = request('record/request', { action: 'get', recording_id: started.recording_id, offset: 0, limit: 2 }).result as { metadata: Record<string, unknown>; events: ApplicationMessage[]; next_offset: number }
    expect(page.metadata).toMatchObject({ id: started.recording_id, complete: true, events: 5, snapshot: { mode: 'mock', devices: [{ device_key: 'board' }] } })
    expect(page.events).toHaveLength(2)
    expect(page.events[0]).toMatchObject({ topic: 'sensor/frame', source: 'sensor:board', session: 'mock-core', msg_ver: '0.1' })
    expect(typeof page.events[0].t_host_us).toBe('number')
    expect(page.next_offset).toBe(2)
    client.dispose()
  })

  it('reports recording overflow and does not claim the incomplete result succeeded', () => {
    const { client, request, connect } = setup(2)
    connect()
    const started = request('record/request', { action: 'start' }).result as { recording_id: string }
    vi.advanceTimersByTime(5)
    expect(request('record/request', { action: 'status' })).toMatchObject({ result: { state: 'error', active: true } })
    expect(request('record/request', { action: 'stop' })).toMatchObject({ result: { state: 'error', active: false, events: 2, dropped: 3 } })
    expect(request('record/request', { action: 'get', recording_id: started.recording_id })).toMatchObject({ result: { metadata: { complete: false, dropped: 3 }, total: 2 } })
    client.dispose()
  })

  it('rejects unsupported actuation instead of claiming mock motion completed', () => {
    const { client, request } = setup()
    expect(request('control/request', { action: 'grip' }).status).toBe('rejected')
    expect(request('scenario/request', { action: 'start' }).status).toBe('rejected')
    client.dispose()
  })
})
