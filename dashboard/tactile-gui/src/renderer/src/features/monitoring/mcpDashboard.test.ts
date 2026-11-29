import { describe, expect, it, vi } from 'vitest'
import { parseGuiMcpCommand, type GuiMcpGridMode } from '../../../../shared/mcpGui.mjs'
import { createGuiPanels } from '../../shared/ui/guiPanels'
import { appReducer, initialState, PRESETS, type AppState, type SensorGroup } from '../../state/app'
import { defaultLayout, isSplit, leaves, MAX_ROW_HEIGHT, mechanismLayout, MIN_SHARE } from '../../state/layout'
import { changeForm, entityTab, type Tab } from '../../state/tabs'
import { emptyGripperHistory, receiveGripperControl, setGripperHistoryTransport } from './gripperCorrection'
import { describeDashboard, editDashboard } from './mcpDashboard'
import { projectRecordedGripperTracks, recordedGripperHistoryAt } from './recordedGripperHistory'
import { windowGridMode } from './SensorOverlay'
import { fitFloatingWidget } from './widgetGeometry'

const group: SensorGroup = {
  id: 'S1', name: 'Sensor', board: 'test', mechanismId: null, link: null,
  channels: [0, 1], rows: 1, cols: 2, kinds: {}
}
const state: AppState = { ...initialState, groups: [group] }
const customTab = (): Tab => ({
  id: 'custom1', kind: 'custom', name: 'Custom', refId: null, layout: defaultLayout([]), auto: false, view: 'dashboard'
})

