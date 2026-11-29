import assert from 'node:assert/strict'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { test } from 'node:test'
import { buildReportExamples } from './report-examples.mjs'
import { buildRegressionCases, DEFAULT_ROOT, prepareSensorRegression } from './suite.mjs'

const examples = buildReportExamples()
const example = (id) => examples.find((item) => item.id === id)
const failures = (value) => value.comparisonExamples.cases.flatMap((item) => item.comparison.assertions.filter((entry) => entry.status === 'fail'))

test('current suspect-fail fixtures flow through preparation and all four unchanged report examples', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'current sensor report fixtures-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const fixtures = join('tests', 'fixtures', 'sensor-csv')
  mkdirSync(join(root, 'tests', 'fixtures'), { recursive: true })
  cpSync(resolve(DEFAULT_ROOT, fixtures), join(root, fixtures), { recursive: true })
  const paths = [1, 4, 8].map((count) => join(root, fixtures, `errors-${count}ch.expected.json`))
  for (const path of paths) {
    const oracle = JSON.parse(readFileSync(path, 'utf8'))
    for (const row of oracle.rows) {
      row.id = row.id.replaceAll('read-failure', 'suspect-fail')
      if (Object.hasOwn(row, 'recoversFrom')) row.recoversFrom = row.recoversFrom.replaceAll('read-failure', 'suspect-fail')
      if (row.fault?.kind === 'read-failure') row.fault.kind = 'suspect-fail'
    }
    writeFileSync(path, JSON.stringify(oracle) + '\n')
  }
  const before = paths.map((path) => readFileSync(path))
  const { buildRegressionReport, formatRegressionReport } = await import('./report.mjs')
  for (const value of buildReportExamples(root)) {
    assert.equal(value.result.summary.prepared, 66)
    assert.equal(value.result.summary.executed, 0)
    assert.equal(value.result.summary.passed, 0)
    assert.equal(value.result.summary.policyPendingRows, 9)
    assert.equal(value.result.summary.policyPendingAssertions, 99)
    const report = buildRegressionReport(value.result, { comparisonExamples: value.comparisonExamples })
    assert.equal(formatRegressionReport(report), readFileSync(resolve(DEFAULT_ROOT, `tools/regression/examples/${value.id}.txt`), 'utf8'))
  }
  assert.deepEqual(paths.map((path) => readFileSync(path)), before)
})

test('report examples keep real preparation results and synthetic comparisons separate', () => {
  assert.deepEqual(examples.map((item) => item.id), ['all-pass', 'partial-failure', 'skipped', 'eight-channel-failure'])
  const result = prepareSensorRegression({ mode: 'prepare' })
  for (const value of examples) {
    assert.deepEqual(value.result, result)
    assert.equal(value.result.target.version, null)
    assert.equal(value.result.productCoreInvoked, false)
    assert.equal(value.result.summary.executed, 0)
    assert.equal(value.result.summary.passed, 0)
    assert.equal(value.comparisonExamples.scope, 'sensor-regression-comparison-examples')
    assert.equal(value.comparisonExamples.productCoreInvoked, false)
    assert.equal(value.comparisonExamples.schemaVersion, 1)
    for (const item of value.comparisonExamples.cases) {
      assert.ok(result.cases.some((row) => row.caseId === item.caseId && row.fixtureId === item.fixtureId))
      assert.equal(item.source, 'sensor:synthetic-example')
      assert.equal(item.comparison.assertions.find((entry) => entry.id === 'envelope.source').actual, item.source)
    }
  }
  assert.deepEqual(buildReportExamples(DEFAULT_ROOT), examples)
})

test('all-pass has 1, 4 and 8 channel rows with exact metadata and agreed synthetic layout', () => {
  const cases = example('all-pass').comparisonExamples.cases
  assert.deepEqual(cases.map((item) => item.fixtureId), ['normal-1ch', 'normal-4ch', 'normal-8ch'])
  for (const item of cases) {
    assert.equal(item.comparison.status, 'passed')
    assert.equal(item.comparison.summary.failed, 0)
    assert.equal(item.comparison.summary.skipped, 0)
    assert.equal(item.comparison.summary.passed, item.comparison.assertions.length)
    for (const id of ['envelope.session.exact', 'envelope.seq.exact', 'envelope.t_host_us.exact', 'channel.0.tip_dx', 'channel.0.tip_dy']) {
      assert.equal(item.comparison.assertions.find((entry) => entry.id === id).status, 'pass')
    }
  }
})

