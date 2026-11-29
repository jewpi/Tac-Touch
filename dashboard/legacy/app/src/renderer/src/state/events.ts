// 이벤트 목록에 남길 일을 판단한다 (상태가 바뀐 순간만 기록).

import { FINGERS, TOTAL_CELLS, cellName, fingerOf } from '@shared/sensorLayout'
import type { GripStatus } from '@shared/types'
import { MAX_CORRECTIONS, WARN_EVENT_COOLDOWN_MS } from '../config'
import { useStore, type EventSeverity } from './store'

export function emit(sev: EventSeverity, msg: string, sub = ''): void {
  useStore.getState().addEvent(sev, msg, sub)
}

const faultPrev = new Array<boolean>(TOTAL_CELLS).fill(false)
const lastWarnAt = new Array<number>(FINGERS.length).fill(-1e9)

/** 칸별 읽기 실패가 시작되거나 끝난 순간 */
export function trackFaults(isFault: boolean[]): void {
  isFault.forEach((f, c) => {
    if (f === faultPrev[c]) return
    if (f) emit('fault', `읽기 실패 · ${cellName(c)}`, '0,0,0,0,255 수신')
    else emit('ok', `읽기 복구 · ${cellName(c)}`)
    faultPrev[c] = f
  })
}

/** 전조인 손가락 (같은 손가락은 일정 시간 안에 다시 기록하지 않음) */
export function trackWarn(warnFingers: number[], texts: string[], now: number): void {
  for (const f of warnFingers) {
    if (now - lastWarnAt[f] <= WARN_EVENT_COOLDOWN_MS) continue
    lastWarnAt[f] = now
    emit('warn', `전조 · ${FINGERS[f].name} 손가락`, texts[f])
  }
}

export function gripChanged(s: GripStatus): void {
  emit('info', s.gripping ? '파지 시작' : '물체 놓기', `간격 ${s.gapMm.toFixed(1)} mm`)
}

export function slipCorrected(prev: GripStatus, s: GripStatus, fastestCell: number, fastestSpeed: number): void {
  const f = FINGERS[fingerOf(fastestCell)]
  emit('slip', `미끄러짐 · ${f.name} 손가락`, `최대 이동량 ${Math.round(fastestSpeed)} · ${cellName(fastestCell)}`)
  emit(
    'slip',
    `자동 보정 ${prev.gapMm.toFixed(1)} → ${s.gapMm.toFixed(1)} mm`,
    `감지 후 ${s.latencyMs ?? '—'} ms · ${s.corrections}/${MAX_CORRECTIONS}회`
  )
}
