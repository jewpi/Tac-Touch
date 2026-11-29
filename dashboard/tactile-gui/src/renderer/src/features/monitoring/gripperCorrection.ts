import type { ApplicationMessage, ConnectionState } from '../../contracts/protocol'

export interface GripperPoint { atUs: number; position: number }
export interface GripperTrace {
  deviceKey: string
  points: GripperPoint[]
  anchor: number | null
  position: number | null
  force: number | null
  observed: number | null
  active: boolean
  mock: boolean
  fault: string | null
  cycle: string | null
  sequence: number
}
/** Plot timeline in the renderer's clock for live data or elapsed time for recorded data. */
export interface GripperTimelineSegment {
  session: string
  points: GripperPoint[]
  startUs: number
  coreStartUs: number
  endUs: number | null
}
export interface GripperHistory {
  session: string
  devices: Record<string, GripperTrace>
  segments: Record<string, GripperTimelineSegment[]>
  transport?: ConnectionState
  frozenAtUs?: number
  freshDeviceKeys: ReadonlySet<string>
}
export const GRIPPER_POINT_LIMIT = 256
export const GRIPPER_WINDOW_US = 30_000_000
export const emptyGripperHistory = (session = ''): GripperHistory => ({ session, devices: {}, segments: {}, freshDeviceKeys: new Set() })
export function selectGripperKey(history: GripperHistory, requested?: string, preferred?: string): string {
  const keys = Object.keys(history.devices)
  return requested ?? (preferred && keys.includes(preferred) ? preferred : keys.length === 1 ? keys[0] : '')
}
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
const number = (value: unknown): number | null => typeof value === 'number' && Number.isFinite(value) ? value : null

export function readGripperControl(input: unknown) {
  if (!object(input) || input.type !== 'msg' || input.topic !== 'control/state' || !object(input.payload)) return null
  const body = input.payload
  const key = body.device_key
  const atUs = number(input.t_host_us), sequence = number(input.seq)
  if (typeof key !== 'string' || !key || key.length > 64 || atUs === null || sequence === null) return null
  const target = object(body.target) ? body.target : null
  const correction = object(body.correction) ? body.correction : null
  return { key, atUs, sequence, session: input.session, source: input.source, configured: body.adapter !== 'unconfigured',
    position: target && number(target.position), force: target && number(target.force),
    observed: number(body.observed_position), active: correction !== null,
    anchor: correction && number(correction.anchor_position),
    cycle: correction ? `${number(body.generation) ?? ''}:${number(correction.start_us) ?? ''}` : null,
    mock: body.execution_context === 'mock' || body.adapter === 'mock',
    fault: typeof body.fault === 'string' ? body.fault : null }
}

export function isGripperTraceFresh(history: GripperHistory, key: string): boolean {
  return history.freshDeviceKeys.has(key) && (history.transport === undefined || history.transport === 'ready')
}

/** Keep the total number of plot points per device bounded across all its connections. */
function retainTimeline(segments: GripperTimelineSegment[], nowUs: number): GripperTimelineSegment[] {
  const fromUs = nowUs - GRIPPER_WINDOW_US
  const kept: GripperTimelineSegment[] = []
  let remaining = GRIPPER_POINT_LIMIT
  for (let index = segments.length - 1; index >= 0 && remaining > 0; index--) {
    const segment = segments[index]
    if (segment.endUs != null && segment.endUs <= fromUs) break
    const points = gripperWindowPoints(segment.points, fromUs).slice(-remaining)
    if (points.length) {
      kept.push({ ...segment, points })
      remaining -= points.length
    }
  }
  return kept.reverse()
}

export function setGripperHistoryTransport(
  history: GripperHistory, state: ConnectionState, session: string, receivedAtMs: number
): GripperHistory {
  const transport = state === 'ready' && !session ? 'open' : state
  const ready = state === 'ready' && session !== ''
  if (history.transport === transport && (!ready || history.session === session)) return history
  const nowUs = receivedAtMs * 1_000
  const pivot = ready ? nowUs : history.frozenAtUs ?? nowUs
  const segments: GripperHistory['segments'] = Object.fromEntries(Object.entries(history.segments).flatMap(([key, timeline]) => {
    const kept = retainTimeline(timeline.map((segment) =>
      segment.endUs == null ? { ...segment, endUs: pivot } : segment), pivot)
    return kept.length ? [[key, kept]] : []
  }))
  return { ...history, segments, transport, freshDeviceKeys: new Set(),
    session: ready ? session : history.session,
    devices: ready && history.session !== session ? {} : history.devices,
    frozenAtUs: ready ? undefined : history.frozenAtUs ?? nowUs }
}

