import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { URL, fileURLToPath } from 'node:url'
import { captureRawStream, readRawCapture } from './raw-capture.mjs'
import { createCaptureStatistics, observeBytes, observeReceipt, readCaptureResult, validateCaptureResult } from './capture-result.mjs'
import { createTestSession } from './session-metadata.mjs'

const CLI = fileURLToPath(new URL('./raw-capture-cli.mjs', import.meta.url))
const SESSION_ID = '11111111-1111-4111-8111-111111111111'
const RECORDING_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const WALL = '2026-10-25T00:10:00.000Z'

async function withTemp(run) {
  const directory = mkdtempSync(join(tmpdir(), 'capture result tests-'))
  try { return await run(directory) } finally { rmSync(directory, { recursive: true, force: true }) }
}

function session(root) {
  return createTestSession(root, {
    core_session: null, provenance: { kind: 'synthetic', reference: 'independent result unit literals' },
    equipment: { host_os: null, devices: [{ device_key: 'mock0', model: null, source: 'sensor:mock0', port: null, device_id: null, source_profile: 'csv', channel_ids: [0] }] },
    versions: { code: null, firmware: null, configuration: null }, notes: 'No hardware or parser is invoked.'
  }, { testSessionId: SESSION_ID, startedAt: '2026-10-25T00:00:00Z' })
}

function clock(values) {
  let index = 0
  return {
    domain: 'independent-result-clock', description: 'Independent test monotonic microseconds',
    now() {
      const value = values ? values[Math.min(index, values.length - 1)] : index * 10
      index++
      return { received_at: WALL, received_monotonic_us: value }
    }
  }
}

function options(extra = {}) {
  return { deviceKey: 'mock0', recordingId: RECORDING_ID, clock: clock(), ...extra }
}

async function* stream(chunks) {
  for (const chunk of chunks) yield chunk
}

function cli(args, preload) {
  const imports = preload ? ['--import', `data:text/javascript,${encodeURIComponent(preload)}`] : []
  const result = spawnSync(process.execPath, [...imports, CLI, ...args], { encoding: 'utf8' })
  assert.ifError(result.error)
  return result
}

function errorResponse(result) {
  assert.equal(result.status, 2)
  assert.equal(result.stdout, '')
  const response = JSON.parse(result.stderr)
  assert.equal(response.status, 'error')
  assert.ok(response.error && typeof response.error === 'object')
  return response.error
}

function captureFileArgs(directory, inputPath) {
  return ['capture-file', '--session', directory, '--input', inputPath, '--device', 'mock0']
}

async function assertSavedError(error, { outcome, reason, completed = false }) {
  assert.equal(error.resultSaved, true)
  assert.equal(error.recordingCompleted, completed)
  assert.equal(error.captureResult.outcome, outcome)
  assert.equal(error.captureResult.termination.reason, reason)
  assert.equal(error.captureResult.recording_completed, completed)
  assert.equal(typeof error.captureResult.termination.stage, 'string')
  assert.equal(error.resultPath, join(error.directory, 'capture-result.json'))
  const loaded = await readCaptureResult(error.directory)
  assert.deepEqual(loaded.captureResult, error.captureResult)
  assert.equal(loaded.filesMatch, true)
  return loaded
}

// Every preload affects a child process and temporary recording only.
function partialWriteFailure(target) {
  return `import fs from 'node:fs/promises'; import { syncBuiltinESMExports } from 'node:module'; import { basename } from 'node:path';
    const open = fs.open;
    fs.open = async (path, ...args) => {
      const handle = await open(path, ...args);
      if (basename(String(path)) === '${target}') {
        const write = handle.write.bind(handle); let writes = 0;
        handle.write = async (bytes, offset, length, position) => {
          if (writes++ === 0) return write(bytes, offset, Math.min(2, length), position);
          throw Object.assign(new Error('injected partial ${target} write'), { code: 'EIO' });
        };
      }
      return handle;
    }; syncBuiltinESMExports();`
}

