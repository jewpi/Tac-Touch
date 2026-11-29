import { Buffer } from 'node:buffer'
import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, rename, unlink } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { capturePaths, isoTimestamp, nonempty, record, safeInteger, uuid, validateInputClock, validateReceipt } from './raw-capture-format.mjs'
import { readTestSession } from './session-metadata.mjs'

const RESULT_FILE = 'capture-result.json'
const STATISTIC_KEYS = ['received_bytes', 'received_chunks', 'stamped_chunks', 'first_received_at', 'last_received_at', 'first_monotonic_us', 'last_monotonic_us', 'intervals']

function requireResult(condition, message) {
  if (!condition) throw Object.assign(new Error(message), { code: 'invalid_capture_result' })
}

function sum(left, right, name) {
  const value = left + right
  safeInteger(value, name)
  return value
}

function nullableTimestamp(value, name) {
  if (value !== null) isoTimestamp(value, name)
}

function nullableInteger(value, name) {
  if (value !== null) safeInteger(value, name)
}

function errorDetails(value, name) {
  record(value, ['code', 'message'], name)
  nonempty(value.code, `${name}.code`)
  nonempty(value.message, `${name}.message`)
}

function validateStatistics(value) {
  record(value, STATISTIC_KEYS, 'statistics')
  for (const name of ['received_bytes', 'received_chunks', 'stamped_chunks']) safeInteger(value[name], `statistics.${name}`)
  requireResult(value.stamped_chunks <= value.received_chunks, 'Stamped chunks exceed received chunks')
  requireResult(value.received_chunks !== 0 || value.received_bytes === 0, 'Bytes require at least one received chunk')
  for (const name of ['first_received_at', 'last_received_at']) nullableTimestamp(value[name], `statistics.${name}`)
  for (const name of ['first_monotonic_us', 'last_monotonic_us']) nullableInteger(value[name], `statistics.${name}`)
  const intervals = value.intervals
  record(intervals, ['count', 'total_us', 'min_us', 'max_us'], 'statistics.intervals')
  safeInteger(intervals.count, 'statistics.intervals.count')
  safeInteger(intervals.total_us, 'statistics.intervals.total_us')
  nullableInteger(intervals.min_us, 'statistics.intervals.min_us')
  nullableInteger(intervals.max_us, 'statistics.intervals.max_us')
  requireResult(intervals.count === Math.max(value.stamped_chunks - 1, 0), 'Interval count must be stamped_chunks minus one')
  if (value.stamped_chunks === 0) {
    requireResult([value.first_received_at, value.last_received_at, value.first_monotonic_us, value.last_monotonic_us].every((item) => item === null), 'Unstamped statistics must have null receipt boundaries')
  } else {
    requireResult([value.first_received_at, value.last_received_at, value.first_monotonic_us, value.last_monotonic_us].every((item) => item !== null), 'Stamped statistics require receipt boundaries')
    requireResult(value.last_monotonic_us >= value.first_monotonic_us, 'Receipt monotonic boundaries moved backwards')
    requireResult(intervals.total_us === value.last_monotonic_us - value.first_monotonic_us, 'Interval total differs from receipt boundaries')
    if (value.stamped_chunks === 1) requireResult(value.first_received_at === value.last_received_at, 'One stamped chunk must have identical wall-clock boundaries')
  }
  if (intervals.count === 0) {
    requireResult(intervals.total_us === 0 && intervals.min_us === null && intervals.max_us === null, 'No intervals must use zero total and null extrema')
  } else {
    requireResult(intervals.min_us !== null && intervals.max_us !== null && intervals.min_us <= intervals.max_us, 'Intervals require ordered extrema')
    const count = BigInt(intervals.count)
    const total = BigInt(intervals.total_us)
    const minimum = BigInt(intervals.min_us)
    const maximum = BigInt(intervals.max_us)
    requireResult(minimum * (count - 1n) + maximum <= total && total <= maximum * (count - 1n) + minimum, 'Interval extrema disagree with their total')
    if (intervals.count === 1) requireResult(intervals.min_us === intervals.total_us && intervals.max_us === intervals.total_us, 'A single interval requires identical total and extrema')
  }
  return value
}

export function createCaptureStatistics() {
  return {
    received_bytes: 0, received_chunks: 0, stamped_chunks: 0,
    first_received_at: null, last_received_at: null, first_monotonic_us: null, last_monotonic_us: null,
    intervals: { count: 0, total_us: 0, min_us: null, max_us: null }
  }
}

