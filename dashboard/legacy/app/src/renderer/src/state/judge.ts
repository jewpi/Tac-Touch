// 화면 표시용 판정 (순수 함수). 입력만으로 결과가 정해지므로 테스트하기 쉽다.
// 나중에 MCU가 판정 결과를 직접 보내면 이 파일의 칸 판정을 그 값으로 바꾸면 된다.

import { describeShape, type SlipShape } from '@shared/detect'
import type { CellState } from '@shared/types'
import { HOLD_SLIP_MS, HOLD_WARN_MS } from '../config'
import type { Verdict } from './store'

/** 칸 색 유지 상태: 순간 값이 내려가도 until까지 s를 유지한다 */
export interface Hold {
  s: CellState
  until: number
}
export const NO_HOLD: Hold = { s: 'ok', until: 0 }

export interface Thresholds {
  warn: number
  slip: number
}

/** 새 이동량 v가 들어왔을 때의 유지 상태 */
export function nextHold(prev: Hold, v: number, th: Thresholds, now: number): Hold {
  const active = prev.until > now ? prev.s : 'ok'
  if (v >= th.slip) return { s: 'slip', until: now + HOLD_SLIP_MS }
  if (v >= th.warn && active !== 'slip') return { s: 'warn', until: now + HOLD_WARN_MS }
  return prev
}

/** 칸 하나의 지금 상태 */
export function cellStateOf(latest: number | null, gripping: boolean, hold: Hold, now: number): CellState {
  if (latest === null) return 'fault'
  if (!gripping) return 'idle'
  return hold.until > now ? hold.s : 'ok'
}

const RANK: Record<CellState, number> = { idle: 0, ok: 1, fault: 2, warn: 3, slip: 4 }

/** 여러 칸 중 가장 심각한 상태 (손가락 상태) */
export function worstState(states: CellState[]): CellState {
  return states.reduce<CellState>((w, s) => (RANK[s] > RANK[w] ? s : w), 'idle')
}

/**
 * 손가락 아래에 보여줄 미끄러짐 형태 문구.
 * 칸 색은 잠시 유지되므로, 그동안은 마지막으로 본 형태(last)를 보여준다.
 */
export function fingerText(
  gripping: boolean,
  state: CellState,
  shape: SlipShape,
  last: string,
  activeChannels: number[]
): { text: string; last: string } {
  if (!gripping) return { text: '물체 없음', last }
  const flagged = state === 'warn' || state === 'slip'
  let next = last
  if (shape.kind !== 'none') next = describeShape(shape)
  else if (flagged) {
    if (last === '움직임 없음' && activeChannels.length) next = activeChannels.map((i) => 'ch' + i).join(', ') + '에서 감지'
  } else next = '움직임 없음'
  const text = shape.kind === 'none' && flagged ? next : describeShape(shape)
  return { text, last: next }
}

export interface VerdictInput {
  connected: boolean
  hasData: boolean
  gripping: boolean
  /** 보정 직후 "미끄러짐" 유지 중이면 그 설명, 아니면 null */
  slipLatched: string | null
  fingerNames: string[]
  fingerStates: CellState[]
  fingerTexts: string[]
  faultCellNames: string[]
  corrections: number
  gapMm: number
}

/** 상태 줄에 보여줄 한 단어와 이유 */
export function computeVerdict(i: VerdictInput): Verdict {
  if (!i.connected || !i.hasData) return { cls: 'idle', word: '연결 안 됨', why: '상단에서 장비를 연결하세요' }
  if (!i.gripping) return { cls: 'idle', word: '대기', why: '물체를 잡고 있지 않음' }
  if (i.slipLatched) return { cls: 'slip', word: '미끄러짐', why: i.slipLatched }
  const warnF = i.fingerStates.map((s, f) => (s === 'warn' ? f : -1)).filter((f) => f >= 0)
  if (warnF.length) {
    const names = warnF.map((f) => i.fingerNames[f]).join('·')
    return { cls: 'warn', word: '전조', why: `${names} 손가락에서 미끄러짐 조짐 · ${i.fingerTexts[warnF[0]].split(' · ')[0]}` }
  }
  if (i.faultCellNames.length) {
    return { cls: 'fault', word: '센서 확인', why: `${i.faultCellNames.join(', ')} 읽기 실패 · 나머지 칸으로 감지 중` }
  }
  const all = i.fingerNames.length === 2 ? '양쪽 손가락' : '모든 손가락'
  return {
    cls: 'ok',
    word: '안정',
    why: i.corrections ? `보정 후 ${i.gapMm.toFixed(1)} mm로 안정적으로 잡는 중` : `${all} 미끄러짐 없음`
  }
}
