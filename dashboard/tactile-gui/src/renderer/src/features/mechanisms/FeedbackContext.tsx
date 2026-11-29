import { createContext, useContext, useId, type ReactElement } from 'react'
import { feedbackPartId, type MyFeedbackPart } from '../../../../shared/myFeedback'
import type { AppState, Mechanism } from '../../state/app'
import { Hint, StateChip } from '../../shared/ui/Dialog'
import { feedbackFor, feedbackForSource, feedbackSources, feedbackSourcesForModel, type FeedbackSelection, type FeedbackSource } from '../../state/feedback'

export interface FeedbackContextValue {
  state: AppState
  replaying: boolean
  replayId?: string | null
  select: (id: string, source: string | null | undefined) => void
  selectPart: (id: string, partId: string, source: string | null) => void
}
export const FeedbackContext = createContext<FeedbackContextValue | null>(null)
export const useFeedbackContext = (): FeedbackContextValue | null => useContext(FeedbackContext)

const manual: FeedbackSelection = { source: null, status: 'manual', latest: null, receivedAtMs: null, detail: null }

function sourceForPart(mechanism: Mechanism, partId: string): string | undefined {
  const sources = mechanism.myFeedbackSources
  return sources && Object.hasOwn(sources, partId) ? sources[partId] : undefined
}

/** File playback must never animate a recorded mechanism with the live connection's pose. */
export function selectedFeedback(context: FeedbackContextValue | null, mechanism: Mechanism, part?: MyFeedbackPart): FeedbackSelection {
  if (!context) return manual
  const source = part && sourceForPart(mechanism, feedbackPartId(part))
  const feedback = !part ? feedbackFor(context.state, mechanism)
    : source ? feedbackForSource(context.state, part.model, source) : manual
  if (!context.replaying || feedback.context === 'replay') return feedback
  const status = feedback.latest ? 'waiting' : feedback.status
  return { ...feedback, context: 'replay', status, latest: null, receivedAtMs: null, detail: null }
}

export type FeedbackTone = 'ok' | 'warn' | 'alert' | 'idle'

/** An unconnected part drawn next to connected ones: its pose comes from the sliders, not the device. */
export const IDLE_BADGE: { text: string; tone: FeedbackTone } = { text: '연결 안 함 · 슬라이더 자세', tone: 'idle' }

/** Short badge text for a connected part in the 3D view. Unconnected parts use IDLE_BADGE. */
export function feedbackBadge(feedback: FeedbackSelection): { text: string; tone: FeedbackTone } {
  if (feedback.context === 'replay') {
    if (feedback.status === 'ambiguous') return { text: '기록 수신원 여러 개 · 자세 확인 불가', tone: 'warn' }
    if (!feedback.latest) return { text: '기록 자세 없음', tone: 'idle' }
    const origin = feedback.latest.origin === 'mock' ? ' · 모의' : ''
    return feedback.status === 'fresh'
      ? { text: `기록 자세${origin}`, tone: 'ok' }
      : { text: `마지막 기록 자세${origin}`, tone: 'warn' }
  }
  const mode = feedback.context === 'mock' || feedback.latest?.origin === 'mock' ? '모의' : feedback.context === 'live' ? '실물' : 'ROS(실물 여부 미확인)'
  const status = { manual: '연결 안 함', unbound: '실물 연결 미지원', ambiguous: '연결할 장비 선택 필요', waiting: `${mode} 값 기다리는 중`, fresh: `${mode} 수신 중`, invalid: `${mode} 값 이상 · 마지막 자세`, stale: `${mode} 수신 지연 · 마지막 자세`, disconnected: `${mode} 연결 끊김 · 마지막 자세` }[feedback.status]
  const tone: FeedbackTone = feedback.status === 'fresh' ? 'ok' : feedback.status === 'invalid' || feedback.status === 'disconnected' ? 'alert' : 'warn'
  return { text: status, tone }
}