const lockUnlinkFailure = `import fs from 'node:fs/promises'; import { syncBuiltinESMExports } from 'node:module'; import { basename } from 'node:path';
  const unlink = fs.unlink;
  fs.unlink = async (path, ...args) => {
    if (basename(String(path)) === '.metadata.lock') throw Object.assign(new Error('injected lock unlink failure'), { code: 'EACCES' });
    return unlink(path, ...args);
  }; syncBuiltinESMExports();`

test('literal receipt statistics count zero-byte deliveries and gaps 10/30 us without thresholds', () => {
  const stats = createCaptureStatistics()
  assert.equal(observeBytes(stats, 2), stats)
  assert.equal(observeReceipt(stats, { received_at: WALL, received_monotonic_us: 0 }), stats)
  observeBytes(stats, 0)
  observeReceipt(stats, { received_at: WALL, received_monotonic_us: 10 })
  observeBytes(stats, 3)
  observeReceipt(stats, { received_at: WALL, received_monotonic_us: 40 })
  assert.deepEqual(stats, {
    received_bytes: 5, received_chunks: 3, stamped_chunks: 3,
    first_received_at: WALL, last_received_at: WALL, first_monotonic_us: 0, last_monotonic_us: 40,
    intervals: { count: 2, total_us: 40, min_us: 10, max_us: 30 }
  })
  const before = structuredClone(stats)
  assert.throws(() => observeReceipt(stats, { received_at: WALL, received_monotonic_us: 50 }))
  assert.deepEqual(stats, before)
  const overflow = createCaptureStatistics()
  observeBytes(overflow, Number.MAX_SAFE_INTEGER)
  const overflowBefore = structuredClone(overflow)
  assert.throws(() => observeBytes(overflow, 1))
  assert.deepEqual(overflow, overflowBefore)
})

test('normal EOF persists exact counts, confirmed writes and separately readable result', async () => withTemp(async (root) => {
  const prepared = session(root)
  const metadataBefore = readFileSync(join(prepared.directory, 'metadata.json'))
  const original = Buffer.from([65, 66, 0, 255, 10])
  const result = await captureRawStream(prepared.directory, stream([original.subarray(0, 2), Buffer.alloc(0), original.subarray(2)]), options({ clock: clock([0, 0, 10, 40, 50]) }))
  const value = result.captureResult
  assert.equal(result.resultPath, join(result.directory, 'capture-result.json'))
  assert.equal(value.schemaVersion, 1)
  assert.equal(value.scope, 'test-capture-result')
  assert.equal(value.outcome, 'completed')
  assert.equal(value.termination.reason, 'eof')
  assert.equal(value.termination.error, null)
  assert.equal(value.recording_completed, true)
  assert.equal(value.writers_closed, true)
  assert.deepEqual(value.cleanup_errors, [])
  assert.deepEqual(value.statistics, {
    received_bytes: 5, received_chunks: 3, stamped_chunks: 3,
    first_received_at: WALL, last_received_at: WALL, first_monotonic_us: 0, last_monotonic_us: 40,
    intervals: { count: 2, total_us: 40, min_us: 10, max_us: 30 }
  })
  const indexBytes = readFileSync(result.indexPath).length
  assert.deepEqual(value.confirmed, { raw_bytes: 5, index_bytes: indexBytes, indexed_bytes: 5, indexed_chunks: 3 })
  assert.deepEqual(value.observed_files, { raw: { bytes: 5, error: null }, index: { bytes: indexBytes, error: null } })
  assert.equal(value.timing.started_monotonic_us, 0)
  assert.equal(value.timing.ended_monotonic_us, 50)
  const inspected = await readCaptureResult(result.directory)
  assert.equal(inspected.filesMatch, true)
  assert.deepEqual(inspected.captureResult, value)
  assert.equal((await readRawCapture(result.directory)).verified, true)
  assert.deepEqual(readFileSync(result.rawPath), original)
  assert.deepEqual(readFileSync(join(prepared.directory, 'metadata.json')), metadataBefore)
}))

test('empty input has null receipt bounds and no invented interval extrema', async () => withTemp(async (root) => {
  const prepared = session(root)
  const result = await captureRawStream(prepared.directory, stream([]), options())
  assert.deepEqual(result.captureResult.statistics, {
    received_bytes: 0, received_chunks: 0, stamped_chunks: 0,
    first_received_at: null, last_received_at: null, first_monotonic_us: null, last_monotonic_us: null,
    intervals: { count: 0, total_us: 0, min_us: null, max_us: null }
  })
  assert.equal(result.captureResult.outcome, 'completed')
}))

