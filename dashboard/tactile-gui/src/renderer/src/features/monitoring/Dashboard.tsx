import { lazy, Suspense, useRef, useState, type PointerEvent, type ReactElement, type ReactNode } from 'react'
import { mechanismKind, slotSource, visualOf, type AppState } from '../../state/app'
import { appendPanel, cellSources, closeCell, fillCell, leaves, moveCell, moveToEnd, placeAt, setGraph, setSources, splitDown, splitRight, withAddCell, viewOf, type Cell, type ChartSource, type Layout } from '../../state/layout'
import { cellGroup, changeForm, showsDashboard, tabDropIndex, type Tab } from '../../state/tabs'
import { describeBadge, describeSensor, isLive, type Tone, type View } from '../../model/status'
import { StateChip } from '../../shared/ui/Dialog'
import { GuiPanel } from '../../shared/ui/guiPanels'
import {
  CloseAllIcon,
  CollectorIcon,
  ControlIcon,
  CustomLayoutIcon,
  EStopIcon,
  MechanismIcon,
  LayoutIcon,
  ListIcon,
  PauseIcon,
  PlayIcon,
  PlusIcon,
  RecordIcon,
  RecordingFolderIcon,
  SaveIcon,
  SensorIcon,
  StopIcon,
  TabCloseIcon
} from '../../icons'
import { LayoutBoard } from './LayoutBoard'
import type { SensorMonitorRequest } from './SensorOverlay'
import type { GuiMcpGridMode } from '../../../../shared/mcpGui.mjs'
import { floatingWidgetBounds } from './widgetGeometry'
import type { CaptureWorkspaceAssembly } from '../mechanisms/myMechanismSave'

// three.js and the model code load only when a mechanism view is first opened.
const MechanismView = lazy(() => import('../mechanisms/MechanismView').then((m) => ({ default: m.MechanismView })))
import { BarPane, EmptyCell, GraphPane, HeatmapPane, SensorPane, ValuePane, type PaneActions } from './SensorPane'
import type { ModelKind } from '../../viewer/robotModel'
import type { Mechanism, MountOn, SensorGroup, Values } from '../../state/app'

const BADGE_TONE: Record<string, Tone> = { SLIP: 'alert', SUSPECT: 'warn', STABLE: 'ok' }

// 대시보드 › 조작창: only the 조작 panel shows. Its mechanism view (the model the panel poses) stays mounted out of
// sight, so the dashboard keeps no extra 3D window.
function DashboardControls(props: {
  mechanism: Mechanism
  kind: ModelKind
  groups: SensorGroup[]
  values: Record<string, Values>
  live: (board: string) => boolean
  panelTarget: HTMLElement | null
  onClose: () => void
}): ReactElement {
  return (
    <>
      <GuiPanel id={`dashboard-controls:${props.mechanism.id}`} title={`${props.mechanism.name} 조작창`} kind="overlay" close={props.onClose}
        getBounds={() => floatingWidgetBounds(props.panelTarget)} />
      <div className="control-host" aria-hidden="true">
        <Suspense fallback={null}>
          <MechanismView
            mechanism={props.mechanism}
            kind={props.kind}
            groups={props.groups}
            values={props.values}
            live={props.live}
            onAttach={() => {}}
            panelTarget={props.panelTarget}
            sensorPins={false}
          />
        </Suspense>
      </div>
    </>
  )
}

/** The mechanism the dashboard's 조작창 button displays. */
export function dashboardMiniMechanism(state: AppState, tab: Tab): Mechanism | undefined {
  if (tab.kind === 'mechanism') return state.mechanisms.find((mechanism) => mechanism.id === tab.refId)
  const shownGroups = new Set(leaves(tab.layout).map((cell) => cell.groupId))
  return state.mechanisms.find((mechanism) => state.groups.some((group) => group.mechanismId === mechanism.id && shownGroups.has(group.id)))
    ?? state.mechanisms[0]
}

/** A tab being dragged sideways: it follows the pointer by dx and would land at index `to`. */
interface TabDrag {
  from: number
  to: number
  dx: number
  width: number
}

