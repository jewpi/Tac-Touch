import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { dirname, isAbsolute, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { generateNormalInput } from './generate-normal-csv.mjs'

const MODES = ['whole', 'fixed-bytes', 'row-batches', 'boundaries', 'crlf-split']
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex')

function objectWithKeys(value, keys, name) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${name} must be an object`)
  const unknown = Object.keys(value).filter((key) => !keys.includes(key))
  if (unknown.length) throw new Error(`Unknown ${name} keys: ${unknown.join(', ')}`)
}

function integer(value, minimum, name) {
  if (!Number.isSafeInteger(value) || value < minimum) throw new Error(`${name} must be a safe integer >= ${minimum}`)
}

function validateScenario(scenario) {
  objectWithKeys(scenario, ['id', 'lineEnding', 'mode', 'chunkBytes', 'rowsPerChunk', 'gapMs', 'gapAfterChunk'], 'scenario')
  if (typeof scenario.id !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(scenario.id)) {
    throw new Error('Scenario id must contain lowercase words or numbers separated by hyphens')
  }
  if (!['LF', 'CRLF'].includes(scenario.lineEnding)) throw new Error('lineEnding must be LF or CRLF')
  if (!MODES.includes(scenario.mode)) throw new Error(`Unknown transfer mode: ${scenario.mode}`)
  if (scenario.mode === 'fixed-bytes') integer(scenario.chunkBytes, 1, 'chunkBytes')
  else if ('chunkBytes' in scenario) throw new Error('chunkBytes is only used by fixed-bytes')
  if (scenario.mode === 'row-batches') integer(scenario.rowsPerChunk, 1, 'rowsPerChunk')
  else if ('rowsPerChunk' in scenario) throw new Error('rowsPerChunk is only used by row-batches')
  if (scenario.mode === 'crlf-split' && scenario.lineEnding !== 'CRLF') throw new Error('crlf-split requires CRLF')
  if ('gapMs' in scenario || 'gapAfterChunk' in scenario) {
    integer(scenario.gapMs, 1, 'gapMs')
    integer(scenario.gapAfterChunk, 0, 'gapAfterChunk')
  }
  return { ...scenario }
}

function csvBytes(csv) {
  if (typeof csv !== 'string' && !Buffer.isBuffer(csv)) throw new Error('CSV must be a string or Buffer')
  const bytes = Buffer.from(csv)
  const text = bytes.toString('utf8')
  if (!bytes.equals(Buffer.from(text)) || !/^[\x20-\x7e\n]+$/.test(text) || !text.endsWith('\n')) {
    throw new Error('Fixture must be ASCII CSV with LF and a final newline')
  }
  return { bytes, text }
}

function sourceBytes(csv, normalConfig) {
  const { bytes, text } = csvBytes(csv)
  // Reuse the normal fixture configuration/header contract, without a product parser.
  const normal = generateNormalInput(normalConfig)
  const config = normal.expected.config
  const lines = text.slice(0, -1).split('\n')
  const columns = 1 + config.channelCount * 5
  if (lines[0] !== normal.csv.slice(0, normal.csv.indexOf('\n'))) throw new Error('Fixture header does not match channelCount')
  if (lines.length !== config.frames + 1) throw new Error('Fixture row count does not match frames')
  if (lines.some((line) => line.split(',').length !== columns)) throw new Error('Fixture row width does not match channelCount')
  return { bytes, text, config, columns }
}

function chunkEnds(bytes, scenario, boundaryLineNumber = 2) {
  const ends = new Set([bytes.length])
  const add = (offset) => { if (offset > 0 && offset <= bytes.length) ends.add(offset) }
  const eolSize = scenario.lineEnding === 'CRLF' ? 2 : 1
  if (scenario.mode === 'fixed-bytes') {
    for (let end = scenario.chunkBytes; end < bytes.length; end += scenario.chunkBytes) add(end)
  } else if (scenario.mode === 'row-batches') {
    let rows = 0
    for (let offset = 0; offset < bytes.length; offset++) {
      if (bytes[offset] === 10 && ++rows % scenario.rowsPerChunk === 0) add(offset + 1)
    }
  } else if (scenario.mode === 'boundaries') {
    const headerEnd = bytes.indexOf(10) + 1
    let dataStart = headerEnd
    for (let line = 2; line < boundaryLineNumber; line++) dataStart = bytes.indexOf(10, dataStart) + 1
    const firstRowEnd = bytes.indexOf(10, dataStart) + 1
    const comma = bytes.indexOf(44, dataStart)
    if (comma < dataStart || comma >= firstRowEnd - eolSize) throw new Error('Boundary row must contain CSV fields')
    add(Math.floor((headerEnd - eolSize) / 2))
    add(headerEnd)
    if (comma - dataStart > 1) add(dataStart + Math.floor((comma - dataStart) / 2))
    add(comma)
    add(comma + 1)
    add(firstRowEnd - eolSize)
    add(firstRowEnd)
  } else if (scenario.mode === 'crlf-split') {
    for (let offset = 1; offset < bytes.length; offset++) {
      if (bytes[offset - 1] === 13 && bytes[offset] === 10) add(offset)
    }
  }
  return [...ends].sort((a, b) => a - b)
}

/** Split raw fixtures without applying the normal-input row/column contract. */
export function createByteTransferPlan(csv, inputScenario, options = {}) {
  const scenario = validateScenario(inputScenario)
  objectWithKeys(options, ['boundaryLineNumber'], 'byte transfer options')
  const boundaryLineNumber = options.boundaryLineNumber ?? 2
  integer(boundaryLineNumber, 2, 'boundaryLineNumber')
  const { bytes: original, text } = csvBytes(csv)
  if (scenario.mode === 'boundaries' && boundaryLineNumber > text.split('\n').length - 1) {
    throw new Error('Boundary row is outside the fixture')
  }
  const transmission = Buffer.from(scenario.lineEnding === 'CRLF' ? text.replaceAll('\n', '\r\n') : text)
  const ends = chunkEnds(transmission, scenario, boundaryLineNumber)
  if ('gapMs' in scenario && scenario.gapAfterChunk >= ends.length - 1) {
    throw new Error('gapAfterChunk must have a following chunk')
  }
  let offset = 0
  const chunks = ends.map((end, index) => {
    const bytes = transmission.subarray(offset, end)
    const chunk = {
      index, offset, byteLength: bytes.length,
      atMs: 'gapMs' in scenario && index > scenario.gapAfterChunk ? scenario.gapMs : 0,
      dataBase64: bytes.toString('base64')
    }
    offset = end
    return chunk
  })
  return {
    schemaVersion: 1, source: 'synthetic', scope: 'mock-transfer', productCoreInvoked: false,
    scenario, boundaryLineNumber,
    original: { byteLength: original.length, sha256: digest(original) },
    transmission: { byteLength: transmission.length, sha256: digest(transmission), dataBase64: transmission.toString('base64') },
    chunks,
    summary: { chunkCount: chunks.length, gapCount: 'gapMs' in scenario ? 1 : 0, virtualDurationMs: chunks.at(-1).atMs }
  }
}

/** Preserve the original normal-fixture API and serialized plan shape. */
export function createTransferPlan(csv, normalConfig, inputScenario) {
  const { bytes, config, columns } = sourceBytes(csv, normalConfig)
  const plan = createByteTransferPlan(bytes, inputScenario)
  return {
    schemaVersion: plan.schemaVersion, source: plan.source, scope: plan.scope, productCoreInvoked: false,
    fixture: { channelCount: config.channelCount, frames: config.frames, columns },
    scenario: plan.scenario, original: plan.original, transmission: plan.transmission,
    chunks: plan.chunks, summary: plan.summary
  }
}

function decodeBase64(value) {
  if (typeof value !== 'string') throw new Error('Missing base64 bytes')
  const bytes = Buffer.from(value, 'base64')
  if (bytes.toString('base64') !== value) throw new Error('Non-canonical base64 bytes')
  return bytes
}

function validatedDeliveries(plan) {
  if (!plan || plan.schemaVersion !== 1 || plan.source !== 'synthetic' || plan.scope !== 'mock-transfer' || plan.productCoreInvoked !== false) {
    throw new Error('Expected a version 1 mock-transfer plan')
  }
  const scenario = validateScenario(plan.scenario)
  if (!Array.isArray(plan.chunks) || !plan.chunks.length) throw new Error('Plan must contain chunks')
  const transmission = decodeBase64(plan.transmission?.dataBase64)
  if (transmission.length !== plan.transmission.byteLength || digest(transmission) !== plan.transmission.sha256) {
    throw new Error('Transmission byte length or SHA-256 mismatch')
  }
  const original = scenario.lineEnding === 'CRLF'
    ? Buffer.from(transmission.toString('utf8').replaceAll('\r\n', '\n')) : transmission
  const { text } = csvBytes(original)
  const canonical = Buffer.from(scenario.lineEnding === 'CRLF' ? text.replaceAll('\n', '\r\n') : text)
  if (!canonical.equals(transmission)) throw new Error('Transmission line endings differ from scenario')
  if (original.length !== plan.original?.byteLength || digest(original) !== plan.original.sha256) {
    throw new Error('Original byte length or SHA-256 mismatch')
  }
  if ('gapMs' in scenario && scenario.gapAfterChunk >= plan.chunks.length - 1) throw new Error('Gap must precede a chunk')
  let offset = 0
  const deliveries = plan.chunks.map((chunk, index) => {
    const bytes = decodeBase64(chunk.dataBase64)
    const atMs = 'gapMs' in scenario && index > scenario.gapAfterChunk ? scenario.gapMs : 0
    if (chunk.index !== index || chunk.offset !== offset || !bytes.length || chunk.byteLength !== bytes.length || chunk.atMs !== atMs) {
      throw new Error('Chunk index, offset, byte length or virtual time mismatch')
    }
    if (!bytes.equals(transmission.subarray(offset, offset + bytes.length))) throw new Error('Chunk bytes differ from transmission')
    offset += bytes.length
    return { bytes, metadata: { index, offset: chunk.offset, byteLength: bytes.length, atMs } }
  })
  if (offset !== transmission.length) throw new Error('Chunks do not cover transmission')
  const boundaryLineNumber = plan.boundaryLineNumber ?? 2
  integer(boundaryLineNumber, 2, 'boundaryLineNumber')
  if (scenario.mode === 'boundaries' && boundaryLineNumber > text.split('\n').length - 1) throw new Error('Boundary row is outside the fixture')
  const ends = chunkEnds(transmission, scenario, boundaryLineNumber)
  if (ends.length !== deliveries.length || deliveries.some(({ metadata }, i) => metadata.offset + metadata.byteLength !== ends[i])) {
    throw new Error('Chunk boundaries differ from scenario')
  }
  if (plan.summary?.chunkCount !== deliveries.length || plan.summary.gapCount !== ('gapMs' in scenario ? 1 : 0) || plan.summary.virtualDurationMs !== deliveries.at(-1).metadata.atMs) {
    throw new Error('Transfer summary mismatch')
  }
  return deliveries
}

/** Await each consumer in order; this adapter does not sleep or call a product core. */
export async function replayTransfer(plan, onChunk) {
  if (typeof onChunk !== 'function') throw new Error('onChunk must be a function')
  const deliveries = validatedDeliveries(plan)
  const summary = { ...plan.summary }
  for (const { bytes, metadata } of deliveries) await onChunk(bytes, metadata)
  return summary
}

export function loadTransferSuite(configPath) {
  const suite = JSON.parse(readFileSync(configPath, 'utf8'))
  objectWithKeys(suite, ['schemaVersion', 'fixtures', 'scenarios'], 'suite')
  if (suite.schemaVersion !== 1) throw new Error('Unsupported transfer suite version')
  if (!Array.isArray(suite.fixtures) || !suite.fixtures.length || !Array.isArray(suite.scenarios) || !suite.scenarios.length) {
    throw new Error('Suite must contain fixtures and scenarios')
  }
  const scenarios = suite.scenarios.map(validateScenario)
  if (new Set(scenarios.map((item) => item.id)).size !== scenarios.length) throw new Error('Duplicate scenario id')
  const plans = []
  const seen = new Set()
  for (const inputs of suite.fixtures) {
    objectWithKeys(inputs, ['csv', 'config', 'expected'], 'fixture paths')
    for (const key of ['csv', 'config', 'expected']) {
      if (typeof inputs[key] !== 'string' || !inputs[key] || isAbsolute(inputs[key])) throw new Error('Fixture paths must be relative to the suite configuration')
    }
    const csvPath = resolve(dirname(configPath), inputs.csv)
    if (seen.has(csvPath)) throw new Error('Duplicate fixture CSV')
    seen.add(csvPath)
    const csv = readFileSync(csvPath)
    const config = JSON.parse(readFileSync(resolve(dirname(configPath), inputs.config), 'utf8'))
    const expected = JSON.parse(readFileSync(resolve(dirname(configPath), inputs.expected), 'utf8'))
    if (expected.schemaVersion !== 1 || expected.source !== 'synthetic' || !Array.isArray(expected.frames) || expected.frames.length !== config.frames ||
      ['channelCount', 'frames', 'startTimeMs', 'intervalMs'].some((key) => expected.config?.[key] !== config[key])) {
      throw new Error('Normal expectation metadata does not match fixture configuration')
    }
    for (const scenario of scenarios) plans.push({ ...createTransferPlan(csv, config, scenario), inputs: { ...inputs } })
  }
  return { schemaVersion: 1, scope: 'mock-transfer', productCoreInvoked: false, plans }
}

async function main(args) {
  if (args.length === 1 && args[0] === '--help') {
    console.log('node tools/test-input/csv-transfer.mjs --config <transfer-scenarios.json> [--scenario <id>]')
    return
  }
  const options = {}
  for (let i = 0; i < args.length; i += 2) {
    const key = args[i]
    const value = args[i + 1]
    if (!['--config', '--scenario'].includes(key) || !value || value.startsWith('--') || key in options) throw new Error('Use --config <path> [--scenario <id>]; see --help')
    options[key] = value
  }
  if (!options['--config']) throw new Error('--config is required; see --help')
  const suite = loadTransferSuite(resolve(options['--config']))
  if (options['--scenario']) suite.plans = suite.plans.filter((plan) => plan.scenario.id === options['--scenario'])
  if (!suite.plans.length) throw new Error('Unknown scenario id')
  for (const plan of suite.plans) await replayTransfer(plan, () => {})
  console.log(JSON.stringify(suite, null, 2))
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  })
}
