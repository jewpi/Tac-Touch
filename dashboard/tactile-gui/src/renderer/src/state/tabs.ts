// Main-area tabs. Each registered mechanism, collector board and sensor group gets its own tab;
// custom tabs are free dashboards. Pure helpers; App keeps the list in state.

import { fingerSensors, kindOf, mechanismKind, PRESETS, visualOf, type AppState, type SensorGroup } from './app'
import { cellSources, fillCell, leaves, mechanismLayout, presetLayout, setSources, type Cell, type Layout, type LayoutGroup, type PanelKind } from './layout'

export type TabKind = 'mechanism' | 'collector' | 'sensor' | 'custom'

export interface Tab {
  id: string
  kind: TabKind
  /** Mechanism id, collector key or sensor group id; null for custom tabs. */
  refId: string | null
  /** Label of a custom tab; entity tabs show their entity's current name. */
  name: string
  layout: Layout
  /** Follows the default layout (tabLayout) as the tab's sensors change, until the user edits the layout. */
  auto: boolean
  /** Mechanism tabs switch between the mechanism view and its sensor dashboard. */
  view: 'mechanism' | 'dashboard'
  /** Optional command-target monitor between the mechanism row and sensor graphs. */
  gripperGraph?: { visible: boolean; deviceKey?: string }
}

/** No tab active (every tab closed). */
export const NONE = 'none'

export const tabId = (kind: Exclude<TabKind, 'custom'>, refId: string): string => `${kind}:${refId}`

/** Sensor groups a tab shows by default. */
export function tabGroups(state: AppState, tab: Pick<Tab, 'kind' | 'refId'>): string[] {
  switch (tab.kind) {
    case 'mechanism': {
      if (!tab.refId) return []
      const children = new Map<string, string[]>()
      for (const mechanism of state.mechanisms) {
        if (mechanism.parent) children.set(mechanism.parent.id, [...(children.get(mechanism.parent.id) ?? []), mechanism.id])
      }
      const included = new Set<string>()
      const pending = [tab.refId]
      while (pending.length) {
        const id = pending.pop()!
        if (included.has(id)) continue
        included.add(id)
        pending.push(...(children.get(id) ?? []))
      }
      return state.groups.filter((g) => g.mechanismId !== null && included.has(g.mechanismId)).map((g) => g.id)
    }
    case 'collector':
      return state.groups.filter((g) => g.board === tab.refId).map((g) => g.id)
    case 'sensor':
      return state.groups.filter((g) => g.id === tab.refId).map((g) => g.id)
    case 'custom':
      return []
  }
}

/**
 * Default layout of a tab from its sensors' kinds (each kind's main chart) and, for a mechanism, its form:
 * a 5-finger hand puts 4 sensors per row, others 2 (presetLayout).
 */
export function tabLayout(state: AppState, tab: Pick<Tab, 'kind' | 'refId'>): Layout {
  const groupIds = tabGroups(state, tab)
  const groups = layoutGroups(state, groupIds)
  const mechanism = tab.kind === 'mechanism' ? state.mechanisms.find((m) => m.id === tab.refId) : undefined
  const perRow = PRESETS.find((p) => p.model === mechanism?.model)?.prefix === 'hand' ? 4 : 2
  if (mechanism && visualOf(mechanism)) {
    // Like 전체 화면: the attached finger sensors either side of the 3D mechanism.
    const included = new Set(groupIds)
    const sides = fingerSensors(state.groups.filter((g) => included.has(g.id) && g.mount))
    const pick = (g: { id: string } | undefined): LayoutGroup | undefined => groups.find((x) => x.id === g?.id)
    return mechanismLayout([pick(sides[0]), pick(sides[1])], groups.filter((x) => x.id !== sides[0]?.id && x.id !== sides[1]?.id), perRow)
  }
  return presetLayout(groups, perRow)
}

/** Sensor groups as a layout sees them: each one's kind and its channels as graph keys ('<board>:<channel_id>'). */
export const layoutGroups = (state: AppState, ids: string[]): LayoutGroup[] =>
  ids.flatMap((id) => {
    const g = state.groups.find((group) => group.id === id)
    return g ? [{ id: g.id, kind: kindOf(g.kinds[g.channels[0]]).id, channelKeys: g.channels.map((c) => `${g.board}:${c}`) }] : []
  })