for (const [name, protect] of [
  ['normal', (error) => error],
  ['frozen', (error) => Object.freeze(error)],
  ['sealed', (error) => Object.seal(error)],
  ['read-only result', (error) => Object.defineProperties(error, {
    directory: { value: 'receiver-owned-directory', writable: false },
    captureResult: { value: Object.freeze({ source: 'receiver' }), writable: false }
  })]
]) {
  test(`input interruption preserves the ${name} error and makes partial statistics inspectable`, async () => withTemp(async (root) => {
    const prepared = session(root)
    const firstError = protect(Object.assign(new Error('independent source interruption'), { code: 'MOCK_INPUT' }))
    const descriptors = Object.getOwnPropertyDescriptors(firstError)
    async function* broken() { yield Buffer.from('abc'); throw firstError }
    let failure
    try { await captureRawStream(prepared.directory, broken(), options()) } catch (error) { failure = error }
    assert.notEqual(failure, firstError)
    assert.equal(failure.cause, firstError)
    assert.equal(failure.code, 'MOCK_INPUT')
    assert.equal(failure.message, 'independent source interruption')
    assert.deepEqual(Object.getOwnPropertyDescriptors(firstError), descriptors)
    await assertSavedError(failure, { outcome: 'interrupted', reason: 'input_error' })
    assert.deepEqual(failure.captureResult.termination.error, { code: 'MOCK_INPUT', message: 'independent source interruption' })
    assert.equal(failure.captureResult.statistics.received_bytes, 3)
    assert.equal(failure.captureResult.statistics.stamped_chunks, 1)
    assert.equal(failure.captureResult.confirmed.raw_bytes, 3)
    assert.equal(failure.captureResult.confirmed.indexed_chunks, 1)
    await assert.rejects(readRawCapture(failure.directory))
    const inspected = cli(['read-result', '--recording', failure.directory])
    assert.equal(inspected.status, 0, inspected.stderr)
    const response = JSON.parse(inspected.stdout)
    assert.equal(response.status, 'inspected')
    assert.equal(response.filesMatch, true)
    assert.equal(response.captureResult.outcome, 'interrupted')
  }))
}

test('invalid bytes and invalid stamps distinguish received data from validated receipts', async () => withTemp(async (root) => {
  const prepared = session(root)
  let invalidBytes
  try { await captureRawStream(prepared.directory, stream(['decoded string']), options()) } catch (error) { invalidBytes = error }
  await assertSavedError(invalidBytes, { outcome: 'failed', reason: 'invalid_input' })
  assert.equal(invalidBytes.captureResult.statistics.received_bytes, 0)
  assert.equal(invalidBytes.captureResult.statistics.received_chunks, 0)
  const another = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
  let invalidStamp
  try {
    await captureRawStream(prepared.directory, stream([Buffer.from('1234')]), options({ recordingId: another, clock: clock([100, 99, 110]) }))
  } catch (error) { invalidStamp = error }
  await assertSavedError(invalidStamp, { outcome: 'failed', reason: 'clock_error' })
  assert.equal(invalidStamp.captureResult.statistics.received_bytes, 4)
  assert.equal(invalidStamp.captureResult.statistics.received_chunks, 1)
  assert.equal(invalidStamp.captureResult.statistics.stamped_chunks, 0)
  assert.equal(invalidStamp.captureResult.confirmed.raw_bytes, 0)
}))

