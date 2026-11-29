import { join, resolve } from 'node:path'

export const MAX_INDEX_LINE_BYTES = 65536
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const HASH = /^[0-9a-f]{64}$/

export function check(condition, message, code = 'invalid_capture') {
  if (!condition) throw Object.assign(new Error(message), { code })
}

export function record(value, keys, name, optional = []) {
  check(value !== null && typeof value === 'object' && !Array.isArray(value), `${name}: expected an object`)
  for (const key of keys) check(Object.hasOwn(value, key), `${name}.${key}: missing field`)
  for (const key of Object.keys(value)) check([...keys, ...optional].includes(key), `${name}.${key}: unknown field`)
}

export function safeInteger(value, name) {
  check(Number.isSafeInteger(value) && value >= 0, `${name}: expected a nonnegative safe integer`)
}

export function uuid(value, name) {
  check(typeof value === 'string' && UUID.test(value), `${name}: expected a lowercase UUID v4`)
}

export function nonempty(value, name) {
  check(typeof value === 'string' && value.trim().length > 0, `${name}: expected a nonempty string`)
}

export function isoTimestamp(value, name) {
  const parts = typeof value === 'string' && value.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?(Z|([+-])(\d{2}):(\d{2}))$/)
  check(parts && Number.isFinite(Date.parse(value)), `${name}: expected a valid ISO timestamp with UTC offset`)
  const [, y, m, d, h, minute, s, fraction = '', zone, sign, oh, om] = parts
  const offset = zone === 'Z' ? 0 : (Number(oh) * 60 + Number(om)) * (sign === '+' ? 1 : -1)
  const local = new Date(Date.parse(value) + offset * 60000)
  check([local.getUTCFullYear(), local.getUTCMonth() + 1, local.getUTCDate(), local.getUTCHours(), local.getUTCMinutes(), local.getUTCSeconds(), local.getUTCMilliseconds()]
    .every((part, index) => part === [Number(y), Number(m), Number(d), Number(h), Number(minute), Number(s), Number(fraction.padEnd(3, '0'))][index]), `${name}: invalid calendar date`)
}

export function validateReceipt(value) {
  record(value, ['received_at', 'received_monotonic_us'], 'receipt')
  isoTimestamp(value.received_at, 'received_at')
  safeInteger(value.received_monotonic_us, 'received_monotonic_us')
  return { ...value }
}

export function validateInputClock(input, clock) {
  record(input, ['kind', 'reference'], 'input')
  check(['file', 'mock-stream', 'receiver-adapter'].includes(input.kind), 'Unsupported input kind')
  if (input.reference !== null) nonempty(input.reference, 'input.reference')
  record(clock, ['domain', 'description', 'unit', 'timing_point'], 'clock')
  check(typeof clock.domain === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(clock.domain), 'Invalid clock domain')
  nonempty(clock.description, 'clock.description')
  check(clock.description.length <= 2048 && clock.unit === 'us', 'Invalid clock description/unit')
  check(['collector-observed', 'adapter-received'].includes(clock.timing_point), 'Unsupported timing point')
  check(input.kind === 'receiver-adapter' ? clock.timing_point === 'adapter-received' : clock.timing_point === 'collector-observed', 'Input kind and timing point disagree')
}

export function validateManifest(value, { completed = false } = {}) {
  record(value, ['schemaVersion', 'scope', 'status', 'recording_id', 'test_session_id', 'core_session', 'device', 'input', 'clock',
    'recording_started_at', 'recording_started_monotonic_us', 'recording_ended_at', 'recording_ended_monotonic_us', 'files', 'integrity', 'writers_closed'], 'manifest')
  check(value.schemaVersion === 1 && value.scope === 'test-raw-capture', 'Expected test-raw-capture schemaVersion 1')
  check(['recording', 'completed'].includes(value.status) && (!completed || value.status === 'completed'), 'Capture is not completed')
  uuid(value.recording_id, 'recording_id')
  uuid(value.test_session_id, 'test_session_id')
  if (value.core_session !== null) nonempty(value.core_session, 'core_session')
  record(value.device, ['device_key', 'source', 'source_profile'], 'device')
  check(typeof value.device.device_key === 'string' && /^[a-z0-9]+(?:[_-][a-z0-9]+)*$/.test(value.device.device_key), 'Invalid device key')
  check(value.device.source === null || [`sensor:${value.device.device_key}`, `gripper:${value.device.device_key}`].includes(value.device.source), 'Device source does not match key')
  if (value.device.source_profile !== null) nonempty(value.device.source_profile, 'source_profile')
  validateInputClock(value.input, value.clock)
  isoTimestamp(value.recording_started_at, 'recording_started_at')
  safeInteger(value.recording_started_monotonic_us, 'recording_started_monotonic_us')
  record(value.files, ['raw', 'index'], 'files')
  check(value.files.raw === 'raw.bin' && value.files.index === 'chunks.ndjson', 'Unexpected capture file mapping')
  record(value.integrity, ['byte_length', 'chunk_count', 'sha256', 'index_sha256'], 'integrity')
  safeInteger(value.integrity.byte_length, 'byte_length')
  safeInteger(value.integrity.chunk_count, 'chunk_count')
  if (value.status === 'completed') {
    check(value.writers_closed === true, 'Completed capture must have closed writers')
    isoTimestamp(value.recording_ended_at, 'recording_ended_at')
    safeInteger(value.recording_ended_monotonic_us, 'recording_ended_monotonic_us')
    check(value.recording_ended_monotonic_us >= value.recording_started_monotonic_us, 'End monotonic clock precedes start')
    check(HASH.test(value.integrity.sha256) && HASH.test(value.integrity.index_sha256), 'Missing capture integrity hashes')
  } else check(value.writers_closed === false && value.recording_ended_at === null && value.recording_ended_monotonic_us === null &&
    value.integrity.sha256 === null && value.integrity.index_sha256 === null && value.integrity.byte_length === 0 && value.integrity.chunk_count === 0, 'Invalid in-progress manifest')
  return structuredClone(value)
}

export function validateIndexEntry(value, manifest, previousMonotonic = manifest.recording_started_monotonic_us) {
  record(value, ['recording_id', 'test_session_id', 'clock_domain', 'chunk_index', 'byte_offset', 'byte_length', 'received_at', 'received_monotonic_us', 'elapsed_us'], 'index entry')
  check(value.recording_id === manifest.recording_id && value.test_session_id === manifest.test_session_id && value.clock_domain === manifest.clock.domain, 'Index identity or clock domain mismatch')
  for (const key of ['chunk_index', 'byte_offset', 'byte_length', 'elapsed_us']) safeInteger(value[key], key)
  validateReceipt({ received_at: value.received_at, received_monotonic_us: value.received_monotonic_us })
  check(value.received_monotonic_us >= previousMonotonic && value.received_monotonic_us >= manifest.recording_started_monotonic_us, 'Receipt monotonic clock moved backwards')
  check(value.elapsed_us === value.received_monotonic_us - manifest.recording_started_monotonic_us, 'Index elapsed time does not match monotonic clock')
  return { ...value }
}

export function capturePaths(directory) {
  nonempty(directory, 'recordingDirectory')
  const path = resolve(directory)
  return { directory: path, manifestPath: join(path, 'recording.json'), rawPath: join(path, 'raw.bin'), indexPath: join(path, 'chunks.ndjson') }
}
