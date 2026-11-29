import type { GuiMcpGridMode } from '../../../shared/mcpGui.mjs'
import type { SensorKind } from './app'
// Dashboard panel layout (wireframe 3-3 기본 ㅗ 배치·분할선, 3-6~3-8 분할·새 칸에서 차트 형태 선택).
// Rows stacked down the board (px height each; the board scrolls), each holding a split tree: a split lays its children
// side by side ('row') or top to bottom ('column') by relative weight. Every split or edge drop wraps the target pane in
// a new split with the added pane, so panes split from one cell stay a group: a splitter moves only its two neighbours,
// and whatever is inside each keeps its ratios.

/** Chart forms: shear vectors (방향 격자; id 'grid' kept for saved layouts and MCP), |v| over time (그래프), pressure map (히트맵), force bars (막대), values (수치). */
export type PanelKind = 'grid' | 'graph' | 'heatmap' | 'bar' | 'value'

export const PANEL_LABEL: Record<PanelKind, string> = { grid: '방향 격자', graph: '그래프', heatmap: '히트맵', bar: '막대', value: '수치' }

/** Each sensor kind's main chart in a default layout. */
export const MAIN_PANEL: Record<SensorKind, PanelKind> = { shear: 'grid', pressure: 'heatmap', force: 'bar', vibration: 'graph', temperature: 'value' }

/**
 * What a graph panel draws: one line per sensor channel ('<board>:<channel_id>'), sensor group or board, up to 8.
 * A line's slot (its color) stays when others are removed: removed lines leave null.
 */
export interface GraphSelection {
  by: 'channel' | 'group' | 'board'
  /** One sensor kind per graph: only channels of this kind are drawn (and averaged for groups and boards). */
  kind: SensorKind
  items: (string | null)[]
}

/** A pane: a leaf of the split tree. */
export interface Cell {
  id: string
  /** 'mechanism': the tab's mechanism in 3D (mechanism tabs only), no sensor of its own. */
  kind: PanelKind | 'empty' | 'mechanism'
  groupId: string | null
  /** Share of its parent split (ignored for a row's root). */
  weight: number
  /** Graph panels only; without it the graph shows its own sensor group. */
  graph?: GraphSelection
  /** 따로 보기 ('grid') or 한번에 보기 ('single'); without it the form's default (VIEW_DEFAULT). Not stored for graphs: their `graph.by` is the view. */
  gridMode?: GuiMcpGridMode
  /** Channels of the cell's sensor group to show (not graphs); without it all of them. */
  channels?: number[]
  /** More sensor groups in the same chart after the cell's own (not graphs: their lines are `graph.items`). */
  more?: ChartSource[]
}

/** A sensor group drawn in a per-channel chart and its shown channels (without them all of them). */
export interface ChartSource {
  groupId: string
  channels?: number[]
}

/** The groups a per-channel chart draws, its own first; older cells (without `more`) draw their own group only. */
export const cellSources = (cell: Pick<Cell, 'groupId' | 'channels' | 'more'>): ChartSource[] =>
  cell.groupId ? [{ groupId: cell.groupId, ...(cell.channels && { channels: cell.channels }) }, ...(cell.more ?? [])] : []

/**
 * Default view of each chart form, so saved cells without `gridMode` look as before: 방향 격자 starts as one Σ 합성
 * cell, the magnitude charts per channel. A graph's view is its `by` (channel = 따로, group·board = 한번에).
 */
export const VIEW_DEFAULT: Record<Exclude<PanelKind, 'graph'>, GuiMcpGridMode> = { grid: 'single', heatmap: 'grid', bar: 'grid', value: 'grid' }

/** A chart cell's 따로/한번에 view. */
export const viewOf = (cell: Pick<Cell, 'kind' | 'gridMode' | 'graph'>): GuiMcpGridMode =>
  cell.kind === 'graph' ? (!cell.graph || cell.graph.by === 'channel' ? 'grid' : 'single')
    : cell.gridMode ?? (cell.kind === 'empty' || cell.kind === 'mechanism' ? 'grid' : VIEW_DEFAULT[cell.kind])