export function feedbackPartLabel(part: MyFeedbackPart, parts: readonly MyFeedbackPart[]): string {
  const label = part.model === 'nova2' ? 'Nova 2' : 'AG-160-95'
  return parts.some((other) => other !== part && other.model === part.model) ? `${label} · ${feedbackPartId(part)}` : label
}

export function feedbackLabel(feedback: FeedbackSelection): string {
  if (feedback.context === 'replay') return feedbackBadge(feedback).text
  const mode = feedback.context === 'mock' || feedback.latest?.origin === 'mock' ? '모의' : feedback.context === 'live' ? 'ROS 실물 입력' : 'ROS · 실물 여부 미확인'
  const status = { manual: '연결 안 함', unbound: '실물 연결 미지원', ambiguous: '연결할 장비 선택 필요', waiting: '실물 값 기다리는 중', fresh: '수신 중', invalid: '값 이상 · 마지막 자세', stale: '수신 지연 · 마지막 자세', disconnected: '연결 끊김 · 마지막 자세' }[feedback.status]
  return feedback.status === 'manual' || feedback.status === 'unbound' ? status : `${mode} · ${status}`
}

/** Chip tone of a feedback status: received ok, a held last pose (지연·무효·끊김) warn, the rest neutral. */
export const feedbackTone = (feedback: FeedbackSelection): 'ok' | 'warn' | 'muted' =>
  feedback.status === 'fresh' ? 'ok' : ['stale', 'invalid', 'disconnected'].includes(feedback.status) ? 'warn' : 'muted'

const SHORT_STATUS: Record<FeedbackSelection['status'], string> = {
  manual: '연결 안 함', unbound: '실물 연결 미지원', ambiguous: '장비 선택 필요', waiting: '값 기다리는 중',
  fresh: '수신 중', invalid: '값 이상', stale: '수신 지연', disconnected: '연결 끊김'
}

/** The chip's few words; a mock or replayed pose is named so it is never read as the real device. */
function feedbackShort(feedback: FeedbackSelection): string {
  if (feedback.context === 'replay') return feedbackBadge(feedback).text
  const mode = feedback.context === 'mock' || feedback.latest?.origin === 'mock' ? '모의 · ' : ''
  return feedback.status === 'manual' || feedback.status === 'unbound' ? SHORT_STATUS[feedback.status] : mode + SHORT_STATUS[feedback.status]
}

