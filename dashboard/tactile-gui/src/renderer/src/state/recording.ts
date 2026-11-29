// Presentation projection and compatibility reader for former GUI CSV recordings.
// The canonical recorder now lives in pc/core/recording; features/recordings reads its envelopes.
// Replay only fills the dashboard; it sends nothing to a device.

import type { ChannelSample } from '../contracts/protocol'
import type { RecordedGripperTrack } from '../features/monitoring/recordedGripperHistory'
import { TRACE_WINDOW_US, traceFrame, type AppState, type TraceFrame, type Values } from './app'
import { emptyFeedback, type FeedbackEntry, type FeedbackStore } from './feedback'

export interface RecordedFrame {
  /** Board key (source sensor:<key>). */
  readonly board: string
  /** μs since the recording started. */
  readonly elapsedUs: number
  readonly channels: readonly Readonly<ChannelSample>[]
}

export interface RecordedFeedbackFrame {
  readonly elapsedUs: number
  readonly entry: FeedbackEntry
}

export interface RecordedFeedbackTrack {
  readonly waiting: FeedbackEntry
  readonly frames: readonly RecordedFeedbackFrame[]
}

export interface Recording {
  id: string
  /** ISO 8601 with the UTC offset, e.g. 2026-10-29T14:30:00+09:00. */
  startedAt: string
  /** Immutable frames in elapsed time order, with original order for ties. */
  readonly frames: readonly RecordedFrame[]
  /** Validated observed poses and availability changes, grouped by source. */
  readonly feedback?: ReadonlyMap<string, RecordedFeedbackTrack>
  /** Recorded control targets and correction state, grouped by gripper. */
  readonly gripper?: ReadonlyMap<string, RecordedGripperTrack>
  /** Recording end or exact event seek, even if it falls after the last observation. */
  timelineEndUs?: number
}

export function durationUs(recording: Recording): number {
  let end = Math.max(recording.timelineEndUs ?? 0, recording.frames.at(-1)?.elapsedUs ?? 0)
  for (const track of recording.feedback?.values() ?? []) end = Math.max(end, track.frames.at(-1)?.elapsedUs ?? 0)
  for (const track of recording.gripper?.values() ?? []) end = Math.max(end, track.frames.at(-1)?.elapsedUs ?? 0)
  return end
}

export function firstReplaySampleUs(recording: Recording): number | undefined {
  let first = recording.frames[0]?.elapsedUs ?? Infinity
  for (const track of recording.feedback?.values() ?? []) first = Math.min(first, track.frames[0]?.elapsedUs ?? Infinity)
  for (const track of recording.gripper?.values() ?? []) first = Math.min(first, track.frames[0]?.elapsedUs ?? Infinity)
  return Number.isFinite(first) ? first : undefined
}

export const hasReplayData = (recording: Recording | null): boolean => !!(recording?.frames.length || recording?.feedback?.size || recording?.gripper?.size)

const pad = (n: number, width = 2): string => String(Math.trunc(Math.abs(n))).padStart(width, '0')

export function isoWithOffset(date: Date): string {
  const offset = -date.getTimezoneOffset()
  const local = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
  return `${local}${offset < 0 ? '-' : '+'}${pad(offset / 60)}:${pad(offset % 60)}`
}

/** Folder name YYYYMMDD-HHMMSS_<recording_id> from the start time. */
// Named by the user's local clock; the backend stamps start times in UTC (+00:00).
export function folderName(recording: Recording): string {
  const at = new Date(recording.startedAt)
  if (Number.isNaN(at.getTime())) return recording.id
  const two = (n: number): string => String(n).padStart(2, '0')
  return `${at.getFullYear()}${two(at.getMonth() + 1)}${two(at.getDate())}-${two(at.getHours())}${two(at.getMinutes())}${two(at.getSeconds())}_${recording.id}`
}

const FIXED = ['recording_id', 'recording_started_at', 'elapsed_us', 't_host_us', 'seq', 'sequence', 'scan_start_ms']
const CHANNEL_FIELDS = ['read_ok', 'dx', 'dy', 'frame_avg', 'shutter', 'iqa', 'status', 'suspect_fail', 'tip_dx', 'tip_dy'] as const
const cellOf = (value: number | boolean | null | undefined): string =>
  value === undefined || value === null ? '' : typeof value === 'boolean' ? (value ? '1' : '0') : String(value)

