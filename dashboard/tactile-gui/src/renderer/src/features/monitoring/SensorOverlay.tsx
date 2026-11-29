// 기구 뷰 sensor pins and windows (wireframe 홈 뷰 "센서 창 … 리더선으로 연결", 2-12 이동형 센서 창): a pin on each
// attached sensor that grows on hover; clicking it opens that sensor's panel in a window joined to the pin by a dashed
// leader line. Windows move by their header and resize from the corner; their layout is kept per mechanism while the
// app runs.

import { useCallback, useContext, useEffect, useId, useLayoutEffect, useRef, useState, type MutableRefObject, type PointerEvent, type ReactElement } from 'react'
import type { SensorGroup, Values } from '../../state/app'
import { SensorIcon } from '../../icons'
import { oneSource, SensorPane, shownChannels, togetherBlocked } from './SensorPane'
import { cellVector } from '../../core/sensorMessage'
import { GuiPanel, GuiPanelsContext } from '../../shared/ui/guiPanels'
import { fitFloatingWidget, floatingWidgetBounds } from './widgetGeometry'
import type { GuiMcpGridMode } from '../../../../shared/mcpGui.mjs'
import { GuiMcpError } from '../../../../shared/mcpGuiError.mjs'

export interface Point {
  x: number
  y: number
}

export interface SensorMonitorRequest {
  groupId: string
  /** Live tools acknowledge the window even while the sensor has no displayable sample. */
  waitForSamples?: boolean
  onReady: () => void
}

interface SensorWindow {
  id: string
  gridMode?: GuiMcpGridMode
  /** Channels picked in the window's 대상 ☰ (none = all). */
  channels?: number[]
  x: number
  y: number
  w: number
  h: number
}

/**
 * A window's 따로/한번에 for MCP: the view it draws (따로 when 한번에 can't apply, whatever was saved), none for a
 * one-channel sensor; 한번에 is refused while blocked, as the dashboard's set_grid_mode does.
 */
export function windowGridMode(group: SensorGroup, w: Pick<SensorWindow, 'gridMode' | 'channels'>, set: (mode: GuiMcpGridMode) => void) {
  const blocked = togetherBlocked([{ group, shown: shownChannels(group, w.channels) }])
  return {
    getGridMode: (): GuiMcpGridMode | undefined => (group.channels.length > 1 ? (blocked ? 'grid' : w.gridMode ?? 'single') : undefined),
    setGridMode: (mode: GuiMcpGridMode): void => {
      if (blocked && mode === 'single') throw new GuiMcpError('INVALID_ARGUMENTS', `${blocked}. 보이는 채널은 센서 창의 대상 ☰에서 바꿉니다.`)
      set(mode)
    }
  }
}

const layouts = new Map<string, SensorWindow[]>()
const SIZE = { w: 300, h: 220 }
// Fixed controls of the 기구 view that a newly opened window should not cover.
const KEEP_CLEAR = '.view-cube, .control-panel, .control-window, .log-bar'
const GAP = 12
const clamp = (value: number, low: number, high: number): number => Math.min(Math.max(value, low), Math.max(low, high))

/**
 * A leader from a pin to its window: it ends at the middle of the window side facing the pin and leaves that side
 * straight out, and it always bows (sagging down like a hung cable, more the longer it is), so it never runs as a
 * straight rule and bends as the window moves.
 */