/** Children side by side ('row') or top to bottom ('column'), each taking its weight's share. */
export interface Split {
  id: string
  dir: 'row' | 'column'
  weight: number
  children: Node[]
}

export type Node = Cell | Split

export const isSplit = (node: Node): node is Split => 'children' in node

export interface Row {
  id: string
  height: number
  node: Node
}

export type Layout = Row[]

export const ROW_HEIGHT = 300
export const MIN_ROW_HEIGHT = 160
export const MAX_ROW_HEIGHT = 900
/** Smallest share of a neighbouring pair a pane may shrink to while dragging. */
export const MIN_SHARE = 0.15

// The time prefix keeps ids unique when this module reloads (dev HMR restarts `seq` while layouts live on in state).
const run = Date.now().toString(36)
let seq = 0
const newId = (prefix: string): string => `${prefix}${run}-${++seq}`
const empty = (weight = 1): Cell => ({ id: newId('cell'), kind: 'empty', groupId: null, weight })
// 'empty' with a sensor: a dropped sensor whose chart form is still to be chosen.
const panel = (kind: Cell['kind'], groupId: string, graph?: GraphSelection): Cell => ({ id: newId('cell'), kind, groupId, weight: 1, ...(graph ? { graph } : {}) })
const split = (dir: Split['dir'], children: Node[], weight = 1): Split => ({ id: newId('split'), dir, weight, children })
/** A row of panes side by side (a single pane is the row's root itself). */
const row = (nodes: Node[], height = ROW_HEIGHT): Row => ({ id: newId('row'), height, node: nodes.length === 1 ? { ...nodes[0], weight: 1 } : split('row', nodes) })

const clamp = (value: number, min: number, max: number): number => Math.min(max, Math.max(min, value))

const leavesOf = (node: Node): Cell[] => (isSplit(node) ? node.children.flatMap(leavesOf) : [node])

/** Every pane of a layout, in reading order. */
export const leaves = (layout: Layout): Cell[] => layout.flatMap((r) => leavesOf(r.node))

const find = (layout: Layout, id: string): Cell | undefined => leaves(layout).find((cell) => cell.id === id)

/** Replace pane `id` by what `fn` returns; null removes it, and a split left with one child gives way to that child. */
function replace(node: Node, id: string, fn: (cell: Cell) => Node | null): Node | null {
  if (!isSplit(node)) return node.id === id ? fn(node) : node
  const children = node.children.map((child) => replace(child, id, fn)).filter((child): child is Node => child !== null)
  if (!children.length) return null
  if (children.length === 1) return { ...children[0], weight: node.weight }
  return { ...node, children }
}

/** Apply `fn` to pane `id`; rows left empty are dropped, and an empty board keeps one empty pane. */
function edit(layout: Layout, id: string, fn: (cell: Cell) => Node | null): Layout {
  const rows = layout.flatMap((r) => {
    const node = replace(r.node, id, fn)
    return node ? [{ ...r, node }] : []
  })
  return rows.length ? rows : [row([empty()])]
}

export const mapLeaves = (layout: Layout, fn: (cell: Cell) => Cell): Layout => {
  const go = (node: Node): Node => (isSplit(node) ? { ...node, children: node.children.map(go) } : fn(node))
  return layout.map((r) => ({ ...r, node: go(r.node) }))
}

/** `target` and `added` in a new split taking the target's place: left/right ('row') or above/below ('column'), half each. */
function beside(target: Cell, dir: Split['dir'], before: boolean, added: Node): Split {
  const pair = [{ ...target, weight: 1 }, { ...added, weight: 1 }]
  return split(dir, before ? pair.reverse() : pair, target.weight)
}

/** Panes for dropped sensors: one pane, or several side by side. */
const group = (kind: Cell['kind'], groupIds: string[], graph?: GraphSelection): Node =>
  groupIds.length === 1 ? panel(kind, groupIds[0], graph) : split('row', groupIds.map((id) => panel(kind, id, graph)))

/** Index of the row whose root is pane `id` (the pane has its row to itself), or -1. */
const soleIn = (layout: Layout, id: string): number => layout.findIndex((r) => !isSplit(r.node) && r.node.id === id)

