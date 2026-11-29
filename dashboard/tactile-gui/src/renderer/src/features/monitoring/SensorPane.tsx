import { GuiPanel } from '../../shared/ui/guiPanels'
import type { GuiMcpGridMode } from '../../../../shared/mcpGui.mjs'
import { useEffect, useId, useRef, useState, type CSSProperties, type PointerEvent, type ReactElement, type ReactNode } from 'react'
import {
  channelRange,
  composite,
  kindOf,
  receiveRate,
  SENSOR_KINDS,
  TRACE_LEN,
  TRACE_WINDOW_US,
  type SensorGroup,
  type SensorKind,
  type TraceFrame,
  type Values,
  type Vector
} from '../../state/app'
import { GRAPH_MAX, PANEL_LABEL, SOURCE_MAX, toggleGraphItem, VIEW_DEFAULT, type ChartSource, type GraphSelection, type PanelKind } from '../../state/layout'
import { sensorCellStyles } from './sensorCells'
import { cellVector, rawVector, sampleStatus, sigmaCells } from '../../core/sensorMessage'
import {
  CHART_FORM_ICONS,
  CloseIcon,
  DragIcon,
  ListIcon,
  PlusIcon,
  ScrollLeftIcon,
  ScrollRightIcon,
  SplitDownIcon,
  SplitRightIcon,
  VectorMagIcon,
  ViewBarIcon,
  ViewBarsIcon,
  ViewGridIcon,
  ViewSingleIcon
} from '../../icons'

export interface PaneActions {
  /** Without split actions (a floating sensor window) only 닫기 shows. */
  onSplitRight?: () => void
  onSplitDown?: () => void
  onClose: () => void
  /** A floating window moves by its header; otherwise the header starts a drag-and-drop move (cell slot). */
  onHeaderPointerDown?: (event: PointerEvent<HTMLElement>) => void
  /** The panel's chart form; with onForm the header offers changing it. */
  form?: PanelKind
  onForm?: (form: PanelKind) => void
}

/**
 * A narrow pane's tools scroll sideways with the mouse wheel (no scrollbar); 닫기 stays outside, always visible.
 * A cut-off end shows a soft shadow; hovering it shows an arrow that scrolls that way.
 */
function ToolStrip(props: { children: ReactNode }): ReactElement {
  const ref = useRef<HTMLSpanElement>(null)
  const [cut, setCut] = useState({ left: false, right: false })
  useEffect(() => {
    const el = ref.current!
    const update = (): void => {
      const left = el.scrollLeft > 1
      const right = el.scrollLeft + el.clientWidth < el.scrollWidth - 1
      setCut((c) => (c.left === left && c.right === right ? c : { left, right }))
    }
    // Native listener: React's wheel handler is passive and can't keep the board from scrolling too.
    const wheel = (event: WheelEvent): void => {
      if (el.scrollWidth <= el.clientWidth) return
      event.preventDefault()
      el.scrollLeft += event.deltaY || event.deltaX
    }
    const resize = new ResizeObserver(update)
    resize.observe(el)
    for (const child of Array.from(el.children)) resize.observe(child)
    el.addEventListener('wheel', wheel, { passive: false })
    el.addEventListener('scroll', update)
    update()
    return () => {
      resize.disconnect()
      el.removeEventListener('wheel', wheel)
      el.removeEventListener('scroll', update)
    }
  }, [])
  const edge = (side: 'left' | 'right'): ReactElement | null =>
    cut[side] ? (
      <button
        type="button"
        className={`tools-edge ${side}`}
        aria-label={side === 'left' ? '도구 왼쪽으로 넘기기' : '도구 오른쪽으로 넘기기'}
        onClick={() => {
          const el = ref.current!
          el.scrollBy({ left: (side === 'left' ? -1 : 1) * Math.max(48, el.clientWidth * 0.6), behavior: 'smooth' })
        }}
      >
        {side === 'left' ? <ScrollLeftIcon /> : <ScrollRightIcon />}
      </button>
    ) : null
  return (
    <span className="pane-tools-strip">
      <span ref={ref} className="pane-tools-scroll">
        {props.children}
      </span>
      {edge('left')}
      {edge('right')}
    </span>
  )
}

/** Pane frame (wireframe 3-3 "pane") with split/close tools (3-6~3-8). */
export function Pane(props: { title: string; meta: string; tools?: ReactNode; actions: PaneActions; children: ReactNode; /** Title tooltip when the title is shortened. */ hint?: string }): ReactElement {
  return (
    <section className="pane">
      {/* Dragging the header moves the pane (handled by the enclosing cell slot). */}
      <header className="pane-header" draggable={!props.actions.onHeaderPointerDown} title="끌어서 위치 이동" onPointerDown={props.actions.onHeaderPointerDown}>
        <span className="pane-title">
          <DragIcon />
          <strong title={props.hint ?? props.title}>{props.title}</strong>
          <span title={props.meta}>{props.meta}</span>
        </span>
        <span className="pane-tools">
          <ToolStrip>
          {props.actions.onForm && props.actions.form && (
            <select
              className="graph-by"
              aria-label="차트 형태"
              value={props.actions.form}
              onChange={(event) => props.actions.onForm?.(event.target.value as PanelKind)}
            >
              {(Object.keys(PANEL_LABEL) as PanelKind[]).map((form) => (
                <option key={form} value={form}>
                  {PANEL_LABEL[form]}
                </option>
              ))}
            </select>
          )}
          {props.tools}
          {props.actions.onSplitRight && (
            <button type="button" className="icon-button pane-tool" aria-label="오른쪽으로 분할" title="오른쪽으로 분할" onClick={props.actions.onSplitRight}>
              <SplitRightIcon />
            </button>
          )}
          {props.actions.onSplitDown && (
            <button type="button" className="icon-button pane-tool" aria-label="아래로 분할" title="아래로 분할" onClick={props.actions.onSplitDown}>
              <SplitDownIcon />
            </button>
          )}
          </ToolStrip>
          <button type="button" className="icon-button pane-tool pane-close" aria-label="닫기" title="닫기" onClick={props.actions.onClose}>
            <CloseIcon />
          </button>
        </span>
      </header>
      <div className="pane-body">{props.children}</div>
    </section>
  )
}

const fmt = (value: number): string => `${value >= 0 ? '+' : '−'}${Math.abs(value).toFixed(1)}`

// ponytail: display tint only, |v| over the heatmap's 0~MAG_MAX scale as --t (0~1); not a calibrated scale. The
// wash itself is in styles.css (.vector-view.tint): --bg mixed with up to --vector-wash of --accent, one lightness step.
export const tintLevel = (v: Vector): number => Math.min(1, Math.hypot(v.dx, v.dy) / MAG_MAX)

// 히트맵 steps (S15P31C105-333): the accent sequential ramp --heat-0..6 (one hue, light → dark in light mode, dark →
// light in dark mode); the value is always written in the cell. ponytail: fixed scale (0~MAG_MAX counts in 7 steps);
// not calibrated.
const HEAT_STEPS = 7

