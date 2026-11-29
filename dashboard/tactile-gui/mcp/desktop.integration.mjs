import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { createConnection, createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { ElicitRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { coreTools, relayGuiCommand } from './core.mjs'

const pc = fileURLToPath(new URL('../../../pc/', import.meta.url))
const adapter = fileURLToPath(new URL('./server.mjs', import.meta.url))
const mockTools = [
  'show_mock_tip_sensor', 'claim_mock_gripper', 'move_mock_gripper', 'release_mock_gripper',
  'start_mock_recording', 'stop_mock_recording', 'start_mock_scenario', 'stop_mock_scenario'
]
const profile = {
  schema_version: 1, id: 'fixture', version: '1.2.0', name: 'Fixture', input_format: 'csv',
  coordinate_frame: 'tip', length_unit: 'mm', rotation_unit: 'deg',
  sensors: [{ sensor_id: 'taxel', channel_id: 0, group: 'tip', row: 0, col: 0,
    x_sign: 1, y_sign: 1, position: [0, 0, 0], rotation: [0, 0, 0] }]
}

async function registerGui({ socket, token }, received) {
  const link = createConnection(socket)
  const lines = createInterface({ input: link })
  let session, requestId = 0
  const pending = new Map()
  function send(kind, body = {}) {
    const req_id = 'gui-' + ++requestId
    const reply = Promise.withResolvers()
    pending.set(req_id, reply)
    link.write(JSON.stringify({ type: 'req', req_id, kind, body, ...(session ? { session } : {}) }) + '\n')
    return reply.promise
  }
  lines.on('line', (line) => {
    const message = JSON.parse(line)
    if (message.type === 'res') {
      const reply = pending.get(message.req_id)
      if (!reply) return
      pending.delete(message.req_id)
      session = message.session
      reply.resolve(message)
    } else if (message.type === 'gui_req') {
      received.push(message.command)
      void send('gui/relay-reply', { relay_id: message.relay_id, ok: true, result: { handled: message.command.kind } })
    }
  })
  link.once('error', (error) => { for (const reply of pending.values()) reply.reject(error) })
  try {
    assert.equal((await send('client/hello', { client: 'gui', token })).status, 'applied')
    assert.equal((await send('subscribe')).status, 'applied')
    assert.equal((await send('gui/relay-register')).status, 'applied')
    return () => link.destroy()
  } catch (error) {
    link.destroy()
    throw error
  }
}

async function mcpClient(config, onElicit) {
  const capabilities = onElicit ? { elicitation: { form: {} } } : {}
  const client = new Client({ name: 'tactile-test-client', version: '1.0.0' }, { capabilities })
  if (onElicit) client.setRequestHandler(ElicitRequestSchema, ({ params }) => onElicit(params))
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [adapter], env: config }))
  return client
}