/** Panels two per row; `graph` goes with a moved graph pane. */
function panelRows(kind: Cell['kind'], groupIds: string[], height = ROW_HEIGHT, graph?: GraphSelection): Row[] {
  const rows: Row[] = []
  for (let i = 0; i < groupIds.length; i += 2) rows.push(row(groupIds.slice(i, i + 2).map((id) => panel(kind, id, graph)), height))
  return rows
}

/** ㅗ default: the first two sensor panes side by side, the rest below two per row. */
export function defaultLayout(groupIds: string[]): Layout {
  return groupIds.length ? panelRows('grid', groupIds) : [row([empty()])]
}

/** A sensor group as a default layout sees it: its kind and its channels as graph keys ('<board>:<channel_id>'). */
export interface LayoutGroup {
  id: string
  kind: SensorKind
  channelKeys: string[]
}

export const GRAPH_MAX = 8
/** Sensor groups in one per-channel chart, like the graph's lines (8 groups × 64 channels at most). */
export const SOURCE_MAX = GRAPH_MAX

/** A group's main chart; vibration's is a graph of its channels. */
const mainCell = (g: LayoutGroup): Cell =>
  MAIN_PANEL[g.kind] === 'graph' ? panel('graph', g.id, { by: 'channel', kind: g.kind, items: g.channelKeys.slice(0, GRAPH_MAX) }) : panel(MAIN_PANEL[g.kind], g.id)

/**
 * Default dashboard of a tab by what it shows: one sensor → its main chart and a graph of its channels side by side;
 * several (a board, a 2-finger gripper with 2 per row, a 5-finger hand with 4 per row) → their main charts in rows,
 * then one graph per sensor kind comparing the sensors of that kind.
 */
export function presetLayout(groups: LayoutGroup[], perRow: number): Layout {
  if (!groups.length) return [row([empty()])]
  if (groups.length === 1) {
    const [g] = groups
    const main = mainCell(g)
    return [row(main.kind === 'graph' ? [main] : [main, panel('graph', g.id, { by: 'channel', kind: g.kind, items: g.channelKeys.slice(0, GRAPH_MAX) })])]
  }
  return [...mainRows(groups, perRow), graphRow(groups)]
}

const mainRows = (groups: LayoutGroup[], perRow: number): Row[] => {
  const rows: Row[] = []
  for (let i = 0; i < groups.length; i += perRow) rows.push(row(groups.slice(i, i + perRow).map(mainCell)))
  return rows
}

/** One graph per sensor kind, comparing the sensors of that kind. */
const graphRow = (groups: LayoutGroup[]): Row =>
  row(
    [...new Set(groups.map((g) => g.kind))].map((kind) => {
      const same = groups.filter((g) => g.kind === kind).slice(0, GRAPH_MAX)
      return panel('graph', same[0].id, { by: 'group', kind, items: same.map((g) => g.id) })
    })
  )

/** Mechanism dashboard rows: the sensors and the 3D model above, the comparing graphs below (about 1.6 : 1). */
export const MECHANISM_ROW_HEIGHT = 440
export const MECHANISM_GRAPH_HEIGHT = 280

/**
 * Default dashboard of a mechanism with a 3D model, laid out like 전체 화면: the left and right finger sensors either
 * side of the mechanism, any other sensors' main charts below, then the comparing graphs. Cells still resize, split,
 * close and take dropped sensors like any other layout.
 */
export function mechanismLayout(sides: [LayoutGroup | undefined, LayoutGroup | undefined], rest: LayoutGroup[], perRow: number): Layout {
  const [left, right] = sides
  // The model a little wider than each sensor (1 : 1.4 : 1), so the sensors stay readable and the model is not lost in the middle.
  const mechanism: Cell = { id: newId('cell'), kind: 'mechanism', groupId: null, weight: left || right ? 1.4 : 1 }
  const top = row([...(left ? [mainCell(left)] : []), mechanism, ...(right ? [mainCell(right)] : [])], MECHANISM_ROW_HEIGHT)
  const all = [left, right, ...rest].filter((g): g is LayoutGroup => Boolean(g))
  return all.length ? [top, ...mainRows(rest, perRow), { ...graphRow(all), height: MECHANISM_GRAPH_HEIGHT }] : [top]
}