/** Cell color for |v| `m` on the heatmap steps. */
const heatFill = (m: number): string => `var(--heat-${Math.min(HEAT_STEPS - 1, Math.floor((m / MAG_MAX) * HEAT_STEPS))})`

/** Shear vector cell in counts; screen y points down so dy is drawn inverted. */
function VectorView(props: {
  label: string
  vector: Vector | null
  failed?: string
  compact?: boolean
  cellStyle?: CSSProperties
}): ReactElement {
  const { vector } = props
  // The arrow's gradient (lighter at the origin, full accent at the tip) needs an id unique to this cell.
  const gradient = `vector-${useId().replace(/[^\w-]/g, '')}`
  // viewBox units per count; the SVG scales with its cell, so the arrow shrinks with small cells.
  // The arrow starts at the cell center (the contact point) and points where the shear goes; its length is |v|.
  const scale = 19
  const len = vector ? Math.min(Math.hypot(vector.dx, vector.dy) * scale, 100) : 0
  const angle = vector ? Math.atan2(-vector.dy, vector.dx) : 0
  const x = Math.cos(angle) * len
  const y = -Math.sin(angle) * len
  // Solid rounded head in viewBox units (it scales with the cell like the shaft): its length follows the arrow,
  // about 30 % of it within 12–22 units and never more than 75 % of a short arrow, so short arrows keep a shaft.
  const headLen = Math.min(Math.max(len * 0.3, 12), 22, len * 0.75)
  const ux = len > 0 ? x / len : 0
  const uy = len > 0 ? y / len : 0
  const ROUND = 2.5 // half the head's rounding stroke: pull the tip back so the rounded tip lands on |v|
  const tipX = x - ux * ROUND
  const tipY = y - uy * ROUND
  const baseX = x - ux * headLen
  const baseY = y - uy * headLen
  const half = headLen * 0.55
  const pt = (px: number, py: number): string => `${px.toFixed(1)} ${py.toFixed(1)}`
  const head = `M${pt(tipX, tipY)}L${pt(baseX - uy * half, baseY + ux * half)}L${pt(baseX + uy * half, baseY - ux * half)}Z`
  // The arrow is data, the same color as the graph's first line (--accent = --series-1): a gradient along it, from a
  // lighter accent at the origin to the full accent at the tip, with a soft shadow below (styles.css .vector-arrow g)
  // so it reads raised like the glass panels.
  const arrowColor = `url(#${gradient})`
  return (
    <div
      className={`vector-view ${vector ? 'tint' : 'empty'}`}
      style={{ ...(vector ? ({ '--t': tintLevel(vector).toFixed(3) } as CSSProperties) : {}), ...props.cellStyle }}
    >
      <span className="vector-label">{props.label}</span>
      {vector && (
        <svg className="vector-arrow" viewBox="-120 -120 240 240" aria-hidden="true">
          <defs>
            <linearGradient id={gradient} gradientUnits="userSpaceOnUse" x1={0} y1={0} x2={len > 0 ? tipX : 1} y2={len > 0 ? tipY : 0}>
              <stop offset="0" style={{ stopColor: 'color-mix(in srgb, var(--accent) 55%, var(--bg))' }} />
              <stop offset="1" style={{ stopColor: 'var(--accent)' }} />
            </linearGradient>
          </defs>
          {len > 0 && (
            <g stroke={arrowColor} strokeLinecap="round" strokeLinejoin="round">
              {/* Shaft stops inside the head so its round cap never shows past the head's base. */}
              <path d={`M0 0L${pt(baseX + ux * 2, baseY + uy * 2)}`} fill="none" strokeWidth={7} />
              <path d={head} fill={arrowColor} strokeWidth={ROUND * 2} />
            </g>
          )}
          {/* Origin: the contact point the arrow grows from, a pivot ring (panel fill, accent rim) drawn over the shaft. */}
          <circle r={7.5} fill="var(--bg)" stroke="color-mix(in srgb, var(--accent) 55%, var(--bg))" strokeWidth={3.5} />
        </svg>
      )}
      <span className="vector-values">
        {props.failed ?? (
          <>
            {/* Two levels: the slip size |v| (label + large value) first, then dx·dy as small key/value pairs. */}
            {vector && (
              <span className="vector-mag" title="미끄러짐 크기 |v| = √(dx² + dy²), counts">
                {/* A vector arrow mark instead of a word: the number is the arrow's length. */}
                <VectorMagIcon className="vector-mag-icon" role="img" aria-hidden={false} aria-label="크기" />
                {Math.hypot(vector.dx, vector.dy).toFixed(1)}
              </span>
            )}
            <span className="vector-axes">
              <span>
                <small>dx</small>
                {vector ? fmt(vector.dx) : '—'}
              </span>
              <span>
                <small>dy</small>
                {vector ? fmt(vector.dy) : '—'}
              </span>
            </span>
          </>
        )}
      </span>
    </div>
  )
}

// Assigned without a link yet (기구 배정 before 센서 부착) is not 미배정.
const paneTitle = (group: SensorGroup): string => `${group.name} · ${group.link ?? (group.mechanismId ? '링크 미지정' : '미배정')}`

/** Channels shown in a cell: the chosen ones still in its sensor group (group order), otherwise all of them. */
export function shownChannels(group: SensorGroup, channels?: number[]): number[] {
  const shown = channels ? group.channels.filter((id) => channels.includes(id)) : []
  return shown.length ? shown : group.channels
}

/**
 * Why 한번에 보기 can't apply to the shown channels of a chart's groups: one channel in all (nothing to combine), or
 * mixed 값 종류 across them (a mean or Σ of e.g. shear and temperature counts means nothing; the graph's mean also stays
 * within one kind).
 */
export function togetherBlocked(sources: { group: SensorGroup; shown: number[] }[]): string | undefined {
  const kinds = sources.flatMap(({ group, shown }) => shown.map((id) => kindOf(group.kinds[id]).id))
  if (kinds.length < 2) return '채널 1개: 따로 보기와 한번에 보기가 같습니다'
  if (new Set(kinds).size > 1) return '값 종류가 섞여 있어 한번에 볼 수 없습니다. 값 종류를 하나로 고르세요'
  return undefined
}

/** A saved setting when the owner passes its setter, else one kept in the pane (전시 화면, 떠 있는 센서 창). */
function useSetting<T>(value: T, onChange?: (next: T) => void): [T, (next: T) => void] {
  const [local, setLocal] = useState(value)
  return onChange ? [value, onChange] : [local, setLocal]
}

/**
 * Chart panel header grammar (D22), the same for every form after 형태 ▾: [값 종류 ▾] [대상 ☰] [따로 | 한번에].
 * Nothing is hidden: a control with one choice is disabled and says why in its tooltip.
 */
