import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'

const DIRECTORY = 'tests/fixtures/sensor-csv'
const RAW_FIELDS = ['dx', 'dy', 'frame_avg', 'shutter', 'iqa']
const CONFIG_FIELDS = ['channelCount', 'frames', 'startTimeMs', 'intervalMs']
const UINT32_MAX = 0xffffffff
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')

function requireValue(condition, where, message) {
  if (!condition) throw new Error(`${where}: ${message}`)
}

function object(value, required, optional, where) {
  requireValue(value !== null && typeof value === 'object' && !Array.isArray(value), where, 'expected an object')
  for (const key of required) requireValue(Object.hasOwn(value, key), where, `missing ${key}`)
  for (const key of Object.keys(value)) requireValue([...required, ...optional].includes(key), where, `unknown field ${key}`)
}

function integer(value, low, high, where) {
  requireValue(Number.isSafeInteger(value) && value >= low && value <= high, where, `expected an integer between ${low} and ${high}`)
  return value
}

function equal(actual, expected, where, message) {
  requireValue(isDeepStrictEqual(actual, expected), where, message)
}

function jsonValue(bytes, where) {
  const text = bytes.toString('utf8')
  requireValue(bytes.equals(Buffer.from(text)), where, 'JSON must be valid UTF-8')
  try { return JSON.parse(text) } catch (error) { throw new Error(`${where}: invalid JSON (${error.message})`) }
}

function configValue(value, channelCount, where) {
  object(value, CONFIG_FIELDS, [], where)
  integer(value.channelCount, 1, 8, `${where}.channelCount`)
  equal(value.channelCount, channelCount, where, 'channelCount differs from fixture name')
  integer(value.frames, 1, 10000, `${where}.frames`)
  integer(value.startTimeMs, 0, UINT32_MAX, `${where}.startTimeMs`)
  integer(value.intervalMs, 1, UINT32_MAX, `${where}.intervalMs`)
  integer(value.startTimeMs + (value.frames - 1) * value.intervalMs, 0, UINT32_MAX, `${where}.lastTimeMs`)
  return { ...value }
}

function fixtureLines(csv, where) {
  const text = csv.toString('utf8')
  requireValue(csv.equals(Buffer.from(text)) && /^[\x20-\x7e\n]+$/.test(text) && text.endsWith('\n'), where, 'expected ASCII CSV with LF and a final newline')
  let byteOffset = 0
  return text.slice(0, -1).split('\n').map((rawLine, index) => {
    const row = { lineNumber: index + 1, rawLine, byteOffset, byteLength: Buffer.byteLength(rawLine) }
    byteOffset += row.byteLength + 1
    return row
  })
}

function headerFor(channelCount) {
  return ['time_ms', ...Array.from({ length: channelCount }, (_, channel) =>
    RAW_FIELDS.map((field) => channelCount === 1 ? field : `ch${channel}_${field}`)).flat()].join(',')
}

function frameValue(value, channelCount, kind, where) {
  object(value, ['timeMs', 'channels'], [], where)
  integer(value.timeMs, 0, UINT32_MAX, `${where}.timeMs`)
  requireValue(Array.isArray(value.channels) && value.channels.length === channelCount, where, 'channel count differs from config')
  const channels = value.channels.map((channel, index) => {
    const at = `${where}.channels[${index}]`
    const flags = kind === 'normal' ? ['ok'] : ['legacyOk', 'read_ok', 'suspect_fail', 'quality_state']
    object(channel, ['dx', 'dy', 'frameAvg', 'shutter', 'iqa', ...flags], [], at)
    integer(channel.dx, -2048, 2047, `${at}.dx`)
    integer(channel.dy, -2048, 2047, `${at}.dy`)
    for (const field of ['frameAvg', 'shutter', 'iqa']) integer(channel[field], 0, 255, `${at}.${field}`)
    const suspect = channel.dx === 0 && channel.dy === 0 && channel.frameAvg === 0 && channel.shutter === 0 && channel.iqa === 255
    if (kind === 'normal') {
      requireValue(channel.ok === true && !suspect, at, 'normal ok must be true and must not describe a suspect tuple')
    } else {
      requireValue(channel.legacyOk === !suspect && channel.suspect_fail === suspect, at, 'legacyOk/suspect_fail disagree with the complete five-field tuple')
      requireValue(channel.read_ok === null, at, 'csv read_ok must be null, never legacyOk')
      requireValue(channel.quality_state === 'not_evaluated', at, 'csv quality_state must remain not_evaluated')
    }
    return {
      channel_id: index, dx: channel.dx, dy: channel.dy, frame_avg: channel.frameAvg,
      shutter: channel.shutter, iqa: channel.iqa, read_ok: null,
      suspect_fail: suspect, quality_state: 'not_evaluated'
    }
  })
  return { t_device_ms: value.timeMs, channels }
}

