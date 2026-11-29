import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { test } from 'node:test'
import { URL, fileURLToPath } from 'node:url'
import { captureRawFile, captureRawStream, readRawCapture } from './raw-capture.mjs'
import { createTestSession, finishTestSession, readTestSession } from './session-metadata.mjs'

const cliPath = fileURLToPath(new URL('./raw-capture-cli.mjs', import.meta.url))
const fixtureRoot = fileURLToPath(new URL('../../tests/fixtures/sensor-csv/', import.meta.url))
const SESSION_A = '11111111-1111-4111-8111-111111111111'
const SESSION_B = '22222222-2222-4222-8222-222222222222'
const RECORD_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const RECORD_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const RECORD_C = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const START = '2026-10-25T00:00:00.000Z'
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex')

async function withTemp(run) {
  const directory = mkdtempSync(join(tmpdir(), 'raw capture tests-'))
  try { return await run(directory) } finally { rmSync(directory, { recursive: true, force: true }) }
}

function session(directory, { id = SESSION_A, channelCount = 1, unknown = false } = {}) {
  return createTestSession(directory, {
    core_session: 'independent-test-core',
    provenance: { kind: 'synthetic', reference: 'unit-test literal; no hardware' },
    equipment: {
      host_os: null,
      devices: [{ device_key: 'mock0', model: null, source: unknown ? null : 'sensor:mock0', port: null, device_id: null, source_profile: unknown ? null : 'csv', channel_ids: Array.from({ length: channelCount }, (_, index) => index) }]
    },
    versions: { code: null, firmware: null, configuration: null }, notes: null
  }, { testSessionId: id, startedAt: START })
}

function clock(stamps) {
  let calls = 0
  const value = {
    domain: 'literal-clock', description: 'Independent unit-test monotonic clock',
    now() {
      const index = calls++
      if (stamps) {
        assert.ok(index < stamps.length, 'Unexpected extra clock read')
        return { ...stamps[index] }
      }
      return { received_at: '2026-10-25T00:10:00.000Z', received_monotonic_us: 1000 + index * 10 }
    }
  }
  Object.defineProperty(value, 'calls', { get: () => calls })
  return value
}

async function* stream(chunks) {
  for (const chunk of chunks) yield chunk
}

function options(extra = {}) {
  return { deviceKey: 'mock0', recordingId: RECORD_A, clock: clock(), ...extra }
}

function indexRows(result) {
  const text = readFileSync(result.indexPath, 'utf8')
  return text === '' ? [] : text.trimEnd().split('\n').map((line) => JSON.parse(line))
}

async function assertRecording(result, original, chunks, metadata) {
  assert.equal(basename(result.directory), result.manifest.recording_id)
  assert.equal(result.rawPath, join(result.directory, 'raw.bin'))
  assert.equal(result.indexPath, join(result.directory, 'chunks.ndjson'))
  assert.deepEqual(readdirSync(result.directory).sort(), ['capture-result.json', 'chunks.ndjson', 'raw.bin', 'recording.json'])
  assert.deepEqual(readFileSync(result.rawPath), original)
  const manifest = result.manifest
  assert.equal(manifest.schemaVersion, 1)
  assert.equal(manifest.scope, 'test-raw-capture')
  assert.equal(manifest.status, 'completed')
  assert.equal(manifest.writers_closed, true)
  assert.equal(manifest.test_session_id, metadata.test_session_id)
  assert.equal(manifest.core_session, metadata.core_session)
  assert.deepEqual(manifest.device, {
    device_key: 'mock0', source: metadata.equipment.devices[0].source,
    source_profile: metadata.equipment.devices[0].source_profile
  })
  assert.deepEqual(manifest.files, { raw: 'raw.bin', index: 'chunks.ndjson' })
  assert.deepEqual(manifest.integrity, {
    byte_length: original.length, chunk_count: chunks.length, sha256: hash(original),
    index_sha256: hash(readFileSync(result.indexPath))
  })
  const rows = indexRows(result)
  assert.equal(rows.length, chunks.length)
  let offset = 0
  for (const [index, row] of rows.entries()) {
    assert.equal(row.recording_id, manifest.recording_id)
    assert.equal(row.test_session_id, metadata.test_session_id)
    assert.equal(row.clock_domain, manifest.clock.domain)
    assert.equal(row.chunk_index, index)
    assert.equal(row.byte_offset, offset)
    assert.equal(row.byte_length, chunks[index].byteLength)
    assert.equal(row.elapsed_us, row.received_monotonic_us - manifest.recording_started_monotonic_us)
    offset += row.byte_length
  }
  assert.equal(offset, original.length)
  assert.deepEqual(JSON.parse(readFileSync(join(result.directory, 'recording.json'), 'utf8')), manifest)
  const verified = await readRawCapture(result.directory)
  assert.equal(verified.verified, true)
  assert.deepEqual(verified.manifest, manifest)
  assert.equal(verified.rawPath, result.rawPath)
  assert.equal(verified.indexPath, result.indexPath)
}

