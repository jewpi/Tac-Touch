import { describe, expect, it } from 'vitest'
import {
  addPanel,
  appendPanel,
  cellSources,
  closeCell,
  defaultLayout,
  fillCell,
  isSplit,
  leaves,
  MAX_ROW_HEIGHT,
  mechanismLayout,
  MIN_ROW_HEIGHT,
  MIN_SHARE,
  moveCell,
  moveToEnd,
  placeAt,
  presetLayout,
  resizeRow,
  resizeSplit,
  ROW_HEIGHT,
  setChannels,
  setGraph,
  setGridMode,
  setSources,
  splitDown,
  splitRight,
  toggleGraphItem,
  viewOf,
  zoneOf,
  type Layout,
  type Node,
  type Split
} from './layout'

// A layout as text: panes `kind:group` ('_' empty, 'M' mechanism), splits `[a b]` side by side and `{a / b}` stacked,
// rows joined by ' | '.
const show = (node: Node): string =>
  isSplit(node)
    ? node.dir === 'row'
      ? `[${node.children.map(show).join(' ')}]`
      : `{${node.children.map(show).join(' / ')}}`
    : node.kind === 'empty' && !node.groupId
      ? '_'
      : node.kind === 'mechanism'
        ? 'M'
        : `${node.kind}:${node.groupId}`
const shape = (layout: Layout): string => layout.map((r) => show(r.node)).join(' | ')
const ids = (layout: Layout): string[] => leaves(layout).map((c) => c.id)

/** The split directly holding pane `id`. */
function parentOf(layout: Layout, id: string): Split {
  const go = (node: Node): Split | undefined =>
    isSplit(node) ? (node.children.some((c) => !isSplit(c) && c.id === id) ? node : node.children.map(go).find(Boolean)) : undefined
  return layout.map((r) => go(r.node)).find(Boolean)!
}

const weights = (node: Node): number[] => (isSplit(node) ? node.children.map((c) => c.weight) : [])

