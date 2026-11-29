import { describe, expect, it } from 'vitest'
import { initialScenarioSelection, readScenarioList, readScenarioRuns, returnHomeJoints, scenarioRecoveryBody, scenarioStartBody, type ScenarioRun, type ScenarioSpec } from './scenarios'

const spec: ScenarioSpec = { scenario_id: 'mock-hold', version: '1', listed: true, required_roles: ['robot', 'gripper'], contexts: ['mock'], phases: ['PICK', 'HOLD'], args_schema: { seconds: { type: 'number', min: 0, max: 10 }, count: { type: 'integer', required: true, min: 1 }, enabled: { type: 'boolean' } } }
describe('launcher scenario contract', () => {
  it('reads the named result envelopes and preserves inspection-required reservations', () => {
    expect(readScenarioList({ scenarios: [spec] })).toEqual([spec])
    expect(readScenarioList([spec])).toBeNull()
    const run = { run_id: 'r1', scenario_id: 'mock-hold', state: 'attention_required', resources: { 'gripper:g': 'attention_required' } }
    expect(readScenarioRuns({ runs: [run], launcher_alive: false })).toEqual([run])
    expect(readScenarioRuns({ runs: [{ ...run, display_name: null, saved_id: null }], launcher_alive: false })).toEqual([{ ...run, display_name: null, saved_id: null }])
    expect(readScenarioRuns({ runs: [{ ...run, state: 'invented' }], launcher_alive: true })).toBeNull()
  })
  it('reads the first failure and temporary sensor wait from a run', () => {
    const run = { run_id: 'r1', scenario_id: 'mock-hold', state: 'running', phase: 'HOLD', sensor_wait: true, failure: null }
    const ended = { ...run, state: 'attention_required', sensor_wait: false,
      failure: { phase: 'HOLD', code: 'ROS_SERVICE_TIMEOUT', detail: 'RobotMode timed out' } }
    expect(readScenarioRuns({ runs: [run, ended], launcher_alive: true })).toEqual([run, ended])
    for (const malformed of [{ ...ended, sensor_wait: 'yes' }, { ...ended, failure: { code: 'ROS_SERVICE_TIMEOUT' } }]) {
      expect(readScenarioRuns({ runs: [malformed], launcher_alive: true })).toBeNull()
    }
  })
  it('reads an observed grasp loss independently of the run state', () => {
    const run = { run_id: 'r1', scenario_id: 'hold-arm-v1', state: 'succeeded', grasp_lost: true }
    expect(readScenarioRuns({ runs: [run], launcher_alive: true })).toEqual([run])
    expect(readScenarioRuns({ runs: [{ ...run, grasp_lost: 'yes' }], launcher_alive: true })).toBeNull()
  })
  it('keeps Core countdown seconds and accepts older or untimed run data', () => {
    const run = { run_id: 'r1', scenario_id: 'hold-arm-v1', state: 'running', phase: 'HOLD',
      hold_seconds: 30.5, hold_remaining_seconds: 29 }
    const untimed = { ...run, hold_seconds: null, hold_remaining_seconds: null }
    expect(readScenarioRuns({ runs: [run, untimed], launcher_alive: true })).toEqual([run, untimed])
    for (const malformed of [{ ...run, hold_seconds: 0 }, { ...run, hold_seconds: Infinity },
      { ...run, hold_remaining_seconds: '20' }, { ...run, hold_remaining_seconds: 1.5 },
      { ...run, hold_remaining_seconds: -1 }]) {
      expect(readScenarioRuns({ runs: [malformed], launcher_alive: true })).toBeNull()
    }
  })
  it('prefills the backend context and only a unique Nova2 role when selecting a scenario', () => {
    const liveSpec: ScenarioSpec = { ...spec, contexts: ['mock', 'live'] }
    const arm = { id: 'mech1', name: 'arm0', model: 'Nova 2' }
    const snapshot = { mode: 'live', workspace: { mechanisms: [arm, { id: 'mech2', model: 'AG-160-95' }] } }
    expect(initialScenarioSelection(liveSpec, snapshot, 'gripper0')).toEqual({ context: 'live',
      devices: { robot: 'robot:arm0', gripper: 'gripper:gripper0' } })
    expect(initialScenarioSelection(liveSpec, { ...snapshot, workspace: { mechanisms: [arm, { ...arm, id: 'other', name: 'arm1' }] } }, 'gripper:gripper0')).toEqual({ context: 'live', devices: { gripper: 'gripper:gripper0' } })
    expect(initialScenarioSelection(liveSpec, { ...snapshot, workspace: { mechanisms: [{ ...arm, name: '로봇암' }] } }, '')).toEqual({ context: 'live', devices: { robot: 'robot:mech1' } })
    expect(initialScenarioSelection(spec, undefined, 'gripper0')).toEqual({ context: 'mock', devices: { gripper: 'gripper:gripper0' } })
  })
  it('sends typed args and explicit device roles without legacy arguments', () => {
    expect(scenarioStartBody(spec, { seconds: '2.5', count: '2', enabled: 'false' }, { robot: 'robot:a', gripper: 'gripper:g' }, 'mock')).toEqual({ action: 'start', scenario_id: 'mock-hold', context: 'mock', args: { seconds: 2.5, count: 2, enabled: false }, devices: { robot: 'robot:a', gripper: 'gripper:g' } })
  })
  it('rejects missing roles, duplicate devices, invalid arguments and unsupported contexts', () => {
    const devices = { robot: 'robot:a', gripper: 'gripper:g' }
    expect(() => scenarioStartBody(spec, {}, devices, 'mock')).toThrow()
    expect(() => scenarioStartBody(spec, { count: '1.5' }, devices, 'mock')).toThrow()
    expect(() => scenarioStartBody(spec, { count: '1', seconds: '11' }, devices, 'mock')).toThrow()
    expect(() => scenarioStartBody(spec, { count: '1' }, devices, 'live')).toThrow()
    expect(() => scenarioStartBody(spec, { count: '1' }, { robot: 'same', gripper: 'same' }, 'mock')).toThrow()
  })
  it('keeps backend correction configuration separate from Python scenario arguments', () => {
    const correction = { source: 'sensor:demo', policy: 'hold_motion' as const, force: 100, max_close_delta: 16,
      settings: { slip_trigger_score: 0.35, slip_release_score: 0.35 } }
    const result = scenarioStartBody(spec, { count: '1' }, { robot: 'robot:a', gripper: 'gripper:g' }, 'mock', correction)
    expect(result).toMatchObject({ args: { count: 1 }, correction })
    for (const invalid of [{ ...correction, force: 101 }, { ...correction, max_close_delta: NaN }, { ...correction, source: 'gripper:g' }]) {
      expect(() => scenarioStartBody(spec, { count: '1' }, { robot: 'robot:a', gripper: 'gripper:g' }, 'mock', invalid)).toThrow('보정 설정')
    }
  })
  it('starts return-home with both roles and omits unrelated manual correction', () => {
    const home: ScenarioSpec = { scenario_id: 'return-home-v1', version: '1', listed: true, required_roles: ['robot', 'gripper'],
      contexts: ['mock', 'live'], phases: ['OPEN_GRIPPER', 'RETURN_HOME', 'HOME_REACHED'], args_schema: { home_joints: { type: 'string' } } }
    const snapshot = { mode: 'live', workspace: { mechanisms: [{ id: 'arm0', model: 'Nova 2' }] } }
    const devices = { robot: 'robot:arm0', gripper: 'gripper:ag95' }
    expect(initialScenarioSelection(home, snapshot, 'gripper0', ['ag95'])).toEqual({ context: 'live', devices })
    expect(initialScenarioSelection(home, snapshot, 'gripper0', ['ag95', 'gripper0'])).toEqual({ context: 'live', devices: { robot: 'robot:arm0' } })
    const manual = { source: 'sensor:demo', force: 20, max_close_delta: 16 }
    const homeJoints = '36, 6, 146, -62, -88, -9'
    expect(returnHomeJoints(home.args)).toBe('90, 0, 90, 0, -90, 0')
    for (const context of home.contexts) {
      expect(scenarioStartBody(home, { home_joints: homeJoints }, devices, context, manual)).toEqual({
        action: 'start', scenario_id: home.scenario_id, context, args: {}, devices })
    }
    const savedHome: ScenarioSpec = { ...home, scenario_id: 'user-scenario-3', template_id: 'return-home-v1',
      saved: true, display_name: '새 홈 복귀', file_name: 'custom_home.py', revision: 1, args: { home_joints: homeJoints }, correction: {} }
    expect(readScenarioList({ scenarios: [savedHome] })).toEqual([savedHome])
    expect(returnHomeJoints(savedHome.args)).toBe(homeJoints)
    expect(scenarioStartBody(savedHome, {}, devices, 'live', manual)).toEqual({
      action: 'start', scenario_id: savedHome.scenario_id, context: 'live', devices })
    expect(() => scenarioStartBody(savedHome, {}, { robot: 'robot:arm0' }, 'live')).toThrow('장비 출처')
  })
  it('requires explicit mock confirmation and uses the latest gripper generation for recovery', () => {
    const run: ScenarioRun = { run_id: 'r1', scenario_id: 'mock-hold', state: 'attention_required', context: 'mock', resources: { 'gripper:g': 'attention_required', 'robot:a': 'attention_required' } }
    expect(scenarioRecoveryBody(run, { g: { generation: 7 } }, true)).toEqual({ action: 'recover', run_id: 'r1', expected_generations: { 'gripper:g': 7 }, confirmation: 'mock_equipment_stopped' })
    expect(() => scenarioRecoveryBody(run, { g: { generation: 7 } }, false)).toThrow()
    expect(() => scenarioRecoveryBody({ ...run, context: 'live' }, { g: { generation: 7 } }, true)).toThrow()
    expect(() => scenarioRecoveryBody({ ...run, state: 'running' }, { g: { generation: 7 } }, true)).toThrow()
    expect(() => scenarioRecoveryBody(run, {}, true)).toThrow()
  })
  it('recovers mounted bundles using only the explicitly controlled gripper role when devices are provided', () => {
    const run: ScenarioRun = { run_id: 'home-r1', scenario_id: 'return-home-v1', state: 'attention_required', context: 'mock',
      devices: { robot: 'robot:a' }, resources: { 'robot:a': 'attention_required', 'gripper:mounted': 'attention_required' } }
    expect(readScenarioRuns({ runs: [run], launcher_alive: true })?.[0].devices).toEqual({ robot: 'robot:a' })
    expect(readScenarioRuns({ runs: [{ ...run, devices: { robot: 1 } }], launcher_alive: true })).toBeNull()
    expect(scenarioRecoveryBody(run, {}, true)).toEqual({ action: 'recover', run_id: 'home-r1', expected_generations: {},
      confirmation: 'mock_equipment_stopped' })
    expect(scenarioRecoveryBody({ ...run, devices: { robot: 'robot:a', gripper: 'gripper:g' } }, { g: { generation: 4 } }, true))
      .toMatchObject({ expected_generations: { 'gripper:g': 4 } })
  })
  it('starts saved profiles without allowing current manual settings or typed args to overwrite them', () => {
    const saved: ScenarioSpec = { ...spec, scenario_id: 'user-scenario-1', saved: true, display_name: '자체 시나리오1',
      file_name: 'hold.py', template_id: 'hold-arm-v1', revision: 1, args: { seconds: 0, count: 1 },
      correction: { force: 100, max_close_delta: 16 } }
    expect(readScenarioList({ scenarios: [saved] })).toEqual([saved])
    expect(readScenarioList({ scenarios: [{ ...saved, revision: undefined }] })).toBeNull()
    expect(scenarioStartBody(saved, { count: '1.5' }, { robot: 'robot:a', gripper: 'gripper:g' }, 'mock',
      { source: 'sensor:unrelated', force: 20, max_close_delta: 32 })).toEqual({ action: 'start', scenario_id: 'user-scenario-1',
      context: 'mock', devices: { robot: 'robot:a', gripper: 'gripper:g' } })
    expect(() => scenarioStartBody(saved, {}, {}, 'mock')).toThrow('장비 출처')
    expect(() => scenarioStartBody(saved, {}, { robot: 'robot:a', gripper: 'gripper:g' }, 'live')).toThrow('실행 문맥')
  })
})