function ChartTools(props: {
  kinds: SensorKind[]
  kind: SensorKind | ''
  onKind: (kind: SensorKind) => void
  kindNote: string
  targets: boolean
  onTargets: () => void
  targetsLabel: string
  mode: GuiMcpGridMode
  onMode: (mode: GuiMcpGridMode) => void
  /** Why 따로/한번에 can't change (one channel); otherwise `modeNote` says what changing does. */
  modeOff?: string
  modeNote?: string
  /** 막대: the toggle draws bars (three / one) instead of cells. */
  bars?: boolean
}): ReactElement {
  const one = props.kinds.length < 2
  const [Apart, Together] = props.bars ? [ViewBarsIcon, ViewBarIcon] : [ViewGridIcon, ViewSingleIcon]
  return (
    <>
      <select
        className="graph-by"
        aria-label="값 종류"
        title={one ? props.kindNote : '값 종류'}
        value={props.kind}
        disabled={one}
        onChange={(event) => props.onKind(event.target.value as SensorKind)}
      >
        {props.kind === '' && <option value="">혼합</option>}
        {props.kinds.map((id) => (
          <option key={id} value={id}>
            {kindOf(id).label}
          </option>
        ))}
      </select>
      <button
        type="button"
        className={`icon-button pane-tool graph-edit ${props.targets ? 'on' : ''}`}
        aria-pressed={props.targets}
        aria-label={props.targetsLabel}
        title={props.targetsLabel}
        onClick={props.onTargets}
      >
        <ListIcon />
      </button>
      <span className="view-toggle" role="group" aria-label="보기 방식" title={props.modeOff ?? props.modeNote}>
        {(['grid', 'single'] as const).map((mode) => (
          <button
            key={mode}
            type="button"
            aria-pressed={props.mode === mode}
            aria-label={mode === 'grid' ? '따로 보기' : '한번에 보기'}
            title={props.modeOff ?? (mode === 'grid' ? '따로 보기' : '한번에 보기')}
            disabled={Boolean(props.modeOff)}
            onClick={() => props.onMode(mode)}
          >
            {mode === 'grid' ? <Apart /> : <Together />}
          </button>
        ))}
        <span className="view-toggle-divider" aria-hidden="true" />
      </span>
    </>
  )
}

/** The 대상 ☰ list over the chart (registered as an overlay panel for MCP). */
function TargetList(props: { legend: ReactNode; close: () => void; children: ReactNode }): ReactElement {
  const id = useId()
  const ref = useRef<HTMLFieldSetElement>(null)
  // The app re-renders on every sensor frame; set the listeners up once.
  const close = useRef(props.close)
  close.current = props.close
  useEffect(() => {
    // A press outside the list (the chart, another pane) or Escape closes it. The pane's own header tools are left to
    // themselves, so the ☰ button still toggles it and the other tools can be used while it is open.
    const press = (event: MouseEvent): void => {
      const target = event.target as Element
      const tools = target.closest?.('.pane-tools')
      if (ref.current?.contains(target) || (tools && ref.current?.closest('.pane')?.contains(tools))) return
      close.current()
    }
    const escape = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') close.current()
    }
    document.addEventListener('mousedown', press)
    document.addEventListener('keydown', escape)
    return () => {
      document.removeEventListener('mousedown', press)
      document.removeEventListener('keydown', escape)
    }
  }, [])
  return (
    <>
      <GuiPanel id={`chart-targets:${id}`} title="차트 대상 고르기" kind="overlay" close={props.close} />
      <fieldset ref={ref} className="graph-list">
        <legend>{props.legend}</legend>
        {props.children}
      </fieldset>
    </>
  )
}

/** A sensor group a per-channel chart can draw, with its own board's values. */
export interface SourceData {
  group: SensorGroup
  values: Values
  live: boolean
}

/** A drawn group and its shown channels. */
interface Shown extends SourceData {
  shown: number[]
}

/**
 * Per-channel charts (방향 격자·히트맵·막대·수치): one or more sensor groups (D23); the view and the list of groups and
 * channels are saved by the owner when it passes setters, otherwise they stay in the pane.
 */
export interface ChannelChartProps {
  /** Groups drawn, the cell's own first (cellSources); ones missing from `pool` are left out. */
  sources: ChartSource[]
  /** Every group the chart may draw or add in 대상 ☰ (the workspace's, as the graph's lines), with its board's values. */
  pool: SourceData[]
  actions: PaneActions
  gridMode?: GuiMcpGridMode
  onGridMode?: (mode: GuiMcpGridMode) => void
  onSources?: (sources: ChartSource[]) => void
}

/** One group alone (a floating sensor window, tests): nothing else to add. */
export const oneSource = (group: SensorGroup, values: Values, live: boolean): Pick<ChannelChartProps, 'sources' | 'pool'> => ({
  sources: [{ groupId: group.id }],
  pool: [{ group, values, live }]
})

const kindIn = (group: SensorGroup, id: number): SensorKind => kindOf(group.kinds[id]).id
const ofKind = (group: SensorGroup, kind: SensorKind): number[] => group.channels.filter((id) => kindIn(group, id) === kind)

/**
 * Header tools, target list and view of a per-channel chart; `fallback` is the form's default view. Callers pass at
 * least one source in `pool` (the dashboard draws an empty cell otherwise).
 */