function csvInteger(token, where) {
  requireValue(typeof token === 'string' && /^-?\d+$/.test(token), where, 'expected an integer CSV token')
  return integer(Number(token), Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER, where)
}

// Check the independent supplied oracle against original bytes; never regenerate it or call a product parser.
function checkFrameLine(line, frame, where) {
  const expected = [frame.t_device_ms, ...frame.channels.flatMap((channel) => RAW_FIELDS.map((field) => channel[field]))]
  const tokens = line.split(',')
  equal(tokens.length, expected.length, where, 'CSV frame width differs from oracle')
  tokens.forEach((token, index) => equal(csvInteger(token, `${where}.column[${index + 1}]`), expected[index], where, `CSV value differs from oracle at column ${index + 1}`))
}

function normalRows(oracle, lines, config, where) {
  object(oracle, ['schemaVersion', 'source', 'config', 'frames'], [], where)
  requireValue(oracle.schemaVersion === 1 && oracle.source === 'synthetic', where, 'expected a synthetic normal schemaVersion 1 oracle')
  equal(oracle.config, config, where, 'oracle config differs from fixture config')
  requireValue(Array.isArray(oracle.frames) && oracle.frames.length === config.frames, where, 'oracle frame count differs from config')
  equal(lines.length, config.frames + 1, where, 'CSV row count differs from config')
  equal(lines[0].rawLine, headerFor(config.channelCount), where, 'CSV header differs from csv profile')
  return [
    { ...lines[0], id: 'header', type: 'ignored' },
    ...oracle.frames.map((value, index) => {
      const at = `${where}.frames[${index}]`
      const frame = frameValue(value, config.channelCount, 'normal', at)
      equal(frame.t_device_ms, config.startTimeMs + index * config.intervalMs, at, 'device time differs from config')
      checkFrameLine(lines[index + 1].rawLine, frame, at)
      return { ...lines[index + 1], id: `frame-${index}`, type: 'frame', frame }
    })
  ]
}

function location(column, channelCount, where) {
  integer(column, 1, 1 + 5 * channelCount, `${where}.column`)
  return column === 1 ? { channel: null, field: 'time_ms' }
    : { channel: Math.floor((column - 2) / 5), field: RAW_FIELDS[(column - 2) % 5] }
}

function isSuspectFault(fault) {
  // The pre-!54 fixture name is metadata compatibility, never proof of a failed read.
  return fault?.kind === 'suspect-fail' || fault?.kind === 'read-failure'
}

function checkFault(fault, row, channelCount, where) {
  requireValue(fault !== null && typeof fault === 'object' && !Array.isArray(fault), where, 'fault must be an object')
  const tokens = row.rawLine.split(',')
  const columns = 1 + channelCount * 5
  if (isSuspectFault(fault)) {
    requireValue(row.type === 'frame', where, 'suspect-fail must describe a frame')
    const multiple = Object.hasOwn(fault, 'channels')
    object(fault, multiple ? ['kind', 'channels', 'columns'] : ['kind', 'channel', 'columns', 'fields'], [], where)
    const channels = multiple ? fault.channels : [fault.channel]
    requireValue(Array.isArray(channels) && channels.length > 0, where, 'fault channels must not be empty')
    channels.forEach((channel) => integer(channel, 0, channelCount - 1, `${where}.channel`))
    equal(channels, row.suspectFailChannels, where, 'fault channels differ from suspect tuple positions')
    equal(fault.columns, channels.flatMap((channel) => RAW_FIELDS.map((_, field) => 2 + 5 * channel + field)), where, 'fault columns differ from channel positions')
    if (!multiple) equal(fault.fields, RAW_FIELDS, where, 'fault fields differ from csv profile')
  } else if (fault.kind === 'header-width-mismatch') {
    object(fault, ['kind', 'expectedColumns', 'declaredChannels', 'actualColumns', 'actualChannels'], [], where)
    requireValue(row.type === 'policy_pending', where, 'header width policy must remain pending')
    integer(fault.actualChannels, 1, 8, `${where}.actualChannels`)
    requireValue(fault.actualChannels !== channelCount, where, 'width mismatch must use a different channel count')
    equal([fault.expectedColumns, fault.declaredChannels, fault.actualColumns], [columns, channelCount, tokens.length], where, 'fault width metadata differs from original row')
    equal(tokens.length, 1 + 5 * fault.actualChannels, where, 'actual channel count differs from row width')
  } else {
    object(fault, ['kind', 'column', 'channel', 'field'], [], where)
    if (fault.kind === 'missing-column') {
      requireValue(row.category === 'invalid', where, 'missing-column must be an invalid row')
      equal([tokens.length, fault.column, fault.channel, fault.field], [columns - 1, columns, channelCount - 1, 'iqa'], where, 'missing-column position differs from original row')
    } else if (fault.kind === 'extra-column') {
      requireValue(row.category === 'invalid', where, 'extra-column must be an invalid row')
      equal([tokens.length, fault.column, fault.channel, fault.field], [columns + 1, columns + 1, null, null], where, 'extra-column position differs from original row')
    } else if (fault.kind === 'nonnumeric' || fault.kind === 'empty-field') {
      equal(tokens.length, columns, where, 'fault row width differs from config')
      equal({ channel: fault.channel, field: fault.field }, location(fault.column, channelCount, where), where, 'fault field/channel differs from column')
      if (fault.kind === 'empty-field') requireValue(row.type === 'policy_pending' && tokens[fault.column - 1] === '', where, 'empty-field must identify a pending empty token')
      else requireValue(row.category === 'invalid' && tokens[fault.column - 1] !== '' && !Number.isFinite(Number(tokens[fault.column - 1])), where, 'nonnumeric fault does not identify a nonnumeric token')
    } else throw new Error(`${where}: unknown fault kind ${String(fault.kind)}`)
  }
}

