// 화면 표시용 계산. 실제 미끄러짐 판정·보정은 MCU가 담당하고,
// 여기서는 받은 dx, dy로 칸별 이동량과 손가락의 미끄러짐 형태를 계산한다.

import { CELL_GRID, CELLS_PER_FINGER } from './sensorLayout'
import type { ChannelSample } from './types'

/** 칸 하나의 이동량 √(dx²+dy²). 읽기 실패면 null */
export function speedOf(c: ChannelSample): number | null {
  return c.ok ? Math.hypot(c.dx, c.dy) : null
}

export interface SlipShape {
  kind: 'none' | 'partial' | 'rotate' | 'move'
  activeChannels: number[]
  validCount: number
  dir?: '위' | '아래' | '왼쪽' | '오른쪽'
  clockwise?: boolean
}

function movementDirection(mx: number, my: number): SlipShape['dir'] {
  if (Math.abs(my) >= Math.abs(mx)) return my > 0 ? '아래' : '위'
  return mx > 0 ? '오른쪽' : '왼쪽'
}

/** 손가락 하나(2×2 칸)의 최근 평균 벡터로 미끄러짐 형태를 판단 */
export function slipShape(vectors: ([number, number] | null)[], warn: number): SlipShape {
  let valid = 0
  let mx = 0
  let my = 0
  let curl = 0
  const active: number[] = []
  vectors.forEach((v, i) => {
    if (!v) return
    valid++
    if (Math.hypot(v[0], v[1]) >= warn) active.push(i)
    mx += v[0]
    my += v[1]
    curl += (CELL_GRID[i][0] * v[1] - CELL_GRID[i][1] * v[0]) / Math.SQRT2
  })
  const n = valid || 1
  mx /= n
  my /= n
  curl /= n
  if (!active.length) return { kind: 'none', activeChannels: [], validCount: valid }
  if (active.length <= 2 && valid >= 3) return { kind: 'partial', activeChannels: active, validCount: valid }
  if (Math.abs(curl) > Math.hypot(mx, my)) return { kind: 'rotate', activeChannels: active, validCount: valid, clockwise: curl > 0 }
  const dir = movementDirection(mx, my)
  return { kind: 'move', activeChannels: active, validCount: valid, dir }
}

export function describeShape(s: SlipShape): string {
  switch (s.kind) {
    case 'none':
      return s.validCount < CELLS_PER_FINGER ? `${CELLS_PER_FINGER - s.validCount}칸 읽기 실패 · ${s.validCount}칸으로 감지` : '움직임 없음'
    case 'partial':
      return '부분 미끄러짐 · ' + s.activeChannels.map((c) => 'ch' + c).join(', ')
    case 'rotate':
      return '회전 · ' + (s.clockwise ? '시계' : '반시계') + ' 방향'
    case 'move':
      return `이동 · ${s.dir}로 밀림`
  }
}
