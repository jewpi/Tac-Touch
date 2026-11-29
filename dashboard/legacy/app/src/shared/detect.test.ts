import { describe, expect, it } from 'vitest'
import { slipShape } from './detect'
import { CELLS_PER_FINGER } from './sensorLayout'

describe('slipShape 이동 방향', () => {
  it.each([
    [0, 12, '아래'],
    [0, -12, '위'],
    [12, 0, '오른쪽'],
    [-12, 0, '왼쪽'],
    [12, 12, '아래'],
    [-12, -12, '위']
  ] as const)('모든 칸이 (%i, %i)로 이동하면 %s 방향이다', (dx, dy, dir) => {
    const vectors = Array.from({ length: CELLS_PER_FINGER }, (): [number, number] => [dx, dy])
    expect(slipShape(vectors, 10)).toEqual({
      kind: 'move',
      activeChannels: [0, 1, 2, 3],
      validCount: CELLS_PER_FINGER,
      dir
    })
  })

  it('전조 기준 미만의 이동을 방향 있는 미끄러짐으로 표시하지 않는다', () => {
    const vectors = Array.from({ length: CELLS_PER_FINGER }, (): [number, number] => [1, 1])
    expect(slipShape(vectors, 10)).toEqual({ kind: 'none', activeChannels: [], validCount: CELLS_PER_FINGER })
  })
})
