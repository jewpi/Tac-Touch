import { snapshotProblem, synchronize } from '../../app/snapshot'
import { codeName, initialState, PRESETS, type AppState } from '../../state/app'
import { durationUs, fromFiles, hasReplayData, type RecordedFeedbackTrack, type RecordedFrame, type Recording } from '../../state/recording'
import type { GuiMcpPlaybackCommand } from '../../../../shared/mcpGui.mjs'
import { GuiMcpError } from '../../../../shared/mcpGuiError.mjs'
import { readFeedbackMessage, type FeedbackFrame, type ValidFeedbackPayload } from '../../core/feedbackMessage'
import { readSensorMessage } from '../../core/sensorMessage'
import type { CoreMsg } from '../../contracts/protocol'
import { projectRecordedGripperTracks } from '../monitoring/recordedGripperHistory'

export interface RecordState {
  state: 'idle' | 'recording' | 'error'
  active?: boolean
  recording_id: string | null
  events: number
  duration_us?: number
  dropped: number
  detail: string | null
  origin?: 'scenario'
  scenario_runs?: readonly ScenarioRecordingRun[]
}

interface ScenarioRecordingRun {
  run_id: string
  scenario_id: string
  display_name?: string
  state?: 'succeeded' | 'cancelled' | 'failed' | 'attention_required'
}

export type RecordingList =
  | { state: 'loading' }
  | { state: 'ready'; items: Record<string, unknown>[] }
  | { state: 'error'; detail: string }

export interface RecordedPage {
  metadata: Record<string, unknown>
  events: unknown[]
  total: number | null
  next_offset: number | null
  skipped?: { offset: number; reason: 'event_too_large' | 'invalid_event' | 'truncated' }[]
  truncated?: boolean
}

/** Backend offsets count original JSONL lines, including those reported as skipped. */
export function eventAtRecordingOffset(page: RecordedPage, pageOffset: number, eventIndex: number): unknown {
  if (page.total !== null && (!Number.isSafeInteger(page.total) || eventIndex >= page.total)) throw new Error('기록에 해당 이벤트 번호가 없습니다.')
  if (eventIndex < pageOffset || eventIndex >= (page.next_offset ?? page.total ?? pageOffset)) return undefined
  const skipped = page.skipped ?? []
  if (skipped.some((item) => item.offset === eventIndex)) throw new Error('기록에서 이 이벤트를 읽을 수 없습니다.')
  const precedingSkipped = skipped.filter((item) => item.offset < eventIndex).length
  const event = page.events[eventIndex - pageOffset - precedingSkipped]
  if (event === undefined) throw new Error('기록 페이지에서 해당 이벤트를 찾을 수 없습니다.')
  return event
}

const EVENT_CONTEXT_ROWS = 1000

export async function readRecordingPages(
  request: (offset: number, limit: number) => Promise<unknown>,
  eventIndex?: number
) {
  let offset: number | null = eventIndex === undefined ? 0 : Math.max(0, eventIndex - EVENT_CONTEXT_ROWS)
  const end = eventIndex === undefined ? Infinity : eventIndex + EVENT_CONTEXT_ROWS + 1
  const events: unknown[] = []
  const skipped: NonNullable<RecordedPage['skipped']> = []
  let metadata: Record<string, unknown> = {}
  let targetEvent: unknown
  while (offset !== null && offset < end) {
    const page = await request(offset, Math.min(1000, end - offset)) as RecordedPage
    if (!page || !Array.isArray(page.events) || !page.metadata || (page.next_offset !== null &&
      (!Number.isSafeInteger(page.next_offset) || page.next_offset <= offset))) throw new Error('기록 페이지 형식 오류')
    if (eventIndex !== undefined && targetEvent === undefined) targetEvent = eventAtRecordingOffset(page, offset, eventIndex)
    metadata = page.metadata; events.push(...page.events); offset = page.next_offset
    skipped.push(...(page.skipped ?? []))
    if (events.length + skipped.length > 200000) throw new Error('화면 재생 한도(제외 내역 포함 200,000 이벤트)를 넘었습니다. 저장된 원본 기록을 사용하세요.')
  }
  if (eventIndex !== undefined && targetEvent === undefined) throw new Error('기록에 해당 이벤트 번호가 없습니다.')
  return { metadata, events, skipped, targetEvent }
}

export interface RecordedFile {
  metadata: Record<string, unknown>
  events: unknown[]
  skipped: NonNullable<RecordedPage['skipped']>
}