describe('dashboard layout tree', () => {
  it('lays out sensor panes two per row (ㅗ default) and an empty pane with no sensors', () => {
    expect(shape(defaultLayout(['S1', 'S2', 'S3']))).toBe('[grid:S1 grid:S2] | grid:S3')
    expect(shape(defaultLayout([]))).toBe('_')
    expect(defaultLayout(['S1'])[0].height).toBe(ROW_HEIGHT)
  })

  it('splits right and down inside the pane; a pane alone in its row also gets a taller row', () => {
    const base = defaultLayout(['S1', 'S2']) // [S1 S2]
    const [s1] = ids(base)
    const right = splitRight(base, s1)
    expect(shape(right)).toBe('[[grid:S1 _] grid:S2]')
    expect(shape(splitDown(base, s1))).toBe('[{grid:S1 / _} grid:S2]')
    const alone = defaultLayout(['S1'])
    const down = splitDown(alone, ids(alone)[0])
    expect(shape(down)).toBe('{grid:S1 / _}')
    expect(down[0].height).toBe(2 * ROW_HEIGHT)
    expect(splitDown(down, ids(down)[0])[0].height).toBe(2 * ROW_HEIGHT) // already sharing: the row keeps its height
    const tall = resizeRow(alone, alone[0].id, 700)
    expect(splitDown(tall, ids(tall)[0])[0].height).toBe(MAX_ROW_HEIGHT)
    expect(splitDown(base, s1)[0].height).toBe(ROW_HEIGHT) // beside another pane the row keeps its height
    const filled = fillCell(right, ids(right)[1], 'graph', 'S1')
    expect(shape(filled)).toBe('[[grid:S1 graph:S1] grid:S2]')
  })

  it('closes panes: siblings take the place, a split of one gives way, the board never ends up empty', () => {
    const base = defaultLayout(['S1', 'S2', 'S3']) // [S1 S2] | S3
    const [s1, s2, s3] = ids(base)
    expect(shape(closeCell(base, s2))).toBe('grid:S1 | grid:S3')
    expect(shape(closeCell(base, s3))).toBe('[grid:S1 grid:S2]')
    const nested = splitRight(splitRight(base, s1), s1) // [[[S1 _] _] S2]
    expect(shape(closeCell(nested, s1))).toBe('[[_ _] grid:S2] | grid:S3')
    const all = ids(base).reduce((layout, id) => closeCell(layout, id), base)
    expect(shape(all)).toBe('_')
  })

  it('adds ribbon panels into the first empty pane (not one waiting for its form), else as a new row', () => {
    expect(shape(addPanel(defaultLayout([]), 'grid', 'S1'))).toBe('grid:S1')
    expect(shape(addPanel(defaultLayout(['S1']), 'graph', 'S1'))).toBe('grid:S1 | graph:S1')
    const one = defaultLayout([])
    const waiting = splitRight(placeAt(one, ids(one)[0], 'center', 'empty', ['S1']), ids(one)[0])
    expect(shape(addPanel(waiting, 'grid', 'S2'))).toBe('[empty:S1 grid:S2]')
  })

  it('maps a pointer position to a drop zone: edges split, the middle replaces', () => {
    expect(zoneOf(0.05, 0.5)).toBe('left')
    expect(zoneOf(0.95, 0.5)).toBe('right')
    expect(zoneOf(0.5, 0.1)).toBe('top')
    expect(zoneOf(0.5, 0.9)).toBe('bottom')
    expect(zoneOf(0.5, 0.5)).toBe('center')
  })

  it('places dropped sensors: an edge splits just that pane, center fills it', () => {
    const base = defaultLayout(['S1', 'S2']) // [S1 S2]
    const [s1] = ids(base)
    expect(shape(placeAt(base, s1, 'left', 'grid', ['N']))).toBe('[[grid:N grid:S1] grid:S2]')
    expect(shape(placeAt(base, s1, 'right', 'grid', ['N']))).toBe('[[grid:S1 grid:N] grid:S2]')
    // The heatmap case: a pane's bottom edge stacks inside that pane only.
    expect(shape(placeAt(base, s1, 'bottom', 'grid', ['N']))).toBe('[{grid:S1 / grid:N} grid:S2]')
    expect(shape(placeAt(base, s1, 'top', 'grid', ['N', 'O']))).toBe('[{[grid:N grid:O] / grid:S1} grid:S2]')
    const centered = placeAt(base, s1, 'center', 'grid', ['N'])
    expect(shape(centered)).toBe('[grid:N grid:S2]')
    expect(ids(centered)[0]).toBe(s1)
    expect(shape(placeAt(base, s1, 'center', 'grid', ['N', 'O']))).toBe('[[grid:N grid:O] grid:S2]')
    const alone = defaultLayout(['S1'])
    // A pane alone in its row stacks too (the row grows), so the row splitter keeps resizing them as one.
    const below = placeAt(alone, ids(alone)[0], 'bottom', 'grid', ['N', 'O'])
    expect(shape(below)).toBe('{grid:S1 / [grid:N grid:O]}')
    expect(below[0].height).toBe(2 * ROW_HEIGHT)
    expect(placeAt(base, s1, 'right', 'grid', [])).toBe(base)
    expect(placeAt(base, 'nope', 'right', 'grid', ['N'])).toBe(base)
  })

  it('keeps the 3D mechanism when a sensor lands on its center', () => {
    const layout = mechanismLayout([undefined, undefined], [], 2)
    expect(shape(placeAt(layout, ids(layout)[0], 'center', 'empty', ['S']))).toBe('[M empty:S]')
  })

  it('moves panes with their settings: center swaps, an edge moves the pane there, below the last row moves it to the end', () => {
    const graph = { by: 'group' as const, kind: 'shear' as const, items: ['S1', 'S2'] }
    const base = defaultLayout(['S1', 'S2', 'S3']) // [S1 S2] | S3
    const [s1, s2, s3] = ids(base)
    const layout = setGraph(fillCell(base, s1, 'graph', 'S1'), s1, graph) // [G(S1) S2] | S3
    const swapped = moveCell(layout, s1, s2, 'center')
    expect(shape(swapped)).toBe('[grid:S2 graph:S1] | grid:S3')
    expect(leaves(swapped).map((c) => c.graph ?? null)).toEqual([null, graph, null])
    const moved = moveCell(layout, s1, s3, 'right')
    expect(shape(moved)).toBe('grid:S2 | [grid:S3 graph:S1]')
    expect(leaves(moved)[2].graph).toEqual(graph)
    expect(shape(moveCell(layout, s3, s2, 'bottom'))).toBe('[graph:S1 {grid:S2 / grid:S3}]')
    expect(leaves(moveToEnd(layout, s1)).at(-1)!.graph).toEqual(graph)
    expect(shape(moveToEnd(layout, s1))).toBe('grid:S2 | grid:S3 | graph:S1')
    expect(moveToEnd(layout, s3)).toBe(layout) // already alone at the bottom
    expect(moveCell(layout, s1, s1, 'left')).toBe(layout)
    const replaced = leaves(placeAt(layout, s1, 'center', 'empty', ['S4']))[0]
    expect(replaced).toMatchObject({ kind: 'empty', groupId: 'S4' })
    expect(replaced.graph).toBeUndefined()
  })

  it('adds a dropped sensor as a new bottom row', () => {
    expect(shape(appendPanel(defaultLayout(['S1', 'S2']), 'grid', ['S3']))).toBe('[grid:S1 grid:S2] | grid:S3')
  })

  it('resizes row height within limits', () => {
    const base = defaultLayout(['S1'])
    const id = base[0].id
    expect(resizeRow(base, id, 420)[0].height).toBe(420)
    expect(resizeRow(base, id, 10)[0].height).toBe(MIN_ROW_HEIGHT)
    expect(resizeRow(base, id, 5000)[0].height).toBe(MAX_ROW_HEIGHT)
  })

  it('resizes nested splits as groups: A | (B1 | B2) split from one pane beside C', () => {
    const base = defaultLayout(['A', 'C'])
    const [a] = ids(base)
    const once = splitRight(base, a) // [[A B] C]
    const b = ids(once)[1]
    const nested = splitRight(once, b) // [[A [B1 B2]] C]
    expect(shape(nested)).toBe('[[grid:A [_ _]] grid:C]')
    const inner = parentOf(nested, a) // [A [B1 B2]]
    // A | B1: C and B1:B2 stay (the screenshot's case).
    const moved = resizeSplit(nested, inner.id, 0, 0.25)
    expect(weights(parentOf(moved, a))).toEqual([0.5, 1.5])
    expect(weights(parentOf(moved, b))).toEqual([1, 1])
    expect(weights(moved[0].node)).toEqual([1, 1])
    // B1 | B2: only those two.
    expect(weights(parentOf(resizeSplit(nested, parentOf(nested, b).id, 0, 0.75), b))).toEqual([1.5, 0.5])
    // The pane's outer edge: A [B1 B2] together against C.
    expect(weights(resizeSplit(nested, nested[0].node.id, 0, 0.75)[0].node)).toEqual([1.5, 0.5])
    // Clamped to MIN_SHARE of the pair.
    expect(weights(parentOf(resizeSplit(nested, inner.id, 0, 0), a))[0]).toBeCloseTo(2 * MIN_SHARE)
  })

  it('resizes a stack in a pane only within that pane', () => {
    const base = defaultLayout(['S1', 'S2'])
    const [s1] = ids(base)
    const stacked = placeAt(base, s1, 'bottom', 'grid', ['N']) // [{S1 / N} S2]
    const column = parentOf(stacked, s1)
    expect(column.dir).toBe('column')
    const resized = resizeSplit(stacked, column.id, 0, 0.75)
    expect(weights(parentOf(resized, s1))).toEqual([1.5, 0.5])
    expect(weights(resized[0].node)).toEqual(weights(stacked[0].node))
  })

  it('holds its invariants through a long mix of splits, drops, moves, closes and resizes', () => {
    let seed = 7
    const rand = (n: number): number => (seed = (seed * 1103515245 + 12345) % 2147483648) % n
    const zones = ['left', 'right', 'top', 'bottom', 'center'] as const
    const splits = (layout: Layout): Split[] => {
      const out: Split[] = []
      const go = (node: Node): void => {
        if (isSplit(node)) out.push(node), node.children.forEach(go)
      }
      layout.forEach((r) => go(r.node))
      return out
    }
    let layout = defaultLayout(['S1', 'S2', 'S3'])
    for (let step = 0; step < 200; step++) {
      const panes = leaves(layout)
      const pick = panes[rand(panes.length)].id
      const other = panes[rand(panes.length)].id
      const op = rand(8)
      if (op === 0) layout = splitRight(layout, pick)
      else if (op === 1) layout = splitDown(layout, pick)
      else if (op === 2) layout = placeAt(layout, pick, zones[rand(5)], 'grid', [`N${step}`])
      else if (op === 3) layout = moveCell(layout, pick, other, zones[rand(5)])
      else if (op === 4 && panes.length > 2) layout = closeCell(layout, pick)
      else if (op === 5) layout = moveToEnd(layout, pick)
      else {
        const all = splits(layout)
        if (!all.length) continue
        const s = all[rand(all.length)]
        const index = rand(s.children.length - 1)
        const before = s.children.map((c) => c.weight)
        layout = resizeSplit(layout, s.id, index, rand(100) / 100)
        const after = splits(layout).find((x) => x.id === s.id)!.children.map((c) => c.weight)
        // Only the pair changes, and it keeps its total.
        before.forEach((w, i) => i !== index && i !== index + 1 && expect(after[i]).toBe(w))
        expect(after[index] + after[index + 1]).toBeCloseTo(before[index] + before[index + 1])
      }
      const panesNow = leaves(layout)
      expect(panesNow.length).toBeGreaterThan(0)
      expect(new Set(panesNow.map((c) => c.id)).size).toBe(panesNow.length)
      for (const s of splits(layout)) {
        expect(s.children.length).toBeGreaterThan(1)
        for (const c of s.children) expect(Number.isFinite(c.weight) && c.weight > 0).toBe(true)
      }
    }
  })
})

