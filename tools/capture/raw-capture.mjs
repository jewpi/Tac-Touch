import { Buffer } from 'node:buffer'
import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, lstatSync } from 'node:fs'
import { mkdir, open, rename, unlink } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { readTestSession } from './session-metadata.mjs'
import { capturePaths, check, MAX_INDEX_LINE_BYTES, nonempty, record, safeInteger, uuid, validateIndexEntry, validateInputClock, validateManifest, validateReceipt } from './raw-capture-format.mjs'
import { createCaptureStatistics, observeBytes, observeReceipt, saveCaptureResult } from './capture-result.mjs'
export { readRawCapture } from './raw-capture-read.mjs'
export { readCaptureResult } from './capture-result.mjs'

const OPTION_KEYS = ['deviceKey', 'inputKind', 'inputReference', 'timingPoint', 'clock', 'recordingId']

function defaultClock() {
  return {
    domain: `node-hrtime-${randomUUID()}`,
    description: 'PC collector observation; process.hrtime.bigint()/1000 in microseconds, unspecified origin; compare only within this capture',
    now: () => ({ received_at: new Date().toISOString(), received_monotonic_us: Number(process.hrtime.bigint() / 1000n) })
  }
}

function optionsValue(options) {
  record(options, ['deviceKey'], 'options', OPTION_KEYS.filter((key) => key !== 'deviceKey'))
  nonempty(options.deviceKey, 'deviceKey')
  const clock = options.clock ?? defaultClock()
  record(clock, ['domain', 'description', 'now'], 'clock')
  check(typeof clock.now === 'function', 'clock.now must be a synchronous timestamp function')
  const kind = options.inputKind ?? 'mock-stream'
  const timing = options.timingPoint ?? 'collector-observed'
  check(timing !== 'adapter-received' || (Object.hasOwn(options, 'clock') && options.clock !== null && options.clock !== undefined), 'Receiver timestamps require an explicit same-domain clock')
  validateInputClock({ kind, reference: options.inputReference ?? null }, { domain: clock.domain, description: clock.description, unit: 'us', timing_point: timing })
  const id = options.recordingId ?? randomUUID()
  uuid(id, 'recordingId')
  return { ...options, clock, kind, timing, id }
}

async function writeAll(handle, bytes, progress = () => {}) {
  let offset = 0
  while (offset < bytes.length) {
    const { bytesWritten } = await handle.write(bytes, offset, bytes.length - offset, null)
    check(Number.isSafeInteger(bytesWritten) && bytesWritten > 0 && bytesWritten <= bytes.length - offset, 'Writer made no valid progress', 'capture_write_failed')
    progress(bytesWritten)
    offset += bytesWritten
  }
}

