import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { URL, fileURLToPath } from 'node:url'
import { buildReportExamples } from './report-examples.mjs'
import { prepareSensorRegression } from './suite.mjs'

const reportCli = fileURLToPath(new URL('./report-sensor-regression.mjs', import.meta.url))
const runnerCli = fileURLToPath(new URL('./run-sensor-regression.mjs', import.meta.url))
const prepared = prepareSensorRegression({ mode: 'prepare' })

function cli(args, cwd = tmpdir(), script = reportCli) {
  const result = spawnSync(process.execPath, [script, ...args], { cwd, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 })
  assert.ifError(result.error)
  return result
}

function temporary(run) {
  const directory = mkdtempSync(join(tmpdir(), '회귀 출력 시험-'))
  const input = join(directory, '53 결과.json')
  writeFileSync(input, JSON.stringify(prepared))
  try { return run({ directory, input }) } finally { rmSync(directory, { recursive: true, force: true }) }
}

test('standalone report preserves the existing runner JSON and prepare exit code', () => temporary(({ input }) => {
  const runner = cli(['--prepare'], tmpdir(), runnerCli)
  assert.equal(runner.status, 0, runner.stderr)
  assert.deepEqual(JSON.parse(runner.stdout), prepared)
  const before = readFileSync(input)
  const result = cli(['--input', input, '--format', 'json'])
  assert.equal(result.status, 0, result.stderr)
  const report = JSON.parse(result.stdout)
  assert.equal(report.scope, 'sensor-regression-report')
  assert.equal(report.summary.prepared, 66)
  assert.equal(report.summary.passed, 0)
  assert.equal(report.productCoreInvoked, false)
  assert.deepEqual(readFileSync(input), before)
}))

test('blocked runner result stays exit 2 after terminal and file reporting', () => temporary(({ directory, input }) => {
  const runner = cli([], tmpdir(), runnerCli)
  assert.equal(runner.status, 2, runner.stderr)
  writeFileSync(input, runner.stdout)
  const output = join(directory, '차단 보고서.txt')
  const result = cli(['--input', input, '--output', output])
  assert.equal(result.status, 2, result.stderr)
  assert.equal(result.stderr, '')
  assert.equal(result.stdout, readFileSync(output, 'utf8'))
  assert.match(result.stdout, /66/)
  assert.match(result.stdout, /core_boundary_unavailable/)
}))

test('preparation errors retain their original nonzero code without becoming report errors', () => temporary(({ input }) => {
  writeFileSync(input, JSON.stringify({
    schemaVersion: 1, scope: 'sensor-regression-preparation', productCoreInvoked: false,
    status: 'error', error: { code: 'preparation_error', message: 'missing fixture' }, exitCode: 7
  }))
  const result = cli(['--input', input, '--format', 'json'])
  assert.equal(result.status, 7, result.stderr)
  assert.equal(result.stderr, '')
  const report = JSON.parse(result.stdout)
  assert.equal(report.error.code, 'preparation_error')
  assert.equal(report.exitCode, 7)
}))

test('JSON file is identical to terminal output from another working directory', () => temporary(({ directory, input }) => {
  const output = join(directory, '출력 결과.json')
  const result = cli(['--output', output, '--format', 'json', '--input', input])
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout, readFileSync(output, 'utf8'))
  assert.equal(JSON.parse(result.stdout).summary.caseCount, 66)
}))

test('external synthetic comparator evidence is explicit and never adds product passes', () => temporary(({ directory, input }) => {
  const example = buildReportExamples().find((item) => item.id === 'eight-channel-failure')
  const sidecar = join(directory, '합성 비교.json')
  writeFileSync(sidecar, JSON.stringify(example.comparisonExamples))
  const result = cli(['--input', input, '--comparisons', sidecar, '--format', 'json'])
  assert.equal(result.status, 0, result.stderr)
  const report = JSON.parse(result.stdout)
  assert.equal(report.summary.passed, 0)
  assert.ok(report.comparisonExamples.summary.failed > 0)
  assert.equal(report.comparisonExamples.productCoreInvoked, false)
}))

test('built-in failure example retains preparation exit 0 and labels its synthetic comparison', () => {
  const result = cli(['--example', 'eight-channel-failure', '--format', 'json'])
  assert.equal(result.status, 0, result.stderr)
  const report = JSON.parse(result.stdout)
  assert.equal(report.productCoreInvoked, false)
  assert.equal(report.summary.failed, 0)
  assert.ok(report.comparisonExamples.summary.failed > 0)
})