/** Count byte deliveries before timestamp validation or storage; a zero-byte delivery still counts. */
export function observeBytes(statistics, length) {
  validateStatistics(statistics)
  safeInteger(length, 'byte length')
  const bytes = sum(statistics.received_bytes, length, 'received_bytes')
  const chunks = sum(statistics.received_chunks, 1, 'received_chunks')
  statistics.received_bytes = bytes
  statistics.received_chunks = chunks
  return statistics
}

/** Only valid receipts contribute intervals; wall-clock reversal does not alter monotonic intervals. */
export function observeReceipt(statistics, stamp) {
  validateStatistics(statistics)
  const receipt = validateReceipt(stamp)
  requireResult(statistics.stamped_chunks < statistics.received_chunks, 'A receipt requires a previously observed byte delivery')
  const chunks = sum(statistics.stamped_chunks, 1, 'stamped_chunks')
  const intervals = { ...statistics.intervals }
  if (statistics.stamped_chunks > 0) {
    const interval = receipt.received_monotonic_us - statistics.last_monotonic_us
    safeInteger(interval, 'receipt interval')
    intervals.count = sum(intervals.count, 1, 'interval count')
    intervals.total_us = sum(intervals.total_us, interval, 'interval total')
    intervals.min_us = intervals.min_us === null ? interval : Math.min(intervals.min_us, interval)
    intervals.max_us = intervals.max_us === null ? interval : Math.max(intervals.max_us, interval)
  } else {
    statistics.first_received_at = receipt.received_at
    statistics.first_monotonic_us = receipt.received_monotonic_us
  }
  statistics.stamped_chunks = chunks
  statistics.last_received_at = receipt.received_at
  statistics.last_monotonic_us = receipt.received_monotonic_us
  statistics.intervals = intervals
  return statistics
}

