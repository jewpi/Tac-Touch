import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { test } from 'node:test'
import { URL, fileURLToPath } from 'node:url'
import {
  createSessionMetadata, createTestSession, finishTestSession,
  readTestSession, unconfirmedFields, validateSessionMetadata
} from './session-metadata.mjs'

const cliPath = fileURLToPath(new URL('./session-cli.mjs', import.meta.url))
const ID_A = '11111111-1111-4111-8111-111111111111'
const ID_B = '22222222-2222-4222-8222-222222222222'
const START = '2026-10-25T09:30:00.000+09:00'
const END = '2026-10-25T00:31:00.000Z'
const FIXED = { testSessionId: ID_A, startedAt: START }
const clone = (value) => structuredClone(value)

// Independent literals describe mocked metadata only; no hardware or product is invoked.
function spec({ unknown = false } = {}) {
  return {
    core_session: unknown ? null : 'shared-core-session',
    provenance: { kind: 'synthetic', reference: unknown ? null : 'independent unit-test literal' },
    equipment: {
      host_os: unknown ? null : 'Linux test model',
      devices: [{
        device_key: 'mock0', model: unknown ? null : 'Mock sensor',
        source: unknown ? null : 'sensor:mock0', port: unknown ? null : 'mock://fixture',
        device_id: unknown ? null : 'mock-unit', source_profile: unknown ? null : 'csv',
        channel_ids: unknown ? null : [0, 1]
      }]
    },
    versions: {
      code: unknown ? null : 'test-code-revision', firmware: unknown ? null : 'synthetic-none',
      configuration: unknown ? null : 'test-configuration'
    },
    notes: unknown ? null : 'Metadata unit model; no actual device measurement.'
  }
}

async function withTemp(run) {
  const directory = mkdtempSync(join(tmpdir(), 'session metadata tests-'))
  try { return await run(directory) } finally { rmSync(directory, { recursive: true, force: true }) }
}

function cli(args, { preload, ...options } = {}) {
  const imports = preload ? ['--import', `data:text/javascript,${encodeURIComponent(preload)}`] : []
  const result = spawnSync(process.execPath, [...imports, cliPath, ...args], { encoding: 'utf8', ...options })
  assert.ifError(result.error)
  return result
}

function failure(result) {
  assert.equal(result.status, 2)
  assert.equal(result.stdout, '')
  const error = JSON.parse(result.stderr)
  assert.ok(error && typeof error === 'object' && !Array.isArray(error))
  return error
}

function makeSymlink(target, link, context) {
  try { symlinkSync(target, link, 'file'); return true } catch (error) {
    if (!['EPERM', 'ENOSYS', 'EACCES'].includes(error.code)) throw error
    context.skip('File symlinks are unavailable in this environment')
    return false
  }
}

test('literal metadata records distinct test identity and preserves explicit facts without mutation', () => {
  const input = spec()
  const before = clone(input)
  const metadata = createSessionMetadata(input, FIXED)
  assert.deepEqual(metadata, {
    schemaVersion: 1, scope: 'test-session', test_session_id: ID_A,
    core_session: 'shared-core-session', started_at: START, ended_at: null,
    provenance: { kind: 'synthetic', reference: 'independent unit-test literal' },
    equipment: {
      host_os: 'Linux test model',
      devices: [{ device_key: 'mock0', model: 'Mock sensor', source: 'sensor:mock0', port: 'mock://fixture', device_id: 'mock-unit', source_profile: 'csv', channel_ids: [0, 1] }]
    },
    versions: { code: 'test-code-revision', firmware: 'synthetic-none', configuration: 'test-configuration' },
    notes: 'Metadata unit model; no actual device measurement.'
  })
  assert.deepEqual(input, before)
  metadata.equipment.devices[0].channel_ids.push(7)
  assert.deepEqual(input, before)
})

test('validation returns a separately owned deep clone and keeps a supplied timezone offset', () => {
  const metadata = createSessionMetadata(spec(), FIXED)
  const validated = validateSessionMetadata(metadata)
  assert.deepEqual(validated, metadata)
  assert.notEqual(validated, metadata)
  assert.equal(validated.started_at, START)
  validated.equipment.devices[0].model = 'changed copy'
  validated.equipment.devices[0].channel_ids.reverse()
  assert.equal(metadata.equipment.devices[0].model, 'Mock sensor')
  assert.deepEqual(metadata.equipment.devices[0].channel_ids, [0, 1])
})

