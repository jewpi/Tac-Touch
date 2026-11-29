// 장비 메시지를 받아 버퍼·상태·이벤트로 나눠 보내는 연결부.
//   ingest()   : 메시지가 올 때마다 (16 ms 묶음)
//   evaluate() : 초당 약 8번, 상태 줄·손가락 상태·이벤트를 계산해 store로 넘김

import { slipShape } from '@shared/detect'
import { FINGERS, TOTAL_CELLS, cellName, cellsOf, chOf, fingerOf } from '@shared/sensorLayout'
import type { CellState, DeviceMessage, GripStatus } from '@shared/types'
import { BUFFER_LEN, SLIP_LATCH_MS } from '../config'
import { avgVec, latestSpeed, live, pushFrame, takeFrameCount } from './buffers'
import { emit, gripChanged, slipCorrected, trackFaults, trackWarn } from './events'
import { cellStateOf, computeVerdict, fingerText, worstState } from './judge'
import { useStore } from './store'

let slipLatchUntil = 0
let slipText = ''
const lastShapeText = FINGERS.map(() => '움직임 없음')

export function cellState(c: number, now = performance.now()): CellState {
  return cellStateOf(latestSpeed(c), live.grip.gripping, live.hold[c], now)
}

export function fingerState(f: number): CellState {
  const now = performance.now()
  return worstState(cellsOf(f).map((c) => cellState(c, now)))
}

// ---------- 수신 ----------
export function ingest(msgs: DeviceMessage[]): void {
  const now = performance.now()
  const st = useStore.getState()
  for (const m of msgs) {
    switch (m.type) {
      case 'frame':
        pushFrame(m.frame, st.applied, now)
        break
      case 'grip':
        onGrip(m.status, now)
        break
      case 'ack':
        st.onAck(m.what)
        break
      case 'link':
        st.setLink(m.sensor, m.connected, m.label)
        break
      case 'info':
        if (m.text.startsWith('시리얼 오류')) emit('fault', m.text)
        break
    }
  }
}

function onGrip(s: GripStatus, now: number): void {
  const prev = live.grip
  if (s.gripping !== prev.gripping) gripChanged(s)
  if (s.gripping && s.corrections > prev.corrections) {
    // MCU가 보정함 → 가장 빠른 칸의 손가락을 원인으로 표시
    let best = 0
    let bv = -1
    for (let c = 0; c < TOTAL_CELLS; c++) {
      const v = latestSpeed(c)
      if (v !== null && v > bv) {
        bv = v
        best = c
      }
    }
    slipLatchUntil = now + SLIP_LATCH_MS
    slipText = `${FINGERS[fingerOf(best)].name} 손가락에서 감지 · 간격 ${prev.gapMm.toFixed(1)} → ${s.gapMm.toFixed(1)} mm로 보정`
    live.marks.push(BUFFER_LEN - 1)
    slipCorrected(prev, s, best, bv)
  }
  live.grip = s
}

// ---------- 판정 ----------
export function evaluate(): void {
  const st = useStore.getState()
  const now = performance.now()
  const gripping = live.grip.gripping

  const isFault = Array.from({ length: TOTAL_CELLS }, (_, c) => latestSpeed(c) === null)
  trackFaults(isFault)

  const fingerStates = FINGERS.map((_, f) => fingerState(f))
  const fingers = FINGERS.map((_, f) => {
    const cells = cellsOf(f)
    const shape = slipShape(cells.map(avgVec), st.applied.warn)
    const active = cells.filter((c) => {
      const cs = cellState(c, now)
      return cs === 'warn' || cs === 'slip'
    })
    const r = fingerText(gripping, fingerStates[f], shape, lastShapeText[f], active.map(chOf))
    lastShapeText[f] = r.last
    return { state: fingerStates[f], text: r.text }
  })

  const slipLatched = now < slipLatchUntil ? slipText : null
  const warnFingers = fingerStates.map((s, f) => (s === 'warn' ? f : -1)).filter((f) => f >= 0)
  if (gripping && !slipLatched && warnFingers.length)
    trackWarn(
      warnFingers,
      fingers.map((x) => x.text),
      now
    )

  const verdict = computeVerdict({
    connected: Object.values(st.links).some((l) => l.connected),
    hasData: live.hasData,
    gripping,
    slipLatched,
    fingerNames: FINGERS.map((f) => f.name),
    fingerStates,
    fingerTexts: fingers.map((x) => x.text),
    faultCellNames: isFault.flatMap((f, c) => (f ? [cellName(c)] : [])),
    corrections: live.grip.corrections,
    gapMm: live.grip.gapMm
  })

  st.setSnapshot({ verdict, fingers, grip: { ...live.grip }, okCells: isFault.filter((f) => !f).length })
}

/** 수신율 측정 (1초마다). 정지 함수를 돌려준다 */
export function startRateMeter(): () => void {
  const t = setInterval(() => useStore.getState().setRate(takeFrameCount()), 1000)
  return () => clearInterval(t)
}
