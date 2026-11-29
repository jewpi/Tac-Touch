import { describe, expect, it } from 'vitest'
import { disconnected, isWorkspace, snapshotProblem, synchronize, workspaceOf, workspaceProblem } from './snapshot'
import { initialState, PRESETS, appReducer, lastSensorNumber, myPreset } from '../state/app'
import { draftProfile } from '../features/profiles/model'

describe('backend-owned configuration and GUI telemetry', () => {
  const profile = draftProfile([0, 1])
  profile.sensors[1].position = [12, 3, 1]
  profile.sensors[1].rotation = [0, 0, 90]
  const snapshot = {
    mode: 'live', workspace: { mechanisms: [], groups: [] },
    devices: [{ device_key: 'board-a', port: '/mock/one', state: 'connected', channels: [0, 1] }],
    profiles: [profile], installations: [{ profile_id: profile.id, version: profile.version, device_key: 'board-a',
      mechanism_id: 'mech1', gripper_id: 'grip-a', mount: { link: 'finger', position: [20, 30, 40], rotation: [0, 90, 0] } }]
  }
  it('hydrates a fresh GUI before frames arrive and restores product-local geometry independently of its mount', () => {
    const configured = appReducer(initialState, { type: 'mechanism/add', preset: PRESETS[0] })
    const state = synchronize(initialState, { ...snapshot, workspace: workspaceOf(configured) }, true)
    expect(state.collectors[0].key).toBe('board-a')
    expect(state.collectors[0].inputFormat).toBe(profile.input_format)
    expect(state.groups[0].channels).toEqual([0, 1])
    expect(state.groups[0].mount?.position).toEqual([20, 30, 40])
    expect(state.groups[0].product?.sensors[1].position).toEqual([12, 3, 1])
    expect(state.groups[0].product?.sensors[1].rotation).toEqual([0, 0, 90])
    expect(state.groups[0].mechanismId).toBe('mech1')
  })
  it('keeps a local configuration edit until persisted while reconciling backend installations', () => {
    const draft = appReducer(initialState, { type: 'mechanism/add', preset: PRESETS[0], name: '새 기구' })
    const state = synchronize(draft, { ...snapshot, workspace: { mechanisms: [], groups: [] } }, false)
    expect(state.mechanisms[0].name).toBe('새 기구')
    expect(synchronize(state, { ...snapshot, installations: [] }, false).groups).toEqual([])
  })
  it('invalidates all measured values on a backend disconnect without discarding configuration', () => {
    const state = synchronize(initialState, snapshot, true)
    state.values['board-a'] = { 0: { dx: 3, dy: 4 } }
    state.traceFrames['board-a'] = [{ 0: 5 }]
    state.collectors[0].data = 'fresh'
    const next = disconnected(state)
    expect(next.values).toEqual({})
    expect(next.traceFrames).toEqual({})
    expect(next.collectors[0].data).toBe('none')
    expect(next.groups).toEqual(state.groups)
    expect(workspaceOf(state).groups).toEqual([])
    expect(workspaceOf(state)).not.toHaveProperty('values')
    expect(workspaceOf(state)).not.toHaveProperty('traceFrames')
  })
  it('does not reset another device when one disconnects', () => {
    const state = synchronize(initialState, { ...snapshot, devices: [...snapshot.devices, { device_key: 'board-b', port: '/mock/two', state: 'connected', channels: [0] }] }, true)
    state.values = { 'board-a': { 0: { dx: 1, dy: 2 } }, 'board-b': { 0: { dx: 3, dy: 4 } } }
    const next = synchronize(state, { ...snapshot, devices: [{ ...snapshot.devices[0], state: 'disconnected' }, { device_key: 'board-b', port: '/mock/two', state: 'connected', channels: [0] }] }, false)
    expect(next.values['board-a']).toBeUndefined()
    expect(next.values['board-b']).toEqual(state.values['board-b'])
  })
})

import type { SensorGroup } from '../state/app'

const mechanism = { id: 'arm_a', name: 'Arm', model: 'Nova 2', links: ['flange'] }
const group: SensorGroup = {
  id: 'S1', name: 'Sensor', board: 'board', channels: [0, 3], rows: 1, cols: 2, kinds: { 0: 'shear' }, mechanismId: 'arm_a', link: 'flange',
  mount: { link: 'flange', face: '+Z', position: [0, 1, 2], rotation: [0, 0, 90] }
}
const validWorkspace = () => ({ mechanisms: [structuredClone(mechanism)], groups: [structuredClone(group)] })
const stateSnapshot = () => ({ mode: 'live', workspace: validWorkspace(), devices: [], profiles: [], installations: [] })