describe('MCP dashboard layout', () => {
  it('configures and reports the gripper command graph without changing sensor layout or allowing a sensor tab', () => {
    const state = appReducer(initialState, { type: 'mechanism/add', preset: PRESETS[0] })
    const tab = entityTab(state, 'mechanism', state.mechanisms[0].id)
    const command = parseGuiMcpCommand({ kind: 'update_dashboard_layout', edit: { action: 'set_gripper_graph', visible: true, deviceKey: 'gripper0' } })
    if (command.kind !== 'update_dashboard_layout') throw new Error('Wrong command')
    const patch = editDashboard(tab, state, command.edit)
    expect(patch.layout).toBe(tab.layout)
    let history = emptyGripperHistory('test')
    history = receiveGripperControl(history, { type: 'msg', topic: 'control/state', source: 'gripper:gripper0', session: 'test', seq: 1, t_host_us: 1,
      payload: { device_key: 'gripper0', generation: 2, target: { position: 498, force: 20 }, correction: { start_us: 1, anchor_position: 500 } } })
    const configured = { ...tab, ...patch }
    expect(describeDashboard(configured, state, false, history).gripperGraph).toMatchObject({ visible: true, deviceKey: 'gripper0',
      source: 'command_target', seriesFresh: true, series: { position: 498, anchor: 500 } })
    expect(describeDashboard(configured, state, true, history).gripperGraph?.series).toBeNull()
    const other = { type: 'msg' as const, topic: 'control/state' as const, source: 'gripper:other', session: 'test', seq: 2, t_host_us: 2,
      payload: { device_key: 'other', target: { position: 700, force: 20 } } }
    history = receiveGripperControl(history, other)
    const renamed = { ...state, mechanisms: state.mechanisms.map((m) => ({ ...m, name: 'renamed', feedbackSource: 'gripper:gripper0' })) }
    expect(describeDashboard({ ...tab, gripperGraph: { visible: true } }, renamed, false, history).gripperGraph?.deviceKey).toBe('gripper0')
    expect(editDashboard(configured, state, { action: 'set_gripper_graph', visible: false }).gripperGraph)
      .toEqual({ visible: false, deviceKey: 'gripper0' })
    expect(() => editDashboard(customTab(), state, { action: 'set_gripper_graph', visible: true })).toThrow('INVALID_ARGUMENTS')
  })
  it('marks cached target history stale until the Core confirms fresh gripper state', () => {
    const state = appReducer(initialState, { type: 'mechanism/add', preset: PRESETS[0] })
    const tab = { ...entityTab(state, 'mechanism', state.mechanisms[0].id),
      gripperGraph: { visible: true, deviceKey: 'gripper0' } }
    const ready = setGripperHistoryTransport(emptyGripperHistory(), 'ready', 'first', 0)
    const live = receiveGripperControl(ready, { type: 'msg', topic: 'control/state', source: 'gripper:gripper0',
      session: 'first', seq: 1, t_host_us: 10_000_000, payload: { device_key: 'gripper0', generation: 2,
        target: { position: 498, force: 20 }, observed_position: 497,
        correction: { start_us: 10_000_000, anchor_position: 500 } } }, 0)
    expect(describeDashboard(tab, state, false, live).gripperGraph).toMatchObject({
      seriesFresh: true, series: { observed: 497, active: true }
    })
    const closed = setGripperHistoryTransport(live, 'closed', '', 1000)
    expect(describeDashboard(tab, state, false, closed).gripperGraph).toMatchObject({
      seriesFresh: false,
      series: { points: [{ atUs: 10_000_000, position: 498 }], position: 498,
        observed: null, active: false, force: null, fault: null }
    })
    const restarted = setGripperHistoryTransport(closed, 'ready', 'second', 2000)
    expect(describeDashboard(tab, state, false, restarted).gripperGraph).toMatchObject({ seriesFresh: false, series: null })
  })
  it('reports the selected recorded graph, cursor and segment, even before the first state or while offline', () => {
    const state = appReducer(initialState, { type: 'mechanism/add', preset: PRESETS[0] })
    const tab = { ...entityTab(state, 'mechanism', state.mechanisms[0].id),
      gripperGraph: { visible: true, deviceKey: 'recorded' } }
    const recording = projectRecordedGripperTracks([{
      type: 'msg', topic: 'control/state', source: 'gripper:recorded', session: 'recording', seq: 1, t_host_us: 3_000_000,
      payload: { device_key: 'recorded', generation: 2, target: { position: 498, force: 20 }, observed_position: 497,
        correction: { start_us: 3_000_000, anchor_position: 500 } },
    }], 1_000_000)
    const describeAt = (atUs: number) => describeDashboard(tab, state, true, undefined, recordedGripperHistoryAt(recording, atUs)).gripperGraph
    expect(describeAt(1_000_000)).toMatchObject({ deviceKey: 'recorded', availableDeviceKeys: ['recorded'],
      seriesFresh: false, series: null, atUs: 1_000_000, segments: [] })
    expect(describeAt(2_000_000)).toMatchObject({ deviceKey: 'recorded', seriesFresh: true, atUs: 2_000_000,
      series: { position: 498, observed: 497, anchor: 500 },
      segments: [{ startUs: 2_000_000, endUs: null, points: [{ atUs: 2_000_000, position: 498 }] }] })
  })
  it('keeps the chosen sensor groups when a graph switches between 따로 and 한번에', () => {
    const quad = (id: string, board: string): SensorGroup => ({ ...group, id, board, channels: [0, 1, 2, 3], rows: 2, cols: 2 })
    const two: AppState = { ...initialState, groups: [quad('S1', 'a'), quad('S2', 'b')] }
    let tab = customTab()
    const cellId = leaves(tab.layout)[0].id
    const edit = (action: Parameters<typeof editDashboard>[2]): void => {
      tab = { ...tab, ...editDashboard(tab, two, action) }
    }
    edit({ action: 'add', kind: 'graph', groupId: 'S1', cellId })
    edit({ action: 'set_graph', cellId, by: 'group', kind: 'shear', items: ['S1', 'S2'] })
    edit({ action: 'set_grid_mode', cellId, mode: 'grid' })
    // Both groups' channels (8), not only the cell's own sensor (4).
    expect(leaves(tab.layout)[0].graph).toMatchObject({ by: 'channel', items: ['a:0', 'a:1', 'a:2', 'a:3', 'b:0', 'b:1', 'b:2', 'b:3'] })
    edit({ action: 'set_grid_mode', cellId, mode: 'single' })
    expect(leaves(tab.layout)[0].graph).toMatchObject({ by: 'group', items: ['S1', 'S2'] })
  })

  it('edits a custom layout by stable IDs and preserves chart controls through moves', () => {
    let tab = customTab()
    const edit = (action: Parameters<typeof editDashboard>[2]): void => {
      tab = { ...tab, ...editDashboard(tab, state, action) }
    }
    const graphId = leaves(tab.layout)[0].id
    edit({ action: 'add', kind: 'graph', groupId: 'S1', cellId: graphId })
    expect(leaves(tab.layout).map(({ kind }) => kind)).toEqual(['graph', 'empty'])
    const firstRow = describeDashboard(tab, state, false).rows[0]
    expect(firstRow.node).toMatchObject({ id: graphId, graph: { by: 'channel', items: ['test:0', 'test:1'] } })
    edit({ action: 'set_graph', cellId: graphId, by: 'channel', kind: 'shear', items: ['test:1', null, 'test:0'] })
    edit({ action: 'split', cellId: graphId, direction: 'right' })
    const gridId = leaves(tab.layout)[1].id
    edit({ action: 'add', kind: 'heatmap', groupId: 'S1', cellId: gridId })
    edit({ action: 'set_kind', cellId: gridId, kind: 'grid' })
    edit({ action: 'set_grid_mode', cellId: gridId, mode: 'grid' })
    const split = tab.layout[0].node
    if (!isSplit(split)) throw new Error('Expected a split row')
    edit({ action: 'resize_split', splitId: split.id, index: 0, share: 0 })
    edit({ action: 'resize_row', rowId: firstRow.id, height: 1000 })
    expect(tab.layout[0]).toMatchObject({ height: MAX_ROW_HEIGHT, node: { id: split.id } })
    expect(leaves(tab.layout)[0].weight).toBeCloseTo(2 * MIN_SHARE)

    edit({ action: 'move', cellId: graphId, targetId: gridId, zone: 'center' })
    expect(leaves(tab.layout).slice(0, 2)).toMatchObject([
      { id: gridId, kind: 'grid', gridMode: 'grid' },
      { id: graphId, kind: 'graph', graph: { items: ['test:1', null, 'test:0'] } }
    ])
    edit({ action: 'move', cellId: graphId, targetId: gridId, zone: 'bottom' })
    expect(leaves(tab.layout)[1]).toMatchObject({ id: graphId, kind: 'graph' })
    edit({ action: 'move_to_end', cellId: graphId })
    expect(leaves(tab.layout).at(-1)).toMatchObject({ id: graphId, kind: 'graph' })
    edit({ action: 'remove', cellId: graphId })
    expect(leaves(tab.layout).some(({ id }) => id === graphId)).toBe(false)
    edit({ action: 'reset' })
    expect(leaves(tab.layout)).toMatchObject([{ kind: 'empty' }])
    expect(tab.auto).toBe(true)
  })

  it('rejects stale identifiers and graph series which the selected kind cannot display', () => {
    const tab = customTab()
    const cellId = leaves(tab.layout)[0].id
    const patch = editDashboard(tab, state, { action: 'add', kind: 'graph', groupId: 'S1', cellId })
    const graphTab = { ...tab, ...patch }
    const select = (items: string[]) => editDashboard(graphTab, state, { action: 'set_graph', cellId, by: 'channel', kind: 'shear', items })
    expect(() => select(['test:2'])).toThrow('INVALID_ARGUMENTS')
    expect(() => select(['test:0', 'test:0'])).toThrow('INVALID_ARGUMENTS')
    expect(() => editDashboard(graphTab, state, { action: 'remove', cellId: 'stale' })).toThrow('INVALID_ARGUMENTS')
    expect(() => editDashboard(graphTab, state, { action: 'resize_split', splitId: 'stale', index: 0, share: 0.5 })).toThrow('INVALID_ARGUMENTS')
    const result = describeDashboard(graphTab, state, true)
    expect(result.mode).toBe('replay')
    expect(result.graphSources[0]).toMatchObject({
      kind: 'shear', channel: [{ key: 'test:0' }, { key: 'test:1' }], group: [{ key: 'S1' }]
    })
  })

  it('exposes and reuses an empty placeholder after its old sensor group was removed', () => {
    const tab = { ...customTab(), layout: defaultLayout(['removed']) }
    const cellId = leaves(tab.layout)[0].id
    expect(describeDashboard(tab, state, false).rows[0].node).toMatchObject({ id: cellId, kind: 'empty', groupId: null })
    const patch = editDashboard(tab, state, { action: 'add', groupId: 'S1', kind: 'graph', cellId })
    expect(leaves(patch.layout)[0]).toMatchObject({ id: cellId, kind: 'graph', groupId: 'S1' })
  })

  describe.each([
    { by: 'group', removed: 'S1', remaining: 'S2' },
    { by: 'channel', removed: 'test:0', remaining: 'other:0' },
    { by: 'board', removed: 'test', remaining: 'other' }
  ] as const)('$by graph after its original group is removed', ({ by, removed, remaining }) => {
    const fixture = () => {
      const second: SensorGroup = { ...group, id: 'S2', name: 'Second sensor', board: 'other' }
      const firstBoard = appReducer(initialState, { type: 'collector/request', key: group.board, port: 'mock:first', info: '' })
      const bothBoards = appReducer(firstBoard, { type: 'collector/request', key: second.board, port: 'mock:second', info: '' })
      const before: AppState = { ...bothBoards, groups: [group, second] }
      let tab = customTab()
      const graphId = leaves(tab.layout)[0].id
      const selection = { by, kind: 'shear' as const, items: [removed, null, remaining] }
      tab = { ...tab, ...editDashboard(tab, before, { action: 'add', groupId: group.id, kind: 'graph', cellId: graphId }) }
      tab = { ...tab, ...editDashboard(tab, before, { action: 'set_graph', cellId: graphId, ...selection }) }
      const after = appReducer(before, { type: 'groups/remove', id: group.id })
      const emptyId = leaves(tab.layout)[1].id
      return { tab, after, graphId, emptyId, selection }
    }

    it('reports the same graph and selection slots', () => {
      const { tab, after, graphId, selection } = fixture()
      expect(after.groups.map(({ id }) => id)).toEqual(['S2'])
      expect(describeDashboard(tab, after, false).rows[0].node).toMatchObject({
        id: graphId, kind: 'graph', groupId: 'S2', graph: selection
      })
    })

    it('updates the surviving graph and preserves it through both move operations', () => {
      const { tab, after, graphId, emptyId } = fixture()
      const updated = { by, kind: 'shear' as const, items: [null, remaining] }
      const edited = { ...tab, ...editDashboard(tab, after, { action: 'set_graph', cellId: graphId, ...updated }) }
      expect(leaves(edited.layout)[0]).toMatchObject({ id: graphId, kind: 'graph', graph: updated })

      const moved = editDashboard(edited, after, { action: 'move', cellId: graphId, targetId: emptyId, zone: 'center' })
      const movedToEnd = editDashboard(edited, after, { action: 'move_to_end', cellId: graphId })
      for (const { layout } of [moved, movedToEnd]) {
        expect(leaves(layout)).toMatchObject([
          { id: emptyId, kind: 'empty' }, { id: graphId, kind: 'graph', graph: updated }
        ])
      }
    })

    it('keeps the existing selection on a same-kind edit and uses the surviving group when changing kind', () => {
      const { tab, after, graphId, selection } = fixture()
      const unchanged = editDashboard(tab, after, { action: 'set_kind', cellId: graphId, kind: 'graph' })
      expect(leaves(unchanged.layout)[0]).toMatchObject({ id: graphId, kind: 'graph', graph: selection })
      const changed = editDashboard(tab, after, { action: 'set_kind', cellId: graphId, kind: 'grid' })
      expect(leaves(changed.layout)[0]).toMatchObject({ id: graphId, kind: 'grid', groupId: 'S2' })
    })

    it('rejects filling the occupied graph slot without altering it', () => {
      const { tab, after, graphId, selection } = fixture()
      expect(() => editDashboard(tab, after, { action: 'add', groupId: 'S2', kind: 'grid', cellId: graphId }))
        .toThrow('INVALID_ARGUMENTS')
      expect(leaves(tab.layout)[0]).toMatchObject({ id: graphId, kind: 'graph', graph: selection })
    })
  })

  it('gives every chart form the same 따로/한번에 view and channel choice (D22)', () => {
    const wide: SensorGroup = { ...group, channels: [0, 1, 2], cols: 3 }
    const board = appReducer(initialState, { type: 'collector/request', key: 'test', port: 'mock:test', info: '' })
    const three: AppState = { ...board, groups: [wide] }
    let tab = customTab()
    const edit = (action: Parameters<typeof editDashboard>[2]): void => {
      tab = { ...tab, ...editDashboard(tab, three, action) }
    }
    const cellId = leaves(tab.layout)[0].id
    const node = () => describeDashboard(tab, three, false).rows[0].node
    edit({ action: 'add', kind: 'value', groupId: 'S1', cellId })
    // Saved cells without a view keep their old look: magnitude charts per channel, 방향 격자 as one Σ cell.
    expect(node()).toMatchObject({ kind: 'value', gridMode: 'grid' })
    expect(describeDashboard(tab, three, false).groups).toEqual([{ id: 'S1', name: 'Sensor', board: 'test', channels: [0, 1, 2] }])
    for (const kind of ['heatmap', 'bar', 'value'] as const) {
      edit({ action: 'set_kind', cellId, kind })
      edit({ action: 'set_grid_mode', cellId, mode: 'single' })
      expect(node()).toMatchObject({ kind, gridMode: 'single' })
    }
    edit({ action: 'set_kind', cellId, kind: 'grid' })
    expect(node()).toMatchObject({ kind: 'grid', gridMode: 'single' })

    edit({ action: 'set_channels', cellId, channels: [2, 0] })
    expect(node()).toMatchObject({ channels: [0, 2] })
    edit({ action: 'set_channels', cellId, channels: [1] })
    // One shown channel: 한번에 has nothing to combine, so the cell reports and accepts only 따로.
    expect(node()).toMatchObject({ gridMode: 'grid' })
    expect(() => edit({ action: 'set_grid_mode', cellId, mode: 'single' })).toThrow('INVALID_ARGUMENTS')
    edit({ action: 'set_grid_mode', cellId, mode: 'grid' })
    // Mixed 값 종류: a mean of shear and temperature counts means nothing, so 한번에 is refused the same way.
    edit({ action: 'set_channels', cellId, channels: null })
    edit({ action: 'set_grid_mode', cellId, mode: 'single' })
    const mixed: AppState = { ...three, groups: [{ ...wide, kinds: { 0: 'shear', 1: 'shear', 2: 'temperature' } }] }
    expect(describeDashboard(tab, mixed, false).rows[0].node).toMatchObject({ gridMode: 'grid' })
    expect(() => editDashboard(tab, mixed, { action: 'set_grid_mode', cellId, mode: 'single' })).toThrow('INVALID_ARGUMENTS')
    edit({ action: 'set_channels', cellId, channels: [1] })
    expect(() => edit({ action: 'set_channels', cellId, channels: [3] })).toThrow('INVALID_ARGUMENTS')
    expect(() => edit({ action: 'set_channels', cellId, channels: [0, 0] })).toThrow('INVALID_ARGUMENTS')
    edit({ action: 'set_channels', cellId, channels: null })
    expect(node()).not.toHaveProperty('channels')

    // A graph's view is its `by`: 한번에 = group mean lines, 따로 = channel lines; switching keeps the chosen sensors.
    edit({ action: 'set_kind', cellId, kind: 'graph' })
    expect(node()).toMatchObject({ gridMode: 'grid', graph: { by: 'channel' } })
    expect(() => edit({ action: 'set_channels', cellId, channels: [0] })).toThrow('INVALID_ARGUMENTS')
    edit({ action: 'set_grid_mode', cellId, mode: 'single' })
    expect(node()).toMatchObject({ gridMode: 'single', graph: { by: 'group', items: ['S1'] } })
    edit({ action: 'set_graph', cellId, by: 'board', kind: 'shear', items: ['test'] })
    edit({ action: 'set_grid_mode', cellId, mode: 'single' })
    expect(node()).toMatchObject({ gridMode: 'single', graph: { by: 'board', items: ['test'] } })
    edit({ action: 'set_grid_mode', cellId, mode: 'grid' })
    expect(node()).toMatchObject({ graph: { by: 'channel', items: ['test:0', 'test:1', 'test:2'] } })

    const base = { kind: 'update_dashboard_layout', edit: { action: 'set_channels', cellId } }
    expect(parseGuiMcpCommand({ ...base, edit: { ...base.edit, channels: null } })).toEqual({ ...base, edit: { ...base.edit, channels: null } })
    expect(() => parseGuiMcpCommand({ ...base, edit: { ...base.edit, channels: [] } })).toThrow()
  })

  it('changes the form of a chart whose own group is gone around the added group it draws, in the GUI and MCP alike', () => {
    const other: SensorGroup = { ...group, id: 'S2', name: 'Other', board: 'other' }
    let tab = customTab()
    const cellId = leaves(tab.layout)[0].id
    const both: AppState = { ...state, groups: [group, other] }
    tab = { ...tab, ...editDashboard(tab, both, { action: 'add', kind: 'grid', groupId: 'S1', cellId }) }
    tab = { ...tab, ...editDashboard(tab, both, { action: 'set_sources', cellId, sources: [{ groupId: 'S1', channels: null }, { groupId: 'S2', channels: [1] }] }) }
    const deleted: AppState = { ...state, groups: [other] }
    const gui = changeForm(deleted, tab.layout, leaves(tab.layout)[0], 'graph')
    expect(leaves(gui)[0]).toMatchObject({ kind: 'graph', groupId: 'S2' })
    expect(editDashboard(tab, deleted, { action: 'set_kind', cellId, kind: 'graph' }).layout).toEqual(gui)
    // A per-channel form keeps the added group's chosen channels.
    expect(leaves(changeForm(deleted, tab.layout, leaves(tab.layout)[0], 'heatmap'))[0]).toMatchObject({ kind: 'heatmap', groupId: 'S2', channels: [1] })
  })

  it('draws several sensor groups in one non-graph chart (set_sources, D23)', () => {
    const other: SensorGroup = { ...group, id: 'S2', name: 'Other', board: 'other', channels: [0, 1, 2], rows: 1, cols: 3 }
    const two: AppState = { ...state, groups: [group, other] }
    let tab = customTab()
    const edit = (action: Parameters<typeof editDashboard>[2]): void => {
      tab = { ...tab, ...editDashboard(tab, two, action) }
    }
    const cellId = leaves(tab.layout)[0].id
    const node = () => describeDashboard(tab, two, false).rows[0].node
    edit({ action: 'add', kind: 'heatmap', groupId: 'S1', cellId })
    // An old single-group cell reports as before, without `sources`.
    expect(node()).not.toHaveProperty('sources')
    edit({ action: 'set_sources', cellId, sources: [{ groupId: 'S1', channels: [1] }, { groupId: 'S2', channels: [2, 0] }] })
    expect(leaves(tab.layout)[0]).toMatchObject({ groupId: 'S1', channels: [1], more: [{ groupId: 'S2', channels: [0, 2] }] })
    expect(node()).toMatchObject({ groupId: 'S1', channels: [1], sources: [{ groupId: 'S1', channels: [1] }, { groupId: 'S2', channels: [0, 2] }] })
    // 한번에 over several groups: one aggregate per group, refused only for one channel in all or mixed kinds.
    edit({ action: 'set_grid_mode', cellId, mode: 'single' })
    expect(node()).toMatchObject({ gridMode: 'single' })
    const mixed: AppState = { ...two, groups: [group, { ...other, kinds: { 0: 'temperature', 1: 'temperature', 2: 'temperature' } }] }
    expect(describeDashboard(tab, mixed, false).rows[0].node).toMatchObject({ gridMode: 'grid' })
    // set_channels changes the cell's own group only and keeps the added one.
    edit({ action: 'set_channels', cellId, channels: null })
    expect(node()).toMatchObject({ sources: [{ groupId: 'S1', channels: null }, { groupId: 'S2', channels: [0, 2] }] })
    // A deleted first group gives way to the next.
    expect(describeDashboard(tab, { ...two, groups: [other] }, false).rows[0].node).toMatchObject({ groupId: 'S2', sources: [{ groupId: 'S2' }] })
    expect(() => edit({ action: 'set_sources', cellId, sources: [{ groupId: 'S1', channels: null }, { groupId: 'S1', channels: null }] })).toThrow('INVALID_ARGUMENTS')
    expect(() => edit({ action: 'set_sources', cellId, sources: [{ groupId: 'S9', channels: null }] })).toThrow('INVALID_ARGUMENTS')
    expect(() => edit({ action: 'set_sources', cellId, sources: [{ groupId: 'S2', channels: [5] }] })).toThrow('INVALID_ARGUMENTS')
    edit({ action: 'set_sources', cellId, sources: [{ groupId: 'S2', channels: null }] })
    expect(leaves(tab.layout)[0]).toMatchObject({ groupId: 'S2' })
    expect(leaves(tab.layout)[0]).not.toHaveProperty('more')
    edit({ action: 'set_kind', cellId, kind: 'graph' })
    expect(() => edit({ action: 'set_sources', cellId, sources: [{ groupId: 'S1', channels: null }] })).toThrow('INVALID_ARGUMENTS')

    const base = { kind: 'update_dashboard_layout', edit: { action: 'set_sources', cellId } }
    const sources = [{ groupId: 'S1', channels: null }]
    expect(parseGuiMcpCommand({ ...base, edit: { ...base.edit, sources } })).toEqual({ ...base, edit: { ...base.edit, sources } })
    expect(() => parseGuiMcpCommand({ ...base, edit: { ...base.edit, sources: [] } })).toThrow()
    const nine = Array.from({ length: 9 }, (_, i) => ({ groupId: 'S' + i, channels: null }))
    expect(() => parseGuiMcpCommand({ ...base, edit: { ...base.edit, sources: nine } })).toThrow()
  })

  it('keeps the embedded mechanism when an adjacent chart moves onto it', () => {
    let tab = { ...customTab(), kind: 'mechanism' as const, layout: mechanismLayout([undefined, undefined], [], 2) }
    const mechanismId = leaves(tab.layout)[0].id
    tab = { ...tab, ...editDashboard(tab, state, { action: 'add', groupId: 'S1', kind: 'grid' }) }
    const chartId = leaves(tab.layout)[1].id
    const moved = editDashboard(tab, state, { action: 'move', cellId: chartId, targetId: mechanismId, zone: 'center' })
    expect(leaves(moved.layout).map(({ id }) => id)).toEqual([mechanismId, chartId])
    expect(() => editDashboard(tab, state, { action: 'remove', cellId: mechanismId })).toThrow('INVALID_ARGUMENTS')
  })
})