/** An edited graph or multi-group chart can outlive its original group. Use a remaining selected group for its controls. */
export function cellGroup(state: Pick<AppState, 'groups'>, cell: Cell): SensorGroup | undefined {
  const group = state.groups.find((candidate) => candidate.id === cell.groupId)
  const graph = cell.kind === 'graph' ? cell.graph : undefined
  if (group) return group
  // A per-channel chart whose own group is gone draws the next of its added groups.
  if (!graph) return cell.more?.map((s) => state.groups.find((g) => g.id === s.groupId)).find((g) => g !== undefined)

  return state.groups.find((candidate) => {
    const groupKey = graph.by === 'board' ? candidate.board : candidate.id
    return candidate.channels.some((id) => {
      const key = graph.by === 'channel' ? `${candidate.board}:${id}` : groupKey
      return kindOf(candidate.kinds[id]).id === graph.kind && graph.items.includes(key)
    })
  })
}

/**
 * 형태 ▾ (GUI) and MCP set_kind: a chart changes form around the groups it draws. Deleted groups are dropped first, so
 * one whose own group is gone keeps the next of its added groups (as it is drawn) instead of falling back to an empty cell.
 */
export function changeForm(state: Pick<AppState, 'groups'>, layout: Layout, cell: Cell, kind: PanelKind): Layout {
  const group = cellGroup(state, cell)
  if (!group) return layout
  const kept = cellSources(cell).filter((s) => state.groups.some((g) => g.id === s.groupId))
  return fillCell(setSources(layout, cell.id, kept), cell.id, kind, group.id)
}

/**
 * What 차트 리본 adds a chart for in a custom tab: one sensor, every sensor of a board, or every sensor on a mechanism
 * (S15P31C105-237). `shown` when all of them are on the tab already (as a panel or a 묶음별 graph line); a board or
 * mechanism without sensors has none to add.
 */
export interface ChartTarget {
  kind: 'sensor' | 'collector' | 'mechanism'
  id: string
  name: string
  groupIds: string[]
  shown: boolean
}

export function chartTargets(state: AppState, layout: Layout): ChartTarget[] {
  // A 묶음별 graph shows only the sensors in its list (its own sensor too may have been taken off it); other charts
  // their own sensor and any added ones (D23).
  const onTab = new Set(
    leaves(layout).flatMap((cell) =>
        cell.kind === 'empty' || !cell.groupId
          ? []
          : cell.kind === 'graph' && cell.graph?.by === 'group'
            ? cell.graph.items.filter((item): item is string => item !== null)
            : cellSources(cell).map((s) => s.groupId)
      )
  )
  const target = (kind: ChartTarget['kind'], id: string, name: string, groupIds: string[]): ChartTarget => ({
    kind,
    id,
    name,
    groupIds,
    shown: groupIds.length > 0 && groupIds.every((g) => onTab.has(g))
  })
  return [
    ...state.groups.map((g) => target('sensor', g.id, g.name, [g.id])),
    ...state.collectors.map((c) => target('collector', c.key, c.name, tabGroups(state, { kind: 'collector', refId: c.key }))),
    ...state.mechanisms.map((m) => target('mechanism', m.id, m.name, tabGroups(state, { kind: 'mechanism', refId: m.id })))
  ]
}

export function entityTab(state: AppState, kind: Exclude<TabKind, 'custom'>, refId: string): Tab {
  const mechanism = kind === 'mechanism' ? state.mechanisms.find((m) => m.id === refId) : undefined
  return { id: tabId(kind, refId), kind, refId, name: '', layout: tabLayout(state, { kind, refId }), auto: true, view: 'mechanism',
    ...(mechanism && mechanismKind(mechanism) === 'gripper' && { gripperGraph: { visible: true } }) }
}

/** Entity tab ids for everything currently registered, in registration order. */
export function entityTabIds(state: AppState): string[] {
  return [
    ...state.mechanisms.map((m) => tabId('mechanism', m.id)),
    ...state.collectors.map((c) => tabId('collector', c.key)),
    ...state.groups.map((g) => tabId('sensor', g.id))
  ]
}

/** Configuration that changes default layouts; incoming sensor values do not rebuild panes. */
export function tabLayoutKey(state: AppState): string {
  return JSON.stringify([
    entityTabIds(state), state.mechanisms.map((m) => [m.id, m.parent?.id ?? null]),
    state.groups.map((g) => [g.id, g.mechanismId, g.mount?.link ?? null, g.link, g.channels.map((id) => [id, g.kinds[id]])])
  ])
}

/** A custom tab always lives; an entity tab lives while its entity exists. */
export const tabAlive = (state: AppState, tab: Tab): boolean => tab.kind === 'custom' || entityTabIds(state).includes(tab.id)