describe('workspace snapshot validation', () => {
  it('accepts and copies a complete finite workspace, resetting runtime control state', () => {
    const workspace = validWorkspace()
    expect(isWorkspace(workspace)).toBe(true)
    const state = synchronize(initialState, { ...stateSnapshot(), workspace }, true)
    expect(state.mechanisms[0]).toMatchObject({ id: 'arm_a', control: { state: 'none', port: null } })
    expect(state.groups[0].mount?.position).toEqual([0, 1, 2])
    workspace.groups[0].mount!.position[0] = 999
    expect(state.groups[0].mount?.position[0]).toBe(0)
  })

  it.each([
    { ...group, mount: {} }, { ...group, mount: { ...group.mount!, rotation: [0, Infinity, 0] } },
    { ...group, mount: { ...group.mount!, face: 'bad' } }, { ...group, mount: { ...group.mount!, link: 'other' } },
    { ...group, channels: [0, 0] }, { ...group, channels: ['0'] }, { ...group, channels: [] },
    { ...group, rows: 0 }, { ...group, cols: -1 }, { ...group, rows: 1, cols: 1 },
    { ...group, kinds: { 0: 'invalid' } }, { ...group, mechanismId: 'missing' },
    { ...group, slot: {} }, { ...group, product: {} }
  ])('rejects a malformed sensor group as a whole instead of partially overwriting a working scene', (invalidGroup) => {
    const before = synchronize(initialState, stateSnapshot(), true)
    const invalid = { ...stateSnapshot(), workspace: { mechanisms: [mechanism], groups: [invalidGroup] } }
    expect(snapshotProblem(invalid)).not.toBeNull()
    expect(synchronize(before, invalid, true)).toBe(before)
  })

  it.each([
    { ...mechanism, parent: { id: 'other', link: 'flange', xyz: [0, 1] } },
    { ...mechanism, parent: { id: 'arm_a', link: 'flange' } },
    { ...mechanism, parent: { id: 'missing', link: 'flange' } },
    { ...mechanism, links: [42] }, { ...mechanism, emptied: {} }, { ...mechanism, control: { state: 'bad', port: null } }
  ])('rejects malformed or unavailable mechanism parents', (invalidMechanism) => {
    expect(workspaceProblem({ mechanisms: [invalidMechanism], groups: [] })).not.toBeNull()
  })

  it('rejects duplicate identifiers and multilevel mechanism mounts unsupported by the viewer', () => {
    expect(isWorkspace({ mechanisms: [mechanism, mechanism], groups: [] })).toBe(false)
    expect(isWorkspace({ mechanisms: [mechanism], groups: [group, { ...group, id: 'S2' }] })).toBe(false)
    const middle = { ...mechanism, id: 'middle', parent: { id: 'arm_a', link: 'flange' } }
    const child = { ...mechanism, id: 'child', parent: { id: 'middle', link: 'flange' } }
    expect(isWorkspace({ mechanisms: [mechanism, middle, child], groups: [] })).toBe(false)
    expect(isWorkspace({ mechanisms: [mechanism, middle], groups: [] })).toBe(true)
  })

  it('permits prior channel-kind labels retained by the existing sensor settings editor', () => {
    expect(isWorkspace({ mechanisms: [mechanism], groups: [{ ...group, kinds: { 0: 'shear', 7: 'temperature' } }] })).toBe(true)
  })

  it('allows a valid snapshot to hydrate after an earlier invalid snapshot was rejected', () => {
    const bad = { ...stateSnapshot(), workspace: { mechanisms: [], groups: [{ ...group, mount: {} }] } }
    expect(isWorkspace(bad.workspace)).toBe(false)
    const preserved = synchronize(initialState, bad, true)
    expect(preserved).toBe(initialState)
    const restored = synchronize(preserved, stateSnapshot(), true)
    expect(restored.groups).toHaveLength(1)
  })

  it('rejects malformed device channels and invalid profiles before touching existing telemetry', () => {
    expect(snapshotProblem({ ...stateSnapshot(), devices: [{ device_key: 'board', port: '/mock', state: 'connected', channels: [0, -1] }] })).not.toBeNull()
    const profile = draftProfile([0, 1])
    profile.sensors[1].channel_id = 0
    expect(snapshotProblem({ ...stateSnapshot(), profiles: [profile] })).not.toBeNull()
    expect(snapshotProblem({ ...stateSnapshot(), devices: 'not-an-array' })).not.toBeNull()
  })
})

