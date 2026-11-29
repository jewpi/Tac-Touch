// App state changed only by user actions and core messages. Pure reducer, no timers or I/O.
// Registered mechanisms and sensor groups are the GUI's observation setup (GUI-화면-계약 5.2):
// adding sensors does not change the MCU collection list.

import type { ChannelSample, CoreMsg, LinkPayload, LinkState } from '../core/mockCore'
import { rawVector, readSensorMessage } from '../core/sensorMessage'
import type { View } from '../model/status'
import type { ProductSensor } from '../features/profiles/model'
import { feedbackTransport, receiveFeedback, expireFeedback, type FeedbackStore } from './feedback'
import { disconnected, synchronize, workspaceOf, workspaceProblem } from '../app/snapshot'
import { pendingBoardDisplayLayout } from './boardDisplayLayout'
import { DEFAULT_SENSOR_INPUT_FORMAT, type SensorInputFormat } from '../../../shared/sensorInputFormat.mjs'
import { isFeedbackSource } from '../contracts/workspace'
import { isFeedbackPartId, MAX_MY_FEEDBACK_PARTS } from '../../../shared/myFeedback'

export interface Vector {
  dx: number
  dy: number
}

export interface Preset {
  model: string
  maker: string
  tags: string[]
  links: string[]
  /** Code name prefix for new mechanisms of this kind: gripper0, hand0, … */
  prefix: string
  /** 3D model shown in the mechanism view (S15P31C105-36 assets). */
  /** A built-in model, or a MY 기구 saved by URDF로 저장 (`my:<이름>`). */
  visual: 'ag95' | 'orca-left' | 'nova2' | `my:${string}`
}

/** MY 기구 as a preset: its model name is `my:<이름>` and its 3D model is the saved URDF. */
export const myPreset = (name: string): Preset => ({ model: `my:${name}`, maker: 'MY', tags: [], links: [], prefix: 'my', visual: `my:${name}` })

/** The 3D model of a mechanism: its preset's, or the saved MY 기구 it was added from; undefined without one. */
export const visualOf = (m: Pick<Mechanism, 'model'>): Preset['visual'] | undefined =>
  PRESETS.find((p) => p.model === m.model)?.visual ?? (m.model.startsWith('my:') ? (m.model as `my:${string}`) : undefined)

// Preset catalog (1-3). Link names are the GUI's attachment labels, not the models' URDF link names (-36).
// The AG-160-95 view uses DH's official AG95 description; its match with the AG-160-95 revision is unverified.
export const PRESETS: Preset[] = [
  { model: 'AG-160-95', maker: 'DH Robotics', tags: ['2지', '그리퍼'], links: ['left_finger', 'right_finger', 'base_link'], prefix: 'gripper', visual: 'ag95' },
  { model: 'orca HAND', maker: 'ORCA Dexterity', tags: ['5지', '핸드'], links: ['thumb', 'index', 'middle', 'ring', 'pinky', 'palm'], prefix: 'hand', visual: 'orca-left' },
  { model: 'Nova 2', maker: 'Dobot', tags: ['6축', '로봇팔'], links: ['base', 'link1', 'link2', 'link3', 'link4', 'link5', 'link6'], prefix: 'arm', visual: 'nova2' }
]

/** Which finger a sensor is on, from its link name: finger1/left, finger2/right, or unknown. */
const sideOf = (g: SensorGroup): 'left' | 'right' | null => {
  const link = g.mount?.link ?? g.link ?? ''
  return /finger1|left/i.test(link) ? 'left' : /finger2|right/i.test(link) ? 'right' : null
}

/**
 * The mechanism's attached sensors as [finger1/left, finger2/right] by link name. Sensors on a named finger go to
 * that side first; sensors on other links fill a side still empty, in order. A sensor is never shown on both sides,
 * so with only a right one the left stays empty. Used by 전체 화면 and the mechanism tab's default dashboard.
 */
export function fingerSensors(groups: SensorGroup[]): [SensorGroup | undefined, SensorGroup | undefined] {
  const unnamed = groups.filter((g) => !sideOf(g))
  const left = groups.find((g) => sideOf(g) === 'left') ?? unnamed.shift()
  const right = groups.find((g) => sideOf(g) === 'right') ?? unnamed.shift()
  return [left, right]
}