export function validateCaptureResult(value) {
  record(value, ['schemaVersion', 'scope', 'recording_id', 'test_session_id', 'core_session', 'device', 'clock', 'outcome', 'termination', 'recording_completed', 'timing', 'statistics', 'confirmed', 'observed_files', 'writers_closed', 'cleanup_errors'], 'capture result')
  requireResult(value.schemaVersion === 1 && value.scope === 'test-capture-result', 'Expected test-capture-result schemaVersion 1')
  uuid(value.recording_id, 'recording_id')
  uuid(value.test_session_id, 'test_session_id')
  if (value.core_session !== null) nonempty(value.core_session, 'core_session')
  record(value.device, ['device_key', 'source', 'source_profile'], 'device')
  requireResult(typeof value.device.device_key === 'string' && /^[a-z0-9]+(?:[_-][a-z0-9]+)*$/.test(value.device.device_key), 'Invalid device key')
  requireResult(value.device.source === null || [`sensor:${value.device.device_key}`, `gripper:${value.device.device_key}`].includes(value.device.source), 'Device source does not match key')
  if (value.device.source_profile !== null) nonempty(value.device.source_profile, 'source_profile')
  validateInputClock({ kind: value.clock?.timing_point === 'adapter-received' ? 'receiver-adapter' : 'mock-stream', reference: null }, value.clock)
  requireResult(['completed', 'interrupted', 'failed'].includes(value.outcome), 'Invalid capture outcome')
  record(value.termination, ['reason', 'stage', 'error'], 'termination')
  requireResult(['eof', 'input_error', 'storage_error', 'invalid_input', 'clock_error', 'setup_error', 'cleanup_error'].includes(value.termination.reason), 'Invalid termination reason')
  nonempty(value.termination.stage, 'termination.stage')
  if (value.termination.error !== null) errorDetails(value.termination.error, 'termination.error')
  requireResult(typeof value.recording_completed === 'boolean' && typeof value.writers_closed === 'boolean', 'Completion flags must be booleans')
  requireResult(!value.recording_completed || value.writers_closed, 'A completed recording requires closed writers')
  record(value.timing, ['started_at', 'started_monotonic_us', 'ended_at', 'ended_monotonic_us'], 'timing')
  for (const boundary of ['started', 'ended']) {
    nullableTimestamp(value.timing[`${boundary}_at`], `timing.${boundary}_at`)
    nullableInteger(value.timing[`${boundary}_monotonic_us`], `timing.${boundary}_monotonic_us`)
    requireResult((value.timing[`${boundary}_at`] === null) === (value.timing[`${boundary}_monotonic_us`] === null), 'A timing boundary must contain both clocks or two nulls')
  }
  if (value.timing.started_monotonic_us !== null && value.timing.ended_monotonic_us !== null) requireResult(value.timing.ended_monotonic_us >= value.timing.started_monotonic_us, 'Timing boundaries moved backwards')
  validateStatistics(value.statistics)
  if (value.statistics.stamped_chunks > 0) {
    if (value.timing.started_monotonic_us !== null) requireResult(value.statistics.first_monotonic_us >= value.timing.started_monotonic_us, 'A receipt precedes recording start')
    if (value.timing.ended_monotonic_us !== null) requireResult(value.statistics.last_monotonic_us <= value.timing.ended_monotonic_us, 'A receipt follows recording end')
  }
  record(value.confirmed, ['raw_bytes', 'index_bytes', 'indexed_bytes', 'indexed_chunks'], 'confirmed')
  for (const name of ['raw_bytes', 'index_bytes', 'indexed_bytes', 'indexed_chunks']) safeInteger(value.confirmed[name], `confirmed.${name}`)
  requireResult(value.confirmed.raw_bytes <= value.statistics.received_bytes, 'Confirmed raw bytes exceed received bytes')
  requireResult(value.confirmed.indexed_bytes <= value.confirmed.raw_bytes, 'Indexed payload exceeds confirmed raw bytes')
  requireResult(value.confirmed.indexed_chunks <= value.statistics.stamped_chunks, 'Indexed chunks exceed valid stamped chunks')
  requireResult(value.confirmed.indexed_chunks !== 0 || value.confirmed.indexed_bytes === 0, 'Indexed payload requires an indexed chunk')
  record(value.observed_files, ['raw', 'index'], 'observed_files')
  for (const name of ['raw', 'index']) {
    const observed = value.observed_files[name]
    record(observed, ['bytes', 'error'], `observed_files.${name}`)
    nullableInteger(observed.bytes, `observed_files.${name}.bytes`)
    if (observed.error !== null) errorDetails(observed.error, `observed_files.${name}.error`)
    requireResult(observed.bytes === null || observed.error === null, 'Observed file bytes and a file observation error cannot both be present')
  }
  requireResult(Array.isArray(value.cleanup_errors), 'cleanup_errors must be an array')
  for (const error of value.cleanup_errors) {
    record(error, ['stage', 'code', 'message'], 'cleanup error')
    for (const name of ['stage', 'code', 'message']) nonempty(error[name], `cleanup error.${name}`)
  }
  if (value.recording_completed) {
    requireResult(value.timing.started_at !== null && value.timing.ended_at !== null, 'A completed recording requires timing boundaries')
    requireResult(value.statistics.received_chunks === value.statistics.stamped_chunks && value.statistics.stamped_chunks === value.confirmed.indexed_chunks, 'A completed recording requires every received chunk to be stamped and indexed')
    requireResult(value.statistics.received_bytes === value.confirmed.raw_bytes && value.confirmed.raw_bytes === value.confirmed.indexed_bytes, 'A completed recording requires all received bytes to be written and indexed')
  }
  if (value.outcome === 'completed') {
    requireResult(value.termination.reason === 'eof' && value.termination.error === null && value.cleanup_errors.length === 0, 'Completed outcome requires clean EOF')
    requireResult(value.recording_completed && value.writers_closed && value.timing.started_at !== null && value.timing.ended_at !== null, 'Completed outcome requires a closed recording with timing boundaries')
    requireResult(value.observed_files.raw.error === null && value.observed_files.raw.bytes === value.confirmed.raw_bytes && value.observed_files.index.error === null && value.observed_files.index.bytes === value.confirmed.index_bytes, 'Completed outcome requires matching observed file sizes')
  } else {
    requireResult(value.termination.reason !== 'eof' && value.termination.error !== null, 'An unsuccessful outcome requires a termination error')
    if (value.outcome === 'interrupted') requireResult(value.termination.reason === 'input_error', 'Interrupted outcome requires an input error')
    if (value.outcome === 'failed') requireResult(value.termination.reason !== 'input_error', 'An input error must use the interrupted outcome')
  }
  return structuredClone(value)
}

async function realDirectory(path, label) {
  const stat = await lstat(path)
  requireResult(stat.isDirectory() && !stat.isSymbolicLink(), `${label}: expected a real directory`)
}

