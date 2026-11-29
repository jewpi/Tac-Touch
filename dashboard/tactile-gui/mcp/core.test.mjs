import { afterEach, describe, expect, it, vi } from 'vitest'
import { coreTools, sensorConnectionFormat } from './core.mjs'

const credentials = { TACTILE_MCP_CORE_TOKEN: 'test-mcp-token' }

function tool(name, env = {}) {
  return coreTools({ ...credentials, ...env }).find((candidate) => candidate.name === name)
}

function gateway(handler) {
  const requests = []
  vi.stubGlobal('WebSocket', class extends EventTarget {
    constructor() {
      super()
      queueMicrotask(() => this.dispatchEvent(new Event('open')))
    }

    emit(message) {
      const data = JSON.stringify({ session: 'test-session', ...message })
      this.dispatchEvent(new MessageEvent('message', { data }))
    }

    send(data) {
      const request = JSON.parse(data)
      requests.push(request)
      queueMicrotask(() => handler(request, this, (result) => this.emit({
        type: 'res', req_id: request.req_id, status: 'applied', result
      })))
    }

    close() {
      this.dispatchEvent(new Event('close'))
    }
  })
  return requests
}

function observation(topic, seq, payload, linkGen = 0) {
  return {
    type: 'msg', msg_ver: '0.2', context: 'mock', source: 'sensor:demo',
    topic, seq, t_host_us: seq * 1000, link_gen: linkGen, payload
  }
}

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('PC backend MCP boundary', () => {
  it('defaults new boards to Motion and reuses known board or installed profile formats', () => {
    const state = {
      devices: [{ device_key: 'legacy' }, { device_key: 'known', input_format: 'csv_v2' }],
      profiles: [{ id: 'tip', version: '1', input_format: 'motion' }, { id: 'tip', version: '2', input_format: 'csv' }],
      installations: [{ device_key: 'installed', profile_id: 'tip', version: '2' }, { device_key: 'known', profile_id: 'tip', version: '1' }]
    }
    expect(sensorConnectionFormat(state, 'new')).toBe('motion')
    expect(sensorConnectionFormat(state, 'known')).toBe('csv_v2')
    expect(sensorConnectionFormat(state, 'installed')).toBe('csv')
    expect(sensorConnectionFormat(state, 'legacy')).toBe('csv')
  })

  it('does not return the cached frame and accepts an advancing generation-zero sample', async () => {
    vi.useFakeTimers()
    const requests = gateway((request, socket, reply) => {
      if (request.kind === 'subscribe') {
        socket.emit(observation('sensor/link', 0, { state: 'connected' }, null))
        socket.emit(observation('sensor/frame', 3, { channels: [{ dx: 1 }], connection_generation: 0 }))
        setTimeout(() => socket.emit(observation('sensor/frame', 4, { channels: [{ dx: 2 }], connection_generation: 0 })), 10)
      }
      reply()
    })
    const result = tool('get_sensor_snapshot').run({ device_key: 'demo' })
    await vi.advanceTimersByTimeAsync(10)
    await expect(result).resolves.toMatchObject({ frame: { seq: 4, payload: { channels: [{ dx: 2 }] } } })
    expect(requests[0]).toMatchObject({ kind: 'client/hello', body: { client: 'mcp', token: 'test-mcp-token' } })
  })

  it('reports no fresh reading when the connected source only repeats its cached sample', async () => {
    vi.useFakeTimers()
    gateway((request, socket, reply) => {
      if (request.kind === 'subscribe') {
        socket.emit(observation('sensor/link', 0, { state: 'connected' }))
        const cached = observation('sensor/frame', 3, { channels: [{ dx: 42 }] })
        socket.emit(cached)
        setTimeout(() => socket.emit(cached), 10)
      }
      reply()
    })
    const result = expect(tool('get_sensor_snapshot').run({ device_key: 'demo' })).rejects.toThrow('No fresh sensor frame')
    await vi.advanceTimersByTimeAsync(1500)
    await result
  })

  it('searches a closed recording through the core and preserves playback locators', async () => {
    const filters = { recording_id: 'r-1', from_us: 1000, to_us: 3000, device_key: 'demo',
      topic: 'detect/result', detection_state: 'slip', offset: 7, limit: 1 }
    const result = { recording_id: 'r-1', matches: [{ event_index: 9, elapsed_us: 2000, t_host_us: 12000,
      topic: 'detect/result', source: 'detect:demo', sensor_source: 'sensor:demo', detection_state: 'slip' }],
      scanned: 3, skipped: 1, next_offset: 10, total: 13, complete: true }
    const requests = gateway((request, _socket, reply) => reply(request.kind === 'record/request' ? result : undefined))
    const search = tool('search_recording_events')
    expect(search.readOnly).toBe(true)
    await expect(search.run(filters)).resolves.toEqual(result)
    expect(requests.at(-1)).toMatchObject({ kind: 'record/request', body: { action: 'search', ...filters } })
    await expect(search.run({ ...filters, detection_state: 'unknown' })).rejects.toThrow('detection_state')
    await expect(search.run({ ...filters, from_us: -1 })).rejects.toThrow('from_us')
  })

  it('passes dotted profile versions through to the backend', async () => {
    const profile = { profile_id: 'tip-a', version: '1.2.0' }
    const requests = gateway((request, _socket, reply) => reply(request.kind === 'profile/request' ? profile : undefined))
    const get = tool('get_product_profile')
    await expect(get.run(profile)).resolves.toEqual(profile)
    expect(requests.at(-1)).toMatchObject({ kind: 'profile/request', body: { action: 'get', ...profile } })
    await expect(get.run({ ...profile, version: '..' })).rejects.toThrow('version')
  })

  it('returns last matching observed ROS feedback and filters mock, unrelated and older observations', async () => {
    const received = (seq, device) => ({
      ...observation('robot/state', seq, { device_id: device, valid: true, transport_state: 'receiving' }),
      context: 'live', source: 'robot'
    })
    const requests = gateway((request, socket, reply) => {
      if (request.kind === 'subscribe') {
        socket.emit(received(2, 'robot-a'))
        socket.emit(received(1, 'robot-a'))
        socket.emit(received(3, 'robot-b'))
        socket.emit({ ...received(4, 'robot-a'), context: 'mock' })
      }
      reply()
    })
    const feedback = tool('get_ros_feedback')
    await expect(feedback.run({ target: 'arm', device_id: 'robot-a' })).resolves.toMatchObject({
      target: 'arm', status: 'observed', feedback: [{ seq: 2, context: 'live', payload: { device_id: 'robot-a' } }]
    })
    expect(requests.map(({ kind }) => kind)).toEqual(['client/hello', 'subscribe'])
    await expect(feedback.run({ target: 'gripper' })).resolves.toEqual({ target: 'gripper', status: 'unavailable', feedback: [] })
  })

  it('limits product profile writes and validation to managed desktop', async () => {
    const env = { TACTILE_MCP_DESKTOP_PC: '/example/pc', TACTILE_MCP_DESKTOP_MODE: 'live' }
    for (const [name, readOnly] of [
      ['validate_product_profile', true], ['save_product_profile', false],
      ['apply_product_profile', false], ['unapply_product_profile', false]
    ]) {
      expect(tool(name)).toBeUndefined()
      expect(tool(name, env)?.readOnly).toBe(readOnly)
    }
    await expect(tool('apply_product_profile', env).run({ device_key: 'sensor', profile_id: 'fixture', version: '..' }))
      .rejects.toThrow('version')
  })

  it('keeps writes off by default and prevents even opted-in mock actions on a live core', async () => {
    expect(tool('start_mock_recording')).toBeUndefined()
    expect(tool('start_mock_recording', { TACTILE_MCP_ALLOW_MOCK_ACTIONS: '1' })).toBeUndefined()
    const requests = gateway((request, _socket, reply) => reply(request.kind === 'app/state' ? { mode: 'live' } : undefined))
    await expect(tool('start_mock_recording', { TACTILE_MCP_DEMO: '1', TACTILE_MCP_ALLOW_MOCK_ACTIONS: '1' }).run({})).rejects.toThrow('requires the PC backend in mock mode')
    expect(requests.map(({ kind }) => kind)).toEqual(['client/hello', 'subscribe', 'app/state'])
    expect(requests.at(-1).session).toBe('test-session')
  })

  it('checks mock mode before forwarding a bounded mock gripper command', async () => {
    const env = { TACTILE_MCP_DEMO: '1', TACTILE_MCP_ALLOW_MOCK_ACTIONS: '1' }
    expect(tool('move_mock_gripper')).toBeUndefined()
    const requests = gateway((request, _socket, reply) => reply(request.kind === 'app/state' ? { mode: 'mock' } :
      request.kind === 'control/request' ? { outcome: 'mock_published', physical_completion: false } : undefined))
    const move = tool('move_mock_gripper', env)
    const args = { device_key: 'gripper0', generation: 1, position: 400, force: 20, command_id: 'test-1' }
    await expect(move.run(args)).resolves.toMatchObject({ outcome: 'mock_published', physical_completion: false })
    expect(requests.at(-1)).toMatchObject({ kind: 'control/request', body: { ...args, action: 'move' } })
    await expect(move.run({ ...args, position: 1001 })).rejects.toThrow('position')
  })

  it('only exposes authorized control with an explicit opt-in and token', async () => {
    expect(tool('move_gripper')).toBeUndefined()
    expect(coreTools({ TACTILE_MCP_DEMO: '1', TACTILE_MCP_ALLOW_LIVE_CONTROL: '1' }).find((entry) => entry.name === 'move_gripper')).toBeUndefined()
    const requests = gateway((request, _socket, reply) => reply(request.kind === 'control/request' ? { outcome: 'mock_published', physical_completion: false } : undefined))
    const move = tool('move_gripper', { TACTILE_MCP_ALLOW_LIVE_CONTROL: '1' })
    const args = { device_key: 'gripper0', generation: 2, position: 400, force: 20, command_id: 'safe-test' }
    await expect(move.run(args)).resolves.toMatchObject({ physical_completion: false })
    expect(requests.at(-1)).toMatchObject({ kind: 'control/request', body: { ...args, action: 'move' } })
    await expect(move.run({ ...args, force: 101 })).rejects.toThrow('force')
  })

  it('requires an explicit scenario context and forwards registered role assignments', async () => {
    const requests = gateway((request, _socket, reply) => reply(request.kind === 'scenario/request' ? { run_id: 'test-run', context: 'mock' } : undefined))
    const start = tool('start_scenario', { TACTILE_MCP_ALLOW_LIVE_CONTROL: '1' })
    const args = { scenario_id: 'hold-v1', context: 'mock', devices: { gripper: 'gripper:gripper0' } }
    await expect(start.run(args)).resolves.toMatchObject({ context: 'mock' })
    expect(requests.at(-1)).toMatchObject({ kind: 'scenario/request', body: { action: 'start', ...args } })
    await expect(start.run({ scenario_id: 'hold-v1', devices: args.devices })).rejects.toThrow('context')
    const correction = { source: 'sensor:demo', policy: 'bounded_step', force: 100, max_close_delta: 16 }
    await start.run({ ...args, correction })
    expect(requests.at(-1).body.correction).toEqual(correction)
    await expect(start.run({ ...args, correction: { ...correction, force: 101 } })).rejects.toThrow('force')
    await expect(start.run({ ...args, correction: { ...correction, script: '/tmp/other.py' } })).rejects.toThrow()
  })

  it('lists saved scenario metadata without requesting equipment or control actions', async () => {
    const saved = { scenario_id: 'user-scenario-1', display_name: '자체 시나리오1', file_name: 'hold.py',
      template_id: 'hold-arm-v1', revision: 1, correction: { policy: 'hold_motion', force: 100, max_close_delta: 16 } }
    const requests = gateway((request, _socket, reply) => reply(request.kind === 'scenario/library' ? { scenarios: [saved] } : undefined))
    const list = tool('list_saved_scenarios')
    expect(list.readOnly).toBe(true)
    await expect(list.run({ limit: 1 })).resolves.toMatchObject({ items: [saved] })
    expect(requests.map(({ kind }) => kind)).toEqual(['client/hello', 'subscribe', 'scenario/library'])
    expect(requests.at(-1).body).toEqual({ action: 'list' })
  })

  it('inspects a reviewed original larger than the ordinary request limit without executing it', async () => {
    const draft = { template_id: 'hold-arm-v1', file_name: 'hold.py', args: {},
      correction: { policy: 'hold_motion', force: 100, max_close_delta: 16 }, source_kind: 'reviewed-original' }
    const requests = gateway((request, _socket, reply) => reply(request.kind === 'scenario/library' ? draft : undefined))
    const inspect = tool('inspect_scenario_file')
    const content = '# reviewed source\n'.repeat(5000)
    expect(Buffer.byteLength(content)).toBeGreaterThan(64 * 1024)
    expect(inspect.readOnly).toBe(true)
    await expect(inspect.run({ file_name: 'hold.py', content })).resolves.toEqual(draft)
    expect(requests.at(-1)).toMatchObject({ kind: 'scenario/library', body: { action: 'inspect', file_name: 'hold.py', content } })
    for (const file_name of ['/tmp/hold.py', '..\\hold.py', 'hold.txt']) {
      await expect(inspect.run({ file_name, content: 'SCENARIO = {}' })).rejects.toThrow('file_name')
    }
    await expect(inspect.run({ file_name: 'hold.py', content: '한'.repeat(44000) })).rejects.toThrow('128 KiB')
  })

  it('saves inactive scenario presets with names and correction settings without live-control opt-in', async () => {
    const saved = { scenario_id: 'user-scenario-2', display_name: '운반', revision: 1 }
    const requests = gateway((request, _socket, reply) => reply(request.kind === 'scenario/library' ? saved : undefined))
    const save = tool('save_scenario')
    expect(save.readOnly).toBe(false)
    expect(coreTools({}).find((entry) => entry.name === 'save_scenario')).toBeUndefined()
    const args = { file_name: 'pick_place_1cycle.py', content: '# original\n'.repeat(7000), display_name: '운반',
      correction: { policy: 'hold_motion', force: 100, max_close_delta: 32,
        settings: { min_grip_position: 300, slip_trigger_score: .2, slip_release_score: .2 } } }
    await expect(save.run(args)).resolves.toEqual(saved)
    expect(requests.map(({ kind }) => kind)).toEqual(['client/hello', 'subscribe', 'scenario/library'])
    expect(requests.at(-1)).toMatchObject({ body: { action: 'save', ...args } })
    await save.run({ scenario_id: saved.scenario_id, expected_revision: 1, display_name: '운반 수정', correction: args.correction })
    expect(requests.at(-1).body).toEqual({ action: 'save', scenario_id: saved.scenario_id,
      expected_revision: 1, display_name: '운반 수정', correction: args.correction })
    expect(requests.at(-1).body).not.toHaveProperty('content')
    const edit = { scenario_id: saved.scenario_id, expected_revision: 2, args: { grasp_position: 355, initial_force: 35 } }
    await expect(save.run(edit)).resolves.toEqual(saved)
    expect(requests.at(-1).body).toEqual({ action: 'save', ...edit })
    const sent = requests.filter(({ kind }) => kind === 'scenario/library').length
    await expect(save.run({ display_name: '파일 없음' })).rejects.toThrow('file_name and content')
    await expect(save.run({ scenario_id: saved.scenario_id })).rejects.toThrow('expected_revision')
    await expect(save.run({ scenario_id: saved.scenario_id, expected_revision: 1, file_name: 'hold.py' })).rejects.toThrow('together')
    await expect(save.run({ ...args, args: edit.args })).rejects.toThrow('scenario_id')
    await expect(save.run({ ...args, ...edit })).rejects.toThrow('separately from file replacement')
    await expect(save.run({ ...edit, args: {} })).rejects.toThrow('Provide grasp_position or initial_force')
    await expect(save.run({ ...edit, args: { initial_force: 19 } })).rejects.toThrow('initial_force')
    await expect(save.run({ ...edit, args: { grasp_position: 355, open_position: 1000 } })).rejects.toThrow('open_position')
    expect(requests.filter(({ kind }) => kind === 'scenario/library')).toHaveLength(sent)
  })

  it('deletes only the explicitly specified saved scenario revision', async () => {
    const deleted = { scenario_id: 'user-scenario-2', revision: 3 }
    const requests = gateway((request, _socket, reply) => reply(request.kind === 'scenario/library' ? deleted : undefined))
    const remove = tool('delete_scenario')
    expect(remove.readOnly).toBe(false)
    expect(coreTools({}).find((entry) => entry.name === 'delete_scenario')).toBeUndefined()
    await expect(remove.run({ scenario_id: deleted.scenario_id })).rejects.toThrow('expected_revision')
    await expect(remove.run({ scenario_id: deleted.scenario_id, expected_revision: deleted.revision })).resolves.toEqual(deleted)
    expect(requests.map(({ kind }) => kind)).toEqual(['client/hello', 'subscribe', 'scenario/library'])
    expect(requests.at(-1).body).toEqual({ action: 'delete', scenario_id: deleted.scenario_id, expected_revision: deleted.revision })
  })

  it('starts a saved scenario without replacing its saved arguments or correction settings', async () => {
    const requests = gateway((request, _socket, reply) => reply(request.kind === 'scenario/request' ? { run_id: 'saved-run' } : undefined))
    const args = { scenario_id: 'user-scenario-1', context: 'mock',
      devices: { gripper: 'gripper:gripper0', robot: 'robot:arm0' } }
    await tool('start_scenario', { TACTILE_MCP_ALLOW_LIVE_CONTROL: '1' }).run(args)
    expect(requests.at(-1).body).toEqual({ action: 'start', ...args })
    expect(requests.at(-1).body).not.toHaveProperty('args')
    expect(requests.at(-1).body).not.toHaveProperty('correction')
  })
  it('reuses list, save and start tools for return-home with explicit robot and gripper roles', async () => {
    const homeJoints = '36, 6, 146, -62, -88, -9'
    const saved = { scenario_id: 'user-scenario-3', display_name: '새 홈 복귀', file_name: 'custom_home.py',
      template_id: 'return-home-v1', revision: 1, args: { home_joints: homeJoints }, correction: {},
      required_roles: ['robot', 'gripper'], contexts: ['mock', 'live'] }
    const requests = gateway((request, _socket, reply) => reply(request.kind === 'app/state' ? { mode: 'mock' }
      : request.body.action === 'list' ? { scenarios: [saved] }
      : request.body.action === 'save' ? saved : { run_id: 'return-home-run', context: request.body.context }))
    const file = { file_name: 'custom_home.py',
      content: `SCENARIO = {"format": "tactile-managed-scenario-v1", "template_id": "return-home-v1", "args": {"home_joints": "${homeJoints}"}}`,
      display_name: '새 홈 복귀', correction: {} }
    await expect(tool('save_scenario').run(file)).resolves.toEqual(saved)
    expect(requests.at(-1)).toMatchObject({ kind: 'scenario/library', body: { action: 'save', ...file } })
    await expect(tool('list_scenarios').run({})).resolves.toMatchObject({ items: [saved] })
    const start = tool('start_scenario', { TACTILE_MCP_ALLOW_LIVE_CONTROL: '1' })
    for (const scenario_id of ['return-home-v1', saved.scenario_id]) {
      const args = { scenario_id, context: 'mock', devices: { robot: 'robot:arm0', gripper: 'gripper:gripper0' } }
      await expect(start.run(args)).resolves.toMatchObject({ run_id: 'return-home-run' })
      expect(requests.at(-1).body).toEqual({ action: 'start', ...args })
      expect(requests.at(-1).body).not.toHaveProperty('correction')
      expect(requests.at(-1).body).not.toHaveProperty('args')
    }
    expect(requests.filter(({ kind }) => kind.startsWith('control/'))).toEqual([])
  })

  it('gates correction tools and sends the same backend generation and sensor as the GUI', async () => {
    expect(tool('start_gripper_correction')).toBeUndefined()
    const requests = gateway((request, _socket, reply) => reply(request.kind === 'control/correction' ? { generation: 4 } : undefined))
    const start = tool('start_gripper_correction', { TACTILE_MCP_ALLOW_LIVE_CONTROL: '1' })
    const args = { device_key: 'gripper0', generation: 3, source: 'sensor:a', policy: 'hold_motion', anchor_position: 500, force: 100, max_close_delta: 16 }
    await expect(start.run(args)).resolves.toEqual({ generation: 4 })
    expect(requests.at(-1)).toMatchObject({ kind: 'control/correction', body: { action: 'start', ...args } })
    await start.run({ ...args, max_close_delta: 8 })
    expect(requests.at(-1).body.settings).toEqual({ position_feedback_max_close_delta: 8 })
    await start.run({ ...args, slip_trigger_score: 0.1 })
    expect(requests.at(-1).body).toMatchObject({ ...args, settings: { slip_trigger_score: 0.1, slip_release_score: 0.1 } })
    expect(requests.at(-1).body).not.toHaveProperty('slip_trigger_score')
    for (const slip_trigger_score of [0, 1, -0.1, NaN]) await expect(start.run({ ...args, slip_trigger_score })).rejects.toThrow('slip_trigger_score')
    await expect(start.run({ ...args, policy: 'bounded_step', slip_trigger_score: 0.3 })).rejects.toThrow('hold_motion')
    await expect(start.run({ ...args, source: 'gripper:other' })).rejects.toThrow('source')
    const stop = tool('stop_gripper_correction', { TACTILE_MCP_ALLOW_LIVE_CONTROL: '1' })
    await stop.run({ device_key: 'gripper0', generation: 4 })
    expect(requests.at(-1).body).toEqual({ action: 'stop', device_key: 'gripper0', generation: 4 })
  })
  it('reads recovery status without commands and exposes recovery only with managed live-control opt-in', async () => {
    const recovery = { job_id: 'recovery-1', state: 'failed', phase: 'verify_gripper', error: 'No fresh gripper state' }
    const requests = gateway((request, _socket, reply) => reply(request.kind === 'control/recovery' ? recovery : undefined))
    const status = tool('get_control_recovery_status')
    expect(status.readOnly).toBe(true)
    await expect(status.run({})).resolves.toEqual(recovery)
    expect(requests.at(-1)).toMatchObject({ kind: 'control/recovery', body: { action: 'status' } })
    expect(tool('recover_robot_and_gripper')).toBeUndefined()
    expect(tool('recover_robot_and_gripper', { TACTILE_MCP_ALLOW_LIVE_CONTROL: '1' })).toBeUndefined()
    const managed = { TACTILE_MCP_DESKTOP_PC: '/example/pc', TACTILE_MCP_DESKTOP_MODE: 'live' }
    expect(tool('recover_robot_and_gripper', managed)).toBeUndefined()
    expect(tool('recover_robot_and_gripper', { ...managed, TACTILE_MCP_DESKTOP_MODE: 'demo',
      TACTILE_MCP_MANAGED_ALLOW_LIVE_CONTROL: '1' })).toBeUndefined()
    const recover = tool('recover_robot_and_gripper', { ...managed, TACTILE_MCP_MANAGED_ALLOW_LIVE_CONTROL: '1' })
    expect(recover.readOnly).toBe(false)
    const devices = { robot: 'robot:arm0', gripper: 'gripper:gripper0' }
    await expect(recover.run({ devices, confirm_idle: false })).rejects.toThrow('confirm_idle')
    await expect(recover.run({ devices })).rejects.toThrow('confirm_idle')
    await expect(recover.run({ devices: { ...devices, robot: 'arm0' }, confirm_idle: true })).rejects.toThrow('robot')
  })

  it('reads the hold countdown, scenario failure and stop evidence without changing the run', async () => {
    const waiting = { run_id: 'r1', state: 'running', phase: 'HOLD', failure: null, sensor_wait: true,
      hold_seconds: 30, hold_remaining_seconds: 17 }
    const stopped = { run_id: 'r2', state: 'attention_required', phase: 'GRASP', sensor_wait: false,
      failure: { phase: 'GRASP', code: 'ROS_SERVICE_TIMEOUT', detail: 'RobotMode timed out' },
      arm_evidence: { observed_stopped: true }, resources: { 'robot:arm': 'attention_required' } }
    const requests = gateway((request, _socket, reply) => {
      if (request.kind === 'app/state') reply({ mode: 'mock' })
      else if (request.kind === 'scenario/request') reply(request.body.run_id ? stopped : {
        runs: [waiting, stopped], launcher_alive: true
      })
      else reply()
    })
    const status = tool('get_scenario_status')
    expect(status.readOnly).toBe(true)
    await expect(status.run({ run_id: 'r2' })).resolves.toEqual(stopped)
    await expect(status.run({ limit: 1 })).resolves.toEqual({ items: [waiting], total: 2, next_offset: 1, launcher_alive: true })
    expect(requests.filter((request) => request.kind === 'scenario/request').map((request) => request.body)).toEqual([
      { action: 'status', run_id: 'r2' }, { action: 'status' }
    ])
  })

  it('waits for the original correction stop request to receive its final inhibition acknowledgement', async () => {
    const accepted = Promise.withResolvers()
    let finalReply
    gateway((request, socket, reply) => {
      if (request.kind !== 'control/correction') { reply(); return }
      socket.emit({ type: 'res', req_id: request.req_id, status: 'accepted',
        result: { generation: 5, inhibition_pending: true } })
      finalReply = () => reply({ generation: 5, inhibition_pending: false, owner: 'operator' })
      accepted.resolve()
    })
    const call = tool('stop_gripper_correction', { TACTILE_MCP_ALLOW_LIVE_CONTROL: '1' }).run({ device_key: 'gripper0', generation: 4 })
    let settled = false
    call.then(() => { settled = true })
    await accepted.promise
    expect(settled).toBe(false)
    finalReply()
    await expect(call).resolves.toEqual({ generation: 5, inhibition_pending: false, owner: 'operator' })
  })

  it('reports a final inhibition failure after accepted rather than treating the stop as complete', async () => {
    gateway((request, socket, reply) => {
      if (request.kind !== 'control/correction') { reply(); return }
      socket.emit({ type: 'res', req_id: request.req_id, status: 'accepted', result: { inhibition_pending: true } })
      socket.emit({ type: 'res', req_id: request.req_id, status: 'rejected',
        detail: 'ROS gripper inhibition acknowledgement timed out' })
    })
    await expect(tool('stop_gripper_correction', { TACTILE_MCP_ALLOW_LIVE_CONTROL: '1' })
      .run({ device_key: 'gripper0', generation: 4 })).rejects.toThrow('inhibition acknowledgement timed out')
  })

  it('exposes observer-only disconnect on managed desktop without ROS management opt-in', async () => {
    const env = { TACTILE_MCP_DESKTOP_PC: '/example/pc', TACTILE_MCP_DESKTOP_MODE: 'live' }
    const disconnect = tool('disconnect_gripper_observer', env)
    expect(disconnect?.readOnly).toBe(false)
    expect(tool('get_ros_observation_status', env)?.readOnly).toBe(true)
    expect(tool('get_ros_observation_status')).toBeUndefined()
    expect(tool('disconnect_gripper_observer')).toBeUndefined()
    expect(tool('disconnect_ros', env)).toBeUndefined()
    await expect(disconnect.run({ stopDrivers: true })).rejects.toThrow('stopDrivers')
  })

  it('exposes discovery and only a single saved ROS role for default managed startup', async () => {
    const env = { TACTILE_MCP_DESKTOP_PC: '/example/pc', TACTILE_MCP_DESKTOP_MODE: 'live' }
    expect(tool('discover_ros_drivers')).toBeUndefined()
    expect(tool('start_discovered_ros_driver')).toBeUndefined()
    expect(tool('observe_discovered_ros_driver')).toBeUndefined()
    expect(tool('discover_ros_drivers', env)?.readOnly).toBe(true)
    const observe = tool('observe_discovered_ros_driver', env)
    expect(observe?.readOnly).toBe(false)
    const start = tool('start_discovered_ros_driver', env)
    expect(start?.readOnly).toBe(false)
    expect(tool('start_ros_drivers', env)).toBeUndefined()
    const args = { target: 'arm', config_revision: 'a'.repeat(64) }
    await expect(observe.run({ ...args, target: 'other' })).rejects.toThrow('target')
    await expect(start.run({ ...args, target: ['arm', 'gripper'] })).rejects.toThrow('target')
    await expect(start.run({ ...args, config_revision: 'old' })).rejects.toThrow('config_revision')
    await expect(start.run({ ...args, confirm_idle: true })).rejects.toThrow('confirm_idle')
  })

  it('only exposes firmware tools in live managed desktop mode and validates exact arguments', async () => {
    const live = { TACTILE_MCP_DESKTOP_PC: '/example/pc', TACTILE_MCP_DESKTOP_MODE: 'live' }
    for (const name of ['list_firmware_upload_options', 'get_firmware_upload_status', 'upload_sensor_firmware']) {
      expect(tool(name)).toBeUndefined()
      expect(tool(name, { ...live, TACTILE_MCP_DESKTOP_MODE: 'demo' })).toBeUndefined()
      expect(tool(name, live)?.readOnly).toBe(name !== 'upload_sensor_firmware')
    }
    await expect(tool('get_firmware_upload_status', live).run({ id: 'stale' })).rejects.toThrow('id')
    const upload = tool('upload_sensor_firmware', live)
    await expect(upload.run({ port: '/dev/ttyACM0', target_id: 'stale' })).rejects.toThrow('target_id')
    await expect(upload.run({ port: '/dev/ttyACM0', target_id: 'a'.repeat(64), file: 'other.bin' })).rejects.toThrow('file')
  })

  it('exposes read, start, and explicit power-cycle recovery only in managed live mode', async () => {
    const live = { TACTILE_MCP_DESKTOP_PC: '/example/pc', TACTILE_MCP_DESKTOP_MODE: 'live' }
    for (const name of ['get_sensor_full_status', 'start_sensor_full_check', 'recover_sensor_full_check']) {
      expect(tool(name)).toBeUndefined()
      expect(tool(name, { ...live, TACTILE_MCP_DESKTOP_MODE: 'demo' })).toBeUndefined()
      expect(tool(name, live)?.readOnly).toBe(name === 'get_sensor_full_status')
    }
    const device_key = 'collector'
    const job_id = 'a'.repeat(32)
    await expect(tool('get_sensor_full_status', live).run({ device_key, job_id: 'invalid' })).rejects.toThrow('job_id')
    await expect(tool('start_sensor_full_check', live).run({ device_key, job_id })).rejects.toThrow('job_id')
    const recover = tool('recover_sensor_full_check', live)
    await expect(recover.run({ device_key, job_id })).rejects.toThrow('power_cycle_confirmed')
    await expect(recover.run({ device_key, job_id, power_cycle_confirmed: false })).rejects.toThrow('power_cycle_confirmed')
  })

  it('gates ROS operations and requires explicit idle confirmation before starting drivers', async () => {
    expect(tool('start_ros_drivers')).toBeUndefined()
    expect(coreTools({ TACTILE_MCP_ALLOW_ROS: '1', TACTILE_MCP_DEMO: '1' }).find((entry) => entry.name === 'start_ros_drivers')).toBeUndefined()
    const requests = gateway((request, _socket, reply) => reply(request.kind === 'ros/request' ? { phase: 'mock-test' } : undefined))
    const start = tool('start_ros_drivers', { TACTILE_MCP_ALLOW_ROS: '1' })
    const args = { config_revision: 'a'.repeat(64), targets: ['gripper'], confirm: true, confirm_idle: true }
    await expect(start.run({ ...args, confirm_idle: false })).rejects.toThrow('confirm_idle')
    await expect(start.run(args)).resolves.toEqual({ phase: 'mock-test' })
    expect(requests.at(-1)).toMatchObject({ kind: 'ros/request', body: { action: 'start', ...args } })
  })
})
