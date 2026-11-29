import { describe, expect, it } from 'vitest'
import type { GuiMcpSensorGroupCommand } from '../../../../shared/mcpGui.mjs'
import { appReducer, initialState, type AppState, type Collector, type SensorGroup } from '../../state/app'
import { planMySensorSlotFill, planSensorGroupChange, readSensorGroupChange } from './mcpSensorGroups'

import { synchronize, workspaceOf } from '../../app/snapshot'

const board: Collector = {
  key: 'mcu0', name: 'mcu0', port: '/mock/mcu0', info: '', link: 'connected',
  channels: [0, 1, 2, 3, 4, 5], layout: [], lastFrameAt: null, data: 'none'
}
const group: SensorGroup = {
  id: 'S1', name: 'S1', board: board.key, channels: [4], kinds: { 4: 'pressure' },
  rows: 1, cols: 1, mechanismId: null, link: null
}
const mechanism = { id: 'mech1', name: 'Arm', model: 'Nova 2', links: [], control: { state: 'none' as const, port: null } }
const state: AppState = { ...initialState, collectors: [board], groups: [group], mechanisms: [mechanism] }
const create = { kind: 'create_sensor_group', boardKey: board.key, channels: [0, 2, 1, 3], rows: 2, cols: 2 } as const
const groupSetup: GuiMcpSensorGroupCommand = { ...create, channels: [...create.channels] }
const attach: GuiMcpSensorGroupCommand = {
  kind: 'attach_sensor_group', groupId: 'S1', mechanismId: 'mech1', link: 'Link6', face: '-X',
  positionMm: [1, 2, 3], rotationDeg: [4, 5, 6]
}

function run(current: AppState, command: GuiMcpSensorGroupCommand, verifiedModel?: string) {
  const change = planSensorGroupChange(current, new Set(), command, verifiedModel)
  const next = change.actions.reduce(appReducer, current)
  return { next, result: readSensorGroupChange(next, change) }
}

describe('manual sensor group MCP commands', () => {
  it('allocates an exact ID, sets an explicit name/kind, and retains row-major input order', () => {
    const { next, result } = run(state, { ...groupSetup, name: '손끝', sensorKind: 'shear' })
    expect(result).toMatchObject({
      id: 'S2', name: '손끝', board: 'mcu0', channels: [0, 2, 1, 3], rows: 2, cols: 2,
      kinds: { 0: 'shear', 1: 'shear', 2: 'shear', 3: 'shear' }, mechanismId: null
    })
    expect(next.groups[0]).toEqual(group)
  })

  it('rejects used, duplicate, missing, and incompletely filled channels', () => {
    for (const channels of [[0, 0, 1, 2], [0, 1, 2, 4], [0, 1, 2, 9], [0, 1, 2]]) {
      expect(() => planSensorGroupChange(state, new Set(), { ...groupSetup, channels })).toThrow()
    }
    expect(() => planSensorGroupChange({ ...state, collectors: [] }, new Set(), groupSetup)).toThrow('수집 보드')
    expect(state.groups).toEqual([group])
  })

  it('rejects configured product boards even when their saved manual groups are hidden', () => {
    const projected = { ...state, groups: [], manualGroups: [group] }
    for (const command of [groupSetup, { kind: 'remove_sensor_group', groupId: group.id } as const]) {
      expect(() => planSensorGroupChange(projected, new Set([board.key]), command)).toThrow('제품 프로필')
    }
    const product = { ...group, id: 'profile:mcu0:tip', product: { profile_id: 'tip', version: '1', sensors: [] } }
    expect(() => planSensorGroupChange({ ...projected, groups: [product] }, new Set(), groupSetup)).toThrow('제품 프로필')
  })

  it('edits legacy/manual groups while retaining channel kinds and permitting empty cells', () => {
    const { result } = run(state, { kind: 'update_sensor_group', groupId: 'S1', channels: [5, 4], rows: 2, cols: 2 })
    expect(result).toMatchObject({ channels: [5, 4], rows: 2, cols: 2, kinds: { 4: 'pressure' } })
    const legacy = { ...state, collectors: [], groups: [{ ...group, id: 'older-group' }] }
    expect(run(legacy, { kind: 'update_sensor_group', groupId: 'older-group', name: '이전 센서' }).result?.name).toBe('이전 센서')
  })

  it('validates the model identity before attaching and clears placement when unassigned', () => {
    expect(() => run(state, attach, 'ag95')).toThrow('기구의 모델이 변경')
    const attached = run(state, attach, 'nova2')
    expect(attached.result).toMatchObject({
      mechanismId: 'mech1', link: 'Link6', mount: { link: 'Link6', face: '-X', position: [1, 2, 3], rotation: [4, 5, 6] }
    })
    const unassigned = run(attached.next, { kind: 'unassign_sensor_group', groupId: 'S1' })
    expect(unassigned.result).toMatchObject({ board: 'mcu0', channels: [4], mechanismId: null, link: null, mount: null, slot: null })
    const removed = run(unassigned.next, { kind: 'remove_sensor_group', groupId: 'S1' })
    expect(removed.result).toBeNull()
    expect(removed.next.groups).toEqual([])
  })

  it('preserves an unchanged MY slot and drops it when the mount changes', () => {
    const slotted = {
      ...state,
      groups: [{ ...group, mechanismId: mechanism.id, link: 'Link6', slot: 'tactile_sensor_S1',
        mount: { link: 'Link6', face: '-X', position: [1, 2, 3] as [number, number, number], rotation: [4, 5, 6] as [number, number, number] } }]
    }
    expect(run(slotted, attach, 'nova2').result?.slot).toBe('tactile_sensor_S1')
    expect(() => run(slotted, { kind: 'update_sensor_group', groupId: 'S1', rows: 2 })).toThrow('격자 크기')
    const moved = run(slotted, { ...attach, face: '+X' }, 'nova2')
    expect(moved.result?.slot).toBeNull()
  })

  it('refuses to report success when the reducer state does not match the proposed change', () => {
    const change = planSensorGroupChange(state, new Set(), groupSetup)
    expect(() => readSensorGroupChange(state, change)).toThrow('변경 결과를 확인하지')
  })
})