/** Rebuild automatic layouts after configuration changes, preserving every user-edited layout. */
export function refreshTabLayouts(state: AppState, tabs: Tab[]): Tab[] {
  return tabs.filter((tab) => tabAlive(state, tab)).map((tab) => tab.auto ? { ...tab, layout: tabLayout(state, tab) } : tab)
}

/** Show a recorded mechanism and its sensors in the same dashboard when available. */
export function recordingMotionTab(state: AppState, tabs: Tab[], sources: readonly string[], correctionDeviceKeys: readonly string[] = []): Tab | undefined {
  sources = [...new Set([...sources, ...correctionDeviceKeys.map((key) => `gripper:${key}`)])]
  if (!sources.length) return
  const recorded = new Set(sources)
  const matches = state.mechanisms.filter((mechanism) => {
    if (!visualOf(mechanism)) return false
    if (mechanism.feedbackSource) return recorded.has(mechanism.feedbackSource)
    if (Object.values(mechanism.myFeedbackSources ?? {}).some((source) => source && recorded.has(source))) return true
    if (mechanism.feedbackSource === null) return false
    const role = mechanism.model === 'Nova 2' ? 'robot:' : mechanism.model === 'AG-160-95' ? 'gripper:' : null
    return role !== null && state.mechanisms.filter((item) => item.model === mechanism.model).length === 1
      && sources.filter((source) => source.startsWith(role)).length === 1
  })
  const mechanism = matches.find((item) => item.model === 'Nova 2') ?? matches[0]
  if (!mechanism) return
  const parent = mechanism.parent && state.mechanisms.find((item) => item.id === mechanism.parent?.id && visualOf(item))
  const id = (parent || mechanism).id
  const tab = tabs.find((item) => item.id === tabId('mechanism', id)) ?? entityTab(state, 'mechanism', id)
  return { ...tab, view: 'dashboard',
    ...(correctionDeviceKeys.length > 0 && !tab.gripperGraph && { gripperGraph: { visible: true } }) }
}

/** Start replay with the compatible live layouts and a tab supported by the recorded configuration. */
export function seedReplayTabs(state: AppState, liveTabs: Tab[], liveActive: string, sources: readonly string[] = [],
  correctionDeviceKeys: readonly string[] = []): { tabs: Tab[]; active: string } {
  const tabs = refreshTabLayouts(state, liveTabs)
  const motion = recordingMotionTab(state, tabs, sources, correctionDeviceKeys)
  if (motion) {
    const index = tabs.findIndex((tab) => tab.id === motion.id)
    if (index >= 0) tabs[index] = motion
    else tabs.push(motion)
    return { tabs, active: motion.id }
  }
  if (!tabs.length) {
    const newest = entityTabIds(state).at(-1)
    if (newest) {
      const [kind, refId] = newest.split(/:(.*)/) as [Exclude<TabKind, 'custom'>, string]
      tabs.push(entityTab(state, kind, refId))
    }
  }
  return { tabs, active: tabs.find((tab) => tab.id === liveActive)?.id ?? tabs.at(-1)?.id ?? NONE }
}

/** Whether the tab currently shows a sensor dashboard (layout board). */
/** Drag-reorder: put tab `from` just before (or after) tab `to`. */
export function moveTab(tabs: Tab[], from: string, to: string, after: boolean): Tab[] {
  const moving = tabs.find((t) => t.id === from)
  if (!moving || from === to) return tabs
  const rest = tabs.filter((t) => t.id !== from)
  const at = rest.findIndex((t) => t.id === to) + (after ? 1 : 0)
  return [...rest.slice(0, at), moving, ...rest.slice(at)]
}

/**
 * Where a dragged tab lands: how many other tabs end up before it. `boxes` are the tabs' boxes in order, `dx` the drag
 * offset (already kept within the row). At either end of the row the tab takes that end, whatever the widths: a center
 * test alone never lets a tab wider than the last one pass that tab's center.
 */
export function tabDropIndex(boxes: readonly { left: number; right: number }[], from: number, dx: number): number {
  const box = boxes[from]
  if (dx >= boxes[boxes.length - 1].right - box.right) return boxes.length - 1
  if (dx <= boxes[0].left - box.left) return 0
  const center = (box.left + box.right) / 2 + dx
  return boxes.filter((b, i) => i !== from && (b.left + b.right) / 2 < center).length
}

export const showsDashboard =(tab: Tab): boolean => tab.kind !== 'mechanism' || tab.view === 'dashboard'