function cli(args, { preload } = {}) {
  const imports = preload ? ['--import', `data:text/javascript,${encodeURIComponent(preload)}`] : []
  const result = spawnSync(process.execPath, [...imports, cliPath, ...args], { encoding: 'utf8' })
  assert.ifError(result.error)
  return result
}

function assertCliFailure(result) {
  assert.equal(result.status, 2)
  assert.equal(result.stdout, '')
  assert.equal(JSON.parse(result.stderr).status, 'error')
}

for (const channelCount of [1, 4, 8]) {
  test(`mock ${channelCount}-channel fixture preserves exact source bytes and chunk positions`, async () => withTemp(async (directory) => {
    const prepared = session(directory, { channelCount })
    const metadataBefore = readFileSync(join(prepared.directory, 'metadata.json'))
    const fixturePath = join(fixtureRoot, `normal-${channelCount}ch.csv`)
    const original = readFileSync(fixturePath)
    const chunks = [original.subarray(0, 2), original.subarray(2, 13), original.subarray(13)]
    const timer = clock()
    const result = await captureRawStream(prepared.directory, stream(chunks), options({ clock: timer }))
    await assertRecording(result, original, chunks, prepared.metadata)
    assert.equal(timer.calls, chunks.length + 2)
    assert.deepEqual(indexRows(result).map((row) => row.received_monotonic_us), [1010, 1020, 1030])
    assert.deepEqual(readFileSync(fixturePath), original)
    assert.deepEqual(readFileSync(join(prepared.directory, 'metadata.json')), metadataBefore)
  }))
}

test('CRLF, empty/truncated lines, NUL and invalid UTF-8 are raw bytes rather than parsed CSV', async () => withTemp(async (directory) => {
  const prepared = session(directory)
  const first = Buffer.from('time_ms,dx\r\n\r\n7,')
  const view = new Uint8Array([9, 0, 0xff, 13, 10, 8]).subarray(1, 5)
  const last = Buffer.from([0xc3])
  const chunks = [first.subarray(0, first.length - 1), first.subarray(first.length - 1), view, last]
  const original = Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)))
  const result = await captureRawStream(prepared.directory, stream(chunks), options())
  await assertRecording(result, original, chunks, prepared.metadata)
}))

test('an empty source and a delivered zero-byte receipt have distinct chunk counts', async () => withTemp(async (directory) => {
  const prepared = session(directory, { unknown: true })
  const empty = await captureRawStream(prepared.directory, stream([]), options())
  await assertRecording(empty, Buffer.alloc(0), [], prepared.metadata)
  const zero = await captureRawStream(prepared.directory, stream([Buffer.alloc(0)]), options({ recordingId: RECORD_B }))
  await assertRecording(zero, Buffer.alloc(0), [Buffer.alloc(0)], prepared.metadata)
  assert.equal(empty.manifest.integrity.chunk_count, 0)
  assert.equal(zero.manifest.integrity.chunk_count, 1)
  assert.deepEqual(zero.manifest.device, { device_key: 'mock0', source: null, source_profile: null })
}))

test('separate recordings and test sessions retain independent IDs without rewriting metadata', async () => withTemp(async (directory) => {
  const firstSession = session(directory)
  const secondSession = session(directory, { id: SESSION_B })
  const first = await captureRawStream(firstSession.directory, stream([Buffer.from('A')]), options())
  const second = await captureRawStream(firstSession.directory, stream([Buffer.from('B')]), options({ recordingId: RECORD_B }))
  const third = await captureRawStream(secondSession.directory, stream([Buffer.from('C')]), options({ recordingId: RECORD_C }))
  assert.equal(new Set([first.directory, second.directory, third.directory]).size, 3)
  assert.equal(first.manifest.test_session_id, second.manifest.test_session_id)
  assert.notEqual(first.manifest.test_session_id, third.manifest.test_session_id)
  assert.equal(first.manifest.core_session, third.manifest.core_session)
  assert.deepEqual(readTestSession(firstSession.directory), firstSession)
  assert.deepEqual(readTestSession(secondSession.directory), secondSession)
}))

