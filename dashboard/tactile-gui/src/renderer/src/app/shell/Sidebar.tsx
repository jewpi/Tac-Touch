import { useState, type DragEvent, type MouseEvent, type ReactElement } from 'react'
import { channelRange, kindOf, mechanismKind, type AppState, type SensorGroup, type Values } from '../../state/app'
import { feedbackFor } from '../../state/feedback'
import { rawVector, sampleStatus } from '../../core/sensorMessage'
import { ChevronDownIcon, ChevronRightIcon, CollectorIcon, GearIcon, MechanismIcon, SensorChannelIcon, SensorIcon } from '../../icons'
import { tabGroups, tabId } from '../../state/tabs'
import { isPanelDrag, readDrag, writeDrag } from '../../features/monitoring/LayoutBoard'

// One status circle for every row (D12): the level shows by indent, icon and dot size (board 10 → group 8 → sensor 6),
// the state by colour, paired with a
// label so it is not conveyed by colour alone.
type Health = 'ok' | 'warn' | 'none'
const HEALTH_TEXT: Record<Health, string> = { ok: '정상', warn: '주의', none: '현재 상태 없음' }

const Status = ({ health, text }: { health: Health; text?: string }): ReactElement => (
  <span className={`tree-status ${health}`} role="img" aria-label={text ?? HEALTH_TEXT[health]} title={text ?? HEALTH_TEXT[health]} />
)

// Buttons inside a row must not trigger the row's double-click (open tab).
const stop = (event: MouseEvent): void => event.stopPropagation()

/** Settings button shown while the row is hovered or focused. */
const Gear = (props: { label: string; disabledReason?: string; onClick?: () => void }): ReactElement => (
  <button
    type="button"
    className="icon-button tree-gear"
    aria-label={props.label}
    title={props.disabledReason ?? props.label}
    disabled={Boolean(props.disabledReason)}
    onClick={props.onClick}
    onDoubleClick={stop}
  >
    <GearIcon />
  </button>
)

const Chevron = (props: { open: boolean; label: string; onToggle: () => void }): ReactElement => (
  <button type="button" className="tree-chevron" aria-expanded={props.open} aria-label={`${props.label} ${props.open ? '접기' : '펼치기'}`} onClick={props.onToggle} onDoubleClick={stop}>
    {props.open ? <ChevronDownIcon /> : <ChevronRightIcon />}
  </button>
)

/** Start a drag of sensors with the row itself, outlined, as the drag image. */
function dragRow(event: DragEvent<HTMLLIElement>, groupIds: string[]): void {
  writeDrag(event, { type: 'groups', groupIds })
  const row = event.currentTarget
  const box = row.getBoundingClientRect()
  const ghost = row.cloneNode(true) as HTMLElement
  ghost.classList.add('drag-ghost')
  ghost.style.width = `${box.width}px`
  document.body.append(ghost)
  event.dataTransfer.setDragImage(ghost, event.clientX - box.left, event.clientY - box.top)
  setTimeout(() => ghost.remove()) // the browser snapshots the image during dragstart
}

function GroupRows(props: {
  group: SensorGroup
  live: boolean
  values: Values
  current: boolean
  open: boolean
  onToggle: () => void
  onOpen: () => void
  onSettings: () => void
}): ReactElement {
  const { group, live } = props
  const health: Health = live && group.channels.some((id) => rawVector(props.values[id])) ? 'ok' : 'none'
  return (
    <>
      <li
        className={`tree-row array draggable ${props.current ? 'current' : ''}`}
        aria-current={props.current || undefined}
        draggable
        title="대시보드로 끌어 놓기 · 더블클릭하면 센서 탭을 엽니다"
        onDragStart={(event) => dragRow(event, [group.id])}
        onDoubleClick={props.onOpen}
      >
        <Chevron open={props.open} label={group.name} onToggle={props.onToggle} />
        <SensorIcon group={group} className="tree-mech-icon" />
        <strong title={group.name}>{group.name}</strong>
        <span className="tree-port">{group.link ?? `${group.rows}×${group.cols} · ${channelRange(group.channels)}`}</span>
        <Gear label={`${group.name} 설정`} onClick={props.onSettings} />
        <Status health={health} text={health === 'ok' ? '수신 중' : '현재 값 없음'} />
      </li>
      {props.open && (
        <li>
          <ul className="tree-children">
            {group.channels.map((id) => (
              <li key={id} className="tree-row sensor">
                <SensorChannelIcon kind={kindOf(group.kinds[id]).id} />
                <span className="type-tag">{kindOf(group.kinds[id]).tag}</span>
                <span className="tree-port">ch{id}</span>
                <Status health={live && rawVector(props.values[id]) ? 'ok' : 'none'} text={sampleStatus(live ? props.values[id] : undefined)} />
              </li>
            ))}
          </ul>
        </li>
      )}
    </>
  )
}