/** session.json and one sensor_<key>.csv per board. */
export function toFiles(recording: Recording): Record<string, string> {
  const boards = [...new Set(recording.frames.map((f) => f.board))]
  const files: Record<string, string> = {
    'session.json': JSON.stringify(
      {
        recording_id: recording.id,
        recording_started_at: recording.startedAt,
        ...(recording.timelineEndUs !== undefined && { duration_us: durationUs(recording) }),
        msg_ver: '0.1',
        boards: boards.map((key) => ({ key, source: `sensor:${key}` })),
        note: 'GUI가 받은 채널 원시값·status·읽기 상태 기록(코어 기록기 전, 미제공 필드는 빈 칸)'
      },
      null,
      2
    )
  }
  for (const board of boards) {
    const frames = recording.frames.filter((f) => f.board === board)
    const ids = [...new Set(frames.flatMap((f) => f.channels.map((c) => c.channel_id)))].sort((a, b) => a - b)
    const header = [...FIXED, ...ids.flatMap((id) => CHANNEL_FIELDS.map((field) => `ch${id}_${field}`))]
    const rows = frames.map((frame) => {
      const byId = new Map(frame.channels.map((c) => [c.channel_id, c]))
      const cells = ids.flatMap((id) => {
        const c = byId.get(id)
        return CHANNEL_FIELDS.map((field) => cellOf(c?.[field]))
      })
      return [recording.id, recording.startedAt, String(frame.elapsedUs), '', '', '', '', ...cells].join(',')
    })
    files[`sensor_${board}.csv`] = [header.join(','), ...rows].join('\n') + '\n'
  }
  return files
}

/** Read a saved folder (its session.json and sensor_<key>.csv files). Throws on a file that is not a recording. */
export function fromFiles(files: Record<string, string>): Recording {
  const session = JSON.parse(files['session.json'] ?? 'null') as {
    recording_id?: unknown; recording_started_at?: unknown; boards?: unknown; duration_us?: unknown
  } | null
  if (!session || typeof session.recording_id !== 'string' || typeof session.recording_started_at !== 'string') throw new Error('session.json이 없거나 형식이 다릅니다')
  // A reused folder can keep another recording's sensor CSVs; read only the boards this session.json lists (older files have no list).
  const listed = Array.isArray(session.boards) ? new Set(session.boards.map((entry: unknown) => (entry as { key?: unknown } | null)?.key)) : null
  const frames: RecordedFrame[] = []
  for (const [name, text] of Object.entries(files)) {
    // Same character set as backend device keys (pc/core/profiles/service.py KEY).
    const board = /^sensor_([A-Za-z0-9_-]{1,64})\.csv$/.exec(name)?.[1]
    if (!board || (listed && !listed.has(board))) continue
    const [head, ...lines] = text.trim().split(/\r?\n/)
    const columns = head.split(',')
    const elapsed = columns.indexOf('elapsed_us')
    if (elapsed < 0) throw new Error(`${name}에 elapsed_us 열이 없습니다`)
    if (new Set(columns).size !== columns.length) throw new Error(`${name}에 중복 열이 있습니다`)
    const ids = columns.flatMap((column) => (/^ch(\d+)_dx$/.exec(column) ? [Number(column.slice(2, -3))] : []))
    if (!ids.length || ids.some((id) => !columns.includes(`ch${id}_dy`))) throw new Error(`${name}의 이동량 열이 일부 없습니다`)
    for (const line of lines) {
      const cells = line.split(',')
      if (cells.length !== columns.length) throw new Error(`${name}의 열 수가 다릅니다`)
      const channels = ids.flatMap((id) => {
        const sample: Partial<ChannelSample> = {}
        for (const field of CHANNEL_FIELDS) {
          const value = cells[columns.indexOf(`ch${id}_${field}`)]
          if (value === undefined || value === '') continue
          if (field === 'read_ok' || field === 'suspect_fail') {
            if (value !== '0' && value !== '1') throw new Error(`${name}의 ch${id}_${field}는 0/1이어야 합니다`)
            sample[field] = value === '1'
          } else {
            const number = Number(value)
            if (value.trim() !== value || !Number.isFinite(number)) throw new Error(`${name}의 ch${id}_${field}가 숫자가 아닙니다`)
            sample[field] = number
          }
        }
        if (sample.dx === undefined && sample.dy === undefined) return []
        if (sample.dx === undefined || sample.dy === undefined) throw new Error(`${name}의 ch${id} 이동량이 일부 없습니다`)
        if (sample.status !== undefined && sample.status !== null) {
          if (!Number.isInteger(sample.status) || sample.status < 0 || sample.status > 65535) throw new Error(`${name}의 ch${id}_status 범위가 다릅니다`)
          // Status is authoritative for v2/v3. Keep explicit failures and the old motion sentinel defensive check.
          sample.read_ok = !!(sample.status & 1) && sample.read_ok !== false && sample.dx !== -32768 && sample.dy !== -32768
        }
        return [{ ...sample, channel_id: id, dx: sample.dx, dy: sample.dy }]
      })
      const elapsedUs = Number(cells[elapsed])
      if (cells[elapsed] === '' || !Number.isFinite(elapsedUs) || elapsedUs < 0) throw new Error(`${name}의 elapsed_us가 다릅니다`)
      frames.push({ board, elapsedUs, channels })
    }
  }
  if (!frames.length) throw new Error('sensor_<장치 키>.csv 기록이 없습니다')
  frames.sort((a, b) => a.elapsedUs - b.elapsedUs)
  const duration = session.duration_us
  return { id: session.recording_id, startedAt: session.recording_started_at, frames,
    ...(typeof duration === 'number' && Number.isSafeInteger(duration) && duration >= 0 && { timelineEndUs: duration }) }
}

