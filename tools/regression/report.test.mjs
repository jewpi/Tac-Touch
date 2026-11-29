import assert from 'node:assert/strict'
import { test } from 'node:test'
import { buildRegressionCases, prepareSensorRegression } from './suite.mjs'
import { compareSensorFrame } from './compare-sensor-frame.mjs'
import { buildRegressionReport, formatRegressionReport } from './report.mjs'

const prepared = prepareSensorRegression({ mode: 'prepare' })
const suite = buildRegressionCases()

// This in-memory message exercises reporting only; it never enters a product parser.
function example(channelCount, { skip = false, fail = false, metadata = true } = {}) {
  const fixture = suite.fixtures.find((item) => item.kind === 'normal' && item.channelCount === channelCount)
  const row = fixture.expectations.find((item) => item.type === 'frame')
  const source = `sensor:report-${channelCount}ch`
  const context = { source }
  if (!skip) Object.assign(context, {
    session: 'synthetic-report', seq: 1, tHostUs: 1000,
    layout: row.frame.channels.map((channel) => ({ channel_id: channel.channel_id, x_sign: 1, y_sign: 1 }))
  })
  const message = {
    topic: 'sensor/frame', source, session: 'synthetic-report', seq: 1, t_host_us: 1000,
    t_device_ms: row.frame.t_device_ms, msg_ver: '0.1',
    payload: {
      source_profile: 'csv',
      channels: row.frame.channels.map((channel) => ({ ...channel, tip_dx: channel.dx, tip_dy: channel.dy }))
    }
  }
  if (fail) message.payload.channels[channelCount - 1].dx += 1
  const result = {
    caseId: prepared.cases.find((item) => item.fixtureId === fixture.id).caseId,
    fixtureId: fixture.id, comparison: compareSensorFrame(row.frame, message, context)
  }
  if (metadata) Object.assign(result, {
    source, lineNumber: row.lineNumber,
    columns: Object.fromEntries(row.frame.channels.flatMap((channel, index) =>
      ['dx', 'dy', 'frame_avg', 'shutter', 'iqa'].map((field, fieldIndex) => [`payload.channels[${index}].${field}`, 2 + 5 * index + fieldIndex])))
  })
  return result
}

const sidecar = (...cases) => ({ schemaVersion: 1, scope: 'sensor-regression-comparison-examples', productCoreInvoked: false, cases })

test('real 53 preparation counts remain distinct from product execution and missing skips', () => {
  const report = buildRegressionReport(prepared)
  assert.equal(report.scope, 'sensor-regression-report')
  assert.deepEqual(report.summary, { ...prepared.summary, inputCount: 6, skipped: null })
  assert.equal(report.summary.prepared, 66)
  assert.equal(report.summary.executed, 0)
  assert.equal(report.summary.policyPendingRows, 9)
  assert.equal(report.summary.policyPendingAssertions, 99)
  assert.equal(report.target.version, null)
  assert.equal(report.exitCode, 0)
  assert.equal(report.comparisonExamples.availability, 'not_provided')
  const output = formatRegressionReport(report)
  assert.match(output, /입력 6개 \/ 사례 66개 \/ 실행 0 \/ 통과 0 \/ 실패 0/)
  assert.match(output, /건너뜀 미제공 \(product_skip_count_not_provided\)/)
  assert.match(output, /고유 입력 행 9 \/ 시나리오 반복 기대 판정 99/)
  assert.match(output, /버전: 미제공 \(target_version_not_provided\)/)
  assert.match(output, /제품 코어 호출: 없음/)
  assert.ok(output.includes(prepared.cases[0].scenario.id))
  assert.ok(output.includes(prepared.fixtures[0].input.config))
})

test('real 53 default run reports 66 blocked cases without inventing product failures', () => {
  const blocked = prepareSensorRegression()
  const report = buildRegressionReport(blocked)
  assert.equal(report.status, 'blocked')
  assert.equal(report.exitCode, 2)
  assert.equal(report.summary.blocked, 66)
  assert.equal(report.summary.failed, 0)
  const output = formatRegressionReport(report)
  assert.match(output, /준비 0 \/ 차단 66/)
  assert.match(output, /core_boundary_unavailable/)
  assert.match(output, /제품 실행 불가 사유:/)
})

test('omitted target versions are reported as unavailable metadata rather than invented versions', () => {
  const input = structuredClone(prepared)
  delete input.target.version
  const report = buildRegressionReport(input)
  assert.equal(report.target.version, null)
  assert.equal(report.missingReasons.targetVersion, 'target_version_not_provided')
})

test('preparation errors retain error identity and upstream exit codes without a fabricated suite', () => {
  const result = {
    schemaVersion: 1, scope: 'sensor-regression-preparation', productCoreInvoked: false,
    status: 'error', error: { code: 'preparation_error', message: 'Missing fixture' }, exitCode: 7
  }
  const report = buildRegressionReport(result)
  assert.equal(report.exitCode, 7)
  assert.equal(report.status, 'error')
  assert.equal(report.summary, null)
  assert.deepEqual(report.cases, [])
  assert.match(formatRegressionReport(report), /준비 오류: preparation_error \/ Missing fixture/)
  assert.match(formatRegressionReport(report), /target_metadata_unavailable_after_preparation_error/)
  assert.doesNotThrow(() => JSON.stringify(report))
})