/** New empty pane to the right, the two sharing the pane's width. */
export function splitRight(layout: Layout, cellId: string): Layout {
  return edit(layout, cellId, (cell) => beside(cell, 'row', false, empty()))
}

/** New empty pane below, the two sharing the pane's height. */
export function splitDown(layout: Layout, cellId: string): Layout {
  return stack(layout, cellId, false, empty())
}

/**
 * `added` above or below pane `cellId` in a new split. A pane alone in its row also doubles the row's height (up to
 * MAX_ROW_HEIGHT) so both keep a usable height; the row splitter then resizes the pair together.
 */
function stack(layout: Layout, cellId: string, above: boolean, added: Node): Layout {
  const at = soleIn(layout, cellId)
  const grown = at < 0 ? layout : layout.map((r, i) => (i === at ? { ...r, height: Math.min(MAX_ROW_HEIGHT, r.height * 2) } : r))
  return edit(grown, cellId, (cell) => beside(cell, 'column', above, added))
}

/** Remove a pane; its siblings take its place (a split left with one child gives way to it). */
export function closeCell(layout: Layout, cellId: string): Layout {
  return edit(layout, cellId, () => null)
}

/** Add a line in the first free slot, or remove one leaving its slot empty (trailing empty slots are dropped). */
export function toggleGraphItem(items: (string | null)[], key: string): (string | null)[] {
  const slots = [...items]
  const at = slots.indexOf(key)
  if (at >= 0) slots[at] = null
  else if (slots.includes(null)) slots[slots.indexOf(null)] = key
  else slots.push(key)
  while (slots.length && slots.at(-1) === null) slots.pop()
  return slots
}

/** A graph panel's choice of lines. */
export function setGraph(layout: Layout, cellId: string, graph: GraphSelection): Layout {
  return mapLeaves(layout, (cell) => (cell.id === cellId ? { ...cell, graph } : cell))
}

export function setGridMode(layout: Layout, cellId: string, gridMode: GuiMcpGridMode): Layout {
  return mapLeaves(layout, (cell) => cell.id === cellId ? { ...cell, gridMode } : cell)
}

/** Channels shown in a cell (null = all of its sensor group). */
export function setChannels(layout: Layout, cellId: string, channels: number[] | null): Layout {
  return mapLeaves(layout, (cell) => {
    if (cell.id !== cellId) return cell
    const { channels: _old, ...rest } = cell
    return channels ? { ...rest, channels } : rest
  })
}

/**
 * The groups of a per-channel chart, the first becoming the cell's group (an empty list leaves the cell as it is);
 * `channels` absent = all of that group. Callers pass distinct registered groups (the list UI and MCP check them).
 */
export function setSources(layout: Layout, cellId: string, sources: ChartSource[]): Layout {
  const [first, ...more] = sources
  if (!first) return layout
  return mapLeaves(layout, (cell) => {
    if (cell.id !== cellId) return cell
    const { channels: _channels, more: _more, ...rest } = cell
    return { ...rest, groupId: first.groupId, ...(first.channels && { channels: first.channels }), ...(more.length > 0 && { more }) }
  })
}

/**
 * A form change keeps the graph lines, chosen channels and added groups of the same sensor group; the view only within
 * the same form. A graph has its own lines, so the added groups go.
 */
export function fillCell(layout: Layout, cellId: string, kind: PanelKind, groupId: string): Layout {
  return mapLeaves(layout, (cell) => {
    if (cell.id !== cellId) return cell
    const { graph, gridMode, channels, more, ...rest } = cell
    const sameGroup = cell.groupId === groupId
    return {
      ...rest, kind, groupId,
      ...(sameGroup && graph && { graph }),
      ...(sameGroup && kind === cell.kind && kind !== 'graph' && gridMode && { gridMode }),
      ...(sameGroup && kind !== 'graph' && channels && { channels }),
      ...(sameGroup && kind !== 'graph' && more && { more })
    }
  })
}