/** Icon of a mechanism: its preset's kind; a MY 기구 starts from an arm, so it shows as one. */
export const mechanismKind = (m: Pick<Mechanism, 'model'>): 'arm' | 'gripper' | 'hand' => {
  const prefix = PRESETS.find((p) => p.model === m.model)?.prefix
  return prefix === 'arm' || prefix === 'gripper' || prefix === 'hand' ? prefix : m.model.startsWith('my:') ? 'arm' : 'gripper'
}

/** Code name rule (like mcu0): prefix plus the first unused number from 0. */
/** Id of the next added mechanism; ids never reuse a removed mechanism's. */
export const nextMechanismId = (state: AppState): string => `mech${Math.max(0, ...state.mechanisms.flatMap((m) => /^mech\d+$/.test(m.id) ? [Number(m.id.slice(4))] : [])) + 1}`

export function codeName(prefix: string, taken: string[]): string {
  let n = 0
  while (taken.includes(`${prefix}${n}`)) n += 1
  return `${prefix}${n}`
}

export const NAME_MAX = 24

/** Why a display name cannot be used, or null: it must be non-empty, short and unique among its kind. */
export function nameProblem(name: string, others: string[]): string | null {
  const trimmed = name.trim()
  if (!trimmed) return '이름을 입력하세요'
  if (trimmed.length > NAME_MAX) return `${NAME_MAX}자 이하로 입력하세요`
  if (others.includes(trimmed)) return '이미 쓰는 이름입니다'
  return null
}

export interface Mechanism {
  /** undefined: auto, null: manual preview, string: explicit feedback source. */
  feedbackSource?: string | null
  /** Explicit ROS sources for the mapped parts of a saved MY mechanism, keyed by the mapped primary joint. */
  myFeedbackSources?: Record<string, string>
  id: string
  name: string
  model: string
  links: string[]
  control: { state: 'none' | 'connecting' | 'mock'; port: string | null }
  /** Mounted on another mechanism's link (a gripper on an arm's flange): shown at that link in the other's 기구 view. */
  parent?: MountOn | null
}

/**
 * Where a mechanism sits on another one's link: the link and an adapter offset in that link's frame, in mm and
 * degrees (URDF rpy order: roll about X, pitch about Y, yaw about Z, fixed axes). Saved as a fixed joint by URDF로 저장.
 */
export interface MountOn {
  id: string
  link: string
  xyz?: [number, number, number]
  rpy?: [number, number, number]
}

export interface Collector {
  /** Data source key ('sensor:<key>'); fixed once connected. */
  key: string
  /** Display name, editable; starts as the key. */
  name: string
  port: string
  info: string
  link: LinkState | null
  channels: number[]
  layout: NonNullable<LinkPayload['layout']>
  lastFrameAt: string | null
  /** PC receive times (ms, performance.now) of the latest frames, for the graph's 수신 rate. */
  frameTimes?: number[]
  data: View['data']
  inputError?: string
  linkInfo?: LinkPayload
  frame?: Extract<CoreMsg, { topic: 'sensor/frame' }>
  inputFormat?: SensorInputFormat
  /** One verified display layout for a new collector: true until a live link establishes its generation. */
  autoLayoutGeneration?: true | number
  /** Current live link, used to reject a firmware layout from an earlier connection. */
  linkGeneration?: number
  /** A firmware job can propose a display group once, including when a saved group takes precedence. */
  consumedDisplayLayoutJobId?: string
}

export type SensorKind = 'shear' | 'pressure' | 'force' | 'vibration' | 'temperature'

// Sensor kinds from the wireframe decisions. The label only; values are shown as the board sends them (dx, dy counts).
export const SENSOR_KINDS: { id: SensorKind; label: string; tag: string }[] = [
  { id: 'shear', label: '전단 촉각', tag: '전단' },
  { id: 'pressure', label: '압력', tag: '압력' },
  { id: 'force', label: '힘·토크', tag: '힘' },
  { id: 'vibration', label: '진동', tag: '진동' },
  { id: 'temperature', label: '온도', tag: '온도' }
]

export const kindOf = (id: SensorKind | undefined): (typeof SENSOR_KINDS)[number] => SENSOR_KINDS.find((k) => k.id === id) ?? SENSOR_KINDS[0]