const replayIndexes = new WeakMap<Recording, Map<string, RecordedFrame[]>>()

function framesByBoard(recording: Recording): Map<string, RecordedFrame[]> {
  let index = replayIndexes.get(recording)
  if (index) return index
  index = new Map()
  for (const frame of recording.frames) {
    const frames = index.get(frame.board)
    if (frames) frames.push(frame)
    else index.set(frame.board, [frame])
  }
  replayIndexes.set(recording, index)
  return index
}

/** Find the boundary of a time interval, including timestamp ties at the right edge by default. */
function frameEnd(frames: readonly { elapsedUs: number }[], atUs: number, inclusive = true): number {
  let start = 0
  let end = frames.length
  while (start < end) {
    const middle = start + Math.floor((end - start) / 2)
    if (frames[middle].elapsedUs > atUs || (!inclusive && frames[middle].elapsedUs === atUs)) end = middle
    else start = middle + 1
  }
  return start
}

/** The replay cursor is the clock for every observation. The live transport and its freshness timer are independent. */
function replayFeedback(recording: Recording, atUs: number): FeedbackStore {
  const feedback = emptyFeedback()
  for (const [source, track] of recording.feedback ?? []) {
    const end = frameEnd(track.frames, atUs)
    feedback.entries[source] = track.frames[end - 1]?.entry ?? track.waiting
  }
  return feedback
}

/**
 * The dashboard state at a point of the recording: latest values and recent |v| frames of the recorded boards,
 * which show as receiving. The registered mechanisms, boards and sensors stay as they are.
 */
export function replayState(state: AppState, recording: Recording, atUs: number): AppState {
  const values: Record<string, Values> = {}
  const traceFrames: Record<string, TraceFrame[]> = Object.fromEntries(Object.keys(state.traceFrames).map((key) => [key, []]))
  for (const [board, frames] of framesByBoard(recording)) {
    const end = frameEnd(frames, atUs)
    if (!end) continue
    const current: Values = {}
    for (const { channel_id, ...sample } of frames[end - 1].channels) current[channel_id] = sample
    values[board] = current
    const start = frameEnd(frames, atUs - TRACE_WINDOW_US, false)
    traceFrames[board] = frames.slice(start, end).map(({ channels, elapsedUs }) => traceFrame(channels, elapsedUs))
  }
  // Boards not in the recording show no values while replaying.
  const emptyValues = Object.fromEntries(Object.keys(state.values).map((key) => [key, {}]))
  return {
    ...state,
    feedback: replayFeedback(recording, atUs),
    values: { ...emptyValues, ...values },
    traceFrames,
    traceClockUs: atUs,
    collectors: state.collectors.map((c) => ({ ...c, link: values[c.key] ? 'connected' : c.link,
      data: values[c.key] ? 'fresh' : 'none', lastFrameAt: values[c.key] ? '재생' : c.lastFrameAt,
      frame: undefined, linkInfo: undefined, inputError: undefined }))
  }
}