const REPLAY_LIMIT = 200000
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
const NOT_A_RECORDING = '기록 파일이 아닙니다. 기록 폴더의 session.json이나 「저장」으로 내보낸 .json을 고르세요.'

/**
 * 기록 파일 열기: the files the desktop picked (see load-recording in src/main). A backend recording folder
 * (session.json + events.jsonl) or an exported .json (`export.json`: { metadata, events, skipped }) becomes a recording to
 * replay; null means the old GUI format (session.json + sensor_<키>.csv), read by fromFiles.
 */
export function recordedFromFiles(files: Record<string, string>): RecordedFile | null {
  const parse = (text: string): unknown => {
    try { return JSON.parse(text) } catch { throw new Error(NOT_A_RECORDING) }
  }
  let recorded: RecordedFile
  if (files['export.json'] !== undefined) {
    const value = parse(files['export.json'])
    if (!record(value) || !record(value.metadata) || !Array.isArray(value.events)) throw new Error(NOT_A_RECORDING)
    recorded = { metadata: value.metadata, events: value.events, skipped: Array.isArray(value.skipped) ? value.skipped : [] }
  } else if (files['events.jsonl'] !== undefined) {
    const metadata = parse(files['session.json'] ?? '')
    if (!record(metadata)) throw new Error(NOT_A_RECORDING)
    recorded = { metadata, events: [], skipped: [] }
    files['events.jsonl'].split('\n').forEach((line, offset) => {
      if (!line.trim()) return
      try { recorded.events.push(JSON.parse(line)) } catch { recorded.skipped.push({ offset, reason: 'invalid_event' }) }
    })
  } else return null
  if (recorded.events.length + recorded.skipped.length > REPLAY_LIMIT) throw new Error('화면 재생 한도(200,000 이벤트)를 넘는 기록입니다.')
  return recorded
}

export const NO_REPLAY_DATA = '이 기록에는 화면으로 재생할 센서 프레임, 기구 관측값 또는 그리퍼 보정 상태가 없습니다.'

/**
 * 기록 열기 (하단 기록 바 · 기록 창 · MCP import_recording_csv): picked files as the recording to replay and the configuration
 * to show it in — the recorded one, or for a CSV folder a copy of the current one.
 */
export function replayFromFiles(files: Record<string, string>, current: AppState, mock = false) {
  const recorded = recordedFromFiles(files)
  const recording = recorded ? recordingFromEvents(recorded.metadata, recorded.events, mock) : fromFiles(files)
  if (!hasReplayData(recording)) throw new Error(NO_REPLAY_DATA)
  const context = recorded ? recordedMechanismContext(recordingContext(recorded.metadata), recording) : structuredClone(current)
  return { recording, context, csv: !recorded, skippedCount: recorded?.skipped.length ?? 0 }
}

function feedbackTrack(frames: FeedbackFrame[], start: number): RecordedFeedbackTrack {
  let latest: ValidFeedbackPayload | null = null
  let session: string | null = null
  const observations = frames.sort((a, b) => a.t_host_us - b.t_host_us).map((frame) => {
    const { source, seq, payload } = frame
    if (frame.session !== session) {
      session = frame.session
      latest = null
    }
    if (payload.valid) latest = payload
    return {
      elapsedUs: Math.max(0, frame.t_host_us - start),
      entry: {
        source, model: payload.model, origin: payload.origin, context: 'replay' as const, session, seq,
        status: payload.valid ? 'fresh' as const : 'invalid' as const, latest,
        receivedAtMs: null, detail: payload.valid ? null : payload.detail,
      },
    }
  })
  const waiting = { ...observations[0].entry, seq: -1, status: 'waiting' as const, latest: null, detail: '이 시점까지 기록된 기구 자세가 없습니다' }
  return { waiting, frames: observations }
}

type SensorFrame = Extract<CoreMsg, { topic: 'sensor/frame' }>
const timeUs = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0

