import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { generateNormalInput } from './generate-normal-csv.mjs'

const FIELDS = ['dx', 'dy', 'frame_avg', 'shutter', 'iqa']
const FAILURE = { dx: 0, dy: 0, frameAvg: 0, shutter: 0, iqa: 255, ok: false }
const UINT32_MAX = 0xffffffff
const POLICY_PROPOSAL = {
  type: 'ignored',
  diagnostics: ['invalid-line-count', 'raw-line'],
  doNotZeroFill: true,
  doNotReinterpretChannelCount: true
}

/** Complete synthetic lines and independent expectations; never imports a product parser. */
export function generateErrorInput(config) {
  const normal = generateNormalInput(config)
  if (normal.expected.frames.length < 3) throw new Error('Error scenarios need at least 3 normal source frames')
  const { channelCount, startTimeMs, intervalMs } = normal.expected.config
  const lines = []
  const rows = []
  let dataIndex = 0

  function addLine(id, raw, category, expected, details = {}) {
    lines.push(raw)
    rows.push({ id, lineNumber: lines.length, category, expected, ...details })
  }

  function addData({ id, category = 'frame', edit, fault, recoversFrom, failedChannels = [] }) {
    const sourceFrameIndex = dataIndex % normal.expected.frames.length
    const timeMs = startTimeMs + dataIndex * intervalMs
    if (timeMs > UINT32_MAX) throw new Error('Error suite timestamp exceeds uint32; choose an earlier start time')
    dataIndex++
    const frame = { timeMs, channels: normal.expected.frames[sourceFrameIndex].channels.map((c) => ({ ...c })) }
    const values = [timeMs]
    for (const c of frame.channels) values.push(c.dx, c.dy, c.frameAvg, c.shutter, c.iqa)
    if (edit) edit(values, frame)
    const expected = category === 'pending' ? null : category === 'invalid' ? { type: 'ignored' } : { type: 'frame', frame }
    if (expected?.type === 'frame') {
      // This is a fixture oracle, not a complete core sensor/frame message.
      frame.channels = frame.channels.map(({ ok, ...raw }) => ({
        ...raw,
        legacyOk: ok,
        read_ok: null,
        suspect_fail: !ok,
        quality_state: 'not_evaluated'
      }))
    }
    const details = { sourceFrameIndex }
    if (fault) details.fault = fault
    if (recoversFrom) details.recoversFrom = recoversFrom
    if (category === 'frame') details.suspectFailChannels = failedChannels
    if (category === 'pending') {
      details.policyStatus = 'proposed-pc-review'
      details.proposedExpected = { ...POLICY_PROPOSAL, diagnostics: [...POLICY_PROPOSAL.diagnostics] }
    }
    addLine(id, values.join(','), category, expected, details)
  }

  const header = normal.csv.split('\n')[0]
  addLine('header', header, 'header', { type: 'ignored' })
  const description = `synthetic error suite; channel_count=${channelCount}`
  addLine('description', `# ${description}`, 'info', { type: 'info', text: description })
  addData({ id: 'valid-zero' })
  addLine('blank', '', 'blank', { type: 'ignored' })

  for (let channel = 0; channel < channelCount; channel++) {
    const id = `suspect-fail-ch${channel}`
    addData({
      id,
      failedChannels: [channel],
      fault: { kind: 'suspect-fail', channel, columns: FIELDS.map((_, i) => 2 + 5 * channel + i), fields: [...FIELDS] },
      edit(values, frame) {
        values.splice(1 + 5 * channel, 5, 0, 0, 0, 0, 255)
        frame.channels[channel] = { ...FAILURE }
      }
    })
    addData({ id: `recover-${id}`, recoversFrom: id })
  }

  if (channelCount > 1) {
    const allChannels = Array.from({ length: channelCount }, (_, i) => i)
    addData({
      id: 'suspect-fail-all',
      failedChannels: allChannels,
      fault: { kind: 'suspect-fail', channels: allChannels, columns: Array.from({ length: 5 * channelCount }, (_, i) => i + 2) },
      edit(values, frame) {
        for (let channel = 0; channel < channelCount; channel++) {
          values.splice(1 + 5 * channel, 5, 0, 0, 0, 0, 255)
          frame.channels[channel] = { ...FAILURE }
        }
      }
    })
    addData({ id: 'recover-suspect-fail-all', recoversFrom: 'suspect-fail-all' })
  }

  // IQA=255 alone is not the five-field suspect-fail marker.
  addData({
    id: 'near-suspect-fail',
    edit(values, frame) {
      values.splice(1, 5, 0, 0, 0, 1, 255)
      frame.channels[0] = { ...FAILURE, shutter: 1, ok: true }
    }
  })

  for (const [id, sample] of [
    ['boundary-low', { dx: -2048, dy: 2047, frameAvg: 0, shutter: 0, iqa: 0, ok: true }],
    ['boundary-high', { dx: 2047, dy: -2048, frameAvg: 255, shutter: 255, iqa: 255, ok: true }]
  ]) {
    addData({
      id,
      edit(values, frame) {
        for (let channel = 0; channel < channelCount; channel++) {
          values.splice(1 + 5 * channel, 5, sample.dx, sample.dy, sample.frameAvg, sample.shutter, sample.iqa)
          frame.channels[channel] = { ...sample }
        }
      }
    })
    addData({ id: `recover-${id}`, recoversFrom: id })
  }

  const lastChannel = channelCount - 1
  const width = 1 + 5 * channelCount
  const invalid = [
    { id: 'missing-column', fault: { kind: 'missing-column', column: width, channel: lastChannel, field: 'iqa' }, edit: (values) => values.pop() },
    { id: 'extra-column', fault: { kind: 'extra-column', column: width + 1, channel: null, field: null }, edit: (values) => values.push(999) },
    { id: 'nonnumeric-channel', fault: { kind: 'nonnumeric', column: 2 + 5 * lastChannel, channel: lastChannel, field: 'dx' }, edit: (values) => { values[1 + 5 * lastChannel] = 'abc' } },
    { id: 'nonnumeric-time', fault: { kind: 'nonnumeric', column: 1, channel: null, field: 'time_ms' }, edit: (values) => { values[0] = 'abc' } }
  ]
  for (const scenario of invalid) {
    addData({ ...scenario, category: 'invalid' })
    addData({ id: `recover-${scenario.id}`, recoversFrom: scenario.id })
  }

  // PC reviewer proposed discarding these rows (MR !31 note 2913147).
  // Preserve that proposal without turning an unaccepted policy into a pass criterion.
  const otherCounts = [2, 3].filter((count) => count !== channelCount)
  if (otherCounts.length < 2) otherCounts.unshift(1)
  const pending = [
    { id: 'empty-field', fault: { kind: 'empty-field', column: 2, channel: 0, field: 'dx' }, edit: (values) => { values[1] = '' } },
    ...otherCounts.map((count) => ({
      id: `header-width-${count}ch`,
      fault: { kind: 'header-width-mismatch', expectedColumns: width, declaredChannels: channelCount, actualColumns: 1 + count * 5, actualChannels: count },
      edit(values) {
        const firstChannel = values.slice(1, 6)
        if (count < channelCount) values.length = 1 + count * 5
        else for (let channel = channelCount; channel < count; channel++) values.push(...firstChannel)
      }
    }))
  ]
  for (const scenario of pending) {
    addData({ ...scenario, category: 'pending' })
    addData({ id: `recover-${scenario.id}`, recoversFrom: scenario.id })
  }

  return {
    csv: lines.join('\n') + '\n',
    expected: {
      schemaVersion: 2,
      source: 'synthetic',
      normalConfig: normal.expected.config,
      expectationBasis: {
        kind: 'raw-csv-with-legacy-reference',
        frameShape: 'fixture-raw-fields-not-core-message',
        legacyOkMeaning: 'not-five-field-suspect-tuple',
        path: 'dashboard/legacy/app/src/shared/protocol.ts',
        gitBlob: 'e8912cc1692c47aebc0bd45b88ebb771d4cff060',
        csvStateBasis: {
          path: 'docs/architecture/데이터-형식.md',
          gitBlob: '548feba56973d45c8af768e727870bf106422871',
          status: 'documented-draft'
        },
        policyProposal: {
          url: 'https://example.invalid/internal',
          status: 'proposed-not-accepted'
        },
        pcReviewStatus: 'pending',
        scope: 'Complete lines only; current GUI and physical sensor behavior are unverified'
      },
      numbering: { lineNumber: '1-based including headers and blank lines', column: '1-based including time_ms', channel: '0-based' },
      summary: {
        lineCount: rows.length,
        referenceFrameCount: rows.filter((r) => r.expected?.type === 'frame').length,
        referenceIgnoredLineCount: rows.filter((r) => r.expected?.type === 'ignored').length,
        referenceInfoCount: rows.filter((r) => r.expected?.type === 'info').length,
        suspectFailFrameCount: rows.filter((r) => r.suspectFailChannels?.length > 0).length,
        pendingLineCount: rows.filter((r) => r.category === 'pending').length
      },
      rows
    }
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
  const temporary = mkdtempSync(join(dirname(prefix), '.error-csv-'))
  const backups = []
  const installed = []
  let keepBackups = false
  try {
    // Finish both writes before replacing either file; preserve old files for rollback.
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
    console.log('node tools/test-input/generate-error-csv.mjs --config <normal.config.json> --out <output-prefix>')
    return
  }
  const options = {}
  for (let i = 0; i < args.length; i += 2) {
    const key = args[i]
    const value = args[i + 1]
    if (!['--config', '--out'].includes(key) || !value || value.startsWith('--') || key in options) {
      throw new Error('Use --config <normal.config.json> --out <output-prefix>; see --help')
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
  const { csv, expected } = generateErrorInput(input)
  writeOutputs(prefix, csv, expected)
  console.log(JSON.stringify({ csv: `${prefix}.csv`, expected: `${prefix}.expected.json`, summary: expected.summary }))
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2))
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  }
}
