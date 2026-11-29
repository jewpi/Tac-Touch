const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const isCount = (value) => Number.isSafeInteger(value) && value >= 0
const hasText = (value) => typeof value === 'string' && value.trim().length > 0
const SUMMARY_COUNTS = ['caseCount', 'prepared', 'executed', 'passed', 'failed', 'blocked', 'policyPendingRows', 'policyPendingAssertions']
const ASSERTION_COUNTS = ['passed', 'failed', 'skipped']

function requireValue(condition, path, message) {
  if (!condition) throw new Error(`${path}: ${message}`)
}

// Retain diagnostics without letting non-JSON values in extra metadata break a report.
function jsonSafe(value, ancestors = new Set()) {
  if (value === undefined) return null
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'number' || typeof value === 'bigint') return { type: typeof value, value: String(value) }
  if (typeof value !== 'object') return { type: typeof value }
  if (ancestors.has(value)) return { type: 'circular' }
  const next = new Set(ancestors).add(value)
  if (Array.isArray(value)) return value.map((item) => jsonSafe(item, next))
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, jsonSafe(item, next)]))
}

function countFields(value, keys, path) {
  requireValue(isRecord(value), path, 'expected an object')
  for (const key of keys) requireValue(isCount(value[key]), `${path}.${key}`, 'expected a nonnegative safe integer')
}

function validatePreparation(result) {
  requireValue(isRecord(result), 'result', 'expected an object')
  requireValue(result.schemaVersion === 1 && result.scope === 'sensor-regression-preparation', 'result', 'unsupported preparation schema')
  requireValue(result.productCoreInvoked === false, 'result.productCoreInvoked', 'only the existing preparation boundary is supported')
  requireValue(isCount(result.exitCode) && result.exitCode <= 255, 'result.exitCode', 'expected an exit code from 0 to 255')
  if (result.status === 'error') {
    requireValue(isRecord(result.error) && result.error.code === 'preparation_error' && hasText(result.error.message), 'result.error', 'expected preparation_error with a message')
    return
  }
  requireValue(['prepare', 'run'].includes(result.mode), 'result.mode', 'expected prepare or run')
  const status = result.mode === 'prepare' ? 'prepared' : 'blocked'
  requireValue(result.status === undefined || result.status === status, 'result.status', 'unsupported preparation status')
  requireValue(isRecord(result.target) && result.target.status === 'unavailable', 'result.target', 'expected unavailable product target')
  requireValue(result.target.version == null || hasText(result.target.version), 'result.target.version', 'expected a version string or missing version')
  requireValue(Array.isArray(result.fixtures) && Array.isArray(result.cases), 'result', 'fixtures and cases must be arrays')
  countFields(result.summary, SUMMARY_COUNTS, 'result.summary')
  const fixtureMap = new Map()
  for (const [index, fixture] of result.fixtures.entries()) {
    const path = `result.fixtures[${index}]`
    requireValue(isRecord(fixture) && hasText(fixture.id) && !fixtureMap.has(fixture.id), path, 'expected a unique fixture ID')
    requireValue(isCount(fixture.channelCount) && fixture.channelCount >= 1 && fixture.channelCount <= 8, `${path}.channelCount`, 'expected 1 to 8 channels')
    requireValue(isRecord(fixture.input) && ['csv', 'config', 'expected'].every((key) => hasText(fixture.input[key])), `${path}.input`, 'expected input, config and expected paths')
    countFields(fixture.expectationCounts, ['frame', 'ignored', 'info', 'policy_pending'], `${path}.expectationCounts`)
    fixtureMap.set(fixture.id, fixture)
  }
  const ids = new Set()
  for (const [index, item] of result.cases.entries()) {
    const path = `result.cases[${index}]`
    requireValue(isRecord(item) && hasText(item.caseId) && !ids.has(item.caseId), path, 'expected a unique case ID')
    requireValue(fixtureMap.has(item.fixtureId), `${path}.fixtureId`, 'unknown fixture')
    requireValue(isRecord(item.scenario) && hasText(item.scenario.id), `${path}.scenario`, 'expected a scenario ID')
    requireValue(item.status === status, `${path}.status`, `expected ${status}`)
    requireValue(hasText(item.reason), `${path}.reason`, 'expected a reason')
    ids.add(item.caseId)
  }
  const expectedCounts = {
    caseCount: result.cases.length,
    prepared: status === 'prepared' ? result.cases.length : 0,
    executed: 0, passed: 0, failed: 0,
    blocked: status === 'blocked' ? result.cases.length : 0,
    policyPendingRows: result.fixtures.reduce((sum, item) => sum + item.expectationCounts.policy_pending, 0),
    policyPendingAssertions: result.cases.reduce((sum, item) => sum + fixtureMap.get(item.fixtureId).expectationCounts.policy_pending, 0)
  }
  for (const key of SUMMARY_COUNTS) requireValue(result.summary[key] === expectedCounts[key], `result.summary.${key}`, 'summary does not match the preparation cases/fixtures')
  if (result.summary.skipped !== undefined) requireValue(result.summary.skipped === 0, 'result.summary.skipped', 'unexecuted preparation cases cannot supply product skips')
}