describe('snapshot reconfiguration boundaries', () => {
  it('stores manual drafts independently of product display and restores them after unapply', () => {
    let draft = appReducer(initialState, { type: 'mechanism/add', preset: PRESETS[0] })
    draft = appReducer(draft, { type: 'groups/add', groups: [{ board: 'board', channels: [0], rows: 1, cols: 1, mechanismId: 'mech1', link: null }] })
    const profile = draftProfile([0])
    const payload = { mode: 'live', workspace: workspaceOf(draft), devices: [{ device_key: 'board', port: '/mock', state: 'connected', channels: [0] }],
      profiles: [profile], installations: [{ profile_id: profile.id, version: profile.version, device_key: 'board', mechanism_id: 'mech1', gripper_id: null,
        mount: { link: 'left_finger', position: [0, 0, 0], rotation: [0, 0, 0] } }] }
    const applied = synchronize(draft, payload, false)
    expect(applied.groups.every((group) => group.product)).toBe(true)
    expect(workspaceOf(applied)).toEqual(workspaceOf(draft))
    const edited = appReducer(applied, { type: 'groups/update', id: 'S1', patch: { name: '보관한 센서' } })
    expect(edited.groups.some((group) => group.id === 'S1')).toBe(false)
    expect(workspaceOf(edited).groups[0].name).toBe('보관한 센서')
    const restored = synchronize(edited, { ...payload, installations: [], workspace: workspaceOf(edited) }, false)
    expect(restored.groups).toEqual(workspaceOf(edited).groups)
    expect(restored.groups[0]).toMatchObject({ id: 'S1', name: '보관한 센서', mechanismId: 'mech1' })
    const reconnected = synchronize(disconnected(applied), payload, true, JSON.stringify(workspaceOf(applied)))
    expect(workspaceOf(reconnected)).toEqual(workspaceOf(draft))
  })

  it('keeps hidden sensor identifiers unique and clears their attachment when their mechanism is removed', () => {
    const profile = draftProfile([0])
    const workspace = { mechanisms: [{ ...mechanism, control: { state: 'none', port: null } }], groups: [{ ...group, id: 'S9', channels: [0], cols: 1 }] }
    const payload = { ...stateSnapshot(), workspace, profiles: [profile], devices: [], installations: [{ profile_id: profile.id, version: profile.version,
      device_key: 'board', mechanism_id: 'arm_a', gripper_id: null, mount: { link: 'flange', position: [0, 0, 0], rotation: [0, 0, 0] } }] }
    const applied = synchronize(initialState, payload, true)
    expect(lastSensorNumber(applied)).toBe(9) // SensorWizard predicts this same next identifier before dispatch.
    const added = appReducer(applied, { type: 'groups/add', groups: [{ board: 'other', channels: [0], rows: 1, cols: 1, mechanismId: null, link: null }] })
    expect(workspaceOf(added).groups.map((group) => group.id)).toEqual(['S9', 'S10'])
    const removed = appReducer(added, { type: 'mechanism/remove', id: 'arm_a' })
    expect(workspaceOf(removed).groups[0]).toMatchObject({ id: 'S9', mechanismId: null, mount: null, link: null })
    expect(workspaceProblem(workspaceOf(removed))).toBeNull()
  })

  it('restores Motion connection selection and invalidates only a reconfigured product board', () => {
    const profile = draftProfile([0])
    const snapshot = { ...stateSnapshot(), profiles: [profile], devices: [
      { device_key: 'board', port: '/mock/one', state: 'connected', channels: [0], input_format: 'motion' },
      { device_key: 'second', port: '/mock/two', state: 'connected', channels: [0], input_format: 'csv_v2' }
    ], installations: [{ profile_id: profile.id, version: profile.version, device_key: 'board', mechanism_id: 'arm_a', gripper_id: null,
      mount: { link: 'flange', position: [0, 0, 0], rotation: [0, 0, 0] } }] }
    const state = synchronize(initialState, snapshot, true)
    expect(state.collectors[0].inputFormat).toBe('motion')
    expect(state.collectors[1].inputFormat).toBe('csv_v2')
    state.values = { board: { 0: { dx: 1, dy: 2 } }, second: { 0: { dx: 3, dy: 4 } } }
    state.traceFrames = { board: [{ 0: Math.sqrt(5) }], second: [{ 0: 5 }] }
    state.collectors.forEach((collector) => { collector.data = 'fresh' })
    const next = synchronize(state, { ...snapshot, installations: [{ ...snapshot.installations[0], mount: { link: 'flange', position: [10, 0, 0], rotation: [0, 0, 0] } }] }, false)
    expect(next.values.board).toBeUndefined()
    expect(next.traceFrames).toEqual({ second: [{ 0: 5 }] })
    expect(next.collectors[0].data).toBe('none')
    expect(next.values.second).toEqual(state.values.second)
    expect(next.collectors[1].data).toBe('fresh')
  })
})