describe('MCP floating widgets', () => {
  it('applies position, size and grid mode through the registered widget and reports its current bounds', () => {
    const area = { clientWidth: 500, clientHeight: 350 }
    const min = { w: 220, h: 150 }
    let rect = { id: 'S1', x: 30, y: 40, w: 250, h: 160 }
    let mode: GuiMcpGridMode = 'single'
    const panels = createGuiPanels((update) => update())
    panels.register({
      id: 'sensor-monitor:mech1:S1', title: 'Sensor', kind: 'overlay', close: vi.fn(),
      getBounds: () => ({ x: rect.x, y: rect.y, width: rect.w, height: rect.h }),
      setBounds: (bounds) => { rect = fitFloatingWidget(rect, bounds, area, min) },
      getGridMode: () => mode,
      setGridMode: (next) => { mode = next }
    })
    expect(panels.updateWidget('sensor-monitor:mech1:S1', { bounds: { x: 250, width: 350, height: 100 }, gridMode: 'grid' }))
      .toEqual({ status: 'updated', panelId: 'sensor-monitor:mech1:S1', bounds: { x: 150, y: 40, width: 350, height: 150 }, gridMode: 'grid' })
    expect(panels.list()[0]).toMatchObject({ gridMode: 'grid', bounds: { x: 150, y: 40, width: 350, height: 150 } })
    expect(rect.id).toBe('S1')
    expect(() => panels.updateWidget('missing', { bounds: { x: 100 } })).toThrow('INVALID_ARGUMENTS')
  })

  it('reports and accepts only the view a sensor window can draw (mixed 값 종류 or one picked channel: 따로)', () => {
    const mixed: SensorGroup = { ...group, kinds: { 0: 'shear', 1: 'temperature' } }
    let rect = { x: 0, y: 0, w: 250, h: 160 }
    let window: { gridMode?: GuiMcpGridMode; channels?: number[] } = {}
    let sensor = mixed
    const panels = createGuiPanels((update) => update())
    panels.register({
      id: 'sensor-monitor:mech1:S1', title: 'Sensor', kind: 'overlay', close: vi.fn(),
      getBounds: () => ({ x: rect.x, y: rect.y, width: rect.w, height: rect.h }),
      setBounds: (bounds) => { rect = { ...rect, ...bounds } },
      getGridMode: () => windowGridMode(sensor, window, () => {}).getGridMode(),
      setGridMode: (mode) => windowGridMode(sensor, window, (next) => { window = { ...window, gridMode: next } }).setGridMode(mode)
    })
    expect(panels.list()[0]).toMatchObject({ gridMode: 'grid' })
    // Refused before the bounds move.
    expect(() => panels.updateWidget('sensor-monitor:mech1:S1', { bounds: { x: 50 }, gridMode: 'single' })).toThrow('INVALID_ARGUMENTS')
    expect(rect.x).toBe(0)
    sensor = group
    expect(panels.updateWidget('sensor-monitor:mech1:S1', { gridMode: 'single' })).toMatchObject({ gridMode: 'single' })
    window = { ...window, channels: [1] }
    expect(panels.list()[0]).toMatchObject({ gridMode: 'grid' })
    expect(() => panels.updateWidget('sensor-monitor:mech1:S1', { gridMode: 'single' })).toThrow('INVALID_ARGUMENTS')
  })

  it('requires a supported operation before accepting the relay command', () => {
    const base = { kind: 'update_floating_widget', panelId: 'sensor-monitor:mech1:S1' }
    expect(() => parseGuiMcpCommand(base)).toThrow('Provide bounds or a sensor grid mode')
    expect(() => parseGuiMcpCommand({ ...base, bounds: {} })).toThrow('Provide at least one coordinate or dimension')
    expect(() => parseGuiMcpCommand({ ...base, bounds: { width: -1 } })).toThrow('bounds.width')
    expect(parseGuiMcpCommand({ ...base, gridMode: 'grid' })).toEqual({ ...base, gridMode: 'grid' })
  })
})
