import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { URL, fileURLToPath } from 'node:url'
import { generateNormalInput } from './generate-normal-csv.mjs'
import { createTransferPlan, loadTransferSuite, replayTransfer } from './csv-transfer.mjs'

const transferCli = fileURLToPath(new URL('./csv-transfer.mjs', import.meta.url))
const fixtureDirectory = fileURLToPath(new URL('../../tests/fixtures/sensor-csv/', import.meta.url))
const suitePath = join(fixtureDirectory, 'transfer-scenarios.json')
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex')
const clone = (value) => structuredClone(value)
const decode = (value) => Buffer.from(value, 'base64')

function fixture(channelCount) {
  const prefix = join(fixtureDirectory, `normal-${channelCount}ch`)
  return {
    csv: readFileSync(prefix + '.csv'),
    config: JSON.parse(readFileSync(prefix + '.config.json', 'utf8')),
    expected: JSON.parse(readFileSync(prefix + '.expected.json', 'utf8'))
  }
}

async function withTemp(run) {
  const directory = mkdtempSync(join(tmpdir(), 'csv transfer tests-'))
  try { return await run(directory) } finally { rmSync(directory, { recursive: true, force: true }) }
}

function makeSuite(directory, { scenarios, config = { channelCount: 4, frames: 3, startTimeMs: 17, intervalMs: 9 } } = {}) {
  const generated = generateNormalInput(config)
  const inputs = { csv: 'input data.csv', config: 'input.config.json', expected: 'input.expected.json' }
  writeFileSync(join(directory, inputs.csv), generated.csv)
  writeFileSync(join(directory, inputs.config), JSON.stringify(config))
  writeFileSync(join(directory, inputs.expected), JSON.stringify(generated.expected))
  const contents = {
    schemaVersion: 1,
    fixtures: [inputs],
    scenarios: scenarios ?? [{ id: 'whole', lineEnding: 'LF', mode: 'whole' }]
  }
  const path = join(directory, 'suite config.json')
  writeFileSync(path, JSON.stringify(contents))
  return { path, contents, inputs, generated }
}

function cli(args, options = {}) {
  const result = spawnSync(process.execPath, [transferCli, ...args], { encoding: 'utf8', ...options })
  assert.ifError(result.error)
  return result
}

function assertPlan(plan, csv, config, scenario) {
  const original = Buffer.from(csv)
  const transmission = Buffer.from(original.toString('utf8').replaceAll('\n', scenario.lineEnding === 'CRLF' ? '\r\n' : '\n'))
  assert.equal(plan.schemaVersion, 1)
  assert.equal(plan.source, 'synthetic')
  assert.equal(plan.scope, 'mock-transfer')
  assert.equal(plan.productCoreInvoked, false)
  assert.deepEqual(plan.fixture, { channelCount: config.channelCount, frames: config.frames, columns: 1 + 5 * config.channelCount })
  assert.equal(plan.scenario.id, scenario.id)
  assert.equal(plan.scenario.mode, scenario.mode)
  assert.equal(plan.scenario.lineEnding, scenario.lineEnding)
  assert.deepEqual(plan.original, { byteLength: original.length, sha256: hash(original) })
  assert.equal(plan.transmission.byteLength, transmission.length)
  assert.equal(plan.transmission.sha256, hash(transmission))
  assert.deepEqual(decode(plan.transmission.dataBase64), transmission)
  assert.ok(plan.chunks.length > 0)
  let offset = 0
  for (const [index, chunk] of plan.chunks.entries()) {
    const bytes = decode(chunk.dataBase64)
    assert.equal(chunk.index, index)
    assert.equal(chunk.offset, offset)
    assert.equal(chunk.byteLength, bytes.length)
    assert.ok(bytes.length > 0)
    const expectedTime = scenario.gapAfterChunk !== undefined && index > scenario.gapAfterChunk ? scenario.gapMs : 0
    assert.equal(chunk.atMs, expectedTime)
    offset += bytes.length
  }
  assert.equal(offset, transmission.length)
  assert.deepEqual(Buffer.concat(plan.chunks.map((chunk) => decode(chunk.dataBase64))), transmission)
  assert.deepEqual(plan.summary, {
    chunkCount: plan.chunks.length,
    gapCount: scenario.gapMs === undefined ? 0 : 1,
    virtualDurationMs: scenario.gapMs ?? 0
  })
}