test('partial-failure keeps two passing comparisons and reports one original raw mismatch', () => {
  const value = example('partial-failure')
  assert.deepEqual(value.comparisonExamples.cases.map((item) => item.comparison.status), ['passed', 'failed', 'passed'])
  assert.deepEqual(failures(value), [{
    id: 'channel.0.shutter', status: 'fail', path: 'payload.channels[0].shutter',
    expected: 36, actual: 37, channelId: 0, reason: 'value_mismatch'
  }])
  assert.equal(value.comparisonExamples.cases[1].columns['payload.channels[0].shutter'], 5)
})

test('skipped example preserves comparator skips without altering product/scenario status', () => {
  const value = example('skipped')
  for (const item of value.comparisonExamples.cases) {
    const count = Number(item.fixtureId.match(/(\d+)ch$/)[1])
    assert.equal(item.comparison.status, 'passed')
    assert.equal(item.comparison.summary.failed, 0)
    assert.equal(item.comparison.summary.skipped, 3 + 2 * count)
    assert.deepEqual(new Set(item.comparison.assertions.filter((entry) => entry.status === 'skip').map((entry) => entry.reason)),
      new Set(['session_expectation_unavailable', 'seq_expectation_unavailable', 't_host_us_expectation_unavailable', 'layout_unconfirmed']))
  }
  assert.equal(value.result.summary.prepared, 66)
  assert.ok(value.result.cases.every((item) => item.status === 'prepared'))
})

test('CH7 failure points to row 2 column 41 with immutable CSV expected value', () => {
  const value = example('eight-channel-failure')
  const [item] = value.comparisonExamples.cases
  const [failure] = failures(value)
  assert.equal(item.fixtureId, 'normal-8ch')
  assert.equal(item.lineNumber, 2)
  assert.equal(item.columns[failure.path], 41)
  assert.deepEqual(failure, {
    id: 'channel.7.iqa', status: 'fail', path: 'payload.channels[7].iqa',
    expected: 127, actual: 128, channelId: 7, reason: 'value_mismatch'
  })
  const suite = buildRegressionCases()
  const fixture = suite.fixtures.find((row) => row.id === item.fixtureId)
  const original = fixture.expectations.find((row) => row.lineNumber === item.lineNumber)
  assert.equal(original.frame.channels[7].iqa, failure.expected)
  assert.equal(Number(original.rawLine.split(',')[item.columns[failure.path] - 1]), failure.expected)
})

test('CSV columns refer only to original raw fields; zero, null and false remain distinct', () => {
  for (const value of examples) {
    for (const item of value.comparisonExamples.cases) {
      assert.equal(item.columns.t_device_ms, 1)
      for (const path of Object.keys(item.columns).filter((path) => path !== 't_device_ms')) {
        assert.match(path, /^payload\.channels\[\d+\]\.(?:dx|dy|frame_avg|shutter|iqa)$/)
      }
      assert.equal(item.columns.source, undefined)
      assert.equal(item.columns['payload.channels[0].read_ok'], undefined)
      assert.equal(item.columns['payload.channels[0].tip_dx'], undefined)
      for (const [id, actual] of [['channel.0.dx', 0], ['channel.0.read_ok', null], ['channel.0.suspect_fail', false]]) {
        const assertion = item.comparison.assertions.find((entry) => entry.id === id)
        assert.equal(assertion.actual, actual)
        assert.equal(assertion.expected, actual)
      }
    }
  }
})

test('saved synthetic text examples are reproducible and labelled by the formatter', async () => {
  const { buildRegressionReport, formatRegressionReport } = await import('./report.mjs')
  for (const value of examples) {
    const saved = readFileSync(resolve(DEFAULT_ROOT, `tools/regression/examples/${value.id}.txt`), 'utf8')
    assert.equal(saved, formatRegressionReport(buildRegressionReport(value.result, { comparisonExamples: value.comparisonExamples })))
    assert.match(saved, /synthetic|합성/i)
  }
})

test('example --check validates saved bytes from another working directory', () => {
  const child = spawnSync(process.execPath, [resolve(DEFAULT_ROOT, 'tools/regression/report-examples.mjs'), '--check'], {
    cwd: tmpdir(), encoding: 'utf8'
  })
  assert.ifError(child.error)
  assert.equal(child.status, 0, child.stderr)
  assert.match(child.stdout, /4 synthetic report examples match/)
})

test('example CLI rejects unknown options before loading or writing examples', () => {
  const child = spawnSync(process.execPath, [resolve(DEFAULT_ROOT, 'tools/regression/report-examples.mjs'), '--invalid'], {
    cwd: DEFAULT_ROOT, encoding: 'utf8'
  })
  assert.equal(child.status, 2)
  assert.equal(child.stdout, '')
  assert.match(child.stderr, /Usage:/)
})
