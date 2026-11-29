import { describe, expect, it } from 'vitest'
import { appReducer, initialState, PRESETS, type Action, type AppState } from './app'
import { addPanels, closeCell, defaultLayout, leaves, mapLeaves, withAddCell, type Layout } from './layout'
import { chartTargets, entityTab, entityTabIds, layoutGroups, moveTab, NONE, refreshTabLayouts, seedReplayTabs, showsDashboard, tabAlive, tabDropIndex, tabGroups, tabLayout, tabLayoutKey, type Tab } from './tabs'

describe('tabDropIndex', () => {
  // Tabs 80, 120 and 60 px wide, side by side.
  const boxes = [{ left: 0, right: 80 }, { left: 80, right: 200 }, { left: 200, right: 260 }]

  it('a tab wider than the last one still reaches either end of the row', () => {
    expect(tabDropIndex(boxes, 0, 180)).toBe(2)
    expect(tabDropIndex(boxes, 2, -200)).toBe(0)
  })

  it('in between, the tab lands by its center', () => {
    expect(tabDropIndex(boxes, 0, 110)).toBe(1)
    expect(tabDropIndex(boxes, 0, 50)).toBe(0)
    expect(tabDropIndex(boxes, 1, 0)).toBe(1)
  })
})

const run = (actions: Action[]): AppState => actions.reduce(appReducer, initialState)
const state = run([
  { type: 'mechanism/add', preset: PRESETS[0] },
  { type: 'collector/request', key: 'mcu0', port: 'COM5', info: '' },
  { type: 'collector/request', key: 'mcu1', port: 'COM6', info: '' },
  { type: 'groups/add', groups: [{ board: 'mcu0', channels: [0, 1, 2, 3], rows: 2, cols: 2, mechanismId: 'mech1', link: 'left_finger' }] },
  { type: 'groups/add', groups: [{ board: 'mcu0', channels: [4], rows: 1, cols: 1, mechanismId: null, link: null }] },
  { type: 'groups/add', groups: [{ board: 'mcu1', channels: [0], rows: 1, cols: 1, mechanismId: null, link: null }] }
])

const mountedState = (): AppState => {
  const mechanism = state.mechanisms[0]
  const group = (id: string, mechanismId: string, channel: number, link: string | null): AppState['groups'][number] => ({
    ...state.groups[0], id, name: id, mechanismId, channels: [channel], kinds: { [channel]: 'shear' }, rows: 1, cols: 1, link,
    mount: link ? { link, face: '+X', position: [0, 0, 0], rotation: [0, 0, 0] } : null
  })
  return {
    ...state,
    mechanisms: [
      { ...mechanism, id: 'arm', model: 'Nova 2', parent: null },
      { ...mechanism, id: 'gripper', parent: { id: 'arm', link: 'link6' } },
      { ...mechanism, id: 'other', parent: null },
      { ...mechanism, id: 'nested', parent: { id: 'gripper', link: 'base_link' } }
    ],
    groups: [group('direct', 'arm', 0, null), group('left', 'gripper', 1, 'left_finger'),
      group('right', 'gripper', 2, 'right_finger'), group('unrelated', 'other', 3, 'left_finger'),
      group('nested-sensor', 'nested', 4, 'palm')]
  }
}