const scenarios = [
  { id: 'whole-lf', lineEnding: 'LF', mode: 'whole' },
  { id: 'single-byte', lineEnding: 'LF', mode: 'fixed-bytes', chunkBytes: 1 },
  { id: 'fixed-bytes', lineEnding: 'LF', mode: 'fixed-bytes', chunkBytes: 17 },
  { id: 'multi-row', lineEnding: 'LF', mode: 'row-batches', rowsPerChunk: 3 },
  { id: 'boundaries', lineEnding: 'LF', mode: 'boundaries' },
  { id: 'whole-crlf', lineEnding: 'CRLF', mode: 'whole' },
  { id: 'crlf-split', lineEnding: 'CRLF', mode: 'crlf-split' },
  { id: 'gap', lineEnding: 'LF', mode: 'fixed-bytes', chunkBytes: 19, gapAfterChunk: 2, gapMs: 250 },
  { id: 'crlf-gap', lineEnding: 'CRLF', mode: 'fixed-bytes', chunkBytes: 7, gapAfterChunk: 0, gapMs: 1 }
]

for (const channelCount of [1, 4, 8]) {
  test(`${channelCount}-channel fixture survives every mock transmission and byte reassembly`, async () => {
    const { csv, config } = fixture(channelCount)
    const original = Buffer.from(csv)
    const configBefore = clone(config)
    for (const scenario of scenarios) {
      const scenarioBefore = clone(scenario)
      const plan = createTransferPlan(csv, config, scenario)
      assertPlan(plan, csv, config, scenario)
      const received = []
      assert.deepEqual(await replayTransfer(plan, (chunk) => received.push(Buffer.from(chunk))), plan.summary)
      assert.deepEqual(Buffer.concat(received), decode(plan.transmission.dataBase64))
      assert.deepEqual(csv, original)
      assert.deepEqual(config, configBefore)
      assert.deepEqual(scenario, scenarioBefore)
    }
    assert.deepEqual(readFileSync(join(fixtureDirectory, `normal-${channelCount}ch.csv`)), original)
  })
}

test('eight-channel fixture retains all 41 columns and 11 complete numeric rows', () => {
  const { csv, config, expected } = fixture(8)
  const rows = csv.toString('utf8').trimEnd().split('\n')
  assert.equal(config.frames, 11)
  assert.equal(expected.frames.length, 11)
  assert.equal(rows.length, 12)
  for (const row of rows) assert.equal(row.split(',').length, 41)
  assert.equal(rows[0].split(',').at(-1), 'ch7_iqa')
  assert.deepEqual(rows.at(-1).split(',').slice(-5), ['104', '-136', '147', '43', '127'])
  assertPlan(createTransferPlan(csv.toString('utf8'), config, scenarios[4]), csv, config, scenarios[4])
})

test('boundary mode splits the header, timestamp, comma and numeric row newline', () => {
  const { csv, config } = fixture(4)
  const plan = createTransferPlan(csv, config, scenarios[4])
  const text = csv.toString('utf8')
  const headerEnd = text.indexOf('\n')
  const firstRowStart = headerEnd + 1
  const firstComma = text.indexOf(',', firstRowStart)
  const rowEnd = text.indexOf('\n', firstRowStart)
  const offsets = new Set(plan.chunks.slice(1).map((chunk) => chunk.offset))
  assert.ok([...offsets].some((offset) => offset > 0 && offset < headerEnd))
  assert.ok(offsets.has(firstRowStart))
  assert.ok([...offsets].some((offset) => offset > firstRowStart && offset < firstComma))
  for (const offset of [firstComma, firstComma + 1, rowEnd, rowEnd + 1]) assert.ok(offsets.has(offset), `missing boundary at byte ${offset}`)
})

test('CRLF mode splits every CR from its following LF without duplicating terminators', () => {
  const { csv, config } = fixture(8)
  const plan = createTransferPlan(csv, config, scenarios[6])
  const transmitted = decode(plan.transmission.dataBase64)
  const offsets = new Set(plan.chunks.slice(1).map((chunk) => chunk.offset))
  let crlfCount = 0
  for (let index = 0; index < transmitted.length; index++) {
    if (transmitted[index] !== 13) continue
    assert.equal(transmitted[index + 1], 10)
    assert.ok(offsets.has(index + 1))
    crlfCount++
  }
  assert.equal(crlfCount, config.frames + 1)
  assert.equal(transmitted.length, csv.length + config.frames + 1)
})