test('managed desktop shares one socket and requires operator confirmation through stdio', {
  skip: process.platform !== 'linux', timeout: 60_000
}, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'tactile-mcp-integration-'))
  const env = { ...process.env, XDG_RUNTIME_DIR: root, XDG_STATE_HOME: join(root, 'state'), XDG_DATA_HOME: join(root, 'data'),
    TACTILE_MCP_MANAGED_ALLOW_MOCK_ACTIONS: '1', TACTILE_MCP_MANAGED_ALLOW_LIVE_CONTROL: '1' }
  delete env.PYTHONPATH
  delete env.PYTHONHOME
  const helper = (...args) => execFileSync('/usr/bin/python3', ['-m', 'core.application.desktop', '--demo', ...args], {
    cwd: pc, env, encoding: 'utf8', timeout: 30_000, stdio: ['ignore', 'pipe', 'pipe']
  })
  const config = { TACTILE_MCP_DESKTOP_PC: pc, TACTILE_MCP_DESKTOP_MODE: 'demo',
    TACTILE_MCP_DESKTOP_RUNTIME: root, TACTILE_MCP_DESKTOP_STATE: join(root, 'state') }
  const get = (name) => coreTools(config).find((tool) => tool.name === name)
  const received = []
  let started = false, closeGui, client, catalogClient
  let decision = { action: 'decline' }, prompts = 0
  try {
    await assert.rejects(get('get_app_state').run({}), /running desktop backend/)
    let gui
    try { gui = JSON.parse(helper()) } catch (error) {
      const log = readFileSync(join(root, 'state', 'tactile-app', 'backend-demo.log'), 'utf8')
      const logs = join(root, 'state', 'tactile-app', 'managed-demo', 'logs')
      const backendLogs = readdirSync(logs, { recursive: true }).filter((name) => name.endsWith('-backend.log'))
      const details = backendLogs.map((name) => readFileSync(join(logs, name), 'utf8').slice(-3000))
      throw new Error([log.slice(-2000), ...details].join('\n'), { cause: error })
    }
    started = true
    const mcp = JSON.parse(helper('--mcp-connect'))
    assert.equal(mcp.socket, gui.socket)
    assert.notEqual(mcp.token, gui.token)
    const initialState = await get('get_app_state').run({})
    assert.equal(initialState.mode, 'mock')
    assert.equal(initialState.correction_inputs.demo.status, 'assigned')
    assert.equal(initialState.correction_inputs.demo.gripper_id, 'gripper0')
    assert.ok(await get('get_workspace').run({}))
    assert.ok(await get('start_recording').run({}))
    assert.ok(await get('stop_recording').run({}))
    await assert.rejects(get('validate_product_profile').run({ profile: { ...profile, length_unit: 'm' } }), /좌표/)
    assert.deepEqual(await get('validate_product_profile').run({ profile }), profile)
    assert.deepEqual(await get('save_product_profile').run({ profile }), profile)
    assert.deepEqual(await get('get_product_profile').run({ profile_id: profile.id, version: profile.version }), profile)
    assert.equal((await get('apply_product_profile').run({ device_key: 'demo', profile_id: profile.id,
      version: profile.version })).installation.profile_id, profile.id)
    assert.equal((await get('unapply_product_profile').run({ device_key: 'demo' })).device_key, 'demo')
    await assert.rejects(relayGuiCommand({ kind: 'get_gui_context' }, config), /relay is not ready/)

    closeGui = await registerGui(gui, received)
    const replacement = { draftId: '00000000-0000-4000-8000-000000000000' }
    client = await mcpClient(config, (params) => {
      prompts++
      assert.equal(params.mode, 'form')
      assert.deepEqual(params.requestedSchema.required, ['confirm'])
      assert.equal(params.requestedSchema.properties.confirm.type, 'boolean')
      assert.deepEqual(JSON.parse(params.message.split('\n\n')[1]), {
        kind: 'mcp/gui-call', body: { command: { kind: 'replace_saved_my_mechanism', ...replacement } }
      })
      return decision
    })
    const listed = (await client.listTools()).tools
    for (const [name, readOnly] of [['list_saved_scenarios', true], ['inspect_scenario_file', true],
      ['save_scenario', false], ['delete_scenario', false]]) {
      const entry = listed.find((item) => item.name === name)
      assert.ok(entry, name + ' is available without live-control opt-in')
      assert.equal(entry.annotations.readOnlyHint, readOnly)
    }
    assert.equal(listed.find(({ name }) => name === 'delete_scenario').annotations.destructiveHint, true)
    assert.equal(listed.find(({ name }) => name === 'update_operations_panel').annotations.readOnlyHint, false)
    const beforePreset = (await client.callTool({ name: 'get_gripper_status', arguments: { device_key: 'gripper0' } })).structuredContent
    // More than both the ordinary 64 KiB request and 16 KiB approval-body limits.
    // An imported Python file is parsed as inert template configuration.
    const content = readFileSync(new URL('../../../pc/scenarios/examples/hold_managed2.py', import.meta.url), 'utf8')
      .replace('"""', '"""' + 'padding '.repeat(10000))
    const joints = {
      pick_joints: '65.0000, 1.1500, 150.0000, -58.1000, -27.5000, -5.0000',
      lift_joints: '65.0000, -17.0000, 128.2100, -14.0000, -29.7000, -10.0000'
    }
    const inspected = await client.callTool({ name: 'inspect_scenario_file', arguments: { file_name: 'holding.py', content } })
    assert.equal(inspected.isError, undefined, JSON.stringify(inspected.structuredContent))
    assert.equal(inspected.structuredContent.template_id, 'hold-arm-v1')
    assert.equal(inspected.structuredContent.args.grasp_position, 363)
    for (const [key, value] of Object.entries(joints)) assert.equal(inspected.structuredContent.args[key], value)
    const invalidPoses = await client.callTool({ name: 'inspect_scenario_file', arguments: {
      file_name: 'invalid.py', content: content.replace(joints.pick_joints, '65, 1')
    } })
    assert.equal(invalidPoses.isError, true)
    const savedResult = await client.callTool({ name: 'save_scenario', arguments: { file_name: 'holding.py', content } })
    assert.equal(savedResult.isError, undefined, JSON.stringify(savedResult.structuredContent))
    const savedPreset = savedResult.structuredContent
    assert.equal(savedPreset.display_name, '자체 시나리오1')
    assert.equal(savedPreset.correction.force, 100)
    assert.equal(savedPreset.correction.max_close_delta, 16)
    assert.deepEqual(savedPreset.args, inspected.structuredContent.args)
    const graspArgs = { grasp_position: 370, initial_force: 35 }
    const updatedResult = await client.callTool({ name: 'save_scenario', arguments: {
      scenario_id: savedPreset.scenario_id, expected_revision: savedPreset.revision, display_name: '저장한 Hold',
      args: graspArgs,
      correction: { policy: 'hold_motion', force: 100, max_close_delta: 8,
        settings: { slip_trigger_score: .35, slip_release_score: .35 } }
    } })
    assert.equal(updatedResult.isError, undefined, JSON.stringify(updatedResult.structuredContent))
    const updatedPreset = updatedResult.structuredContent
    assert.equal(updatedPreset.revision, 2)
    assert.equal(updatedPreset.file_name, 'holding.py')
    assert.equal(updatedPreset.scenario_id, savedPreset.scenario_id)
    assert.equal(updatedPreset.source_sha256, savedPreset.source_sha256)
    assert.deepEqual(updatedPreset.args, { ...savedPreset.args, ...graspArgs })
    assert.equal(updatedPreset.correction.settings.position_feedback_max_close_delta, 8)
    assert.equal(updatedPreset.correction.settings.slip_trigger_score, .35)
    const disposable = await client.callTool({ name: 'save_scenario', arguments: { file_name: 'disposable.py', content } })
    assert.equal(disposable.isError, undefined, JSON.stringify(disposable.structuredContent))
    const { scenario_id: removedId, revision: removedRevision } = disposable.structuredContent
    const removePreset = (revision) => client.callTool({ name: 'delete_scenario', arguments: {
      scenario_id: removedId, expected_revision: revision
    } })
    assert.equal((await removePreset(removedRevision + 1)).isError, true)
    assert.equal((await client.callTool({ name: 'list_saved_scenarios', arguments: {} })).structuredContent.total, 2)
    const deletion = await removePreset(removedRevision)
    assert.equal(deletion.isError, undefined, JSON.stringify(deletion.structuredContent))
    assert.deepEqual(deletion.structuredContent, { scenario_id: removedId, revision: removedRevision })
    const savedList = (await client.callTool({ name: 'list_saved_scenarios', arguments: {} })).structuredContent
    assert.deepEqual(savedList.items, [updatedPreset])
    const persistedPresets = JSON.parse(readFileSync(join(root, 'data', 'tactile-app-demo', 'scenarios', 'library.json'), 'utf8'))
    assert.equal(persistedPresets.entries[0].display_name, '저장한 Hold')
    assert.equal(persistedPresets.entries[0].correction.max_close_delta, 8)
    assert.deepEqual(persistedPresets.entries[0].args, updatedPreset.args)
    assert.equal(persistedPresets.entries.length, 1)
    assert.equal((await client.callTool({ name: 'save_scenario', arguments: {
      scenario_id: savedPreset.scenario_id, expected_revision: 1, display_name: 'stale'
    } })).isError, true)
    const afterPreset = (await client.callTool({ name: 'get_gripper_status', arguments: { device_key: 'gripper0' } })).structuredContent
    assert.equal(afterPreset.generation, beforePreset.generation)
    assert.deepEqual(afterPreset.target, beforePreset.target)
    assert.equal(afterPreset.correction, null)
    assert.equal(prompts, 0, 'Editing the scenario library does not ask for equipment approval')
    const feedbackTool = listed.find(({ name }) => name === 'assign_mechanism_feedback')
    assert.ok(feedbackTool.inputSchema.properties.partId)
    assert.equal(feedbackTool.annotations.readOnlyHint, false)
    assert.equal(feedbackTool.annotations.destructiveHint, false)
    for (const { name, description } of listed) {
      assert.ok(description, name + ' should describe what it does')
      assert.ok(!mockTools.includes(name), name + ' must be hidden by default')
    }
    assert.equal((await client.callTool({ name: 'show_mock_tip_sensor', arguments: {} })).isError, true)
    assert.deepEqual((await client.callTool({ name: 'get_gui_context', arguments: {} })).structuredContent, { handled: 'get_gui_context' })
    const replace = (host = client) => host.callTool({ name: 'replace_saved_my_mechanism', arguments: replacement })
    for (const [response, code] of [
      [{ action: 'decline' }, 'APPROVAL_DECLINED'],
      [{ action: 'cancel' }, 'APPROVAL_DECLINED'],
      [{ action: 'accept', content: { confirm: false } }, 'APPROVAL_INVALID'],
      [{ action: 'accept', content: {} }, 'APPROVAL_INVALID']
    ]) {
      decision = response
      assert.equal((await replace()).structuredContent.error.code, code)
      assert.equal(received.length, 1)
    }
    catalogClient = await mcpClient(config)
    assert.equal((await replace(catalogClient)).structuredContent.error.code, 'APPROVAL_UNAVAILABLE')
    assert.equal(received.length, 1)
    await catalogClient.close()
    decision = { action: 'accept', content: { confirm: true } }
    assert.deepEqual((await replace()).structuredContent, { handled: 'replace_saved_my_mechanism' })
    assert.equal(received.length, 2)
    assert.equal(prompts, 5)
    const operationsPanelUpdate = { placement: 'sidebar', width: 620, tab: 'library' }
    assert.deepEqual((await client.callTool({ name: 'update_operations_panel', arguments: operationsPanelUpdate })).structuredContent,
      { handled: 'update_operations_panel' })
    assert.deepEqual(received.at(-1), { kind: 'update_operations_panel', ...operationsPanelUpdate })

    catalogClient = await mcpClient({ ...config, TACTILE_MCP_MANAGED_ALLOW_MOCK_ACTIONS: '1' })
    const demoNames = (await catalogClient.listTools()).tools.map(({ name }) => name)
    assert.ok(mockTools.slice(1).every((name) => demoNames.includes(name)))
    assert.ok(!demoNames.includes('show_mock_tip_sensor'))
    const scenarios = await catalogClient.callTool({ name: 'list_scenarios', arguments: {} })
    assert.ok(scenarios.structuredContent.items.some((item) => item.scenario_id === 'pick-place-1cycle-v1'))
    assert.deepEqual(scenarios.structuredContent.items.find((item) => item.scenario_id === 'return-home-v1').required_roles,
      ['robot', 'gripper'])
    const equipment = { robot: 'robot:arm0', gripper: 'gripper:gripper0' }
    async function completeMockScenario(args) {
      const scenario = await catalogClient.callTool({ name: 'start_mock_scenario', arguments: { ...args, devices: equipment } })
      assert.equal(scenario.isError, undefined, JSON.stringify(scenario.structuredContent))
      let run
      for (let attempt = 0; attempt < 100; attempt++) {
        run = (await catalogClient.callTool({ name: 'get_scenario_status', arguments: {
          run_id: scenario.structuredContent.run_id
        } })).structuredContent
        if (['succeeded', 'failed', 'attention_required'].includes(run.state)) break
        await new Promise((resolve) => setTimeout(resolve, 50))
      }
      assert.equal(run.state, 'succeeded', JSON.stringify(run))
      let recording
      for (let attempt = 0; attempt < 100; attempt++) {
        const result = await catalogClient.callTool({ name: 'list_recordings', arguments: {} })
        assert.equal(result.isError, undefined, JSON.stringify(result.structuredContent))
        recording = result.structuredContent.items.find((item) =>
          item.scenario_runs?.some(({ run_id }) => run_id === run.run_id))
        if (recording?.complete) break
        await new Promise((resolve) => setTimeout(resolve, 50))
      }
      assert.equal(recording?.complete, true, 'The scenario recording should be finalized and listed by MCP')
      assert.equal(recording.origin, 'scenario')
      assert.ok(recording.events > 0)
      assert.deepEqual(recording.scenario_runs.map(({ run_id, scenario_id, state }) => ({ run_id, scenario_id, state })),
        [{ run_id: run.run_id, scenario_id: args.scenario_id, state: 'succeeded' }])
      const status = await catalogClient.callTool({ name: 'get_recording_status', arguments: {} })
      assert.equal(status.structuredContent.recording_id, recording.recording_id)
      assert.equal(status.structuredContent.active, false)
      return run
    }
    const home = await completeMockScenario({ scenario_id: 'return-home-v1' })
    assert.equal(home.phase, 'HOME_REACHED')
    assert.deepEqual(home.devices, equipment)
    assert.deepEqual(home.correction, {})
    const restored = await catalogClient.callTool({ name: 'apply_product_profile', arguments: {
      device_key: 'demo', profile_id: 'demo-tip', version: '1', gripper_id: 'gripper0'
    } })
    assert.equal(restored.isError, undefined)
    await new Promise((resolve) => setTimeout(resolve, 100))
    const correction = { source: 'sensor:demo', policy: 'bounded_step', force: 100, max_close_delta: 16 }
    const run = await completeMockScenario({
      scenario_id: 'pick-place-1cycle-v1', args: { pause_seconds: 0, grasp_settle_seconds: 0, require_home: true }, correction
    })
    assert.equal(run.phase, 'FINISHED')
    assert.deepEqual(run.correction, correction)
    assert.equal(run.failure, null)
    assert.equal(run.sensor_wait, false)
    assert.equal(run.stop_evidence[equipment.robot].observed_stopped, true)
    await catalogClient.close()
    catalogClient = await mcpClient({ ...config, TACTILE_MCP_MANAGED_ALLOW_LIVE_CONTROL: '1' }, () => ({ action: 'accept', content: { confirm: true } }))
    const controls = (await catalogClient.listTools()).tools.map(({ name }) => name)
    assert.ok(controls.includes('start_gripper_correction') && controls.includes('stop_gripper_correction'))
    const claimed = await catalogClient.callTool({ name: 'claim_gripper_control', arguments: { device_key: 'gripper0' } })
    assert.equal(claimed.isError, undefined, JSON.stringify(claimed.structuredContent))
    const correcting = await catalogClient.callTool({ name: 'start_gripper_correction', arguments: {
      device_key: 'gripper0', generation: claimed.structuredContent.generation, source: 'sensor:demo',
      policy: 'bounded_step', anchor_position: 500, force: 20, max_close_delta: 16
    } })
    assert.equal(correcting.isError, undefined, JSON.stringify(correcting.structuredContent))
    const returned = await catalogClient.callTool({ name: 'stop_gripper_correction', arguments: {
      device_key: 'gripper0', generation: correcting.structuredContent.generation
    } })
    assert.equal(returned.isError, undefined, JSON.stringify(returned.structuredContent))
    assert.equal((await catalogClient.callTool({ name: 'release_gripper_control', arguments: {
      device_key: 'gripper0', generation: returned.structuredContent.generation
    } })).isError, undefined)
    await catalogClient.close()
    catalogClient = await mcpClient({ ...config, TACTILE_MCP_DESKTOP_MODE: 'live', TACTILE_MCP_MANAGED_ALLOW_MOCK_ACTIONS: '1' })
    const liveNames = (await catalogClient.listTools()).tools.map(({ name }) => name)
    assert.ok(mockTools.every((name) => !liveNames.includes(name)))
    await catalogClient.close()
    catalogClient = await mcpClient({ TACTILE_MCP_DEMO: '1', TACTILE_MCP_ALLOW_MOCK_ACTIONS: '1' })
    const developmentNames = (await catalogClient.listTools()).tools.map(({ name }) => name)
    assert.ok(mockTools.every((name) => developmentNames.includes(name)))

    for (const name of ['get_gui_context', 'get_app_state']) {
      const durations = []
      for (let index = 0; index < 20; index++) {
        const start = performance.now()
        const result = await client.callTool({ name, arguments: {} })
        assert.equal(result.isError, undefined)
        durations.push(performance.now() - start)
      }
      durations.sort((a, b) => a - b)
      const [p50, p95] = [9, 18].map((index) => durations[index].toFixed(1))
      t.diagnostic(name + ' warm p50/p95 (20 synthetic stdio calls): ' + p50 + '/' + p95 + ' ms')
    }

    closeGui()
    helper('--stop')
    started = false
    const restartedGui = JSON.parse(helper())
    started = true
    assert.equal(restartedGui.socket, gui.socket)
    assert.notEqual(restartedGui.token, gui.token)
    assert.equal((await get('get_app_state').run({})).mode, 'mock')
    assert.equal((await client.callTool({ name: 'get_app_state', arguments: {} })).structuredContent.mode, 'mock')
    assert.deepEqual((await client.callTool({ name: 'list_saved_scenarios', arguments: {} })).structuredContent.items,
      [updatedPreset], 'Scenario edits and deletion survive backend restart')
    closeGui = await registerGui(restartedGui, received)
    assert.deepEqual((await replace()).structuredContent, { handled: 'replace_saved_my_mechanism' })
    assert.equal(prompts, 6)
    const modelLookup = { modelId: 'my:roboworld' }
    assert.deepEqual((await client.callTool({ name: 'get_mechanism_model', arguments: modelLookup })).structuredContent,
      { handled: 'get_mechanism_model' })
    assert.deepEqual(received.at(-1), { kind: 'get_mechanism_model', ...modelLookup })
    for (const selection of [
      { partId: 'joint1', source: 'robot:nova2' },
      { partId: 'my_AG_160_95_2x2_gripper_finger1_joint', source: 'gripper:ag95' },
      { partId: 'joint1', mode: 'manual' }
    ]) {
      const args = { mechanismId: 'mech1', ...selection }
      const result = await client.callTool({ name: 'assign_mechanism_feedback', arguments: args })
      assert.deepEqual(result.structuredContent, { handled: 'assign_mechanism_feedback' })
      assert.deepEqual(received.at(-1), { kind: 'assign_mechanism_feedback', ...args })
    }
    assert.equal(prompts, 6)
    const removal = await client.callTool({ name: 'remove_workspace_mechanism', arguments: { mechanismId: 'mech1' } })
    assert.deepEqual(removal.structuredContent, { handled: 'remove_workspace_mechanism' })
    const observer = await client.callTool({ name: 'disconnect_gripper_observer', arguments: {} })
    assert.equal(observer.isError, true)
    assert.match(observer.structuredContent.error.message, /ROS connections are unavailable in this context/)
    const status = await client.callTool({ name: 'get_ros_observation_status', arguments: {} })
    assert.equal(status.isError, undefined)
    assert.equal(status.structuredContent.phase, 'disabled')
    assert.equal(status.structuredContent.gripper.enabled, false)
    assert.equal(Object.hasOwn(status.structuredContent, 'config'), false)
    closeGui()

    helper('--stop')
    started = false
    await assert.rejects(get('get_app_state').run({}), /running desktop backend/)
  } finally {
    closeGui?.()
    await client?.close()
    await catalogClient?.close()
    if (started) helper('--stop')
    rmSync(root, { recursive: true, force: true })
  }
})