function validateComparison(comparison, path) {
  requireValue(isRecord(comparison) && ['passed', 'failed'].includes(comparison.status), path, 'expected passed or failed comparison')
  requireValue(Array.isArray(comparison.assertions), `${path}.assertions`, 'expected an array')
  countFields(comparison.summary, ASSERTION_COUNTS, `${path}.summary`)
  const counts = { passed: 0, failed: 0, skipped: 0 }
  for (const [index, entry] of comparison.assertions.entries()) {
    const at = `${path}.assertions[${index}]`
    requireValue(isRecord(entry) && ['pass', 'fail', 'skip'].includes(entry.status) && hasText(entry.id) && hasText(entry.path), at, 'invalid assertion status, ID or path')
    requireValue(entry.channelId === undefined || (isCount(entry.channelId) && entry.channelId <= 7), `${at}.channelId`, 'expected an optional channel ID from 0 to 7')
    if (entry.status !== 'pass') requireValue(hasText(entry.reason), `${at}.reason`, 'failed/skipped assertions need a reason')
    if (entry.status !== 'skip') requireValue(Object.hasOwn(entry, 'expected') && Object.hasOwn(entry, 'actual'), at, 'pass/fail assertions need expected and actual observations')
    counts[{ pass: 'passed', fail: 'failed', skip: 'skipped' }[entry.status]]++
  }
  for (const key of ASSERTION_COUNTS) requireValue(comparison.summary[key] === counts[key], `${path}.summary.${key}`, 'summary does not match the assertions')
  // The predecessor defines a passed comparison as no failed assertions; skips stay visible.
  requireValue(comparison.status === (counts.failed ? 'failed' : 'passed'), `${path}.status`, 'status contradicts the supplied assertion summary')
}

