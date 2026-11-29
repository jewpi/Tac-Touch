import {
  emptyGripperHistory, GRIPPER_POINT_LIMIT, GRIPPER_WINDOW_US, readGripperControl,
  type GripperHistory, type GripperTimelineSegment, type GripperTrace,
} from './gripperCorrection'

interface RecordedGripperFrame {
  elapsedUs: number
  trace: Omit<GripperTrace, 'points'> | null
}

export interface RecordedGripperTrack {
  frames: RecordedGripperFrame[]
  segments: GripperTimelineSegment[]
}

type RecordedControlState = NonNullable<ReturnType<typeof readGripperControl>> & { session: string }

/** Form read-only tracks from recorded states. A missing request ends the target line. */
export function projectRecordedGripperTracks(events: readonly unknown[], startedUs: number): Map<string, RecordedGripperTrack> {
  const byDevice = new Map<string, RecordedControlState[]>()
  for (const event of events) {
    const state = readGripperControl(event)
    if (!state || state.source !== `gripper:${state.key}` || typeof state.session !== 'string' || !state.session ||
        !Number.isSafeInteger(state.atUs) || state.atUs < 0 || !Number.isSafeInteger(state.sequence) || state.sequence < 0) continue
    const states = byDevice.get(state.key)
    const entry = { ...state, session: state.session }
    if (states) states.push(entry)
    else byDevice.set(state.key, [entry])
  }

  const tracks = new Map<string, RecordedGripperTrack>()
  for (const [deviceKey, states] of byDevice) {
    const frames: RecordedGripperFrame[] = []
    const segments: GripperTimelineSegment[] = []
    let session: string | undefined
    let previousSequence = -1
    for (const state of states.sort((a, b) => a.atUs - b.atUs)) {
      const sameSession = state.session === session
      if (sameSession && state.sequence <= previousSequence) continue
      const elapsedUs = Math.max(0, state.atUs - startedUs)
      const previous = sameSession ? frames.at(-1)?.trace : null
      const position = state.configured ? state.position : null
      const trace = !state.configured ? null : {
        deviceKey, position, force: state.force, observed: state.observed, active: state.active, mock: state.mock,
        fault: state.fault, sequence: state.sequence,
        anchor: state.active ? state.anchor : position !== null ? previous?.anchor ?? null : null,
        cycle: state.active ? state.cycle : position !== null ? previous?.cycle ?? null : null,
      }
      frames.push({ elapsedUs, trace })

      let segment = segments.at(-1)
      if (segment && segment.endUs === null && (!sameSession || position === null)) segment.endUs = elapsedUs
      if (position !== null) {
        if (!segment || segment.endUs !== null) {
          segment = { session: state.session, points: [], startUs: elapsedUs, coreStartUs: state.atUs, endUs: null }
          segments.push(segment)
        }
        if (segment.points.at(-1)?.position !== position) segment.points.push({ atUs: elapsedUs, position })
      }
      session = state.session
      previousSequence = state.sequence
    }
    if (frames.some(({ trace }) => trace && (trace.position !== null || trace.anchor !== null || trace.observed !== null))) {
      tracks.set(deviceKey, { frames, segments })
    }
  }
  return tracks
}

function timeBound<T>(items: readonly T[], atUs: number, timeOf: (item: T) => number, inclusive: boolean): number {
  let left = 0, right = items.length
  while (left < right) {
    const mid = Math.floor((left + right) / 2)
    const time = timeOf(items[mid])
    if (time < atUs || (inclusive && time === atUs)) left = mid + 1
    else right = mid
  }
  return left
}

function segmentsAt(track: RecordedGripperTrack, atUs: number): GripperTimelineSegment[] {
  const fromUs = atUs - GRIPPER_WINDOW_US
  const segments: GripperTimelineSegment[] = []
  const pointTime = ({ atUs }: GripperTimelineSegment['points'][number]) => atUs
  let remaining = GRIPPER_POINT_LIMIT
  const last = timeBound(track.segments, atUs, (segment) => segment.startUs, true) - 1
  for (let index = last; index >= 0 && remaining; index--) {
    const segment = track.segments[index]
    if (segment.endUs !== null && segment.endUs <= fromUs) break
    const end = timeBound(segment.points, atUs, pointTime, true)
    // Keep the real preceding step so the plot can carry its target to the window boundary.
    const start = Math.max(0, end - remaining, timeBound(segment.points, fromUs, pointTime, false) - 1)
    const points = segment.points.slice(start, end)
    if (points.length) {
      const endUs = segment.endUs !== null && segment.endUs <= atUs ? segment.endUs : null
      segments.push({ ...segment, points, endUs })
      remaining -= points.length
    }
  }
  return segments.reverse()
}

/** Describe exactly what was known at the replay cursor, including after a backward seek. */
export function recordedGripperHistoryAt(tracks: ReadonlyMap<string, RecordedGripperTrack> | undefined, atUs: number): GripperHistory {
  const history = { ...emptyGripperHistory(), frozenAtUs: atUs }
  if (!tracks) return history
  const devices: [string, GripperTrace][] = []
  const segments: [string, GripperTimelineSegment[]][] = []
  for (const [key, track] of tracks) {
    const visible = segmentsAt(track, atUs)
    segments.push([key, visible])
    const index = timeBound(track.frames, atUs, (frame) => frame.elapsedUs, true) - 1
    const trace = track.frames[index]?.trace
    if (trace) devices.push([key, { ...trace, points: visible.flatMap((segment) => segment.points) }])
  }
  return { ...history, devices: Object.fromEntries(devices), segments: Object.fromEntries(segments),
    freshDeviceKeys: new Set(devices.map(([key]) => key)) }
}

export const recordedGripperDeviceKeys = (history: GripperHistory): string[] => Object.keys(history.segments)

export function selectRecordedGripperKey(history: GripperHistory, requested?: string, preferred?: string): string {
  const keys = recordedGripperDeviceKeys(history)
  if (requested && keys.includes(requested)) return requested
  if (preferred && keys.includes(preferred)) return preferred
  return keys.length === 1 ? keys[0] : ''
}
