import { describe, expect, it } from 'vitest'
import { encodeSettings, parseCommand, parseLine } from './protocol'

describe('parseLine', () => {
  it('4채널 CSV 행을 채널별로 나눈다', () => {
    const m = parseLine('A', '12340,-18,6,142,37,91,1,2,140,36,120,0,0,0,0,255,3,-4,141,35,118')
    expect(m?.type).toBe('frame')
    if (m?.type !== 'frame') return
    expect(m.frame.timeMs).toBe(12340)
    expect(m.frame.channels).toHaveLength(4)
    expect(m.frame.channels[0]).toMatchObject({ dx: -18, dy: 6, iqa: 91, ok: true })
  })

  it('0,0,0,0,255는 읽기 실패로 표시한다', () => {
    const m = parseLine('B', '1,0,0,0,0,255,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1')
    if (m?.type !== 'frame') throw new Error('frame expected')
    expect(m.frame.channels[0].ok).toBe(false)
    expect(m.frame.channels[1].ok).toBe(true)
  })

  it('단일 센서(6열) 출력도 읽는다', () => {
    const m = parseLine('A', '12340,-18,6,142,37,91')
    expect(m?.type === 'frame' && m.frame.channels.length).toBe(1)
  })

  it('설명 줄과 헤더, 깨진 줄', () => {
    expect(parseLine('A', '# sensor=0 mux_channel=0 init=ok')?.type).toBe('info')
    expect(parseLine('A', 'time_ms,ch0_dx,ch0_dy,ch0_frame_avg,ch0_shutter,ch0_iqa')).toBeNull()
    expect(parseLine('A', '123,4,5')).toBeNull()
    expect(parseLine('A', '')).toBeNull()
  })

  it('$GRIP 줄 (통신 규격 가안)', () => {
    const m = parseLine('A', '$GRIP,1,9.0,1,6.2')
    expect(m).toEqual({ type: 'grip', status: { gripping: true, gapMm: 9, corrections: 1, latencyMs: 6.2 } })
    const n = parseLine('A', '$GRIP,0,14.0,0,-')
    expect(n?.type === 'grip' && n.status.latencyMs).toBeNull()
  })
})

describe('commands', () => {
  it('설정 명령을 만들고 다시 읽는다', () => {
    const line = encodeSettings({ ratio: 0.9, warn: 12, slip: 25, rateHz: 100, initGapMm: 10, autoCorrect: true })
    expect(line).toBe('$SET,ratio=0.90,warn=12,slip=25,rate=100,auto=1\n')
    expect(parseCommand(line)).toEqual({ cmd: 'SET', args: { ratio: '0.90', warn: '12', slip: '25', rate: '100', auto: '1' } })
  })
})