export interface SensorGroup {
  id: string
  /** Display name, editable; starts as the id (S1, S2, …). */
  name: string
  /** Sensor kind per channel id; a channel without one is shear. */
  kinds: Record<number, SensorKind>
  /** Key of the collector board the channels come from. */
  board: string
  channels: number[]
  rows: number
  cols: number
  mechanismId: string | null
  link: string | null
  /** 3D placement on the mechanism model (센서 부착); absent until attached there. */
  mount?: Mount | null
  /** The sensor plate of a MY 기구 this sensor fills (its URDF link, e.g. tactile_sensor_S1); set by slots/fill. */
  slot?: string | null
  /** Applied product geometry, owned by the backend installation rather than a GUI attachment draft. */
  product?: { profile_id: string; version: string; sensors: ProductSensor[] }
}

/**
 * Sensor placement in a URDF link's frame, set in 센서 부착: the clicked face (±X/±Y/±Z of the link),
 * position in mm and XYZ Euler rotation in degrees. A display placement, not a measured position.
 */
export interface Mount {
  link: string
  face: string
  position: [number, number, number]
  rotation: [number, number, number]
}

/** Current raw samples and their received validity/placement, keyed by channel id of one board. */
export type Values = Record<number, Omit<ChannelSample, 'channel_id'>>
/** Valid |v| by channel in one board frame. An absent key leaves a gap at this frame. */
export type TraceFrame = Partial<Record<number, number>> & { atUs?: number }

export function traceFrame(channels: readonly Readonly<ChannelSample>[], atUs?: number): TraceFrame {
  const frame: TraceFrame = atUs === undefined ? {} : { atUs }
  for (const sample of channels) {
    // The last occurrence wins in older recordings.
    const vector = rawVector(sample)
    if (vector) frame[sample.channel_id] = Math.hypot(vector.dx, vector.dy)
    else delete frame[sample.channel_id]
  }
  return frame
}

export interface AppState {
  feedback?: FeedbackStore
  mechanisms: Mechanism[]
  collectors: Collector[]
  groups: SensorGroup[]
  /** Saved manual drafts, including boards currently displayed through a product profile. */
  manualGroups?: SensorGroup[]
  /** Keyed by board key first: every board numbers its channels from 0. */
  values: Record<string, Values>
  /** Recent frames per board in receive order, including frames with no valid channels. */
  traceFrames: Record<string, TraceFrame[]>
  /** Chart position on the same microsecond clock as the frame timestamps. */
  traceClockUs?: number
}

export const TRACE_LEN = 150
export const TRACE_WINDOW_US = 5_000_000
const RATE_FRAMES = 64

/**
 * Frames per second the PC received over the last 2 s of `times` (ms), or null with fewer than 3 frames there or
 * no time between them (frames stamped at one instant: no rate rather than Infinity Hz).
 * It is the receive rate of this app, not the sensor's own update rate or the board's read interval.
 */
export function receiveRate(times: number[] | undefined): number | null {
  if (!times || times.length < 3) return null
  const last = times[times.length - 1]
  const recent = times.filter((t) => t >= last - 2000)
  const span = last - recent[0]
  if (recent.length < 3 || !(span > 0)) return null
  return ((recent.length - 1) * 1000) / span
}

export type Action =
  | { type: 'feedback/message'; message: unknown; atMs: number }
  | { type: 'feedback/transport'; state: 'open' | 'ready' | 'closed'; session?: string }
  | { type: 'feedback/tick'; atMs: number }
  | { type: 'mechanism/feedback'; id: string; source: string | null | undefined }
  | { type: 'mechanism/my-feedback'; id: string; partId: string; source: string | null }
  | { type: 'runtime/snapshot'; payload: Record<string, unknown>; hydrateWorkspace: boolean; workspaceBaseline?: string }
  | { type: 'runtime/disconnected' }
  /** Without a name the mechanism gets the preset's code name (gripper0, hand0, …). */
  | { type: 'mechanism/add'; preset: Preset; name?: string }
  | { type: 'mechanism/rename'; id: string; name: string }
  | { type: 'mechanism/remove'; id: string }
  /** Mount a mechanism on another's link, or take it off (null). Display only; nothing moves. */
  | { type: 'mechanism/mount'; id: string; parent: MountOn | null }
  | { type: 'collector/rename'; key: string; name: string }
  | { type: 'mechanism/control'; id: string; state: Mechanism['control']['state']; port: string | null }
  | { type: 'collector/request'; key: string; port: string; info: string; inputFormat?: SensorInputFormat; autoLayout?: boolean }
  | { type: 'collector/display-layout'; key: string; generation: number; jobId?: string; reserved?: boolean }
  | { type: 'collector/error'; key: string; detail: string }
  | { type: 'collector/remove'; key: string }
  /** `at`: HH:MM:SS shown in the app; `atMs`: the receive time in ms (performance.now) for the 수신 rate. */
  | { type: 'core'; msg: unknown; at: string; atMs?: number; mock?: boolean }
  | { type: 'groups/add'; groups: (Omit<SensorGroup, 'id' | 'name' | 'kinds'> & { kinds?: SensorGroup['kinds'] })[] }
  /** 센서 설정: change name, channels, array shape or mechanism assignment (the board stays). */
  | { type: 'groups/update'; id: string; patch: Partial<Omit<SensorGroup, 'id' | 'board'>> }
  | { type: 'groups/remove'; id: string }
  /**
   * MY 기구 센서 자리, picked in the place's menu (or by MCP): each saved plate gets its data from the board, by a new
   * sensor on the saved channels or by the sensor already on exactly those channels (it may come off another place and
   * takes the saved array size and cell order). Nothing fills a place on its own.
   */
  | { type: 'slots/fill'; mechanismId: string; fills: { sensor: MySensorInfo; board: string }[] }