function comparisonReport(result, examples) {
  const report = {
    provenance: 'synthetic', productCoreInvoked: false,
    availability: examples === undefined ? 'not_provided' : 'provided',
    summary: { caseCount: 0, passed: 0, failed: 0, assertions: { passed: 0, failed: 0, skipped: 0 } }, cases: []
  }
  if (examples === undefined) return report
  requireValue(isRecord(examples) && examples.schemaVersion === 1 && examples.scope === 'sensor-regression-comparison-examples' && examples.productCoreInvoked === false, 'comparisonExamples', 'unsupported synthetic comparison schema')
  requireValue(Array.isArray(examples.cases), 'comparisonExamples.cases', 'expected an array')
  const fixtures = new Map((result.fixtures ?? []).map((item) => [item.id, item]))
  const cases = new Map((result.cases ?? []).map((item) => [item.caseId, item]))
  for (const [index, example] of examples.cases.entries()) {
    const path = `comparisonExamples.cases[${index}]`
    requireValue(isRecord(example), path, 'expected an object')
    const original = cases.get(example.caseId)
    requireValue(original && original.fixtureId === example.fixtureId, path, 'case/fixture does not identify an existing preparation case')
    const fixture = fixtures.get(example.fixtureId)
    requireValue(example.source === undefined || hasText(example.source), `${path}.source`, 'expected a nonempty source when provided')
    requireValue(example.lineNumber === undefined || (isCount(example.lineNumber) && example.lineNumber > 0), `${path}.lineNumber`, 'expected an optional 1-based row number')
    if (example.columns !== undefined) {
      requireValue(isRecord(example.columns), `${path}.columns`, 'expected a path-to-column object')
      for (const [field, column] of Object.entries(example.columns)) requireValue(hasText(field) && isCount(column) && column > 0, `${path}.columns`, 'expected positive 1-based columns')
    }
    validateComparison(example.comparison, `${path}.comparison`)
    const comparison = jsonSafe(example.comparison)
    const details = comparison.assertions.filter((entry) => entry.status !== 'pass').map((entry) => ({
      ...entry, expected: entry.expected ?? null, actual: entry.actual ?? null,
      channelId: entry.channelId ?? null, column: example.columns?.[entry.path] ?? null,
      missingReasons: {
        source: example.source === undefined ? 'comparison_source_not_provided' : null,
        lineNumber: example.lineNumber === undefined ? 'comparison_line_not_provided' : null,
        column: example.columns?.[entry.path] === undefined ? 'comparison_column_not_provided' : null,
        channelId: entry.channelId === undefined ? 'assertion_expected_channel_not_provided' : null,
        expected: Object.hasOwn(entry, 'expected') ? null : 'assertion_expected_observation_not_provided',
        actual: Object.hasOwn(entry, 'actual') ? null : 'assertion_actual_observation_not_provided'
      }
    }))
    report.cases.push({
      caseId: example.caseId, fixtureId: example.fixtureId, scenarioId: original.scenario.id,
      channelCount: fixture.channelCount, input: jsonSafe(fixture.input),
      source: example.source ?? null, lineNumber: example.lineNumber ?? null,
      missingReasons: {
        source: example.source === undefined ? 'comparison_source_not_provided' : null,
        lineNumber: example.lineNumber === undefined ? 'comparison_line_not_provided' : null
      }, comparison, details
    })
    report.summary.caseCount++
    report.summary[comparison.status]++
    for (const key of ASSERTION_COUNTS) report.summary.assertions[key] += comparison.summary[key]
  }
  return report
}

/** Report the predecessor's preparation and explicit synthetic comparisons without running a product. */
export function buildRegressionReport(result, { comparisonExamples } = {}) {
  validatePreparation(result)
  const error = result.status === 'error'
  const report = {
    schemaVersion: 1, scope: 'sensor-regression-report',
    status: error ? 'error' : result.mode === 'prepare' ? 'prepared' : 'blocked',
    mode: result.mode ?? null, productCoreInvoked: false,
    target: error ? { kind: null, status: null, version: null } : { ...jsonSafe(result.target), version: result.target.version ?? null },
    summary: error ? null : { ...jsonSafe(result.summary), inputCount: result.fixtures.length, skipped: result.summary.skipped ?? null },
    scenarioInput: jsonSafe(result.scenarioInput), fixtures: jsonSafe(result.fixtures ?? []), cases: jsonSafe(result.cases ?? []),
    comparisonExamples: comparisonReport(result, comparisonExamples),
    missingReasons: {
      targetVersion: result.target?.version == null ? 'target_version_not_provided' : null,
      productSkipped: result.summary?.skipped === undefined ? 'product_skip_count_not_provided' : null,
      target: error ? 'target_metadata_unavailable_after_preparation_error' : null
    },
    exitCode: result.exitCode
  }
  if (error) report.error = jsonSafe(result.error)
  return report
}