test('managed live firmware tools use a one-time approval with verified board details', {
  skip: process.platform !== 'linux', timeout: 15_000
}, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'tactile-mcp-firmware-'))
  const socket = join(root, 'backend.sock')
  const token = 'fixture-token-' + 'a'.repeat(32)
  const helper = join(root, 'core', 'application')
  mkdirSync(helper, { recursive: true })
  const endpoint = JSON.stringify({ socket, token, mode: 'live' })
  writeFileSync(join(helper, 'desktop.py'), `print(${JSON.stringify(endpoint)})\n`)

  const target = { port: '/dev/ttyACM0', target_id: 'b'.repeat(64) }
  const details = { board: 'giga_r1_cm7', model: 'Arduino GIGA R1 WiFi (CM7)', version: 'motion-v1-test', port: target.port }
  const challenge = 'firmware-challenge-' + 'c'.repeat(32)
  const job = { id: 'd'.repeat(32), upload: 'running', reception: 'pending' }
  const operation = { kind: 'firmware/upload', body: target }
  const requests = []
  let pending = { approval_required: false }, latest, targetChanged = false
  const backend = createServer((link) => {
    createInterface({ input: link }).on('line', (line) => {
      const { kind, body, req_id } = JSON.parse(line)
      requests.push({ kind, body })
      let result, status = 'applied', detail = ''
      switch (kind) {
        case 'client/hello':
          result = { client: 'mcp' }
          break
        case 'firmware/options':
          result = { options: [{ ...details, ...target }], reason: '' }
          break
        case 'firmware/status':
          result = latest
          if (body.id && body.id !== latest?.id) {
            status = 'rejected'
            detail = 'The requested firmware job is not available'
            result = { code: 'FIRMWARE_JOB_UNAVAILABLE' }
          }
          break
        case 'mcp/prepare-action':
          result = pending
          break
        case 'mcp/execute-action':
          if (targetChanged) {
            status = 'rejected'
            detail = 'The firmware target changed after approval preparation'
            result = { code: 'APPROVAL_TARGET_CHANGED' }
          } else {
            latest = job
            result = latest
          }
          break
      }
      link.write(JSON.stringify({ type: 'res', session: 'test-session', req_id, status, detail, result }) + '\n')
    })
  })
  let client
  t.after(async () => {
    await client?.close()
    await new Promise((resolve) => backend.close(resolve))
    rmSync(root, { recursive: true, force: true })
  })
  await new Promise((resolve, reject) => backend.once('error', reject).listen(socket, resolve))
  let decision = { action: 'decline' }, prompts = 0
  client = await mcpClient({ TACTILE_MCP_DESKTOP_PC: root, TACTILE_MCP_DESKTOP_MODE: 'live' }, (params) => {
    prompts++
    assert.match(params.message, /restarts the selected sensor board/)
    assert.deepEqual(JSON.parse(params.message.split('\n\n')[1]), { ...operation, approval_details: details })
    return decision
  })
  const tools = new Map((await client.listTools()).tools.map((tool) => [tool.name, tool]))
  assert.equal(tools.get('list_firmware_upload_options').annotations.readOnlyHint, true)
  assert.equal(tools.get('get_firmware_upload_status').annotations.readOnlyHint, true)
  assert.equal(tools.get('upload_sensor_firmware').annotations.destructiveHint, true)
  const call = (name, args = {}) => client.callTool({ name, arguments: args })
  assert.deepEqual((await call('list_firmware_upload_options')).structuredContent.options, [{ ...details, ...target }])
  assert.deepEqual((await call('get_firmware_upload_status')).structuredContent, { result: null })
  const upload = () => call('upload_sensor_firmware', target)
  assert.equal((await upload()).structuredContent.error.code, 'APPROVAL_REQUIRED')
  pending = { approval_required: true, expires_at_ms: Date.now() + 45_000, challenge,
    approval_details: { ...details, port: '/dev/ttyACM1' } }
  assert.equal((await upload()).structuredContent.error.code, 'APPROVAL_INVALID')
  pending.approval_details = details
  const expiresAt = pending.expires_at_ms
  pending.expires_at_ms = Date.now() - 1
  assert.equal((await upload()).structuredContent.error.code, 'APPROVAL_EXPIRED')
  assert.equal(prompts, 0)
  pending.expires_at_ms = expiresAt
  assert.equal((await upload()).structuredContent.error.code, 'APPROVAL_DECLINED')
  assert.equal(requests.filter(({ kind }) => kind === 'mcp/execute-action').length, 0)
  decision = { action: 'accept', content: { confirm: true } }
  assert.deepEqual((await upload()).structuredContent, job)
  assert.equal(prompts, 2)
  assert.deepEqual((await call('get_firmware_upload_status', { id: job.id })).structuredContent, job)
  assert.equal((await call('get_firmware_upload_status', { id: '0'.repeat(32) })).structuredContent.error.code, 'FIRMWARE_JOB_UNAVAILABLE')
  assert.deepEqual(requests.filter(({ kind }) => kind === 'mcp/prepare-action').map(({ body }) => body),
    Array.from({ length: 5 }, () => operation))
  assert.deepEqual(requests.filter(({ kind }) => kind === 'mcp/execute-action'), [{ kind: 'mcp/execute-action', body: { challenge } }])
  targetChanged = true
  assert.equal((await upload()).structuredContent.error.code, 'APPROVAL_TARGET_CHANGED')
  assert.ok(requests.every(({ kind }) => kind !== 'firmware/upload'))
})

