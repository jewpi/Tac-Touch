import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { URL, fileURLToPath } from 'node:url'
import { replayTransfer } from '../test-input/csv-transfer.mjs'
import { buildRegressionCases, DEFAULT_ROOT, prepareSensorRegression } from './suite.mjs'

const cliPath = fileURLToPath(new URL('./run-sensor-regression.mjs', import.meta.url))
const fixturesPath = join('tests', 'fixtures', 'sensor-csv')
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex')

async function temporaryRoot(run) {
  const root = mkdtempSync(join(tmpdir(), 'sensor regression-'))
  mkdirSync(join(root, 'tests', 'fixtures'), { recursive: true })
  cpSync(join(DEFAULT_ROOT, fixturesPath), join(root, fixturesPath), { recursive: true })
  try { return await run(root) } finally { rmSync(root, { recursive: true, force: true }) }
}

function cli(args = [], cwd = DEFAULT_ROOT) {
  const result = spawnSync(process.execPath, [cliPath, ...args], { cwd, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 })
  assert.ifError(result.error)
  return result
}

test('six fixtures produce 66 transport cases with exact LF/CRLF byte preservation', async () => {
  const suite = buildRegressionCases()
  assert.equal(suite.fixtures.length, 6)
  assert.equal(suite.cases.length, 66)
  assert.equal(new Set(suite.cases.map((item) => item.caseId)).size, 66)
  for (const item of suite.cases) {
    const fixture = suite.fixtures.find((row) => row.id === item.fixtureId)
    const delivered = []
    await replayTransfer(item.transfer, (bytes) => delivered.push(bytes))
    const expected = Buffer.from(fixture.csv.toString().replaceAll('\n', item.scenario.lineEnding === 'CRLF' ? '\r\n' : '\n'))
    assert.deepEqual(Buffer.concat(delivered), expected, item.caseId)
    assert.equal(item.transfer.original.sha256, fixture.hashes.csv)
    assert.equal(item.transfer.transmission.sha256, hash(expected))
  }
})

test('error boundary cases split the numeric row after the description and preserve blank/invalid rows', () => {
  const { fixtures, cases } = buildRegressionCases()
  for (const fixture of fixtures.filter((item) => item.kind === 'errors')) {
    const first = fixture.expectations.find((row) => row.type === 'frame')
    assert.equal(first.lineNumber, 3)
    assert.ok(fixture.csv.toString().includes('\n\n'))
    for (const item of cases.filter((row) => row.fixtureId === fixture.id && row.scenario.mode === 'boundaries')) {
      assert.equal(item.transfer.boundaryLineNumber, first.lineNumber)
      const transmitted = Buffer.from(item.transfer.transmission.dataBase64, 'base64').toString()
      const lines = transmitted.split('\n')
      const start = lines.slice(0, first.lineNumber - 1).reduce((sum, line) => sum + Buffer.byteLength(line) + 1, 0)
      assert.ok(item.transfer.chunks.some((chunk) => chunk.offset === start + 2), item.caseId)
    }
  }
})

test('preparation reports planned policy assertions separately from actual product passes', () => {
  const result = prepareSensorRegression({ mode: 'prepare' })
  assert.deepEqual(result.summary, {
    caseCount: 66, prepared: 66, executed: 0, passed: 0, failed: 0, blocked: 0,
    policyPendingRows: 9, policyPendingAssertions: 99
  })
  assert.equal(result.exitCode, 0)
  assert.equal(result.productCoreInvoked, false)
  assert.equal(result.target.status, 'unavailable')
  assert.deepEqual(result.target.prerequisites, ['S15P31C105-116', 'S15P31C105-117'])
  assert.ok(result.cases.every((item) => item.status === 'prepared' && item.reason === 'product_not_executed'))
})

test('default run is explicitly blocked with nonzero exit and no product successes', () => {
  const result = prepareSensorRegression()
  assert.equal(result.exitCode, 2)
  assert.equal(result.summary.blocked, 66)
  assert.equal(result.summary.executed, 0)
  assert.equal(result.summary.passed, 0)
  assert.ok(result.cases.every((item) => item.status === 'blocked' && item.reason === 'core_boundary_unavailable'))
  assert.equal(result.productCoreInvoked, false)
})