/** Ribbon 차트 (방향 격자, 그래프, …): fill the first empty cell, otherwise add a new row. */
export function addPanel(layout: Layout, kind: PanelKind, groupId: string): Layout {
  // Not a cell holding a dropped sensor whose chart form is still to be chosen.
  const first = leaves(layout).find((cell) => cell.kind === 'empty' && !cell.groupId)
  return first ? fillCell(layout, first.id, kind, groupId) : [...layout, row([panel(kind, groupId)])]
}

/**
 * A custom tab keeps a bare empty cell ([+]) at the bottom after a chart is added, so it is plain that more can be
 * added; closing it (×) when the tab is done leaves it out until the next add (S15P31C105-237).
 */
export function withAddCell(layout: Layout): Layout {
  return leaves(layout).some((cell) => cell.kind === 'empty' && !cell.groupId) ? layout : [...layout, row([empty()])]
}

/**
 * 차트 리본 in a custom tab with a picked board or mechanism: that chart for each of its sensors, or for a graph one
 * graph per sensor kind comparing them (up to 8). A blank tab takes them two per row; otherwise they fill the empty
 * cells first and the rest go below, two per row. One sensor is a plain addPanel.
 */
export function addPanels(layout: Layout, kind: PanelKind, groups: LayoutGroup[]): Layout {
  if (groups.length <= 1) return groups.length ? addPanel(layout, kind, groups[0].id) : layout
  const cells =
    kind === 'graph'
      ? [...new Set(groups.map((g) => g.kind))].map((sensorKind) => {
          const same = groups.filter((g) => g.kind === sensorKind).slice(0, GRAPH_MAX)
          return panel('graph', same[0].id, { by: 'group', kind: sensorKind, items: same.map((g) => g.id) })
        })
      : groups.map((g) => panel(kind, g.id))
  const pairs = (list: Cell[], height: number): Row[] => Array.from({ length: Math.ceil(list.length / 2) }, (_, i) => row(list.slice(i * 2, i * 2 + 2), height))
  const only = layout.length === 1 ? layout[0].node : undefined
  const blank = only !== undefined && !isSplit(only) && only.kind === 'empty' && !only.groupId
  if (blank) return pairs(cells, layout[0].height)
  const rest = [...cells]
  // An empty cell holding a dropped sensor waits for its own chart form, so only bare empty cells are filled.
  const filled = mapLeaves(layout, (cell) => (cell.kind === 'empty' && !cell.groupId && rest.length ? { ...rest.shift()!, id: cell.id, weight: cell.weight } : cell))
  return rest.length ? [...filled, ...pairs(rest, ROW_HEIGHT)] : filled
}

/** Where a dragged sensor or pane lands on a cell (3-6 패널 끌어 분할). */
export type Zone = 'left' | 'right' | 'top' | 'bottom' | 'center'

/** Edge band (share of the cell) that splits instead of replacing. */
export const EDGE = 0.25

/** Zone for a pointer at (fx, fy) given as fractions 0..1 of the cell box. */
export function zoneOf(fx: number, fy: number): Zone {
  const edges: [Zone, number][] = [
    ['left', fx],
    ['right', 1 - fx],
    ['top', fy],
    ['bottom', 1 - fy]
  ]
  const [zone, distance] = edges.reduce((best, edge) => (edge[1] < best[1] ? edge : best))
  return distance < EDGE ? zone : 'center'
}

/**
 * Put panels at a pane (one sensor, or every sensor of a dragged mechanism/board): center replaces the pane (several
 * share its place side by side); an edge splits the pane, the panels taking that half (see `stack` for top/bottom).
 * The 3D mechanism is never replaced: a drop on its center goes to its right. `graph` goes with a moved graph pane.
 */
