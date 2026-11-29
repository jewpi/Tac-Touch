import { describe, expect, it } from 'vitest'
import { correctionInput, createScenarioListTracker, matchesScenarioDeletion, readScenarioDraft, savedScenarioCorrection, scenarioDeleteBody,
  scenarioFileBody, scenarioLabel, scenarioSaveBody, withSavedScenario, SCENARIO_FILE_LIMIT, type ScenarioDraft } from './scenarioLibrary'
import type { ScenarioSpec } from './scenarios'

const draft: ScenarioDraft = { template_id: 'pick-place-1cycle-v1', file_name: 'pick_place_1cycle.py', source_kind: 'reviewed_original',
  args: { grasp_position: 355, initial_force: 20, open_position: 1000 }, correction: { policy: 'hold_motion', force: 100,
    max_close_delta: 32, settings: { min_grip_position: 300, slip_trigger_score: .2, slip_release_score: .2,
      slip_confirm_sample_count: 3, feedback_cooldown_sec: 1.5, enable_position_relaxation: false } } }
const saved: ScenarioSpec = { scenario_id: 'user-scenario-2', display_name: '상자 운반', saved: true, revision: 2,
  file_name: draft.file_name, template_id: draft.template_id, args: draft.args, correction: draft.correction,
  version: '1', args_schema: { grasp_position: { type: 'integer', min: 300, max: 999 }, initial_force: { type: 'integer', min: 20, max: 100 } },
  contexts: ['mock'], required_roles: ['robot', 'gripper'], phases: ['PICK', 'PLACE'], listed: true }