export function Sidebar(props: {
  state: AppState
  /** Whether a board is receiving current values. */
  live: (board: string) => boolean
  /** Tab ids ('mechanism:…', 'collector:…', 'sensor:…') shown in the active tab; their rows get an outline. */
  current: Set<string>
  /** Double-click: activate the item's tab, opening it if closed. */
  onOpen: (kind: 'mechanism' | 'collector' | 'sensor', refId: string) => void
  width: number
  /** Shrinking to nothing before the sidebar folds (dragged past its minimum width). */
  folding?: boolean
  /** Gear: open the mechanism's, board's or sensor's settings. */
  onSettings: (kind: 'mechanism' | 'collector' | 'sensor', refId: string) => void
  /** A sensor dropped on a mechanism row: open 센서 부착. */
  onAttach: (groupId: string, mechanismId: string) => void
  /** A sensor attached to a mechanism dropped on its own board's row: take it off the mechanism. */
  onDetach: (groupId: string) => void
}): ReactElement {
  const { mechanisms, groups, collectors, values } = props.state
  // Sensor groups start folded, mechanisms and boards unfolded.
  const [open, setOpen] = useState<Record<string, boolean>>({})
  const toggle = (id: string): void => setOpen((state) => ({ ...state, [id]: !state[id] }))
  const unfolded = (id: string): boolean => !open[id]
  const [dropOn, setDropOn] = useState<string | null>(null)

  // A sensor shows under its board and, once assigned, under its mechanism too: each place folds on its own.
  const groupRows = (list: SensorGroup[], parent: string): ReactElement[] =>
    list.map((group) => (
      <GroupRows
        key={group.id}
        group={group}
        live={props.live(group.board)}
        values={values[group.board] ?? {}}
        current={props.current.has(tabId('sensor', group.id))}
        open={Boolean(open[`${parent}/${group.id}`])}
        onToggle={() => toggle(`${parent}/${group.id}`)}
        onOpen={() => props.onOpen('sensor', group.id)}
        onSettings={() => props.onSettings('sensor', group.id)}
      />
    ))

  const collectorText: Record<string, string> = { connected: '연결됨', connecting: '연결 중', no_data: '데이터 없음', disconnected: '연결 끊김' }

  return (
    <aside className={`sidebar ${props.folding ? 'folding' : ''}`} aria-label="기구·센서" style={{ width: props.width }}>
      <ul className="tree">
        {mechanisms.length === 0 && <li className="tree-empty">등록된 기구 없음</li>}
        {mechanisms.map((mechanism) => {
          const id = tabId('mechanism', mechanism.id)
          const mine = groups.filter((g) => g.mechanismId === mechanism.id)
          const current = props.current.has(id)
          const feedback = feedbackFor(props.state, mechanism)
          const rosReceiving = props.state.feedback?.transport === 'ready' &&
            feedback.status === 'fresh' && feedback.context === 'live' && feedback.latest?.origin === 'ros'
          const mockConnected = mechanism.control.state === 'mock'
          return (
            <li key={mechanism.id}>
              <ul className="tree-group">
                <li
                  className={`tree-row device selectable ${mine.length ? 'draggable' : ''} ${current ? 'current' : ''} ${dropOn === mechanism.id ? 'drop-over' : ''}`}
                  aria-current={current || undefined}
                  draggable={mine.length > 0}
                  title={`${mine.length ? '대시보드로 끌어 놓으면 배정된 센서를 추가합니다 · ' : ''}더블클릭하면 기구 탭을 엽니다`}
                  onDragStart={(event) => dragRow(event, mine.map((g) => g.id))}
                  // A single sensor dropped on a mechanism opens 센서 부착 for it.
                  onDragOver={(event) => {
                    if (!isPanelDrag(event)) return
                    event.preventDefault()
                    event.dataTransfer.dropEffect = 'copy'
                    setDropOn(mechanism.id)
                  }}
                  onDragLeave={(event) => {
                    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDropOn(null)
                  }}
                  onDrop={(event) => {
                    setDropOn(null)
                    const payload = readDrag(event)
                    if (payload?.type !== 'groups' || payload.groupIds.length !== 1) return
                    event.preventDefault()
                    props.onAttach(payload.groupIds[0], mechanism.id)
                  }}
                  onDoubleClick={() => props.onOpen('mechanism', mechanism.id)}
                >
                  <Chevron open={unfolded(id)} label={mechanism.name} onToggle={() => toggle(id)} />
                  <MechanismIcon kind={mechanismKind(mechanism)} className="tree-mech-icon" />
                  <span className="tree-name" title={mechanism.name}>{mechanism.name}</span>
                  <span className="tree-port">{mechanism.control.port ?? mechanism.model}</span>
                  <Gear label={`${mechanism.name} 설정`} onClick={() => props.onSettings('mechanism', mechanism.id)} />
                  <Status
                    health={rosReceiving || mockConnected ? 'ok' : 'none'}
                    text={rosReceiving ? 'ROS 상태 수신 중' : mockConnected ? '제어 연결됨(모의)' : '제어 미연결'}
                  />
                </li>
                {unfolded(id) && (
                  <>
                    {mine.length === 0 && <li className="tree-row array muted">센서 없음</li>}
                    {groupRows(mine, id)}
                  </>
                )}
              </ul>
            </li>
          )
        })}
      </ul>
      {/* Boards share one list. A sensor always stays under its board, and shows under its mechanism too once assigned. */}
      {collectors.length > 0 && (
        <ul className="tree collector">
          {collectors.map((collector) => {
            const id = tabId('collector', collector.key)
            const own = groups.filter((g) => g.board === collector.key)
            // Dragging a mechanism or board adds the same sensors its tab shows.
            const boardGroups = tabGroups(props.state, { kind: 'collector', refId: collector.key })
            const health: Health = props.live(collector.key) ? 'ok' : collector.link === 'disconnected' ? 'none' : 'warn'
            const current = props.current.has(id)
            return (
              <li key={collector.key}>
                {/* A sensor from under a mechanism dropped anywhere on its board (the board row or the sensor rows under
                    it) comes off the mechanism. Sensor drags allow 'copy' only (writeDrag), so the drop asks for copy. */}
                <ul
                  className="tree-group"
                  onDragOver={(event) => {
                    if (!isPanelDrag(event)) return
                    event.preventDefault()
                    event.dataTransfer.dropEffect = 'copy'
                    setDropOn(id)
                  }}
                  onDragLeave={(event) => {
                    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDropOn(null)
                  }}
                  onDrop={(event) => {
                    setDropOn(null)
                    const payload = readDrag(event)
                    const group = payload?.type === 'groups' && payload.groupIds.length === 1 ? groups.find((g) => g.id === payload.groupIds[0]) : undefined
                    if (!group || group.board !== collector.key || !group.mechanismId || group.product) return
                    event.preventDefault()
                    props.onDetach(group.id)
                  }}
                >
                  <li
                    className={`tree-row device selectable ${boardGroups.length ? 'draggable' : ''} ${current ? 'current' : ''} ${dropOn === id ? 'drop-over' : ''}`}
                    aria-current={current || undefined}
                    draggable={boardGroups.length > 0}
                    title={`${boardGroups.length ? '대시보드로 끌어 놓으면 보드의 센서를 추가합니다 · ' : ''}기구의 센서를 놓으면 기구에서 뗍니다 · 더블클릭하면 수집 보드 탭을 엽니다`}
                    onDragStart={(event) => dragRow(event, boardGroups)}
                    onDoubleClick={() => props.onOpen('collector', collector.key)}
                  >
                    {own.length ? <Chevron open={unfolded(id)} label={collector.name} onToggle={() => toggle(id)} /> : <span className="tree-chevron-space" />}
                    <CollectorIcon />
                    <span className="tree-name" title={collector.name}>{collector.name}</span>
                    <span className="tree-port">{collector.port}</span>
                    <Gear label={`${collector.name} 설정`} onClick={() => props.onSettings('collector', collector.key)} />
                    <Status health={health} text={collectorText[collector.link ?? 'connecting']} />
                  </li>
                  {unfolded(id) && groupRows(own, id)}
                </ul>
              </li>
            )
          })}
        </ul>
      )}
    </aside>
  )
}
