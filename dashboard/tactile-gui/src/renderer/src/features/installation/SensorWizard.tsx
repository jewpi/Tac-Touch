// 센서 추가 (wireframe 2-1 / 2-13, S15P31C105-221): one panel with the board's channels as cards (press or drag across
// them to pick several; the pick order fills the array's cells), one sensor kind, the array shape and an optional
// mechanism, which then continues in 센서 부착. Adding sensors selects channels the board already sends; it does not change the MCU
// collection list (GUI-화면-계약 5.2). Adding only stores the observation setup; the panel then closes.

import { useGuiPanel } from '../../shared/ui/guiPanels'
import { useEffect, useRef, useState, type Dispatch, type PointerEvent, type ReactElement } from 'react'
import { NumberInput } from '../../shared/ui/NumberInput'
import { kindOf, lastSensorNumber, SENSOR_KINDS, toView, usedChannels, type Action, type AppState, type SensorKind } from '../../state/app'
import { CloseIcon, CollectorIcon } from '../../icons'
import { MechanismSelect } from '../mechanisms/MechanismDialogs'
import { Hint } from '../../shared/ui/Dialog'
import { rawVector } from '../../core/sensorMessage'
import { isLive } from '../../model/status'
import { displayMagnitude } from '../monitoring/deadband'

const NEW_BOARD = '__new'
const REACT_COUNTS = 4 // ponytail: highlight threshold for "반응" in counts; display hint only
const BAR_FULL = 40 // ponytail: |v| in counts that fills a card's value bar; display hint only
const MAX_SIDE = 8

export interface SweepHandlers {
  'data-sweep': number
  onPointerDown: (event: PointerEvent) => void
}

const SWEEP_STEP = 6 // px between hit tests along the pointer's path, well under a card or chip's width

/**
 * Press-and-sweep selection: pressing an item toggles it, and every item the pressed pointer passes over gets the same
 * new state, so several channels are picked (or dropped) in one drag. The path between two pointer events is hit-tested
 * every few pixels, so a quick swipe does not skip an item. `set` must be idempotent.
 */
export function useSweep(isOn: (id: number) => boolean, set: (id: number, on: boolean) => void): (id: number) => SweepHandlers {
  const mode = useRef<boolean | null>(null)
  const last = useRef({ x: 0, y: 0 })
  const apply = useRef(set)
  apply.current = set
  useEffect(() => {
    const hit = (x: number, y: number): void => {
      const item = document.elementFromPoint(x, y)?.closest<HTMLElement>('[data-sweep]')
      if (item) apply.current(Number(item.dataset.sweep), mode.current!)
    }
    const move = (event: globalThis.PointerEvent): void => {
      if (mode.current === null) return
      const { x, y } = last.current
      const steps = Math.ceil(Math.hypot(event.clientX - x, event.clientY - y) / SWEEP_STEP)
      for (let i = 1; i <= steps; i++) hit(x + ((event.clientX - x) * i) / steps, y + ((event.clientY - y) * i) / steps)
      last.current = { x: event.clientX, y: event.clientY }
    }
    const end = (): void => {
      mode.current = null
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', end)
    window.addEventListener('pointercancel', end)
    return () => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', end)
      window.removeEventListener('pointercancel', end)
    }
  }, [])
  return (id) => ({
    'data-sweep': id,
    onPointerDown: (event) => {
      if (event.button !== 0) return
      mode.current = !isOn(id)
      last.current = { x: event.clientX, y: event.clientY }
      set(id, mode.current)
    }
  })
}