/** Horizontal offset of tab i while another tab is dragged: the tabs it passes slide aside. */
function tabShift(drag: TabDrag, i: number): number {
  const { from, to, width } = drag
  if (i === from) return drag.dx
  if (from < to && i > from && i <= to) return -width
  if (from > to && i >= to && i < from) return width
  return 0
}

/** Label and icon of a tab; entity tabs follow their entity's current name. */
function tabFace(state: AppState, tab: Tab): { label: string; icon: ReactElement } {
  switch (tab.kind) {
    case 'mechanism': {
      const mechanism = state.mechanisms.find((m) => m.id === tab.refId)
      return { label: mechanism?.name ?? '기구', icon: <MechanismIcon kind={mechanism ? mechanismKind(mechanism) : 'gripper'} /> }
    }
    case 'collector':
      return { label: state.collectors.find((c) => c.key === tab.refId)?.name ?? '수집 보드', icon: <CollectorIcon /> }
    case 'sensor': {
      const group = state.groups.find((g) => g.id === tab.refId)
      return { label: group?.name ?? '센서', icon: <SensorIcon group={group} /> }
    }
    case 'custom':
      return { label: tab.name, icon: <CustomLayoutIcon /> }
  }
}

export interface LogControls {
  /** Showing a recording instead of the received values. */
  replaying: boolean
  recording: boolean
  automaticRecording?: boolean
  canRecord: boolean
  hasRecording: boolean
  playing: boolean
  /** Recording: time since 기록 started; otherwise the replay position. */
  timeUs: number
  startUs?: number
  canSave?: boolean
  /** While recording, 저장 may end the recording and export it in one step (onSave handles both). */
  canStopAndSave?: boolean
  durationUs: number
  /** Where the last recording was saved, or why loading failed. */
  note?: string
  onLive: () => void
  onRecord: () => void
  onPlay: () => void
  onSeek: (us: number) => void
  /** Sensor values as session.json + sensor_<key>.csv, readable by the CSV import. */
  onSave: () => void
  onLoad: () => void
  /** 기록 파일 열기: pick a recording file and replay it at once (see useRecordings openFile). */
  onOpenFile?: () => void
  /** Why a file cannot be opened here (outside the desktop app), or undefined when it can. */
  openFileProblem?: string
}

/** mm:ss.d */
const clockText = (us: number): string => {
  const tenths = Math.floor(us / 100_000)
  return `${String(Math.floor(tenths / 600)).padStart(2, '0')}:${String(Math.floor(tenths / 10) % 60).padStart(2, '0')}.${tenths % 10}`
}

