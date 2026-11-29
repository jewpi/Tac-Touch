// 전시 모드: one screen without tabs, sidebar or ribbon for showing a mechanism (S15P31C105-221). It shows the
// mechanism tab's dashboard as laid out there (sensors, 3D model, graphs), stretched to the screen in the same
// proportions. A scenario can mount its existing run controls in the header.

import { lazy, Suspense, useLayoutEffect, type ReactElement, type Ref } from 'react'
import { fingerSensors, visualOf, type AppState, type Mechanism } from '../../state/app'
import { cellSources, viewOf, type Layout } from '../../state/layout'
import { cellGroup } from '../../state/tabs'
import { LayoutBoard } from './LayoutBoard'
import { BarPane, GraphPane, HeatmapPane, SensorPane, ValuePane, type PaneActions } from './SensorPane'
import { FullscreenExitIcon, ResetIcon } from '../../icons'
import { useGuiPanel } from '../../shared/ui/guiPanels'

const MechanismView = lazy(() => import('../mechanisms/MechanismView').then((m) => ({ default: m.MechanismView })))

// Panes here are fixed; their tools (split, close, form) are hidden by CSS and do nothing.
const FIXED: PaneActions = { onClose: () => {} }
const none = (): void => {}

// The finger rule lives in state/app (the mechanism tab's default dashboard uses it too); kept exported here.
export { fingerSensors }

export function ExhibitView(props: {
  state: AppState
  mechanism: Mechanism
  layout: Layout
  live: (board: string) => boolean
  onExit: (expiresAt?: number) => Promise<void>
  onError: (error: unknown) => void
  changing: boolean
  scenarioControls?: Ref<HTMLDivElement>
  /** Gripper·robot arm faults the backend reports. */
  faults?: string[]
  /** 리셋: the dashboard header's request; absent when no control device is known. */
  onResetDevices?: () => void
  gripperGraph?: ReactElement
}): ReactElement {
  const { state, mechanism } = props
  const faults = props.faults ?? []
  const kind = visualOf(mechanism) ?? null
  // A gripper mounted on this mechanism (an arm) is shown on it.
  const mounted = state.mechanisms.flatMap((m) => {
    const visual = visualOf(m)
    return m.parent?.id === mechanism.id && visual ? [{ mechanism: m, kind: visual, groups: state.groups.filter((g) => g.mechanismId === m.id) }] : []
  })
  const { changing, onExit, onError, scenarioControls } = props
  useGuiPanel({ id: 'exhibit', title: scenarioControls ? '시나리오 전시 모드' : '전시 모드', kind: 'view', close: onExit,
    closeReason: () => changing ? 'operation_pending' : undefined })
  useLayoutEffect(() => {
    const exit = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.repeat || changing) return
      event.preventDefault()
      void onExit().catch(onError)
    }
    window.addEventListener('keydown', exit)
    return () => window.removeEventListener('keydown', exit)
  }, [changing, onExit, onError])

  return (
    <div className="exhibit" role="region" aria-label="전체 화면">
      <header className={scenarioControls ? 'exhibit-head exhibit-head-scenario' : 'exhibit-head'}>
        <strong title={scenarioControls ? mechanism.name : undefined}>{mechanism.name}</strong>
        <span className="muted">{mechanism.model}</span>
        {faults.length > 0 && (
          <span className="slip-badge fault exhibit-fault" role="alert" title={faults.join('\n')}>
            오류 {faults.length > 1 ? `${faults.length}건 · ` : ''}
            {faults[0]}
          </span>
        )}
        {scenarioControls
          ? <div className="exhibit-scenario-controls" role="group" aria-label="시나리오 전시 조작" ref={scenarioControls} />
          : <button
              type="button"
              className="icon-button head-icon-button device-reset exhibit-reset"
              aria-label="리셋"
              disabled={!props.onResetDevices}
              title={props.onResetDevices ? '리셋: 그리퍼 오류·예약 상태를 초기화합니다(모의 장치만, 실물 리셋 미지원)' : '리셋: 연결된 제어 장치가 없습니다'}
              onClick={props.onResetDevices}
            >
              <ResetIcon />
            </button>}
        <button
          type="button"
          className="icon-button head-icon-button exhibit-exit"
          aria-label="전체 화면 끝내기"
          title="전체 화면 끝내기 (Esc)"
          disabled={changing}
          onClick={() => { void onExit().catch(onError) }}
        >
          <FullscreenExitIcon />
        </button>
      </header>
      <div className="exhibit-board">
        <LayoutBoard
          fit
          afterFirstRow={props.gripperGraph}
          layout={props.layout}
          onChange={none}
          onDrop={none}
          onDropEnd={none}
          renderCell={(cell) => {
            if (cell.kind === 'mechanism')
              return (
                <section key={cell.id} className="pane mechanism-pane" aria-label={`${mechanism.name} 3D 모델`}>
                  <Suspense fallback={<div className="mechanism-view" />}>
                    {/* panelTarget null: no 조작 panel or button on the exhibit screen. No sensor pins or windows either:
                        the sensors already have their own cells. */}
                    <MechanismView
                      mechanism={mechanism}
                      kind={kind}
                      groups={state.groups.filter((g) => g.mechanismId === mechanism.id)}
                      mounted={mounted}
                      onAttach={none}
                      values={state.values}
                      live={props.live}
                      panelTarget={null}
                      sensorPins={false}
                    />
                  </Suspense>
                </section>
              )
            const group = cellGroup(state, cell)
            if (cell.kind === 'empty' || !group) return <div key={cell.id} className="exhibit-empty" />
            if (cell.kind === 'graph')
              return <GraphPane key={`${cell.id}:${JSON.stringify(cell.graph ?? null)}`} group={group} selection={cell.graph} data={state} live={props.live} actions={FIXED} />
            // The saved view and channels; a toggle here changes only this screen (no setters). The key restarts a pane
            // when the saved settings change (e.g. an MCP edit of the tab) so it shows them, not its local choice.
            const pool = state.groups.map((g) => ({ group: g, values: state.values[g.board] ?? {}, live: props.live(g.board) }))
            const pane = { sources: cellSources(cell), pool, actions: FIXED, gridMode: viewOf(cell) }
            const key = `${cell.id}:${pane.gridMode}:${JSON.stringify(pane.sources)}`
            if (cell.kind === 'heatmap') return <HeatmapPane key={key} {...pane} />
            if (cell.kind === 'bar') return <BarPane key={key} {...pane} />
            if (cell.kind === 'value') return <ValuePane key={key} {...pane} />
            return <SensorPane key={key} {...pane} />
          }}
        />
      </div>
    </div>
  )
}