export const initialState: AppState = { mechanisms: [], collectors: [], groups: [], values: {}, traceFrames: {} }

export function appReducer(state: AppState, action: Action): AppState {
  if (!state.manualGroups || action.type === 'runtime/snapshot' || action.type === 'runtime/disconnected' || action.type === 'core' || action.type === 'collector/display-layout')
    return reduceAppState(state, action)
  // Edit the saved drafts, then project product boards for display. Hidden manual groups
  // still participate in identifier allocation and mechanism removal without being deleted.
  const products = state.groups.filter((group) => group.product)
  const assignedBoards = new Set(products.map((group) => group.board))
  const expanded = { ...state, manualGroups: undefined, groups: [...state.manualGroups, ...products] }
  const next = reduceAppState(expanded, action)
  if (next === expanded) return state
  const manualGroups = next.groups.filter((group) => !group.product)
  return { ...next, manualGroups, groups: [...manualGroups.filter((group) => !assignedBoards.has(group.board)), ...next.groups.filter((group) => group.product)] }
}

function reduceAppState(state: AppState, action: Action): AppState {
  switch (action.type) {
    case 'feedback/transport': return { ...state, feedback: feedbackTransport(state.feedback, action.state, action.session) }
    case 'feedback/message': {
      const feedback = receiveFeedback(state.feedback, action.message, action.atMs)
      return feedback === state.feedback ? state : { ...state, feedback }
    }
    case 'feedback/tick': {
      const feedback = expireFeedback(state.feedback, action.atMs)
      return feedback === state.feedback ? state : { ...state, feedback }
    }
    case 'mechanism/feedback':
      if (action.source != null && !isFeedbackSource(action.source)) return state
      return { ...state, mechanisms: state.mechanisms.map((m) => m.id === action.id ? { ...m, feedbackSource: action.source } : m) }
    case 'mechanism/my-feedback': {
      const { id, partId, source } = action
      const mechanism = state.mechanisms.find((m) => m.id === id)
      if (!mechanism?.model.startsWith('my:') || !isFeedbackPartId(partId) || (source !== null && !isFeedbackSource(source))) return state
      const sources = mechanism.myFeedbackSources ?? {}
      const previous = Object.hasOwn(sources, partId) ? sources[partId] : null
      if (previous === source) return state
      // A replaced MY file can leave an assignment for a joint no longer in its URDF. Explicitly selecting
      // that device again moves the old assignment. The picker excludes sources used by other visible parts.
      const others = Object.fromEntries(Object.entries(sources).filter(([part, device]) => part !== partId && device !== source))
      const myFeedbackSources = source === null ? others : { ...others, [partId]: source }
      if (Object.keys(myFeedbackSources).length > MAX_MY_FEEDBACK_PARTS) return state
      return { ...state, mechanisms: state.mechanisms.map((m) => m.id === id
        ? { ...m, myFeedbackSources: Object.keys(myFeedbackSources).length ? myFeedbackSources : undefined } : m) }
    }
    case 'runtime/snapshot': return synchronize(state, action.payload, action.hydrateWorkspace, action.workspaceBaseline)
    case 'runtime/disconnected': return disconnected(state)
    case 'mechanism/add': {
      const { preset } = action
      // Ids never reuse a removed mechanism's; the name is the given one or the preset's next code name.
      const id = nextMechanismId(state)
      const name = action.name?.trim() || codeName(preset.prefix, state.mechanisms.map((m) => m.name))
      const mechanism: Mechanism = { id, name, model: preset.model, links: preset.links, control: { state: 'none', port: null } }
      return { ...state, mechanisms: [...state.mechanisms, mechanism] }
    }
    case 'mechanism/rename':
      return { ...state, mechanisms: state.mechanisms.map((m) => (m.id === action.id ? { ...m, name: action.name.trim() } : m)) }
    case 'collector/rename':
      return { ...state, collectors: state.collectors.map((c) => (c.key === action.key ? { ...c, name: action.name.trim() } : c)) }
    case 'mechanism/remove':
      // Sensors stay and become unassigned; the GUI only drops its attachment info.
      return {
        ...state,
        // What was mounted on it comes off.
        mechanisms: state.mechanisms.filter((m) => m.id !== action.id).map((m) => (m.parent?.id === action.id ? { ...m, parent: null } : m)),
        groups: state.groups.map((g) => (g.mechanismId === action.id ? { ...g, mechanismId: null, link: null, mount: null, slot: null } : g))
      }
    case 'mechanism/mount': {
      // One level only (an arm carries a gripper, as the view and URDF로 저장 handle): not on itself, not on a
      // mechanism that is mounted itself, and not when something is mounted on this one.
      const { parent } = action
      if (
        parent &&
        (parent.id === action.id ||
          state.mechanisms.some((m) => m.id === parent.id && m.parent) ||
          state.mechanisms.some((m) => m.parent?.id === action.id))
      )
        return state
      return { ...state, mechanisms: state.mechanisms.map((m) => (m.id === action.id ? { ...m, parent } : m)) }
    }
    case 'mechanism/control':
      return {
        ...state,
        mechanisms: state.mechanisms.map((m) => (m.id === action.id ? { ...m, control: { state: action.state, port: action.port } } : m))
      }
    case 'collector/request': {
      // A new key adds a board; the same key (retry, other port, reconnect) restarts that board.
      const known = state.collectors.find((c) => c.key === action.key)
      const collector: Collector = { key: action.key, name: known?.name ?? action.key, port: action.port, info: action.info, inputFormat: action.inputFormat ?? (known ? known.inputFormat ?? 'csv' : DEFAULT_SENSOR_INPUT_FORMAT), link: null, channels: [], layout: [], lastFrameAt: null, data: 'none',
        consumedDisplayLayoutJobId: known?.consumedDisplayLayoutJobId,
        ...(!known && action.autoLayout ? { autoLayoutGeneration: true } : {}) }
      return {
        ...state,
        values: { ...state.values, [action.key]: {} },
        traceFrames: { ...state.traceFrames, [action.key]: [] },
        collectors: known ? state.collectors.map((c) => (c.key === action.key ? collector : c)) : [...state.collectors, collector]
      }
    }
    case 'collector/error':
      return { ...state, collectors: state.collectors.map((c) => c.key === action.key ? { ...c, link: 'disconnected', data: 'error', inputError: action.detail,
        linkGeneration: undefined, autoLayoutGeneration: undefined,
        linkInfo: { state: 'disconnected', port: c.port, lost: 0, invalid_lines: 0, profile_unknown: true, detail: action.detail } } : c) }
    case 'collector/remove': {
      // Every sensor on the board goes with it (asked in 제거's confirmation), and with them their attachments to
      // mechanisms; a MY 기구's saved plates stay on it. A board a product profile set up keeps its sensors: those are
      // changed in 제품 설치 설정.
      if (state.groups.some((g) => g.board === action.key && g.product)) return state
      const drop = <T,>(record: Record<string, T>): Record<string, T> => Object.fromEntries(Object.entries(record).filter(([key]) => key !== action.key))
      return {
        ...state,
        collectors: state.collectors.filter((c) => c.key !== action.key),
        groups: state.groups.filter((g) => g.board !== action.key),
        values: drop(state.values),
        traceFrames: drop(state.traceFrames)
      }
    }
    case 'core': {
      const input = readSensorMessage(action.msg, action.mock)
      if (input.kind === 'ignored') return state
      const source = input.kind === 'message' ? input.message.source : input.source
      const collector = state.collectors.find((c) => source === `sensor:${c.key}`)
      if (!collector) return state
      const update = (patch: Partial<Collector>): Collector[] => state.collectors.map((c) => (c === collector ? { ...c, ...patch } : c))
      if (input.kind !== 'message') return { ...state, collectors: update({ data: 'error', inputError: input.detail }) }
      const msg = input.message
      if (msg.topic === 'sensor/link') {
        const { state: link, channels, layout, profile_unknown } = msg.payload
        const linkGeneration = !action.mock && msg.context === 'live' && link !== 'disconnected' && typeof msg.link_gen === 'number'
          ? msg.link_gen : undefined
        const channelsChanged = channels !== undefined && (channels.length !== collector.channels.length || channels.some((id, i) => id !== collector.channels[i]))
        const interrupted = link !== 'connected' || collector.link !== 'connected' || profile_unknown || collector.linkInfo?.profile_unknown || channelsChanged
        return { ...state, collectors: update({
          link, linkGeneration, linkInfo: msg.payload, channels: channels ?? collector.channels, layout: layout ?? collector.layout,
          ...(collector.autoLayoutGeneration === undefined ? {} : {
            autoLayoutGeneration: link === 'disconnected' ? undefined
              : link === 'connected' && !action.mock && !msg.snapshot && msg.context === 'live' && typeof msg.link_gen === 'number' ? msg.link_gen
              : collector.autoLayoutGeneration
          }),
          ...(interrupted ? { data: link === 'disconnected' && collector.lastFrameAt ? 'stale' : 'none' } : {})
        }) }
      }
      if (collector.link !== 'connected' || collector.linkInfo?.profile_unknown) return state
      if (collector.frame?.session && msg.session) {
        if (collector.frame.session !== msg.session)
          return { ...state, collectors: update({ data: 'error', inputError: '코어 세션 변경 / 동기화 대기' }) }
        if (msg.seq! <= collector.frame.seq!) return state
      }
      // Current values are replaced, but missing channels leave gaps only at this frame.
      const values: Values = {}
      const previous = collector.data === 'fresh' ? state.traceFrames[collector.key] ?? [] : []
      for (const { channel_id, ...sample } of msg.payload.channels) values[channel_id] = sample
      const atUs = action.atMs === undefined ? undefined : Math.round(action.atMs * 1000)
      const samples = [...previous, traceFrame(msg.payload.channels, atUs)]
      const frames = atUs === undefined ? samples.slice(-TRACE_LEN) : samples.filter((sample, index) =>
        sample.atUs === undefined ? index >= samples.length - TRACE_LEN : sample.atUs >= atUs - TRACE_WINDOW_US)
      return {
        ...state,
        ...(atUs !== undefined && { traceClockUs: atUs }),
        values: { ...state.values, [collector.key]: values },
        traceFrames: { ...state.traceFrames, [collector.key]: frames },
        collectors: update({
          lastFrameAt: action.at,
          frame: msg,
          data: 'fresh',
          inputError: undefined,
          frameTimes: action.atMs === undefined ? collector.frameTimes : [...(collector.frameTimes ?? []), action.atMs].slice(-RATE_FRAMES)
        })
      }
    }
    case 'collector/display-layout': {
      const collector = state.collectors.find((c) => c.key === action.key)
      if (!state.manualGroups || !collector) return state
      const pending = pendingBoardDisplayLayout(collector)
      if (!pending || pending.generation !== action.generation || pending.jobId !== action.jobId) return state
      const { layout, jobId } = pending
      const collectors = state.collectors.map((c) => c === collector ? {
        ...c, autoLayoutGeneration: undefined, consumedDisplayLayoutJobId: jobId ?? c.consumedDisplayLayoutJobId
      } : c)
      const consumed = { ...state, collectors }
      if (action.reserved || state.groups.some((group) => group.board === collector.key) ||
          state.manualGroups.some((group) => group.board === collector.key)) return consumed
      const arranged = appReducer(consumed, { type: 'groups/add', groups: [{ ...layout, board: collector.key, mechanismId: null, link: null }] })
      return workspaceProblem(workspaceOf(arranged)) ? consumed : arranged
    }
    case 'groups/add': {
      let n = lastSensorNumber(state)
      const added = action.groups.map((group) => {
        const id = `S${++n}`
        return { kinds: {}, ...group, id, name: id }
      })
      const boards = new Set(added.map((group) => group.board))
      const collectors = state.collectors.map((c) => {
        if (!boards.has(c.key)) return c
        const jobId = pendingBoardDisplayLayout(c)?.jobId
        return jobId !== undefined || c.autoLayoutGeneration !== undefined
          ? { ...c, autoLayoutGeneration: undefined, consumedDisplayLayoutJobId: jobId ?? c.consumedDisplayLayoutJobId }
          : c
      })
      return { ...state, collectors, groups: [...state.groups, ...added] }
    }
    case 'groups/update': {
      if (state.groups.some((g) => g.id === action.id && g.product)) return state
      return { ...state, groups: state.groups.map((g) => (g.id === action.id ? { ...g, ...action.patch } : g)) }
    }
    case 'groups/remove':
      if (state.groups.some((g) => g.id === action.id && g.product)) return state
      return { ...state, groups: state.groups.filter((g) => g.id !== action.id) }
    case 'slots/fill': {
      // Each fill is checked against the state as it grows, so two fills never take the same channels or slot.
      return action.fills.reduce((next, { sensor, board }) => {
        const source = slotSource(next, action.mechanismId, sensor, board)
        if (source.kind === 'blocked') return next
        const placed = {
          mechanismId: action.mechanismId,
          link: sensor.parent,
          mount: { link: sensor.parent, face: sensor.face ?? '+Z', position: sensor.position, rotation: sensor.rotation },
          slot: sensor.link
        }
        const group = { board, channels: sensor.channels, rows: sensor.rows, cols: sensor.cols, ...placed }
        // A sensor taken over becomes the saved plate, array size and cell order included: a 1×4 on the same channels
        // would otherwise be drawn (and locked in 센서 설정) as 1×4 on a 2×2 plate.
        return source.kind === 'take'
          ? appReducer(next, { type: 'groups/update', id: source.group.id, patch: { ...placed, rows: sensor.rows, cols: sensor.cols, channels: sensor.channels } })
          : appReducer(next, { type: 'groups/add', groups: [group] })
      }, state)
    }
  }
}