describe('graph lines', () => {
  it('keep their slot (color) when another is removed, and fill the first free slot', () => {
    const three = ['a', 'b', 'c'].reduce<(string | null)[]>((items, key) => toggleGraphItem(items, key), [])
    expect(three).toEqual(['a', 'b', 'c'])
    const withoutB = toggleGraphItem(three, 'b')
    expect(withoutB).toEqual(['a', null, 'c'])
    expect(toggleGraphItem(withoutB, 'd')).toEqual(['a', 'd', 'c'])
    expect(toggleGraphItem(withoutB, 'c')).toEqual(['a'])
  })
})

describe('chart view and channels (D22)', () => {
  it('reads saved cells without a view as before: 방향 격자 한번에, magnitude charts 따로, graphs by their by', () => {
    expect(viewOf({ kind: 'grid' })).toBe('single')
    for (const kind of ['heatmap', 'bar', 'value'] as const) expect(viewOf({ kind })).toBe('grid')
    expect(viewOf({ kind: 'graph' })).toBe('grid')
    expect(viewOf({ kind: 'graph', graph: { by: 'board', kind: 'shear', items: [] } })).toBe('single')
    expect(viewOf({ kind: 'value', gridMode: 'single' })).toBe('single')
  })

  it('keeps chosen channels across form changes of the same sensor, the view only within the same form', () => {
    const base = defaultLayout(['S1'])
    const id = leaves(base)[0].id
    const chosen = setGridMode(setChannels(base, id, [0, 2]), id, 'grid')
    expect(leaves(chosen)[0]).toMatchObject({ channels: [0, 2], gridMode: 'grid' })
    const value = leaves(fillCell(chosen, id, 'value', 'S1'))[0]
    expect(value).toMatchObject({ kind: 'value', channels: [0, 2] })
    expect(value.gridMode).toBeUndefined()
    expect(leaves(fillCell(chosen, id, 'graph', 'S1'))[0].channels).toBeUndefined()
    expect(leaves(fillCell(chosen, id, 'grid', 'S2'))[0].channels).toBeUndefined()
    expect(leaves(setChannels(chosen, id, null))[0].channels).toBeUndefined()
  })
})

