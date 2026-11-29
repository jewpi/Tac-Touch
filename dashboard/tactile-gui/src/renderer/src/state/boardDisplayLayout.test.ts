import { describe, expect, it } from 'vitest'
import { workspaceOf, workspaceProblem } from '../app/snapshot'
import { appReducer, initialState, type Action, type AppState, type SensorGroup } from './app'

const port = '/dev/ttyACM0'
const board = 'nano'
const channels = [0, 1, 2, 3]
const layout = { rows: 2, cols: 2, channels: [2, 0, 3, 1] }
const source = `sensor:${board}`
const request = { type: 'collector/request', key: board, port, info: '', autoLayout: true } satisfies Action
const envelope = { type: 'msg', msg_ver: '0.2', session: 'local', context: 'live', run_id: null, link_gen: 1, t_host_us: 100, t_device_ms: null, source }
const link = { ...envelope, seq: 0, topic: 'sensor/link', payload: {
  state: 'connected', port, lost: 0, invalid_lines: 0, profile_unknown: false, channels
} }
const frame = { ...envelope, seq: 1, topic: 'sensor/frame', payload: {
  source_profile: 'csv_v2', display_layout: layout,
  channels: channels.map((channel_id) => ({ channel_id, dx: 0, dy: 2, frame_avg: 1, shutter: 2, iqa: 4, read_ok: true, suspect_fail: false, tip_dx: null, tip_dy: null, status: 3 }))
} }
const ingest = (state: AppState, msg: unknown): AppState => appReducer(state, { type: 'core', msg, at: '12:00:00' })
const arrange = (state: AppState, reserved = false, generation = 1): AppState =>
  appReducer(state, { type: 'collector/display-layout', key: board, generation, reserved })
const connected = (state: AppState = { ...initialState, manualGroups: [] }): AppState => ingest(appReducer(state, request), link)
const manual: SensorGroup = { id: 'S1', name: '기존', board, kinds: {}, channels: [3, 2], rows: 1, cols: 2, mechanismId: null, link: null }

describe('verified display layout', () => {
  it('creates a regular saved group in declared row-major order and processes data normally', () => {
    const state = arrange(ingest(connected(), frame))
    expect(state.groups).toEqual([{ ...layout, id: 'S1', name: 'S1', board, kinds: {}, mechanismId: null, link: null }])
    expect(workspaceOf(state).groups).toEqual(state.groups)
    expect(workspaceProblem(workspaceOf(state))).toBeNull()
    expect(state.values[board][2].dy).toBe(2)
    const deleted = appReducer(state, { type: 'groups/remove', id: 'S1' })
    expect(arrange(ingest(deleted, { ...frame, seq: 2 })).groups).toEqual([])
  })

  it('keeps saved manual groups and installed product layouts', () => {
    const product: SensorGroup = { ...manual, id: 'profile:nano:plate', product: { profile_id: 'plate', version: '1', sensors: [] } }
    const saved = arrange(ingest(connected({ ...initialState, groups: [manual], manualGroups: [manual] }), frame))
    const installed = arrange(ingest(connected({ ...initialState, groups: [product], manualGroups: [] }), frame))
    expect(saved.groups).toEqual([manual])
    expect(installed.groups).toEqual([product])
    expect(workspaceOf(installed).groups).toEqual([])
  })

  it('uses the workspace hydration guard and refuses stale, replayed and invalid templates while keeping samples', () => {
    expect(arrange(ingest(connected(initialState), frame)).groups).toEqual([])
    const state = connected()
    const ignored = [
      { ...frame, snapshot: true }, { ...frame, context: 'replay' }, { ...frame, link_gen: 2 },
      { ...frame, payload: { ...frame.payload, display_layout: undefined } },
      { ...frame, payload: { ...frame.payload, display_layout: { ...layout, channels: [2, 0, 9, 1] } } },
      { ...frame, payload: { ...frame.payload, channels: frame.payload.channels.slice(1) } }
    ]
    for (const event of ignored) {
      const next = arrange(ingest(state, event))
      expect(next.groups).toEqual([])
      expect(next.values[board][2].dy).toBe(2)
    }
  })

  it('leaves a board a saved MY plate names without a generic group, and a previous link generation unapplied', () => {
    const candidate = ingest(connected(), frame)
    const reserved = arrange(candidate, true)
    expect(reserved.groups).toEqual([])
    expect(arrange(reserved).groups).toEqual([])
    expect(arrange(candidate, false, 2).groups).toEqual([])
  })

  it('does not apply on reconnection or after a deliberate edit/removal before the first frame', () => {
    const reconnect = ingest(appReducer(connected(), request), link)
    expect(arrange(ingest(reconnect, frame)).groups).toEqual([])
    const edited = appReducer(connected(), { type: 'groups/add', groups: [manual] })
    const removed = appReducer(edited, { type: 'groups/remove', id: 'S1' })
    expect(arrange(ingest(removed, frame)).groups).toEqual([])
  })
})


