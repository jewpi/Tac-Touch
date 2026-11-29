// Display rules from docs/architecture/GUI-화면-계약.md (S15P31C105-35, MR !75).
// The GUI only maps received states to wording; it never derives verdicts or freshness itself.

export type Tone = 'ok' | 'warn' | 'alert' | 'muted'
export type Tip = 'left' | 'right'
export type DetectState = 'normal' | 'suspect' | 'slip' | 'undetermined'
export type SuppressReason = 'not_gripping' | 'settling' | 'manual'

export interface Shown {
  symbol: string
  text: string
  tone: Tone
}

export interface DetectResult {
  state: DetectState
  actionable: boolean
  suppress_reason: SuppressReason | null
}

export interface View {
  core: 'connected' | 'syncing' | 'disconnected'
  /** 'none' is GUI-only: no collector board has been requested yet. */
  link: { state: 'none' | 'connecting' | 'connected' | 'no_data' | 'disconnected'; profile_unknown: boolean }
  /** Freshness as reported by the core; the GUI does not time it. */
  data: 'fresh' | 'stale' | 'none' | 'error'
  dataDetail?: string
  lastReceived?: string
  detect: Partial<Record<Tip, DetectResult>>
  /** Control link of the mechanism; 'mock' is the development core's simulated link. */
  gripper: 'none' | 'unconnected' | 'mock'
}

export const TIPS: Tip[] = ['left', 'right']
export const TIP_LABEL: Record<Tip, string> = { left: '왼쪽', right: '오른쪽' }

const item = (symbol: string, text: string, tone: Tone): Shown => ({ symbol, text, tone })

const DETECT: Record<DetectState, Shown> = {
  normal: item('●', '정상', 'ok'),
  suspect: item('▲', '의심', 'warn'),
  slip: item('■', '미끄러짐', 'alert'),
  undetermined: item('?', '판정 불가', 'muted')
}

const SUPPRESS: Record<SuppressReason, string> = {
  not_gripping: '파지 아님',
  settling: '안정화 중',
  manual: '수동'
}

/** Current values may be shown only while a fresh, supported frame stream exists. */
export function isLive(view: View): boolean {
  return (
    view.core === 'connected' &&
    view.link.state === 'connected' &&
    !view.link.profile_unknown &&
    view.data === 'fresh'
  )
}

export function describeCore(view: View): Shown {
  if (view.core === 'disconnected') return item('✕', '코어 연결 끊김', 'alert')
  if (view.core === 'syncing') return item('…', '코어 동기화 중 / 배치 미확인', 'warn')
  return item('●', '코어 연결됨', 'ok')
}

export function describeSensor(view: View): Shown {
  const { state, profile_unknown: profileUnknown } = view.link
  if (view.core !== 'connected') return item('—', '센서 상태 미확인', 'muted')
  if (state === 'none') return item('○', '수집 보드 미연결', 'muted')
  if (state === 'disconnected') return item('✕', '센서 연결 끊김', 'alert')
  if (state === 'connecting') return item('…', '센서 연결 중', 'muted')
  if (state === 'no_data') return item('○', '데이터 없음', 'warn')
  if (profileUnknown) return item('?', '센서 연결됨 / 헤더 대기 · 프로필 미확인', 'warn')
  if (view.data === 'error') return item('!', `수신 데이터 오류${view.dataDetail ? ` / ${view.dataDetail}` : ''}`, 'alert')
  if (view.data === 'stale') return item('◷', `오래된 데이터 / 마지막 수신 ${view.lastReceived ?? '—'}`, 'warn')
  if (view.data === 'none') return item('…', '센서 연결됨 / 데이터 대기', 'muted')
  return item('●', '수신 중', 'ok')
}

export function describeDetect(view: View, tip: Tip): Shown & { note: string } {
  const result = view.detect[tip]
  // Without a fresh frame the last verdict is not a current one.
  if (!isLive(view) || !result) return { ...item('—', '현재 판정 없음', 'muted'), note: '' }
  const note = result.actionable
    ? '자동 보정 허용'
    : `자동 보정 억제: ${result.suppress_reason ? SUPPRESS[result.suppress_reason] : '이유 미제공'}`
  return { ...DETECT[result.state], note }
}

/** Header badge: the most severe current verdict across tips. */
export function describeBadge(view: View): string {
  const states = TIPS.map((tip) => view.detect[tip]?.state)
  if (!isLive(view) || states.every((state) => !state)) return '—'
  if (states.includes('slip')) return 'SLIP'
  if (states.includes('suspect')) return 'SUSPECT'
  if (states.every((state) => state === 'normal')) return 'STABLE'
  return 'UNDETERMINED'
}

export interface Controls {
  enabled: boolean
  reason: string
}

// Real grip/release needs the ROS gripper_cmd path to gripper_node (-121) and request wiring (-40); until then only the mock link enables it.
export function describeControls(view: View, pending: boolean): Controls {
  if (view.core !== 'connected') return { enabled: false, reason: '코어 연결 후 사용할 수 있습니다.' }
  if (view.gripper === 'none') return { enabled: false, reason: '기구를 추가한 뒤 사용할 수 있습니다.' }
  if (view.gripper === 'unconnected')
    return { enabled: false, reason: '장치 연결 › 기구에서 제어를 연결하세요. 실제 그리퍼 연동은 -121·-40 이후입니다.' }
  if (pending) return { enabled: false, reason: '이전 요청 처리 중입니다.' }
  return { enabled: true, reason: '모의 코어로만 전달합니다. 실제 그리퍼는 움직이지 않습니다.' }
}
