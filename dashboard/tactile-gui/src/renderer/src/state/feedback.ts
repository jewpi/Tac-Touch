// Local display freshness uses performance.now() supplied by App's effect, never the remote clock.
import type { AppState, Mechanism } from './app'
import { readFeedbackMessage, type FeedbackFrame, type FeedbackModel, type FeedbackOrigin, type ValidFeedbackPayload } from '../core/feedbackMessage'

export const FEEDBACK_EXPIRES_MS = 1500
export type FeedbackStatus = 'manual' | 'unbound' | 'ambiguous' | 'waiting' | 'fresh' | 'invalid' | 'stale' | 'disconnected'
export interface FeedbackEntry {
  source: string
  model: FeedbackModel
  origin: FeedbackOrigin
  context: 'live' | 'mock' | 'replay' | 'unknown'
  session: string
  seq: number
  status: FeedbackStatus
  latest: ValidFeedbackPayload | null
  receivedAtMs: number | null
  detail: string | null
}
export interface FeedbackStore {
  session: string | null
  transport: 'closed' | 'open' | 'ready'
  entries: Record<string, FeedbackEntry>
}
export interface FeedbackSelection {
  source: string | null
  context?: FeedbackEntry['context']
  status: FeedbackStatus
  latest: ValidFeedbackPayload | null
  receivedAtMs: number | null
  detail: string | null
}
export interface FeedbackSource { id: string; label: string; model: FeedbackModel; origin: FeedbackOrigin; status: FeedbackStatus }
export const emptyFeedback = (): FeedbackStore => ({ session: null, transport: 'closed', entries: {} })

export function feedbackTransport(store: FeedbackStore | undefined, transport: 'open' | 'ready' | 'closed', session?: string): FeedbackStore {
  const previous = store ?? emptyFeedback()
  if (transport === 'ready') {
    if (!session) return previous
    // A new core execution must not compare its sequence numbers with an old run.
    if (session !== previous.session) return { session, transport, entries: {} }
    return { ...previous, transport }
  }
  return { ...previous, transport, entries: Object.fromEntries(Object.entries(previous.entries).map(([source, entry]) => [source, { ...entry, status: 'disconnected' as const, detail: '앱 연결 끊김 · 다시 연결되면 이어서 표시' }])) }
}

export function receiveFeedback(store: FeedbackStore | undefined, value: unknown, atMs: number): FeedbackStore | undefined {
  const input = readFeedbackMessage(value)
  if (input.kind === 'ignored' || !Number.isFinite(atMs) || !store || store.transport !== 'ready') return store
  const frame = input.kind === 'message' ? input.message : input
  if (frame.session !== store.session) return store
  const previous = store.entries[frame.source]
  if (previous && frame.seq <= previous.seq) return store // Resent snapshots do not refresh a local deadline.
  if (input.kind === 'invalid') {
    if (!previous) return store
    return { ...store, entries: { ...store.entries, [frame.source]: { ...previous, seq: frame.seq, status: 'invalid', detail: input.detail } } }
  }
  const message: FeedbackFrame = input.message
  const payload = message.payload
  const entry: FeedbackEntry = {
    context: message.context ?? (payload.origin === 'mock' ? 'mock' : 'unknown'),
    source: message.source, model: payload.model, origin: payload.origin, session: message.session, seq: message.seq,
    status: payload.valid ? message.snapshot ? 'waiting' : 'fresh' : 'invalid', latest: payload.valid ? payload : previous?.latest ?? null,
    receivedAtMs: payload.valid ? message.snapshot ? null : atMs : previous?.receivedAtMs ?? null,
    detail: payload.valid ? message.snapshot ? '첫 값 받음 · 다음 값 기다리는 중' : null : payload.detail,
  }
  return { ...store, entries: { ...store.entries, [message.source]: entry } }
}

export function expireFeedback(store: FeedbackStore | undefined, atMs: number): FeedbackStore | undefined {
  if (!store || !Number.isFinite(atMs)) return store
  let changed = false
  const entries = Object.fromEntries(Object.entries(store.entries).map(([source, entry]) => {
    if (entry.status !== 'fresh' || entry.receivedAtMs === null || atMs - entry.receivedAtMs < FEEDBACK_EXPIRES_MS) return [source, entry]
    changed = true
    return [source, { ...entry, status: 'stale' as const, detail: '새 값 없음 · 마지막 자세 표시' }]
  }))
  return changed ? { ...store, entries } : store
}

const modelOf = (mechanism: Mechanism): FeedbackModel | null => mechanism.model === 'Nova 2' ? 'nova2' : mechanism.model === 'AG-160-95' ? 'ag95' : null
export function feedbackSourcesForModel(state: AppState, model?: FeedbackModel | null): FeedbackSource[] {
  return Object.values(state.feedback?.entries ?? {})
    .filter((entry) => model === undefined || entry.model === model)
    .map((entry) => ({ id: entry.source, label: `${entry.source} · ${entry.origin === 'mock' ? '모의' : 'ROS'}`, model: entry.model, origin: entry.origin, status: entry.status }))
    .sort((a, b) => a.id.localeCompare(b.id))
}

export function feedbackSources(state: AppState, mechanism?: Mechanism): FeedbackSource[] {
  return feedbackSourcesForModel(state, mechanism ? modelOf(mechanism) : undefined)
}

const empty = (status: FeedbackStatus, detail: string | null = null, source: string | null = null): FeedbackSelection => ({
  source, status, latest: null, receivedAtMs: null, detail
})

export function feedbackForSource(state: AppState, model: FeedbackModel, source: string): FeedbackSelection {
  const entry = state.feedback?.entries[source]
  if (!entry || entry.model !== model) return empty('waiting', '고른 장비의 값 기다리는 중', source)
  return { source, context: entry.context, status: entry.status, latest: entry.latest, receivedAtMs: entry.receivedAtMs, detail: entry.detail }
}

export function feedbackFor(state: AppState, mechanism: Mechanism): FeedbackSelection {
  if (mechanism.feedbackSource === null) return empty('manual')
  const model = modelOf(mechanism)
  if (!model) return empty('unbound', '이 모델은 ROS 피드백 연결을 지원하지 않습니다')
  let source = mechanism.feedbackSource
  if (source === undefined) {
    const sources = feedbackSources(state, mechanism)
    const mechanisms = state.mechanisms.filter((item) => modelOf(item) === model)
    if (mechanisms.length > 1 || sources.length > 1) return empty('ambiguous', '연결할 장비를 직접 고르세요')
    if (!sources.length) return empty('waiting', '연결된 장비 없음')
    source = sources[0].id
  }
  return feedbackForSource(state, model, source)
}
