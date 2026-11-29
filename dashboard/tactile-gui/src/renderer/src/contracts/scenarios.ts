import type { ExecutionContext } from './protocol'

export interface ScenarioArgument { type: 'integer' | 'number' | 'boolean' | 'string'; required?: boolean; min?: number; max?: number }
export interface ScenarioCorrection { source?: string; policy?: 'bounded_step' | 'hold_motion'; force?: number; max_close_delta?: number; settings?: Record<string, number | boolean | string> }
export interface ScenarioSpec {
  scenario_id: string; version: string; args_schema: Record<string, ScenarioArgument>
  required_roles: string[]; contexts: ExecutionContext[]; phases: string[]; listed: boolean
  saved?: boolean; display_name?: string; file_name?: string; template_id?: string; revision?: number
  args?: Record<string, unknown>; correction?: ScenarioCorrection
}
export interface ScenarioRunFailure { phase: string | null; code: string; detail: string }
export interface ScenarioRun {
  run_id: string; scenario_id: string; state: 'starting' | 'ready' | 'running' | 'stopping' | 'succeeded' | 'cancelled' | 'failed' | 'attention_required'
  phase?: string | null; context?: ExecutionContext; resources?: Record<string, string>; devices?: Record<string, string>
  stop_cause?: string | null; stop_evidence?: Record<string, unknown> | null; arm_evidence?: Record<string, unknown> | null
  failure?: ScenarioRunFailure | null; grasp_lost?: boolean; sensor_wait?: boolean; start_permitted?: boolean
  hold_seconds?: number | null; hold_remaining_seconds?: number | null
  recovered?: boolean; recovered_by?: string | null
  display_name?: string | null; saved_id?: string | null
}
export const isReturnHomeScenario = (spec: ScenarioSpec | undefined): boolean =>
  (spec?.template_id ?? spec?.scenario_id) === 'return-home-v1'

export const returnHomeJoints = (args: ScenarioSpec['args']): string =>
  typeof args?.home_joints === 'string' ? args.home_joints : '90, 0, 90, 0, -90, 0'

export const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
const strings = (v: unknown): v is string[] => Array.isArray(v) && v.every((s) => typeof s === 'string' && !!s)
const contexts = ['live', 'replay', 'mock']
export function isScenarioCorrection(value: unknown): value is ScenarioCorrection {
  return object(value) && (value.source === undefined || typeof value.source === 'string' && /^sensor:[A-Za-z0-9_-]{1,64}$/.test(value.source)) &&
    (value.policy === undefined || ['hold_motion', 'bounded_step'].includes(String(value.policy))) &&
    (value.force === undefined || typeof value.force === 'number' && Number.isInteger(value.force) && value.force >= 0 && value.force <= 100) &&
    (value.max_close_delta === undefined || typeof value.max_close_delta === 'number' && Number.isInteger(value.max_close_delta) && value.max_close_delta >= 0 && value.max_close_delta <= 1000) &&
    (value.settings === undefined || object(value.settings) && Object.values(value.settings).every((v) =>
      typeof v === 'boolean' || typeof v === 'string' || typeof v === 'number' && Number.isFinite(v)))
}
export function readScenarioList(value: unknown): ScenarioSpec[] | null {
  if (!object(value) || !Array.isArray(value.scenarios)) return null
  const valid = value.scenarios.every((s) => object(s) && typeof s.scenario_id === 'string' && typeof s.version === 'string' &&
    typeof s.listed === 'boolean' && strings(s.required_roles) && strings(s.phases) && strings(s.contexts) && s.contexts.length > 0 &&
    s.contexts.every((c) => contexts.includes(c)) && object(s.args_schema) && Object.values(s.args_schema).every((a) => object(a) &&
      ['integer', 'number', 'boolean', 'string'].includes(String(a.type)) && (a.required === undefined || typeof a.required === 'boolean') &&
      [a.min, a.max].every((b) => b === undefined || typeof b === 'number' && Number.isFinite(b))) &&
    (s.saved === undefined || typeof s.saved === 'boolean') &&
    [s.display_name, s.file_name, s.template_id].every((v) => v === undefined || typeof v === 'string') &&
    (s.revision === undefined || Number.isSafeInteger(s.revision) && Number(s.revision) >= 1) &&
    (s.saved !== true || typeof s.display_name === 'string' && !!s.display_name && typeof s.file_name === 'string' && !!s.file_name &&
      typeof s.template_id === 'string' && !!s.template_id && Number.isSafeInteger(s.revision) && object(s.args) && isScenarioCorrection(s.correction)))
  return valid ? value.scenarios as ScenarioSpec[] : null
}
export function readScenarioRuns(value: unknown): ScenarioRun[] | null {
  if (!object(value) || !Array.isArray(value.runs) || typeof value.launcher_alive !== 'boolean') return null
  return value.runs.every((r) => object(r) && typeof r.run_id === 'string' && typeof r.scenario_id === 'string' &&
    ['starting', 'ready', 'running', 'stopping', 'succeeded', 'cancelled', 'failed', 'attention_required'].includes(String(r.state)) &&
    (r.phase === undefined || r.phase === null || typeof r.phase === 'string') &&
    (r.resources === undefined || object(r.resources) && Object.values(r.resources).every((s) => typeof s === 'string')) &&
    (r.devices === undefined || object(r.devices) && Object.values(r.devices).every((s) => typeof s === 'string')) &&
    (r.context === undefined || contexts.includes(String(r.context))) &&
    (r.recovered === undefined || typeof r.recovered === 'boolean') &&
    [r.display_name, r.saved_id].every((value) => value === undefined || value === null || typeof value === 'string') &&
    (r.recovered_by === undefined || r.recovered_by === null || typeof r.recovered_by === 'string') &&
    [r.grasp_lost, r.sensor_wait, r.start_permitted].every((value) => value === undefined || typeof value === 'boolean') &&
    (r.hold_seconds == null || typeof r.hold_seconds === 'number' && Number.isFinite(r.hold_seconds) && r.hold_seconds > 0) &&
    (r.hold_remaining_seconds == null || typeof r.hold_remaining_seconds === 'number' &&
      Number.isSafeInteger(r.hold_remaining_seconds) && r.hold_remaining_seconds >= 0) &&
    (r.failure == null || object(r.failure) && typeof r.failure.code === 'string' && typeof r.failure.detail === 'string' &&
      (r.failure.phase === null || typeof r.failure.phase === 'string')) &&
    (r.stop_cause === undefined || r.stop_cause === null || typeof r.stop_cause === 'string')) ? value.runs as ScenarioRun[] : null
}
/** Called only when choosing a scenario, so background snapshots preserve edited device roles. */
export function initialScenarioSelection(spec: ScenarioSpec | undefined, snapshot: unknown, gripper: string, homeGrippers: readonly string[] = []): { context: ExecutionContext; devices: Record<string, string> } {
  const state = object(snapshot) ? snapshot : undefined
  const context = spec?.contexts.find((item) => item === state?.mode) ?? spec?.contexts[0] ?? 'mock'
  const devices: Record<string, string> = {}
  const selectedGripper = isReturnHomeScenario(spec) ? (homeGrippers.length === 1 ? homeGrippers[0] : '') : gripper
  if (spec?.required_roles.includes('gripper') && selectedGripper) {
    devices.gripper = selectedGripper.startsWith('gripper:') ? selectedGripper : `gripper:${selectedGripper}`
  }
  const mechanisms = object(state?.workspace) && Array.isArray(state.workspace.mechanisms) ? state.workspace.mechanisms : []
  const arms = mechanisms.filter((item) => object(item) && [item.model, item.modelId].some((model) =>
    typeof model === 'string' && model.replace(/\s+/g, '').toLowerCase() === 'nova2'))
  if (spec?.required_roles.includes('robot') && arms.length === 1) {
    const arm = arms[0] as Record<string, unknown>
    const key = [arm.name, arm.id].find((value): value is string => typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value))
    if (key) devices.robot = `robot:${key}`
  }
  return { context, devices }
}