test('managed live Motion FULL tools require confirmation before sending an execute request', {
  skip: process.platform !== 'linux', timeout: 15_000
}, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'tactile-mcp-full-'))
  const socket = join(root, 'backend.sock')
  const helper = join(root, 'core', 'application')
  mkdirSync(helper, { recursive: true })
  const endpoint = JSON.stringify({ socket, token: 'f'.repeat(32), mode: 'live' })
  writeFileSync(join(helper, 'desktop.py'), `print(${JSON.stringify(endpoint)})\n`)

  const target = { device_key: 'motion0' }
  const job = { job_id: 'a'.repeat(32), source: 'sensor:motion0', state: 'unknown', recovered: false, channels: [] }
  const localJobId = 'b'.repeat(32)
  const inspect = { supported: true, available: false, reason: 'recovery required', interlocked: true,
    job: null, recovery: { job_id: localJobId, ready: true } }
  const start = { kind: 'diagnostic/request', body: { action: 'start', ...target } }
  const recover = { kind: 'diagnostic/request', body: { action: 'recover', ...target,
    job_id: localJobId, power_cycle_confirmed: true } }
  const requests = []
  const challenge = 'c'.repeat(32)
  let approvedOperation, requireApproval = false
  const backend = createServer((link) => {
    createInterface({ input: link }).on('line', (line) => {
      const { kind, body, req_id } = JSON.parse(line)
      requests.push({ kind, body })
      let result
      if (kind === 'client/hello') result = { client: 'mcp' }
      if (kind === 'diagnostic/request') result = body.action === 'status' ? job : inspect
      if (kind === 'mcp/prepare-action') {
        approvedOperation = body
        result = requireApproval ? { approval_required: true, challenge, expires_at_ms: Date.now() + 45_000 }
          : { approval_required: false }
      }
      if (kind === 'mcp/execute-action') {
        result = approvedOperation.body.action === 'recover'
          ? { job_id: localJobId, recovered: true } : { ...job, state: 'pending' }
      }
      link.write(JSON.stringify({ type: 'res', session: 'test-session', req_id, status: 'applied', result }) + '\n')
    })
  })
  let client
  t.after(async () => {
    await client?.close()
    await new Promise((resolve) => backend.close(resolve))
    rmSync(root, { recursive: true, force: true })
  })
  await new Promise((resolve, reject) => backend.once('error', reject).listen(socket, resolve))
  const prompts = []
  let decision = { action: 'decline' }
  client = await mcpClient({ TACTILE_MCP_DESKTOP_PC: root, TACTILE_MCP_DESKTOP_MODE: 'live' }, ({ message }) => {
    prompts.push(message)
    return decision
  })
  const call = (name, args) => client.callTool({ name, arguments: args })
  assert.deepEqual((await call('get_sensor_full_status', target)).structuredContent, inspect)
  assert.deepEqual((await call('get_sensor_full_status', { ...target, job_id: job.job_id })).structuredContent, job)
  assert.equal(requests.filter(({ kind }) => kind === 'mcp/prepare-action').length, 0)
  assert.equal((await call('start_sensor_full_check', target)).structuredContent.error.code, 'APPROVAL_REQUIRED')
  assert.equal(prompts.length, 0)
  requireApproval = true
  assert.equal((await call('start_sensor_full_check', target)).structuredContent.error.code, 'APPROVAL_DECLINED')
  assert.equal(requests.filter(({ kind }) => kind === 'mcp/execute-action').length, 0)
  decision = { action: 'accept', content: { confirm: true } }
  assert.deepEqual((await call('start_sensor_full_check', target)).structuredContent, { ...job, state: 'pending' })
  const { action: _action, ...recoveryArgs } = recover.body
  assert.deepEqual((await call('recover_sensor_full_check', recoveryArgs)).structuredContent,
    { job_id: localJobId, recovered: true })
  assert.deepEqual(prompts.map((message) => JSON.parse(message.split('\n\n')[1])), [start, start, recover])
  assert.match(prompts.at(-1), /physically power-cycle and reconnect this exact sensor/)
  assert.deepEqual(requests.filter(({ kind }) => kind === 'mcp/execute-action').map(({ body }) => body),
    [{ challenge }, { challenge }])
  assert.deepEqual(requests.filter(({ kind }) => kind === 'diagnostic/request').map(({ body }) => body.action),
    ['inspect', 'status'])
})