function useChannelChart(props: ChannelChartProps, fallback: GuiMcpGridMode, bars = false) {
  const [mode, setMode] = useSetting(props.gridMode ?? fallback, props.onGridMode)
  const [saved, setSaved] = useSetting(props.sources, props.onSources)
  const [open, setOpen] = useState(false)
  const resolve = (list: ChartSource[]): Shown[] =>
    list.flatMap((s) => {
      const data = props.pool.find((p) => p.group.id === s.groupId)
      return data ? [{ ...data, shown: shownChannels(data.group, s.channels) }] : []
    })
  // A local list (전시 화면) can lose all its groups to a deletion while the cell's own still draws: show the cell's.
  const local = resolve(saved)
  const sources: Shown[] = local.length ? local : resolve(props.sources)
  // A group left with no channel leaves the chart; all of a group's channels are saved as none (= all).
  const save = (next: { group: SensorGroup; shown: number[] }[]): void =>
    setSaved(next.filter((s) => s.shown.length).map(({ group, shown }) => ({ groupId: group.id, ...(shown.length < group.channels.length && { channels: shown }) })))
  const multi = sources.length > 1
  const total = sources.reduce((n, s) => n + s.shown.length, 0)
  const kinds = [...new Set(sources.flatMap((s) => s.group.channels.map((id) => kindIn(s.group, id))))]
  const shownKinds = new Set(sources.flatMap((s) => s.shown.map((id) => kindIn(s.group, id))))
  const picked = shownKinds.size === 1 ? [...shownKinds][0] : ''
  // A kind narrowed from several also limits what can be added, and an added group shows only that kind.
  const narrowed = kinds.length > 1 && picked ? picked : undefined
  const blocked = togetherBlocked(sources)
  const candidates = props.pool.filter((p) => !sources.some((s) => s.group.id === p.group.id) && (!narrowed || ofKind(p.group, narrowed).length))
  const full = sources.length >= SOURCE_MAX
  const add = (id: string): void => {
    const p = props.pool.find((c) => c.group.id === id)
    if (p) save([...sources, { group: p.group, shown: narrowed ? ofKind(p.group, narrowed) : p.group.channels }])
  }
  const tools = (
    <ChartTools
      kinds={kinds}
      kind={picked}
      // Groups without that kind leave the chart; the next one then is the cell's group.
      onKind={(kind) => save(sources.map((s) => ({ group: s.group, shown: ofKind(s.group, kind) })))}
      kindNote={`${multi ? '이 차트' : '이 센서'}의 채널은 모두 ${kindOf(kinds[0]).label}입니다`}
      targets={open}
      onTargets={() => setOpen(!open)}
      targetsLabel="표시할 센서·채널 고르기"
      bars={bars}
      mode={blocked ? 'grid' : mode}
      onMode={setMode}
      modeOff={blocked}
      modeNote={multi ? '한번에 보기는 묶음마다 한 칸입니다' : undefined}
    />
  )
  const chip = (s: Shown, id: number): ReactElement => {
    const on = s.shown.includes(id)
    return (
      <label key={id} className="chip-check">
        {/* The last shown channel stays: a chart always shows at least one. */}
        <input
          type="checkbox"
          checked={on}
          disabled={on && total === 1}
          onChange={() =>
            save(sources.map((o) => (o !== s ? o : { group: o.group, shown: on ? o.shown.filter((c) => c !== id) : o.group.channels.filter((c) => c === id || o.shown.includes(c)) })))
          }
        />
        ch{id}
      </label>
    )
  }
  const adder = (candidates.length > 0 || full) && (
    <select
      className="graph-by source-add"
      aria-label="묶음 추가"
      value=""
      disabled={full}
      title={full ? `한 차트에 묶음은 최대 ${SOURCE_MAX}개입니다` : '다른 센서 묶음을 이 차트에 더합니다'}
      onChange={(event) => add(event.target.value)}
    >
      <option value="">묶음 추가…</option>
      {candidates.map((p) => (
        <option key={p.group.id} value={p.group.id}>
          {p.group.name} · {p.group.board}
        </option>
      ))}
    </select>
  )
  const list = open && (
    <TargetList legend={multi ? `표시할 묶음·채널 · 최대 ${SOURCE_MAX}묶음` : `${sources[0].group.name} · 표시할 채널`} close={() => setOpen(false)}>
      {multi
        ? sources.map((s) => (
            <details key={s.group.id} className="source-item">
              <summary>
                <input type="checkbox" checked aria-label={`${s.group.name} 표시`} title="끄면 이 차트에서 뺍니다" onChange={() => save(sources.filter((o) => o !== s))} />
                {s.group.name}
                <span className="muted">
                  {s.group.board} · {s.shown.length}/{s.group.channels.length}채널
                </span>
              </summary>
              <div className="source-chips">{s.group.channels.map((id) => chip(s, id))}</div>
            </details>
          ))
        : sources[0].group.channels.map((id) => chip(sources[0], id))}
      {adder}
    </TargetList>
  )
  const names = sources.map((s) => s.group.name)
  return {
    sources,
    multi,
    together: mode === 'single' && !blocked,
    tools,
    list,
    /** One group: its title; several: the first and how many more, all names in the tooltip. */
    title: multi ? `${names[0]} 외 ${names.length - 1}` : paneTitle(sources[0].group),
    hint: multi ? names.join(', ') : undefined,
    groupsMeta: `묶음 ${sources.length}개`,
    total
  }
}

/** One group drawn as before; several each in a named block (the same chart per group). */
function blocks(sources: Shown[], draw: (source: Shown) => ReactElement): ReactElement {
  if (sources.length === 1) return draw(sources[0])
  // ponytail: blocks wrap at a fixed minimum width and the body scrolls; fitting rows × cols to the pane's aspect
  // needs a ResizeObserver, add it when crowded panes are a problem.
  return (
    <div className="source-blocks">
      {sources.map((s) => (
        <section key={s.group.id} className="source-block" aria-label={s.group.name}>
          <span className="source-name" title={paneTitle(s.group)}>
            {s.group.name}
          </span>
          {draw(s)}
        </section>
      ))}
    </div>
  )
}

const gridTemplate = (group: SensorGroup): string => `repeat(${group.rows}, minmax(0, 1fr)) / repeat(${group.cols}, minmax(0, 1fr))`

/** 방향 격자: shear vectors; 한번에 보기 = one Σ 합성 cell of the shown channels per group (D23: no Σ across sensors). */
export function SensorPane(props: ChannelChartProps): ReactElement {
  const chart = useChannelChart(props, VIEW_DEFAULT.grid)
  const first = chart.sources[0].group
  const draw = ({ group, values, live, shown }: Shown): ReactElement => {
    // Cells show tip, else raw chip axes (cellVector); the 1×1 합성 averages only all-tip or all-raw cells. Failed reads are left out.
    const sigma = sigmaCells(shown.map((id) => (live ? cellVector(values[id]) : null)).filter((c) => c !== null))
    const cellView = (id: number, extra: { compact?: boolean; cellStyle?: CSSProperties } = {}): ReactElement => {
      const sample = live ? values[id] : undefined
      const c = cellVector(sample)
      // A received but failed read says so where dx·dy would be; no data stays `dx — dy —`. (전시 모드는 후속: README)
      const failed = sample && !c ? sampleStatus(sample) : undefined
      return <VectorView key={id} label={`ch${id}${c?.raw ? ' · raw' : ''}`} vector={c?.vector ?? null} failed={failed} {...extra} />
    }
    const cells = sensorCellStyles(group)
    return group.channels.length === 1 ? (
      cellView(group.channels[0])
    ) : chart.together ? (
      <VectorView label={`Σ ${channelRange(shown)} 합성${sigma?.raw ? ' · raw' : ''}`} vector={sigma ? composite(sigma.vectors) : null} />
    ) : (
      <div
        className="vector-grid"
        style={{
          gridTemplate: gridTemplate(group),
          // Keep the array's cell proportions (square cells) while fitting inside the pane.
          aspectRatio: `${group.cols} / ${group.rows}`
        }}
      >
        {/* Product cells preserve empty positions; legacy arrays merge their trailing empty cells. Channels not shown keep their place. */}
        {group.channels.map((id, i) =>
          shown.includes(id) ? cellView(id, { compact: true, cellStyle: cells[i] }) : <div key={id} aria-hidden="true" style={cells[i]} />
        )}
      </div>
    )
  }
  return (
    <Pane
      title={chart.title}
      hint={chart.hint}
      meta={chart.multi ? `${chart.groupsMeta} · 채널 ${chart.total}개` : `${first.rows}×${first.cols} · ${channelRange(first.channels)}`}
      tools={chart.tools}
      actions={props.actions}
    >
      {chart.list}
      {blocks(chart.sources, draw)}
    </Pane>
  )
}