describe('several sensor groups in one chart (D23)', () => {
  const base = defaultLayout(['S1'])
  const id = leaves(base)[0].id

  it('reads an old cell as its own group, and the first source becomes the cell group', () => {
    expect(cellSources(leaves(base)[0])).toEqual([{ groupId: 'S1' }])
    const two = setSources(base, id, [{ groupId: 'S1', channels: [1] }, { groupId: 'S2' }])
    expect(leaves(two)[0]).toMatchObject({ groupId: 'S1', channels: [1], more: [{ groupId: 'S2' }] })
    expect(cellSources(leaves(two)[0])).toEqual([{ groupId: 'S1', channels: [1] }, { groupId: 'S2' }])
    // Removing the first moves the next into its place; one left drops `more`.
    const next = leaves(setSources(two, id, [{ groupId: 'S2' }]))[0]
    expect(next).toMatchObject({ groupId: 'S2' })
    expect(next).not.toHaveProperty('channels')
    expect(next).not.toHaveProperty('more')
    expect(setSources(two, id, [])).toBe(two)
  })

  it('keeps added groups across non-graph form changes only, and drops them with new content', () => {
    const two = setSources(base, id, [{ groupId: 'S1' }, { groupId: 'S2', channels: [0] }])
    expect(leaves(fillCell(two, id, 'bar', 'S1'))[0].more).toEqual([{ groupId: 'S2', channels: [0] }])
    expect(leaves(fillCell(two, id, 'graph', 'S1'))[0].more).toBeUndefined()
    expect(leaves(fillCell(two, id, 'bar', 'S3'))[0].more).toBeUndefined()
    expect(leaves(placeAt(two, id, 'center', 'empty', ['S3']))[0].more).toBeUndefined()
  })
})

