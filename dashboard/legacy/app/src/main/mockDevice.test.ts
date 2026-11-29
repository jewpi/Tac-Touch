import { describe, expect, it } from 'vitest'
import { parseLine } from '@shared/protocol'
import { MockDevice } from './mockDevice'

function run(seconds: number): { grips: string[]; slipCorrections: number; failures: number } {
  const grips: string[] = []
  let failures = 0
  const dev = new MockDevice((s, line) => {
    if (line.startsWith('$GRIP')) grips.push(line)
    const m = parseLine(s, line)
    if (m?.type === 'frame') failures += m.frame.channels.filter((c) => !c.ok).length
  })
  // 타이머 없이 스캔만 직접 돌린다
  const d = dev as unknown as { scan: () => void; sendGrip: (f: boolean) => void }
  d.sendGrip(true)
  for (let i = 0; i < seconds * 100; i++) d.scan()
  const last = grips.at(-1) ?? ''
  return { grips, slipCorrections: Number(last.split(',')[3] ?? 0), failures }
}

describe('MockDevice 시나리오', () => {
  it('시작하면 파지 중이다', () => {
    expect(run(1).grips[0]).toMatch(/^\$GRIP,1,10\.0,0,/)
  })
  it('12초 안에 왼쪽 미끄러짐으로 1회 보정한다', () => {
    expect(run(12).slipCorrections).toBe(1)
  })
  it('30초면 보정 2회, 오른쪽 ch2 읽기 실패가 나온다', () => {
    const r = run(30)
    expect(r.slipCorrections).toBe(2)
    expect(r.failures).toBeGreaterThan(0)
  })
  it('35초에는 놓은 상태', () => {
    const r = run(35)
    expect(r.grips.at(-1)).toMatch(/^\$GRIP,0,14\.0/)
  })
})