// Magnitude charts (히트맵·막대·수치): |v| = hypot(dx, dy) in counts as the board sends it, not a calibrated
// pressure, force or temperature. The heatmap colors |v| on the accent steps above.
// ponytail: fixed display scale (counts at the darkest step / full bar), not a sensor range.
const MAG_MAX = 8
const magnitude = (values: Values, id: number, live: boolean): number | null => {
  const vector = live ? rawVector(values[id]) : null
  return vector ? Math.hypot(vector.dx, vector.dy) : null
}
// Where a value would be: `—` for no data, the failure status for a received but failed read (같은 자리, VectorView와 같음).
const noValue = (values: Values, id: number, live: boolean): string => {
  const sample = live ? values[id] : undefined
  return sample && !rawVector(sample) ? sampleStatus(sample) : '—'
}

/**
 * 한번에 보기 of a magnitude chart: the mean |v| of the shown channels that have a value (not the 방향 격자 Σ, a vector
 * mean), with the largest channel, and 부분 수신 when some had none (the graph's group mean rule).
 */
export function magSummary(values: Values, ids: number[], live: boolean): { mean: number; note: string } | null {
  const ms = ids.flatMap((id) => {
    const m = magnitude(values, id, live)
    return m === null ? [] : [{ id, m }]
  })
  if (!ms.length) return null
  const max = ms.reduce((a, b) => (b.m > a.m ? b : a))
  return { mean: ms.reduce((sum, x) => sum + x.m, 0) / ms.length, note: `최대 ch${max.id} ${max.m.toFixed(1)}${ms.length < ids.length ? ' · 부분 수신' : ''}` }
}

/** 히트맵 (pressure): each channel's |v| as a cell of the array, darker for more (one fixed scale for every group). */
export function HeatmapPane(props: ChannelChartProps): ReactElement {
  const chart = useChannelChart(props, VIEW_DEFAULT.heatmap)
  const first = chart.sources[0].group
  const draw = ({ group, values, live, shown }: Shown): ReactElement => {
    const cells = sensorCellStyles(group)
    const sum = chart.together ? magSummary(values, shown, live) : null
    return chart.together ? (
      <div className="heat-grid single">
        <div className={`heat-cell ${sum ? '' : 'empty'}`} style={{ backgroundColor: sum ? heatFill(sum.mean) : undefined }}>
          <span>평균 |v| · {channelRange(shown)}</span>
          <b className="mono">{sum ? sum.mean.toFixed(1) : '—'}</b>
          {sum && <small>{sum.note}</small>}
        </div>
      </div>
    ) : (
      <div className="heat-grid" style={{ gridTemplate: gridTemplate(group), aspectRatio: `${group.cols} / ${group.rows}` }}>
        {group.channels.map((id, i) => {
          if (!shown.includes(id)) return <div key={id} aria-hidden="true" style={cells[i]} />
          const m = magnitude(values, id, live)
          return (
            <div key={id} className={`heat-cell ${m === null ? 'empty' : ''}`} style={{ backgroundColor: m === null ? undefined : heatFill(m), ...cells[i] }}>
              <span>ch{id}</span>
              <b className="mono">{m === null ? noValue(values, id, live) : m.toFixed(1)}</b>
            </div>
          )
        })}
      </div>
    )
  }
  return (
    <Pane
      title={chart.title}
      hint={chart.hint}
      meta={`히트맵 · ${chart.multi ? chart.groupsMeta : `${first.rows}×${first.cols}`} · |v|`}
      tools={chart.tools}
      actions={props.actions}
    >
      {chart.list}
      {blocks(chart.sources, draw)}
    </Pane>
  )
}

/**
 * 막대 (force): each channel's |v| as a bar from the baseline, side by side (an axis chart, so not the array layout).
 * Several groups share one chart and its scale, a named run of bars each.
 */
export function BarPane(props: ChannelChartProps): ReactElement {
  const chart = useChannelChart(props, VIEW_DEFAULT.bar, true)
  const runs = chart.sources.map((s) => {
    const sum = chart.together ? magSummary(s.values, s.shown, s.live) : null
    const bars = chart.together
      ? [{ key: 'mean', value: sum?.mean ?? null, text: sum ? sum.mean.toFixed(1) : '—', label: '평균', note: sum?.note }]
      : s.shown.map((id) => {
          const m = magnitude(s.values, id, s.live)
          return { key: String(id), value: m, text: m === null ? noValue(s.values, id, s.live) : m.toFixed(1), label: `ch${id}`, note: undefined }
        })
    return { source: s, bars }
  })
  const max = Math.max(MAG_MAX, ...runs.flatMap((r) => r.bars.map((b) => b.value ?? 0)))
  const chartOf = (run: (typeof runs)[number], label?: string): ReactElement => (
    <div className={`bar-chart ${run.source.live ? '' : 'empty'}`} role={label ? 'img' : undefined} aria-label={label}>
      {run.bars.map((b) => (
        <div key={b.key} className="bar-col">
          <b className="mono">{b.text}</b>
          <div className="bar-track">
            <i style={{ height: `${((b.value ?? 0) / max) * 100}%` }} />
          </div>
          <span>{b.label}</span>
          {b.note && <small>{b.note}</small>}
        </div>
      ))}
    </div>
  )
  const how = chart.together ? '평균' : '채널별'
  return (
    <Pane
      title={chart.title}
      hint={chart.hint}
      meta={`막대 · ${chart.multi ? chart.groupsMeta : channelRange(chart.sources[0].shown)} · |v|`}
      tools={chart.tools}
      actions={props.actions}
    >
      {chart.list}
      {chart.multi ? (
        <div className="bar-groups" role="img" aria-label={`${chart.hint} ${how} |v| 막대`}>
          {runs.map((run) => (
            // Each run as wide as its bars, so bars keep one width across groups.
            <div key={run.source.group.id} className="bar-group" style={{ flexGrow: run.bars.length }}>
              {chartOf(run)}
              <span className="source-name">{run.source.group.name}</span>
            </div>
          ))}
        </div>
      ) : (
        chartOf(runs[0], `${runs[0].source.group.name} ${how} |v| 막대`)
      )}
    </Pane>
  )
}

/** 수치 (temperature): each channel's latest |v| as a number, laid out as the sensor array like 방향 격자 and 히트맵. */
export function ValuePane(props: ChannelChartProps): ReactElement {
  const chart = useChannelChart(props, VIEW_DEFAULT.value)
  const draw = ({ group, values, live, shown }: Shown): ReactElement => {
    const cells = sensorCellStyles(group)
    const sum = chart.together ? magSummary(values, shown, live) : null
    return chart.together ? (
      <div className="value-tiles single">
        <div className="value-tile">
          <span>평균 |v| · {channelRange(shown)}</span>
          <b className="mono">{sum ? sum.mean.toFixed(1) : '—'}</b>
          <small>{sum ? sum.note : '|v| counts'}</small>
        </div>
      </div>
    ) : (
      <div className="value-tiles" style={{ gridTemplate: gridTemplate(group) }}>
        {group.channels.map((id, i) => {
          if (!shown.includes(id)) return <div key={id} aria-hidden="true" style={cells[i]} />
          const m = magnitude(values, id, live)
          return (
            <div key={id} className="value-tile" style={cells[i]}>
              <span>ch{id}</span>
              <b className="mono">{m === null ? noValue(values, id, live) : m.toFixed(1)}</b>
              <small>|v| counts</small>
            </div>
          )
        })}
      </div>
    )
  }
  return (
    <Pane
      title={chart.title}
      hint={chart.hint}
      meta={`수치 · ${chart.multi ? chart.groupsMeta : channelRange(chart.sources[0].shown)} · |v|`}
      tools={chart.tools}
      actions={props.actions}
    >
      {chart.list}
      {blocks(chart.sources, draw)}
    </Pane>
  )
}