describe('MY sensor slot MCP command', () => {
  const my = { ...mechanism, model: 'my:Arm' }
  const workspace = { ...state, mechanisms: [my], manualGroups: [group] }
  const sensor: MySensorInfo = {
    name: 'plate', link: 'tactile_sensor_S1', parent: 'Link6', rows: 2, cols: 2,
    channels: [0, 2, 1, 3], position: [0, 2, 4], rotation: [0, 0, 0], board: null
  }
  const command = {
    kind: 'fill_my_mechanism_sensor_slot', mechanismId: my.id, slotLink: sensor.link, boardKey: board.key
  } as const

  it('fills an empty MY slot using its saved plate data and persists the resulting association', () => {
    const action = planMySensorSlotFill(workspace, new Set(), command, my.model, sensor)
    expect(action?.type).toBe('slots/fill')
    const next = appReducer(workspace, action!)
    expect(workspaceOf(next).groups).toContainEqual(expect.objectContaining({
      board: board.key, channels: sensor.channels, slot: sensor.link, mechanismId: my.id
    }))
    const restored = synchronize(initialState, {
      mode: 'mock', workspace: workspaceOf(next), devices: [], profiles: [], installations: []
    }, true)
    expect(restored.groups).toEqual(next.groups)
    expect(planMySensorSlotFill(next, new Set(), command, my.model, sensor)).toBeNull()
  })

  it('rejects overlap, wrong models, and moving an existing group without its exact ID', () => {
    expect(() => planMySensorSlotFill(state, new Set(), command, my.model, sensor)).toThrow('MODEL_NOT_FOUND')
    expect(() => planMySensorSlotFill(workspace, new Set(), command, my.model, { ...sensor, channels: [0, 1, 2, 4] })).toThrow('사용 중')
    const occupied = { ...group, mechanismId: 'other', rows: 1, cols: 4, channels: [0, 1, 2, 3] }
    const assigned = { ...workspace, groups: [occupied], manualGroups: [occupied] }
    expect(() => planMySensorSlotFill(assigned, new Set(), command, my.model, sensor)).toThrow('TARGET_REQUIRED')
    const action = planMySensorSlotFill(assigned, new Set(), { ...command, reuseGroupId: group.id }, my.model, sensor)
    const result = appReducer(assigned, action!)
    expect(result.groups).toMatchObject([{ id: group.id, slot: sensor.link, mechanismId: my.id, channels: sensor.channels }])
  })
})