export function SensorWizard(props: {
  state: AppState
  deadband: number
  dispatch: Dispatch<Action>
  /** Show a board's connection (its key) or connect a new one (null). */
  onConnectBoard: (board: string | null) => void
  /** After adding with a mechanism: 센서 부착 for the (first) new sensor on it. */
  onAttach: (groupId: string, mechanismId: string) => void
  /** Board to start with (센서 추가 from 장치 설정). */
  board?: string
  onClose: () => void
}): ReactElement {
  const { state } = props
  const [boardKey, setBoardKey] = useState<string | null>(props.board ?? null)
  // A board connected while the wizard is open (+ 새 수집 보드 연결) becomes the chosen one.
  const boardCount = useRef(state.collectors.length)
  useEffect(() => {
    if (state.collectors.length > boardCount.current) {
      setBoardKey(state.collectors.at(-1)!.key)
      setPicked([])
    }
    boardCount.current = state.collectors.length
  }, [state.collectors.length])
  // The chosen board, else the first receiving one (a board connected while the wizard is open counts too).
  const collector =
    state.collectors.find((c) => c.key === boardKey) ?? state.collectors.find((c) => c.link === 'connected') ?? state.collectors[0]
  const values = (collector && state.values[collector.key]) ?? {}
  // One sensor kind for what is added now (shear unless chosen).
  const [kind, setKind] = useState<SensorKind>('shear')
  const [mode, setMode] = useState<'array' | 'single'>('array')
  const [rows, setRows] = useState(2)
  const [cols, setCols] = useState(2)
  // Channels in pick order: an array fills its cells row-major in this order; 각각 단일 makes each a 1×1 sensor.
  // A cell emptied by taking a channel out is filled by the next pick.
  const [picked, setPicked] = useState<(number | null)[]>([])
  // 기구 배정: the mechanism to attach to (its link is chosen in 센서 부착), or none.
  const [target, setTarget] = useState('')

  const used = collector ? usedChannels(state, collector.key) : new Set<number>()
  // Every channel in the board's header that no sensor uses, receiving or not (a silent one can still be placed).
  useGuiPanel({ id: 'sensor_wizard', title: '센서 추가', kind: 'view', close: props.onClose,
    closeReason: () => picked.some((channel) => channel !== null) || kind !== 'shear' || mode !== 'array' ||
      rows !== 2 || cols !== 2 || target !== '' ? 'unsaved_edits' : undefined })
  const available = collector?.channels.filter((id) => !used.has(id)) ?? []
  const boardReady = collector?.link === 'connected' || collector?.link === 'no_data'
  const size = mode === 'array' ? rows * cols : available.length
  const cellsOf = (list: (number | null)[]): (number | null)[] => Array.from({ length: size }, (_, i) => list[i] ?? null)
  const cells = cellsOf(picked)
  const placed = cells.filter((id): id is number => id !== null && available.includes(id))
  const n = placed.length
  const done = mode === 'array' ? n === rows * cols : n > 0

  // Picking places a channel in the first empty cell; dropping it empties its cell. Several picks can land between
  // renders during a sweep, so this works on the latest list.
  const setPlaced = (id: number, on: boolean): void =>
    setPicked((list) => {
      const current = cellsOf(list)
      const at = current.indexOf(id)
      if (!on) return at < 0 ? list : current.map((c, i) => (i === at ? null : c))
      const free = current.indexOf(null)
      return at >= 0 || free < 0 ? list : current.map((c, i) => (i === free ? id : c))
    })
  const sweep = useSweep((id) => cells.includes(id), setPlaced)
  // 순서대로 채우기: free channels by number, row-major (2×2: ch0 ch1 / ch2 ch3). This matches the estimated layout of
  // 데이터 형식 3절 until the real chip positions are confirmed.
  const fillInOrder = (): void => setPicked([...available].sort((a, b) => a - b).slice(0, rows * cols))
  const reshape = (r: number, c: number): void => {
    setRows(r)
    setCols(c)
    setPicked(placed.slice(0, r * c))
  }
  const kindLabel = kindOf(kind).label

  const apply = (): void => {
    const base = { board: collector!.key, mechanismId: target || null, link: null }
    const kindsOf = (channels: number[]): Record<number, SensorKind> => Object.fromEntries(channels.map((id) => [id, kind]))
    const groups =
      mode === 'array'
        ? [{ channels: placed, rows, cols, kinds: kindsOf(placed), ...base }]
        : placed.map((id) => ({ channels: [id], rows: 1, cols: 1, kinds: kindsOf([id]), ...base }))
    // No completion step: the new sensor's tab opens on its own.
    const first = `S${lastSensorNumber(state) + 1}` // the id groups/add gives the first new sensor
    props.dispatch({ type: 'groups/add', groups })
    props.onClose()
    if (target) props.onAttach(first, target)
  }

  const magnitude = (id: number): number => {
    const v = collector && isLive(toView(state, true, null, collector.key)) ? rawVector(values[id]) : null
    return v ? displayMagnitude(Math.hypot(v.dx, v.dy), props.deadband) : 0
  }
  const strongest = available.reduce<number | null>((best, id) => (magnitude(id) > (best === null ? REACT_COUNTS : magnitude(best)) ? id : best), null)

  // Board picker; changing the board clears the placement. Its last entry connects another board (장치 연결).
  const boardLine = collector && (
    <div className="inline wizard-board">
      <span className="wizard-label">수집 보드</span>
      <select
        className="text-input mono"
        aria-label="수집 보드"
        value={collector.key}
        onChange={(event) => {
          if (event.target.value === NEW_BOARD) return props.onConnectBoard(null)
          setBoardKey(event.target.value)
          setPicked([])
        }}
      >
        {state.collectors.map((c) => (
          <option key={c.key} value={c.key}>
            {c.name} · {c.port}
          </option>
        ))}
        <option value={NEW_BOARD}>+ 새 수집 보드 연결…</option>
      </select>
    </div>
  )

  let body: ReactElement
  let footer: ReactElement | null = null
  if (!boardReady) {
    body = (
      <>
        {boardLine}
        <div className="wizard-empty">
          <CollectorIcon tier="G" />
          <strong>{collector ? '수집 보드에서 값을 받지 못하고 있습니다' : '연결된 수집 보드가 없습니다'}</strong>
          <span>{collector ? '장치 연결 상태를 확인하세요' : '센서 값을 받을 보드를 먼저 연결하세요'}</span>
          <button type="button" className="btn primary small" onClick={() => props.onConnectBoard(collector?.key ?? null)}>
            {collector ? '연결 상태 보기' : '수집 보드 연결'}
          </button>
        </div>
      </>
    )
  } else {
    body = (
      <>
        {boardLine}
        <div className="wizard-section">
          <div className="wizard-label-row">
            <span className="wizard-label">
              채널
              <Hint text="카드를 누르거나 누른 채 끌어서 여러 채널을 한 번에 고릅니다. 고른 순서대로 배열 칸이 왼쪽 위부터 채워지고, 다시 누르면 빠집니다. 센서를 누르면 가장 크게 반응하는 채널이 파란 테두리로 표시됩니다." />
            </span>
            <select className="kind-select" aria-label="센서 종류" title="추가할 센서의 종류" value={kind} onChange={(event) => setKind(event.target.value as SensorKind)}>
              {SENSOR_KINDS.map((k) => (
                <option key={k.id} value={k.id}>
                  {k.label}
                </option>
              ))}
            </select>
          </div>
          {available.length === 0 ? (
            <p className="muted" title="이 보드의 모든 채널이 이미 센서에 쓰였습니다">
              추가할 수 있는 채널이 없습니다
            </p>
          ) : (
            <div className="channel-cards" role="group" aria-label="채널">
              {available.map((id) => {
                const order = cells.indexOf(id)
                const detail = collector!.layout.find((l) => l.channel_id === id)
                return (
                  // The card of the input that moves most stays highlighted, so pressing a sensor shows which one it is.
                  <div
                    key={id}
                    role="button"
                    tabIndex={0}
                    aria-pressed={order >= 0}
                    className={`channel-card ${strongest === id ? 'reacting' : ''} ${order >= 0 ? 'placed' : ''}`}
                    title={`${detail ? `MUX ${detail.mux} · CH${detail.mux_channel}` : ''}${strongest === id ? ' · 반응' : ''}`}
                    {...sweep(id)}
                    onKeyDown={(event) => {
                      if (event.key !== 'Enter' && event.key !== ' ') return
                      event.preventDefault()
                      setPlaced(id, order < 0)
                    }}
                  >
                    <span className="channel-card-head">
                      <strong className="mono">ch{id}</strong>
                      <span className="channel-order mono">{order >= 0 ? order + 1 : ''}</span>
                    </span>
                    <span className="channel-bar" aria-hidden="true">
                      <span style={{ width: `${Math.min(100, (magnitude(id) / BAR_FULL) * 100)}%` }} />
                    </span>
                  </div>
                )
              })}
            </div>
          )}
        </div>
        <div className="wizard-section">
          <div className="inline wizard-shape">
            <div className="segmented small" role="tablist" aria-label="배치 방식">
              <button type="button" role="tab" aria-selected={mode === 'array'} title="고른 채널을 행×열 배열 센서 하나로 묶습니다" onClick={() => setMode('array')}>
                배열
              </button>
              <button type="button" role="tab" aria-selected={mode === 'single'} title="고른 채널마다 1×1 센서를 만듭니다" onClick={() => setMode('single')}>
                각각 단일
              </button>
            </div>
            {mode === 'array' && (
              <span className="inline push-right">
                <NumberInput className="num-input" aria-label="행" min={1} max={MAX_SIDE} value={rows} onValue={(value) => reshape(clampSide(value), cols)} />
                ×
                <NumberInput className="num-input" aria-label="열" min={1} max={MAX_SIDE} value={cols} onValue={(value) => reshape(rows, clampSide(value))} />
              </span>
            )}
          </div>
          {mode === 'array' && (
            <div className="inline wizard-preview">
              <div className="layout-preview" style={{ gridTemplateColumns: `repeat(${cols}, 28px)`, gridAutoRows: '28px' }} role="group" aria-label={`배열 ${rows}×${cols}`}>
                {cells.map((id, i) =>
                  id !== null ? (
                    <button key={i} type="button" className="layout-cell mono" title={`ch${id} · 눌러서 빼기`} onClick={() => setPlaced(id, false)}>
                      {id}
                    </button>
                  ) : (
                    <span key={i} className="layout-cell empty" />
                  )
                )}
              </div>
              <button type="button" className="btn small push-right" title="안 쓴 채널을 번호순으로 왼쪽 위부터 채웁니다(2×2면 ch0 ch1 / ch2 ch3, 추정 배치)" onClick={fillInOrder}>
                순서대로 채우기
              </button>
            </div>
          )}
        </div>
        <div className="inline wizard-board">
          <label className="wizard-label" htmlFor="wizard-mechanism" title="고르면 추가한 뒤 센서 부착 창에서 붙일 링크·면·위치를 정합니다. 나중에 센서 설정에서 바꿀 수도 있습니다.">
            기구 배정
          </label>
          <MechanismSelect id="wizard-mechanism" mechanisms={state.mechanisms} value={target} onChange={setTarget} />
        </div>
      </>
    )
    footer = (
      <>
        <span className="muted">{mode === 'array' ? `${n}/${rows * cols}칸 · ${kindLabel}` : `${n}개 · ${kindLabel}`}</span>
        <button
          type="button"
          className="btn primary small"
          disabled={!done}
          title={done ? undefined : mode === 'array' ? '배열의 모든 칸을 채우세요' : '채널을 고르세요'}
          onClick={apply}
        >
          {target ? '추가하고 부착' : '추가'}
        </button>
      </>
    )
  }

  return (
    <section className="wizard" aria-label="센서 추가">
      <header className="wizard-head">
        <strong>센서 추가</strong>
        <button type="button" className="icon-button" aria-label="센서 추가 닫기" onClick={props.onClose}>
          <CloseIcon />
        </button>
      </header>
      <div className="wizard-body">{body}</div>
      {footer && <footer className="wizard-foot">{footer}</footer>}
    </section>
  )
}

const clampSide = (value: number): number => Math.min(MAX_SIDE, Math.max(1, Math.round(value) || 1))