for (const target of ['raw.bin', 'chunks.ndjson']) {
  test(`partial ${target} writes retain confirmed byte counts without claiming a complete index row`, async () => withTemp(async (root) => {
    const prepared = session(root)
    const inputPath = join(root, 'input.bin')
    writeFileSync(inputPath, 'ABCDE')
    const failure = errorResponse(cli(captureFileArgs(prepared.directory, inputPath), partialWriteFailure(target)))
    assert.equal(failure.code, 'EIO')
    await assertSavedError(failure, { outcome: 'failed', reason: 'storage_error' })
    const value = failure.captureResult
    assert.equal(value.statistics.received_bytes, 5)
    assert.equal(value.statistics.received_chunks, 1)
    assert.equal(value.statistics.stamped_chunks, 1)
    assert.equal(value.confirmed.raw_bytes, target === 'raw.bin' ? 2 : 5)
    assert.equal(value.confirmed.index_bytes, target === 'raw.bin' ? 0 : 2)
    assert.equal(value.confirmed.indexed_bytes, 0)
    assert.equal(value.confirmed.indexed_chunks, 0)
    assert.equal(value.observed_files.raw.bytes, value.confirmed.raw_bytes)
    assert.equal(value.observed_files.index.bytes, value.confirmed.index_bytes)
    assert.equal(existsSync(join(prepared.directory, '.metadata.lock')), false)
  }))
}

test('bytes written before a rejected write remain observed rather than falsely confirmed', async () => withTemp(async (root) => {
  const prepared = session(root)
  const inputPath = join(root, 'input.bin')
  writeFileSync(inputPath, 'ABCDE')
  const preload = `import fs from 'node:fs/promises'; import { syncBuiltinESMExports } from 'node:module'; import { basename } from 'node:path';
    const open = fs.open;
    fs.open = async (path, ...args) => {
      const handle = await open(path, ...args);
      if (basename(String(path)) === 'raw.bin') {
        const write = handle.write.bind(handle);
        handle.write = async (bytes, offset, length, position) => {
          await write(bytes, offset, Math.min(2, length), position);
          throw Object.assign(new Error('injected write rejection after disk progress'), { code: 'EIO' });
        };
      }
      return handle;
    }; syncBuiltinESMExports();`
  const failure = errorResponse(cli(captureFileArgs(prepared.directory, inputPath), preload))
  await assertSavedError(failure, { outcome: 'failed', reason: 'storage_error' })
  assert.equal(failure.captureResult.statistics.received_bytes, 5)
  assert.equal(failure.captureResult.confirmed.raw_bytes, 0)
  assert.equal(failure.captureResult.observed_files.raw.bytes, 2)
  assert.deepEqual(readFileSync(join(failure.directory, 'raw.bin')), Buffer.from('AB'))
}))

test('raw close failure is a storage failure even after all payload bytes reached disk', async () => withTemp(async (root) => {
  const prepared = session(root)
  const inputPath = join(root, 'input.bin')
  writeFileSync(inputPath, 'ABCDE')
  const preload = `import fs from 'node:fs/promises'; import { syncBuiltinESMExports } from 'node:module'; import { basename } from 'node:path';
    const open = fs.open;
    fs.open = async (path, ...args) => {
      const handle = await open(path, ...args);
      if (basename(String(path)) === 'raw.bin') {
        const close = handle.close.bind(handle); let injected = false;
        handle.close = async () => { await close(); if (!injected) { injected = true; throw Object.assign(new Error('injected close failure'), { code: 'EIO' }); } };
      }
      return handle;
    }; syncBuiltinESMExports();`
  const failure = errorResponse(cli(captureFileArgs(prepared.directory, inputPath), preload))
  assert.equal(failure.code, 'EIO')
  await assertSavedError(failure, { outcome: 'failed', reason: 'storage_error' })
  assert.equal(failure.captureResult.confirmed.raw_bytes, 5)
  assert.equal(failure.captureResult.confirmed.indexed_bytes, 5)
  assert.equal(failure.captureResult.confirmed.indexed_chunks, 1)
}))

test('a failed final manifest install reports storage failure without upgrading the recording', async () => withTemp(async (root) => {
  const prepared = session(root)
  const inputPath = join(root, 'input.bin')
  writeFileSync(inputPath, 'ABCDE')
  const preload = `import fs from 'node:fs/promises'; import { syncBuiltinESMExports } from 'node:module'; import { basename } from 'node:path';
    const rename = fs.rename; let installs = 0;
    fs.rename = async (from, to) => {
      if (basename(String(to)) === 'recording.json' && ++installs === 2) throw Object.assign(new Error('injected final manifest failure'), { code: 'EIO' });
      return rename(from, to);
    }; syncBuiltinESMExports();`
  const failure = errorResponse(cli(captureFileArgs(prepared.directory, inputPath), preload))
  assert.equal(failure.code, 'EIO')
  await assertSavedError(failure, { outcome: 'failed', reason: 'storage_error' })
  assert.equal(failure.captureResult.writers_closed, true)
  assert.equal(failure.captureResult.confirmed.raw_bytes, 5)
  await assert.rejects(readRawCapture(failure.directory))
}))

