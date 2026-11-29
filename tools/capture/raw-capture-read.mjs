import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { constants, lstatSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { basename, dirname } from 'node:path'
import { readTestSession } from './session-metadata.mjs'
import { MAX_INDEX_LINE_BYTES, capturePaths, validateIndexEntry, validateManifest } from './raw-capture-format.mjs'

const READ_BYTES = 64 * 1024

function requireCapture(condition, message) {
  if (!condition) throw Object.assign(new Error(message), { code: 'invalid_raw_capture' })
}

function directory(path, label) {
  const stat = lstatSync(path)
  requireCapture(stat.isDirectory() && !stat.isSymbolicLink(), `${label}: expected a real directory`)
}

async function withRegularFile(path, operation) {
  const before = lstatSync(path)
  requireCapture(before.isFile() && !before.isSymbolicLink(), `${basename(path)}: expected a regular file without a symbolic link`)
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  let result
  let failure
  try {
    const opened = await handle.stat()
    requireCapture(opened.isFile() && opened.dev === before.dev && opened.ino === before.ino, `${basename(path)}: file changed while opening`)
    result = await operation(handle)
  } catch (error) { failure = error }
  try { await handle.close() } catch (error) { failure ??= error }
  if (failure) throw failure
  return result
}

function jsonBytes(bytes, label) {
  const text = bytes.toString('utf8')
  requireCapture(bytes.equals(Buffer.from(text)), `${label}: invalid UTF-8`)
  try { return JSON.parse(text) } catch {
    throw Object.assign(new Error(`${label}: invalid JSON`), { code: 'invalid_raw_capture' })
  }
}

function addLength(total, length, label) {
  const next = total + length
  requireCapture(Number.isSafeInteger(next) && next >= 0, `${label}: byte count exceeds safe integer range`)
  return next
}

async function verifyRaw(path, manifest) {
  return withRegularFile(path, async (handle) => {
    const hash = createHash('sha256')
    let length = 0
    for await (const bytes of handle.createReadStream({ highWaterMark: READ_BYTES, autoClose: false })) {
      length = addLength(length, bytes.length, 'raw.bin')
      requireCapture(length <= manifest.integrity.byte_length, 'raw.bin: more bytes than the completed manifest declares')
      hash.update(bytes)
    }
    requireCapture(length === manifest.integrity.byte_length, 'raw.bin: byte length differs from the completed manifest')
    requireCapture(hash.digest('hex') === manifest.integrity.sha256, 'raw.bin: SHA-256 differs from the completed manifest')
  })
}

async function verifyIndex(path, manifest) {
  return withRegularFile(path, async (handle) => {
    const hash = createHash('sha256')
    let pending = Buffer.alloc(0)
    let count = 0
    let offset = 0
    let previousMonotonic = manifest.recording_started_monotonic_us

    function entryLine(bytes) {
      requireCapture(bytes.length > 0, `chunks.ndjson line ${count + 1}: blank index lines are not permitted`)
      const entry = jsonBytes(bytes, `chunks.ndjson line ${count + 1}`)
      validateIndexEntry(entry, manifest, previousMonotonic)
      requireCapture(entry.chunk_index === count, `chunks.ndjson line ${count + 1}: chunk_index is not sequential`)
      requireCapture(entry.byte_offset === offset, `chunks.ndjson line ${count + 1}: byte_offset is not contiguous`)
      requireCapture(entry.received_monotonic_us <= manifest.recording_ended_monotonic_us, `chunks.ndjson line ${count + 1}: receipt occurs after recording end`)
      offset = addLength(offset, entry.byte_length, 'chunks.ndjson')
      requireCapture(offset <= manifest.integrity.byte_length, 'chunks.ndjson: indexed bytes exceed the completed manifest')
      count++
      requireCapture(count <= manifest.integrity.chunk_count, 'chunks.ndjson: more chunks than the completed manifest declares')
      previousMonotonic = entry.received_monotonic_us
    }

    for await (const bytes of handle.createReadStream({ highWaterMark: READ_BYTES, autoClose: false })) {
      hash.update(bytes)
      let start = 0
      for (let end = bytes.indexOf(10); end !== -1; end = bytes.indexOf(10, start)) {
        const part = bytes.subarray(start, end)
        requireCapture(pending.length + part.length + 1 <= MAX_INDEX_LINE_BYTES, 'chunks.ndjson: index line exceeds the bounded line size')
        entryLine(pending.length ? Buffer.concat([pending, part]) : part)
        pending = Buffer.alloc(0)
        start = end + 1
      }
      if (start < bytes.length) {
        const part = bytes.subarray(start)
        requireCapture(pending.length + part.length < MAX_INDEX_LINE_BYTES, 'chunks.ndjson: index line exceeds the bounded line size')
        pending = pending.length ? Buffer.concat([pending, part]) : Buffer.from(part)
      }
    }
    requireCapture(pending.length === 0, 'chunks.ndjson: final entry is incomplete or lacks its LF terminator')
    requireCapture(count === manifest.integrity.chunk_count, 'chunks.ndjson: chunk count differs from the completed manifest')
    requireCapture(offset === manifest.integrity.byte_length, 'chunks.ndjson: indexed byte count differs from the completed manifest')
    requireCapture(hash.digest('hex') === manifest.integrity.index_sha256, 'chunks.ndjson: SHA-256 differs from the completed manifest')
  })
}

/** Verify a closed raw recording without decoding its payload or loading raw/index contents as arrays. */
export async function readRawCapture(recordingDirectory) {
  const paths = capturePaths(recordingDirectory)
  directory(paths.directory, 'recording directory')
  const recordingsDirectory = dirname(paths.directory)
  requireCapture(basename(recordingsDirectory) === 'recordings', 'recording directory must be inside a test session recordings directory')
  directory(recordingsDirectory, 'recordings directory')
  const session = readTestSession(dirname(recordingsDirectory))
  const manifest = await withRegularFile(paths.manifestPath, async (handle) => jsonBytes(await handle.readFile(), 'recording.json'))
  validateManifest(manifest, { completed: true })
  requireCapture(basename(paths.directory) === manifest.recording_id, 'recording folder UUID differs from recording.json')
  requireCapture(manifest.test_session_id === session.metadata.test_session_id, 'recording test_session_id differs from the parent test session')
  requireCapture(manifest.core_session === session.metadata.core_session, 'recording core_session differs from the parent test session')
  const device = session.metadata.equipment.devices.find((candidate) => candidate.device_key === manifest.device.device_key)
  requireCapture(device && device.source === manifest.device.source && device.source_profile === manifest.device.source_profile, 'recording device mapping differs from the parent test session')
  await verifyIndex(paths.indexPath, manifest)
  await verifyRaw(paths.rawPath, manifest)
  return { directory: paths.directory, manifest, rawPath: paths.rawPath, indexPath: paths.indexPath, verified: true }
}
