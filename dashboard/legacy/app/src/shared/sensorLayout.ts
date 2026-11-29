// 센서 배치의 단일 정의. 손가락·칸 수, 이름, 2×2 위치는 여기서만 정한다.
// 센서(손가락)를 추가하거나 배치가 바뀌면 이 파일만 고친다.

import type { SensorId } from './types'

export interface FingerDef {
  /** 이 손가락의 2×2 센서가 연결된 장비 채널 묶음 */
  sensor: SensorId
  /** 화면에 표시할 이름 */
  name: string
}

export const FINGERS: FingerDef[] = [
  { sensor: 'A', name: '왼쪽' },
  { sensor: 'B', name: '오른쪽' }
]

/** 손가락 하나의 센서 칸 수 (MOT6010 2×2, ch0–3) */
export const CELLS_PER_FINGER = 4

/** 칸 위치 이름과 좌표 (ch0 좌상, ch1 우상, ch2 좌하, ch3 우하). 실제 배치는 기업 확인 필요 */
export const CELL_POS_NAME = ['좌상', '우상', '좌하', '우하']
export const CELL_GRID: [number, number][] = [
  [-1, -1],
  [1, -1],
  [-1, 1],
  [1, 1]
]

export const TOTAL_CELLS = FINGERS.length * CELLS_PER_FINGER

/** 전체 칸 번호 c(0..TOTAL_CELLS-1) ↔ 손가락 f, 채널 ch */
export const fingerOf = (c: number): number => Math.floor(c / CELLS_PER_FINGER)
export const chOf = (c: number): number => c % CELLS_PER_FINGER
export const cellIndex = (f: number, ch: number): number => f * CELLS_PER_FINGER + ch
export const cellsOf = (f: number): number[] => Array.from({ length: CELLS_PER_FINGER }, (_, ch) => cellIndex(f, ch))
export const fingerIndexOfSensor = (s: SensorId): number => FINGERS.findIndex((f) => f.sensor === s)
export const cellName = (c: number): string => `${FINGERS[fingerOf(c)].name} ch${chOf(c)}`