export function placeAt(layout: Layout, targetId: string, where: Zone, kind: Cell['kind'], groupIds: string[], graph?: GraphSelection): Layout {
  const target = find(layout, targetId)
  if (!target || !groupIds.length) return layout
  const zone = where === 'center' && target.kind === 'mechanism' ? 'right' : where
  if (zone === 'center')
    return edit(layout, targetId, (cell) => {
      // The first panel keeps the pane's id so a single drop fills it in place.
      const first = withContent(cell, { kind, groupId: groupIds[0], graph })
      return groupIds.length === 1 ? first : split('row', [{ ...first, weight: 1 }, ...groupIds.slice(1).map((id) => panel(kind, id, graph))], cell.weight)
    })
  if (zone === 'top' || zone === 'bottom') return stack(layout, targetId, zone === 'top', group(kind, groupIds, graph))
  return edit(layout, targetId, (cell) => beside(cell, 'row', zone === 'left', group(kind, groupIds, graph)))
}

/** A pane (its place: id, weight) showing other content; a graph selection only comes with the content. */
function withContent(cell: Cell, content: Pick<Cell, 'kind' | 'groupId' | 'graph'>): Cell {
  const { graph: _old, gridMode: _mode, channels: _channels, more: _more, ...place } = cell
  return { ...place, kind: content.kind, groupId: content.groupId, ...(content.graph ? { graph: content.graph } : {}) }
}

/** Drag a pane onto another: center swaps the two, an edge moves the pane there (with its settings). */
export function moveCell(layout: Layout, sourceId: string, targetId: string, zone: Zone): Layout {
  if (sourceId === targetId) return layout
  const source = find(layout, sourceId)
  const target = find(layout, targetId)
  if (!source || !target || source.kind === 'empty' || !source.groupId) return layout
  if (zone === 'center' && target.kind !== 'mechanism') {
    return mapLeaves(layout, (cell) => {
      if (cell.id === sourceId) return { ...target, weight: cell.weight }
      if (cell.id === targetId) return { ...source, weight: cell.weight }
      return cell
    })
  }
  const remaining = closeCell(layout, sourceId)
  if (zone === 'top' || zone === 'bottom') return stack(remaining, targetId, zone === 'top', source)
  return edit(remaining, targetId, (cell) => beside(cell, 'row', zone === 'left', source))
}

/** Drop below the last row: the sensors get new bottom rows, two per row. */
export function appendPanel(layout: Layout, kind: Cell['kind'], groupIds: string[], graph?: GraphSelection): Layout {
  return [...layout, ...panelRows(kind, groupIds, ROW_HEIGHT, graph)]
}

/** Drop a pane below the last row: it moves into a new bottom row (no-op if it is already alone there). */
export function moveToEnd(layout: Layout, sourceId: string): Layout {
  const source = find(layout, sourceId)
  if (!source || source.kind === 'empty' || !source.groupId) return layout
  if (soleIn(layout, sourceId) === layout.length - 1) return layout
  return [...closeCell(layout, sourceId), row([source])]
}

/** Row splitter: set a row's height (px), kept within MIN/MAX_ROW_HEIGHT. */
export function resizeRow(layout: Layout, rowId: string, height: number): Layout {
  return layout.map((r) => (r.id === rowId ? { ...r, height: Math.round(clamp(height, MIN_ROW_HEIGHT, MAX_ROW_HEIGHT)) } : r))
}

/**
 * Splitter between children `index` and `index + 1` of split `splitId`: give the first `share` (0..1) of the pair's
 * combined weight. Nothing else changes; panes inside either child keep their ratios.
 */
export function resizeSplit(layout: Layout, splitId: string, index: number, share: number): Layout {
  const go = (node: Node): Node => {
    if (!isSplit(node)) return node
    if (node.id !== splitId) return { ...node, children: node.children.map(go) }
    const [a, b] = [node.children[index], node.children[index + 1]]
    if (!a || !b) return node
    const total = a.weight + b.weight
    const s = clamp(share, MIN_SHARE, 1 - MIN_SHARE)
    return { ...node, children: node.children.map((child, i) => (i === index ? { ...child, weight: total * s } : i === index + 1 ? { ...child, weight: total * (1 - s) } : child)) }
  }
  return layout.map((r) => ({ ...r, node: go(r.node) }))
}
