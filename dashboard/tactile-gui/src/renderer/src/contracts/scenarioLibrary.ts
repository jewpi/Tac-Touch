import { isScenarioCorrection, object, type ScenarioCorrection, type ScenarioSpec } from './scenarios'

export const SCENARIO_FILE_LIMIT = 131072
export interface ScenarioDraft {
  template_id: string; file_name: string; args: Record<string, unknown>; correction: ScenarioCorrection
  source_kind: string; warnings?: string[]
}
export interface ScenarioCorrectionInput {
  source: string; force: number; maximum: number; minimum: number; threshold: number; confirmations: number
}
export const SCENARIO_GRASP_FIELDS = [
  { key: 'grasp_position', label: '파지 위치 (장치 단위)' },
  { key: 'initial_force', label: '초기 파지 힘 (%)' },
] as const

export function readScenarioDraft(value: unknown): ScenarioDraft | null {
  const draft = object(value) && object(value.draft) ? value.draft : value
  if (!object(draft) || !['hold-arm-v1', 'pick-place-1cycle-v1', 'return-home-v1'].includes(String(draft.template_id)) ||
    typeof draft.file_name !== 'string' || !draft.file_name || !object(draft.args) || !object(draft.correction) ||
    typeof draft.source_kind !== 'string' ||
    (draft.warnings !== undefined && (!Array.isArray(draft.warnings) || !draft.warnings.every((v) => typeof v === 'string')))) return null
  if (!isScenarioCorrection(draft.correction)) return null
  if (draft.template_id === 'return-home-v1' && (Object.keys(draft.correction).length ||
    Object.entries(draft.args).some(([name, value]) => name !== 'home_joints' || typeof value !== 'string' || !value.trim()))) return null
  return draft as unknown as ScenarioDraft
}

export function scenarioFileBody(fileName: string, content: string): { file_name: string; content: string } {
  if (!/\.py$/i.test(fileName) || /[/\\\0]/.test(fileName)) throw new Error('Python 시나리오 파일(.py)을 선택하세요')
  if (!content.trim() || new TextEncoder().encode(content).length > SCENARIO_FILE_LIMIT) throw new Error('비어 있지 않은 128 KiB 이하의 파일을 선택하세요')
  return { file_name: fileName, content }
}

export function correctionInput(correction: ScenarioCorrection): ScenarioCorrectionInput {
  const settings = correction.settings ?? {}
  return { source: correction.source ?? '', force: correction.force ?? 100, maximum: correction.max_close_delta ?? 16,
    minimum: typeof settings.min_grip_position === 'number' ? settings.min_grip_position : 50,
    threshold: typeof settings.slip_trigger_score === 'number' ? settings.slip_trigger_score : .2,
    confirmations: typeof settings.slip_confirm_sample_count === 'number' ? settings.slip_confirm_sample_count : 3 }
}

export function savedScenarioCorrection(base: ScenarioCorrection, input: ScenarioCorrectionInput): ScenarioCorrection {
  const source = input.source.trim()
  const motion = base.policy !== 'bounded_step'
  if (source && !/^sensor:[A-Za-z0-9_-]{1,64}$/.test(source)) throw new Error('센서 출처를 확인하세요')
  if (!Number.isInteger(input.force) || input.force < 0 || input.force > 100 ||
    !Number.isInteger(input.maximum) || input.maximum < (motion ? 1 : 0) || input.maximum > 1000 || motion && (
    !Number.isInteger(input.minimum) || input.minimum < 0 || input.minimum > 1000 ||
    !Number.isFinite(input.threshold) || input.threshold <= 0 || input.threshold >= 1 ||
    !Number.isInteger(input.confirmations) || input.confirmations < 1 || input.confirmations > 100)) throw new Error('힘·보정량·최소 위치·임계값·확인 횟수의 범위를 확인하세요')
  const copied = { ...base }
  delete copied.source
  if (!motion) delete copied.settings
  const thresholdChanged = input.threshold !== correctionInput(base).threshold
  return { ...copied, ...(source ? { source } : {}), force: input.force, max_close_delta: input.maximum, ...(motion ? {
    settings: { ...base.settings, min_grip_position: input.minimum, position_feedback_max_close_delta: input.maximum,
      ...(thresholdChanged ? { slip_trigger_score: input.threshold, slip_release_score: input.threshold,
        position_relax_score_threshold: input.threshold } : {}),
      slip_confirm_sample_count: input.confirmations } } : {}) }
}