export function Dashboard(props: {
  state: AppState
  /** Display state for the selected mechanism (a mechanism tab selects its mechanism). */
  view: View
  /** Display state of one collector board. */
  boardView: (board: string) => View
  tabs: Tab[]
  tab: string
  onTab: (id: string) => void
  onCloseTab: (id: string) => void
  onAddTab: () => void
  miniOpen: boolean
  onMiniOpen: (open: boolean) => void
  /** Close every tab; the sidebar reopens any of them (double-click). */
  onCloseAllTabs: () => void
  /** Drag-reorder: move tab `from` before or after tab `to`. */
  onMoveTab: (from: string, to: string, after: boolean) => void
  onMechanismView: (id: string, view: Tab['view']) => void
  modelRevisions?: Record<string, number>
  modelRenderRequest?: { mechanismId: string; onRender: (ready: boolean) => void }
  assemblyCapture?: { mechanismId: string; capture: CaptureWorkspaceAssembly }
  sensorMonitorRequest?: SensorMonitorRequest & { mechanismId: string }
  onLayout: (id: string, layout: Layout) => void
  onGridMode: (tabId: string, cellId: string, mode: GuiMcpGridMode) => void
  /** Open 센서 설정 for a sensor (e.g. 기구에 배정 on a sensor tab). */
  onSensorSettings: (id: string) => void
  /** Open 센서 부착 for a sensor dropped on a mechanism's view, or an attached one clicked there. */
  onAttach: (groupId: string, mechanismId: string, at?: { link: string; face: string }) => void
  /** 기구 붙이기 from the 기구 view's link menu. */
  onMountMechanism: (id: string, parent: MountOn | null) => void
  /** MY 기구 센서 자리: a sensor for a saved plate, from a board. */
  onFillSlot: (mechanismId: string, sensor: MySensorInfo, board: string) => void
  onResetLayout: (id: string) => void
  gripperGraph?: (tab: Tab) => ReactElement | undefined
  onGripperGraph?: (id: string, visible: boolean) => void
  /** Gripper·robot arm faults the backend reports, shown in the mechanism header (오류 표시). */
  faults?: string[]
  /** 리셋: clear the control devices' error state (backend resets mock devices only); absent when no device is known. */
  onResetDevices?: () => void
  /** 하단 기록 바: 실시간 / 기록 / 재생 / 저장 / 기록 열기. */
  log: LogControls
}): ReactElement {
  const { state, view, log } = props
  const [tabDrag, setTabDrag] = useState<TabDrag | null>(null)
  // A drag ends with a click on the tab; this swallows that click.
  const dragged = useRef(false)

  // Chrome-like reorder: after a few px the tab follows the pointer within the tab row; release commits.
  const startTabDrag = (event: PointerEvent<HTMLElement>, id: string, from: number): void => {
    if (event.button !== 0 || (event.target as HTMLElement).closest('.view-tab-close')) return
    const boxes = [...event.currentTarget.parentElement!.querySelectorAll('.tab-pill')].map((p) => p.getBoundingClientRect())
    const box = boxes[from]
    const x0 = event.clientX
    const minDx = boxes[0].left - box.left
    const maxDx = boxes[boxes.length - 1].right - box.right
    const rest = props.tabs.filter((t) => t.id !== id)
    let drag: TabDrag | null = null
    const move = (e: globalThis.PointerEvent): void => {
      const dx = Math.min(maxDx, Math.max(minDx, e.clientX - x0))
      if (!drag && Math.abs(dx) < 4) return
      drag = { from, to: tabDropIndex(boxes, from, dx), dx, width: box.width }
      setTabDrag(drag)
    }
    const end = (): void => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', end)
      window.removeEventListener('pointercancel', end)
      setTabDrag(null)
      if (!drag) return
      dragged.current = true
      setTimeout(() => (dragged.current = false))
      if (drag.to === from) return
      if (drag.to >= rest.length) props.onMoveTab(id, rest[rest.length - 1].id, true)
      else props.onMoveTab(id, rest[drag.to].id, false)
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', end)
    window.addEventListener('pointercancel', end)
  }
  const active = props.tabs.find((t) => t.id === props.tab)
  const dashboard = active && showsDashboard(active) ? active : null
  const mini = props.miniOpen
  const [panelSlot, setPanelSlot] = useState<HTMLDivElement | null>(null)
  const miniMechanism = dashboard && dashboardMiniMechanism(state, dashboard)
  const miniKind = miniMechanism && visualOf(miniMechanism)
  // Board and sensor tabs show their own board's state; mechanism and custom tabs the mechanism's.
  const board = active?.kind === 'collector' ? active.refId : active?.kind === 'sensor' ? state.groups.find((g) => g.id === active.refId)?.board : undefined
  const shown = board ? props.boardView(board) : view
  const live = isLive(shown)
  // Status wording stays available as a tooltip; the wireframe has no status row.
  const sensorText = describeSensor(shown).text

  // Header line per tab: name, state badge and tools. 기본 배치 sits here in the dashboard view, so switching to the
  // 「기구」 view (same header, E-STOP in place) changes as little as possible.
  const header = (tab: Tab, dashboardView: boolean): ReactNode => {
    let title = ''
    let badge = ''
    let badgeTone: Tone = live ? 'ok' : 'muted'
    let action: ReactNode = null
    let fault: string[] = []
    if (tab.kind === 'mechanism') {
      title = state.mechanisms.find((m) => m.id === tab.refId)?.name ?? ''
      badge = describeBadge(view)
      badgeTone = BADGE_TONE[badge] ?? 'muted'
      // 오류 표시: sensor link/data errors of this mechanism and the gripper·robot arm faults the backend reports.
      const sensor = describeSensor(view)
      fault = [...(sensor.tone === 'alert' ? [sensor.text] : []), ...(props.faults ?? [])]
      action = (
        <>
          <button
            type="button"
            className="btn small device-reset"
            disabled={!props.onResetDevices}
            title={props.onResetDevices ? '그리퍼 오류·예약 상태를 초기화합니다(모의 장치만, 실물 리셋 미지원)' : '연결된 제어 장치가 없습니다'}
            onClick={props.onResetDevices}
          >
            리셋
          </button>
          <button type="button" className="estop" disabled title="E-STOP 명령은 코어·그리퍼 연동 전이라 연결되지 않았습니다">
            <EStopIcon />
            E-STOP
          </button>
        </>
      )
    } else if (tab.kind === 'collector') {
      const collector = state.collectors.find((c) => c.key === tab.refId)
      title = collector?.name ?? ''
      badge = `${collector?.port ?? ''} · ${live ? '수신 중' : '수신 없음'}`
    } else if (tab.kind === 'sensor') {
      const group = state.groups.find((g) => g.id === tab.refId)
      title = group?.name ?? ''
      badge = `${live ? '수신 중' : '수신 없음'} · ${group?.link ?? (group?.mechanismId ? '링크 미지정' : '미배정')}`
      if (group && !group.mechanismId)
        action = (
          <button type="button" className="btn small" onClick={() => props.onSensorSettings(group.id)}>
            기구에 배정
          </button>
        )
    } else title = tab.name
    return (
      <section className="robot-section">
        <div className="robot-head">
          <h2>{title}</h2>
          {badge && <StateChip tone={badgeTone} text={badge} />}
          {fault.length > 0 && (
            <span className="slip-badge fault" role="alert" title={fault.join('\n')}>
              오류 {fault.length > 1 ? `${fault.length}건 · ` : ''}
              {fault[0]}
            </span>
          )}
          <span className="head-tools">
            {dashboardView && tab.kind === 'mechanism' && props.onGripperGraph && <button type="button" className="btn small" aria-pressed={tab.gripperGraph?.visible === true}
              onClick={() => props.onGripperGraph?.(tab.id, !tab.gripperGraph?.visible)}>보정 그래프</button>}
            {dashboardView && (
              <button type="button" className="btn small" disabled={tab.auto} title={tab.auto ? '이미 기본 배치입니다' : undefined} onClick={() => props.onResetLayout(tab.id)}>
                <LayoutIcon />
                <span>기본 배치</span>
              </button>
            )}
            {action}
          </span>
        </div>
      </section>
    )
  }
  let content: ReactElement
  if (!active) {
    // Every tab closed: an empty area; guidance only while nothing is registered yet.
    content =
      state.mechanisms.length || state.collectors.length || state.groups.length ? (
        <div className="tab-empty" />
      ) : (
        <p className="empty-message">
          기구 없이 센서를 추가할 수 있습니다
          <br />
          수집 후 필요할 때 기구에 배정하세요
        </p>
      )
  } else if (!dashboard) {
    const shown = state.mechanisms.find((m) => m.id === active.refId)
    const shownKind = shown && visualOf(shown)
    content = shown ? (
      <div className="dashboard-content mechanism-content">
        {header(active, false)}
        {/* Keyed by mechanism so each one gets its own model, camera and pose. */}
        <Suspense fallback={<div className="mechanism-view" />}>
          <MechanismView
            key={`${shown.id}:${props.modelRevisions?.[shownKind ?? ''] ?? 0}`}
            mechanism={shown}
            kind={shownKind ?? null}
            onModelRender={props.modelRenderRequest?.mechanismId === shown.id ? props.modelRenderRequest.onRender : undefined}
            captureAssembly={props.assemblyCapture?.mechanismId === shown.id ? props.assemblyCapture.capture : undefined}
            sensorMonitorRequest={props.sensorMonitorRequest?.mechanismId === shown.id ? props.sensorMonitorRequest : undefined}
            groups={state.groups.filter((g) => g.mechanismId === shown.id)}
            // A clicked face (at) attaches to this mechanism; an attached sensor clicked (no at) opens on its own
            // mechanism, which differs for the sensors of a mounted gripper.
            onAttach={(groupId, at) => props.onAttach(groupId, at ? shown.id : (state.groups.find((g) => g.id === groupId)?.mechanismId ?? shown.id), at)}
            sensors={state.groups}
            mounted={state.mechanisms.flatMap((m) => {
              const visual = visualOf(m)
              return m.parent?.id === shown.id && visual ? [{ mechanism: m, kind: visual, groups: state.groups.filter((g) => g.mechanismId === m.id) }] : []
            })}
            mechanisms={state.mechanisms}
            onMount={props.onMountMechanism}
            boards={state.collectors.map((c) => ({ key: c.key, name: c.name }))}
            slotSource={(sensor, board) => slotSource(state, shown.id, sensor, board)}
            onFillSlot={(sensor, board) => props.onFillSlot(shown.id, sensor, board)}
            values={state.values}
            live={(board) => isLive(props.boardView(board))}
          />
        </Suspense>
      </div>
    ) : (
      <div className="tab-empty" />
    )
  } else {
    const layout = dashboard.layout
    const edit = (next: Layout): void => props.onLayout(dashboard.id, next)
    // What a per-channel chart may draw or add in 대상 ☰: every sensor group with its board's values (as a graph's lines).
    const chartPool = state.groups.map((g) => ({ group: g, values: state.values[g.board] ?? {}, live: isLive(props.boardView(g.board)) }))
    const actions = (cell: Cell): PaneActions => ({
      onSplitRight: () => edit(splitRight(layout, cell.id)),
      onSplitDown: () => edit(splitDown(layout, cell.id)),
      onClose: () => edit(closeCell(layout, cell.id)),
      form: cell.kind === 'empty' || cell.kind === 'mechanism' ? undefined : cell.kind,
      onForm: (form) => edit(changeForm(state, layout, cell, form))
    })
    content = (
      <div className={`dashboard-content ${dashboard.kind === 'custom' ? 'custom' : ''}`}>
        {header(dashboard, true)}
        <div className="sensor-dock" title={live ? undefined : sensorText}>
          <LayoutBoard
            layout={layout}
            afterFirstRow={props.gripperGraph?.(dashboard)}
            onChange={edit}
            onDrop={(targetId, zone, payload) =>
              // A dropped sensor first asks for its chart form (an empty cell holding the sensor).
              edit(payload.type === 'groups' ? placeAt(layout, targetId, zone, 'empty', payload.groupIds) : moveCell(layout, payload.cellId, targetId, zone))
            }
            onDropEnd={(payload) => edit(payload.type === 'groups' ? appendPanel(layout, 'empty', payload.groupIds) : moveToEnd(layout, payload.cellId))}
            renderCell={(cell) => {
              // The tab's mechanism in 3D, as in 전체 화면; no 조작 panel here (the 조작창 button opens one).
              const owner = dashboard.kind === 'mechanism' ? state.mechanisms.find((m) => m.id === dashboard.refId) : undefined
              const ownerKind = owner && visualOf(owner)
              if (cell.kind === 'mechanism' && owner && ownerKind)
                return (
                  <section key={cell.id} className="pane mechanism-pane" aria-label={`${owner.name} 3D 모델`}>
                    <Suspense fallback={<div className="mechanism-view" />}>
                      <MechanismView
                        key={`${owner.id}:${props.modelRevisions?.[ownerKind] ?? 0}`}
                        mechanism={owner}
                        kind={ownerKind}
                        groups={state.groups.filter((g) => g.mechanismId === owner.id)}
                        onAttach={(groupId, at) => props.onAttach(groupId, owner.id, at)}
                        values={state.values}
                        live={(board) => isLive(props.boardView(board))}
                        panelTarget={null}
                        sensorOverlayScope="dashboard"
                      />
                    </Suspense>
                  </section>
                )
              const group = cellGroup(state, cell)
              if (cell.kind === 'empty' || cell.kind === 'mechanism' || !group)
                return (
                  <EmptyCell
                    key={cell.id}
                    groups={state.groups}
                    group={group}
                    onFill={(kind, groupId) => {
                      const filled = fillCell(layout, cell.id, kind, groupId)
                      // A custom tab gets a new [+] cell below, so the one just used does not look like the only slot.
                      edit(dashboard.kind === 'custom' ? withAddCell(filled) : filled)
                    }}
                    onClose={() => edit(closeCell(layout, cell.id))}
                  />
                )
              return cell.kind === 'graph' ? (
                <GraphPane
                  key={cell.id}
                  group={group}
                  selection={cell.graph}
                  data={state}
                  live={(board) => isLive(props.boardView(board))}
                  actions={actions(cell)}
                  onSelect={(graph) => edit(setGraph(layout, cell.id, graph))}
                />
              ) : (
                (() => {
                  // Every per-channel form saves its 따로/한번에 view, groups and shown channels in the cell (D22, D23).
                  const pane = {
                    sources: cellSources(cell), pool: chartPool, actions: actions(cell),
                    gridMode: viewOf(cell), onGridMode: (mode: GuiMcpGridMode) => props.onGridMode(dashboard.id, cell.id, mode),
                    onSources: (sources: ChartSource[]) => edit(setSources(layout, cell.id, sources))
                  }
                  if (cell.kind === 'heatmap') return <HeatmapPane key={cell.id} {...pane} />
                  if (cell.kind === 'bar') return <BarPane key={cell.id} {...pane} />
                  if (cell.kind === 'value') return <ValuePane key={cell.id} {...pane} />
                  return <SensorPane key={cell.id} {...pane} />
                })()
              )
            }}
          />
        </div>
      </div>
    )
  }

  return (
    <div className="dashboard">
      <nav className={`view-tabs ${tabDrag ? 'reordering' : ''}`} role="tablist" aria-label="보기">
        {props.tabs.map((t, i) => {
          const { label, icon } = tabFace(state, t)
          return (
            // One tab holds its button and close button; drag it sideways to reorder.
            <span
              key={t.id}
              className={`tab-pill ${props.tab === t.id ? 'selected' : ''} ${tabDrag?.from === i ? 'dragging' : ''}`}
              style={tabDrag ? { transform: `translateX(${tabShift(tabDrag, i)}px)` } : undefined}
              onPointerDown={(event) => startTabDrag(event, t.id, i)}
              onClickCapture={(event) => {
                if (dragged.current) event.stopPropagation()
              }}
            >
              <button type="button" role="tab" aria-selected={props.tab === t.id} className="view-tab" title={label} onClick={() => props.onTab(t.id)}>
                {icon}
                <span>{label}</span>
              </button>
              <button type="button" className="icon-button view-tab-close" aria-label={`${label} 닫기`} onClick={() => props.onCloseTab(t.id)}>
                <TabCloseIcon />
              </button>
            </span>
          )
        })}
        <button type="button" className="view-tab add" aria-label="커스텀 대시보드 추가" title="커스텀 대시보드 추가" onClick={props.onAddTab}>
          <PlusIcon />
        </button>
        <span className="view-tools">
          {active?.kind === 'mechanism' && (
            <span className="view-switch" role="group" aria-label="기구 탭 보기">
              <button type="button" aria-pressed={active.view === 'dashboard'} onClick={() => props.onMechanismView(active.id, 'dashboard')}>
                대시보드
              </button>
              <button type="button" aria-pressed={active.view === 'mechanism'} onClick={() => props.onMechanismView(active.id, 'mechanism')}>
                기구
              </button>
            </span>
          )}
          {/* A strip-wide action, kept with the strip tools on the right rather than next to + (P3.5). */}
          {props.tabs.length > 1 && (
            <button
              type="button"
              className="view-tab add close-all"
              aria-label="모든 탭 닫기"
              title="모든 탭 닫기 (사이드바에서 더블클릭하면 다시 열림)"
              onClick={props.onCloseAllTabs}
            >
              <CloseAllIcon />
            </button>
          )}
        </span>
      </nav>

      {content}

      {/* The 기록 bar also runs over a mechanism tab's 「기구」 view. */}
      {(dashboard || active?.kind === 'mechanism') && (
        <div className="log-bar" role="toolbar" aria-label="센서 로그">
          <button
            type="button"
            className={`log-live ${log.recording ? 'rec' : log.replaying ? 'replay' : live ? 'live' : 'off'}`}
            aria-pressed={!log.replaying}
            title={log.replaying ? '실시간으로 돌아가기' : live ? undefined : sensorText}
            onClick={log.onLive}
          >
            <i aria-hidden="true" />
            {log.automaticRecording ? '자동 기록 중' : log.recording ? '기록 중' : log.replaying ? '재생 중' : '실시간'}
          </button>
          <span className="log-divider" aria-hidden="true" />
          <button
            type="button"
            className="icon-button log-button"
            disabled={!log.canRecord}
            aria-pressed={log.recording}
            aria-label={log.automaticRecording ? '시나리오 자동 기록' : log.recording ? '기록 종료' : '기록'}
            title={log.automaticRecording ? '시나리오가 끝나면 자동으로 기록을 종료합니다.'
              : log.recording ? '기록 종료' : log.canRecord ? '기록 시작' : '기록 기능을 사용할 수 없습니다.'}
            onClick={log.onRecord}
          >
            {log.recording ? <StopIcon /> : <RecordIcon />}
          </button>
          <button
            type="button"
            className="icon-button log-button"
            disabled={!log.hasRecording || log.recording}
            aria-label={log.playing ? '일시정지' : '재생'}
            title={log.playing ? '일시정지' : '재생'}
            onClick={log.onPlay}
          >
            {log.playing ? <PauseIcon /> : <PlayIcon />}
          </button>
          <span className={`log-time ${log.recording ? 'recording' : ''}`}>{clockText(log.timeUs)}</span>
          <input
            type="range"
            className="log-timeline"
            aria-label="재생 위치"
            min={log.startUs ?? 0}
            max={Math.max((log.startUs ?? 0) + 1, log.durationUs)}
            step={log.startUs === undefined ? 1000 : 1}
            value={log.recording ? 0 : log.timeUs}
            disabled={!log.hasRecording || log.recording}
            onChange={(event) => log.onSeek(Number(event.target.value))}
          />
          <span className="log-divider" aria-hidden="true" />
          <button
            type="button"
            className="icon-button log-button"
            disabled={log.recording ? !log.canStopAndSave : !log.hasRecording || log.canSave === false}
            aria-label={log.recording ? '기록 종료 후 저장' : '저장'}
            title={log.automaticRecording ? '자동 기록이 끝난 뒤 기록을 열어 CSV로 저장할 수 있습니다.'
              : log.recording ? '기록을 종료하고 센서 값을 CSV로 저장' : '센서 값을 CSV로 저장'}
            onClick={log.onSave}
          >
            <SaveIcon />
          </button>
          <button
            type="button"
            className="icon-button log-button"
            aria-label="기록 열기"
            title="기록 목록 열기"
            onClick={log.onLoad}
          >
            <ListIcon />
          </button>
          <button
            type="button"
            className="icon-button log-button"
            disabled={log.recording || Boolean(log.openFileProblem) || !log.onOpenFile}
            aria-label="기록 파일 열기"
            title={log.openFileProblem ?? '기록 파일 열기'}
            onClick={log.onOpenFile}
          >
            <RecordingFolderIcon />
          </button>
          {log.note && <span className="log-note" role="status" title={log.note}>{log.note}</span>}
        </div>
      )}
      {dashboard && mini && miniMechanism && miniKind && (
        <>
          <div ref={setPanelSlot} className="control-slot" />
          <DashboardControls
            key={miniMechanism.id}
            mechanism={miniMechanism}
            kind={miniKind}
            groups={state.groups.filter((g) => g.mechanismId === miniMechanism.id)}
            values={state.values}
            live={(board) => isLive(props.boardView(board))}
            panelTarget={panelSlot}
            onClose={() => props.onMiniOpen(false)}
          />
        </>
      )}
      {dashboard && (
        <button
          type="button"
          className="control-window"
          aria-label="조작창"
          aria-pressed={mini && Boolean(miniKind)}
          disabled={!miniKind}
          title={miniKind ? (mini ? '조작창 닫기' : `${miniMechanism!.name} 조작창 열기`) : '3D 모델이 있는 기구가 있어야 열 수 있습니다'}
          onClick={() => props.onMiniOpen(!mini)}
        >
          <ControlIcon />
        </button>
      )}
    </div>
  )
}