function sensorFrames(sensors: SensorFrame[], start: number): RecordedFrame[] {
  const clocks = new Map<string, { session: SensorFrame['session']; generation: SensorFrame['link_gen']; epoch?: number; host: number; time: number }>()
  return sensors.map(({ source, session, link_gen: generation, t_host_us: host, payload }) => {
    let at = start
    if (timeUs(host)) {
      const sourceUs = 'source_time_us' in payload ? payload.source_time_us : undefined
      const rawEpoch = 'collection_epoch' in payload ? payload.collection_epoch : undefined
      const epoch = timeUs(rawEpoch) ? rawEpoch : undefined
      const last = clocks.get(source)
      const sameClock = last && last.session === session && last.generation === generation && last.epoch === epoch
      const lowerBound = Math.max(start, (sameClock ? last.time : last?.host) ?? start)
      // Motion SourceClock already maps device elapsed time to host monotonic time.
      // A stale clock estimate cannot move a sample ahead of its receipt or across a stream boundary.
      at = payload.source_profile === 'motion' && (rawEpoch === undefined || epoch !== undefined) &&
        timeUs(sourceUs) && sourceUs >= lowerBound && sourceUs <= host ? sourceUs : host
      clocks.set(source, { session, generation, epoch, host, time: at })
    }
    return { board: source.slice('sensor:'.length), channels: payload.channels, elapsedUs: Math.max(0, at - start) }
  }).sort((a, b) => a.elapsedUs - b.elapsedUs)
}

/** Presentation-only projection; the original envelopes stay in the backend recording. */
function projectRecording(metadata: Record<string, unknown>, events: unknown[], mock: boolean): { recording: Recording; start: number } {
  const sensors: SensorFrame[] = []
  const feedback = new Map<string, FeedbackFrame[]>()
  let first = Infinity
  for (const event of events) {
    if (metadata.started_t_host_us == null && record(event) && event.topic === 'control/state' && timeUs(event.t_host_us)) {
      first = Math.min(first, event.t_host_us)
    }
    const sensor = readSensorMessage(event, mock)
    if (sensor.kind === 'message' && sensor.message.topic === 'sensor/frame') {
      if (timeUs(sensor.message.t_host_us)) first = Math.min(first, sensor.message.t_host_us)
      sensors.push(sensor.message)
      continue
    }
    const motion = readFeedbackMessage(event)
    if (motion.kind !== 'message') continue
    const frame = motion.message
    if (frame.payload.valid) first = Math.min(first, frame.t_host_us)
    const track = feedback.get(frame.source)
    if (track) track.push(frame)
    else feedback.set(frame.source, [frame])
  }
  const start = metadata.started_t_host_us ?? (Number.isFinite(first) ? first : 0)
  if (!timeUs(start)) throw new Error('기록 시작 시각을 확인할 수 없습니다.')
  const tracks = new Map<string, RecordedFeedbackTrack>()
  for (const [source, observations] of feedback) {
    if (observations.some(({ payload }) => payload.valid)) tracks.set(source, feedbackTrack(observations, start))
  }
  const grippers = projectRecordedGripperTracks(events, start)
  const recording: Recording = {
    id: String(metadata.recording_id ?? metadata.id ?? 'recording'),
    startedAt: String(metadata.recording_started_at ?? metadata.started_at ?? ''),
    frames: sensorFrames(sensors, start),
    ...(tracks.size > 0 && { feedback: tracks }),
    ...(grippers.size > 0 && { gripper: grippers }),
  }
  return { recording, start }
}

/** Backend lists by random recording ID; show the newest start first (unreadable times last). */
export function newestFirst(items: Record<string, unknown>[]): Record<string, unknown>[] {
  const at = (item: Record<string, unknown>): number => Date.parse(String(item.started_at ?? '')) || 0
  return [...items].sort((a, b) => at(b) - at(a))
}

export function recordingFromEvents(metadata: Record<string, unknown>, events: unknown[], mock = false): Recording {
  const { recording, start } = projectRecording(metadata, events, mock)
  const end = metadata.ended_t_host_us
  if (timeUs(metadata.started_t_host_us) && timeUs(end) && end >= start) recording.timelineEndUs = end - start
  else if (timeUs(metadata.duration_us)) recording.timelineEndUs = metadata.duration_us
  return recording
}