for (const lineEnding of ['LF', 'CRLF']) {
  test(`row batches contain three complete physical rows, including the header (${lineEnding})`, () => {
    const { csv, config } = fixture(8)
    const plan = createTransferPlan(csv, config, { id: 'rows', lineEnding, mode: 'row-batches', rowsPerChunk: 3 })
    assert.equal(plan.chunks.length, 4)
    for (const chunk of plan.chunks) {
      const text = decode(chunk.dataBase64).toString('utf8')
      assert.equal(text.split('\n').length - 1, 3)
      assert.ok(text.endsWith(lineEnding === 'LF' ? '\n' : '\r\n'))
    }
  })
}

test('gap applies once after its specified chunk while CSV device timestamps stay unchanged', () => {
  const { csv, config } = fixture(4)
  const plan = createTransferPlan(csv, config, scenarios[7])
  assert.deepEqual(plan.chunks.slice(0, 5).map((chunk) => chunk.atMs), [0, 0, 0, 250, 250])
  assert.equal(plan.chunks.at(-1).atMs, 250)
  assert.equal(plan.summary.gapCount, 1)
  assert.deepEqual(Buffer.concat(plan.chunks.map((chunk) => decode(chunk.dataBase64))), csv)
})

test('replay awaits each callback, preserves order, and supplies independent byte buffers', async () => {
  const { csv, config } = fixture(1)
  const plan = createTransferPlan(csv, config, scenarios[7])
  const before = clone(plan)
  const received = []
  let active = false
  const summary = await replayTransfer(plan, async (bytes, metadata) => {
    assert.equal(active, false)
    active = true
    const index = received.length
    const { index: expectedIndex, offset, byteLength, atMs } = plan.chunks[index]
    assert.deepEqual(metadata, { index: expectedIndex, offset, byteLength, atMs })
    assert.ok(Buffer.isBuffer(bytes))
    received.push(Buffer.from(bytes))
    bytes.fill(0)
    await Promise.resolve()
    active = false
  })
  assert.equal(active, false)
  assert.deepEqual(summary, plan.summary)
  assert.deepEqual(plan, before)
  assert.deepEqual(Buffer.concat(received), csv)
  const secondReplay = []
  await replayTransfer(plan, (bytes) => secondReplay.push(bytes))
  assert.deepEqual(Buffer.concat(secondReplay), csv)
})

test('replay propagates callback failure and stops before the next chunk', async () => {
  const { csv, config } = fixture(1)
  const plan = createTransferPlan(csv, config, scenarios[2])
  const failure = new Error('injected mock receiver failure')
  const seen = []
  await assert.rejects(replayTransfer(plan, async (_bytes, { index }) => {
    seen.push(index)
    if (index === 1) throw failure
  }), (error) => error === failure)
  assert.deepEqual(seen, [0, 1])
})

test('a valid configuration with a different frame count drives the plan metadata', () => {
  const config = { channelCount: 2, frames: 5, startTimeMs: 0, intervalMs: 3 }
  const { csv } = generateNormalInput(config)
  const scenario = { id: 'short-time-boundaries', lineEnding: 'CRLF', mode: 'boundaries' }
  assertPlan(createTransferPlan(csv, config, scenario), csv, config, scenario)
})