export function leaderPath(pin: Point, box: { x: number; y: number; w: number; h: number }): string {
  const cx = box.x + box.w / 2
  const cy = box.y + box.h / 2
  const dx = pin.x - cx
  const dy = pin.y - cy
  const side = Math.abs(dx) / Math.max(box.w, 1) >= Math.abs(dy) / Math.max(box.h, 1)
  const end = side ? { x: dx < 0 ? box.x : box.x + box.w, y: cy } : { x: cx, y: dy < 0 ? box.y : box.y + box.h }
  const out = side ? { x: Math.sign(dx) || 1, y: 0 } : { x: 0, y: Math.sign(dy) || 1 }
  const length = Math.hypot(end.x - pin.x, end.y - pin.y)
  if (length < 1) return `M${pin.x},${pin.y} L${end.x},${end.y}`
  const u = { x: (end.x - pin.x) / length, y: (end.y - pin.y) / length }
  // The bow points down the screen (the side of the chord facing down; right when the chord is vertical).
  const v = u.x !== 0 ? { x: -u.y * Math.sign(u.x), y: Math.abs(u.x) } : { x: 1, y: 0 }
  const bow = Math.min(length * 0.2, 56)
  const reach = clamp(length * 0.35, 16, 140)
  const c1 = { x: pin.x + u.x * length * 0.3 + v.x * bow, y: pin.y + u.y * length * 0.3 + v.y * bow }
  const c2 = { x: end.x + out.x * reach + v.x * bow * 0.5, y: end.y + out.y * reach + v.y * bow * 0.5 }
  const r = (n: number): number => Math.round(n * 10) / 10
  return `M${r(pin.x)},${r(pin.y)} C${r(c1.x)},${r(c1.y)} ${r(c2.x)},${r(c2.y)} ${r(end.x)},${r(end.y)}`
}

interface Box {
  x: number
  y: number
  w: number
  h: number
}
const hits = (a: Box, b: Box): boolean => a.x < b.x + b.w + GAP && b.x < a.x + a.w + GAP && a.y < b.y + b.h + GAP && b.y < a.y + a.h + GAP

/**
 * Where a new window goes in a view of width × height, clear of `taken` (fixed controls and open windows): beside the
 * pin on the side of the view it is on, moved up past what it would cover there, else down; then the same on the
 * other side. With no free place it steps down and right from the last window, or up and left where the view ends
 * there, so no two windows lie on each other.
 */
export function placeWindow(pin: Point | undefined, width: number, height: number, taken: Box[], last?: Box): { x: number; y: number } {
  const { w, h } = SIZE
  const bottom = height - h - 72
  const start = clamp((pin?.y ?? height / 2) - h / 2, 16, bottom)
  const right = width - w - 24
  const sides = pin && pin.x > width / 2 ? [right, 24] : [24, right]
  const free = (x: number, y: number): boolean => y >= 16 && y <= Math.max(16, bottom) && !taken.some((r) => hits({ x, y, w, h }, r))
  for (const x of sides) {
    let up = start
    // Bottom first going up, top first going down, so passing one can still meet the next.
    for (const r of [...taken].sort((a, b) => b.y - a.y)) if (hits({ x, y: up, w, h }, r)) up = r.y - h - GAP
    if (free(x, up)) return { x, y: up }
    let down = start
    for (const r of [...taken].sort((a, b) => a.y - b.y)) if (hits({ x, y: down, w, h }, r)) down = r.y + r.h + GAP
    if (free(x, down)) return { x, y: down }
  }
  // A step that the view's edge would cancel goes the other way (a window dragged into the bottom right corner).
  const step = (value: number, low: number, high: number): number => (value + 24 <= high ? value + 24 : clamp(value - 24, low, high))
  return last ? { x: step(last.x, 0, width - w), y: step(last.y, 16, height - 40) } : { x: sides[0], y: start }
}

