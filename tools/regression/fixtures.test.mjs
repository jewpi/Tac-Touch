import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { test } from 'node:test'
import { URL, fileURLToPath } from 'node:url'
import { loadRegressionFixtures } from './fixtures.mjs'

const repoRoot = fileURLToPath(new URL('../../', import.meta.url))
const fixtureDirectory = 'tests/fixtures/sensor-csv'
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex')
const inputPaths = [1, 4, 8].flatMap((n) => [
  `normal-${n}ch.config.json`, `normal-${n}ch.csv`, `normal-${n}ch.expected.json`,
  `errors-${n}ch.csv`, `errors-${n}ch.expected.json`
].map((name) => `${fixtureDirectory}/${name}`))

function copyFixtures(t) {
  const root = mkdtempSync(join(tmpdir(), 'regression-fixtures-'))
  t.after(() => {
    assert.equal(dirname(root), resolve(tmpdir()))
    assert.ok(basename(root).startsWith('regression-fixtures-'))
    rmSync(root, { recursive: true, force: true })
  })
  mkdirSync(join(root, fixtureDirectory), { recursive: true })
  for (const path of inputPaths) copyFileSync(join(repoRoot, path), join(root, path))
  return root
}

function editOracle(root, id, edit) {
  const path = join(root, fixtureDirectory, `${id}.expected.json`)
  const value = JSON.parse(readFileSync(path, 'utf8'))
  edit(value)
  writeFileSync(path, JSON.stringify(value) + '\n')
}

function editCsv(root, id, edit) {
  const path = join(root, fixtureDirectory, `${id}.csv`)
  writeFileSync(path, edit(readFileSync(path, 'utf8')))
}

function suspectRow(rows, channel) {
  return rows.find((row) => row.suspectFailChannels?.length === 1 && row.suspectFailChannels[0] === channel)
}

function recoveryRow(rows, fault) {
  return rows.find((row) => row.recoversFrom === fault.id)
}

function useSuspectMetadata(oracle, kind) {
  // Exercise both the current !54 contract and the still-unmerged predecessor.
  const rename = (id) => id.replace(/read-failure|suspect-fail/g, kind)
  for (const row of oracle.rows) {
    row.id = rename(row.id)
    if (Object.hasOwn(row, 'recoversFrom')) row.recoversFrom = rename(row.recoversFrom)
    if (['suspect-fail', 'read-failure'].includes(row.fault?.kind)) row.fault.kind = kind
  }
}

test('loads six independent golden fixtures with correct frame, ignored, info and pending counts', () => {
  const fixtures = loadRegressionFixtures(repoRoot)
  assert.deepEqual(fixtures.map((fixture) => fixture.id), ['normal-1ch', 'errors-1ch', 'normal-4ch', 'errors-4ch', 'normal-8ch', 'errors-8ch'])
  const counts = (fixture) => ['frame', 'ignored', 'info', 'policy_pending']
    .map((type) => fixture.expectations.filter((row) => row.type === type).length)
  assert.deepEqual(fixtures.map(counts), [[8, 1, 0, 0], [15, 6, 1, 3], [8, 1, 0, 0], [23, 6, 1, 3], [11, 1, 0, 0], [31, 6, 1, 3]])
  assert.equal(fixtures.reduce((count, fixture) => count + fixture.policyPendingRows, 0), 9)
  assert.deepEqual(fixtures.map((fixture) => fixture.expectations.length), [9, 25, 9, 33, 12, 41])
})

test('normalizes CH7 raw values and device time without making an envelope or treating legacy ok as read success', () => {
  const fixture = loadRegressionFixtures(repoRoot).find((value) => value.id === 'normal-8ch')
  assert.deepEqual(fixture.expectations.at(-1).frame, {
    t_device_ms: 1100,
    channels: Array.from({ length: 8 }, (_, channel_id) => ({
      channel_id, dx: channel_id === 7 ? 104 : 0, dy: channel_id === 7 ? -136 : 0,
      frame_avg: 140 + channel_id, shutter: 36 + channel_id, iqa: 120 + channel_id,
      read_ok: null, suspect_fail: false, quality_state: 'not_evaluated'
    }))
  })
  for (const row of fixture.expectations.filter((value) => value.type === 'frame')) {
    assert.deepEqual(Object.keys(row.frame).sort(), ['channels', 't_device_ms'])
    for (const field of ['source', 'session', 'topic', 'seq', 't_host_us', 'msg_ver', 'payload']) assert.equal(Object.hasOwn(row.frame, field), false)
    assert.equal(row.frame.channels.every((channel) => channel.read_ok === null), true)
  }
})