describe('managed scenario file registration', () => {
  it('preserves original force, closing bounds and other policy settings while editing the threshold', () => {
    expect(readScenarioDraft({ draft })).toEqual(draft)
    const input = correctionInput(draft.correction)
    expect(input).toEqual({ source: '', force: 100, maximum: 32, minimum: 300, threshold: .2, confirmations: 3 })
    const correction = savedScenarioCorrection(draft.correction, { ...input, threshold: .35 })
    expect(correction).toMatchObject({ force: 100, max_close_delta: 32, settings: { min_grip_position: 300,
      slip_trigger_score: .35, slip_release_score: .35, position_relax_score_threshold: .35,
      feedback_cooldown_sec: 1.5, enable_position_relaxation: false } })
    expect(draft.correction.settings?.slip_trigger_score).toBe(.2)
  })
  it('saves a file snapshot and blank automatic name, then updates by revision without rereading its path', () => {
    const file = scenarioFileBody(draft.file_name, 'SCENARIO = {"format": "tactile-managed-scenario-v1"}')
    const fresh = scenarioSaveBody(draft, '  ', correctionInput(draft.correction), file)
    expect(fresh).toMatchObject({ action: 'save', ...file, display_name: '' })
    expect(fresh.scenario_id).toBeUndefined()
    const update = scenarioSaveBody(draft, '  새 이름  ', correctionInput(draft.correction), undefined, saved)
    expect(update).toMatchObject({ scenario_id: saved.scenario_id, expected_revision: 2, display_name: '새 이름' })
    expect(update.content).toBeUndefined()
    expect(update.file_name).toBeUndefined()
    expect(scenarioLabel(saved)).toBe('상자 운반 · pick_place_1cycle.py')
  })
  it('edits only the changed grasp arguments on the existing scenario without replacing its correction or file', () => {
    const edited: ScenarioDraft = { ...draft, args: { ...draft.args, grasp_position: 368, open_position: 980, require_home: true } }
    const body = scenarioSaveBody(edited, saved.display_name!, correctionInput(draft.correction), undefined, saved)
    expect(body).toEqual({ action: 'save', scenario_id: saved.scenario_id, expected_revision: 2,
      display_name: saved.display_name, args: { grasp_position: 368 } })
    edited.args = { ...edited.args, initial_force: 30 }
    expect(scenarioSaveBody(edited, saved.display_name!, correctionInput(draft.correction), undefined, saved).args)
      .toEqual({ grasp_position: 368, initial_force: 30 })
    expect(saved.args).toMatchObject({ grasp_position: 355, initial_force: 20, open_position: 1000 })
  })
  it('validates edited grasp values against the selected template and its opening position', () => {
    const update = (args: Record<string, number>) => scenarioSaveBody({ ...draft, args: { ...draft.args, ...args } },
      saved.display_name!, correctionInput(draft.correction), undefined, saved)
    expect(() => update({ grasp_position: 299 })).toThrow('범위')
    expect(() => update({ initial_force: 21.5 })).toThrow('범위')
    expect(() => update({ grasp_position: 450, open_position: 450 })).toThrow('열림 위치')
    const hold = { ...saved, template_id: 'hold-arm-v1', args_schema: { ...saved.args_schema, grasp_position: { type: 'integer', min: 50, max: 999 } as const } }
    expect(scenarioSaveBody({ ...draft, template_id: hold.template_id, args: { ...draft.args, grasp_position: 299 } },
      '실린더', correctionInput(draft.correction), undefined, hold).args).toEqual({ grasp_position: 299 })
  })
  it('checks UTF-8 bytes, extension and basename before transmitting any uploaded source', () => {
    expect(() => scenarioFileBody('scenario.py', '가'.repeat(Math.ceil(SCENARIO_FILE_LIMIT / 3)))).toThrow('128 KiB')
    expect(() => scenarioFileBody('../hold.py', 'x')).toThrow('Python')
    expect(() => scenarioFileBody('hold.txt', 'x')).toThrow('Python')
    expect(() => scenarioFileBody('hold.py', ' \n')).toThrow('비어')
    expect(scenarioFileBody('내 시나리오.PY', '# Python configuration')).toEqual({ file_name: '내 시나리오.PY', content: '# Python configuration' })
  })
  it('refuses invalid correction settings and unrecognized backend draft shapes', () => {
    const input = correctionInput(draft.correction)
    for (const invalid of [{ force: 101 }, { maximum: 0 }, { minimum: -1 }, { threshold: 0 }, { threshold: 1 },
      { threshold: NaN }, { confirmations: 0 }, { confirmations: 1.5 }, { source: 'gripper:wrong' }]) {
      expect(() => savedScenarioCorrection(draft.correction, { ...input, ...invalid })).toThrow()
    }
    expect(readScenarioDraft({ ...draft, template_id: 'arbitrary-script' })).toBeNull()
    expect(readScenarioDraft({ ...draft, correction: { force: NaN } })).toBeNull()
    expect(readScenarioDraft({ ...draft, correction: { settings: { nested: {} } } })).toBeNull()
    expect(() => scenarioSaveBody(draft, 'x'.repeat(101), input, { file_name: 'hold.py', content: 'x' })).toThrow('100자')
    expect(() => scenarioSaveBody(draft, 'name', input)).toThrow('파일')
  })
  it('saves CSV bounded-step profiles without adding or validating hidden Motion settings', () => {
    const correction = savedScenarioCorrection({ source: 'sensor:previous', policy: 'bounded_step', force: 50, max_close_delta: 4 },
      { source: '', force: 50, maximum: 0, minimum: -1, threshold: NaN, confirmations: 0 })
    expect(correction).toEqual({ policy: 'bounded_step', force: 50, max_close_delta: 0 })
    expect(correction.settings).toBeUndefined()
    expect(correction.source).toBeUndefined()
  })
  it('keeps return-home files and saved profiles free of correction settings', () => {
    const home: ScenarioDraft = { template_id: 'return-home-v1', file_name: 'return_home.py',
      source_kind: 'managed', args: {}, correction: {} }
    expect(readScenarioDraft({ draft: home })).toEqual(home)
    expect(readScenarioDraft({ ...home, args: { force: 20 } })).toBeNull()
    expect(readScenarioDraft({ ...home, args: { home_joints: [90, 0, 90, 0, -90, 0] } })).toBeNull()
    expect(readScenarioDraft({ ...home, correction: { force: 20 } })).toBeNull()
    const hidden = { source: 'invalid', force: NaN, maximum: -1, minimum: -1, threshold: 0, confirmations: 0 }
    const file = scenarioFileBody(home.file_name, 'SCENARIO = {"template_id": "return-home-v1"}')
    expect(scenarioSaveBody(home, '초기 위치 복귀', hidden, file)).toEqual({ action: 'save', ...file,
      display_name: '초기 위치 복귀', correction: {} })
    const savedHome: ScenarioSpec = { ...saved, ...home, required_roles: ['robot'] }
    expect(scenarioSaveBody(home, '복귀', correctionInput(home.correction), undefined, savedHome)).toEqual({
      action: 'save', scenario_id: savedHome.scenario_id, expected_revision: savedHome.revision,
      display_name: '복귀', correction: {} })
  })
  it('keeps custom home joints in the imported file, without allowing a manual argument patch', () => {
    const homeJoints = '36, 6, 146, -62, -88, -9'
    const home: ScenarioDraft = { template_id: 'return-home-v1', file_name: 'custom_home.py',
      source_kind: 'managed_config', args: { home_joints: homeJoints }, correction: {} }
    const file = scenarioFileBody(home.file_name, `SCENARIO = {"template_id": "return-home-v1", "args": {"home_joints": "${homeJoints}"}}`)
    expect(readScenarioDraft({ draft: home })).toEqual(home)
    expect(scenarioSaveBody(home, '새 홈 복귀', correctionInput(home.correction), file)).toEqual({
      action: 'save', ...file, display_name: '새 홈 복귀', correction: {} })
    const savedHome: ScenarioSpec = { ...saved, ...home }
    expect(scenarioSaveBody(home, '새 이름', correctionInput(home.correction), undefined, savedHome)).toEqual({
      action: 'save', scenario_id: savedHome.scenario_id, expected_revision: savedHome.revision,
      display_name: '새 이름', correction: {} })
  })
  it('makes an acknowledged import selectable before list refresh and keeps newer edits against delayed lists', () => {
    const beforeImport: ScenarioSpec[] = []
    expect(withSavedScenario(beforeImport, saved).find((entry) => entry.scenario_id === saved.scenario_id)).toEqual(saved)
    expect(beforeImport).toEqual([])
    const delayed = { ...saved, revision: 1, display_name: 'old name' }
    expect(withSavedScenario([delayed], saved)).toEqual([saved])
    expect(withSavedScenario([saved], delayed)).toEqual([saved])
    const secondImport = { ...saved, scenario_id: 'user-scenario-3', display_name: '같은 파일의 다른 설정' }
    expect(withSavedScenario([saved], secondImport)).toEqual([saved, secondImport])
  })
  it('sends a revision-checked deletion for a registered scenario and rejects a mismatched acknowledgement', () => {
    expect(scenarioDeleteBody(saved)).toEqual({ action: 'delete', scenario_id: saved.scenario_id, expected_revision: 2 })
    expect(() => scenarioDeleteBody({ ...saved, saved: false, scenario_id: 'return-home-v1' })).toThrow('저장된 시나리오')
    expect(matchesScenarioDeletion({ scenario_id: saved.scenario_id, revision: 2 }, saved)).toBe(true)
    expect(matchesScenarioDeletion({ scenario_id: saved.scenario_id, revision: 1 }, saved)).toBe(false)
    expect(matchesScenarioDeletion({ scenario_id: 'user-scenario-10', revision: 2 }, saved)).toBe(false)
  })
  it('does not let a stale list response reinsert an acknowledged deletion', () => {
    const lists = createScenarioListTracker()
    const beforeDeletion = lists.start()
    lists.invalidate()
    const afterDeletion = lists.start()
    expect(lists.accept(beforeDeletion)).toBe(false)
    expect(lists.accept(afterDeletion)).toBe(true)

    const overlapping = lists.start()
    const latest = lists.start()
    expect(lists.accept(latest)).toBe(true)
    expect(lists.accept(overlapping)).toBe(false)
    expect(lists.accept(latest)).toBe(false)
  })
})