function errorRows(oracle, lines, config, where) {
  object(oracle, ['schemaVersion', 'source', 'normalConfig', 'expectationBasis', 'numbering', 'summary', 'rows'], [], where)
  requireValue(oracle.schemaVersion === 2 && oracle.source === 'synthetic', where, 'expected a synthetic errors schemaVersion 2 oracle')
  equal(oracle.normalConfig, config, where, 'oracle normalConfig differs from fixture config')
  requireValue(Array.isArray(oracle.rows) && oracle.rows.length === lines.length, where, 'oracle rows differ from CSV row count')
  equal(oracle.numbering, { lineNumber: '1-based including headers and blank lines', column: '1-based including time_ms', channel: '0-based' }, where, 'oracle numbering differs from row/column convention')
  requireValue(oracle.expectationBasis?.frameShape === 'fixture-raw-fields-not-core-message' && oracle.expectationBasis?.legacyOkMeaning === 'not-five-field-suspect-tuple', where, 'oracle must describe raw fixture fields and legacyOk meaning')
  equal(lines[0].rawLine, headerFor(config.channelCount), where, 'CSV header differs from csv profile')
  const ids = new Set()
  let dataIndex = 0
  const rows = oracle.rows.map((value, index) => {
    const at = `${where}.rows[${index}]`
    object(value, ['id', 'lineNumber', 'category', 'expected'], ['sourceFrameIndex', 'fault', 'recoversFrom', 'suspectFailChannels', 'policyStatus', 'proposedExpected'], at)
    requireValue(typeof value.id === 'string' && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value.id), at, 'invalid row id')
    requireValue(!ids.has(value.id), at, `duplicate row id ${value.id}`)
    ids.add(value.id)
    equal(value.lineNumber, index + 1, at, 'lineNumber differs from original row position')
    const row = { ...lines[index], id: value.id, category: value.category }
    if (value.category === 'pending') {
      requireValue(value.expected === null && value.policyStatus === 'proposed-pc-review', at, 'pending policy requires expected:null and proposed-pc-review status')
      row.type = 'policy_pending'
      row.policyStatus = value.policyStatus
      // proposedExpected is intentionally not returned as a pass criterion.
    } else {
      requireValue(value.expected !== null && typeof value.expected === 'object', at, 'missing expected object')
      row.type = value.expected.type
      if (value.category === 'frame') {
        object(value.expected, ['type', 'frame'], [], at)
        equal(row.type, 'frame', at, 'frame category requires frame expectation')
        row.frame = frameValue(value.expected.frame, config.channelCount, 'errors', at)
        checkFrameLine(row.rawLine, row.frame, at)
        const suspects = row.frame.channels.filter((channel) => channel.suspect_fail).map((channel) => channel.channel_id)
        equal(value.suspectFailChannels, suspects, at, 'suspectFailChannels differ from tuple positions')
        requireValue(suspects.length === 0 || isSuspectFault(value.fault), at, 'suspect frame is missing suspect-fail fault metadata')
        row.suspectFailChannels = [...suspects]
      } else if (value.category === 'info') {
        object(value.expected, ['type', 'text'], [], at)
        requireValue(row.type === 'info' && row.rawLine.startsWith('#'), at, 'info expectation must correspond to a comment row')
        equal(value.expected.text, row.rawLine.replace(/^#\s*/, ''), at, 'info text differs from original row')
        row.text = value.expected.text
      } else {
        requireValue(['header', 'blank', 'invalid'].includes(value.category), at, 'unknown row category')
        object(value.expected, ['type'], [], at)
        equal(row.type, 'ignored', at, 'header/blank/invalid must be ignored reference rows')
        if (value.category === 'header') requireValue(index === 0 && row.rawLine === headerFor(config.channelCount), at, 'header must be the first row')
        if (value.category === 'blank') equal(row.rawLine, '', at, 'blank category must identify an empty original row')
      }
    }
    if (['frame', 'invalid', 'pending'].includes(value.category)) {
      equal(value.sourceFrameIndex, dataIndex % config.frames, at, 'sourceFrameIndex differs from source pattern position')
      row.sourceFrameIndex = value.sourceFrameIndex
      const deviceTime = integer(config.startTimeMs + dataIndex * config.intervalMs, 0, UINT32_MAX, `${at}.deviceTime`)
      if (!(value.fault?.kind === 'nonnumeric' && value.fault.column === 1)) {
        equal(csvInteger(row.rawLine.split(',')[0], at), deviceTime, at, 'device time differs from candidate row position')
      }
      dataIndex++
    }
    if (Object.hasOwn(value, 'fault')) {
      row.fault = structuredClone(value.fault)
      checkFault(row.fault, row, config.channelCount, `${at}.fault`)
    } else requireValue(!['invalid', 'pending'].includes(value.category), at, 'invalid/pending row is missing fault metadata')
    if (Object.hasOwn(value, 'recoversFrom')) row.recoversFrom = value.recoversFrom
    requireValue(!value.id.startsWith('recover-') || Object.hasOwn(value, 'recoversFrom'), at, 'recovery row is missing recoversFrom')
    return row
  })
  requireValue(rows[0]?.category === 'header', where, 'first oracle row must be the header')
  rows.forEach((row, index) => {
    if (Object.hasOwn(row, 'recoversFrom')) {
      requireValue(typeof row.recoversFrom === 'string' && index > 0 && row.recoversFrom === rows[index - 1].id && row.id === `recover-${row.recoversFrom}`, where, 'recovery must refer to the immediately preceding fault/boundary row')
      requireValue(row.type === 'frame' && row.suspectFailChannels.length === 0, where, 'recovery must provide a nonsuspect frame')
    }
    if (row.fault) equal(rows[index + 1]?.recoversFrom, row.id, where, 'fault row is missing its next recovery frame')
  })
  const counts = {
    lineCount: rows.length,
    referenceFrameCount: rows.filter((row) => row.type === 'frame').length,
    referenceIgnoredLineCount: rows.filter((row) => row.type === 'ignored').length,
    referenceInfoCount: rows.filter((row) => row.type === 'info').length,
    suspectFailFrameCount: rows.filter((row) => row.type === 'frame' && row.suspectFailChannels.length > 0).length,
    pendingLineCount: rows.filter((row) => row.type === 'policy_pending').length
  }
  equal(oracle.summary, counts, where, 'oracle summary differs from validated rows (pending rows are not pass/fail frames)')
  return rows
}

/** Read six immutable fixture sources and normalize only raw expectations, never a sensor/frame envelope. */
export function loadRegressionFixtures(repoRoot) {
  requireValue(typeof repoRoot === 'string' && repoRoot.length > 0, 'repoRoot', 'expected a repository root path')
  const fixtures = []
  for (const channelCount of [1, 4, 8]) {
    const configPath = `${DIRECTORY}/normal-${channelCount}ch.config.json`
    const configBytes = readFileSync(resolve(repoRoot, configPath))
    const normalConfig = configValue(jsonValue(configBytes, configPath), channelCount, configPath)
    for (const kind of ['normal', 'errors']) {
      const id = `${kind}-${channelCount}ch`
      const input = { csv: `${DIRECTORY}/${id}.csv`, config: configPath, expected: `${DIRECTORY}/${id}.expected.json` }
      const csv = readFileSync(resolve(repoRoot, input.csv))
      const expectedBytes = readFileSync(resolve(repoRoot, input.expected))
      const oracle = jsonValue(expectedBytes, input.expected)
      const lines = fixtureLines(csv, input.csv)
      const expectations = kind === 'normal' ? normalRows(oracle, lines, normalConfig, input.expected)
        : errorRows(oracle, lines, normalConfig, input.expected)
      fixtures.push({
        id, kind, channelCount, normalConfig: { ...normalConfig }, input,
        hashes: { csv: sha256(csv), config: sha256(configBytes), expected: sha256(expectedBytes) },
        csv, expectations, policyPendingRows: expectations.filter((row) => row.type === 'policy_pending').length
      })
    }
  }
  return fixtures
}