describe('tabs', () => {
  it('lists one tab per mechanism, collector and sensor', () => {
    expect(entityTabIds(state)).toEqual(['mechanism:mech1', 'collector:mcu0', 'collector:mcu1', 'sensor:S1', 'sensor:S2', 'sensor:S3'])
  })

  it('shows assigned sensors on the mechanism, the board own sensors on a collector, one on a sensor tab', () => {
    expect(tabGroups(state, { kind: 'mechanism', refId: 'mech1' })).toEqual(['S1'])
    expect(tabGroups(state, { kind: 'collector', refId: 'mcu0' })).toEqual(['S1', 'S2'])
    expect(tabGroups(state, { kind: 'collector', refId: 'mcu1' })).toEqual(['S3'])
    expect(tabGroups(state, { kind: 'sensor', refId: 'S2' })).toEqual(['S2'])
    // A sensor tab: its main chart (shear 격자) and a graph of its channels.
    const sensorTab = entityTab(state, 'sensor', 'S2')
    expect(leaves(sensorTab.layout).map((c) => `${c.kind}:${c.groupId}`)).toEqual(['grid:S2', 'graph:S2'])
  })

  it('reorders tabs by drag: before or after the target', () => {
    const tabs = ['A', 'B', 'C'].map((id) => ({ ...entityTab(state, 'sensor', 'S1'), id }))
    const order = (list: typeof tabs): string[] => list.map((t) => t.id)
    expect(order(moveTab(tabs, 'C', 'A', false))).toEqual(['C', 'A', 'B'])
    expect(order(moveTab(tabs, 'A', 'B', true))).toEqual(['B', 'A', 'C'])
    expect(order(moveTab(tabs, 'A', 'C', true))).toEqual(['B', 'C', 'A'])
    expect(moveTab(tabs, 'A', 'A', true)).toBe(tabs)
  })

  it('lists what a custom tab can add a chart for: each sensor, each board and each mechanism with their sensors', () => {
    const shown = (layout: Layout): string[] => chartTargets(state, layout).map((t) => `${t.kind}:${t.id}=${t.groupIds.join('.')}${t.shown ? '*' : ''}`)
    expect(shown(defaultLayout([]))).toEqual(['sensor:S1=S1', 'sensor:S2=S2', 'sensor:S3=S3', 'collector:mcu0=S1.S2', 'collector:mcu1=S3', 'mechanism:mech1=S1'])
    // S1 on the tab: the sensor and the mechanism (only S1) are shown, the board mcu0 (S1 and S2) is not yet.
    expect(shown(defaultLayout(['S1']))).toEqual(['sensor:S1=S1*', 'sensor:S2=S2', 'sensor:S3=S3', 'collector:mcu0=S1.S2', 'collector:mcu1=S3', 'mechanism:mech1=S1*'])
    // A 묶음별 graph of S1 and S2 shows both; with its own sensor S1 taken off the list, only S2 is shown.
    const graph = addPanels(defaultLayout([]), 'graph', layoutGroups(state, ['S1', 'S2']))
    expect(shown(graph).slice(0, 4)).toEqual(['sensor:S1=S1*', 'sensor:S2=S2*', 'sensor:S3=S3', 'collector:mcu0=S1.S2*'])
    const onlyS2 = mapLeaves(graph, (c) => (c.graph ? { ...c, graph: { ...c.graph, items: ['S2'] } } : c))
    expect(shown(onlyS2).slice(0, 4)).toEqual(['sensor:S1=S1', 'sensor:S2=S2*', 'sensor:S3=S3', 'collector:mcu0=S1.S2'])
    // Another form keeps the graph's lines for a way back, but shows what it draws: its own sensor and the added ones.
    const heatmap = mapLeaves(graph, (c) => (c.graph ? { ...c, kind: 'heatmap', graph: { ...c.graph, items: ['S2'] }, more: [{ groupId: 'S3' }] } : c))
    expect(shown(heatmap).slice(0, 3)).toEqual(['sensor:S1=S1*', 'sensor:S2=S2', 'sensor:S3=S3*'])
    // A board or mechanism without sensors has none to add.
    const empty = run([{ type: 'mechanism/add', preset: PRESETS[0] }, { type: 'collector/request', key: 'mcu0', port: 'COM5', info: '' }])
    expect(chartTargets(empty, defaultLayout([])).map((t) => `${t.kind}:${t.groupIds.length}`)).toEqual(['collector:0', 'mechanism:0'])
  })

  it('adds the picked chart for each sensor of a board, two per row on a blank tab, or one graph per sensor kind', () => {
    const cells = (layout: Layout): string[][] => layout.map((r) => leaves([r]).map((c) => (c.kind === 'empty' ? '_' : `${c.kind}:${c.groupId}${c.graph ? `[${c.graph.items.join(',')}]` : ''}`)))
    const board = layoutGroups(state, ['S1', 'S2', 'S3'])
    expect(cells(addPanels(defaultLayout([]), 'heatmap', board))).toEqual([['heatmap:S1', 'heatmap:S2'], ['heatmap:S3']])
    expect(cells(addPanels(defaultLayout([]), 'graph', board))).toEqual([['graph:S1[S1,S2,S3]']])
    // A tab with charts: they go below, two per row; one sensor fills like a single panel.
    expect(cells(addPanels(defaultLayout(['S1']), 'bar', board))).toEqual([['grid:S1'], ['bar:S1', 'bar:S2'], ['bar:S3']])
    expect(cells(addPanels(defaultLayout(['S1']), 'value', layoutGroups(state, ['S2'])))).toEqual([['grid:S1'], ['value:S2']])
  })

  it('keeps a [+] cell at the bottom of a custom tab after an add, and × on it removes it until the next add', () => {
    const cells = (layout: Layout): string[][] => layout.map((r) => leaves([r]).map((c) => (c.kind === 'empty' ? '_' : `${c.kind}:${c.groupId}`)))
    const board = layoutGroups(state, ['S1', 'S2'])
    const added = withAddCell(addPanels(defaultLayout([]), 'grid', board))
    expect(cells(added)).toEqual([['grid:S1', 'grid:S2'], ['_']])
    // Already one there: no second one.
    expect(withAddCell(added)).toBe(added)
    const closed = closeCell(added, leaves([added[1]])[0].id)
    expect(cells(closed)).toEqual([['grid:S1', 'grid:S2']])
    // The next add brings it back below the new chart.
    expect(cells(withAddCell(addPanels(closed, 'value', layoutGroups(state, ['S3']))))).toEqual([['grid:S1', 'grid:S2'], ['value:S3'], ['_']])
  })

  it('opens mechanism tabs in the mechanism view and closes tabs whose entity is gone', () => {
    const mechTab = entityTab(state, 'mechanism', 'mech1')
    expect(showsDashboard(mechTab)).toBe(false)
    expect(showsDashboard({ ...mechTab, view: 'dashboard' })).toBe(true)
    const removed = appReducer(state, { type: 'mechanism/remove', id: 'mech1' })
    expect(tabAlive(removed, mechTab)).toBe(false)
    expect(tabAlive(removed, entityTab(state, 'sensor', 'S1'))).toBe(true)
  })

  it('keeps the compatible live mechanism and custom layout when replay starts', () => {
    const mechanism = entityTab(state, 'mechanism', 'mech1')
    const custom: Tab = { id: 'custom1', kind: 'custom', refId: null, name: '사용자 배치', layout: defaultLayout(['S1']), auto: false, view: 'dashboard' }
    const absent = entityTab(state, 'collector', 'mcu1')
    const snapshot = { ...state, collectors: state.collectors.slice(0, 1), groups: state.groups.filter((group) => group.board === 'mcu0') }
    const liveTabs = [mechanism, absent, custom]
    const replay = seedReplayTabs(snapshot, liveTabs, mechanism.id)
    expect(replay.tabs.map((tab) => tab.id)).toEqual([mechanism.id, custom.id])
    expect(replay.active).toBe(mechanism.id)
    expect(replay.tabs[1].layout).toBe(custom.layout)
    expect(seedReplayTabs(snapshot, liveTabs, absent.id).active).toBe(custom.id)
    replay.tabs.reverse()
    expect(liveTabs.map((tab) => tab.id)).toEqual([mechanism.id, absent.id, custom.id])
  })

  it('activates a recorded entity when no live tab exists in the recording', () => {
    const absent = entityTab(state, 'collector', 'mcu1')
    const snapshot = { ...state, collectors: state.collectors.slice(0, 1), groups: state.groups.filter((group) => group.board === 'mcu0') }
    const replay = seedReplayTabs(snapshot, [absent], absent.id)
    expect(replay.tabs.map((tab) => tab.id)).toEqual(['sensor:S2'])
    expect(replay.active).toBe('sensor:S2')
    expect(seedReplayTabs(initialState, [absent], absent.id)).toEqual({ tabs: [], active: NONE })
  })

  it('opens the recorded parent dashboard with the mounted gripper and its sensor charts', () => {
    const configured = mountedState()
    const snapshot = { ...configured, mechanisms: configured.mechanisms.map((mechanism) =>
      mechanism.id === 'gripper' ? { ...mechanism, feedbackSource: 'gripper:ag95' } : mechanism) }
    const board = entityTab(snapshot, 'collector', 'mcu0')
    const replay = seedReplayTabs(snapshot, [board], board.id, ['gripper:ag95'])
    expect(replay.active).toBe('mechanism:arm')
    const selected = replay.tabs.find((tab) => tab.id === replay.active)!
    expect(selected.view).toBe('dashboard')
    expect(tabGroups(snapshot, selected)).toContain('left')
    expect(board.view).toBe('mechanism')
  })

  it('opens recorded correction on the parent dashboard without changing live graph settings', () => {
    const configured = mountedState()
    const snapshot = { ...configured, mechanisms: configured.mechanisms.map((mechanism) =>
      mechanism.id === 'gripper' ? { ...mechanism, feedbackSource: 'gripper:ag95' } : mechanism) }
    const arm = entityTab(snapshot, 'mechanism', 'arm')
    const replay = seedReplayTabs(snapshot, [arm], arm.id, [], ['ag95'])
    expect(replay.active).toBe(arm.id)
    expect(replay.tabs[0].gripperGraph).toEqual({ visible: true })
    expect(arm.gripperGraph).toBeUndefined()
    const hidden = { ...arm, gripperGraph: { visible: false } }
    expect(seedReplayTabs(snapshot, [hidden], arm.id, [], ['ag95']).tabs[0].gripperGraph).toEqual(hidden.gripperGraph)
  })

  it('includes mounted descendants in the parent dashboard and fullscreen default, excluding other mechanisms', () => {
    const mounted = mountedState()
    expect(tabGroups(mounted, { kind: 'mechanism', refId: 'arm' })).toEqual(['direct', 'left', 'right', 'nested-sensor'])
    const layout = tabLayout(mounted, { kind: 'mechanism', refId: 'arm' })
    expect(leaves([layout[0]]).map((cell) => `${cell.kind}:${cell.groupId}`)).toEqual(['grid:left', 'mechanism:null', 'grid:right'])
    expect(new Set(leaves(layout).flatMap((cell) => cell.groupId ? [cell.groupId] : []))).toEqual(new Set(['direct', 'left', 'right', 'nested-sensor']))
    expect(leaves(layout).find((cell) => cell.kind === 'graph')?.graph?.items).toEqual(['left', 'right', 'direct', 'nested-sensor'])
    expect(chartTargets(mounted, layout).find((target) => target.kind === 'mechanism' && target.id === 'arm')).toMatchObject({
      groupIds: ['direct', 'left', 'right', 'nested-sensor'], shown: true
    })
  })

  it('terminates on cyclic parent references and never includes an unrelated cycle', () => {
    const mounted = mountedState()
    mounted.mechanisms = mounted.mechanisms.map((mechanism) => mechanism.id === 'arm'
      ? { ...mechanism, parent: { id: 'nested', link: 'loop' } }
      : mechanism.id === 'other' ? { ...mechanism, parent: { id: 'other', link: 'loop' } } : mechanism)
    expect(tabGroups(mounted, { kind: 'mechanism', refId: 'arm' })).toEqual(['direct', 'left', 'right', 'nested-sensor'])
    expect(tabGroups(mounted, { kind: 'mechanism', refId: 'other' })).toEqual(['unrelated'])
  })

  it('refreshes automatic layouts after mounting while preserving the exact user-edited layout', () => {
    const mounted = mountedState()
    const detached = { ...mounted, mechanisms: mounted.mechanisms.map((mechanism) => mechanism.id === 'gripper' ? { ...mechanism, parent: null } : mechanism) }
    const auto = entityTab(detached, 'mechanism', 'arm')
    const edited = { ...auto, auto: false, layout: defaultLayout(['direct']) }
    expect(tabLayoutKey(mounted)).not.toBe(tabLayoutKey(detached))
    const unplaced = { ...mounted, groups: mounted.groups.map((group) => group.id === 'left' ? { ...group, mount: null } : group) }
    expect(tabLayoutKey(mounted)).not.toBe(tabLayoutKey(unplaced))
    expect(tabLayoutKey({ ...mounted, values: { mcu0: { 0: { dx: 99, dy: 42 } } } })).toBe(tabLayoutKey(mounted))
    const refreshed = refreshTabLayouts(mounted, [auto])[0]
    expect(leaves(refreshed.layout).some((cell) => cell.groupId === 'left')).toBe(true)
    const kept = refreshTabLayouts(mounted, [edited])[0]
    expect(kept).toBe(edited)
    expect(kept.layout).toBe(edited.layout)
  })
})