/**
 * Grid spans for an array with more cells than channels (row-major): the last channel widens over
 * the rest of its row, and the last row's channels grow down over fully empty rows.
 */
export function cellSpans(n: number, rows: number, cols: number): { col: number; row: number }[] {
  const used = Math.ceil(n / cols)
  const lastRow = (used - 1) * cols
  return Array.from({ length: n }, (_, i) => ({ col: i === n - 1 ? cols - (i % cols) : 1, row: i >= lastRow ? Math.max(1, rows - used + 1) : 1 }))
}

/**
 * A sensor that fills a MY 기구 place: the plate is part of the saved mechanism, so this sensor is only the link from
 * that place to its board's channels. Removing it disconnects the place (연결 끊기); the plate stays.
 */
export const isPlaceLink = (group: SensorGroup): boolean => Boolean(group.slot && group.mechanismId)

/** Links other sensor groups on a mechanism are mounted on: 센서 부착 기본 위치 skips their spots. */
export const takenLinks = (groups: SensorGroup[], mechanismId: string, groupId: string): string[] =>
  groups.flatMap((g) => (g.mechanismId === mechanismId && g.id !== groupId && g.mount ? [g.mount.link] : []))

/** Highest sensor number in use; new sensors continue from it so a removed sensor's id is not reused. */
export const lastSensorNumber = (state: AppState): number => Math.max(0, ...(state.manualGroups ?? state.groups).flatMap((g) => /^S\d+$/.test(g.id) ? [Number(g.id.slice(1))] : []))