test('wall-clock reversal is preserved while elapsed time uses only the declared monotonic clock', async () => withTemp(async (directory) => {
  const prepared = session(directory)
  const stamps = [
    { received_at: '2026-10-25T00:10:00Z', received_monotonic_us: 1000 },
    { received_at: '2026-10-25T00:09:59Z', received_monotonic_us: 1100 },
    { received_at: '2026-10-25T00:09:58Z', received_monotonic_us: 1100 },
    { received_at: '2026-10-25T00:09:57Z', received_monotonic_us: 1300 }
  ]
  const result = await captureRawStream(prepared.directory, stream([Buffer.from('A'), Buffer.from('B')]), options({ clock: clock(stamps) }))
  assert.deepEqual(indexRows(result).map((row) => [row.received_at, row.elapsed_us]), [[stamps[1].received_at, 100], [stamps[2].received_at, 100]])
  assert.equal(result.manifest.recording_ended_at, stamps[3].received_at)
  assert.equal((await readRawCapture(result.directory)).verified, true)
}))

test('adapter-received timestamps are preserved and the supplied clock is sampled only at start/end', async () => withTemp(async (directory) => {
  const prepared = session(directory)
  const timer = clock([
    { received_at: '2026-10-25T00:10:00Z', received_monotonic_us: 1000 },
    { received_at: '2026-10-25T00:10:03Z', received_monotonic_us: 1300 }
  ])
  const packets = [
    { bytes: Buffer.from('A\r'), received_at: '2026-10-25T09:10:01+09:00', received_monotonic_us: 1100 },
    { bytes: Buffer.from('\nB'), received_at: '2026-10-25T00:10:02Z', received_monotonic_us: 1200 }
  ]
  const result = await captureRawStream(prepared.directory, stream(packets), options({ clock: timer, timingPoint: 'adapter-received', inputKind: 'receiver-adapter' }))
  await assertRecording(result, Buffer.from('A\r\nB'), packets.map((packet) => packet.bytes), prepared.metadata)
  assert.equal(timer.calls, 2)
  assert.deepEqual(indexRows(result).map((row) => [row.received_at, row.received_monotonic_us]), packets.map((packet) => [packet.received_at, packet.received_monotonic_us]))
  assert.equal(result.manifest.clock.timing_point, 'adapter-received')
}))

test('adapter timing requires an actual custom clock rather than a null or undefined property', async () => withTemp(async (directory) => {
  const prepared = session(directory)
  for (const [id, value] of [[RECORD_A, undefined], [RECORD_B, null]]) {
    async function* packets() {
      yield { bytes: Buffer.from('x'), received_at: new Date().toISOString(), received_monotonic_us: Number(process.hrtime.bigint() / 1000n) }
    }
    await assert.rejects(captureRawStream(prepared.directory, packets(), options({
      recordingId: id, inputKind: 'receiver-adapter', timingPoint: 'adapter-received', clock: value
    })))
  }
}))

test('invalid static capture options are rejected before creating recording artifacts', async () => withTemp(async (directory) => {
  const prepared = session(directory)
  for (const extra of [
    { inputKind: 'physical-pass' },
    { inputKind: 'receiver-adapter', timingPoint: 'collector-observed' },
    { timingPoint: 'guessed-wall-time' },
    { clock: { ...clock(), domain: 'invalid clock domain' } },
    { clock: { ...clock(), description: '' } },
    { inputReference: '' },
    { inputReference: 33 },
    { recordingId: '../escape' }
  ]) {
    await assert.rejects(captureRawStream(prepared.directory, stream([]), options(extra)))
    assert.equal(existsSync(join(prepared.directory, 'recordings')), false)
    assert.equal(existsSync(join(prepared.directory, '.metadata.lock')), false)
  }
  assert.deepEqual(readTestSession(prepared.directory), prepared)
}))