test('a file-size change after manifest completion is a saved storage failure with completed recording identity', async () => withTemp(async (root) => {
  const prepared = session(root)
  const inputPath = join(root, 'input.bin')
  writeFileSync(inputPath, 'ABCDE')
  const preload = `import fs from 'node:fs/promises'; import { syncBuiltinESMExports } from 'node:module'; import { basename, dirname, join } from 'node:path';
    const rename = fs.rename; let installs = 0;
    fs.rename = async (from, to) => {
      await rename(from, to);
      if (basename(String(to)) === 'recording.json' && ++installs === 2) await fs.appendFile(join(dirname(String(to)), 'raw.bin'), 'X');
    }; syncBuiltinESMExports();`
  const failure = errorResponse(cli(captureFileArgs(prepared.directory, inputPath), preload))
  assert.equal(failure.code, 'capture_file_size_mismatch')
  await assertSavedError(failure, { outcome: 'failed', reason: 'storage_error', completed: true })
  assert.equal(failure.captureResult.confirmed.raw_bytes, 5)
  assert.equal(failure.captureResult.observed_files.raw.bytes, 6)
  assert.equal(failure.captureResult.termination.error.code, 'capture_file_size_mismatch')
  const inspected = cli(['read-result', '--recording', failure.directory])
  assert.equal(inspected.status, 0, inspected.stderr)
  assert.equal(JSON.parse(inspected.stdout).captureResult.outcome, 'failed')
  await assert.rejects(readRawCapture(failure.directory))
}))

test('result-save failure is explicit while the separately completed raw recording remains valid', async () => withTemp(async (root) => {
  const prepared = session(root)
  const inputPath = join(root, 'input.bin')
  writeFileSync(inputPath, 'ABCDE')
  const preload = `import fs from 'node:fs/promises'; import { syncBuiltinESMExports } from 'node:module'; import { basename } from 'node:path';
    const rename = fs.rename;
    fs.rename = async (from, to) => {
      if (basename(String(to)) === 'capture-result.json') throw Object.assign(new Error('injected summary save failure'), { code: 'EACCES' });
      return rename(from, to);
    }; syncBuiltinESMExports();`
  const failure = errorResponse(cli(captureFileArgs(prepared.directory, inputPath), preload))
  assert.equal(failure.resultSaved, false)
  assert.equal(failure.recordingCompleted, true)
  assert.equal(failure.captureResult.recording_completed, true)
  assert.equal(failure.resultSaveError.code, 'EACCES')
  assert.match(failure.resultSaveError.message, /injected summary save failure/)
  assert.equal(existsSync(failure.resultPath), false)
  assert.equal((await readRawCapture(failure.directory)).verified, true)
  await assert.rejects(readCaptureResult(failure.directory))
}))

test('lock cleanup failure records a completed raw capture and a distinct failed cleanup outcome', async () => withTemp(async (root) => {
  const prepared = session(root)
  const inputPath = join(root, 'input.bin')
  writeFileSync(inputPath, 'ABCDE')
  const failure = errorResponse(cli(captureFileArgs(prepared.directory, inputPath), lockUnlinkFailure))
  await assertSavedError(failure, { outcome: 'failed', reason: 'cleanup_error', completed: true })
  assert.ok(failure.captureResult.cleanup_errors.some((entry) => entry.code === 'EACCES' && entry.message === 'injected lock unlink failure'))
  assert.equal(existsSync(join(prepared.directory, '.metadata.lock')), true)
  assert.equal((await readRawCapture(failure.directory)).verified, true)
}))