const giga = 'giga'
const jobId = '0123456789abcdef0123456789abcdef'
const generation = 2
const gigaLink = { ...link, source: 'sensor:giga', link_gen: generation }
const gigaFrame = {
  ...frame, source: gigaLink.source, link_gen: generation,
  payload: {
    source_profile: 'motion', motion_wire_version: 1, display_layout: layout, display_layout_job_id: jobId,
    channels: channels.map((channel_id) => ({
      channel_id, dx: 0, dy: 2, frame_avg: null, shutter: null, iqa: 4, read_ok: true, suspect_fail: false,
      tip_dx: null, tip_dy: null, status: null, motion_status: 3
    }))
  }
}
const knownGiga = (): AppState => appReducer(initialState, {
  type: 'runtime/snapshot', hydrateWorkspace: true,
  payload: {
    mode: 'live',
    devices: [{ device_key: giga, port, state: 'connected', channels, generation, input_format: 'motion' }],
    profiles: [], installations: [], workspace: { mechanisms: [], groups: [] }
  }
})
const applyGiga = (state: AppState, reserved = false, candidateJobId = jobId, linkGeneration = generation): AppState =>
  appReducer(state, { type: 'collector/display-layout', key: giga, generation: linkGeneration, jobId: candidateJobId, reserved })

describe('layout verified after a registered board firmware upload', () => {
  it('adds one editable group for the known empty board without a new connection request', () => {
    const result = applyGiga(ingest(knownGiga(), gigaFrame))
    expect(result.groups).toEqual([{ ...layout, id: 'S1', name: 'S1', board: giga, kinds: {}, mechanismId: null, link: null }])
    expect(workspaceOf(result).groups).toEqual(result.groups)

    const removed = appReducer(result, { type: 'groups/remove', id: 'S1' })
    expect(applyGiga(ingest(removed, { ...gigaFrame, seq: 2 })).groups).toEqual([])

    const nextJobId = 'f'.repeat(32)
    const nextLink = ingest(removed, { ...gigaLink, seq: 3, link_gen: generation + 1 })
    const nextFrame = ingest(nextLink, {
      ...gigaFrame, seq: 4, link_gen: generation + 1, payload: { ...gigaFrame.payload, display_layout_job_id: nextJobId }
    })
    expect(applyGiga(nextFrame, false, nextJobId, generation + 1).groups).toHaveLength(1)
  })

  it('uses the verified job from the current live link only', () => {
    const state = knownGiga()
    const ignored = [
      { ...gigaFrame, snapshot: true },
      { ...gigaFrame, context: 'replay' },
      { ...gigaFrame, link_gen: generation - 1 },
      { ...gigaFrame, payload: { ...gigaFrame.payload, display_layout_job_id: undefined } },
      { ...gigaFrame, payload: { ...gigaFrame.payload, display_layout_job_id: 'invalid' } }
    ]
    for (const input of ignored) {
      const read = ingest(state, input)
      expect(applyGiga(read).groups).toEqual([])
      expect(read.values[giga][2].dy).toBe(2)
    }
    expect(applyGiga(ingest(state, gigaFrame), false, 'f'.repeat(32)).groups).toEqual([])
  })

  it('keeps saved manual groups, product groups and MY sensor reservations', () => {
    const state = knownGiga()
    const saved = { ...manual, board: giga }
    const product: SensorGroup = {
      ...saved, id: 'profile:giga:plate', product: { profile_id: 'plate', version: '1', sensors: [] }
    }
    expect(applyGiga(ingest({ ...state, groups: [saved], manualGroups: [saved] }, gigaFrame)).groups).toEqual([saved])
    expect(applyGiga(ingest({ ...state, groups: [product] }, gigaFrame)).groups).toEqual([product])

    const reserved = applyGiga(ingest(state, gigaFrame), true)
    expect(applyGiga(ingest(reserved, { ...gigaFrame, seq: 2 })).groups).toEqual([])
  })

  it('honors a manual group edited while the verified layout is pending', () => {
    const state = ingest(knownGiga(), gigaFrame)
    const edited = appReducer(state, { type: 'groups/add', groups: [{ ...manual, board: giga }] })
    const removed = appReducer(edited, { type: 'groups/remove', id: 'S1' })
    expect(applyGiga(removed).groups).toEqual([])
  })
})