export function scenarioStartBody(spec: ScenarioSpec, input: Record<string, string>, devices: Record<string, string>, context: string, correction?: ScenarioCorrection): Record<string, unknown> {
  if (!spec.contexts.includes(context as ExecutionContext)) throw new Error('실행 문맥을 선택하세요')
  const assigned = Object.fromEntries(spec.required_roles.map((role) => [role, (devices[role] ?? '').trim()]))
  if (Object.values(assigned).some((id) => !id) || new Set(Object.values(assigned)).size !== spec.required_roles.length) throw new Error('역할마다 서로 다른 장비 출처를 선택하세요')
  // Saved profiles are resolved by the backend. Manual controls must not overwrite their stored configuration.
  if (spec.saved) return { action: 'start', scenario_id: spec.scenario_id, context, devices: assigned }
  if (isReturnHomeScenario(spec)) return { action: 'start', scenario_id: spec.scenario_id, args: {}, context, devices: assigned }
  const args: Record<string, unknown> = {}
  for (const [name, rule] of Object.entries(spec.args_schema)) {
    const raw = input[name] ?? ''
    if (raw === '') { if (rule.required) throw new Error(`${name}: 필수 인자입니다`); continue }
    const value = rule.type === 'string' ? raw : rule.type === 'boolean' ? raw === 'true' : Number(raw)
    if (rule.type === 'boolean' && !['true', 'false'].includes(raw)) throw new Error(`${name}: 참/거짓을 선택하세요`)
    if (typeof value === 'number' && (!Number.isFinite(value) || (rule.type === 'integer' && !Number.isSafeInteger(value)) ||
      rule.min !== undefined && value < rule.min || rule.max !== undefined && value > rule.max)) throw new Error(`${name}: 허용 범위를 확인하세요`)
    args[name] = value
  }
  const appliedCorrection = spec.required_roles.includes('gripper') ? correction : undefined
  if (appliedCorrection && !isScenarioCorrection(appliedCorrection)) {
    throw new Error('시나리오에 적용할 백엔드 보정 설정을 확인하세요')
  }
  return { action: 'start', scenario_id: spec.scenario_id, args, context, devices: assigned, ...(appliedCorrection ? { correction: appliedCorrection } : {}) }
}

/** An explicit confirmation applies only to simulated equipment; real stop evidence is never fabricated. */
export function scenarioRecoveryBody(run: ScenarioRun, devices: Record<string, { generation: number }>, confirmed: boolean): Record<string, unknown> {
  if (!confirmed || run.context !== 'mock' || run.state !== 'attention_required') throw new Error('확인 대기 중인 모의 실행만 명시적으로 해제할 수 있습니다')
  const expected: Record<string, number> = {}
  const grippers = run.devices !== undefined ? (run.devices.gripper ? [run.devices.gripper] : [])
    : Object.keys(run.resources ?? {}).filter((key) => key.startsWith('gripper:'))
  for (const source of grippers) {
    const device = devices[source] ?? devices[source.slice('gripper:'.length)]
    if (!device || !Number.isSafeInteger(device.generation) || device.generation < 0) throw new Error('그리퍼의 최신 세대를 조회한 뒤 다시 확인하세요')
    expected[source] = device.generation
  }
  return { action: 'recover', run_id: run.run_id, expected_generations: expected, confirmation: 'mock_equipment_stopped' }
}
