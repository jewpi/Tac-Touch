import { Buffer } from 'node:buffer'
import { randomUUID } from 'node:crypto'
import {
  closeSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync,
  renameSync, rmdirSync, unlinkSync, writeFileSync
} from 'node:fs'
import { basename, join, resolve } from 'node:path'

const SPEC_KEYS = ['core_session', 'provenance', 'equipment', 'versions', 'notes']
const META_KEYS = ['schemaVersion', 'scope', 'test_session_id', 'started_at', 'ended_at', ...SPEC_KEYS]
const DEVICE_KEYS = ['device_key', 'model', 'source', 'port', 'device_id', 'source_profile', 'channel_ids']
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const DEVICE_KEY = /^[a-z0-9]+(?:[_-][a-z0-9]+)*$/
const FILE = 'metadata.json'
const LOCK = '.metadata.lock'

function requireValue(condition, message, code = 'invalid_metadata') {
  if (!condition) throw Object.assign(new Error(message), { code })
}

function object(value, keys, path, optional = []) {
  requireValue(value !== null && typeof value === 'object' && !Array.isArray(value) &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value)), `${path}: expected an object`)
  for (const key of keys) requireValue(Object.hasOwn(value, key), `${path}.${key}: missing required field`)
  for (const key of Object.keys(value)) requireValue([...keys, ...optional].includes(key), `${path}.${key}: unknown field`)
}

function textOrUnknown(value, path) {
  requireValue(value === null || (typeof value === 'string' && value.trim().length > 0), `${path}: use a nonempty string or explicit null for unconfirmed information`)
}

function timestamp(value, path) {
  const match = typeof value === 'string' && value.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,3})?(Z|[+-]\d{2}:\d{2})$/)
  requireValue(match, `${path}: expected an ISO 8601 timestamp with an explicit UTC offset`)
  const [, year, month, day, hour, minute, second, offset] = match
  const leap = Number(year) % 4 === 0 && (Number(year) % 100 !== 0 || Number(year) % 400 === 0)
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]
  requireValue(Number(month) >= 1 && Number(month) <= 12 && Number(day) >= 1 && Number(day) <= days[Number(month) - 1] &&
    Number(hour) < 24 && Number(minute) < 60 && Number(second) < 60 &&
    (offset === 'Z' || (Number(offset.slice(1, 3)) < 24 && Number(offset.slice(4)) < 60)) && Number.isFinite(Date.parse(value)),
  `${path}: invalid calendar date or UTC offset`)
  return Date.parse(value)
}

function validateSpec(spec) {
  object(spec, SPEC_KEYS, 'spec')
  textOrUnknown(spec.core_session, 'core_session')
  textOrUnknown(spec.notes, 'notes')
  object(spec.provenance, ['kind', 'reference'], 'provenance')
  requireValue(['synthetic', 'provided', 'physical'].includes(spec.provenance.kind), 'provenance.kind: expected synthetic, provided or physical')
  textOrUnknown(spec.provenance.reference, 'provenance.reference')
  object(spec.versions, ['code', 'firmware', 'configuration'], 'versions')
  for (const key of ['code', 'firmware', 'configuration']) textOrUnknown(spec.versions[key], `versions.${key}`)
  object(spec.equipment, ['host_os', 'devices'], 'equipment')
  textOrUnknown(spec.equipment.host_os, 'equipment.host_os')
  requireValue(Array.isArray(spec.equipment.devices) && spec.equipment.devices.length > 0, 'equipment.devices: include at least one declared device, using null for its unconfirmed details')
  const keys = new Set()
  for (const [index, device] of spec.equipment.devices.entries()) {
    const path = `equipment.devices[${index}]`
    object(device, DEVICE_KEYS, path)
    requireValue(typeof device.device_key === 'string' && DEVICE_KEY.test(device.device_key) && !keys.has(device.device_key), `${path}.device_key: expected a unique lowercase portable device key`)
    keys.add(device.device_key)
    for (const key of ['model', 'source', 'port', 'device_id', 'source_profile']) textOrUnknown(device[key], `${path}.${key}`)
    requireValue(device.source === null || [`sensor:${device.device_key}`, `gripper:${device.device_key}`].includes(device.source), `${path}.source: must match sensor:<device_key> or gripper:<device_key>, or be null`)
    requireValue(device.channel_ids === null || (Array.isArray(device.channel_ids) && device.channel_ids.length > 0 &&
      device.channel_ids.every((id) => Number.isSafeInteger(id) && id >= 0) && new Set(device.channel_ids).size === device.channel_ids.length),
    `${path}.channel_ids: expected unique nonnegative channel IDs, or null`)
  }
}

/** A test preparation session is separate from a product core session or recording. */
export function createSessionMetadata(spec, options = {}) {
  object(options, [], 'options', ['testSessionId', 'startedAt'])
  validateSpec(spec)
  const metadata = {
    schemaVersion: 1, scope: 'test-session',
    test_session_id: options.testSessionId === undefined ? randomUUID() : options.testSessionId,
    started_at: options.startedAt === undefined ? new Date().toISOString() : options.startedAt,
    ended_at: null, ...structuredClone(spec)
  }
  return validateSessionMetadata(metadata)
}

export function validateSessionMetadata(value) {
  object(value, META_KEYS, 'metadata')
  requireValue(value.schemaVersion === 1 && value.scope === 'test-session', 'metadata: expected test-session schemaVersion 1')
  requireValue(typeof value.test_session_id === 'string' && UUID.test(value.test_session_id), 'test_session_id: expected a lowercase UUID v4')
  const started = timestamp(value.started_at, 'started_at')
  if (value.ended_at !== null) requireValue(timestamp(value.ended_at, 'ended_at') >= started, 'ended_at: must not precede started_at')
  validateSpec(Object.fromEntries(SPEC_KEYS.map((key) => [key, value[key]])))
  return structuredClone(value)
}