export function SensorOverlay(props: {
  mechanismId: string
  /** Sensors attached to this mechanism (with a mount). */
  groups: SensorGroup[]
  values: Record<string, Values>
  live: (board: string) => boolean
  /** View px of each attached sensor in the current 3D frame (missing: behind the camera or off screen). */
  locate: MutableRefObject<(() => Map<string, Point>) | null>
  /** Set here: re-places pins and lines; the 3D view calls it after every frame. */
  update: MutableRefObject<() => void>
  scope?: 'dashboard' | 'mini'
  monitorRequest?: SensorMonitorRequest
}): ReactElement {
  const panels = useContext(GuiPanelsContext)
  const viewId = props.scope ? `${props.mechanismId}:${props.scope}` : props.mechanismId
  const panelId = (groupId: string): string => `sensor-monitor:${viewId}:${groupId}`
  const [windows, setWindows] = useState<SensorWindow[]>(() => layouts.get(viewId) ?? [])
  useLayoutEffect(() => void layouts.set(viewId, windows), [viewId, windows])
  const root = useRef<HTMLDivElement>(null)
  const pins = useRef(new Map<string, HTMLButtonElement>())
  const lines = useRef(new Map<string, SVGGElement>())
  // One blur per overlay (a dashboard can show several 기구 views); useId's colons are not valid in url(#…).
  const glowId = `leader-glow-${useId().replace(/:/g, '')}`
  const frames = useRef(new Map<string, HTMLDivElement>())
  const points = useRef(new Map<string, Point>())
  const openedMonitor = useRef<SensorMonitorRequest>()
  const acknowledgedMonitor = useRef<SensorMonitorRequest>()
  const keep =
    <T,>(map: Map<string, T>, id: string) =>
    (el: T | null): void => {
      if (el) map.set(id, el)
      else map.delete(id)
    }

  // Pins follow the sensors; each leader is a bowed curve from its pin to the facing side of its window (leaderPath).
  const update = (): void => {
    points.current = props.locate.current?.() ?? new Map()
    for (const [id, pin] of pins.current) {
      const p = points.current.get(id)
      pin.style.display = p ? '' : 'none'
      if (p) {
        pin.style.left = `${p.x}px`
        pin.style.top = `${p.y}px`
      }
    }
    for (const [id, line] of lines.current) {
      const p = points.current.get(id)
      const frame = frames.current.get(id)
      line.style.display = p && frame ? '' : 'none'
      if (!p || !frame) continue
      const d = leaderPath(p, { x: frame.offsetLeft, y: frame.offsetTop, w: frame.offsetWidth, h: frame.offsetHeight })
      for (const path of line.children) path.setAttribute('d', d)
    }
  }
  props.update.current = update
  useLayoutEffect(update)

  // Corner resizing (CSS resize) is read back so the layout keeps it.
  useEffect(() => {
    const observer = new ResizeObserver(() => {
      setWindows((list) => {
        const sized = list.map((w) => {
          const frame = frames.current.get(w.id)
          return frame && (frame.offsetWidth !== w.w || frame.offsetHeight !== w.h) ? { ...w, w: frame.offsetWidth, h: frame.offsetHeight } : w
        })
        return sized.some((w, i) => w !== list[i]) ? sized : list
      })
    })
    frames.current.forEach((frame) => observer.observe(frame))
    return () => observer.disconnect()
  }, [windows.length])

  const open = windows.map((w) => w.id)
  const openWindow = useCallback((id: string): void => {
    // The record bar sits outside the 3D view, so the page is searched; only what lies under the window counts.
    const box = root.current?.getBoundingClientRect()
    const controls = [...document.querySelectorAll(KEEP_CLEAR)].map((el) => {
      const r = el.getBoundingClientRect()
      return { x: r.left - (box?.left ?? 0), y: r.top - (box?.top ?? 0), w: r.width, h: r.height }
    })
    const point = points.current.get(id)
    setWindows((list) => {
      if (list.some((w) => w.id === id)) return list
      const { x, y } = placeWindow(point, box?.width ?? 800, box?.height ?? 600, [...controls, ...list], list.at(-1))
      return [...list, { id, x, y, ...SIZE }]
    })
  }, [])
  const closeWindow = (id: string): void => setWindows((list) => list.filter((w) => w.id !== id))
  const toggle = (id: string): void => {
    if (open.includes(id)) closeWindow(id)
    else openWindow(id)
  }

  // Open once for this request. The mock demo also waits for all of its sample values.
  useEffect(() => {
    const request = props.monitorRequest
    if (!request || request === acknowledgedMonitor.current) return
    const group = props.groups.find((candidate) => candidate.id === request.groupId)
    if (!group) return
    if (request !== openedMonitor.current) {
      openedMonitor.current = request
      openWindow(group.id)
    }
    if (!frames.current.get(group.id)?.isConnected) return
    if (request.waitForSamples !== false) {
      const values = props.values[group.board]
      if (!props.live(group.board) || !values || !group.channels.length ||
        !group.channels.every((channel) => cellVector(values[channel]) !== null)) return
    }
    acknowledgedMonitor.current = request
    request.onReady()
  }, [props.monitorRequest, props.groups, props.live, props.values, windows, openWindow])
  const front = (id: string): void => {
    panels?.raise(panelId(id))
    setWindows((list) => (list.at(-1)?.id === id ? list : [...list.filter((w) => w.id !== id), ...list.filter((w) => w.id === id)]))
  }
  const startMove = (event: PointerEvent<HTMLElement>, id: string): void => {
    // The head's controls (buttons, the 값 종류 select) work as usual; only the rest of the head moves the window.
    if (event.button !== 0 || (event.target as HTMLElement).closest('button, select, input, label')) return
    const start = windows.find((w) => w.id === id)
    const box = root.current?.getBoundingClientRect()
    if (!start || !box) return
    event.preventDefault()
    const x0 = event.clientX
    const y0 = event.clientY
    const move = (e: globalThis.PointerEvent): void =>
      setWindows((list) =>
        list.map((w) => (w.id === id ? { ...w, x: clamp(start.x + e.clientX - x0, 0, box.width - w.w), y: clamp(start.y + e.clientY - y0, 0, box.height - 40) } : w))
      )
    const end = (): void => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', end)
      window.removeEventListener('pointercancel', end)
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', end)
    window.addEventListener('pointercancel', end)
  }

  return (
    <div ref={root} className="sensor-overlay">
      <svg className="sensor-leaders" aria-hidden="true">
        <defs>
          {/* In view units so a nearly flat leader still gets its whole blur. */}
          <filter id={glowId} filterUnits="userSpaceOnUse" x="0" y="0" width="100%" height="100%">
            <feGaussianBlur stdDeviation="3" />
          </filter>
        </defs>
        {/* Each leader: a soft blurred glow under a fine round-dotted line. */}
        {windows.map((w) => (
          <g key={w.id} ref={keep(lines.current, w.id)}>
            <path className="leader-glow" filter={`url(#${glowId})`} />
            <path className="leader-line" />
          </g>
        ))}
      </svg>
      {props.groups.map((g) => (
        <button
          key={g.id}
          ref={keep(pins.current, g.id)}
          type="button"
          className={`sensor-pin ${open.includes(g.id) ? 'open' : ''}`}
          aria-label={`${g.name} 센서 창`}
          aria-pressed={open.includes(g.id)}
          title={g.name}
          onClick={() => toggle(g.id)}
        >
          <SensorIcon group={g} />
        </button>
      ))}
      {windows.map((w) => {
        const group = props.groups.find((g) => g.id === w.id)
        if (!group) return null
        const gridMode = w.gridMode ?? 'single'
        const update = (patch: Partial<SensorWindow>): void =>
          setWindows((list) => list.map((entry) => entry.id === w.id ? { ...entry, ...patch } : entry))
        const setGridMode = (mode: GuiMcpGridMode): void => update({ gridMode: mode })
        return (
          <div key={w.id} ref={keep(frames.current, w.id)} className="sensor-window" style={{ left: w.x, top: w.y, width: w.w, height: w.h }} onPointerDown={() => front(w.id)}>
            <GuiPanel id={panelId(w.id)} title={`${group.name} 센서 창`} kind="overlay" close={() => closeWindow(w.id)}
              getBounds={() => floatingWidgetBounds(frames.current.get(w.id))}
              {...windowGridMode(group, w, setGridMode)}
              setBounds={(bounds) => {
                const area = root.current
                if (area) setWindows((list) => list.map((entry) => entry.id === w.id ? fitFloatingWidget(entry, bounds, area, { w: 220, h: 150 }) : entry))
              }}
            />
            <SensorPane
              {...oneSource(group, props.values[group.board] ?? {}, props.live(group.board))}
              sources={[{ groupId: group.id, ...(w.channels && { channels: w.channels }) }]}
              onSources={([own]) => update({ channels: own?.channels })}
              gridMode={gridMode}
              onGridMode={setGridMode}
              actions={{ onClose: () => closeWindow(w.id), onHeaderPointerDown: (event) => startMove(event, w.id) }}
            />
          </div>
        )
      })}
    </div>
  )
}