test('source-open plus cleanup failure preserves the input error and keeps cleanup evidence separate', async () => withTemp(async (root) => {
  const prepared = session(root)
  const inputPath = join(root, 'input.bin')
  writeFileSync(inputPath, 'ABCDE')
  const openFailure = `import fsSync from 'node:fs'; import { syncBuiltinESMExports as syncSource } from 'node:module'; import { dirname, join } from 'node:path';
    const create = fsSync.createReadStream;
    fsSync.createReadStream = (path, ...args) => create(join(dirname(String(path)), 'missing-after-stat.bin'), ...args);
    syncSource();`
  const failure = errorResponse(cli(captureFileArgs(prepared.directory, inputPath), `${openFailure}\n${lockUnlinkFailure}`))
  assert.equal(failure.code, 'ENOENT')
  await assertSavedError(failure, { outcome: 'interrupted', reason: 'input_error' })
  assert.equal(failure.captureResult.termination.error.code, 'ENOENT')
  assert.ok(failure.captureResult.cleanup_errors.some((entry) => entry.code === 'EACCES'))
  assert.equal(failure.captureResult.statistics.received_bytes, 0)
  assert.equal(failure.captureResult.statistics.received_chunks, 0)
}))

test('a frozen write error survives CLI diagnostics and a separate lock cleanup failure', async () => withTemp(async (root) => {
  const prepared = session(root)
  const inputPath = join(root, 'input.bin')
  writeFileSync(inputPath, 'ABCDE')
  const writeFailure = `import writerFs from 'node:fs/promises'; import { syncBuiltinESMExports as syncWriter } from 'node:module'; import { basename as writerBasename } from 'node:path';
    const writerOpen = writerFs.open;
    writerFs.open = async (path, ...args) => {
      const handle = await writerOpen(path, ...args);
      if (writerBasename(String(path)) === 'raw.bin') {
        handle.write = async () => { throw Object.freeze(Object.assign(new Error('frozen writer failure'), { code: 'EIO' })); };
      }
      return handle;
    }; syncWriter();`
  const failure = errorResponse(cli(captureFileArgs(prepared.directory, inputPath), `${writeFailure}\n${lockUnlinkFailure}`))
  assert.equal(failure.code, 'EIO')
  assert.equal(failure.message, 'frozen writer failure')
  await assertSavedError(failure, { outcome: 'failed', reason: 'storage_error' })
  assert.deepEqual(failure.captureResult.termination.error, { code: 'EIO', message: 'frozen writer failure' })
  assert.ok(failure.captureResult.cleanup_errors.some((error) => error.code === 'EACCES'))
  assert.ok(failure.cleanupErrors.some((message) => message.includes('lock unlink failure')))
  assert.equal(failure.captureResult.confirmed.raw_bytes, 0)
}))

test('result validation rejects contradictions while inspection reports current file-size mismatch separately', async () => withTemp(async (root) => {
  const prepared = session(root)
  const result = await captureRawStream(prepared.directory, stream([Buffer.from('AB')]), options())
  const copy = validateCaptureResult(result.captureResult)
  assert.deepEqual(copy, result.captureResult)
  assert.notEqual(copy, result.captureResult)
  for (const mutate of [
    (value) => { value.schemaVersion = 2 },
    (value) => { value.statistics.intervals.count = 7 },
    (value) => { value.confirmed.raw_bytes = 3 },
    (value) => { value.confirmed.indexed_chunks = 2 },
    (value) => { value.confirmed.raw_bytes = 0; value.confirmed.indexed_bytes = 0; value.confirmed.indexed_chunks = 0 },
    (value) => { value.confirmed.indexed_bytes = 0; value.confirmed.indexed_chunks = 0 },
    (value) => { value.statistics.received_chunks = 2 }
  ]) {
    const invalid = structuredClone(copy)
    mutate(invalid)
    assert.throws(() => validateCaptureResult(invalid))
  }
  writeFileSync(result.rawPath, Buffer.from('AB-extra'))
  const inspected = await readCaptureResult(result.directory)
  assert.equal(inspected.filesMatch, false)
  assert.deepEqual(inspected.captureResult, result.captureResult)
  await assert.rejects(readRawCapture(result.directory))
  const response = cli(['read-result', '--recording', result.directory])
  assert.equal(response.status, 0, response.stderr)
  assert.equal(JSON.parse(response.stdout).filesMatch, false)
}))