function scenarioRevision(spec: ScenarioSpec): { scenario_id: string; expected_revision: number } {
  if (!spec.saved || typeof spec.revision !== 'number' || !Number.isSafeInteger(spec.revision) || spec.revision < 1)
    throw new Error('저장된 시나리오를 새로 조회하세요')
  return { scenario_id: spec.scenario_id, expected_revision: spec.revision }
}

function graspChanges(draft: ScenarioDraft, saved: ScenarioSpec): Record<string, number> {
  const changes: Record<string, number> = {}
  if (draft.template_id !== 'hold-arm-v1' && draft.template_id !== 'pick-place-1cycle-v1') return changes
  for (const { key, label } of SCENARIO_GRASP_FIELDS) {
    const value = draft.args[key]
    if (value === saved.args?.[key]) continue
    const rule = saved.args_schema[key]
    if (typeof value !== 'number' || !Number.isSafeInteger(value) ||
      (rule?.min !== undefined && value < rule.min) || (rule?.max !== undefined && value > rule.max))
      throw new Error(`${label}의 입력 범위를 확인하세요`)
    changes[key] = value
  }
  if (changes.grasp_position !== undefined && typeof draft.args.open_position === 'number' &&
    changes.grasp_position >= draft.args.open_position) throw new Error('파지 위치는 열림 위치보다 작아야 합니다')
  return changes
}

export function scenarioSaveBody(draft: ScenarioDraft, displayName: string, input: ScenarioCorrectionInput,
  file?: { file_name: string; content: string }, saved?: ScenarioSpec): Record<string, unknown> {
  const name = displayName.trim()
  if (name.length > 100) throw new Error('표시 이름은 100자 이하로 입력하세요')
  if (!saved && !file) throw new Error('먼저 시나리오 파일을 불러오세요')
  const revision = saved && scenarioRevision(saved)
  const args = saved && !file ? graspChanges(draft, saved) : {}
  const original = correctionInput(draft.correction)
  const correctionChanged = (Object.keys(original) as Array<keyof ScenarioCorrectionInput>).some((key) => input[key] !== original[key])
  const correction = draft.template_id === 'return-home-v1' ? {} : !saved || file || correctionChanged
    ? savedScenarioCorrection(draft.correction, input) : undefined
  return { action: 'save', ...(file ?? {}), display_name: name,
    ...(correction === undefined ? {} : { correction }), ...revision, ...(Object.keys(args).length ? { args } : {}) }
}

export function scenarioDeleteBody(saved: ScenarioSpec): Record<string, unknown> {
  return { action: 'delete', ...scenarioRevision(saved) }
}

export function matchesScenarioDeletion(result: unknown, saved: ScenarioSpec): boolean {
  return object(result) && result.scenario_id === saved.scenario_id && result.revision === saved.revision
}

export function scenarioLabel(spec: ScenarioSpec): string {
  return spec.saved ? `${spec.display_name} · ${spec.file_name}` : `${spec.scenario_id} · ${spec.version}`
}

/** A save acknowledgement is newer than an in-flight list response. Keep it selectable until that list catches up. */
export function withSavedScenario(list: ScenarioSpec[], entry: ScenarioSpec): ScenarioSpec[] {
  const existing = list.find((item) => item.scenario_id === entry.scenario_id)
  if (!existing) return [...list, entry]
  if ((existing.revision ?? 0) > (entry.revision ?? 0)) return list
  return list.map((item) => item.scenario_id === entry.scenario_id ? entry : item)
}

/** A list read that started before a confirmed mutation can still arrive after it. */
export function createScenarioListTracker(): { start: () => number; invalidate: () => void; accept: (request: number) => boolean } {
  let issued = 0
  let applied = 0
  return {
    start: () => ++issued,
    invalidate: () => { applied = issued },
    accept(request) {
      if (request <= applied) return false
      applied = request
      return true
    },
  }
}