describe('preset layouts', () => {
  const g = (id: string, kind: 'shear' | 'pressure' | 'vibration'): { id: string; kind: typeof kind; channelKeys: string[] } => ({ id, kind, channelKeys: [`mcu0:${id}`] })
  const forms = (layout: Layout): string => layout.map((r) => (isSplit(r.node) ? r.node.children : [r.node]).map((c) => (isSplit(c) ? '?' : `${c.kind}:${c.groupId}${c.graph ? `/${c.graph.by}:${c.graph.kind}:${c.graph.items.join('+')}` : ''}`)).join(' ')).join(' | ')

  it('one sensor: its main chart and a graph of its channels side by side', () => {
    expect(forms(presetLayout([g('S1', 'shear')], 2))).toBe('grid:S1 graph:S1/channel:shear:mcu0:S1')
    expect(forms(presetLayout([g('S1', 'vibration')], 2))).toBe('graph:S1/channel:vibration:mcu0:S1')
  })

  it('several: main charts per row (2 for a gripper, 4 for a hand), then one graph per sensor kind', () => {
    expect(forms(presetLayout([g('S1', 'shear'), g('S2', 'shear')], 2))).toBe('grid:S1 grid:S2 | graph:S1/group:shear:S1+S2')
    const hand = presetLayout(['S1', 'S2', 'S3', 'S4', 'S5', 'S6'].map((id, i) => g(id, i === 5 ? 'pressure' : 'shear')), 4)
    expect(forms(hand)).toBe('grid:S1 grid:S2 grid:S3 grid:S4 | grid:S5 heatmap:S6 | graph:S1/group:shear:S1+S2+S3+S4+S5 graph:S6/group:pressure:S6')
  })
})

describe('mechanismLayout (like 전체 화면)', () => {
  const g = (id: string): { id: string; kind: 'shear'; channelKeys: string[] } => ({ id, kind: 'shear', channelKeys: [`mcu0:${id}`] })

  it('puts the finger sensors either side of the 3D mechanism and their graph below', () => {
    const layout = mechanismLayout([g('L'), g('R')], [g('X')], 2)
    expect(shape(layout)).toBe('[grid:L M grid:R] | grid:X | graph:L')
    expect(leaves(layout).at(-1)!.graph?.items).toEqual(['L', 'R', 'X'])
    // The mechanism takes the middle, a little wider than each sensor.
    expect(weights(layout[0].node)).toEqual([1, 1.4, 1])
  })

  it('shows the mechanism alone without sensors, and no empty side with one sensor', () => {
    expect(shape(mechanismLayout([undefined, undefined], [], 2))).toBe('M')
    expect(shape(mechanismLayout([undefined, g('R')], [], 2))).toBe('[M grid:R] | graph:R')
  })

  it('takes a dropped sensor next to the mechanism like any pane', () => {
    const layout = mechanismLayout([undefined, undefined], [], 2)
    expect(shape(placeAt(layout, ids(layout)[0], 'right', 'empty', ['S']))).toBe('[M empty:S]')
  })
})