// Graph lines by slot use the --series-1..8 theme tokens (accent blue, then teal, rose, ochre, violet, brick, sky, green;
// same order in both themes). Every line keeps a visible label and value in the legend, so color is never the only cue.
const SERIES_COLORS = Array.from({ length: GRAPH_MAX }, (_, i) => `var(--series-${i + 1})`)
const BY_LABEL: Record<GraphSelection['by'], string> = { channel: '센서', group: '묶음', board: 'MCU' }

interface GraphSources {
  groups: SensorGroup[]
  collectors: { key: string; name: string; frameTimes?: number[] }[]
}

interface GraphData extends GraphSources {
  traceFrames: Record<string, TraceFrame[]>
  traceClockUs?: number
}

const GRAPH_WIDTH = 1000
const GRAPH_SECONDS = TRACE_WINDOW_US / 1_000_000
const GRAPH_TICKS = Array.from({ length: GRAPH_SECONDS + 1 }, (_, i) => GRAPH_SECONDS - i)

/** Kind of one board channel: the kind set in its sensor group (shear when none). */
const channelKind = (data: GraphSources, board: string, id: number): SensorKind =>
  kindOf(data.groups.find((g) => g.board === board && g.channels.includes(id))?.kinds[id]).id

/** Channels of a group or board that are of `kind`. */
function kindChannels(data: GraphSources, by: 'group' | 'board', key: string, kind: SensorKind): { board: string; ids: number[] } {
  if (by === 'group') {
    const group = data.groups.find((g) => g.id === key)
    return { board: group?.board ?? '', ids: group ? group.channels.filter((id) => kindOf(group.kinds[id]).id === kind) : [] }
  }
  const ids = [...new Set(data.groups.filter((g) => g.board === key).flatMap((g) => g.channels))]
  return { board: key, ids: ids.filter((id) => channelKind(data, key, id) === kind) }
}

/** What a graph of one sensor kind can draw: each channel, sensor group or board having channels of that kind. */
export function graphItems(data: GraphSources, by: GraphSelection['by'], kind: SensorKind): { key: string; label: string; board: string }[] {
  if (by === 'group')
    return data.groups.filter((g) => kindChannels(data, 'group', g.id, kind).ids.length).map((g) => ({ key: g.id, label: g.name, board: g.board }))
  if (by === 'board')
    return data.collectors.filter((c) => kindChannels(data, 'board', c.key, kind).ids.length).map((c) => ({ key: c.key, label: c.name, board: c.key }))
  const seen = new Set<string>()
  return data.groups.flatMap((g) =>
    g.channels.flatMap((id) => {
      const key = `${g.board}:${id}`
      if (seen.has(key) || kindOf(g.kinds[id]).id !== kind) return []
      seen.add(key)
      return [{ key, label: `${g.name} ch${id}`, board: g.board }]
    })
  )
}

/** A graph without a saved choice: its own sensor's channels (따로 보기). */
export function defaultGraph(group: SensorGroup): GraphSelection {
  const kind = kindOf(group.kinds[group.channels[0]]).id
  return { by: 'channel', kind, items: startingItems(group, 'channel', kind) }
}

/** A graph's 따로/한번에 view as its `by`: 따로 = channel, 한번에 = group, or board when it was board already. */
export const graphBy = (selection: GraphSelection, mode: GuiMcpGridMode): GraphSelection['by'] =>
  mode === 'grid' ? 'channel' : selection.by === 'board' ? 'board' : 'group'

/** The lines a graph starts with for `by` and `kind`, from its own sensor group. */
export function startingItems(group: SensorGroup, by: GraphSelection['by'], kind: SensorKind): string[] {
  const own = group.channels.filter((id) => kindOf(group.kinds[id]).id === kind)
  if (!own.length) return []
  if (by === 'group') return [group.id]
  if (by === 'board') return [group.board]
  return own.slice(0, SERIES_COLORS.length).map((id) => `${group.board}:${id}`)
}

/**
 * The lines after switching 따로/한번에 (`by`): chosen groups or boards become their channels of the graph's kind, and
 * chosen channels become the groups (or boards) holding them — the choice is kept, up to 8. Starts from the graph's own
 * sensor only when nothing maps.
 */
export function switchGraphBy(groups: SensorGroup[], own: SensorGroup, selection: GraphSelection, by: GraphSelection['by']): string[] {
  const data: GraphSources = { groups, collectors: [...new Set(groups.map((g) => g.board))].map((key) => ({ key, name: key })) }
  const keys = selection.items.filter((key): key is string => key !== null)
  const mapped = keys.flatMap((key): string[] => {
    if (selection.by !== 'channel') {
      if (by === 'channel') {
        const { board, ids } = kindChannels(data, selection.by, key, selection.kind)
        return ids.map((id) => `${board}:${id}`)
      }
      return by === 'board' ? groups.filter((g) => g.id === key).map((g) => g.board) : groups.filter((g) => g.board === key).map((g) => g.id)
    }
    const [board, channel] = key.split(':')
    if (by === 'board') return [board]
    const holder = groups.find((g) => g.board === board && g.channels.includes(Number(channel)))
    return holder ? [holder.id] : []
  })
  const drawable = new Set(graphItems(data, by, selection.kind).map((item) => item.key))
  const items = [...new Set(mapped)].filter((key) => drawable.has(key)).slice(0, GRAPH_MAX)
  return items.length ? items : startingItems(own, by, selection.kind)
}

/** A rounded axis top (1, 2 or 5 × 10^k) at or above
alue. */
export function niceTop(value: number): number {
  const power = 10 ** Math.floor(Math.log10(value))
  return ([1, 2, 5, 10].find((step) => step * power >= value) ?? 10) * power
}

interface GraphSeries {
  values: (number | undefined)[]
  partial: boolean
}

/** Each point uses only the selected channels that were valid in its own frame. */
function meanOf(frames: TraceFrame[], ids: number[]): GraphSeries {
  let partial = false
  const values = frames.map((frame) => {
    let sum = 0
    let count = 0
    for (const id of ids) {
      const sample = frame[id]
      if (sample === undefined) continue
      sum += sample
      count += 1
    }
    if (count === 0) return undefined
    partial ||= count < ids.length
    return sum / count
  })
  return { values, partial }
}