for (const outputKind of ['existing', 'input', 'symlink']) {
  test(`report refuses to overwrite ${outputKind} and preserves the existing bytes`, (context) => temporary(({ directory, input }) => {
    const saved = join(directory, '보존.txt')
    writeFileSync(saved, 'keep this file\n')
    let output = outputKind === 'input' ? input : saved
    if (outputKind === 'symlink') {
      output = join(directory, '링크.txt')
      try { symlinkSync(saved, output, 'file') } catch (error) {
        if (process.platform !== 'win32' || error.code !== 'EPERM') throw error
        context.skip('File symlink creation is not permitted on Windows')
        return
      }
    }
    const before = readFileSync(output)
    const result = cli(['--input', input, '--output', output])
    assert.equal(result.status, 2)
    assert.equal(result.stdout, '')
    assert.match(result.stderr, /보고서 오류/)
    assert.deepEqual(readFileSync(output), before)
    assert.equal(readFileSync(saved, 'utf8'), 'keep this file\n')
  }))
}

// Isolate permission injection from the product CLI and exclude these harness
// tests from the child name pattern so execution cannot recurse.
for (const [platform, code, skipped] of [
  ['win32', 'EPERM', 1], ['win32', 'EACCES', 0], ['win32', 'EIO', 0], ['linux', 'EPERM', 0]
]) {
  test(`overwrite coverage preserves ${platform} ${code} permission semantics`, () => {
    const preload = `import fs from 'node:fs'; import 'node:os'; import 'node:path';
      import { syncBuiltinESMExports } from 'node:module';
      Object.defineProperty(process, 'platform', { value: '${platform}' });
      fs.symlinkSync = () => { const error = new Error('injected symlink ${code}'); error.code = '${code}'; throw error; };
      syncBuiltinESMExports();`
    const childEnv = { ...process.env }
    delete childEnv.NODE_TEST_CONTEXT
    const result = spawnSync(process.execPath, [
      '--import', `data:text/javascript,${encodeURIComponent(preload)}`,
      '--test', '--test-reporter=tap', '--test-name-pattern=^report refuses to overwrite ',
      fileURLToPath(import.meta.url)
    ], { cwd: tmpdir(), encoding: 'utf8', timeout: 30000, env: childEnv })
    assert.ifError(result.error)
    const diagnostic = result.stdout + result.stderr
    assert.equal(result.status, skipped ? 0 : 1, diagnostic)
    assert.match(result.stdout, /^# tests 3$/m, diagnostic)
    assert.match(result.stdout, /^# pass 2$/m, diagnostic)
    assert.match(result.stdout, skipped ? /^# fail 0$/m : /^# fail 1$/m, diagnostic)
    assert.match(result.stdout, skipped ? /^# skipped 1$/m : /^# skipped 0$/m, diagnostic)
    assert.equal((result.stdout.match(/# SKIP File symlink creation is not permitted on Windows/g) || []).length, skipped, diagnostic)
    if (!skipped) assert.match(result.stdout, new RegExp(`injected symlink ${code}`), diagnostic)
  })
}

for (const args of [[], ['--unknown'], ['--input'], ['--format', 'html'], ['--example', 'unknown'],
  ['--example', 'all-pass', '--example', 'skipped'], ['--example', 'all-pass', '--input', 'x'],
  ['--example', 'all-pass', '--comparisons', 'x'], ['--help', '--example', 'all-pass']]) {
  test(`invalid options fail before emitting a report: ${JSON.stringify(args)}`, () => {
    const result = cli(args)
    assert.equal(result.status, 2)
    assert.equal(result.stdout, '')
    assert.match(result.stderr, /보고서 오류/)
  })
}

test('malformed JSON and unsupported result shapes do not produce successful empty reports', () => temporary(({ input }) => {
  for (const bytes of ['{broken', '{}', JSON.stringify({ ...prepared, schemaVersion: 99 }), new Uint8Array([0xff])]) {
    writeFileSync(input, bytes)
    const result = cli(['--input', input])
    assert.equal(result.status, 2)
    assert.equal(result.stdout, '')
    assert.match(result.stderr, /보고서 오류/)
  }
}))

test('read and output directory errors remain report errors with no product report on stdout', () => temporary(({ directory, input }) => {
  for (const args of [['--input', join(directory, 'missing.json')],
    ['--input', input, '--output', join(directory, 'missing', 'report.txt')],
    ['--input', input, '--comparisons', join(directory, 'missing-comparisons.json')]]) {
    const result = cli(args)
    assert.equal(result.status, 2)
    assert.equal(result.stdout, '')
    assert.match(result.stderr, /보고서 오류/)
  }
}))

test('help describes output and exit behavior without running product cases', () => {
  const result = cli(['--help'])
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /--input/)
  assert.match(result.stdout, /--output/)
  assert.match(result.stdout, /exitCode/)
})