const invalidScenarios = [
  ['missing id', { lineEnding: 'LF', mode: 'whole' }],
  ['unknown key', { id: 'bad', lineEnding: 'LF', mode: 'whole', delayMs: 1 }],
  ['unknown mode', { id: 'bad', lineEnding: 'LF', mode: 'sleep' }],
  ['unknown line ending', { id: 'bad', lineEnding: 'CR', mode: 'whole' }],
  ['zero chunk length', { id: 'bad', lineEnding: 'LF', mode: 'fixed-bytes', chunkBytes: 0 }],
  ['fractional chunk length', { id: 'bad', lineEnding: 'LF', mode: 'fixed-bytes', chunkBytes: 1.5 }],
  ['zero rows per chunk', { id: 'bad', lineEnding: 'LF', mode: 'row-batches', rowsPerChunk: 0 }],
  ['CRLF split using LF', { id: 'bad', lineEnding: 'LF', mode: 'crlf-split' }],
  ['gap without boundary', { id: 'bad', lineEnding: 'LF', mode: 'fixed-bytes', chunkBytes: 10, gapMs: 10 }],
  ['boundary without gap', { id: 'bad', lineEnding: 'LF', mode: 'fixed-bytes', chunkBytes: 10, gapAfterChunk: 0 }],
  ['zero gap', { id: 'bad', lineEnding: 'LF', mode: 'fixed-bytes', chunkBytes: 10, gapAfterChunk: 0, gapMs: 0 }],
  ['negative gap boundary', { id: 'bad', lineEnding: 'LF', mode: 'fixed-bytes', chunkBytes: 10, gapAfterChunk: -1, gapMs: 10 }],
  ['gap after the last chunk', { id: 'bad', lineEnding: 'LF', mode: 'whole', gapAfterChunk: 0, gapMs: 10 }],
  ['gap beyond the last chunk', { id: 'bad', lineEnding: 'LF', mode: 'whole', gapAfterChunk: 1, gapMs: 10 }]
]

for (const [name, scenario] of invalidScenarios) {
  test(`rejects scenario with ${name}`, () => {
    const { csv, config } = fixture(1)
    assert.throws(() => createTransferPlan(csv, config, scenario))
  })
}

test('rejects invalid normal configuration, mismatched headers/widths and truncated fixtures', () => {
  const { csv, config } = fixture(4)
  const scenario = scenarios[0]
  for (const invalid of [null, [], { ...config, frames: 0 }, { ...config, channelCount: 9 }, { ...config, extra: true }]) {
    assert.throws(() => createTransferPlan(csv, invalid, scenario))
  }
  const lines = csv.toString('utf8').trimEnd().split('\n')
  const mutations = [
    csv.subarray(0, csv.length - 1),
    Buffer.from(lines.slice(0, -1).join('\n') + '\n'),
    Buffer.from([lines[0].replace('ch0_dx', 'ch0_dy'), ...lines.slice(1)].join('\n') + '\n'),
    Buffer.from([lines[0], lines[1].split(',').slice(0, -1).join(','), ...lines.slice(2)].join('\n') + '\n'),
    Buffer.from([lines[0] + ',extra', ...lines.slice(1)].join('\n') + '\n')
  ]
  for (const invalid of mutations) assert.throws(() => createTransferPlan(invalid, config, scenario))
})

test('replay rejects altered data, byte offsets and truncated plans before receiving any chunk', async () => {
  const { csv, config } = fixture(1)
  const original = createTransferPlan(csv, config, scenarios[2])
  const mutations = [
    (plan) => { plan.chunks[0].dataBase64 = Buffer.from('different').toString('base64') },
    (plan) => { plan.chunks[1].offset++ },
    (plan) => { plan.chunks.pop() },
    (plan) => { plan.transmission.sha256 = '0'.repeat(64) }
  ]
  for (const mutate of mutations) {
    const plan = clone(original)
    mutate(plan)
    let received = false
    await assert.rejects(replayTransfer(plan, () => { received = true }))
    assert.equal(received, false)
  }
  await assert.rejects(replayTransfer(original, null))
})

test('suite resolves relative fixture paths from its config and preserves the supplied source files', async () => withTemp(async (directory) => {
  const { path, inputs, generated } = makeSuite(directory, { scenarios: scenarios.slice(0, 2) })
  const before = Object.fromEntries(Object.values(inputs).map((input) => [input, readFileSync(join(directory, input))]))
  const suite = await loadTransferSuite(path)
  assert.equal(suite.schemaVersion, 1)
  assert.equal(suite.scope, 'mock-transfer')
  assert.equal(suite.productCoreInvoked, false)
  assert.equal(suite.plans.length, 2)
  for (const [index, plan] of suite.plans.entries()) {
    assert.deepEqual(plan.inputs, inputs)
    assertPlan(plan, generated.csv, generated.expected.config, scenarios[index])
  }
  for (const [input, bytes] of Object.entries(before)) assert.deepEqual(readFileSync(join(directory, input)), bytes)
  assert.ok(!JSON.stringify(suite).includes(directory))
}))