export function seriesOf(data: GraphData, selection: Pick<GraphSelection, 'by' | 'kind'>, key: string): GraphSeries {
  if (selection.by === 'channel') {
    const [board, channel] = key.split(':')
    const id = Number(channel)
    return { values: data.traceFrames[board]?.map((frame) => frame[id]) ?? [], partial: false }
  }
  const { board, ids } = kindChannels(data, selection.by, key, selection.kind)
  return meanOf(data.traceFrames[board] ?? [], ids)
}

/** All boards share one time axis. Older frames without timestamps keep their sample order. */
function tracePositions(frames: TraceFrame[], clockUs: number | undefined): number[] {
  return frames.map((frame, index) => {
    const ageUs = frame.atUs !== undefined && clockUs !== undefined ? clockUs - frame.atUs
      : (frames.length - index - 1) * TRACE_WINDOW_US / (TRACE_LEN - 1)
    return (1 - ageUs / TRACE_WINDOW_US) * GRAPH_WIDTH
  })
}

/** Hover picks each line's nearest frame, including frames whose value is missing. */
function nearestTraceIndex(positions: number[], x: number): number {
  if (!positions.length || x < positions[0] || x > positions[positions.length - 1]) return -1
  let nearest = 0
  for (let i = 1; i < positions.length; i += 1) {
    if (Math.abs(positions[i] - x) <= Math.abs(positions[nearest] - x)) nearest = i
  }
  return nearest
}

/** Keep frame offsets when splitting a line at missing samples. */
function plotSegments(samples: GraphSeries['values']): { start: number; values: number[] }[] {
  const segments: { start: number; values: number[] }[] = []
  let values: number[] | undefined
  for (const [index, sample] of samples.entries()) {
    if (sample === undefined) {
      values = undefined
      continue
    }
    if (!values) {
      values = []
      segments.push({ start: index, values })
    }
    values.push(sample)
  }
  return segments
}

/**
 * |v| over time (counts), newest at the right: one line per chosen sensor channel, sensor group (mean of its channels)
 * or board (mean of its channels), up to 8, with a legend. The header follows the panel grammar (D22): 값 종류,
 * 대상 ☰ (the line list, where 한번에 보기 also picks 묶음 or MCU) and 따로 (lines per channel) / 한번에 (mean lines).
 */
export function GraphPane(props: {
  group: SensorGroup
  selection?: GraphSelection
  data: GraphData
  live: (board: string) => boolean
  actions: PaneActions
  /** Without it (전시 화면) the choice stays in the pane. */
  onSelect?: (selection: GraphSelection) => void
}): ReactElement {
  const { group, data } = props
  const [selection, select] = useSetting(props.selection ?? defaultGraph(group), props.onSelect)
  // Kinds the registered sensors have; a graph shows one of them.
  const kinds = SENSOR_KINDS.filter((k) => data.groups.some((g) => g.channels.some((id) => kindOf(g.kinds[id]).id === k.id))).map((k) => k.id)
  const [editing, setEditing] = useState(false)
  const [hover, setHover] = useState<number | null>(null)
  const items = graphItems(data, selection.by, selection.kind)
  // Each line keeps the color of its slot, so removing one never repaints the others.
  const lines = selection.items.flatMap((key, slot) => {
    const item = key === null ? undefined : items.find((it) => it.key === key)
    if (!item) return []
    const series = seriesOf(data, selection, item.key)
    const positions = tracePositions(data.traceFrames[item.board] ?? [], data.traceClockUs)
    const values = series.values.map((value, index) =>
      positions[index] >= 0 && positions[index] <= GRAPH_WIDTH ? value : undefined)
    const selectedIndex = hover === null ? values.length - 1 : nearestTraceIndex(positions, hover)
    return [{ ...item, ...series, values, positions, selectedIndex, color: SERIES_COLORS[slot] }]
  })
  const count = selection.items.filter((key) => key !== null).length
  const samples = lines.flatMap((l) => l.values.filter((sample) => sample !== undefined))
  const max = niceTop(Math.max(8, ...samples))
  const y = (v: number): number => 170 - (v / max) * 150
  const anyLive = lines.some((l) => props.live(l.board))
  const hasSamples = samples.length > 0
  // 수신 rate of each board drawn here, measured from the frames this app received (not the sensor's own rate).
  const rates = [...new Set(lines.map((l) => l.board))].flatMap((board) => {
    const collector = data.collectors.find((c) => c.key === board)
    const rate = props.live(board) ? receiveRate(collector?.frameTimes) : null
    return rate === null ? [] : [{ board, name: collector?.name ?? board, rate }]
  })
  const toggle = (key: string): void => select({ ...selection, items: toggleGraphItem(selection.items, key) })
  // Changing 값 종류 refills the lines from the graph's own sensor; switching 따로/한번에 keeps the chosen sensors.
  const regroup = (by: GraphSelection['by']): void => {
    if (by !== selection.by) select({ ...selection, by, items: switchGraphBy(data.groups, group, selection, by) })
  }
  const tools = (
    <ChartTools
      kinds={kinds}
      kind={selection.kind}
      onKind={(kind) => select({ ...selection, kind, items: startingItems(group, selection.by, kind) })}
      kindNote={`등록된 센서가 모두 ${kindOf(selection.kind).label}입니다`}
      targets={editing}
      onTargets={() => setEditing(!editing)}
      targetsLabel="그래프 목록 편집"
      mode={selection.by === 'channel' ? 'grid' : 'single'}
      onMode={(mode) => regroup(graphBy(selection, mode))}
      modeNote="따로 보기는 채널별 선, 한번에 보기는 묶음·MCU 평균선입니다. 바꿔도 고른 센서는 그대로 두고 채널·묶음 단위만 바꿉니다(최대 8개)"
    />
  )
  const title = lines.length === 1 ? lines[0].label : lines.length ? `${BY_LABEL[selection.by]} ${lines.length}개` : '그래프'
  return (
    <Pane title={title} meta={`그래프 · ${kindOf(selection.kind).tag} |v|`} tools={tools} actions={props.actions}>
      <div className={`graph-box ${anyLive ? '' : 'empty'}`}>
        {/* The kind is in the pane header already; this line keeps the axis unit and the receive rate. */}
        <span className="graph-unit">
          |v| counts
          {rates.length > 0 && (
            <span className="graph-rate" title="최근 2초 동안 이 앱이 받은 값의 개수로 잰 수신 속도입니다. 센서 자체의 측정 속도와는 다를 수 있습니다">
              {'수신 '}
              {rates.map((r) => `${rates.length > 1 ? `${r.name} ` : ''}${r.rate < 10 ? r.rate.toFixed(1) : Math.round(r.rate)} Hz`).join(' · ')}
            </span>
          )}
        </span>
        <div className="graph-plot">
          <div className="graph-y" aria-hidden="true">
            {[max, max / 2, 0].map((v) => (
              <span key={v} style={{ top: `${(y(v) / 180) * 100}%` }}>
                {v}
              </span>
            ))}
          </div>
          <svg
            viewBox={`0 0 ${GRAPH_WIDTH} 180`}
            preserveAspectRatio="none"
            role="img"
            aria-label={`${title} 이동량 그래프`}
            onPointerMove={(event) => {
              const box = event.currentTarget.getBoundingClientRect()
              if (box.width > 0) setHover(Math.max(0, Math.min(GRAPH_WIDTH, (event.clientX - box.left) * GRAPH_WIDTH / box.width)))
            }}
            onPointerLeave={() => setHover(null)}
          >
            {[max, max / 2].map((v) => (
              <line key={v} x1={0} y1={y(v)} x2={1000} y2={y(v)} stroke="var(--line)" strokeWidth={1} vectorEffect="non-scaling-stroke" />
            ))}
            {/* Baseline only; the tick labels are the y axis. */}
            <line x1={0} y1={170} x2={1000} y2={170} stroke="var(--line-strong)" strokeWidth={1} vectorEffect="non-scaling-stroke" />
            {/* Drawn last slot first so line 1 (accent) is on top; overlap is ordering, not transparency. */}
            {[...lines].reverse().map((l) => (
              <g key={l.key}>
                {plotSegments(l.values).map(({ start, values }) => values.length === 1 ? (
                  // A lone sample as a round dot: a zero-length line keeps its shape under preserveAspectRatio="none".
                  <Dot key={start} x={l.positions[start]} y={y(values[0])} color={l.color} />
                ) : (
                  <polyline
                    key={start}
                    points={values.map((v, i) => `${l.positions[start + i]},${y(v)}`).join(' ')}
                    fill="none"
                    stroke={l.color}
                    strokeWidth={1.5}
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    vectorEffect="non-scaling-stroke"
                  />
                ))}
              </g>
            ))}
            {hover !== null && (
              <>
                <line
                  x1={hover}
                  x2={hover}
                  y1={10}
                  y2={170}
                  stroke="var(--ink-3)"
                  strokeWidth={1}
                  vectorEffect="non-scaling-stroke"
                />
                {/* Each line's value at the crosshair: a 5px dot on a 2px --bg ring. */}
                {[...lines].reverse().map((l) => {
                  const v = l.values[l.selectedIndex]
                  if (v === undefined) return null
                  const cx = l.positions[l.selectedIndex]
                  return (
                    <g key={l.key}>
                      <Dot x={cx} y={y(v)} color="var(--bg)" size={9} />
                      <Dot x={cx} y={y(v)} color={l.color} />
                    </g>
                  )
                })}
              </>
            )}
          </svg>
          {!hasSamples && <span className="graph-empty-message">표시할 데이터 없음</span>}
        </div>
        <div className="graph-x" aria-hidden="true">
          {GRAPH_TICKS.map((seconds) => (
            <span key={seconds} style={{ left: `${(GRAPH_SECONDS - seconds) * 100 / GRAPH_SECONDS}%` }}>
              {seconds ? `-${seconds}` : '0'}
            </span>
          ))}
          <em>초</em>
        </div>
        {lines.length > 0 && (
          <ul className="graph-legend" aria-label="범례">
            {lines.map((l) => (
              // A board that is not live (오류·끊김·데이터 없음) has no current value; its line is the last valid data (!95 리뷰).
              <li key={l.key} title={props.live(l.board) ? undefined : '수신 중 아님: 선은 마지막 유효 데이터'}>
                <i style={{ background: l.color }} aria-hidden="true" />
                <span>{l.label}</span>
                {l.partial && <span className="muted" title="일부 표본은 유효한 채널만 평균했습니다">부분 수신</span>}
                <b className="mono">{hover === null && !props.live(l.board) ? '—' : l.values[l.selectedIndex]?.toFixed(1) ?? '—'}</b>
              </li>
            ))}
          </ul>
        )}
        {editing && (
          <TargetList legend={`${kindOf(selection.kind).label} · ${BY_LABEL[selection.by]} 목록 · 최대 ${SERIES_COLORS.length}개`} close={() => setEditing(false)}>
            {selection.by !== 'channel' && (
              <select
                className="graph-by"
                aria-label="한번에 볼 단위"
                value={selection.by}
                onChange={(event) => regroup(event.target.value as GraphSelection['by'])}
              >
                <option value="group">묶음별 평균</option>
                <option value="board">MCU별 평균</option>
              </select>
            )}
            {items.map((it) => {
              const on = selection.items.includes(it.key)
              return (
                <label key={it.key} className="chip-check">
                  <input type="checkbox" checked={on} disabled={!on && count >= SERIES_COLORS.length} onChange={() => toggle(it.key)} />
                  {it.label}
                </label>
              )
            })}
          </TargetList>
        )}
      </div>
    </Pane>
  )
}

