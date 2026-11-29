import { randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { isAbsolute } from 'node:path'
import { createConnection } from 'node:net'
import { promisify } from 'node:util'
import { z } from 'zod'
import { decodeLocalFrames } from '../src/shared/localFrames.mts'
import { DEFAULT_SENSOR_INPUT_FORMAT, SENSOR_INPUT_FORMATS, installedSensorInputFormat, isSensorInputFormat } from '../src/shared/sensorInputFormat.mts'
import { GuiMcpError } from '../src/shared/mcpGuiError.mts'

const execute = promisify(execFile)
const desktopEndpoints = new WeakMap()

export const managedDesktop = (env) => Boolean(env.TACTILE_MCP_DESKTOP_PC)

async function desktopCredentials(env) {
  const pc = env.TACTILE_MCP_DESKTOP_PC
  const mode = env.TACTILE_MCP_DESKTOP_MODE
  if (process.platform !== 'linux' || !pc || !isAbsolute(pc) || !['live', 'demo'].includes(mode)) {
    throw new Error('Invalid Linux desktop backend configuration')
  }
  const childEnv = { ...process.env }
  for (const key of ['PYTHONHOME', 'PYTHONPATH']) delete childEnv[key]
  for (const [name, value] of [['XDG_RUNTIME_DIR', env.TACTILE_MCP_DESKTOP_RUNTIME], ['XDG_STATE_HOME', env.TACTILE_MCP_DESKTOP_STATE]]) {
    if (value) childEnv[name] = value
    else delete childEnv[name]
  }
  let result
  try {
    const { stdout } = await execute('/usr/bin/python3', ['-m', 'core.application.desktop', '--mcp-connect', ...(mode === 'demo' ? ['--demo'] : [])], {
      cwd: pc, env: childEnv, timeout: 5000, maxBuffer: 8192
    })
    result = JSON.parse(stdout)
  } catch {
    throw new Error('Cannot authenticate to the running desktop backend; open the Linux app and retry')
  }
  if (!result || typeof result.socket !== 'string' || !isAbsolute(result.socket) || result.socket.includes('\0') ||
      Buffer.byteLength(result.socket) > 107 ||
      typeof result.token !== 'string' || !/^[A-Za-z0-9_-]{32,128}$/.test(result.token) ||
      result.mode !== (mode === 'demo' ? 'mock' : 'live')) throw new Error('Invalid desktop backend credentials')
  return result
}

function desktopEndpoint(env) {
  let pending = desktopEndpoints.get(env)
  if (!pending) {
    pending = desktopCredentials(env).catch((error) => {
      if (desktopEndpoints.get(env) === pending) desktopEndpoints.delete(env)
      throw error
    })
    desktopEndpoints.set(env, pending)
  }
  return pending
}

const MESSAGE_LIMIT = 2 * 1024 * 1024
const RESULT_LIMIT = 256 * 1024
const REQUEST_LIMIT = 64 * 1024
const SCENARIO_FILE_LIMIT = 128 * 1024
const SCENARIO_REQUEST_LIMIT = 256 * 1024
const REQUEST_TIMEOUT_MS = 5_000
const ACTION_TIMEOUT_MS = 15_000
const ROS_OPERATION_TIMEOUT_MS = 75_000
const CONTROL_RECOVERY_TIMEOUT_MS = 60_000
const SNAPSHOT_TIMEOUT_MS = 1_500
const DERIVED_WINDOW_US = 2_000_000
const MODES = new Set(['live', 'mock', 'replay'])
const key = z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/)
const discoveredRosRole = { target: z.enum(['arm', 'gripper']), config_revision: z.string().regex(/^[a-f0-9]{64}$/) }
const firmwarePort = z.string().min(1).max(512)
const firmwareApprovalDetails = z.strictObject({
  board: key,
  model: z.string().min(1).max(128),
  version: z.string().min(1).max(128),
  port: firmwarePort
})
const profileVersion = z.string().regex(/^[a-zA-Z0-9_.-]{1,64}$/).refine((value) => value !== '.' && value !== '..')
const offset = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional()
const listLimit = z.number().int().min(1).max(100).optional()
const listInput = { offset, limit: listLimit }
const scenarioCorrection = z.strictObject({
  source: z.string().regex(/^sensor:[A-Za-z0-9_-]{1,64}$/).optional(),
  policy: z.enum(['bounded_step', 'hold_motion']).optional(),
  force: z.number().int().min(0).max(100).optional(),
  max_close_delta: z.number().int().min(0).max(1000).optional(),
  settings: z.record(z.string(), z.union([z.boolean(), z.number(), z.string()])).optional()
}).optional().describe('Backend-owned correction settings fixed for this run. Omit source to use the existing sensor assignment. An explicit sensor must be assigned to the gripper. For return-home-v1 omit this field or supply {}.')
const scenarioId = z.string().regex(/^[a-z0-9][a-z0-9_.-]{0,63}$/)
const scenarioRevision = z.number().int().min(1)
const scenarioGraspArgs = z.strictObject({
  grasp_position: z.number().int().min(50).max(999).optional().describe('Fixed grasp position in gripper device units. The saved template and opening position set the allowed range.'),
  initial_force: z.number().int().min(20).max(100).optional().describe('Initial force setting in percent, used for the first opening and grasp.')
}).refine((args) => args.grasp_position !== undefined || args.initial_force !== undefined, 'Provide grasp_position or initial_force')
  .optional()
const scenarioFileName = z.string().min(1).max(255).regex(/^[^/\\\0]+\.py$/i)
const scenarioContent = z.string().min(1).max(SCENARIO_FILE_LIMIT)
  .refine((value) => Buffer.byteLength(value, 'utf8') <= SCENARIO_FILE_LIMIT, 'Scenario file exceeds 128 KiB')
  .describe('UTF-8 Python file contents. Core parses reviewed originals or a literal SCENARIO configuration; it never executes the imported file.')