describe('persisted feedback source assignment', () => {
  it('round trips automatic, manual and explicit selections without telemetry', () => {
    const state = appReducer(initialState, { type: 'mechanism/add', preset: PRESETS[2] })
    for (const source of [undefined, null, 'robot:nova2']) {
      const assigned = appReducer(state, { type: 'mechanism/feedback', id: state.mechanisms[0].id, source })
      const workspace = JSON.parse(JSON.stringify(workspaceOf(assigned)))
      expect(workspaceProblem(workspace)).toBeNull()
      const restored = synchronize(initialState, { mode: 'live', workspace, devices: [], profiles: [], installations: [] }, true)
      expect(restored.mechanisms[0].feedbackSource).toBe(source)
      expect(workspace).not.toHaveProperty('feedback')
    }
  })
  it('rejects noncanonical or oversized source keys instead of silently losing the assignment', () => {
    const state = appReducer(initialState, { type: 'mechanism/add', preset: PRESETS[2] })
    for (const feedbackSource of ['sensor:board', 'robot:', 'robot:nova.2', 'robot:' + 'a'.repeat(65), 5]) {
      const workspace = workspaceOf(state)
      Object.assign(workspace.mechanisms[0], { feedbackSource })
      expect(workspaceProblem(workspace)).toMatch(/피드백 출처/)
    }
  })

  it('persists independent MY sources through workspace hydration and clears either one', () => {
    let state = appReducer(initialState, { type: 'mechanism/add', preset: myPreset('roboworld') })
    const id = state.mechanisms[0].id
    const gripper = 'my_AG_160_95_2x2_gripper_finger1_joint'
    state = appReducer(state, { type: 'mechanism/my-feedback', id, partId: 'joint1', source: 'robot:nova2' })
    state = appReducer(state, { type: 'mechanism/my-feedback', id, partId: gripper, source: 'gripper:ag95' })
    const workspace = JSON.parse(JSON.stringify(workspaceOf(state)))
    expect(workspaceProblem(workspace)).toBeNull()
    const restored = synchronize(initialState, { mode: 'live', workspace, devices: [], profiles: [], installations: [] }, true)
    expect(restored.mechanisms[0].myFeedbackSources).toEqual({ joint1: 'robot:nova2', [gripper]: 'gripper:ag95' })
    const cleared = appReducer(restored, { type: 'mechanism/my-feedback', id, partId: gripper, source: null })
    expect(workspaceOf(cleared).mechanisms[0].myFeedbackSources).toEqual({ joint1: 'robot:nova2' })
    const moved = appReducer(restored, { type: 'mechanism/my-feedback', id, partId: 'replacement_joint1', source: 'robot:nova2' })
    expect(moved.mechanisms[0].myFeedbackSources).toEqual({ replacement_joint1: 'robot:nova2', [gripper]: 'gripper:ag95' })
  })

  it('rejects malformed or duplicated part assignments and assignments on preset models', () => {
    const state = appReducer(initialState, { type: 'mechanism/add', preset: myPreset('roboworld') })
    for (const sources of [null, [], { 'joint 1': 'robot:nova2' }, { joint1: 'sensor:mcu0' }, { joint1: 'robot:nova2', another_joint1: 'robot:nova2' }]) {
      const workspace = workspaceOf(state)
      Object.assign(workspace.mechanisms[0], { myFeedbackSources: sources })
      expect(workspaceProblem(workspace)).toMatch(/부품별 피드백 출처/)
    }
    const workspace = workspaceOf(state)
    Object.assign(workspace.mechanisms[0], { model: 'Nova 2', myFeedbackSources: { joint1: 'robot:nova2' } })
    expect(workspaceProblem(workspace)).toMatch(/부품별 피드백 출처/)
  })
})