test('preserves suspect CH7, recovery, nonsuspect IQA 255 and raw error lines with exact byte locations', () => {
  const fixture = loadRegressionFixtures(repoRoot).find((value) => value.id === 'errors-8ch')
  const failure = suspectRow(fixture.expectations, 7)
  assert.equal(failure.frame.channels[7].suspect_fail, true)
  assert.equal(failure.frame.channels[6].suspect_fail, false)
  assert.equal(failure.frame.channels[7].read_ok, null)
  assert.deepEqual(failure.fault.columns, [37, 38, 39, 40, 41])
  assert.equal(recoveryRow(fixture.expectations, failure).recoversFrom, failure.id)
  assert.equal(fixture.expectations.find((row) => row.id.startsWith('near-')).frame.channels[0].suspect_fail, false)
  assert.equal(fixture.expectations.find((row) => row.id === 'boundary-high').frame.channels.every((channel) => channel.iqa === 255 && !channel.suspect_fail), true)
  assert.equal(fixture.expectations.find((row) => row.id === 'blank').rawLine, '')
  assert.equal(fixture.expectations.find((row) => row.id === 'description').type, 'info')
  assert.equal(fixture.expectations.find((row) => row.id === 'missing-column').rawLine.split(',').length, 40)
  for (const row of fixture.expectations) {
    assert.equal(fixture.csv.subarray(row.byteOffset, row.byteOffset + row.byteLength).toString(), row.rawLine)
    assert.equal(fixture.csv[row.byteOffset + row.byteLength], 10)
  }
})

for (const kind of ['suspect-fail', 'read-failure']) {
  test(`preserves 1/4/8-channel suspect metadata, recovery and raw bytes with ${kind} fixture names`, (t) => {
    const root = copyFixtures(t)
    for (const count of [1, 4, 8]) editOracle(root, `errors-${count}ch`, (oracle) => useSuspectMetadata(oracle, kind))
    const before = inputPaths.map((path) => digest(readFileSync(join(root, path))))
    for (const fixture of loadRegressionFixtures(root).filter((item) => item.kind === 'errors')) {
      const suspects = fixture.expectations.filter((row) => row.suspectFailChannels?.length > 0)
      assert.equal(suspects.length, fixture.channelCount + (fixture.channelCount > 1 ? 1 : 0))
      for (let channel = 0; channel < fixture.channelCount; channel++) {
        const row = suspectRow(fixture.expectations, channel)
        assert.equal(row.id, `${kind}-ch${channel}`)
        assert.equal(row.fault.kind, kind)
        assert.deepEqual(row.fault.columns, Array.from({ length: 5 }, (_, index) => 2 + 5 * channel + index))
        assert.equal(row.frame.channels[channel].read_ok, null)
        assert.equal(row.frame.channels[channel].suspect_fail, true)
        const recovery = recoveryRow(fixture.expectations, row)
        assert.equal(recovery.id, `recover-${row.id}`)
        assert.equal(recovery.lineNumber, row.lineNumber + 1)
        assert.ok(recovery.frame.channels.every((item) => item.read_ok === null && !item.suspect_fail))
      }
      if (fixture.channelCount > 1) {
        const all = fixture.expectations.find((row) => row.id === `${kind}-all`)
        assert.equal(all.fault.kind, kind)
        assert.deepEqual(all.fault.channels, Array.from({ length: fixture.channelCount }, (_, channel) => channel))
        assert.equal(recoveryRow(fixture.expectations, all).id, `recover-${kind}-all`)
      }
      assert.equal(fixture.expectations.find((row) => row.id === `near-${kind}`).frame.channels[0].suspect_fail, false)
      assert.equal(fixture.policyPendingRows, 3)
    }
    assert.deepEqual(inputPaths.map((path) => digest(readFileSync(join(root, path)))), before)
  })
}