test('unknown facts remain null and are reported by precise paths while an open end is excluded', () => {
  const metadata = createSessionMetadata(spec({ unknown: true }), FIXED)
  const fields = unconfirmedFields(metadata)
  assert.deepEqual([...fields].sort(), [
    'core_session', 'provenance.reference', 'equipment.host_os',
    'equipment.devices[0].model', 'equipment.devices[0].source', 'equipment.devices[0].port',
    'equipment.devices[0].device_id', 'equipment.devices[0].source_profile', 'equipment.devices[0].channel_ids',
    'versions.code', 'versions.firmware', 'versions.configuration', 'notes'
  ].sort())
  assert.ok(!fields.includes('ended_at'))
  assert.equal(metadata.ended_at, null)
  assert.deepEqual(unconfirmedFields(createSessionMetadata(spec(), FIXED)), [])
})

test('explicit unknowns are accepted while omitted, undefined or extra fields are rejected', () => {
  const omittedSpec = spec({ unknown: true })
  delete omittedSpec.versions.firmware
  assert.throws(() => createSessionMetadata(omittedSpec, FIXED))
  const undefinedSpec = spec({ unknown: true })
  undefinedSpec.equipment.devices[0].model = undefined
  assert.throws(() => createSessionMetadata(undefinedSpec, FIXED))
  const metadata = createSessionMetadata(spec({ unknown: true }), FIXED)
  for (const mutate of [
    (value) => { delete value.ended_at },
    (value) => { delete value.provenance.reference },
    (value) => { delete value.equipment.devices[0].channel_ids },
    (value) => { value.recording_id = 'another-identifier' },
    (value) => { value.schemaVersion = 2 }
  ]) {
    const invalid = clone(metadata)
    mutate(invalid)
    assert.throws(() => validateSessionMetadata(invalid))
  }
})

test('invalid IDs, impossible dates, offset-free dates and end-before-start are rejected', () => {
  for (const testSessionId of ['../escape', '11111111-1111-1111-8111-111111111111', '11111111-1111-4111-7111-111111111111', '']) {
    assert.throws(() => createSessionMetadata(spec(), { ...FIXED, testSessionId }))
  }
  for (const startedAt of ['2026-02-30T00:00:00Z', '2025-02-29T00:00:00Z', '2026-10-25T09:30:00', '2026-10-25', '2026-10-25T00:00:00+24:00']) {
    assert.throws(() => createSessionMetadata(spec(), { ...FIXED, startedAt }))
  }
  const metadata = createSessionMetadata(spec(), FIXED)
  for (const ended_at of ['2026-10-25T00:29:59.999Z', 'not-a-date']) {
    assert.throws(() => validateSessionMetadata({ ...metadata, ended_at }))
  }
  assert.equal(validateSessionMetadata({ ...metadata, ended_at: START }).ended_at, START)
})

test('device identity and channel membership reject ambiguous or invalid records', () => {
  for (const channels of [[], [0, 0], [-1], [0.5], [Number.MAX_SAFE_INTEGER + 1], ['0']]) {
    const input = spec()
    input.equipment.devices[0].channel_ids = channels
    assert.throws(() => createSessionMetadata(input, FIXED))
  }
  for (const [field, value] of [['device_key', '../mock'], ['device_key', 'MCU 0'], ['source', 'sensor:other'], ['source', 'core']]) {
    const input = spec()
    input.equipment.devices[0][field] = value
    assert.throws(() => createSessionMetadata(input, FIXED))
  }
  const duplicate = spec()
  duplicate.equipment.devices.push(clone(duplicate.equipment.devices[0]))
  assert.throws(() => createSessionMetadata(duplicate, FIXED))
  const confirmed = spec()
  confirmed.equipment.devices[0].channel_ids = [0, Number.MAX_SAFE_INTEGER]
  assert.deepEqual(createSessionMetadata(confirmed, FIXED).equipment.devices[0].channel_ids, [0, Number.MAX_SAFE_INTEGER])
})

test('provided and physical provenance are recorded without classifying profiles or invoking equipment', () => {
  for (const kind of ['provided', 'physical']) {
    const input = spec()
    input.provenance.kind = kind
    input.equipment.devices[0].source_profile = 'documented-experimental-profile'
    const metadata = createSessionMetadata(input, FIXED)
    assert.equal(metadata.provenance.kind, kind)
    assert.equal(metadata.equipment.devices[0].source_profile, 'documented-experimental-profile')
  }
  const invalid = spec()
  invalid.provenance.kind = 'actual-pass'
  assert.throws(() => createSessionMetadata(invalid, FIXED))
})