function receivePlotTarget(
  timeline: GripperTimelineSegment[], session: string, atUs: number, nowUs: number, position: number | null
): GripperTimelineSegment[] {
  if (position === null) return retainTimeline(timeline, nowUs)
  const active = timeline.at(-1)
  if (!active || active.endUs != null) {
    return retainTimeline([...timeline, { session, points: [{ atUs: nowUs, position }],
      startUs: nowUs, coreStartUs: atUs, endUs: null }], nowUs)
  }
  const previous = active.points.at(-1)!
  if (previous.position === position) return retainTimeline(timeline, nowUs)
  // Preserve Core-relative command spacing inside a connection when possible,
  // but never backdate before the existing point or place a command in the future.
  const plotUs = Math.max(previous.atUs, Math.min(nowUs, active.startUs + atUs - active.coreStartUs))
  return retainTimeline([...timeline.slice(0, -1), {
    ...active, points: [...active.points, { atUs: plotUs, position }],
  }], nowUs)
}

/** Keep received command targets only; a target is never substituted for device observation. */
export function receiveGripperControl(history: GripperHistory, message: ApplicationMessage, receivedAtMs?: number): GripperHistory {
  if (message.session !== history.session) return history
  if (history.transport !== undefined && history.transport !== 'ready') return history
  const state = readGripperControl(message)
  if (!state) return history
  const { key, atUs, sequence, position } = state
  const previous = Object.hasOwn(history.devices, key) ? history.devices[key] : undefined
  const repeat = previous && sequence === previous.sequence
  if (previous && (sequence < previous.sequence || (repeat && (isGripperTraceFresh(history, key)
    || (position !== null && position !== previous.position))))) return history
  if (previous?.points.length && atUs < previous.points.at(-1)!.atUs) return history
  const cycle = state.active ? state.cycle : previous?.cycle ?? null
  const anchor = state.active ? state.anchor : previous?.anchor ?? null
  let points = previous?.points ?? []
  // Repeated ownership/heartbeat states must not fill the chart or evict actual changes.
  const last = points.at(-1)
  if (!repeat && position !== null && (!last || position !== last.position)) {
    points = [...points, { atUs, position }].slice(-GRIPPER_POINT_LIMIT)
  }
  const trace: GripperTrace = repeat ? previous : {
    deviceKey: key, points, anchor, position: position ?? previous?.position ?? null,
    force: state.force, observed: state.observed, active: state.active, mock: state.mock, fault: state.fault,
    cycle, sequence
  }
  const previousTimeline = Object.hasOwn(history.segments, key) ? history.segments[key] : []
  const timeline = receivePlotTarget(previousTimeline, history.session, atUs,
    receivedAtMs === undefined ? atUs : receivedAtMs * 1_000, position)
  const segments = timeline.length ? { ...history.segments, [key]: timeline } : { ...history.segments }
  if (!timeline.length) delete segments[key]
  const freshDeviceKeys = history.freshDeviceKeys.has(key) ? history.freshDeviceKeys : new Set([...history.freshDeviceKeys, key])
  return { ...history, segments, freshDeviceKeys, devices: { ...history.devices, [key]: trace } }
}

/** Carry the last known target into the window without inventing earlier measurements. */
export function gripperWindowPoints(points: GripperPoint[], fromUs: number): GripperPoint[] {
  const first = points.findIndex((point) => point.atUs >= fromUs)
  const visible = first < 0 ? [] : points.slice(first)
  const previous = first < 0 ? points.at(-1) : points[first - 1]
  if (!previous || visible[0]?.atUs === fromUs) return visible
  return [{ atUs: fromUs, position: previous.position }, ...visible]
}

/** Horizontal segments show the last received target until the next target arrives. */
export function gripperStepPath(points: GripperPoint[], x: (atUs: number) => number, y: (position: number) => number, toUs?: number): string {
  const path = points.map((point, index) => `${index ? 'H' : 'M'}${x(point.atUs).toFixed(2)}${index ? 'V' : ','}${y(point.position).toFixed(2)}`).join(' ')
  return path && toUs !== undefined ? `${path} H${x(toUs).toFixed(2)}` : path
}
