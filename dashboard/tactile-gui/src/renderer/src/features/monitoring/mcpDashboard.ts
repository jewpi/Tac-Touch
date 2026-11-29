import type { GuiMcpDashboardEdit } from '../../../../shared/mcpGui.mjs'
import { GuiMcpError } from '../../../../shared/mcpGuiError.mjs'
import { SENSOR_KINDS, type AppState } from '../../state/app'
import {
  addPanel, cellSources, closeCell, fillCell, isSplit, leaves, moveCell, moveToEnd, resizeRow, resizeSplit,
  setGraph, setGridMode, setSources, splitDown, splitRight, viewOf, withAddCell, type Cell, type ChartSource, type Node, type Split
} from '../../state/layout'
import { cellGroup, changeForm, showsDashboard, tabLayout, type Tab } from '../../state/tabs'
import { defaultGraph, graphBy, graphItems, shownChannels, switchGraphBy, togetherBlocked } from './SensorPane'
import { emptyGripperHistory, isGripperTraceFresh, selectGripperKey, type GripperHistory } from './gripperCorrection'
import { recordedGripperDeviceKeys, selectRecordedGripperKey } from './recordedGripperHistory'

type Sources = Pick<AppState, 'groups' | 'collectors' | 'mechanisms'>

/** The registered groups a per-channel chart draws (its own first) and their shown channels, as the pane resolves them. */
const chartSources = (state: Pick<AppState, 'groups'>, cell: Cell) =>
  cellSources(cell).flatMap((s) => {
    const group = state.groups.find((g) => g.id === s.groupId)
    return group ? [{ group, shown: shownChannels(group, s.channels) }] : []
  })

/** Back to the saved form: all of a group's channels are saved as none. */
const saved = ({ group, shown }: ReturnType<typeof chartSources>[number]): ChartSource =>
  ({ groupId: group.id, ...(shown.length < group.channels.length && { channels: shown }) })

export function describeDashboard(tab: Tab, state: Sources, replaying: boolean, history?: GripperHistory, replayHistory?: GripperHistory) {
  const grippers = (replaying ? replayHistory : history) ?? emptyGripperHistory()
  const mechanism = state.mechanisms.find((m) => m.id === tab.refId)
  const preferred = mechanism?.feedbackSource?.replace(/^gripper:/, '') ?? mechanism?.name
  const selectKey = replaying ? selectRecordedGripperKey : selectGripperKey
  const deviceKey = selectKey(grippers, tab.gripperGraph?.deviceKey, preferred)
  const trace = Object.hasOwn(grippers.devices, deviceKey) ? grippers.devices[deviceKey] : undefined
  const seriesFresh = isGripperTraceFresh(grippers, deviceKey)
  const describeNode = (node: Node): Node => {
    if (isSplit(node)) return { ...node, children: node.children.map(describeNode) }
    const { graph, gridMode: _mode, channels, more, ...cell } = node
    const group = cellGroup(state, node)
    if (!group && cell.kind !== 'mechanism') return { ...cell, kind: 'empty', groupId: null }
    if (!group || cell.kind === 'mechanism' || cell.kind === 'empty') return cell
    // Every chart reports its 따로(grid)/한번에(single) view; a graph's comes from its `by`.
    if (cell.kind === 'graph') {
      const selection = graph ?? defaultGraph(group)
      return { ...cell, groupId: group.id, graph: selection, gridMode: viewOf({ kind: 'graph', graph: selection }) }
    }
    // The view the pane shows: 따로 when 한번에 can't apply (one channel, mixed 값 종류), whatever was saved.
    const sources = chartSources(state, node)
    const [first] = sources
    return {
      ...cell,
      groupId: first.group.id,
      gridMode: togetherBlocked(sources) ? 'grid' : viewOf(node),
      ...(channels && first.group.id === cell.groupId && { channels: first.shown }),
      // Charts drawing more groups (D23) list all of them, the cell's own first; channels null = all.
      ...(more && { sources: sources.map(({ group, shown }) => ({ groupId: group.id, channels: shown.length < group.channels.length ? shown : null })) })
    }
  }
  return {
    tabId: tab.id,
    view: showsDashboard(tab) ? 'dashboard' : 'mechanism',
    mode: replaying ? 'replay' : 'live',
    auto: tab.auto,
    ...(tab.kind === 'mechanism' && { gripperGraph: {
      visible: tab.gripperGraph?.visible === true,
      deviceKey: deviceKey || null,
      source: 'command_target', unit: 'device_units',
      availableDeviceKeys: replaying ? recordedGripperDeviceKeys(grippers) : Object.keys(grippers.devices),
      seriesFresh,
      series: !trace ? null : seriesFresh ? trace : { ...trace, observed: null, force: null, active: false, fault: null },
      ...(replaying && { atUs: grippers.frozenAtUs ?? null, segments: grippers.segments[deviceKey] ?? [] }),
    } }),
    rows: tab.layout.map((row) => ({ ...row, node: describeNode(row.node) })),
    groups: state.groups.map(({ id, name, board, channels }) => ({ id, name, board, channels })),
    graphSources: SENSOR_KINDS.map(({ id: kind }) => ({
      kind,
      channel: graphItems(state, 'channel', kind),
      group: graphItems(state, 'group', kind),
      board: graphItems(state, 'board', kind)
    }))
  }
}