// Escape terminal controls and line separators in untrusted paths, reasons and observations.
function text(value) {
  return String(value).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`)
}
const show = (value, reason = 'not_provided') => value === null || value === undefined ? `미제공 (${reason})` : text(value)
const observation = (value) => text(JSON.stringify(value))
const detailObservation = (detail, key) => detail.missingReasons[key] ? show(null, detail.missingReasons[key]) : observation(detail[key])

/** Format a buildRegressionReport result for people; product and assertion counts remain separate. */
export function formatRegressionReport(report) {
  const lines = [
    '센서 회귀시험 결과 보고서',
    `상태: ${text(report.status)} / 모드: ${show(report.mode)} / 종료 코드: ${report.exitCode}`,
    '제품 코어 호출: 없음 (productCoreInvoked: false)',
    `대상: ${show(report.target.kind)} / 상태: ${show(report.target.status, report.missingReasons.target)} / 버전: ${show(report.target.version, report.missingReasons.targetVersion)}`
  ]
  if (report.error) lines.push(`준비 오류: ${text(report.error.code)} / ${text(report.error.message)}`)
  if (report.target.reason) lines.push(`제품 실행 불가 사유: ${text(report.target.reason)}`)
  if (report.summary) {
    const summary = report.summary
    lines.push(
      `제품 사례: 입력 ${summary.inputCount}개 / 사례 ${summary.caseCount}개 / 실행 ${summary.executed} / 통과 ${summary.passed} / 실패 ${summary.failed} / 건너뜀 ${show(summary.skipped, report.missingReasons.productSkipped)}`,
      `준비 ${summary.prepared} / 차단 ${summary.blocked}`,
      `정책 보류: 고유 입력 행 ${summary.policyPendingRows} / 시나리오 반복 기대 판정 ${summary.policyPendingAssertions} (제품 사례·비교 항목 집계와 별도)`,
      `전송 시나리오 근거: ${show(report.scenarioInput?.path)}`,
      '', '입력·전송 시나리오'
    )
    for (const fixture of report.fixtures) {
      const fixtureCases = report.cases.filter((item) => item.fixtureId === fixture.id)
      lines.push(
        `- ${text(fixture.id)} / ${fixture.channelCount}채널 / ${fixtureCases.length}사례`,
        `  입력: ${text(fixture.input.csv)} / 설정: ${text(fixture.input.config)} / 기대·근거: ${text(fixture.input.expected)}`,
        `  시나리오: ${fixtureCases.map((item) => text(item.scenario.id)).join(', ')}`,
        `  상태·사유: ${[...new Set(fixtureCases.map((item) => `${text(item.status)} / ${text(item.reason)}`))].join(', ')}`
      )
    }
  }
  const examples = report.comparisonExamples
  lines.push('', '합성 비교 예제 (제품 실행·합격 수에 포함하지 않음)')
  if (examples.availability === 'not_provided') lines.push('비교 예제: 미제공')
  else {
    const summary = examples.summary
    lines.push(
      `비교 사례: ${summary.caseCount} / 통과 ${summary.passed} / 실패 ${summary.failed}`,
      `비교 항목: 통과 ${summary.assertions.passed} / 실패 ${summary.assertions.failed} / 건너뜀 ${summary.assertions.skipped}`
    )
    if (summary.assertions.skipped > 0) lines.push('건너뛴 비교 항목이 남아 있어 전체 검증 완료를 의미하지 않음.')
    for (const item of examples.cases) {
      lines.push(
        `- ${text(item.caseId)} / 시나리오 ${text(item.scenarioId)} / ${item.channelCount}채널 / ${text(item.comparison.status)}`,
        `  합성 예제 source: ${show(item.source, item.missingReasons.source)} / 행(1부터): ${show(item.lineNumber, item.missingReasons.lineNumber)}`,
        `  입력: ${text(item.input.csv)} / 설정: ${text(item.input.config)} / 기대·근거: ${text(item.input.expected)}`
      )
      for (const detail of item.details) lines.push(
        `  ${text(detail.status)} ${text(detail.path)} / 기대 channel_id(0부터): ${show(detail.channelId, detail.missingReasons.channelId)} / 열(1부터): ${show(detail.column, detail.missingReasons.column)} / 기대: ${detailObservation(detail, 'expected')} / 실제: ${detailObservation(detail, 'actual')} / 사유: ${text(detail.reason)}`
      )
    }
  }
  lines.push('', '준비·차단 결과와 합성 비교는 실제 제품의 파싱·수신 시험 완료를 입증하지 않음.', 'CSV ok·legacyOk는 read_ok가 아니며, 정책 보류를 통과로 바꾸지 않음.')
  return `${lines.join('\n')}\n`
}
