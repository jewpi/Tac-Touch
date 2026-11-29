import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const FIELDS = ['dx', 'dy', 'frame_avg', 'shutter', 'iqa']
const CONFIG_KEYS = ['channelCount', 'frames', 'startTimeMs', 'intervalMs']
const UINT32_MAX = 0xffffffff

function integerInRange(name, value, min, max) {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}`)
  }
}

function validateConfig(input) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('Config must be a JSON object')
  }
  const unknown = Object.keys(input).filter((key) => !CONFIG_KEYS.includes(key))
  if (unknown.length) throw new Error(`Unknown config keys: ${unknown.join(', ')}`)
  const { channelCount, frames, startTimeMs, intervalMs } = input
  // Bound this fixture tool to the initial eight-channel setup, not the CSV protocol.
  integerInRange('channelCount', channelCount, 1, 8)
  integerInRange('frames', frames, 1, 10000)
  integerInRange('startTimeMs', startTimeMs, 0, UINT32_MAX)
  integerInRange('intervalMs', intervalMs, 1, UINT32_MAX)
  if (startTimeMs + (frames - 1) * intervalMs > UINT32_MAX) {
    throw new Error('Last timestamp exceeds uint32; wraparound is outside this normal fixture')
  }
  return { channelCount, frames, startTimeMs, intervalMs }
}

// A cycle contains zero, positive, negative, then one moving channel per row.
// Values are synthetic counts, not slip labels or calibrated quality thresholds.
function makeChannel(channel, phase) {
  let dx = 0
  let dy = 0
  if (phase === 1) {
    dx = (channel + 1) * 3
    dy = (channel + 1) * 5
  } else if (phase === 2) {
    dx = -(channel + 1) * 7
    dy = -(channel + 1) * 11
  } else if (phase === channel + 3) {
    dx = (channel + 1) * 13
    dy = -(channel + 1) * 17
  }
  return { dx, dy, frameAvg: 140 + channel, shutter: 36 + channel, iqa: 120 + channel, ok: true }
}

/** Produce complete CSV rows and parser expectations, without importing the product parser. */
export function generateNormalInput(input) {
  const config = validateConfig(input)
  const { channelCount, frames, startTimeMs, intervalMs } = config
  const header = ['time_ms']
  for (let channel = 0; channel < channelCount; channel++) {
    header.push(...FIELDS.map((field) => (channelCount === 1 ? field : `ch${channel}_${field}`)))
  }
  const expectedFrames = Array.from({ length: frames }, (_, index) => ({
    timeMs: startTimeMs + index * intervalMs,
    channels: Array.from({ length: channelCount }, (_, channel) => makeChannel(channel, index % (channelCount + 3)))
  }))
  const rows = expectedFrames.map(({ timeMs, channels }) => {
    const values = [timeMs]
    for (const { dx, dy, frameAvg, shutter, iqa } of channels) values.push(dx, dy, frameAvg, shutter, iqa)
    return values.join(',')
  })
  return {
    csv: [header.join(','), ...rows].join('\n') + '\n',
    expected: { schemaVersion: 1, source: 'synthetic', config, frames: expectedFrames }
  }
}

function writeOutputs(prefix, csv, expected) {
  const targets = [`${prefix}.csv`, `${prefix}.expected.json`]
  for (const target of targets) {
    try {
      if (!lstatSync(target).isFile()) throw new Error(`Output target must be a regular file: ${target}`)
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
  }
  mkdirSync(dirname(prefix), { recursive: true })
  const temporary = mkdtempSync(join(dirname(prefix), '.normal-csv-'))
  const backups = []
  const installed = []
  let keepBackups = false
  try {
    // Finish both writes before replacing either file; keep old files for rollback.
    writeFileSync(join(temporary, 'new-0'), csv, 'utf8')
    writeFileSync(join(temporary, 'new-1'), JSON.stringify(expected, null, 2) + '\n', 'utf8')
    for (const [i, target] of targets.entries()) {
      if (existsSync(target)) {
        const backup = join(temporary, `old-${i}`)
        renameSync(target, backup)
        backups.push({ target, backup })
      }
      renameSync(join(temporary, `new-${i}`), target)
      installed.push(target)
    }
  } catch (error) {
    const restoreErrors = []
    for (const target of installed.reverse()) {
      try { unlinkSync(target) } catch (restoreError) { restoreErrors.push(restoreError) }
    }
    for (const { target, backup } of backups.reverse()) {
      try { renameSync(backup, target) } catch (restoreError) { restoreErrors.push(restoreError) }
    }
    if (restoreErrors.length) {
      keepBackups = true
      throw new AggregateError([error, ...restoreErrors], `Output failed and rollback was incomplete; retained files: ${temporary}`)
    }
    throw error
  } finally {
    if (!keepBackups) rmSync(temporary, { recursive: true, force: true })
  }
}

function main(args) {
  if (args.length === 1 && args[0] === '--help') {
    console.log('node tools/test-input/generate-normal-csv.mjs --config <config.json> --out <output-prefix>')
    return
  }
  const options = {}
  for (let index = 0; index < args.length; index += 2) {
    const key = args[index]
    const value = args[index + 1]
    if (!['--config', '--out'].includes(key) || !value || value.startsWith('--') || key in options) {
      throw new Error('Use --config <config.json> --out <output-prefix>; see --help')
    }
    options[key] = value
  }
  if (!options['--config'] || !options['--out']) throw new Error('Both --config and --out are required; see --help')
  const configPath = realpathSync(resolve(options['--config']))
  const prefix = resolve(options['--out'])
  for (const target of [`${prefix}.csv`, `${prefix}.expected.json`]) {
    try {
      if (realpathSync(target) === configPath) throw new Error('Output would replace the input configuration')
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
  }
  const input = JSON.parse(readFileSync(configPath, 'utf8'))
  const { csv, expected } = generateNormalInput(input)
  writeOutputs(prefix, csv, expected)
  console.log(JSON.stringify({ csv: `${prefix}.csv`, expected: `${prefix}.expected.json`, config: expected.config }))
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2))
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  }
}