async function installManifest(paths, manifest) {
  const temporary = join(paths.directory, `.recording-${randomUUID()}.tmp`)
  const handle = await open(temporary, 'wx', 0o600)
  let failure
  let installed = false
  try { await writeAll(handle, Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`)) } catch (error) { failure = error }
  try { await handle.close() } catch (error) { failure ??= error }
  if (!failure) {
    try {
      await rename(temporary, paths.manifestPath)
      installed = true
    } catch (error) { failure = error }
  }
  if (!installed) {
    try { await unlink(temporary) } catch (error) { if (error.code !== 'ENOENT') failure ??= error }
  }
  if (failure) throw failure
}

function regularDirectory(path) {
  const stat = lstatSync(path)
  check(stat.isDirectory() && !stat.isSymbolicLink(), 'Expected a real capture directory')
}

function asError(value) {
  // Receiver errors may be frozen or own read-only diagnostic fields.
  const error = new Error(value instanceof Error ? value.message : String(value), { cause: value })
  if (value instanceof Error) {
    error.name = value.name
    if (typeof value.stack === 'string') error.stack = value.stack
    if (value.code !== undefined) error.code = value.code
  }
  return error
}

function errorDetails(error) {
  return { code: typeof error.code === 'string' && error.code ? error.code : 'capture_error', message: error.message?.trim() ? error.message : 'Capture operation failed' }
}

function failureReason(stage) {
  if (stage === 'input') return 'input_error'
  if (stage === 'validate_input') return 'invalid_input'
  if (stage.includes('clock') || stage === 'validate_timestamp') return 'clock_error'
  if (stage === 'prepare') return 'setup_error'
  if (stage === 'cleanup') return 'cleanup_error'
  return 'storage_error'
}

function observedFile(path) {
  try {
    const stat = lstatSync(path)
    check(stat.isFile() && !stat.isSymbolicLink(), 'Expected a regular capture file')
    safeInteger(stat.size, 'observed file bytes')
    return { bytes: stat.size, error: null }
  } catch (error) { return { bytes: null, error: errorDetails(asError(error)) } }
}

/** Receive bounded byte chunks; production receivers must supply their existing pre-decoder byte boundary. */
export async function captureRawStream(sessionDirectory, input, options) {
  check(input && typeof input[Symbol.asyncIterator] === 'function', 'Input must be an async iterable of byte chunks')
  const config = optionsValue(options)
  const session = readTestSession(sessionDirectory)
  const lockPath = join(session.directory, '.metadata.lock')
  let lock
  try { lock = await open(lockPath, 'wx', 0o600) } catch (error) {
    if (error.code === 'EEXIST') throw Object.assign(new Error('Test session metadata/capture is busy'), { code: 'session_busy' })
    throw error
  }
  let raw
  let index
  let paths
  let result
  let failure
  let failureStage
  let stage = 'prepare'
  let completed = false
  let created = false
  let rawOpened = false
  let indexOpened = false
  let metadata
  let device
  let start = null
  let end = null
  let endAttempted = false
  const statistics = createCaptureStatistics()
  const confirmed = { raw_bytes: 0, index_bytes: 0, indexed_bytes: 0, indexed_chunks: 0 }
  const cleanupErrors = []
  const closeData = async (name) => {
    const handle = name === 'raw' ? raw : index
    if (!handle) return
    try {
      await handle.close()
      if (name === 'raw') raw = null
      else index = null
    } catch (error) { cleanupErrors.push({ stage: `close_${name}`, ...errorDetails(asError(error)) }) }
  }
  const endClock = () => {
    endAttempted = true
    const stamp = validateReceipt(config.clock.now())
    check(stamp.received_monotonic_us >= (statistics.last_monotonic_us ?? start.received_monotonic_us), 'End monotonic clock precedes the last receipt')
    end = stamp
  }
  try {
    metadata = readTestSession(session.directory).metadata
    check(metadata.ended_at === null, 'Cannot capture into a finished test session', 'session_finished')
    device = metadata.equipment.devices.find((entry) => entry.device_key === config.deviceKey)
    check(device, 'deviceKey must identify a device declared in the test session')
    const recordings = join(session.directory, 'recordings')
    await mkdir(recordings, { recursive: true })
    regularDirectory(recordings)
    paths = capturePaths(join(recordings, config.id))
    // Exclusive directory creation protects every existing recording, including incomplete ones.
    await mkdir(paths.directory)
    created = true
    stage = 'open_raw'
    raw = await open(paths.rawPath, 'wx', 0o600)
    rawOpened = true
    stage = 'open_index'
    index = await open(paths.indexPath, 'wx', 0o600)
    indexOpened = true
    stage = 'start_clock'
    start = validateReceipt(config.clock.now())
    const manifest = validateManifest({
      schemaVersion: 1, scope: 'test-raw-capture', status: 'recording',
      recording_id: config.id, test_session_id: metadata.test_session_id, core_session: metadata.core_session,
      device: { device_key: device.device_key, source: device.source, source_profile: device.source_profile },
      input: { kind: config.kind, reference: config.inputReference ?? null },
      clock: { domain: config.clock.domain, description: config.clock.description, unit: 'us', timing_point: config.timing },
      recording_started_at: start.received_at, recording_started_monotonic_us: start.received_monotonic_us,
      recording_ended_at: null, recording_ended_monotonic_us: null,
      files: { raw: 'raw.bin', index: 'chunks.ndjson' },
      integrity: { byte_length: 0, chunk_count: 0, sha256: null, index_sha256: null }, writers_closed: false
    })
    stage = 'manifest_start'
    await installManifest(paths, manifest)
    const rawHash = createHash('sha256')
    const indexHash = createHash('sha256')
    stage = 'input'
    for await (const item of input) {
      stage = 'validate_input'
      let bytes
      let stamp
      if (config.timing === 'adapter-received') {
        record(item, ['bytes'], 'adapter item', ['received_at', 'received_monotonic_us'])
        bytes = item.bytes
      } else bytes = item
      check(bytes instanceof Uint8Array, 'A raw chunk must be Buffer or Uint8Array; decoded strings cannot preserve the original bytes')
      bytes = Buffer.from(bytes)
      observeBytes(statistics, bytes.length)
      stage = 'validate_timestamp'
      if (config.timing === 'adapter-received') {
        record(item, ['bytes', 'received_at', 'received_monotonic_us'], 'adapter item')
        stamp = validateReceipt({ received_at: item.received_at, received_monotonic_us: item.received_monotonic_us })
      } else stamp = validateReceipt(config.clock.now())
      const entry = validateIndexEntry({
        recording_id: manifest.recording_id, test_session_id: manifest.test_session_id, clock_domain: manifest.clock.domain,
        chunk_index: confirmed.indexed_chunks, byte_offset: confirmed.indexed_bytes, byte_length: bytes.length,
        ...stamp, elapsed_us: stamp.received_monotonic_us - start.received_monotonic_us
      }, manifest, statistics.last_monotonic_us ?? start.received_monotonic_us)
      observeReceipt(statistics, stamp)
      const line = Buffer.from(`${JSON.stringify(entry)}\n`)
      check(line.length <= MAX_INDEX_LINE_BYTES, 'Receipt index entry is too large')
      stage = 'raw_write'
      await writeAll(raw, bytes, (length) => { confirmed.raw_bytes += length })
      stage = 'index_write'
      safeInteger(confirmed.index_bytes + line.length, 'confirmed index bytes')
      await writeAll(index, line, (length) => { confirmed.index_bytes += length })
      rawHash.update(bytes)
      indexHash.update(line)
      confirmed.indexed_bytes += bytes.length
      confirmed.indexed_chunks++
      stage = 'input'
    }
    stage = 'close_raw'
    await raw.close()
    raw = null
    stage = 'close_index'
    await index.close()
    index = null
    stage = 'end_clock'
    endClock()
    const final = validateManifest({ ...manifest, status: 'completed', writers_closed: true,
      recording_ended_at: end.received_at, recording_ended_monotonic_us: end.received_monotonic_us,
      integrity: { byte_length: confirmed.indexed_bytes, chunk_count: confirmed.indexed_chunks, sha256: rawHash.digest('hex'), index_sha256: indexHash.digest('hex') }
    }, { completed: true })
    stage = 'manifest_end'
    await installManifest(paths, final)
    completed = true
    result = { directory: paths.directory, manifest: final, rawPath: paths.rawPath, indexPath: paths.indexPath }
  } catch (error) { failure = asError(error); failureStage = stage }
  await closeData('raw')
  await closeData('index')
  if (created && start && !endAttempted) {
    try { endClock() } catch (error) { cleanupErrors.push({ stage: 'end_clock', ...errorDetails(asError(error)) }) }
  }
  try { await lock.close() } catch (error) { cleanupErrors.push({ stage: 'close_lock', ...errorDetails(asError(error)) }) }
  try { await unlink(lockPath) } catch (error) { cleanupErrors.push({ stage: 'unlink_lock', ...errorDetails(asError(error)) }) }
  if (!failure && cleanupErrors.length) {
    failure = Object.assign(new Error('Capture cleanup failed; inspect the recording and session lock before retrying'), { code: 'capture_cleanup_failed' })
    failureStage = 'cleanup'
  }
  let captureResult
  let resultPath
  let resultSaveError
  if (created) {
    const observed = { raw: observedFile(paths.rawPath), index: observedFile(paths.indexPath) }
    const sizeMismatch = (observed.raw.bytes !== null && observed.raw.bytes !== confirmed.raw_bytes) ||
      (observed.index.bytes !== null && observed.index.bytes !== confirmed.index_bytes)
    if (!failure && (observed.raw.error || observed.index.error || sizeMismatch)) {
      const detail = observed.raw.error ?? observed.index.error ?? {
        code: 'capture_file_size_mismatch', message: 'Observed capture file size differs from confirmed writes'
      }
      failure = Object.assign(new Error(detail.message), { code: detail.code })
      failureStage = 'observe_files'
    }
    const reason = failure ? failureReason(failureStage) : 'eof'
    captureResult = {
      schemaVersion: 1, scope: 'test-capture-result', recording_id: config.id,
      test_session_id: metadata.test_session_id, core_session: metadata.core_session,
      device: { device_key: device.device_key, source: device.source, source_profile: device.source_profile },
      clock: { domain: config.clock.domain, description: config.clock.description, unit: 'us', timing_point: config.timing },
      outcome: failure ? (reason === 'input_error' ? 'interrupted' : 'failed') : 'completed',
      termination: { reason, stage: failureStage ?? 'eof', error: failure ? errorDetails(failure) : null },
      recording_completed: completed,
      timing: { started_at: start?.received_at ?? null, started_monotonic_us: start?.received_monotonic_us ?? null,
        ended_at: end?.received_at ?? null, ended_monotonic_us: end?.received_monotonic_us ?? null },
      statistics, confirmed, observed_files: observed,
      writers_closed: rawOpened && indexOpened && raw === null && index === null, cleanup_errors: cleanupErrors
    }
    resultPath = join(paths.directory, 'capture-result.json')
    try { await saveCaptureResult(paths.directory, captureResult) } catch (error) {
      resultSaveError = errorDetails(asError(error))
      failure ??= Object.assign(new Error('Capture result could not be saved; inspect the preserved recording files'), { code: 'capture_result_save_failed' })
    }
  }
  if (failure) {
    if (paths) failure.directory = paths.directory
    if (cleanupErrors.length) failure.cleanupErrors = cleanupErrors.map(({ message }) => message)
    if (captureResult) Object.assign(failure, { captureResult, resultPath, resultSaved: !resultSaveError, recordingCompleted: completed })
    if (completed) failure.recordingSaved = true
    if (resultSaveError) failure.resultSaveError = resultSaveError
    throw failure
  }
  return { ...result, captureResult, resultPath }
}

export async function captureRawFile(sessionDirectory, inputPath, options) {
  record(options, ['deviceKey'], 'file options', [...OPTION_KEYS.filter((key) => key !== 'deviceKey'), 'chunkBytes'])
  nonempty(inputPath, 'inputPath')
  const chunkBytes = options.chunkBytes ?? 4096
  check(Number.isSafeInteger(chunkBytes) && chunkBytes >= 1 && chunkBytes <= 16777216, 'chunkBytes must be an integer from 1 to 16777216')
  check((options.inputKind === undefined || options.inputKind === 'file') && (options.timingPoint === undefined || options.timingPoint === 'collector-observed'), 'File input uses collector-observed timing')
  const path = resolve(inputPath)
  const stat = lstatSync(path)
  check(stat.isFile() && !stat.isSymbolicLink(), 'Input must be a regular file')
  const { chunkBytes: unusedChunkBytes, ...rest } = options
  void unusedChunkBytes
  async function* fileBytes() {
    const stream = createReadStream(path, { highWaterMark: chunkBytes })
    try { yield* stream } finally { stream.destroy() }
  }
  return captureRawStream(sessionDirectory, fileBytes(), { ...rest, inputKind: 'file', inputReference: options.inputReference ?? path, timingPoint: 'collector-observed' })
}