test('committed suite covers 1/4/8 channels and all requested transfer behaviors', async () => {
  const suite = await loadTransferSuite(suitePath)
  const configuration = JSON.parse(readFileSync(suitePath, 'utf8'))
  assert.equal(suite.plans.length, configuration.fixtures.length * configuration.scenarios.length)
  assert.deepEqual([...new Set(suite.plans.map((plan) => plan.fixture.channelCount))].sort((a, b) => a - b), [1, 4, 8])
  for (const mode of ['whole', 'fixed-bytes', 'row-batches', 'boundaries', 'crlf-split']) {
    assert.ok(configuration.scenarios.some((scenario) => scenario.mode === mode))
  }
  assert.ok(configuration.scenarios.some((scenario) => scenario.gapMs > 0))
  assert.ok(configuration.scenarios.some((scenario) => scenario.lineEnding === 'LF'))
  assert.ok(configuration.scenarios.some((scenario) => scenario.lineEnding === 'CRLF'))
  for (const plan of suite.plans) {
    const { csv, config } = fixture(plan.fixture.channelCount)
    assertPlan(plan, csv, config, plan.scenario)
  }
})

test('suite rejects invalid schema, duplicate scenarios, unknown keys and invalid fixtures', async () => withTemp(async (directory) => {
  const { path, contents, inputs } = makeSuite(directory)
  const invalid = [
    null,
    { ...contents, schemaVersion: 2 },
    { ...contents, extra: true },
    { ...contents, fixtures: [] },
    { ...contents, scenarios: [] },
    { ...contents, scenarios: [...contents.scenarios, ...contents.scenarios] },
    { ...contents, fixtures: [{ ...inputs, extra: true }] },
    { ...contents, fixtures: [{ ...inputs, csv: 'missing.csv' }] }
  ]
  for (const value of invalid) {
    writeFileSync(path, JSON.stringify(value))
    await assert.rejects(async () => loadTransferSuite(path))
  }
  writeFileSync(path, JSON.stringify(contents))
  writeFileSync(join(directory, inputs.expected), JSON.stringify({ schemaVersion: 1, source: 'synthetic', config: {}, frames: [] }))
  await assert.rejects(async () => loadTransferSuite(path))
}))

test('CLI output is reproducible from another cwd, supports selection, and never writes the inputs', async () => withTemp((directory) => {
  const { path, inputs } = makeSuite(directory, { scenarios: scenarios.slice(0, 2) })
  const before = Object.fromEntries(Object.values(inputs).map((input) => [input, hash(readFileSync(join(directory, input)))]))
  const first = cli(['--config', path], { cwd: tmpdir() })
  const second = cli(['--config', path], { cwd: directory })
  assert.equal(first.status, 0, first.stderr)
  assert.equal(second.status, 0, second.stderr)
  assert.equal(first.stderr, '')
  assert.equal(first.stdout, second.stdout)
  assert.ok(!first.stdout.includes(directory))
  assert.equal(JSON.parse(first.stdout).plans.length, 2)
  const selected = cli(['--config', path, '--scenario', scenarios[1].id])
  assert.equal(selected.status, 0, selected.stderr)
  assert.deepEqual(JSON.parse(selected.stdout).plans.map((plan) => plan.scenario.id), [scenarios[1].id])
  for (const [input, sha256] of Object.entries(before)) assert.equal(hash(readFileSync(join(directory, input))), sha256)
}))

for (const args of [
  [],
  ['--config'],
  ['--config', suitePath, '--scenario'],
  ['--config', suitePath, '--scenario', 'does-not-exist'],
  ['--config', suitePath, '--unknown', 'value'],
  ['--config', suitePath, '--config', suitePath],
  ['--help', '--config', suitePath]
]) {
  test(`CLI rejects invalid arguments: ${args.join(' ') || '(none)'}`, () => {
    const result = cli(args)
    assert.equal(result.status, 1)
    assert.equal(result.stdout, '')
    assert.ok(result.stderr.length > 0)
  })
}

test('CLI --help prints usage without loading a suite', () => {
  const result = cli(['--help'])
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /--config/)
  assert.match(result.stdout, /--scenario/)
})
