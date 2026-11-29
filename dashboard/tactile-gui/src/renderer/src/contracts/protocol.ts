// Shared application wire contract. No React, Electron or mock implementation dependencies.
export type ResStatus = 'accepted' | 'applied' | 'rejected' | 'timeout' | 'unknown'
export interface Req {
  type: 'req'
  req_id: string
  session: string
  kind: string
  body: Record<string, unknown>
}
export interface Res {
  type: 'res'
  req_id: string
  session: string
  status: ResStatus
  detail?: string
  result?: unknown
}
export interface CallerIdentity { caller_id: string; grants: string[] }
export type ExecutionContext = 'live' | 'replay' | 'mock'
export type ConnectionState = 'open' | 'ready' | 'closed'

export type LinkState = 'connecting' | 'connected' | 'no_data' | 'disconnected'

export interface LinkPayload {
  state: LinkState
  port: string
  lost: number
  invalid_lines: number
  profile_unknown: boolean
  /** channel_id list confirmed from the CSV header (empty until known). */
  channels?: number[]
  /** Connection detail per channel (config/layout fields); the GUI never infers MUX values. */
  layout?: { channel_id: number; mux: string; mux_channel: number }[]
  /** Why the core closed or could not open the port (열기 실패·USB 분리, -113); null after a normal 해제. */
  detail?: string | null
}

/** Optional row-major display template, verified by the live Core for this header. */
export interface BoardDisplayLayout {
  rows: number
  cols: number
  channels: number[]
}

export interface FramePayload {
  display_layout?: BoardDisplayLayout
  /** Verified firmware job that reopened a registered collector on this live connection. */
  display_layout_job_id?: string
  source_profile?: string
  motion_wire_version?: number
  sequence?: number | null
  channels: ChannelSample[]
}

export interface ChannelSample {
  channel_id: number
  dx: number | null
  dy: number | null
  read_ok?: boolean | null
  suspect_fail?: boolean
  tip_dx?: number | null
  tip_dy?: number | null
  frame_avg?: number | null
  shutter?: number | null
  iqa?: number | null
  status?: number | null
  motion_status?: number
  motion_quality?: number | null
}

// The in-process mock omits the wire envelope; external messages must pass readSensorMessage.
export interface Envelope {
  /** Local transport marker for cached handshake messages; remote JSON cannot set this. */
  snapshot?: boolean
  session?: string
  seq?: number
  t_host_us?: number
  t_device_ms?: number | null
  msg_ver?: string
  context?: ExecutionContext
  run_id?: string | null
  link_gen?: number | null
}

export type CoreMsg = Envelope & (
  | { type: 'msg'; topic: 'sensor/link'; source: string; payload: LinkPayload }
  | { type: 'msg'; topic: 'sensor/frame'; source: string; payload: FramePayload }
)

/** The GUI's own link to the core (WebSocket open/closed), not a core message. */
export interface CoreLinkEvent {
  type: 'core'
  state: ConnectionState
  session?: string
  identity?: CallerIdentity
  detail?: string
}

export type Incoming = ApplicationMessage | Res | CoreLinkEvent

export interface PortInfo {
  path: string
  info: string
  /** Replay/demo port: the only device_key the core accepts for it (other names are rejected). */
  device_key?: string
}

export interface CoreClient {
  readonly session: string
  readonly mock: boolean
  readonly identity?: CallerIdentity
  readonly state?: ConnectionState
  send(req: Req): void
  subscribe(listener: (msg: Incoming) => void): () => void
}


/** Feature services validate their own payloads; the transport only handles the shared envelope. */
export interface ApplicationPayloads {
  'app/state': Record<string, unknown>
  'app/error': Record<string, unknown>
  'record/state': Record<string, unknown>
  'config/layout': Record<string, unknown>
  'config/state': Record<string, unknown>
  'detect/result': Record<string, unknown>
  'control/mode': Record<string, unknown>
  'control/state': Record<string, unknown>
  'control/event': Record<string, unknown>
  'control/recovery': Record<string, unknown>
  'gripper/command': Record<string, unknown>
  'gripper/state': Record<string, unknown>
  'robot/state': Record<string, unknown>
  'ros/state': Record<string, unknown>
  'scenario/state': Record<string, unknown>
  'scenario/event': Record<string, unknown>
}
export type ServiceMessage = { [K in keyof ApplicationPayloads]: Envelope & {
  type: 'msg'; topic: K; source: string; payload: ApplicationPayloads[K]
} }[keyof ApplicationPayloads]
export type ApplicationMessage = CoreMsg | ServiceMessage
export type ApplicationTopic = ApplicationMessage['topic']
export const APPLICATION_TOPICS: ReadonlySet<string> = new Set<ApplicationTopic>([
  'sensor/link', 'sensor/frame', 'app/state', 'app/error', 'record/state', 'config/layout', 'config/state',
  'detect/result', 'control/mode', 'control/state', 'control/event', 'control/recovery', 'gripper/command', 'gripper/state', 'robot/state', 'ros/state', 'scenario/state', 'scenario/event'
])
export const RESPONSE_STATUSES: ReadonlySet<string> = new Set<ResStatus>(['accepted', 'applied', 'rejected', 'timeout', 'unknown'])
export const isSensorMessage = (message: ApplicationMessage): message is CoreMsg =>
  message.topic === 'sensor/link' || message.topic === 'sensor/frame'
export const messageKey = (message: ApplicationMessage): string => {
  const payload = message.payload as unknown as Record<string, unknown>
  return JSON.stringify([message.topic, message.source, payload.tip ?? payload.finger ?? null])
}