test('invalid source values and missing adapter timestamps reject rather than decoding or inventing bytes', async () => withTemp(async (directory) => {
  const prepared = session(directory)
  for (const [id, chunks, extra, errorMessage] of [
    [RECORD_A, ['text is not raw bytes'], {}, /A raw chunk/],
    [RECORD_B, [{ bytes: Buffer.from('x') }], { inputKind: 'receiver-adapter', timingPoint: 'adapter-received' }, /adapter item.received_at: missing field/],
    [RECORD_C, [Buffer.from('x')], { inputKind: 'receiver-adapter', timingPoint: 'adapter-received' }, /adapter item.bytes: missing field/]
  ]) {
    await assert.rejects(captureRawStream(prepared.directory, stream(chunks), options({ recordingId: id, ...extra })), errorMessage)
    const manifestPath = join(prepared.directory, 'recordings', id, 'recording.json')
    assert.equal(JSON.parse(readFileSync(manifestPath, 'utf8')).status, 'recording')
  }
  assert.equal(existsSync(join(prepared.directory, '.metadata.lock')), false)
}))

test('monotonic stamps before start or moving backwards cannot publish a completed recording', async () => withTemp(async (directory) => {
  const prepared = session(directory)
  for (const [id, values] of [[RECORD_A, [1000, 999, 1300]], [RECORD_B, [1000, 1100, 1099, 1300]], [RECORD_C, [1000, 1100, 1099]]]) {
    const chunks = id === RECORD_B ? [Buffer.from('a'), Buffer.from('b')] : [Buffer.from('a')]
    const stamps = values.map((value) => ({ received_at: '2026-10-25T00:10:00Z', received_monotonic_us: value }))
    await assert.rejects(captureRawStream(prepared.directory, stream(chunks), options({ recordingId: id, clock: clock(stamps) })), (error) => {
      assert.doesNotMatch(error.message, /Unexpected extra clock read/)
      return true
    })
    const manifestPath = join(prepared.directory, 'recordings', id, 'recording.json')
    if (existsSync(manifestPath)) assert.notEqual(JSON.parse(readFileSync(manifestPath, 'utf8')).status, 'completed')
  }
}))

test('capture holds the shared session lock against finish and another collector until EOF', async () => withTemp(async (directory) => {
  const prepared = session(directory)
  let announce
  let resume
  const active = new Promise((resolve) => { announce = resolve })
  const continuation = new Promise((resolve) => { resume = resolve })
  async function* paused() {
    yield Buffer.from('A')
    announce()
    await continuation
    yield Buffer.from('B')
  }
  const pending = captureRawStream(prepared.directory, paused(), options())
  try {
    await active
    assert.ok(existsSync(join(prepared.directory, '.metadata.lock')))
    assert.throws(() => finishTestSession(prepared.directory), (error) => error.code === 'session_busy')
    await assert.rejects(captureRawStream(prepared.directory, stream([]), options({ recordingId: RECORD_B })))
    assert.deepEqual(readTestSession(prepared.directory), prepared)
  } finally { resume() }
  const result = await pending
  assert.deepEqual(readFileSync(result.rawPath), Buffer.from('AB'))
  assert.equal(existsSync(join(prepared.directory, '.metadata.lock')), false)
  const finished = finishTestSession(prepared.directory, { endedAt: '2026-10-25T00:11:00Z' })
  assert.equal(finished.metadata.ended_at, '2026-10-25T00:11:00Z')
  assert.equal((await readRawCapture(result.directory)).verified, true)
}))

test('finished sessions and unknown device keys refuse capture without changing session metadata', async () => withTemp(async (directory) => {
  const prepared = session(directory)
  await assert.rejects(captureRawStream(prepared.directory, stream([]), options({ deviceKey: 'other' })))
  finishTestSession(prepared.directory, { endedAt: '2026-10-25T00:01:00Z' })
  const before = readFileSync(join(prepared.directory, 'metadata.json'))
  await assert.rejects(captureRawStream(prepared.directory, stream([]), options()))
  assert.deepEqual(readFileSync(join(prepared.directory, 'metadata.json')), before)
}))

test('existing recording output is immutable on an ID collision', async () => withTemp(async (directory) => {
  const prepared = session(directory)
  const first = await captureRawStream(prepared.directory, stream([Buffer.from('preserve')]), options())
  const before = Object.fromEntries(['raw.bin', 'chunks.ndjson', 'recording.json'].map((name) => [name, readFileSync(join(first.directory, name))]))
  await assert.rejects(captureRawStream(prepared.directory, stream([Buffer.from('replace')]), options()))
  for (const [name, bytes] of Object.entries(before)) assert.deepEqual(readFileSync(join(first.directory, name)), bytes)
  assert.equal((await readRawCapture(first.directory)).verified, true)
}))