async function resultContext(directory, value) {
  const paths = capturePaths(directory)
  await realDirectory(paths.directory, 'recording directory')
  const recordings = dirname(paths.directory)
  requireResult(basename(recordings) === 'recordings', 'Recording must belong to a test session recordings directory')
  await realDirectory(recordings, 'recordings directory')
  const session = readTestSession(dirname(recordings))
  requireResult(basename(paths.directory) === value.recording_id, 'Recording folder differs from result recording_id')
  requireResult(value.test_session_id === session.metadata.test_session_id && value.core_session === session.metadata.core_session, 'Result session mapping differs from its parent')
  const device = session.metadata.equipment.devices.find((candidate) => candidate.device_key === value.device.device_key)
  requireResult(device && device.source === value.device.source && device.source_profile === value.device.source_profile, 'Result device mapping differs from its parent')
  return { ...paths, resultPath: join(paths.directory, RESULT_FILE) }
}

async function withRegularFile(path, operation) {
  const before = await lstat(path)
  requireResult(before.isFile() && !before.isSymbolicLink(), `${basename(path)}: expected a regular file without a symbolic link`)
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  let failure
  let result
  try {
    const opened = await handle.stat()
    requireResult(opened.isFile() && before.dev === opened.dev && before.ino === opened.ino, `${basename(path)}: file changed while opening`)
    result = await operation(handle, opened)
  } catch (error) { failure = error }
  try { await handle.close() } catch (error) { failure ??= error }
  if (failure) throw failure
  return result
}

export async function saveCaptureResult(directory, value) {
  const captureResult = validateCaptureResult(value)
  const paths = await resultContext(directory, captureResult)
  try {
    const previous = await lstat(paths.resultPath)
    requireResult(previous.isFile() && !previous.isSymbolicLink(), 'Existing capture-result.json must be a regular file')
  } catch (error) { if (error.code !== 'ENOENT') throw error }
  const temporary = join(paths.directory, `.capture-result-${randomUUID()}.tmp`)
  const handle = await open(temporary, 'wx', 0o600)
  let failure
  let installed = false
  try {
    const bytes = Buffer.from(`${JSON.stringify(captureResult, null, 2)}\n`)
    let offset = 0
    while (offset < bytes.length) {
      const { bytesWritten } = await handle.write(bytes, offset, bytes.length - offset, null)
      requireResult(Number.isSafeInteger(bytesWritten) && bytesWritten > 0 && bytesWritten <= bytes.length - offset, 'Summary writer made no valid progress')
      offset += bytesWritten
    }
  } catch (error) { failure = error }
  try { await handle.close() } catch (error) { failure ??= error }
  if (!failure) {
    try {
      await rename(temporary, paths.resultPath)
      installed = true
    } catch (error) { failure = error }
  }
  if (!installed) {
    try { await unlink(temporary) } catch (error) {
      if (error.code !== 'ENOENT') {
        if (failure) failure.cleanupError = error.message
        else failure = error
      }
    }
  }
  if (failure) throw failure
  return paths.resultPath
}

async function observedSizeMatches(path, observed) {
  if (observed.bytes === null) return false
  try { return await withRegularFile(path, async (handle, stat) => stat.size === observed.bytes) } catch { return false }
}

/** Diagnostic result lookup; size equality does not establish raw/index integrity. */
export async function readCaptureResult(directory) {
  const initial = capturePaths(directory)
  await realDirectory(initial.directory, 'recording directory')
  const resultPath = join(initial.directory, RESULT_FILE)
  const value = await withRegularFile(resultPath, async (handle) => {
    const bytes = await handle.readFile()
    const text = bytes.toString('utf8')
    requireResult(bytes.equals(Buffer.from(text)), 'capture-result.json: invalid UTF-8')
    try { return JSON.parse(text) } catch {
      throw Object.assign(new Error('capture-result.json: invalid JSON'), { code: 'invalid_capture_result' })
    }
  })
  const captureResult = validateCaptureResult(value)
  const paths = await resultContext(initial.directory, captureResult)
  const matches = await Promise.all([
    observedSizeMatches(paths.rawPath, captureResult.observed_files.raw),
    observedSizeMatches(paths.indexPath, captureResult.observed_files.index)
  ])
  return { directory: paths.directory, resultPath, captureResult, filesMatch: matches.every(Boolean) }
}