function FeedbackSourceSelect({ label, title, feedback, sources, source, assigned, auto, disabled, onSelect }: {
  label: string
  title: string
  feedback: FeedbackSelection
  sources: FeedbackSource[]
  source: string | null | undefined
  assigned?: ReadonlySet<string | undefined>
  auto?: boolean
  disabled: boolean
  onSelect: (selection: string) => void
}): ReactElement {
  const selectId = useId()
  const selection = source ?? (auto && source === undefined ? 'auto' : 'manual')
  const replaying = feedback.context === 'replay'
  // Shown: the chip, a held-pose warning or a choice to make, and the one safety line of the state. The rest is in the ⓘ (D18).
  const shownDetail = feedback.detail && (feedback.context === 'replay' || ['ambiguous', 'invalid', 'stale', 'disconnected'].includes(feedback.status))
  // 장치 시각 미검증 stays on the visible line (S15P31C105-385): a green 수신 중 alone reads as fresh by the device's clock too.
  const safety = replaying ? null : feedback.status === 'fresh' ? '표시 전용 · 장치 시각 미검증 · 그리퍼를 움직이지 않습니다' : feedback.status === 'manual' ? '슬라이더로 움직여도 실제 장비는 움직이지 않습니다' : null
  const hint = [
    feedbackLabel(feedback),
    feedback.source && `출처 ${feedback.source}`,
    !shownDetail && feedback.detail,
    feedback.latest?.model === 'ag95' && `${replaying ? '기록 위치' : feedback.status === 'fresh' ? '현재 위치' : '마지막 위치'} ${feedback.latest.actual_position_raw} / 목표 ${feedback.latest.target_position_raw} (0 닫힘, 1000 열림) · 힘 ${feedback.latest.configured_force_percent}%`,
    !replaying && !safety && feedback.status !== 'fresh' && '슬라이더로 움직여도 실제 장비는 움직이지 않습니다',
    auto && '자동 연결: 수신원이 하나뿐이면 자동으로 연결합니다'
  ].filter(Boolean).join('\n')
  // No device to pick: what to do next is shown, not left in the ⓘ (as on develop, S15P31C105-385).
  const noDevice = !auto && !source && sources.length === 0 && !disabled
  // Label above the select (not wrapping it) so a long name truncates instead of pushing the panel wider.
  return <div className="field">
    <label className="field-label" htmlFor={selectId} title={title}>{title}</label>
    <select id={selectId} className="text-input" aria-label={`${label} ${replaying ? '기록 수신원' : '실물 연결 대상'}`} value={selection} disabled={disabled}
      onChange={(event) => onSelect(event.target.value)}>
      {auto && <option value="auto">자동 연결</option>}
      <option value="manual">연결 안 함</option>
      {source && !sources.some((item) => item.id === source) && <option value={source}>{source} · 수신 대기</option>}
      {sources.map((item) => {
        const unavailable = item.id !== source && assigned?.has(item.id)
        return <option key={item.id} value={item.id} disabled={unavailable}>{item.label}{unavailable ? ' · 다른 부품에서 사용 중' : ''}</option>
      })}
    </select>
    {/* 연결 안 함 is already the select's value: no chip repeating it (as on develop). */}
    {feedback.status !== 'manual' && <div role="status" className="feedback-status" title={feedbackLabel(feedback)}>
      <StateChip tone={feedbackTone(feedback)} text={feedbackShort(feedback)} />
      <Hint text={hint} />
    </div>}
    {shownDetail && <p className="muted small">{feedback.detail}</p>}
    {safety && <p className="muted small">{safety}</p>}
    {noDevice && <p className="muted small">실물 자세를 보려면 먼저 ROS 2 설정에서 장비를 연결하세요.</p>}
  </div>
}

/** `named` for a mechanism mounted on the one the 조작 panel is titled with: its name is not in the header. */
export function FeedbackSourcePanel({ mechanism, parts, named }: { mechanism: Mechanism; parts?: readonly MyFeedbackPart[]; named?: boolean }): ReactElement | null {
  const context = useFeedbackContext()
  if (!context) return null
  if (mechanism.model.startsWith('my:')) {
    if (!parts) return null
    if (!parts.length) return <p className="muted small">{named && `${mechanism.name} · `}연결할 수 있는 ROS 관절 매핑이 없습니다.</p>
    const assigned = new Set(parts.map((part) => sourceForPart(mechanism, feedbackPartId(part))))
    return <>{parts.map((part) => {
      const id = feedbackPartId(part)
      const source = sourceForPart(mechanism, id)
      const sources = feedbackSourcesForModel(context.state, part.model)
      const partLabel = feedbackPartLabel(part, parts)
      return <FeedbackSourceSelect key={id} label={`${mechanism.name} · ${partLabel}`} title={named ? `${mechanism.name} · ${partLabel}` : partLabel}
        feedback={selectedFeedback(context, mechanism, part)} sources={sources} source={source} assigned={assigned} disabled={context.replaying}
        onSelect={(selection) => context.selectPart(mechanism.id, id, selection === 'manual' ? null : selection)} />
    })}</>
  }
  if (!['Nova 2', 'AG-160-95'].includes(mechanism.model)) return null
  const title = context.replaying ? '기록 수신원' : '실물 연결'
  return <FeedbackSourceSelect label={mechanism.name} title={named ? `${title} · ${mechanism.name}` : title} feedback={selectedFeedback(context, mechanism)}
    sources={feedbackSources(context.state, mechanism)} source={mechanism.feedbackSource} auto disabled={context.replaying}
    onSelect={(selection) => context.select(mechanism.id, selection === 'manual' ? null : selection === 'auto' ? undefined : selection)} />
}