/** A round point in the stretched plot: a zero-length line with a round cap, `size` px across at any plot size. */
const Dot = (props: { x: number; y: number; color: string; size?: number }): ReactElement => (
  <line
    x1={props.x}
    x2={props.x}
    y1={props.y}
    y2={props.y}
    stroke={props.color}
    strokeWidth={props.size ?? 5}
    strokeLinecap="round"
    vectorEffect="non-scaling-stroke"
  />
)

/** Empty split cell: translucent [+] → chart form → sensor (3-8). */
export function EmptyCell(props: {
  groups: SensorGroup[]
  /** A sensor dropped here: only its chart form is asked. */
  group?: SensorGroup
  onFill: (kind: PanelKind, groupId: string) => void
  onClose: () => void
}): ReactElement {
  const [picked, setKind] = useState<PanelKind | null>(null)
  const [opened, setOpen] = useState(false)
  // A sensor dropped onto this cell (same cell, so no remount) asks its chart form right away.
  const open = opened || Boolean(props.group)
  const kind = props.group ? null : picked
  const choose = (next: PanelKind): void => {
    if (props.group) props.onFill(next, props.group.id)
    else if (props.groups.length === 1) props.onFill(next, props.groups[0].id)
    else setKind(next)
  }
  return (
    <section className="empty-cell">
      <button type="button" className="icon-button pane-tool empty-close" aria-label="빈 칸 닫기" title="닫기" onClick={props.onClose}>
        <CloseIcon />
      </button>
      {!open ? (
        <button type="button" className="empty-add" aria-label="패널 추가" title={props.groups.length ? undefined : '센서를 추가하면 사용할 수 있습니다'} disabled={!props.groups.length} onClick={() => setOpen(true)}>
          <PlusIcon />
        </button>
      ) : !kind ? (
        <div className="empty-choices" role="group" aria-label={props.group ? `${props.group.name} 차트 형태` : '차트 형태'}>
          {props.group && <strong className="empty-for">{props.group.name}</strong>}
          {(Object.keys(PANEL_LABEL) as PanelKind[]).map((form) => (
            <button key={form} type="button" className="empty-pick" onClick={() => choose(form)}>
              {CHART_FORM_ICONS[form]}
              <span>{PANEL_LABEL[form]}</span>
            </button>
          ))}
        </div>
      ) : (
        <div className="empty-groups" role="group" aria-label="센서">
          {props.groups.map((group) => (
            <button key={group.id} type="button" className="empty-pick" onClick={() => props.onFill(kind, group.id)}>
              {group.name}
            </button>
          ))}
        </div>
      )}
    </section>
  )
}