export function unconfirmedFields(value) {
  const metadata = validateSessionMetadata(value)
  const paths = []
  const walk = (item, path) => {
    if (item === null) {
      if (path !== 'ended_at') paths.push(path)
    } else if (Array.isArray(item)) item.forEach((entry, index) => walk(entry, `${path}[${index}]`))
    else if (typeof item === 'object') for (const [key, entry] of Object.entries(item)) walk(entry, path ? `${path}.${key}` : key)
  }
  walk(metadata, '')
  return paths.sort()
}

function directoryName(metadata) {
  const utc = new Date(metadata.started_at).toISOString().replaceAll(/[-:.]/g, '')
  return `${utc}_${metadata.test_session_id}`
}

function assertDirectory(directory) {
  requireValue(typeof directory === 'string' && directory.trim().length > 0, 'session directory: expected a path', 'invalid_storage')
  const path = resolve(directory)
  const stat = lstatSync(path)
  requireValue(stat.isDirectory() && !stat.isSymbolicLink(), 'session directory: expected a real directory', 'invalid_storage')
  return path
}

function snapshot(directory, metadata) {
  return { directory, metadata, unconfirmedFields: unconfirmedFields(metadata) }
}

function readMetadata(directory) {
  const path = join(directory, FILE)
  const stat = lstatSync(path)
  requireValue(stat.isFile() && !stat.isSymbolicLink(), 'metadata.json: expected a regular file', 'invalid_storage')
  const bytes = readFileSync(path)
  const text = bytes.toString('utf8')
  requireValue(bytes.equals(Buffer.from(text)), 'metadata.json: invalid UTF-8', 'invalid_storage')
  let value
  try { value = JSON.parse(text) } catch { throw Object.assign(new Error('metadata.json: invalid JSON'), { code: 'invalid_storage' }) }
  const metadata = validateSessionMetadata(value)
  requireValue(basename(directory) === directoryName(metadata), 'session directory does not match its metadata ID/start time', 'invalid_storage')
  return metadata
}

function writeAtomic(directory, metadata) {
  const temporary = join(directory, `.metadata-${randomUUID()}.tmp`)
  const fd = openSync(temporary, 'wx', 0o600)
  let failure
  try { writeFileSync(fd, `${JSON.stringify(metadata, null, 2)}\n`, 'utf8') } catch (error) { failure = error }
  try { closeSync(fd) } catch (error) { failure ??= error }
  if (!failure) {
    try { renameSync(temporary, join(directory, FILE)) } catch (error) { failure = error }
  }
  try { unlinkSync(temporary) } catch (error) { if (error.code !== 'ENOENT') failure ??= error }
  if (failure) throw failure
}

export function createTestSession(outputRoot, spec, options = {}) {
  requireValue(typeof outputRoot === 'string' && outputRoot.trim().length > 0, 'outputRoot: expected a path', 'invalid_storage')
  const metadata = createSessionMetadata(spec, options)
  const root = resolve(outputRoot)
  mkdirSync(root, { recursive: true })
  requireValue(!readdirSync(root).some((name) => name.endsWith(`_${metadata.test_session_id}`)), 'test_session_id already exists in this output root', 'session_exists')
  const directory = join(root, directoryName(metadata))
  mkdirSync(directory)
  try { writeAtomic(directory, metadata) } catch (error) {
    // Only our newly-created empty directory can be removed; preserve any other content.
    try { rmdirSync(directory) } catch { /* Leave a nonempty or inaccessible directory for inspection. */ }
    throw error
  }
  return snapshot(directory, metadata)
}

export function readTestSession(directory) {
  const path = assertDirectory(directory)
  return snapshot(path, readMetadata(path))
}

/** End the test preparation session only; this does not close any product/raw-stream writer. */
export function finishTestSession(directory, options = {}) {
  object(options, [], 'options', ['endedAt'])
  const path = assertDirectory(directory)
  const lockPath = join(path, LOCK)
  let fd
  try { fd = openSync(lockPath, 'wx', 0o600) } catch (error) {
    if (error.code === 'EEXIST') throw Object.assign(new Error('session metadata is busy; existing lock was preserved'), { code: 'session_busy' })
    throw error
  }
  let result
  let failure
  let metadataSaved = false
  try {
    const metadata = readMetadata(path)
    requireValue(metadata.ended_at === null, 'test session already finished', 'session_finished')
    metadata.ended_at = options.endedAt === undefined ? new Date().toISOString() : options.endedAt
    requireValue(metadata.ended_at !== null, 'endedAt: expected a timestamp')
    validateSessionMetadata(metadata)
    writeAtomic(path, metadata)
    metadataSaved = true
    result = snapshot(path, metadata)
  } catch (error) { failure = error }
  let cleanupFailure
  try { closeSync(fd) } catch (error) { cleanupFailure = error }
  try { unlinkSync(lockPath) } catch (error) { cleanupFailure ??= error }
  if (failure) {
    if (cleanupFailure) failure.cleanupError = cleanupFailure.message
    throw failure
  }
  if (cleanupFailure) throw Object.assign(new Error('End time was saved, but metadata lock cleanup failed; read the session and inspect the lock before retrying'), {
    code: 'session_finish_cleanup_failed', metadataSaved, directory: path
  })
  return result
}