test('two independent mock sessions round-trip with separate test IDs and the same core session', async () => withTemp((directory) => {
  const first = createTestSession(directory, spec(), FIXED)
  const second = createTestSession(directory, spec(), { ...FIXED, testSessionId: ID_B })
  assert.notEqual(first.directory, second.directory)
  assert.equal(basename(first.directory), `20261025T003000000Z_${ID_A}`)
  assert.equal(basename(second.directory), `20261025T003000000Z_${ID_B}`)
  assert.equal(first.metadata.core_session, second.metadata.core_session)
  assert.equal(first.metadata.test_session_id, ID_A)
  assert.equal(second.metadata.test_session_id, ID_B)
  assert.deepEqual(readTestSession(first.directory), first)
  assert.deepEqual(readTestSession(second.directory), second)
  assert.deepEqual(JSON.parse(readFileSync(join(first.directory, 'metadata.json'), 'utf8')), first.metadata)
  assert.deepEqual(readdirSync(first.directory), ['metadata.json'])
  assert.deepEqual(first.unconfirmedFields, [])
}))

test('automatically allocated test IDs are independent UUIDv4 identities', async () => withTemp((directory) => {
  const first = createTestSession(directory, spec())
  const second = createTestSession(directory, spec())
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
  assert.match(first.metadata.test_session_id, uuid)
  assert.match(second.metadata.test_session_id, uuid)
  assert.notEqual(first.metadata.test_session_id, second.metadata.test_session_id)
  assert.equal(first.metadata.ended_at, null)
  assert.ok(Number.isFinite(Date.parse(first.metadata.started_at)))
}))

test('an existing session directory cannot be overwritten', async () => withTemp((directory) => {
  const first = createTestSession(directory, spec(), FIXED)
  const path = join(first.directory, 'metadata.json')
  const before = readFileSync(path)
  assert.throws(() => createTestSession(directory, spec({ unknown: true }), FIXED))
  assert.throws(() => createTestSession(directory, spec(), { ...FIXED, startedAt: '2026-10-25T00:32:00.000Z' }))
  assert.deepEqual(readFileSync(path), before)
  assert.deepEqual(readdirSync(directory), [basename(first.directory)])
}))

test('invalid configuration does not create an output root', async () => withTemp((directory) => {
  const outputRoot = join(directory, 'not-created')
  const invalid = spec()
  delete invalid.versions.code
  assert.throws(() => createTestSession(outputRoot, invalid, FIXED))
  assert.equal(existsSync(outputRoot), false)
}))

test('read refuses folder identity/time mismatches and invalid metadata without changing stored bytes', async () => withTemp((directory) => {
  const first = createTestSession(directory, spec(), FIXED)
  const path = join(first.directory, 'metadata.json')
  const original = readFileSync(path)
  for (const mutate of [
    (value) => { value.test_session_id = ID_B },
    (value) => { value.started_at = '2026-10-25T00:32:00.000Z' },
    (value) => { value.schemaVersion = 2 },
    (value) => { delete value.equipment }
  ]) {
    const invalid = clone(first.metadata)
    mutate(invalid)
    const bytes = JSON.stringify(invalid)
    writeFileSync(path, bytes)
    assert.throws(() => readTestSession(first.directory))
    assert.equal(readFileSync(path, 'utf8'), bytes)
  }
  writeFileSync(path, original)
  const wrongName = join(directory, 'wrong-folder-name')
  renameSync(first.directory, wrongName)
  assert.throws(() => readTestSession(wrongName))
}))

test('missing, malformed and non-file metadata are rejected', async () => withTemp((directory) => {
  const first = createTestSession(directory, spec(), FIXED)
  const path = join(first.directory, 'metadata.json')
  rmSync(path)
  assert.throws(() => readTestSession(first.directory))
  writeFileSync(path, '{unfinished JSON')
  assert.throws(() => readTestSession(first.directory))
  rmSync(path)
  mkdirSync(path)
  assert.throws(() => readTestSession(first.directory))
}))

test('finishing adds only the end time and refuses repeated or earlier completion', async () => withTemp((directory) => {
  const first = createTestSession(directory, spec({ unknown: true }), FIXED)
  const before = readFileSync(join(first.directory, 'metadata.json'))
  assert.throws(() => finishTestSession(first.directory, { endedAt: '2026-10-25T00:29:59.999Z' }))
  assert.deepEqual(readFileSync(join(first.directory, 'metadata.json')), before)
  const finished = finishTestSession(first.directory, { endedAt: END })
  assert.deepEqual(finished.metadata, { ...first.metadata, ended_at: END })
  assert.deepEqual(finished.unconfirmedFields, first.unconfirmedFields)
  assert.deepEqual(readTestSession(first.directory), finished)
  const finalBytes = readFileSync(join(first.directory, 'metadata.json'))
  assert.throws(() => finishTestSession(first.directory, { endedAt: '2026-10-25T00:32:00.000Z' }))
  assert.deepEqual(readFileSync(join(first.directory, 'metadata.json')), finalBytes)
  assert.deepEqual(readdirSync(first.directory), ['metadata.json'])
}))