/**
 * Where a saved MY 기구 sensor's data comes from on `board`: a new sensor on its free saved channels, or the sensor
 * already on exactly those channels ('take'; `moves` when it is attached or assigned elsewhere, `reshape` when its
 * array size or cell order is not the saved plate's), or why neither.
 * The board's channels must be known first (its link reports them from the CSV header) and include the saved ones;
 * until then the place cannot be filled.
 */
export type SlotSource = { kind: 'new' } | { kind: 'take'; group: SensorGroup; moves: boolean; reshape: boolean } | { kind: 'blocked'; reason: string }

export function slotSource(state: AppState, mechanismId: string, sensor: MySensorInfo, board: string): SlotSource {
  if (state.groups.some((g) => g.mechanismId === mechanismId && g.slot === sensor.link)) return { kind: 'blocked', reason: '이미 센서가 있는 자리입니다' }
  const collector = state.collectors.find((c) => c.key === board)
  if (!collector) return { kind: 'blocked', reason: '연결된 보드가 아닙니다' }
  if (!collector.channels.length) return { kind: 'blocked', reason: '보드 채널 확인 전' }
  const missing = sensor.channels.filter((c) => !collector.channels.includes(c))
  if (missing.length) return { kind: 'blocked', reason: `이 보드에 ${channelRange(missing)} 없음` }
  const overlapping = state.groups.filter((g) => g.board === board && g.channels.some((c) => sensor.channels.includes(c)))
  if (!overlapping.length) return { kind: 'new' }
  const [group] = overlapping
  // One sensor on the same channels, in any cell order (a 2×2 made with 순서대로 채우기 is ch0 ch1 / ch2 ch3).
  const same = overlapping.length === 1 && group.channels.length === sensor.channels.length && sensor.channels.every((c) => group.channels.includes(c))
  if (!same) {
    const used = usedChannels(state, board)
    return { kind: 'blocked', reason: `${channelRange(sensor.channels.filter((c) => used.has(c)))} 사용 중` }
  }
  if (group.mechanismId === mechanismId && group.slot) return { kind: 'blocked', reason: `${group.name}이(가) 다른 자리를 받고 있습니다` }
  const reshape = group.rows !== sensor.rows || group.cols !== sensor.cols || group.channels.some((c, i) => c !== sensor.channels[i])
  return { kind: 'take', group, moves: Boolean(group.mount) || (group.mechanismId !== null && group.mechanismId !== mechanismId), reshape }
}