export function recordingAtEvent(metadata: Record<string, unknown>, events: unknown[], event: unknown, mock = false) {
  const target = event as { t_host_us?: unknown; source?: unknown; payload?: { src_source?: unknown } } | null | undefined
  const timestamp = target?.t_host_us
  if (!timeUs(timestamp)) {
    throw new Error('기록 이벤트의 호스트 시각을 확인할 수 없습니다.')
  }
  const { recording, start } = projectRecording(metadata, events, mock)
  if (!hasReplayData(recording)) throw new Error(NO_REPLAY_DATA)
  const atUs = Math.max(0, timestamp - start)
  const source = target?.payload?.src_source ?? target?.source
  const sourceBoard = typeof source === 'string' && source.startsWith('sensor:') ? source.slice('sensor:'.length) : undefined
  let fallbackBoard = recording.frames[0]?.board ?? null
  for (const frame of recording.frames) {
    if (frame.elapsedUs > atUs) break
    fallbackBoard = frame.board
  }
  const boardKey = sourceBoard && recording.frames.some((frame) => frame.board === sourceBoard) ? sourceBoard : fallbackBoard
  return { recording: { ...recording, timelineEndUs: atUs }, atUs, boardKey }
}

/** An unconfigured recorded board can still display its raw channels in an isolated replay. */
export function recordedChannelContext(state: AppState, recording: Recording, boardKey: string | null): AppState {
  if (boardKey === null) return state
  const hasCollector = state.collectors.some((board) => board.key === boardKey)
  const hasGroups = state.groups.some((group) => group.board === boardKey)
  if (hasCollector && hasGroups) return state
  const ids = new Set<number>()
  for (const frame of recording.frames) {
    if (frame.board === boardKey) for (const sample of frame.channels) ids.add(sample.channel_id)
  }
  const channels = [...ids].sort((a, b) => a - b)
  if (!channels.length) return state
  const cols = Math.min(8, channels.length)
  return {
    ...state,
    collectors: hasCollector ? state.collectors : [...state.collectors, {
      key: boardKey, name: boardKey, port: '—', info: '기록 채널',
      link: null, channels, layout: [], lastFrameAt: null, data: 'none'
    }],
    groups: hasGroups ? state.groups : [...state.groups, {
      id: codeName(`recording-channels:${boardKey}:`, state.groups.map((group) => group.id)),
      name: `${boardKey} 기록 채널`, board: boardKey, channels, kinds: {},
      rows: Math.ceil(channels.length / cols), cols, mechanismId: null, link: null
    }]
  }
}

/** Recorded configuration is isolated from live state and cannot restore command ownership. */
export function recordingContext(metadata: Record<string, unknown>): AppState {
  const snapshot = metadata.snapshot
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) throw new Error('기록 당시 앱 구성이 없습니다')
  const problem = snapshotProblem(snapshot as Record<string, unknown>)
  if (problem) throw new Error(`기록 구성 오류: ${problem}`)
  return synchronize(initialState, snapshot as Record<string, unknown>, true)
}

/** A recording from an unconfigured workspace can still show a uniquely observed built-in model. */
export function recordedMechanismContext(state: AppState, recording: Recording): AppState {
  if (!recording.feedback?.size) return state
  const mechanisms = [...state.mechanisms]
  for (const preset of PRESETS) {
    const sources = [...recording.feedback].filter(([, track]) => track.waiting.model === preset.visual)
    if (sources.length !== 1) continue
    const [source] = sources[0]
    if (state.mechanisms.some((mechanism) => mechanism.model === preset.model ||
        Object.values(mechanism.myFeedbackSources ?? {}).includes(source))) continue
    mechanisms.push({
      id: codeName('recorded-mechanism', mechanisms.map((mechanism) => mechanism.id)),
      name: `${preset.model} · 기록`, model: preset.model, links: preset.links, feedbackSource: source,
      control: { state: 'none', port: null },
    })
  }
  return mechanisms.length === state.mechanisms.length ? state : { ...state, mechanisms }
}

export interface PlaybackPosition {
  atUs: number
  playing: boolean
}

export function changePlayback(
  recording: Recording,
  current: PlaybackPosition | null,
  windowStartUs: number | undefined,
  command: GuiMcpPlaybackCommand
): PlaybackPosition {
  const start = windowStartUs ?? 0
  const end = durationUs(recording)
  if (command.kind === 'play_recording') {
    return { atUs: current && current.atUs < end ? current.atUs : start, playing: start < end }
  }
  if (!current) throw new GuiMcpError('TARGET_REQUIRED', '기록을 재생 화면에서 먼저 여세요.')
  if (command.kind === 'pause_recording') return { ...current, playing: false }
  if (!Number.isSafeInteger(command.atUs) || command.atUs < start || command.atUs > end) {
    throw new GuiMcpError('INVALID_ARGUMENTS', `이동 위치는 ${start}~${end} µs의 정수여야 합니다.`)
  }
  return { atUs: command.atUs, playing: current.playing && command.atUs < end }
}