test('source failure retains partial bytes, refuses verified completion and releases the session lock', async () => withTemp(async (directory) => {
  const prepared = session(directory)
  const failure = new Error('injected source interruption')
  let sourceClosed = false
  async function* broken() {
    try { yield Buffer.from('partial\r'); throw failure } finally { sourceClosed = true }
  }
  await assert.rejects(captureRawStream(prepared.directory, broken(), options()), (error) => error !== failure && error.cause === failure)
  const recording = join(prepared.directory, 'recordings', RECORD_A)
  assert.deepEqual(readFileSync(join(recording, 'raw.bin')), Buffer.from('partial\r'))
  assert.notEqual(JSON.parse(readFileSync(join(recording, 'recording.json'), 'utf8')).status, 'completed')
  await assert.rejects(readRawCapture(recording))
  assert.equal(sourceClosed, true)
  assert.equal(existsSync(join(prepared.directory, '.metadata.lock')), false)
  assert.equal((await captureRawStream(prepared.directory, stream([]), options({ recordingId: RECORD_B }))).manifest.status, 'completed')
}))

for (const [name, protect] of [
  ['normal', (error) => error],
  ['frozen', (error) => Object.freeze(error)],
  ['sealed', (error) => Object.seal(error)],
  ['read-only diagnostics', (error) => Object.defineProperties(error, {
    directory: { value: 'receiver-owned-directory', writable: false },
    cleanupErrors: { value: Object.freeze(['receiver-owned-cleanup']), writable: false },
    captureResult: { value: Object.freeze({ source: 'receiver' }), writable: false }
  })]
]) {
  test(`capture wraps ${name} source errors without mutating their identity or diagnostics`, async () => withTemp(async (directory) => {
    const prepared = session(directory)
    const upstreamCause = new Error('underlying receiver cause')
    const original = Object.assign(new TypeError('receiver interrupted', { cause: upstreamCause }), { code: 'ERECEIVER' })
    const originalStack = original.stack
    protect(original)
    const descriptors = Object.getOwnPropertyDescriptors(original)
    async function* broken() { yield Buffer.from('partial'); throw original }
    const recording = join(prepared.directory, 'recordings', RECORD_A)
    await assert.rejects(captureRawStream(prepared.directory, broken(), options()), (error) => {
      assert.notEqual(error, original)
      assert.equal(error.cause, original)
      assert.equal(error.cause.cause, upstreamCause)
      assert.equal(error.name, 'TypeError')
      assert.equal(error.code, 'ERECEIVER')
      assert.equal(error.message, 'receiver interrupted')
      assert.equal(error.stack, originalStack)
      assert.equal(error.directory, recording)
      return true
    })
    assert.deepEqual(Object.getOwnPropertyDescriptors(original), descriptors)
    assert.deepEqual(readFileSync(join(recording, 'raw.bin')), Buffer.from('partial'))
    await assert.rejects(readRawCapture(recording))
    assert.equal(existsSync(join(prepared.directory, '.metadata.lock')), false)
    assert.equal((await captureRawStream(prepared.directory, stream([]), options({ recordingId: RECORD_B }))).manifest.status, 'completed')
  }))
}

for (const value of [undefined, null, false, 0, '', 'receiver interrupted']) {
  test(`capture preserves a non-Error thrown value (${String(value)}) as its cause`, async () => withTemp(async (directory) => {
    const prepared = session(directory)
    async function* broken() { yield Buffer.from('partial'); throw value }
    await assert.rejects(captureRawStream(prepared.directory, broken(), options()), (error) => {
      assert.ok(error instanceof Error)
      assert.equal(error.cause, value)
      assert.equal(error.message, String(value))
      assert.equal(error.directory, join(prepared.directory, 'recordings', RECORD_A))
      return true
    })
    const recording = join(prepared.directory, 'recordings', RECORD_A)
    assert.deepEqual(readFileSync(join(recording, 'raw.bin')), Buffer.from('partial'))
    assert.notEqual(JSON.parse(readFileSync(join(recording, 'recording.json'), 'utf8')).status, 'completed')
    assert.equal(existsSync(join(prepared.directory, '.metadata.lock')), false)
  }))
}