test('retains three unresolved policies per error fixture without exposing proposedExpected as a pass criterion', (t) => {
  const root = copyFixtures(t)
  editOracle(root, 'errors-1ch', (oracle) => {
    for (const row of oracle.rows.filter((value) => value.category === 'pending')) row.proposedExpected = { type: 'frame', frame: 'not an accepted oracle' }
  })
  for (const fixture of loadRegressionFixtures(root).filter((value) => value.kind === 'errors')) {
    const pending = fixture.expectations.filter((row) => row.type === 'policy_pending')
    assert.equal(pending.length, 3)
    assert.deepEqual(pending.filter((row) => row.fault.kind === 'header-width-mismatch').map((row) => row.fault.actualChannels), [2, 3])
    for (const row of pending) {
      assert.equal(row.policyStatus, 'proposed-pc-review')
      assert.equal(Object.hasOwn(row, 'frame'), false)
      assert.equal(Object.hasOwn(row, 'proposedExpected'), false)
    }
  }
})

test('reports actual input hashes and leaves all golden source bytes untouched across calls', () => {
  const before = inputPaths.map((path) => digest(readFileSync(join(repoRoot, path))))
  const fixtures = loadRegressionFixtures(repoRoot)
  for (const fixture of fixtures) {
    assert.ok(Buffer.isBuffer(fixture.csv))
    for (const key of ['csv', 'config', 'expected']) assert.equal(fixture.hashes[key], digest(readFileSync(join(repoRoot, fixture.input[key]))))
  }
  fixtures[0].csv.fill(0)
  fixtures[0].normalConfig.frames = 999
  assert.equal(loadRegressionFixtures(repoRoot)[0].normalConfig.frames, 8)
  assert.deepEqual(inputPaths.map((path) => digest(readFileSync(join(repoRoot, path)))), before)
})

const malformedOracles = [
  ['unsupported normal version', 'normal-1ch', (value) => { value.schemaVersion = 2 }, /schemaVersion 1/],
  ['non-synthetic source', 'normal-1ch', (value) => { value.source = 'sensor:mcu0' }, /synthetic/],
  ['normal config mismatch', 'normal-1ch', (value) => { value.config.frames++ }, /oracle config/],
  ['missing channel field', 'normal-1ch', (value) => { delete value.frames[0].channels[0].dx }, /missing dx/],
  ['fractional displacement', 'normal-1ch', (value) => { value.frames[0].channels[0].dx = 0.5 }, /integer between -2048 and 2047/],
  ['out-of-range displacement', 'normal-1ch', (value) => { value.frames[0].channels[0].dy = -2049 }, /integer between -2048 and 2047/],
  ['out-of-range quality', 'normal-1ch', (value) => { value.frames[0].channels[0].iqa = 256 }, /integer between 0 and 255/],
  ['legacy ok inconsistent with normal tuple', 'normal-1ch', (value) => { value.frames[0].channels[0].ok = false }, /normal ok/],
  ['wrong normal channel count', 'normal-8ch', (value) => { value.frames[0].channels.pop() }, /channel count/],
  ['wrong normal device time', 'normal-1ch', (value) => { value.frames[0].timeMs++ }, /device time/],
  ['oracle/raw value mismatch', 'normal-1ch', (value) => { value.frames[0].channels[0].shutter++ }, /CSV value differs/],
  ['unsupported error version', 'errors-1ch', (value) => { value.schemaVersion = 1 }, /schemaVersion 2/],
  ['error normalConfig mismatch', 'errors-1ch', (value) => { value.normalConfig.intervalMs++ }, /normalConfig/],
  ['omitted error row', 'errors-1ch', (value) => { value.rows.pop() }, /CSV row count/],
  ['duplicate row id', 'errors-1ch', (value) => { value.rows[1].id = value.rows[0].id }, /duplicate row id/],
  ['wrong row mapping', 'errors-1ch', (value) => { value.rows[1].lineNumber = 3 }, /lineNumber/],
  ['missing expected field', 'errors-1ch', (value) => { delete value.rows[2].expected }, /missing expected/],
  ['missing CSV read state', 'errors-1ch', (value) => { delete value.rows[2].expected.frame.channels[0].read_ok }, /missing read_ok/],
  ['legacy ok incorrectly used for read_ok', 'errors-1ch', (value) => { value.rows[2].expected.frame.channels[0].read_ok = true }, /read_ok must be null/],
  ['IQA alone mislabelled as failure', 'errors-1ch', (value) => { value.rows.find((row) => row.id.startsWith('near-')).expected.frame.channels[0].suspect_fail = true }, /five-field tuple/],
  ['quality threshold invented', 'errors-1ch', (value) => { value.rows[2].expected.frame.channels[0].quality_state = 'ok' }, /not_evaluated/],
  ['wrong source frame index', 'errors-1ch', (value) => { value.rows[2].sourceFrameIndex = 1 }, /sourceFrameIndex/],
  ['wrong fault channel', 'errors-1ch', (value) => { suspectRow(value.rows, 0).fault.channel = 1 }, /integer between 0 and 0/],
  ['missing suspect fault metadata', 'errors-1ch', (value) => { delete suspectRow(value.rows, 0).fault }, /missing suspect-fail fault/],
  ['unrecognized suspect fault kind', 'errors-1ch', (value) => { suspectRow(value.rows, 0).fault.kind = 'confirmed-read-failure' }, /missing suspect-fail fault/],
  ['wrong fault column', 'errors-1ch', (value) => { value.rows.find((row) => row.id === 'nonnumeric-channel').fault.column = 3 }, /field\/channel/],
  ['dangling recovery', 'errors-1ch', (value) => { recoveryRow(value.rows, suspectRow(value.rows, 0)).recoversFrom = 'absent' }, /recovery/],
  ['missing recovery', 'errors-1ch', (value) => { delete recoveryRow(value.rows, suspectRow(value.rows, 0)).recoversFrom }, /missing recoversFrom/],
  ['pending policy promoted to ignored', 'errors-1ch', (value) => { value.rows.find((row) => row.category === 'pending').expected = { type: 'ignored' } }, /pending policy/],
  ['pending status omitted', 'errors-1ch', (value) => { delete value.rows.find((row) => row.category === 'pending').policyStatus }, /pending policy/],
  ['pending counted as passed frame', 'errors-1ch', (value) => { value.summary.referenceFrameCount += value.summary.pendingLineCount }, /summary/],
  ['suspect count inconsistent', 'errors-1ch', (value) => { suspectRow(value.rows, 0).suspectFailChannels = [] }, /tuple positions/]
]

