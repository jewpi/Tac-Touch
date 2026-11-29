import { describe, expect, it } from 'vitest'
import type { SlipShape } from '@shared/detect'
import { HOLD_SLIP_MS, HOLD_WARN_MS } from '../config'
import { NO_HOLD, cellStateOf, computeVerdict, fingerText, nextHold, worstState, type VerdictInput } from './judge'

const th = { warn: 12, slip: 25 }

describe('nextHold · cellStateOf', () => {
  it('기준을 넘으면 전조·미끄러짐 색을 일정 시간 유지한다', () => {
    const w = nextHold(NO_HOLD, 15, th, 1000)
    expect(w).toEqual({ s: 'warn', until: 1000 + HOLD_WARN_MS })
    const s = nextHold(w, 30, th, 1100)
    expect(s).toEqual({ s: 'slip', until: 1100 + HOLD_SLIP_MS })
    // 미끄러짐 유지 중에는 전조로 내려가지 않는다
    expect(nextHold(s, 15, th, 1200)).toBe(s)
    // 기준 미만이면 이전 상태 그대로
    expect(nextHold(NO_HOLD, 3, th, 1000)).toBe(NO_HOLD)
  })

  it('칸 상태: 읽기 실패 > 비접촉 > 유지 중인 색 > 정상', () => {
    const hold = { s: 'warn' as const, until: 2000 }
    expect(cellStateOf(null, true, hold, 1000)).toBe('fault')
    expect(cellStateOf(5, false, hold, 1000)).toBe('idle')
    expect(cellStateOf(5, true, hold, 1000)).toBe('warn')
    expect(cellStateOf(5, true, hold, 3000)).toBe('ok')
  })

  it('손가락 상태는 가장 심각한 칸을 따른다', () => {
    expect(worstState(['ok', 'warn', 'ok', 'ok'])).toBe('warn')
    expect(worstState(['ok', 'fault', 'slip', 'ok'])).toBe('slip')
    expect(worstState([])).toBe('idle')
  })
})

describe('fingerText', () => {
  const none: SlipShape = { kind: 'none', activeChannels: [], validCount: 4 }
  const partial: SlipShape = { kind: 'partial', activeChannels: [2, 3], validCount: 4 }

  it('움직임이 있으면 형태를 보여주고 기억한다', () => {
    const r = fingerText(true, 'warn', partial, '움직임 없음', [2, 3])
    expect(r.text).toBe('부분 미끄러짐 · ch2, ch3')
    expect(r.last).toBe('부분 미끄러짐 · ch2, ch3')
  })

  it('색은 남았는데 지금 움직임이 없으면 마지막 형태를 보여준다', () => {
    expect(fingerText(true, 'slip', none, '이동 · 아래로 밀림', []).text).toBe('이동 · 아래로 밀림')
  })

  it('처음부터 형태가 없으면 기준을 넘은 칸을 알려준다', () => {
    expect(fingerText(true, 'warn', none, '움직임 없음', [2]).text).toBe('ch2에서 감지')
  })

  it('파지하지 않으면 물체 없음', () => {
    expect(fingerText(false, 'idle', none, '움직임 없음', []).text).toBe('물체 없음')
  })
})

describe('computeVerdict', () => {
  const base: VerdictInput = {
    connected: true,
    hasData: true,
    gripping: true,
    slipLatched: null,
    fingerNames: ['왼쪽', '오른쪽'],
    fingerStates: ['ok', 'ok'],
    fingerTexts: ['움직임 없음', '움직임 없음'],
    faultCellNames: [],
    corrections: 0,
    gapMm: 10
  }

  it('우선순위: 연결 안 됨 → 대기 → 미끄러짐 → 전조 → 센서 확인 → 안정', () => {
    expect(computeVerdict({ ...base, connected: false }).word).toBe('연결 안 됨')
    expect(computeVerdict({ ...base, gripping: false }).word).toBe('대기')
    expect(computeVerdict({ ...base, slipLatched: '왼쪽 손가락에서 감지', fingerStates: ['warn', 'ok'] }).word).toBe('미끄러짐')
    expect(computeVerdict({ ...base, fingerStates: ['warn', 'fault'], faultCellNames: ['오른쪽 ch2'] }).word).toBe('전조')
    expect(computeVerdict({ ...base, faultCellNames: ['오른쪽 ch2'] }).cls).toBe('fault')
    expect(computeVerdict(base)).toEqual({ cls: 'ok', word: '안정', why: '양쪽 손가락 미끄러짐 없음' })
  })

  it('보정 후 안정이면 현재 간격을 알려준다', () => {
    expect(computeVerdict({ ...base, corrections: 1, gapMm: 9 }).why).toBe('보정 후 9.0 mm로 안정적으로 잡는 중')
  })

  it('전조 이유에는 손가락 이름과 형태가 들어간다', () => {
    const v = computeVerdict({ ...base, fingerStates: ['warn', 'ok'], fingerTexts: ['부분 미끄러짐 · ch2, ch3', '움직임 없음'] })
    expect(v.why).toBe('왼쪽 손가락에서 미끄러짐 조짐 · 부분 미끄러짐')
  })
})