test('1/4/8 channel all-pass synthetic examples preserve comparator decisions and leave product counts zero', () => {
  const comparisons = sidecar(example(1), example(4), example(8))
  const before = structuredClone({ prepared, comparisons })
  const report = buildRegressionReport(prepared, { comparisonExamples: comparisons })
  assert.deepEqual(report.comparisonExamples.summary, {
    caseCount: 3, passed: 3, failed: 0,
    assertions: { passed: comparisons.cases.reduce((sum, item) => sum + item.comparison.summary.passed, 0), failed: 0, skipped: 0 }
  })
  assert.equal(report.comparisonExamples.provenance, 'synthetic')
  assert.equal(report.summary.passed, 0)
  assert.equal(report.summary.executed, 0)
  assert.deepEqual(report.comparisonExamples.cases.map((item) => item.channelCount), [1, 4, 8])
  assert.deepEqual(report.comparisonExamples.cases.map((item) => item.comparison), comparisons.cases.map((item) => item.comparison))
  assert.deepEqual({ prepared, comparisons }, before)
  report.fixtures[0].input.csv = 'changed-copy'
  assert.deepEqual({ prepared, comparisons }, before)
})

test('8-channel CH7 failure retains source, original row/column, field, expected and actual values', () => {
  const input = example(8, { fail: true })
  const report = buildRegressionReport(prepared, { comparisonExamples: sidecar(input) })
  const item = report.comparisonExamples.cases[0]
  const detail = item.details.find((entry) => entry.path === 'payload.channels[7].dx')
  assert.equal(item.source, 'sensor:report-8ch')
  assert.equal(item.lineNumber, 2)
  assert.equal(detail.column, 37)
  assert.equal(detail.channelId, 7)
  assert.equal(detail.status, 'fail')
  assert.equal(detail.actual, detail.expected + 1)
  assert.equal(detail.reason, 'value_mismatch')
  const output = formatRegressionReport(report)
  assert.match(output, /합성 예제 source: sensor:report-8ch \/ 행\(1부터\): 2/)
  assert.match(output, /payload\.channels\[7\]\.dx \/ 기대 channel_id\(0부터\): 7 \/ 열\(1부터\): 37/)
  assert.ok(output.includes(`기대: ${detail.expected} / 실제: ${detail.actual} / 사유: value_mismatch`))
  assert.ok(output.includes(item.input.expected))
  assert.ok(output.includes(item.scenarioId))
})

test('failed raw read_ok observations are not changed into legacy ok or policy decisions', () => {
  const input = example(1)
  const original = input.comparison.assertions.find((entry) => entry.path === 'payload.channels[0].read_ok')
  original.status = 'fail'
  original.actual = true
  original.reason = 'value_mismatch'
  input.comparison.status = 'failed'
  input.comparison.summary.passed--
  input.comparison.summary.failed++
  const report = buildRegressionReport(prepared, { comparisonExamples: sidecar(input) })
  const detail = report.comparisonExamples.cases[0].details[0]
  assert.equal(detail.expected, null)
  assert.equal(detail.actual, true)
  assert.equal(detail.missingReasons.expected, null)
  assert.match(formatRegressionReport(report), /기대: null \/ 실제: true/)
  assert.equal(report.summary.policyPendingRows, 9)
  assert.match(formatRegressionReport(report), /CSV ok·legacyOk는 read_ok가 아니며/)
})

test('passed comparator result with skips remains passed while every skipped item and reason stays visible', () => {
  const input = example(4, { skip: true })
  const report = buildRegressionReport(prepared, { comparisonExamples: sidecar(input) })
  const examples = report.comparisonExamples
  assert.equal(examples.cases[0].comparison.status, 'passed')
  assert.equal(examples.summary.passed, 1)
  assert.equal(examples.summary.failed, 0)
  assert.equal(examples.summary.assertions.skipped, 11)
  assert.equal(examples.cases[0].details.length, 11)
  assert.equal(report.summary.skipped, null)
  assert.ok(examples.cases[0].details.every((item) => item.status === 'skip' && item.reason))
  assert.ok(examples.cases[0].details.every((item) => item.missingReasons.expected === 'assertion_expected_observation_not_provided' && item.missingReasons.actual === 'assertion_actual_observation_not_provided'))
  const output = formatRegressionReport(report)
  assert.match(output, /비교 항목: 통과 \d+ \/ 실패 0 \/ 건너뜀 11/)
  assert.match(output, /건너뛴 비교 항목이 남아 있어 전체 검증 완료를 의미하지 않음/)
  assert.match(output, /layout_unconfirmed/)
  assert.match(output, /기대: 미제공 \(assertion_expected_observation_not_provided\) \/ 실제: 미제공 \(assertion_actual_observation_not_provided\)/)
})

