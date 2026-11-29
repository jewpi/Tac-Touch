import { describe, expect, it } from 'vitest'
import { appReducer, initialState, myPreset, PRESETS } from '../../state/app'
import type { FeedbackEntry } from '../../state/feedback'
import { describeWorkspaceMount, planMcpMechanismRemoval, planMyFeedbackAssignment, planWorkspaceMount } from './mcpWorkspace'

describe('MCP workspace removal', () => {
  it('reports detached sensors and child models and preserves them in the reducer', () => {
    let state = appReducer(initialState, { type: 'mechanism/add', preset: PRESETS[2] })
    state = appReducer(state, { type: 'mechanism/add', preset: PRESETS[0] })
    state = appReducer(state, { type: 'mechanism/mount', id: 'mech2', parent: { id: 'mech1', link: 'Link6' } })
    state = appReducer(state, { type: 'groups/add', groups: [{ board: 'mock', channels: [0], rows: 1, cols: 1, mechanismId: 'mech1', link: 'Link6' }] })
    expect(planMcpMechanismRemoval(state, 'mech1')).toEqual({ detachedSensorIds: ['S1'], detachedMechanismIds: ['mech2'] })
    const result = appReducer(state, { type: 'mechanism/remove', id: 'mech1' })
    expect(result.mechanisms.map((item) => item.id)).toEqual(['mech2'])
    expect(result.mechanisms[0].parent).toBeNull()
    expect(result.groups[0].mechanismId).toBeNull()
  })

  it('refuses missing or controlled models', () => {
    let state = appReducer(initialState, { type: 'mechanism/add', preset: PRESETS[0] })
    expect(() => planMcpMechanismRemoval(state, 'missing')).toThrow('MODEL_NOT_FOUND')
    state = appReducer(state, { type: 'mechanism/control', id: 'mech1', state: 'mock', port: 'COM4' })
    expect(() => planMcpMechanismRemoval(state, 'mech1')).toThrow('GUI_BUSY')
  })
})

describe('MCP workspace mounting', () => {
  const arm = appReducer(initialState, { type: 'mechanism/add', preset: PRESETS[2] })
  const workspace = appReducer(arm, { type: 'mechanism/add', preset: PRESETS[0] })
  const attach = {
    kind: 'attach_workspace_mechanism', parentMechanismId: 'mech1', childMechanismId: 'mech2', link: 'Link6'
  } as const
  const verified = { modelId: 'nova2', link: 'Link6' }

  it('uses the workspace reducer and retains offsets on retry or partial update', () => {
    const positionMm: [number, number, number] = [10, 0, 4]
    let state = appReducer(workspace, planWorkspaceMount(workspace, { ...attach, positionMm }, verified))
    state = appReducer(state, planWorkspaceMount(state, { kind: 'update_workspace_mount', childMechanismId: 'mech2', rotationDeg: [0, 0, 30] }))
    state = appReducer(state, planWorkspaceMount(state, attach, verified))
    expect(describeWorkspaceMount(state.mechanisms[1].parent)).toEqual({
      parentMechanismId: 'mech1', link: 'Link6', positionMm, rotationDeg: [0, 0, 30]
    })
    state = appReducer(state, planWorkspaceMount(state, { kind: 'detach_workspace_mechanism', childMechanismId: 'mech2' }))
    expect(state.mechanisms.map(({ id }) => id)).toEqual(['mech1', 'mech2'])
    expect(describeWorkspaceMount(state.mechanisms[1].parent)).toBeNull()
  })

  it('requires the verified parent link and rejects missing and nested targets', () => {
    expect(() => planWorkspaceMount(workspace, attach)).toThrow('INVALID_ARGUMENTS')
    expect(() => planWorkspaceMount(workspace, { ...attach, childMechanismId: 'missing' }, verified)).toThrow('MODEL_NOT_FOUND')
    expect(() => planWorkspaceMount(workspace, { ...attach, childMechanismId: 'mech1' }, verified)).toThrow('INVALID_ARGUMENTS')
    const mounted = appReducer(workspace, planWorkspaceMount(workspace, attach, verified))
    expect(() => planWorkspaceMount(mounted, { ...attach, parentMechanismId: 'mech2', childMechanismId: 'mech1' }, verified)).toThrow('INVALID_ARGUMENTS')
  })
})

describe('MCP MY mechanism feedback', () => {
  const observed = (source: string, model: FeedbackEntry['model']): FeedbackEntry => ({
    source, model, origin: 'ros', context: 'live', session: 'session', seq: 1,
    status: 'waiting', latest: null, receivedAtMs: null, detail: null
  })
  const initial = appReducer(initialState, { type: 'mechanism/add', preset: myPreset('assembly') })
  const workspace = {
    ...initial,
    feedback: { session: 'session', transport: 'ready' as const, entries: {
      'gripper:ag95': observed('gripper:ag95', 'ag95'),
      'gripper:other': observed('gripper:other', 'ag95'),
      'robot:nova2': observed('robot:nova2', 'nova2')
    } }
  }
  const verified = {
    modelId: 'my:assembly',
    parts: [
      { model: 'ag95' as const, joints: { gripper_finger1_joint: 'gripperA' } },
      { model: 'ag95' as const, joints: { gripper_finger1_joint: 'gripperB' } }
    ]
  }
  const select = { kind: 'assign_mechanism_feedback', mechanismId: 'mech1', partId: 'gripperA', source: 'gripper:ag95' } as const

  it('sets and clears one selected source while preserving the other part', () => {
    let state = appReducer(workspace, planMyFeedbackAssignment(workspace, select, verified).action)
    state = appReducer(state, planMyFeedbackAssignment(state, { ...select, partId: 'gripperB', source: 'gripper:other' }, verified).action)
    state = appReducer(state, planMyFeedbackAssignment(state, {
      kind: 'assign_mechanism_feedback', mechanismId: 'mech1', partId: 'gripperA', mode: 'manual'
    }, verified).action)
    expect(state.mechanisms[0].myFeedbackSources).toEqual({ gripperB: 'gripper:other' })
  })

  it('rejects a source on an incompatible or already assigned part and a missing part ID', () => {
    const { partId: _partId, ...noPart } = select
    expect(() => planMyFeedbackAssignment(workspace, noPart, verified)).toThrow('TARGET_REQUIRED')
    expect(() => planMyFeedbackAssignment(workspace, { ...select, partId: 'absent' }, verified)).toThrow('INVALID_ARGUMENTS')
    expect(() => planMyFeedbackAssignment(workspace, { ...select, source: 'robot:nova2' }, verified)).toThrow('INVALID_ARGUMENTS')
    const state = appReducer(workspace, planMyFeedbackAssignment(workspace, select, verified).action)
    expect(() => planMyFeedbackAssignment(state, { ...select, partId: 'gripperB' }, verified)).toThrow('INVALID_ARGUMENTS')
    expect(() => planMyFeedbackAssignment(state, select, { ...verified, modelId: 'my:replaced' })).toThrow('GUI_BUSY')
  })
})