const profileData = z.record(z.string(), z.unknown())
const vector = z.array(z.number()).length(3)
const profileMount = z.strictObject({ link: z.string().min(1).max(128), position: vector, rotation: vector })

function endpoint(value) {
  let url
  try {
    url = new URL(value || 'ws://127.0.0.1:8765')
  } catch {
    throw new Error('TACTILE_CORE_URL must be a local WebSocket URL')
  }
  if (url.protocol !== 'ws:' || !['127.0.0.1', '[::1]'].includes(url.hostname) ||
      url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('TACTILE_CORE_URL must use ws://127.0.0.1 or ws://[::1] with the backend port')
  }
  return url
}

async function withDeadline(promise, ms, error) {
  let timer
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(error instanceof Error ? error : new Error(error)), ms)
    })])
  } finally {
    clearTimeout(timer)
  }
}

class CoreConnection {
  #socket
  #opened = Promise.withResolvers()
  #ended = Promise.withResolvers()
  #session = null
  #pending = null
  #failure = null

  constructor(target, onObservation, { local = false, approve, signal } = {}) {
    this.local = local
    this.approve = approve
    this.signal = signal
    const receive = (data) => {
      if (this.#failure) return
      if (typeof data !== 'string' || Buffer.byteLength(data, 'utf8') > MESSAGE_LIMIT) {
        this.#fail('PC backend message exceeded the MCP input limit')
        return
      }
      let message
      try {
        message = JSON.parse(data)
      } catch {
        this.#fail('PC backend returned invalid JSON')
        return
      }
      if (!message || !['msg', 'res'].includes(message.type) || typeof message.session !== 'string' || !message.session) {
        this.#fail('PC backend returned an invalid envelope')
        return
      }
      if (this.#session !== null && this.#session !== message.session) {
        this.#fail('PC backend session changed during the MCP call')
        return
      }
      this.#session = message.session
      if (message.type === 'msg') {
        onObservation?.(message)
      } else if (message.req_id === this.#pending?.id) {
        // The gateway can send an accepted or timeout notice before a final reply.
        if (!['accepted', 'timeout'].includes(message.status)) this.#pending.resolve(message)
        else if (message.status === 'accepted') this.#pending.accepted = message.result
      }
    }
    if (local) {
      const socket = createConnection(target)
      const decode = decodeLocalFrames(1024 * 1024, receive)
      socket.once('connect', this.#opened.resolve)
      socket.once('close', () => this.#fail('PC backend Unix connection closed'))
      socket.on('error', () => this.#fail('Could not connect to the PC backend Unix socket'))
      socket.on('data', (data) => {
        try { decode(data) } catch {
          this.#fail('PC backend returned an invalid Unix frame')
          socket.destroy()
        }
      })
      this.#socket = { send: (data) => socket.write(data + '\n'), close: () => socket.destroy() }
    } else {
      const socket = new WebSocket(target)
      socket.addEventListener('open', this.#opened.resolve, { once: true })
      socket.addEventListener('close', () => this.#fail('PC backend WebSocket closed'), { once: true })
      socket.addEventListener('error', () => this.#fail('Could not connect to the PC backend WebSocket'), { once: true })
      socket.addEventListener('message', ({ data }) => receive(data))
      this.#socket = socket
    }
  }

  #fail(reason) {
    if (this.#failure) return
    this.#failure = new Error(reason)
    this.#ended.resolve(this.#failure)
  }

  async wait(promise, timeoutMs, timeoutMessage) {
    if (this.#failure) throw this.#failure
    const result = await withDeadline(Promise.race([promise, this.#ended.promise]), timeoutMs, timeoutMessage)
    if (result instanceof Error) throw result
    return result
  }

  async open(token) {
    await this.wait(this.#opened.promise, REQUEST_TIMEOUT_MS, 'PC backend connection timed out')
    if (token) {
      const identity = await this.request('client/hello', { client: 'mcp', token })
      if (this.local && identity?.client !== 'mcp') throw new Error('PC backend did not verify the local MCP role')
    }
    await this.request('subscribe')
  }

  close() {
    this.#socket.close()
  }

  async request(kind, body = {}, action = false) {
    const firmwareUpload = kind === 'firmware/upload'
    const motionFullWrite = kind === 'diagnostic/request' && ['start', 'recover'].includes(body.action)
    const controlRecoveryStart = kind === 'control/recovery' && body.action === 'start'
    const approvalMessage = firmwareUpload ? 'Firmware upload requires managed desktop approval'
      : motionFullWrite ? 'Motion FULL requires managed desktop approval'
        : controlRecoveryStart ? 'Equipment recovery requires managed desktop approval' : null
    if (approvalMessage && (!this.local || !action)) {
      throw new GuiMcpError('APPROVAL_REQUIRED', approvalMessage)
    }
    if (this.local && action) {
      const pending = await this.#request('mcp/prepare-action', { kind, body }, false)
      if (approvalMessage && pending?.approval_required !== true) {
        throw new GuiMcpError('APPROVAL_REQUIRED', approvalMessage)
      }
      if (pending?.approval_required === true) {
        if (!this.approve) throw new GuiMcpError('APPROVAL_REQUIRED', 'Operator confirmation is required')
        const { challenge, expires_at_ms: expiresAt } = pending
        if (typeof challenge !== 'string' || !/^[A-Za-z0-9_-]{24,128}$/.test(challenge) || !Number.isSafeInteger(expiresAt)) {
          throw new GuiMcpError('APPROVAL_INVALID', 'Invalid pending approval from PC backend')
        }
        const operation = { kind, body }
        if (firmwareUpload) {
          const details = firmwareApprovalDetails.safeParse(pending.approval_details)
          if (!details.success || details.data.port !== body.port) {
            throw new GuiMcpError('APPROVAL_INVALID', 'Invalid firmware target details from PC backend')
          }
          operation.approval_details = details.data
        }
        const remaining = expiresAt - Date.now()
        const expired = new GuiMcpError('APPROVAL_EXPIRED', 'Operator confirmation expired')
        if (remaining <= 0) throw expired
        const prompt = new AbortController()
        const signal = this.signal ? AbortSignal.any([this.signal, prompt.signal]) : prompt.signal
        try {
          const confirmed = await this.wait(this.approve(operation, signal, remaining), remaining, expired)
          if (confirmed !== true) throw new GuiMcpError('APPROVAL_DECLINED', 'Operator did not confirm the operation')
          this.signal?.throwIfAborted()
          if (Date.now() >= expiresAt) throw expired
        } finally {
          prompt.abort()
        }
        return this.#request('mcp/execute-action', { challenge }, true, kind, body.action)
      }
      if (pending?.approval_required !== false) throw new Error('Invalid approval policy response from PC backend')
    }
    return this.#request(kind, body, action)
  }

  async #request(kind, body, action, operation = kind, operationAction = body.action) {
    this.signal?.throwIfAborted()
    const id = randomUUID()
    const request = { type: 'req', req_id: id, kind, body }
    if (kind !== 'subscribe' && kind !== 'client/hello') request.session = this.#session
    const payload = JSON.stringify(request)
    const libraryImport = kind === 'scenario/library' && ['inspect', 'save'].includes(body.action) ||
      kind === 'mcp/prepare-action' && body.kind === 'scenario/library' && ['inspect', 'save'].includes(body.body?.action)
    if (Buffer.byteLength(payload, 'utf8') > (libraryImport ? SCENARIO_REQUEST_LIMIT : REQUEST_LIMIT)) {
      throw new Error('MCP request exceeds the PC backend size limit')
    }
    if (this.#failure) throw this.#failure
    const pending = { id, ...Promise.withResolvers(), accepted: null }
    this.#pending = pending
    let reply
    try {
      this.#socket.send(payload)
      const nativeDialog = body.command?.kind === 'export_recording_csv' || body.command?.kind === 'import_recording_csv'
      let timeout = action ? ACTION_TIMEOUT_MS : REQUEST_TIMEOUT_MS
      if (operation === 'mcp/gui-call') timeout = nativeDialog ? 48_000 : 23_000
      if (operation === 'ros/request' && ['discover', 'observe_discovered', 'start_discovered'].includes(operationAction)) timeout = ROS_OPERATION_TIMEOUT_MS
      if (operation === 'control/recovery' && operationAction === 'start') timeout = CONTROL_RECOVERY_TIMEOUT_MS
      reply = await this.wait(pending.promise, timeout,
        'PC backend did not send a final reply in time')
    } catch (error) {
      if (!action) throw error
      const runId = pending.accepted?.run_id
      const hint = typeof runId === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(runId) ? ' for run ' + runId : ''
      throw new Error(error.message + '. Action outcome is unknown; query current status' + hint + ' before retrying.')
    } finally {
      this.#pending = null
    }
    if (reply.status !== 'applied') {
      const detail = kind === 'client/hello' ? 'PC backend rejected the MCP credentials' :
        (typeof reply.detail === 'string' && reply.detail.slice(0, 400)) || 'PC backend rejected the request'
      const code = reply.result?.code
      throw typeof code === 'string' ? new GuiMcpError(code, detail) : new Error(detail)
    }
    return reply.result
  }
}

async function connectCore(env, options, desktop) {
  const token = desktop?.token ?? env.TACTILE_MCP_CORE_TOKEN
  if (!token && env.TACTILE_MCP_DEMO !== '1') {
    throw new Error('Set TACTILE_MCP_CORE_TOKEN for the PC backend, or enable TACTILE_MCP_DEMO for a mock backend')
  }
  options.signal?.throwIfAborted()
  const observer = options.createObserver?.()
  const client = new CoreConnection(desktop?.socket ?? endpoint(env.TACTILE_CORE_URL), observer?.onObservation, {
    local: Boolean(desktop), approve: options.approve, signal: options.signal
  })
  const cancel = () => client.close()
  options.signal?.addEventListener('abort', cancel, { once: true })
  const close = () => {
    options.signal?.removeEventListener('abort', cancel)
    client.close()
  }
  try {
    await client.open(token)
    if (!token) await requireMock(client)
    return { client, close, observer }
  } catch (error) {
    close()
    throw error
  }
}

async function withCoreConnection(env, options, invoke) {
  options.signal?.throwIfAborted()
  let connection
  if (managedDesktop(env)) {
    const cached = desktopEndpoints.get(env)
    const pending = cached ?? desktopEndpoint(env)
    try {
      connection = await connectCore(env, options, await pending)
    } catch (error) {
      options.signal?.throwIfAborted()
      if (desktopEndpoints.get(env) === pending) desktopEndpoints.delete(env)
      if (!cached) throw error
      // A restarted Core can rotate its credentials. Only the connection handshake is retried.
      connection = await connectCore(env, options, await desktopEndpoint(env))
    }
  } else {
    connection = await connectCore(env, options)
  }
  try {
    return await invoke(connection.client, connection.observer)
  } finally {
    connection.close()
  }
}

export function relayGuiCommand(command, env, { approve, signal, action } = {}) {
  return withCoreConnection(env, { approve, signal }, (client) => client.request('mcp/gui-call', { command }, action))
}

async function appState(client) {
  const state = await client.request('app/state')
  if (!state || !MODES.has(state.mode)) throw new Error('PC backend did not return a supported application mode')
  return state
}

async function requireMock(client) {
  if ((await appState(client)).mode !== 'mock') throw new Error('This MCP operation requires the PC backend in mock mode')
}

function isObservation(message) {
  return ['0.1', '0.2'].includes(message.msg_ver) &&
    (message.msg_ver === '0.1' || MODES.has(message.context)) &&
    Number.isSafeInteger(message.seq) && message.seq >= 0 &&
    Number.isSafeInteger(message.t_host_us) && message.t_host_us >= 0 &&
    message.payload !== null && typeof message.payload === 'object' && !Array.isArray(message.payload)
}

function sensorObserver(deviceKey) {
  const source = 'sensor:' + deviceKey
  const sample = Promise.withResolvers()
  let link, previousFrame, diagnostic
  const detections = new Map()
  let armed = false

  const generation = (message) => message.link_gen ?? message.payload.connection_generation ?? (message.msg_ver === '0.2' ? 0 : null)
  const sameGeneration = (first, second) => generation(first) === generation(second)
  const recent = (observation, frame) => observation && sameGeneration(observation, frame) &&
    Math.abs(frame.t_host_us - observation.t_host_us) <= DERIVED_WINDOW_US
  const publicSample = (frame) => ({
    frame,
    link,
    detection: [...detections.values()].filter((result) => recent(result, frame)),
    diagnostic: recent(diagnostic, frame) ? diagnostic : null
  })

  return {
    onObservation(message) {
      if (!isObservation(message)) return
      if (message.topic === 'detect/result' && message.payload.src_source === source) {
        if (detections.size < 64 || detections.has(message.payload.tip)) detections.set(message.payload.tip, message)
      }
      if (message.source !== source) return
      if (message.topic === 'sensor/link') {
        if (!link || !sameGeneration(link, message) || message.payload.state !== 'connected') {
          previousFrame = diagnostic = undefined
          detections.clear()
        }
        link = message
      } else if (message.topic === 'sensor/diagnostic') {
        diagnostic = message
      } else if (message.topic === 'sensor/frame' && link?.payload.state === 'connected' &&
          (generation(link) === null || sameGeneration(link, message)) && Array.isArray(message.payload.channels)) {
        if (previousFrame && message.seq <= previousFrame.seq) return
        if (armed && previousFrame && sameGeneration(previousFrame, message) && message.t_host_us > previousFrame.t_host_us) {
          sample.resolve(publicSample(message))
        }
        previousFrame = message
      }
    },
    async result(client) {
      armed = true
      return client.wait(sample.promise, SNAPSHOT_TIMEOUT_MS,
        'No fresh sensor frame arrived for ' + source + ' (link: ' + (link?.payload.state ?? 'unavailable') + ')')
    }
  }
}

function rosObserver({ target, device_id }) {
  const topic = target === 'arm' ? 'robot/state' : 'gripper/state'
  const latest = new Map()
  return {
    onObservation(message) {
      if (!isObservation(message) || message.topic !== topic || message.context !== 'live' ||
          !['receiving', 'unavailable'].includes(message.payload.transport_state)) return
      const device = message.payload.device_id
      if (typeof device !== 'string' || (device_id !== undefined && device !== device_id)) return
      const old = latest.get(device)
      if ((old && old.seq >= message.seq) || (!old && latest.size >= 16)) return
      latest.set(device, message)
    },
    result() {
      const feedback = [...latest.values()]
      const available = feedback.some(({ payload }) => payload.valid === true && payload.transport_state === 'receiving')
      return { target, status: available ? 'observed' : 'unavailable', feedback }
    }
  }
}

function page(items, start = 0, limit = 20) {
  if (!Array.isArray(items)) throw new Error('PC backend did not return a list')
  const pageItems = items.slice(start, start + limit)
  const next = start + pageItems.length
  return { items: pageItems, total: items.length, next_offset: next < items.length ? next : null }
}

export function sensorConnectionFormat(state, deviceKey) {
  const device = state.devices?.find((item) => item.device_key === deviceKey)
  if (isSensorInputFormat(device?.input_format)) return device.input_format
  const configured = installedSensorInputFormat(deviceKey, state.profiles, state.installations)
  return configured ?? (device ? 'csv' : DEFAULT_SENSOR_INPUT_FORMAT)
}

export function coreTools(env = process.env, approve) {
  const token = env.TACTILE_MCP_CORE_TOKEN
  const managed = managedDesktop(env)
  const demo = managed ? env.TACTILE_MCP_DESKTOP_MODE === 'demo' : env.TACTILE_MCP_DEMO === '1'
  const tools = []

  const add = (name, description, fields, invoke, { action = false, observe, desktopAction = false, authorizedControl = false } = {}) => {
    const schema = z.strictObject(fields)
    tools.push({
      name, description, readOnly: !action, inputSchema: z.toJSONSchema(schema),
      async run(input, { signal } = {}) {
        const parsed = schema.safeParse(input ?? {})
        if (!parsed.success) {
          throw new Error('Invalid MCP arguments: ' + parsed.error.issues.map(({ path, message }) =>
            [path.join('.'), message].filter(Boolean).join(': ')).join('; '))
        }
        if (authorizedControl && !token && !managed) throw new Error('Explicit MCP backend token is required for control actions')
        const createObserver = observe ? () => observe(parsed.data) : undefined
        return withCoreConnection(env, { approve, signal, createObserver }, async (client, observer) => {
          if (action && !desktopAction && !authorizedControl) await requireMock(client)
          const output = await invoke(client, parsed.data, observer)
          if (output === undefined) throw new Error('PC backend did not return a result')
          if (Buffer.byteLength(JSON.stringify(output), 'utf8') > RESULT_LIMIT) {
            throw new Error('Result exceeds the MCP output limit; request a smaller page or a narrower tool')
          }
          return output
        })
      }
    })
  }

  add('get_app_state', 'Read PC backend mode, connected devices, workspace, recording and detection settings. correction_inputs reports the existing sensor-group assignment, gripper ID, origin and blocking detail used for correction; a product profile is not required for assigned workspace sensors.', {}, appState)
  add('get_workspace', 'Read the saved PC workspace of mechanisms and sensor groups.', {},
    (client) => client.request('app/workspace', { action: 'get' }))
  add('list_device_ports', 'List local ports visible to the PC backend without connecting to them.', listInput,
    async (client, args) => {
      await appState(client) // Port inventory is application-wide, even on older gateways.
      return page(await client.request('device/ports'), args.offset, args.limit)
    })
  add('get_sensor_snapshot', 'Wait for a fresh frame from a connected sensor; include its link and recent detector or diagnostic observations when available. Values retain backend units, validity, session and timestamps.',
    { device_key: key.describe('Sensor device key, e.g. demo or mcu0, without the sensor: prefix') },
    (client, _, observer) => observer.result(client), { observe: ({ device_key }) => sensorObserver(device_key) })
  add('list_product_profiles', 'List available product profiles and versions.', listInput,
    async (client, args) => page(await client.request('profile/request', { action: 'list' }), args.offset, args.limit))
  add('get_product_profile', 'Read one exact product profile version, including its channel mapping and installation geometry.',
    { profile_id: key, version: profileVersion }, (client, args) => client.request('profile/request', { action: 'get', ...args }))
  add('get_ros_feedback', 'Read the last ROS feedback observed by Core for the arm or gripper. Includes Core timestamps and unavailable states. Does not connect ROS or publish a command.',
    { target: z.enum(['arm', 'gripper']), device_id: key.optional() },
    (_client, _args, observer) => observer.result(), { observe: rosObserver })
  add('get_gripper_status', 'Read gripper service status for one device key or all grippers in the caller scope.', { device_key: key.optional() },
    (client, args) => client.request('control/request', { action: 'status', ...args }))
  add('get_control_recovery_status', 'Read the latest arm and gripper recovery job, progress, actions, observed RobotMode and failure reason. Query this after an interrupted recovery request before retrying. This does not send device commands.',
    {}, (client) => client.request('control/recovery', { action: 'status' }))
  add('get_recording_status', 'Read the current PC recording status, including the origin and runs of a scenario recording.', {},
    (client) => client.request('record/request', { action: 'status' }))
  add('list_recordings', 'List recordings newest first, with completeness and scenario run outcomes when available. Use next_offset to page.', listInput,
    async (client, args) => {
      const records = await client.request('record/request', { action: 'list' })
      records.sort((a, b) => String(b.started_at ?? '').localeCompare(String(a.started_at ?? '')))
      return page(records, args.offset, args.limit)
    })
  add('get_recording_events', 'Read a bounded page from a closed recording. Use next_offset to continue and inspect skipped for malformed or oversized events.',
    { recording_id: key, offset, limit: z.number().int().min(1).max(40).optional(), include_snapshot: z.boolean().optional() },
    async (client, args) => {
      const result = await client.request('record/request',
        { action: 'get', recording_id: args.recording_id, offset: args.offset ?? 0, limit: args.limit ?? 10 })
      if (args.include_snapshot) return result
      const { snapshot: _, ...metadata } = result.metadata
      return { ...result, metadata }
    })
  add('search_recording_events', 'Find events in a closed recording by inclusive elapsed microseconds, sensor device key, topic or detection state such as slip. Returns playback locators; use next_offset to continue even if no matches appear. While indexing is true, retry next_offset to continue a cold seek.',
    { recording_id: key, from_us: offset, to_us: offset, device_key: key.optional(),
      topic: z.string().regex(/^[A-Za-z][A-Za-z0-9_./-]{0,79}$/).optional(),
      detection_state: z.enum(['normal', 'suspect', 'slip', 'undetermined']).optional(),
      offset, limit: z.number().int().min(1).max(40).optional() },
    (client, args) => client.request('record/request', { action: 'search', ...args }))
  add('list_scenarios', 'List built-in and saved scenarios, display names, source filenames, correction settings, required roles, supported contexts and argument schemas. return-home-v1 requires robot and gripper roles. It observes the gripper opening to 1000 device units before moving to the home target. The built-in target is 90,0,90,0,-90,0 degrees. A saved return-home file may set home_joints to six comma-separated angles in degrees. It requires no sensor input.', listInput,
    async (client, args) => {
      await appState(client)
      const { scenarios } = await client.request('scenario/request', { action: 'list' })
      return page(scenarios, args.offset, args.limit)
    })
  add('list_saved_scenarios', 'List saved user scenarios with display names, original filenames, revisions, movement arguments and backend correction settings. Does not execute a scenario or open equipment.', listInput,
    async (client, args) => {
      const { scenarios } = await client.request('scenario/library', { action: 'list' })
      return page(scenarios, args.offset, args.limit)
    })
  add('inspect_scenario_file', 'Inspect supplied Python file contents without importing or executing the file. Returns the supported managed template, movement arguments and original backend correction settings, or a reason the file cannot be registered.',
    { file_name: scenarioFileName, content: scenarioContent },
    (client, args) => client.request('scenario/library', { action: 'inspect', ...args }))
  if (managed || token) {
    add('save_scenario', 'Save a user scenario without executing it. Supply file_name and content for a new entry. An omitted or blank display_name uses an automatic name on creation. To edit, use scenario_id and expected_revision from list_saved_scenarios. To tune an existing Hold or Pick-place item, pass a partial args object with grasp_position or initial_force and omit file_name and content. Stored settings take effect on the next run. For a saved return-home-v1 item, set custom home_joints in the managed file args as six comma-separated angles in degrees. Keep correction empty.',
      { file_name: scenarioFileName.optional(), content: scenarioContent.optional(), display_name: z.string().max(100).optional(),
        args: scenarioGraspArgs, correction: scenarioCorrection, scenario_id: scenarioId.optional(), expected_revision: scenarioRevision.optional() },
      (client, args) => {
        if (args.args && !args.scenario_id) throw new Error('Editing grasp arguments requires an existing scenario_id')
        if (args.args && (args.file_name !== undefined || args.content !== undefined)) {
          throw new Error('Edit grasp arguments separately from file replacement')
        }
        if (!args.scenario_id && (!args.file_name || !args.content)) throw new Error('New scenarios require file_name and content')
        if (args.scenario_id && args.expected_revision === undefined) throw new Error('Editing a scenario requires expected_revision')
        if ((args.file_name === undefined) !== (args.content === undefined)) throw new Error('Supply file_name and content together')
        return client.request('scenario/library', { action: 'save', ...args }, true)
      }, { action: true, desktopAction: true })
    add('delete_scenario', 'On explicit request, remove a saved user scenario using its exact scenario_id and expected_revision from list_saved_scenarios. Preserves the original file, run history and any existing run.',
      { scenario_id: scenarioId, expected_revision: scenarioRevision },
      (client, args) => client.request('scenario/library', { action: 'delete', ...args }, true),
      { action: true, desktopAction: true })
  }
  add('get_scenario_status', 'Read one run status, or page through runs in the current backend session. Includes hold_seconds and hold_remaining_seconds for the timed hold countdown, the first failure when available, grasp_lost for an observed loss allowed by the demo, transient sensor_wait, stop evidence, and resource reservation status.',
    { run_id: key.optional(), ...listInput }, async (client, { run_id, offset, limit }) => {
      await appState(client)
      const result = await client.request('scenario/request', run_id ? { action: 'status', run_id } : { action: 'status' })
      return run_id ? result : { ...page(result.runs, offset, limit), launcher_alive: result.launcher_alive }
    })

  if (managed) {
    const limited = { action: true, desktopAction: true }
    if (env.TACTILE_MCP_DESKTOP_MODE === 'live') {
      const fullJobId = z.string().regex(/^[a-f0-9]{32}$/)
      add('get_sensor_full_status', 'Read Motion FULL availability, your owned job, and any local job eligible for recovery for an exact sensor key. To read a specific owned job, use its original sensor key and job ID. This does not connect or send a command to the sensor.',
        { device_key: key, job_id: fullJobId.optional() }, (client, args) => client.request('diagnostic/request',
          { action: args.job_id ? 'status' : 'inspect', ...args }))
      add('start_sensor_full_check', 'Only on explicit request, ask the operator to approve one FULL recheck of the exact connected Motion v1 sensor. Use get_sensor_full_status for the result or after an interrupted response.',
        { device_key: key }, (client, args) => client.request('diagnostic/request', { action: 'start', ...args }, true), limited)
      add('recover_sensor_full_check', 'Only on explicit request after the operator has physically power-cycled and reconnected the same sensor, use the recovery job ID from get_sensor_full_status and ask for confirmation. A job started in the local GUI can be recovered, with only its ID and recovery confirmation returned. This does not run another FULL.',
        { device_key: key, job_id: fullJobId, power_cycle_confirmed: z.literal(true) },
        (client, args) => client.request('diagnostic/request', { action: 'recover', ...args }, true), limited)
      add('list_firmware_upload_options', 'List connected USB sensor boards with a registered firmware image. Returns the exact port and target_id for each candidate, or the reason no candidates are available.',
        {}, (client) => client.request('firmware/options'))
      add('get_firmware_upload_status', 'Read the latest firmware upload job, including upload, header and sensor reception results, or null when there is no job. Supply the upload job id to verify it still identifies the latest job.',
        { id: z.string().regex(/^[a-f0-9]{32}$/).optional() }, async (client, args) => (await client.request('firmware/status', args)) ?? null)
      add('upload_sensor_firmware', 'Only on explicit request, ask the operator to approve one upload of the registered firmware image to the exact port and target_id from list_firmware_upload_options. Returns the job when the request is accepted; use get_firmware_upload_status to check the result.',
        { port: firmwarePort, target_id: z.string().regex(/^[a-f0-9]{64}$/) },
        (client, args) => client.request('firmware/upload', args, true), limited)
    }
    add('validate_product_profile', 'Validate a proposed product profile against the Core schema without saving it.',
      { profile: profileData }, (client, args) => client.request('profile/request', { action: 'validate', ...args }))
    add('save_product_profile', 'Save a validated product profile under an exact immutable ID and version. This does not install it.',
      { profile: profileData }, (client, args) => client.request('profile/request', { action: 'save', ...args }, true), limited)
    add('apply_product_profile', 'Install an existing product profile version on a connected sensor. A live installation requires one-use operator approval.',
      { device_key: key, profile_id: key, version: profileVersion, mechanism_id: key.optional(),
        gripper_id: key.optional(), mount: profileMount.optional() },
      (client, args) => client.request('profile/request', { action: 'apply', ...args }, true), limited)
    add('unapply_product_profile', 'Remove the installed profile from the specified sensor. A live change requires one-use operator approval.',
      { device_key: key }, (client, args) => client.request('profile/request', { action: 'unapply', ...args }, true), limited)
    add('connect_sensor', 'Connect a specified sensor collector port only when requested. Omit input_format to reuse a known format or use Motion for a new board. Opening a port can restart the board.',
      { device_key: key, port: z.string().min(1).max(512), input_format: z.enum(SENSOR_INPUT_FORMATS).optional() },
      async (client, args) => {
        const input_format = args.input_format ?? sensorConnectionFormat(await appState(client), args.device_key)
        return (await client.request('device/connect', { role: 'collector', ...args, input_format }, true)) ?? { applied: true }
      }, limited)
    add('disconnect_sensor', 'Disconnect the specified sensor collector when explicitly requested.',
      { device_key: key }, async (client, args) => (await client.request('device/disconnect', { role: 'collector', ...args }, true)) ?? { applied: true }, limited)
    add('get_ros_observation_status', 'Check the shared ROS observation phase and configured arm/gripper endpoint states without connecting or starting drivers. A missing endpoint does not establish whether a driver is running.',
      {}, async (client) => {
        const { phase, detail, arm, gripper, config } = await client.request('ros/request', { action: 'status' })
        return {
          phase, detail,
          arm: { ...arm, enabled: Boolean(config?.arm_driver && config.arm_driver !== 'disabled') },
          gripper: { ...gripper, enabled: Boolean(config?.gripper_driver && config.gripper_driver !== 'disabled') }
        }
      })
    add('discover_ros_drivers', 'Inspect the configured ROS state endpoints before choosing an observation or startup. Reuses an active observer or performs a one-shot ROS graph scan. Missing means the configured endpoint was not seen, not proof the driver is stopped.',
      {}, async (client) => {
        const status = await client.request('ros/request', { action: 'status' })
        return client.request('ros/request', { action: 'discover', config_revision: status?.config_revision ?? null })
      })
    add('observe_discovered_ros_driver', 'Observe one previously discovered ROS role using its saved configuration revision. Reuses the shared observer or verifies the selected endpoint before opening it. Does not start a driver.',
      discoveredRosRole, async (client, args) => {
        const result = await client.request('ros/request', { action: 'observe_discovered', ...args }, true)
        return { target: args.target, phase: result.phase, ...result[args.target] }
      }, limited)
    add('start_discovered_ros_driver', 'Only on explicit request, ask the operator to confirm idle equipment and start one enabled saved ROS role reported missing by discover_ros_drivers. Refuses existing endpoints, unknown state, and sessions with app-started drivers. Startup can move equipment.',
      discoveredRosRole, async (client, args) => {
        const result = await client.request('ros/request',
          { action: 'start_discovered', ...args, confirm: true, confirm_idle: true }, true)
        return { target: args.target, phase: result.phase, ...result[args.target] }
      }, limited)
    add('connect_gripper_observer', 'Discover the configured gripper state endpoint, then observe it using the shared ROS observer. Does not start a driver.',
      {}, async (client) => {
        const status = await client.request('ros/request', { action: 'status' })
        if (!status?.config || status.config.gripper_driver === 'disabled') throw new Error('Enable and save a gripper ROS configuration first')
        const config_revision = status.config_revision
        const discovered = await client.request('ros/request', { action: 'discover', config_revision })
        if (!['external', 'app'].includes(discovered.gripper?.status)) {
          throw new Error('No verified gripper state endpoint to observe; check discover_ros_drivers')
        }
        return client.request('ros/request', { action: 'observe_discovered', config_revision, target: 'gripper' }, true)
      }, limited)
    add('disconnect_gripper_observer', 'Disconnect the shared ROS observation session when requested. Refuses sessions with drivers started by the application. Existing external drivers are left running.',
      {}, (client) => client.request('ros/request', { action: 'disconnect_observer' }, true), limited)
    add('start_recording', 'Start a manual recording when explicitly requested. Scenarios manage their own recording lifecycle.', {},
      (client) => client.request('record/request', { action: 'start' }, true), limited)
    add('stop_recording', 'Stop a manual recording when explicitly requested. Scenario recordings finish with their runs.', {},
      (client) => client.request('record/request', { action: 'stop' }, true), limited)
  }

  if (managed ? env.TACTILE_MCP_MANAGED_ALLOW_ROS === '1' : env.TACTILE_MCP_ALLOW_ROS === '1' && token) {
    const ros = { action: true, authorizedControl: true }
    add('get_ros_settings', 'Read ROS configuration, status and discovered choices. Requires an unscoped authenticated MCP caller and backend ROS opt-in.',
      {}, (client) => client.request('ros/request', { action: 'options' }), ros)
    add('save_ros_settings', 'Only on explicit request, save validated ROS settings. AG95 automatically binds gripper_cmd control; its legacy enabled toggle is normalized from the selected driver. gripper_control can override the command topic, device ID and backend position/force bounds. AG95 settings require drive permission. Saving or connecting sends no target.',
      { config: z.record(z.string(), z.unknown()) }, (client, args) => client.request('ros/request', { action: 'save', ...args }, true), ros)
    add('check_ros_environment', 'Only on explicit request, check the saved ROS environment at its exact configuration revision.',
      { config_revision: z.string().regex(/^[a-f0-9]{64}$/) }, (client, args) => client.request('ros/request', { action: 'check', ...args }, true), ros)
    add('connect_ros', 'Only on explicit request, observe existing ROS drivers using the exact saved configuration revision.',
      { config_revision: z.string().regex(/^[a-f0-9]{64}$/) }, (client, args) => client.request('ros/request', { action: 'connect', ...args }, true), ros)
    add('start_ros_drivers', 'Only on explicit request, start specified saved ROS driver roles after confirming the equipment is idle. Starting a driver can move equipment.',
      { config_revision: z.string().regex(/^[a-f0-9]{64}$/), targets: z.array(z.enum(['arm', 'gripper'])).min(1).max(2),
        confirm: z.literal(true), confirm_idle: z.literal(true) },
      (client, args) => client.request('ros/request', { action: 'start', ...args }, true), ros)
    add('disconnect_ros', 'Only on explicit request, disconnect ROS and request shutdown of drivers started by the application. Physical stop must be independently verified.',
      {}, (client) => client.request('ros/request', { action: 'disconnect' }, true), ros)
  }

  if (managed ? env.TACTILE_MCP_MANAGED_ALLOW_LIVE_CONTROL === '1' : env.TACTILE_MCP_ALLOW_LIVE_CONTROL === '1' && token) {
    const control = { action: true, authorizedControl: true }
    if (managed && !demo) {
      add('recover_robot_and_gripper', 'Only on explicit request, ask the operator to confirm idle equipment and clear surroundings, then recover the exact robot and gripper according to observed state. May clear errors, power on or enable the robot. Never resumes scenarios or correction, opens the gripper, or initializes it. Requires managed live-control opt-in and one-use approval. Waits for the final result; query get_control_recovery_status after interruption.',
        { devices: z.strictObject({ robot: z.string().regex(/^robot:[A-Za-z0-9_-]{1,64}$/),
          gripper: z.string().regex(/^gripper:[A-Za-z0-9_-]{1,64}$/) }), confirm_idle: z.literal(true) },
        (client, args) => client.request('control/recovery', { action: 'start', command_id: randomUUID(), ...args }, true), control)
    }
    add('claim_gripper_control', 'Only on explicit request, acquire a bounded gripper command lease. Requires a drive-granted MCP token, configured adapter, verified live limits and backend authorization.',
      { device_key: key, ttl_ms: z.number().int().min(100).max(30000).optional() },
      (client, args) => client.request('control/request', { ...args, action: 'claim' }, true), control)
    add('move_gripper', 'Only on explicit request, send a bounded gripper target using an existing ownership generation. Publication does not confirm physical completion.',
      { device_key: key, generation: z.number().int().nonnegative(), position: z.number().int().min(0).max(1000),
        force: z.number().int().min(0).max(100), command_id: z.string().min(1).max(128) },
      (client, args) => client.request('control/request', { ...args, action: 'move' }, true), control)
    add('release_gripper_control', 'Only on explicit request, release the command lease. This does not establish a physical stop or open the gripper.',
      { device_key: key, generation: z.number().int().nonnegative() },
      (client, args) => client.request('control/request', { ...args, action: 'release' }, true), control)
    add('start_gripper_correction', 'Only on explicit request, start backend correction using an owned gripper generation, assigned sensor and observed anchor position. Optional slip_trigger_score (greater than 0 and less than 1, default 0.2) configures Motion slip confirmation and release thresholds for this start. Requires hold_motion for that option. Uses the same ROS publisher, drive authorization and limits as manual control.',
      { device_key: key, generation: z.number().int().nonnegative(), source: z.string().regex(/^sensor:[A-Za-z0-9_-]{1,64}$/),
        policy: z.enum(['bounded_step', 'hold_motion']), anchor_position: z.number().int().min(0).max(1000),
        force: z.number().int().min(0).max(100), max_close_delta: z.number().int().min(0).max(1000),
        max_runtime_ms: z.number().int().min(100).max(3600000).optional(),
        slip_trigger_score: z.number().gt(0).lt(1).optional() },
      (client, { slip_trigger_score, ...args }) => {
        if (slip_trigger_score !== undefined && args.policy !== 'hold_motion') throw new Error('slip_trigger_score requires hold_motion')
        return client.request('control/correction', { ...args, action: 'start',
          ...(args.policy !== 'hold_motion' ? {} : { settings: {
            position_feedback_max_close_delta: args.max_close_delta,
            ...(slip_trigger_score === undefined ? {} : { slip_trigger_score, slip_release_score: slip_trigger_score,
              position_relax_score_threshold: slip_trigger_score }) } }) }, true)
      }, control)
    add('stop_gripper_correction', 'Only on explicit request, stop backend correction and return command ownership using the current generation. This does not open the gripper or confirm a physical stop.',
      { device_key: key, generation: z.number().int().nonnegative() },
      (client, args) => client.request('control/correction', { ...args, action: 'stop' }, true), control)
    add('start_scenario', 'Only on explicit request, start a registered scenario with explicit device roles. For a saved user scenario, omit args and correction to use its saved snapshot. Hold and Pick-place with start_from_current verify the arm is idle and observe the gripper open to 1000 before moving directly to the first pick target. Keep the path clear and support or remove any held object before starting. With auto_return_home, the scenario may first open the gripper and move the arm home. Stop applies throughout the same run. Pick-place with finish_at_place_above ends after release and observed arrival above the placement. To request standalone return-home-v1, use robot and gripper roles with empty args and correction after the preceding run releases its reservation. Return home opens the gripper to 1000 before moving to the built-in home target or the target saved in a managed file. Backend grants and readiness checks apply.',
      { scenario_id: z.string().regex(/^[a-z0-9][a-z0-9_.-]{0,63}$/), context: z.enum(['mock', 'live']),
        args: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
        devices: z.record(z.string().regex(/^[a-z][a-z0-9_]{0,31}$/), z.string().min(1)), correction: scenarioCorrection },
      (client, args) => client.request('scenario/request', { ...args, action: 'start' }, true), control)
    add('stop_scenario', 'Only on explicit request, request that the specified scenario run stop. A stop request is not evidence of physical stop.',
      { run_id: key }, (client, args) => client.request('scenario/request', { ...args, action: 'stop' }, true), control)
  }

  if (demo && (managed ? env.TACTILE_MCP_MANAGED_ALLOW_MOCK_ACTIONS === '1' : env.TACTILE_MCP_ALLOW_MOCK_ACTIONS === '1')) {
    const action = { action: true }
    add('claim_mock_gripper', 'Acquire an expiring command lease on a mock gripper. Requires the drive grant and a backend verified to be in mock mode.',
      { device_key: key, ttl_ms: z.number().int().min(100).max(30000).optional() },
      (client, args) => client.request('control/request', { ...args, action: 'claim' }, true), action)
    add('move_mock_gripper', 'Send a bounded target to a mock gripper using the current ownership generation. A mock publication is not an observed position.',
      { device_key: key, generation: z.number().int().nonnegative(), position: z.number().int().min(0).max(1000),
        force: z.number().int().min(0).max(100), command_id: z.string().min(1).max(128) },
      (client, args) => client.request('control/request', { ...args, action: 'move' }, true), action)
    add('release_mock_gripper', 'Release a mock gripper command lease; this is not a physical stop.',
      { device_key: key, generation: z.number().int().nonnegative() },
      (client, args) => client.request('control/request', { ...args, action: 'release' }, true), action)
    add('start_mock_recording', 'Start manual recording in the mock PC backend (edit grant required).', {},
      (client) => client.request('record/request', { action: 'start' }, true), action)
    add('stop_mock_recording', 'Stop the current manual mock PC recording (edit grant required). Scenario recordings finish with their runs.', {},
      (client) => client.request('record/request', { action: 'stop' }, true), action)
    add('start_mock_scenario', 'Start a registered scenario in the mock launcher. Use list_scenarios for roles and arguments (drive grant required).',
      { scenario_id: z.string().regex(/^[a-z0-9][a-z0-9_.-]{0,63}$/), args: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(), devices: z.record(z.string().regex(/^[a-z][a-z0-9_]{0,31}$/), z.string().min(1)), correction: scenarioCorrection },
      (client, args) => client.request('scenario/request', { ...args, action: 'start', context: 'mock' }, true), action)
    add('stop_mock_scenario', 'Request stop for a mock scenario run in this backend session (drive grant required).', { run_id: key },
      async (client, { run_id }) => {
        const run = await client.request('scenario/request', { action: 'status', run_id })
        if (run?.context !== 'mock') throw new Error('The requested scenario run is not in mock mode')
        return client.request('scenario/request', { action: 'stop', run_id }, true)
      }, action)
  }

  return tools
}