test('managed equipment recovery confirms exact devices and waits beyond the ordinary action timeout', {
  skip: process.platform !== 'linux', timeout: 30_000
}, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'tactile-mcp-recovery-'))
  const socket = join(root, 'backend.sock')
  const helper = join(root, 'core', 'application')
  mkdirSync(helper, { recursive: true })
  const endpoint = JSON.stringify({ socket, token: 'r'.repeat(32), mode: 'live' })
  writeFileSync(join(helper, 'desktop.py'), `print(${JSON.stringify(endpoint)})\n`)
  const devices = { robot: 'robot:arm0', gripper: 'gripper:gripper0' }
  const idle = { job_id: null, command_id: null, state: 'idle', phase: '', detail: '', devices: {}, actions: [], robot_mode: null, error: null }
  let latest = idle, prepared, requireApproval = false
  const requests = [], timers = []
  const challenge = 'r'.repeat(32)
  const backend = createServer((link) => {
    createInterface({ input: link }).on('line', (line) => {
      const { kind, body, req_id } = JSON.parse(line)
      requests.push({ kind, body })
      const reply = (status, result) => link.write(JSON.stringify({ type: 'res', session: 'test-session', req_id, status, result }) + '\n')
      if (kind === 'client/hello') return reply('applied', { client: 'mcp' })
      if (kind === 'subscribe') return reply('applied', {})
      if (kind === 'control/recovery') return reply('applied', latest)
      if (kind === 'mcp/prepare-action') {
        prepared = body
        return reply('applied', requireApproval ? { approval_required: true, challenge, expires_at_ms: Date.now() + 45_000 }
          : { approval_required: false })
      }
      if (kind === 'mcp/execute-action') {
        latest = { ...idle, job_id: 'recovery-1', command_id: prepared.body.command_id,
          devices: prepared.body.devices, state: 'running', phase: 'enable_robot', detail: 'Waiting for RobotMode', actions: ['EnableRobot'] }
        reply('accepted', latest)
        timers.push(setTimeout(() => {
          latest = { ...latest, state: 'succeeded', phase: 'complete', robot_mode: 5, detail: 'Recovered without resuming work' }
          reply('applied', latest)
        }, 16_000))
      }
    })
  })
  let client
  t.after(async () => {
    timers.forEach(clearTimeout)
    await client?.close()
    await new Promise((resolve) => backend.close(resolve))
    rmSync(root, { recursive: true, force: true })
  })
  await new Promise((resolve, reject) => backend.once('error', reject).listen(socket, resolve))
  const prompts = []
  let decision = { action: 'decline' }
  client = await mcpClient({ TACTILE_MCP_DESKTOP_PC: root, TACTILE_MCP_DESKTOP_MODE: 'live',
    TACTILE_MCP_MANAGED_ALLOW_LIVE_CONTROL: '1' }, ({ message }) => { prompts.push(message); return decision })
  const call = (name, args = {}) => client.callTool({ name, arguments: args })
  const tools = (await client.listTools()).tools
  assert.equal(tools.find(({ name }) => name === 'get_control_recovery_status').annotations.readOnlyHint, true)
  assert.equal(tools.find(({ name }) => name === 'recover_robot_and_gripper').annotations.destructiveHint, true)
  assert.deepEqual((await call('get_control_recovery_status')).structuredContent, idle)
  const args = { devices, confirm_idle: true }
  assert.equal((await call('recover_robot_and_gripper', { devices, confirm_idle: false })).isError, true)
  assert.equal(requests.filter(({ kind }) => kind === 'mcp/prepare-action').length, 0)
  assert.equal((await call('recover_robot_and_gripper', args)).structuredContent.error.code, 'APPROVAL_REQUIRED')
  requireApproval = true
  assert.equal((await call('recover_robot_and_gripper', args)).structuredContent.error.code, 'APPROVAL_DECLINED')
  decision = { action: 'cancel' }
  assert.equal((await call('recover_robot_and_gripper', args)).structuredContent.error.code, 'APPROVAL_DECLINED')
  decision = { action: 'accept', content: { confirm: false } }
  assert.equal((await call('recover_robot_and_gripper', args)).structuredContent.error.code, 'APPROVAL_INVALID')
  assert.equal(requests.filter(({ kind }) => kind === 'mcp/execute-action').length, 0)
  decision = { action: 'accept', content: { confirm: true } }
  const result = await call('recover_robot_and_gripper', args)
  assert.equal(result.structuredContent.state, 'succeeded')
  assert.equal(result.structuredContent.robot_mode, 5)
  assert.deepEqual(prepared.body.devices, devices)
  assert.equal(prepared.body.confirm_idle, true)
  assert.match(prepared.body.command_id, /^[0-9a-f-]{36}$/)
  assert.match(prompts.at(-1), /idle and their surroundings clear/)
  assert.match(prompts.at(-1), /never resumes scenarios or correction, opens the gripper, or initializes it/)
  assert.equal(requests.filter(({ kind }) => kind === 'mcp/execute-action').length, 1)
  assert.deepEqual((await call('get_control_recovery_status')).structuredContent, result.structuredContent)
  assert.equal(requests.filter(({ kind, body }) => kind === 'control/recovery' && body.action === 'start').length, 0)
})