test('prepared JSON is identical across roots and contains only relative input identities', async () => temporaryRoot((root) => {
  const first = prepareSensorRegression({ mode: 'prepare' })
  const copied = prepareSensorRegression({ repoRoot: root, mode: 'prepare' })
  assert.equal(JSON.stringify(first), JSON.stringify(copied))
  assert.ok(!JSON.stringify(copied).includes(root))
  assert.ok(!JSON.stringify(first).includes(DEFAULT_ROOT))
  for (const fixture of copied.fixtures) {
    for (const [key, path] of Object.entries(fixture.input)) {
      assert.equal(hash(readFileSync(resolve(root, path))), fixture.hashes[key])
    }
  }
}))

test('case count and planned policy count follow a changed scenario manifest', async () => temporaryRoot((root) => {
  const path = join(root, fixturesPath, 'transfer-scenarios.json')
  const suite = JSON.parse(readFileSync(path, 'utf8'))
  suite.scenarios = suite.scenarios.slice(0, 1)
  writeFileSync(path, JSON.stringify(suite))
  const result = prepareSensorRegression({ repoRoot: root, mode: 'prepare' })
  assert.equal(result.summary.caseCount, 6)
  assert.equal(result.summary.policyPendingRows, 9)
  assert.equal(result.summary.policyPendingAssertions, 9)
}))

test('a transfer suite missing a required normal fixture cannot silently omit coverage', async () => temporaryRoot((root) => {
  const path = join(root, fixturesPath, 'transfer-scenarios.json')
  const suite = JSON.parse(readFileSync(path, 'utf8'))
  suite.fixtures = suite.fixtures.slice(0, 1)
  writeFileSync(path, JSON.stringify(suite))
  assert.throws(() => prepareSensorRegression({ repoRoot: root, mode: 'prepare' }))
}))

test('unsupported modes fail as configuration errors', () => {
  assert.throws(() => prepareSensorRegression({ mode: 'pretend-product-pass' }))
})

test('CLI preparation is reproducible from another cwd and never writes fixtures', async () => temporaryRoot((root) => {
  const before = prepareSensorRegression({ repoRoot: root, mode: 'prepare' })
  const first = cli(['--root', root, '--prepare'], tmpdir())
  const second = cli(['--prepare', '--root', root], root)
  assert.equal(first.status, 0, first.stderr)
  assert.equal(second.status, 0, second.stderr)
  assert.equal(first.stdout, second.stdout)
  assert.deepEqual(JSON.parse(first.stdout), before)
  assert.deepEqual(prepareSensorRegression({ repoRoot: root, mode: 'prepare' }), before)
}))

test('CLI default reports structured unavailability rather than an all-skip success', () => {
  const result = cli()
  assert.equal(result.status, 2, result.stderr)
  const data = JSON.parse(result.stdout)
  assert.equal(data.summary.blocked, 66)
  assert.equal(data.summary.passed, 0)
  assert.equal(data.productCoreInvoked, false)
})

for (const args of [['--unknown'], ['--root'], ['--prepare', '--prepare'], ['--help', '--prepare'], ['--root', DEFAULT_ROOT, '--root', DEFAULT_ROOT]]) {
  test(`CLI returns a structured configuration error for ${args.join(' ')}`, () => {
    const result = cli(args)
    assert.equal(result.status, 2)
    const data = JSON.parse(result.stdout)
    assert.equal(data.status, 'error')
    assert.equal(data.error.code, 'preparation_error')
    assert.equal(data.productCoreInvoked, false)
  })
}

test('CLI help exits without executing preparations', () => {
  const result = cli(['--help'])
  assert.equal(result.status, 0)
  assert.match(result.stdout, /--prepare/)
  assert.match(result.stdout, /exit 2/)
})

test('CLI missing fixture root fails before producing any passed cases', () => {
  const result = cli(['--prepare', '--root', join(tmpdir(), 'nonexistent sensor regression root')])
  assert.equal(result.status, 2)
  const data = JSON.parse(result.stdout)
  assert.equal(data.status, 'error')
  assert.equal(data.exitCode, 2)
  assert.equal(data.productCoreInvoked, false)
})