test('file input with seven-byte reads preserves binary content and explicit provenance', async () => withTemp(async (directory) => {
  const prepared = session(directory)
  const inputPath = join(directory, 'literal input.bin')
  const original = Buffer.from([0, 255, 65, 13, 10, 0xc3, 66, 67, 68, 10, 69, 70, 71, 72, 73, 74])
  writeFileSync(inputPath, original)
  const result = await captureRawFile(prepared.directory, inputPath, options({ chunkBytes: 7, inputReference: 'independent literal binary' }))
  await assertRecording(result, original, [original.subarray(0, 7), original.subarray(7, 14), original.subarray(14)], prepared.metadata)
  assert.deepEqual(result.manifest.input, { kind: 'file', reference: 'independent literal binary' })
  assert.deepEqual(readFileSync(inputPath), original)
}))

test('reader detects byte tampering and rehashed index/identity inconsistencies', async () => withTemp(async (directory) => {
  const prepared = session(directory)
  const result = await captureRawStream(prepared.directory, stream([Buffer.from('AB'), Buffer.from('CD')]), options())
  const manifestPath = join(result.directory, 'recording.json')
  const originalManifest = readFileSync(manifestPath)
  const originalIndex = readFileSync(result.indexPath)
  const originalRaw = readFileSync(result.rawPath)
  for (const mutate of [
    () => { writeFileSync(result.rawPath, Buffer.from('XBCD')) },
    (manifest) => {
      const rows = originalIndex.toString('utf8').trimEnd().split('\n').map((line) => JSON.parse(line))
      rows[1].byte_offset = 1
      const bytes = Buffer.from(rows.map((row) => JSON.stringify(row)).join('\n') + '\n')
      writeFileSync(result.indexPath, bytes)
      manifest.integrity.index_sha256 = hash(bytes)
    },
    (manifest) => { manifest.device.source = 'sensor:other' },
    (manifest) => { manifest.status = 'recording'; manifest.writers_closed = false }
  ]) {
    const manifest = JSON.parse(originalManifest)
    mutate(manifest)
    writeFileSync(manifestPath, JSON.stringify(manifest))
    await assert.rejects(readRawCapture(result.directory))
    writeFileSync(result.rawPath, originalRaw)
    writeFileSync(result.indexPath, originalIndex)
    writeFileSync(manifestPath, originalManifest)
  }
  assert.equal((await readRawCapture(result.directory)).verified, true)
}))

test('CLI file capture and verified read return structured JSON through paths with spaces', async () => withTemp((directory) => {
  const prepared = session(directory)
  const inputPath = join(directory, 'raw input.bin')
  const original = Buffer.from('header\r\n\r\ntruncated,\0\xff', 'latin1')
  writeFileSync(inputPath, original)
  const captured = cli(['capture-file', '--session', prepared.directory, '--input', inputPath, '--device', 'mock0', '--chunk-bytes', '7'])
  assert.equal(captured.status, 0, captured.stderr)
  const first = JSON.parse(captured.stdout)
  assert.deepEqual(readFileSync(first.rawPath), original)
  const read = cli(['read', '--recording', first.directory])
  assert.equal(read.status, 0, read.stderr)
  const verified = JSON.parse(read.stdout)
  assert.equal(verified.verified, true)
  assert.deepEqual(verified.manifest, first.manifest)
}))

test('CLI invalid commands, missing inputs and invalid chunk sizes fail with JSON exit 2', async () => withTemp((directory) => {
  const prepared = session(directory)
  const inputPath = join(directory, 'input.bin')
  writeFileSync(inputPath, 'mock')
  const complete = ['capture-file', '--session', prepared.directory, '--input', inputPath, '--device', 'mock0']
  for (const args of [[], ['read'], [...complete, '--chunk-bytes', '0'], [...complete, '--chunk-bytes', '1.5'], [...complete, '--unknown', 'x'], [...complete, '--device', 'mock0']]) {
    assertCliFailure(cli(args))
  }
  const help = cli(['--help'])
  assert.equal(help.status, 0, help.stderr)
  assert.match(help.stdout, /capture-file/)
}))