test('an existing finish lock is preserved and prevents replacing metadata', async () => withTemp((directory) => {
  const first = createTestSession(directory, spec(), FIXED)
  const path = join(first.directory, 'metadata.json')
  const before = readFileSync(path)
  const lockPath = join(first.directory, '.metadata.lock')
  writeFileSync(lockPath, 'another operation owns this lock\n')
  assert.throws(() => finishTestSession(first.directory, { endedAt: END }))
  assert.deepEqual(readFileSync(path), before)
  assert.equal(readFileSync(lockPath, 'utf8'), 'another operation owns this lock\n')
}))

test('linked metadata is refused so finishing cannot replace or mutate a linked file', async (context) => withTemp((directory) => {
  const first = createTestSession(directory, spec(), FIXED)
  const path = join(first.directory, 'metadata.json')
  const protectedPath = join(directory, 'protected.json')
  const before = readFileSync(path)
  writeFileSync(protectedPath, before)
  rmSync(path)
  if (!makeSymlink(protectedPath, path, context)) return
  assert.throws(() => readTestSession(first.directory))
  assert.throws(() => finishTestSession(first.directory, { endedAt: END }))
  assert.deepEqual(readFileSync(protectedPath), before)
}))

test('CLI create/read/finish round-trip through paths with spaces and structured JSON', async () => withTemp((directory) => {
  const configPath = join(directory, 'input config.json')
  const outputRoot = join(directory, 'output sessions')
  writeFileSync(configPath, JSON.stringify(spec({ unknown: true })))
  const created = cli(['create', '--config', configPath, '--out', outputRoot])
  assert.equal(created.status, 0, created.stderr)
  assert.equal(created.stderr, '')
  const first = JSON.parse(created.stdout)
  assert.equal(first.metadata.scope, 'test-session')
  assert.ok(first.unconfirmedFields.includes('versions.firmware'))
  const read = cli(['read', '--session', first.directory])
  assert.equal(read.status, 0, read.stderr)
  const loaded = JSON.parse(read.stdout)
  assert.equal(loaded.directory, first.directory)
  assert.deepEqual(loaded.metadata, first.metadata)
  assert.deepEqual(loaded.unconfirmedFields, first.unconfirmedFields)
  const endedAt = new Date(Date.parse(first.metadata.started_at) + 60000).toISOString()
  const finish = cli(['finish', '--session', first.directory, '--ended-at', endedAt])
  assert.equal(finish.status, 0, finish.stderr)
  assert.equal(JSON.parse(finish.stdout).metadata.ended_at, endedAt)
  failure(cli(['finish', '--session', first.directory, '--ended-at', endedAt]))
}))

test('CLI rejects missing/duplicate/unknown arguments and malformed specs with exit 2 JSON', async () => withTemp((directory) => {
  const configPath = join(directory, 'bad.json')
  writeFileSync(configPath, JSON.stringify({ provenance: { kind: 'synthetic' } }))
  for (const args of [
    [], ['unknown'], ['create', '--config', configPath], ['read'],
    ['create', '--config', configPath, '--out', directory],
    ['read', '--session', directory, '--session', directory],
    ['read', '--session', directory, '--unknown', 'value'],
    ['finish', '--session', directory, '--ended-at'], ['--help', 'unexpected']
  ]) failure(cli(args))
  const help = cli(['--help'])
  assert.equal(help.status, 0, help.stderr)
  assert.match(help.stdout, /create/)
  assert.match(help.stdout, /finish/)
}))

test('CLI refuses corrupt UTF-8 and malformed JSON without echoing source text or creating output', async () => withTemp((directory) => {
  const marker = 'untrusted-config-content-do-not-echo'
  const corrupt = Buffer.from(JSON.stringify({ ...spec(), notes: marker }))
  corrupt[corrupt.indexOf(marker)] = 0xff
  const invalidJson = Buffer.from(`{"notes":"${marker}",broken}`)
  for (const [index, bytes] of [corrupt, invalidJson].entries()) {
    const configPath = join(directory, `invalid-${index}.json`)
    const outputRoot = join(directory, `not-created-${index}`)
    writeFileSync(configPath, bytes)
    const result = cli(['create', '--config', configPath, '--out', outputRoot])
    const response = failure(result)
    assert.equal(response.status, 'error')
    assert.equal(typeof response.error.message, 'string')
    assert.ok(!result.stderr.includes(marker))
    assert.equal(existsSync(outputRoot), false)
    assert.deepEqual(readFileSync(configPath), bytes)
  }
}))