const invalid = (message: string): never => { throw new GuiMcpError('INVALID_ARGUMENTS', message) }

function findSplit(node: Node, id: string): Split | undefined {
  if (!isSplit(node)) return
  if (node.id === id) return node
  for (const child of node.children) {
    const match = findSplit(child, id)
    if (match) return match
  }
}

export function editDashboard(tab: Tab, state: AppState, edit: GuiMcpDashboardEdit): Pick<Tab, 'layout' | 'auto'> & Pick<Partial<Tab>, 'gripperGraph'> {
  const { layout } = tab
  const findCell = (id: string): Cell =>
    leaves(layout).find((cell) => cell.id === id) ?? invalid('get_dashboard_layout에서 현재 칸 ID를 확인하세요.')
  const findChart = (id: string): Cell => {
    const cell = findCell(id)
    if (cell.kind === 'empty' || cell.kind === 'mechanism' || !cellGroup(state, cell)) {
      invalid('등록된 센서 그룹이 있는 차트 칸을 지정하세요.')
    }
    return cell
  }
  const edited = (next: Tab['layout']): Pick<Tab, 'layout' | 'auto'> =>
    ({ layout: next, auto: next === layout && tab.auto })
  switch (edit.action) {
    case 'set_gripper_graph': {
      if (tab.kind !== 'mechanism') invalid('그리퍼 보정 그래프는 기구 대시보드에서 표시합니다.')
      const deviceKey = edit.deviceKey === undefined ? tab.gripperGraph?.deviceKey : edit.deviceKey ?? undefined
      return { layout, auto: tab.auto, gripperGraph: { visible: edit.visible, ...(deviceKey && { deviceKey }) } }
    }
    case 'add': {
      if (!state.groups.some((group) => group.id === edit.groupId)) invalid('등록된 센서 그룹 ID를 지정하세요.')
      const cell = edit.cellId ? findCell(edit.cellId) : undefined
      if (cell && cell.kind !== 'empty' &&
          (cell.kind === 'mechanism' || cellGroup(state, cell))) {
        invalid('차트를 추가할 빈 칸을 지정하세요.')
      }
      const added = cell ? fillCell(layout, cell.id, edit.kind, edit.groupId) : addPanel(layout, edit.kind, edit.groupId)
      return edited(tab.kind === 'custom' ? withAddCell(added) : added)
    }
    case 'set_kind': {
      const cell = findCell(edit.cellId)
      const group = cellGroup(state, cell)
      if (cell.kind === 'mechanism' || !group) return invalid('등록된 센서 그룹이 있는 칸을 지정하세요.')
      if (cell.kind === edit.kind) return edited(layout)
      const filled = changeForm(state, layout, cell, edit.kind)
      return edited(tab.kind === 'custom' && cell.kind === 'empty' ? withAddCell(filled) : filled)
    }
    case 'set_grid_mode': {
      const cell = findChart(edit.cellId)
      const group = cellGroup(state, cell)!
      if (cell.kind === 'graph') {
        // A graph's view is its `by`; changing it keeps the chosen sensors as channels or groups (as the GUI toggle does).
        const selection = cell.graph ?? defaultGraph(group)
        const by = graphBy(selection, edit.mode)
        return by === selection.by ? edited(layout) : edited(setGraph(layout, cell.id, { ...selection, by, items: switchGraphBy(state.groups, group, selection, by) }))
      }
      const blocked = togetherBlocked(chartSources(state, cell))
      if (blocked && edit.mode === 'single') invalid(`${blocked}. 보이는 채널은 set_channels·set_sources로 바꿉니다.`)
      return { layout: setGridMode(layout, cell.id, edit.mode), auto: tab.auto }
    }
    case 'set_channels': {
      // The cell's own (first) group only; added groups stay as they are.
      const cell = findChart(edit.cellId)
      if (cell.kind === 'graph') invalid('그래프 칸의 선은 set_graph로 고르세요.')
      const [first, ...more] = chartSources(state, cell)
      const { group } = first
      const { channels } = edit
      if (channels && (channels.some((id) => !group.channels.includes(id)) || new Set(channels).size !== channels.length)) {
        invalid('get_dashboard_layout의 groups[].channels에서 이 칸 센서 그룹의 서로 다른 채널을 지정하세요.')
      }
      const shown = channels ? group.channels.filter((id) => channels.includes(id)) : group.channels
      return edited(setSources(layout, cell.id, [saved({ group, shown }), ...more.map(saved)]))
    }
    case 'set_sources': {
      const cell = findChart(edit.cellId)
      if (cell.kind === 'graph') invalid('그래프 칸의 선은 set_graph로 고르세요.')
      const ids = edit.sources.map((s) => s.groupId)
      if (new Set(ids).size !== ids.length) invalid('sources에 같은 센서 그룹을 두 번 넣을 수 없습니다.')
      const next = edit.sources.map(({ groupId, channels }) => {
        const group = state.groups.find((g) => g.id === groupId) ?? invalid('get_dashboard_layout의 groups[].id에서 등록된 센서 그룹을 지정하세요.')
        if (channels && (channels.some((id) => !group.channels.includes(id)) || new Set(channels).size !== channels.length)) {
          invalid(`get_dashboard_layout의 groups[].channels에서 ${groupId} 그룹의 서로 다른 채널을 지정하세요.`)
        }
        return saved({ group, shown: channels ? group.channels.filter((id) => channels.includes(id)) : group.channels })
      })
      return edited(setSources(layout, cell.id, next))
    }
    case 'set_graph': {
      const cell = findChart(edit.cellId)
      if (cell.kind !== 'graph') invalid('그래프 차트 칸을 지정하세요.')
      const { by, kind, items } = edit
      const available = new Set(graphItems(state, by, kind).map(({ key }) => key))
      const selected = items.filter((key): key is string => key !== null)
      if (!available.size || selected.some((key) => !available.has(key)) || new Set(selected).size !== selected.length) {
        invalid('get_dashboard_layout에서 이 센서 종류와 기준에 맞는 서로 다른 그래프 소스 ID를 확인하세요.')
      }
      return edited(setGraph(layout, cell.id, { by, kind, items }))
    }
    case 'move':
      findChart(edit.cellId)
      findCell(edit.targetId)
      return edited(moveCell(layout, edit.cellId, edit.targetId, edit.zone))
    case 'move_to_end':
      findChart(edit.cellId)
      return edited(moveToEnd(layout, edit.cellId))
    case 'split':
      findCell(edit.cellId)
      return edited(edit.direction === 'right' ? splitRight(layout, edit.cellId) : splitDown(layout, edit.cellId))
    case 'resize_row':
      if (!layout.some((row) => row.id === edit.rowId)) invalid('get_dashboard_layout에서 현재 행 ID를 확인하세요.')
      return edited(resizeRow(layout, edit.rowId, edit.height))
    case 'resize_split': {
      const divider = layout.map(({ node }) => findSplit(node, edit.splitId)).find(Boolean)
      if (!divider || edit.index >= divider.children.length - 1) invalid('get_dashboard_layout에서 분할 ID와 인접한 두 칸의 인덱스를 확인하세요.')
      return edited(resizeSplit(layout, edit.splitId, edit.index, edit.share))
    }
    case 'remove':
      if (findCell(edit.cellId).kind === 'mechanism') invalid('기구 대시보드의 기본 3D 모델 칸은 제거할 수 없습니다.')
      return edited(closeCell(layout, edit.cellId))
    case 'reset':
      return { layout: tabLayout(state, tab), auto: true }
  }
}
