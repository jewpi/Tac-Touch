// 화면 상태 (React가 구독). 고속 데이터는 buffers.ts에 있고, 여기는 초당 몇 번 바뀌는 값만 둔다.

import { toast } from 'sonner'
import { create } from 'zustand'
import { FINGERS, fingerIndexOfSensor } from '@shared/sensorLayout'
import { DEFAULT_SETTINGS, type CellState, type DetectSettings, type GripStatus, type SensorId } from '@shared/types'
import { MAX_EVENTS } from '../config'

export type EventSeverity = 'info' | 'ok' | 'warn' | 'slip' | 'fault'
export interface AppEvent {
  id: number
  sev: EventSeverity
  time: string
  msg: string
  sub: string
}
export interface Verdict {
  cls: 'ok' | 'warn' | 'slip' | 'fault' | 'idle'
  word: string
  why: string
}
export interface FingerView {
  state: CellState
  text: string
}
export type Screen = 'monitor' | 'settings'
/** 그래프 보기: 손가락별 최대값, 또는 한 손가락의 칸별(f0, f1, …) */
export type ChartView = 'fingers' | `f${number}`

interface Snapshot {
  verdict: Verdict
  fingers: FingerView[]
  grip: GripStatus
  okCells: number
}

interface State extends Snapshot {
  screen: Screen
  chartView: ChartView
  /** 화면에서 편집 중인 값 */
  draft: DetectSettings
  /** 장비에 적용된(ACK 받은) 값 */
  applied: DetectSettings
  applyState: 'same' | 'dirty' | 'sending' | { at: string }
  links: Record<SensorId, { connected: boolean; label: string }>
  rateHz: number
  events: AppEvent[]
  /** 화면 멈춤: 센서 값 표시만 멈추고 장비는 계속 동작 */
  paused: boolean
  /** 더미 장비에서 사용자가 파지/놓기를 직접 눌러 자동 시연이 멈췄는지 */
  demoPaused: boolean

  setScreen: (s: Screen) => void
  setChartView: (v: ChartView) => void
  setDraft: (p: Partial<DetectSettings>) => void
  markSending: () => void
  onAck: (what: string) => void
  setLink: (s: SensorId, connected: boolean, label: string) => void
  setRate: (r: number) => void
  setSnapshot: (s: Snapshot) => void
  addEvent: (sev: EventSeverity, msg: string, sub?: string) => void
}

let evId = 0
export function clock(): string {
  const d = new Date()
  return [d.getHours(), d.getMinutes(), d.getSeconds()].map((n) => String(n).padStart(2, '0')).join(':')
}
function same(a: DetectSettings, b: DetectSettings): boolean {
  return a.ratio === b.ratio && a.warn === b.warn && a.slip === b.slip && a.rateHz === b.rateHz && a.autoCorrect === b.autoCorrect
}

export const useStore = create<State>((set, get) => ({
  screen: 'monitor',
  chartView: 'fingers',
  draft: { ...DEFAULT_SETTINGS },
  applied: { ...DEFAULT_SETTINGS },
  applyState: 'same',
  links: Object.fromEntries(FINGERS.map((f) => [f.sensor, { connected: false, label: '' }])) as State['links'],
  rateHz: 0,
  events: [],
  paused: false,
  demoPaused: false,
  verdict: { cls: 'idle', word: '연결 안 됨', why: '상단에서 장비를 연결하세요' },
  fingers: FINGERS.map((): FingerView => ({ state: 'idle', text: '—' })),
  grip: { gripping: false, gapMm: 10, corrections: 0, latencyMs: null },
  okCells: 0,

  setScreen: (screen) => set({ screen }),
  setChartView: (chartView) => set({ chartView }),
  setDraft: (p) => {
    const draft = { ...get().draft, ...p }
    set({ draft, applyState: same(draft, get().applied) ? 'same' : 'dirty' })
  },
  markSending: () => set({ applyState: 'sending' }),
  onAck: (what) => {
    if (what !== 'SET') return
    const d = get().draft
    set({ applied: { ...d }, applyState: { at: clock() } })
    toast.success('장비에 설정을 적용했습니다')
    get().addEvent('info', '설정 적용', `보정 × ${d.ratio.toFixed(2)} · 전조 ${d.warn} · 미끄러짐 ${d.slip} · ${d.rateHz} Hz`)
  },
  setLink: (s, connected, label) => {
    const prev = get().links[s]
    if (prev.connected === connected && prev.label === label) return
    set({ links: { ...get().links, [s]: { connected, label } } })
    const name = FINGERS[fingerIndexOfSensor(s)]?.name ?? s
    get().addEvent(connected ? 'info' : 'fault', `${name} 센서 ${connected ? '연결' : '연결 끊김'}`, label)
  },
  setRate: (rateHz) => set({ rateHz }),
  setSnapshot: (s) => set(s),
  addEvent: (sev, msg, sub = '') => set({ events: [{ id: ++evId, sev, time: clock(), msg, sub }, ...get().events].slice(0, MAX_EVENTS) })
}))