test('a metadata write failure rolls back a new session and preserves existing root content', async () => withTemp((directory) => {
  const configPath = join(directory, 'input.json')
  const outputRoot = join(directory, 'sessions')
  mkdirSync(outputRoot)
  writeFileSync(join(outputRoot, 'keep.txt'), 'existing content\n')
  writeFileSync(configPath, JSON.stringify(spec()))
  const preload = `import fs from 'node:fs'; import { syncBuiltinESMExports } from 'node:module';
    fs.writeFileSync = () => { throw new Error('injected metadata write failure'); }; syncBuiltinESMExports();`
  failure(cli(['create', '--config', configPath, '--out', outputRoot], { preload }))
  assert.deepEqual(readdirSync(outputRoot), ['keep.txt'])
  assert.equal(readFileSync(join(outputRoot, 'keep.txt'), 'utf8'), 'existing content\n')
}))

test('a finish install failure preserves open metadata and releases owned temporary files/lock', async () => withTemp((directory) => {
  const first = createTestSession(directory, spec(), FIXED)
  const path = join(first.directory, 'metadata.json')
  const before = readFileSync(path)
  const preload = `import fs from 'node:fs'; import { syncBuiltinESMExports } from 'node:module';
    fs.renameSync = () => { throw new Error('injected atomic install failure'); }; syncBuiltinESMExports();`
  failure(cli(['finish', '--session', first.directory, '--ended-at', END], { preload }))
  assert.deepEqual(readFileSync(path), before)
  assert.deepEqual(readdirSync(first.directory), ['metadata.json'])
  assert.equal(existsSync(join(first.directory, '.metadata.lock')), false)
  assert.equal(readTestSession(first.directory).metadata.ended_at, null)
}))

const lockUnlinkFailure = `import fs from 'node:fs'; import { syncBuiltinESMExports } from 'node:module'; import { basename } from 'node:path';
  const unlink = fs.unlinkSync;
  fs.unlinkSync = (path, ...args) => {
    if (basename(String(path)) === '.metadata.lock') throw Object.assign(new Error('injected lock cleanup EACCES'), { code: 'EACCES' });
    return unlink(path, ...args);
  }; syncBuiltinESMExports();`

test('finish cleanup failure explicitly reports a saved end time rather than implying rollback', async () => withTemp((directory) => {
  const first = createTestSession(directory, spec(), FIXED)
  const result = cli(['finish', '--session', first.directory, '--ended-at', END], { preload: lockUnlinkFailure })
  const response = failure(result)
  assert.equal(response.error.code, 'session_finish_cleanup_failed')
  assert.equal(response.error.metadataSaved, true)
  assert.equal(response.error.directory, first.directory)
  assert.match(response.error.message, /saved/i)
  assert.match(response.error.message, /lock/i)
  assert.deepEqual(readTestSession(first.directory).metadata, { ...first.metadata, ended_at: END })
  assert.deepEqual(readdirSync(first.directory).sort(), ['.metadata.lock', 'metadata.json'])
}))

test('finish cleanup failure preserves the original validation error and reports cleanup separately', async () => withTemp((directory) => {
  const first = createTestSession(directory, spec(), FIXED)
  const endedAt = '2026-10-25T00:29:59.999Z'
  let originalError
  try { finishTestSession(first.directory, { endedAt }) } catch (error) { originalError = error }
  assert.equal(originalError?.code, 'invalid_metadata')
  const metadataPath = join(first.directory, 'metadata.json')
  const before = readFileSync(metadataPath)
  const result = cli(['finish', '--session', first.directory, '--ended-at', endedAt], { preload: lockUnlinkFailure })
  const response = failure(result)
  assert.equal(response.error.code, originalError.code)
  assert.equal(response.error.message, originalError.message)
  assert.match(response.error.cleanupError, /injected lock cleanup EACCES/)
  assert.equal(response.error.metadataSaved, undefined)
  assert.deepEqual(readFileSync(metadataPath), before)
  assert.equal(readTestSession(first.directory).metadata.ended_at, null)
  assert.deepEqual(readdirSync(first.directory).sort(), ['.metadata.lock', 'metadata.json'])
}))