test('a raw-writer close error cannot publish completed status or verified output', async () => withTemp(async (directory) => {
  const prepared = session(directory)
  const inputPath = join(directory, 'input.bin')
  const original = Buffer.from('raw bytes before close failure\r\n')
  writeFileSync(inputPath, original)
  const preload = `import fs from 'node:fs/promises'; import { syncBuiltinESMExports } from 'node:module'; import { basename } from 'node:path';
    const open = fs.open;
    fs.open = async (path, ...args) => {
      const handle = await open(path, ...args);
      if (basename(String(path)) === 'raw.bin') {
        const close = handle.close.bind(handle); let injected = false;
        handle.close = async () => {
          await close();
          if (!injected) { injected = true; throw Object.assign(new Error('injected raw close failure'), { code: 'EIO' }); }
        };
      }
      return handle;
    }; syncBuiltinESMExports();`
  const result = cli(['capture-file', '--session', prepared.directory, '--input', inputPath, '--device', 'mock0'], { preload })
  assertCliFailure(result)
  const response = JSON.parse(result.stderr)
  assert.equal(response.error.code, 'EIO')
  const recording = response.error.directory
  assert.ok(typeof recording === 'string')
  const manifest = JSON.parse(readFileSync(join(recording, 'recording.json'), 'utf8'))
  assert.equal(manifest.status, 'recording')
  assert.equal(manifest.writers_closed, false)
  assert.deepEqual(readFileSync(join(recording, 'raw.bin')), original)
  await assert.rejects(readRawCapture(recording))
  assert.equal(existsSync(join(prepared.directory, '.metadata.lock')), false)
}))

test('a file source open failure returns structured error and leaves no completed capture or held lock', async () => withTemp(async (directory) => {
  const prepared = session(directory)
  const inputPath = join(directory, 'readable-at-stat.bin')
  const original = Buffer.from('source passed regular-file validation\n')
  writeFileSync(inputPath, original)
  const preload = `import fs from 'node:fs'; import { syncBuiltinESMExports } from 'node:module'; import { dirname, join } from 'node:path';
    const create = fs.createReadStream;
    fs.createReadStream = (path, ...args) => create(join(dirname(String(path)), 'missing-after-stat.bin'), ...args);
    syncBuiltinESMExports();`
  const result = cli(['capture-file', '--session', prepared.directory, '--input', inputPath, '--device', 'mock0'], { preload })
  assertCliFailure(result)
  const response = JSON.parse(result.stderr)
  assert.equal(response.error.code, 'ENOENT')
  const recording = response.error.directory
  assert.equal(typeof recording, 'string')
  const manifest = JSON.parse(readFileSync(join(recording, 'recording.json'), 'utf8'))
  assert.equal(manifest.status, 'recording')
  assert.equal(manifest.writers_closed, false)
  await assert.rejects(readRawCapture(recording))
  assert.equal(existsSync(join(prepared.directory, '.metadata.lock')), false)
  assert.deepEqual(readFileSync(inputPath), original)
}))

test('successfully installed manifests do not unlink their consumed temporary paths or report false failure', async () => withTemp(async (directory) => {
  const prepared = session(directory)
  const inputPath = join(directory, 'input.bin')
  const original = Buffer.from('complete raw capture\r\n')
  writeFileSync(inputPath, original)
  const preload = `import fs from 'node:fs/promises'; import { syncBuiltinESMExports } from 'node:module'; import { basename } from 'node:path';
    const unlink = fs.unlink;
    fs.unlink = async (path, ...args) => {
      if (/^\\.recording-.*\\.tmp$/.test(basename(String(path)))) throw Object.assign(new Error('injected consumed-temp EACCES'), { code: 'EACCES' });
      return unlink(path, ...args);
    }; syncBuiltinESMExports();`
  const result = cli(['capture-file', '--session', prepared.directory, '--input', inputPath, '--device', 'mock0'], { preload })
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stderr, '')
  const response = JSON.parse(result.stdout)
  assert.equal(response.manifest.status, 'completed')
  assert.equal(response.manifest.writers_closed, true)
  assert.deepEqual(readFileSync(response.rawPath), original)
  assert.equal((await readRawCapture(response.directory)).verified, true)
  assert.equal(existsSync(join(prepared.directory, '.metadata.lock')), false)
  assert.deepEqual(readdirSync(response.directory).sort(), ['capture-result.json', 'chunks.ndjson', 'raw.bin', 'recording.json'])
}))