/** Why a saved MY 기구 sensor cannot get its data from `board` (null: it can). */
export function slotProblem(state: AppState, mechanismId: string, sensor: MySensorInfo, board: string): string | null {
  const source = slotSource(state, mechanismId, sensor, board)
  return source.kind === 'blocked' ? source.reason : null
}

/** Channels of a board already used by a sensor group. */
export const usedChannels = (state: AppState, board: string): Set<number> =>
  new Set(state.groups.filter((g) => g.board === board).flatMap((g) => g.channels))

/**
 * Map app state to the display contract's View for one board. Without a board key: the board of the
 * mechanism's first sensor, else the first board. Detection results are not produced yet (core, -38).
 */
export function toView(state: AppState, coreConnected: boolean, mechanismId?: string | null, board?: string): View {
  const mechanism = state.mechanisms.find((m) => m.id === mechanismId) ?? state.mechanisms[0]
  const key = board ?? state.groups.find((g) => mechanism && g.mechanismId === mechanism.id)?.board ?? state.collectors[0]?.key
  const collector = state.collectors.find((c) => c.key === key)
  const link = collector?.link ?? (collector ? 'connecting' : 'none')
  let data: View['data'] = 'none'
  if (link === 'connected') data = collector?.data ?? 'none'
  else if (link === 'disconnected' && collector?.lastFrameAt) data = 'stale'
  return {
    core: coreConnected ? 'connected' : 'disconnected',
    link: { state: link, profile_unknown: collector?.linkInfo?.profile_unknown ?? false },
    data,
    dataDetail: collector?.inputError,
    lastReceived: collector?.lastFrameAt ?? undefined,
    detect: {},
    gripper: !mechanism ? 'none' : mechanism.control.state === 'mock' ? 'mock' : 'unconnected'
  }
}

/** ch0–ch3 for consecutive ascending channels; otherwise each in order (an array keeps its cell order). */
export const channelRange = (channels: number[]): string =>
  channels.length < 2
    ? `ch${channels[0]}`
    : channels.every((c, i) => i === 0 || c === channels[i - 1] + 1)
      ? `ch${channels[0]}–ch${channels[channels.length - 1]}`
      : channels.map((c) => `ch${c}`).join('·')

/** Mean of channel vectors for the 1×1 view (display only; detection averages belong to the core). */
export function composite(vectors: Vector[]): Vector | null {
  if (!vectors.length) return null
  const sum = vectors.reduce((acc, v) => ({ dx: acc.dx + v.dx, dy: acc.dy + v.dy }), { dx: 0, dy: 0 })
  return { dx: sum.dx / vectors.length, dy: sum.dy / vectors.length }
}