for (const [name, id, edit, message] of malformedOracles) {
  for (const kind of id.startsWith('errors-') ? ['suspect-fail', 'read-failure'] : [null]) {
    test(`rejects ${name} in copied oracle${kind ? ` with ${kind} metadata` : ''}`, (t) => {
      const root = copyFixtures(t)
      if (kind) editOracle(root, id, (oracle) => useSuspectMetadata(oracle, kind))
      editOracle(root, id, edit)
      assert.throws(() => loadRegressionFixtures(root), message)
    })
  }
}

test('rejects corrupted original CSV without rebuilding or silently repairing its supplied expectation', (t) => {
  const root = copyFixtures(t)
  editCsv(root, 'normal-1ch', (csv) => csv.replace('1000,0,0,140,36,120', '1000,1,0,140,36,120'))
  assert.throws(() => loadRegressionFixtures(root), /CSV value differs from oracle/)
})

test('rejects altered error fault location instead of accepting metadata that names a different token', (t) => {
  const root = copyFixtures(t)
  editCsv(root, 'errors-1ch', (csv) => csv.replace('abc', '123'))
  assert.throws(() => loadRegressionFixtures(root), /nonnumeric fault does not identify/)
})

test('rejects CRLF originals while retaining the existing LF fixture bytes', (t) => {
  const root = copyFixtures(t)
  editCsv(root, 'normal-1ch', (csv) => csv.replaceAll('\n', '\r\n'))
  assert.throws(() => loadRegressionFixtures(root), /ASCII CSV with LF/)
})

test('rejects malformed shared normal config before attempting a fixture interpretation', (t) => {
  const root = copyFixtures(t)
  const path = join(root, fixtureDirectory, 'normal-1ch.config.json')
  const config = JSON.parse(readFileSync(path, 'utf8'))
  config.frames = 8.5
  writeFileSync(path, JSON.stringify(config))
  assert.throws(() => loadRegressionFixtures(root), /frames: expected an integer/)
})

test('identifies the malformed JSON source path without changing the source', (t) => {
  const root = copyFixtures(t)
  const path = join(root, fixtureDirectory, 'errors-1ch.expected.json')
  writeFileSync(path, '{not-json}\n')
  assert.throws(() => loadRegressionFixtures(root), /errors-1ch\.expected\.json: invalid JSON/)
  assert.equal(readFileSync(path, 'utf8'), '{not-json}\n')
})
