// 고속 데이터(100 Hz × 칸 수)는 React 상태 밖의 링 버퍼에 보관한다.
// 캔버스와 그래프는 requestAnimationFrame마다 여기서 직접 읽는다.

import { speedOf } from '@shared/detect'
import { CELLS_PER_FINGER, FINGERS, TOTAL_CELLS, cellIndex, fingerIndexOfSensor } from '@shared/sensorLayout'
import type { GripStatus, SensorFrame, SensorId } from '@shared/types'
import { ARROW_AVG_SAMPLES, BUFFER_LEN } from '../config'
import { NO_HOLD, nextHold, type Hold, type Thresholds } from './judge'

export const live = {
  /** 칸별 이동량 기록 (null = 읽기 실패) */
  spd: Array.from({ length: TOTAL_CELLS }, () => new Array<number | null>(BUFFER_LEN).fill(0)),
  /** 칸별 최근 (dx, dy) — 화살표용 */
  vec: Array.from({ length: TOTAL_CELLS }, () => [] as [number, number][]),
  iqa: new Array<number>(TOTAL_CELLS).fill(0),
  hold: Array.from({ length: TOTAL_CELLS }, (): Hold => NO_HOLD),
  grip: { gripping: false, gapMm: 10, corrections: 0, latencyMs: null } as GripStatus,
  /** 그리퍼 그림의 집게 간격 (부드럽게 따라가는 표시값) */
  gapShown: 10,
  /** 보정 시점 (첫 손가락 버퍼 끝에서 몇 칸 전인지) */
  marks: [] as number[],
  hasData: false,
  frames: Object.fromEntries(FINGERS.map((f) => [f.sensor, 0])) as Record<SensorId, number>
}

export const latestSpeed = (c: number): number | null => live.spd[c][BUFFER_LEN - 1]

/** 칸의 최근 평균 이동 벡터 */
export function avgVec(c: number): [number, number] | null {
  const a = live.vec[c]
  if (!a.length) return null
  let x = 0
  let y = 0
  for (const p of a) {
    x += p[0]
    y += p[1]
  }
  return [x / a.length, y / a.length]
}

/** 센서 한 스캔을 버퍼에 넣는다 */
export function pushFrame(frame: SensorFrame, th: Thresholds, now: number): void {
  const f = fingerIndexOfSensor(frame.sensor)
  if (f < 0) return
  live.frames[frame.sensor]++
  live.hasData = true
  frame.channels.slice(0, CELLS_PER_FINGER).forEach((ch, i) => {
    const c = cellIndex(f, i)
    const v = speedOf(ch)
    live.spd[c].push(v)
    live.spd[c].shift()
    live.iqa[c] = ch.iqa
    if (v === null) {
      live.vec[c] = []
      return
    }
    live.vec[c].push([ch.dx, ch.dy])
    if (live.vec[c].length > ARROW_AVG_SAMPLES) live.vec[c].shift()
    if (live.grip.gripping) live.hold[c] = nextHold(live.hold[c], v, th, now)
  })
  // 보정 표시선은 첫 손가락 스캔 기준으로 왼쪽으로 민다
  if (f === 0) live.marks = live.marks.map((x) => x - 1).filter((x) => x >= 0)
}

/** 지난 측정 이후 받은 스캔 수 (센서 중 가장 많은 값)를 돌려주고 초기화 */
export function takeFrameCount(): number {
  const r = Math.max(0, ...Object.values(live.frames))
  for (const k of Object.keys(live.frames) as SensorId[]) live.frames[k] = 0
  return r
}