test('absent source, row and column are explicit and never inferred from comparator or fixture metadata', () => {
  const input = example(8, { fail: true, metadata: false })
  const report = buildRegressionReport(prepared, { comparisonExamples: sidecar(input) })
  const item = report.comparisonExamples.cases[0]
  assert.equal(item.source, null)
  assert.equal(item.lineNumber, null)
  assert.equal(item.details[0].column, null)
  assert.equal(item.details[0].channelId, 7)
  assert.equal(item.details[0].missingReasons.source, 'comparison_source_not_provided')
  const output = formatRegressionReport(report)
  assert.match(output, /source: 미제공 \(comparison_source_not_provided\)/)
  assert.match(output, /행\(1부터\): 미제공 \(comparison_line_not_provided\)/)
  assert.match(output, /열\(1부터\): 미제공 \(comparison_column_not_provided\)/)
})

for (const [name, mutate] of [
  ['schema version', (value) => { value.schemaVersion = 2 }],
  ['scope', (value) => { value.scope = 'product-result' }],
  ['product execution', (value) => { value.productCoreInvoked = true }],
  ['mode', (value) => { value.mode = 'execute' }],
  ['case status', (value) => { value.cases[0].status = 'passed' }],
  ['top-level status', (value) => { value.status = 'passed' }],
  ['target status', (value) => { value.target.status = 'available' }],
  ['negative count', (value) => { value.summary.failed = -1 }],
  ['unsafe count', (value) => { value.summary.caseCount = Number.MAX_SAFE_INTEGER + 1 }],
  ['wrong case count', (value) => { value.summary.caseCount-- }],
  ['wrong prepared count', (value) => { value.summary.prepared-- }],
  ['invented product pass', (value) => { value.summary.passed = 1 }],
  ['invented product skip', (value) => { value.summary.skipped = 1 }],
  ['wrong policy rows', (value) => { value.summary.policyPendingRows-- }],
  ['wrong repeated policy count', (value) => { value.summary.policyPendingAssertions-- }],
  ['missing fixture', (value) => { value.cases[0].fixtureId = 'unknown' }],
  ['duplicate case', (value) => { value.cases[1].caseId = value.cases[0].caseId }],
  ['invalid exit code', (value) => { value.exitCode = 256 }]
]) {
  test(`malformed preparation rejects ${name}`, () => {
    const input = structuredClone(prepared)
    mutate(input)
    assert.throws(() => buildRegressionReport(input))
  })
}

for (const [name, mutate] of [
  ['schema', (value) => { value.schemaVersion = 2 }],
  ['product provenance', (value) => { value.productCoreInvoked = true }],
  ['unknown case', (value) => { value.cases[0].caseId = 'unrecognized' }],
  ['mismatched fixture', (value) => { value.cases[0].fixtureId = 'normal-8ch' }],
  ['zero row', (value) => { value.cases[0].lineNumber = 0 }],
  ['zero column', (value) => { value.cases[0].columns.source = 0 }],
  ['assertion count mismatch', (value) => { value.cases[0].comparison.summary.passed++ }],
  ['assertion status', (value) => { value.cases[0].comparison.assertions[0].status = 'prepared' }],
  ['assertion missing observation', (value) => { delete value.cases[0].comparison.assertions[0].actual }],
  ['contradictory comparison status', (value) => { value.cases[0].comparison.status = 'failed' }],
  ['unsupported comparison status', (value) => { value.cases[0].comparison.status = 'skipped' }]
]) {
  test(`malformed synthetic examples reject ${name}`, () => {
    const input = sidecar(example(1))
    mutate(input)
    assert.throws(() => buildRegressionReport(prepared, { comparisonExamples: input }))
  })
}

test('unknown metadata is tolerated and retained diagnostics stay JSON-safe without source mutation', () => {
  const input = structuredClone(prepared)
  input.extra = { future: true }
  input.target.version = 'upstream-version'
  input.cases[0].scenario.extra = { counter: 3n, sample: NaN }
  input.cases[0].scenario.extra.self = input.cases[0].scenario.extra
  const comparisons = sidecar(example(1))
  comparisons.future = 'ignored'
  comparisons.cases[0].comparison.assertions[0].future = 5n
  const report = buildRegressionReport(input, { comparisonExamples: comparisons })
  assert.equal(report.target.version, 'upstream-version')
  assert.doesNotThrow(() => JSON.stringify(report))
  assert.equal(input.cases[0].scenario.extra.counter, 3n)
  assert.deepEqual(report.cases[0].scenario.extra.counter, { type: 'bigint', value: '3' })
  assert.deepEqual(report.cases[0].scenario.extra.self, { type: 'circular' })
})

test('terminal control characters in supplied metadata cannot inject terminal commands or report lines', () => {
  const input = example(1, { fail: true })
  input.source = 'sensor:example\u001b[2J\nforged-line\r\t'
  input.comparison.assertions.find((entry) => entry.status === 'fail').reason += '\u009b31m\u2028forged'
  const output = formatRegressionReport(buildRegressionReport(prepared, { comparisonExamples: sidecar(input) }))
  assert.doesNotMatch(output, /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u2028\u2029]/)
  assert.match(output, /\\u001b\[2J\\u000aforged-line\\u000d\\u0009/)
  assert.match(output, /\\u009b31m\\u2028forged/)
})
