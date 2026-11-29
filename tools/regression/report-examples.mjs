import { readFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { compareSensorFrame } from './compare-sensor-frame.mjs'
import { buildRegressionCases, DEFAULT_ROOT, prepareSensorRegression } from './suite.mjs'

const SOURCE = 'sensor:synthetic-example'
const RAW_FIELDS = ['dx', 'dy', 'frame_avg', 'shutter', 'iqa']
const EXAMPLE_DIRECTORY = resolve(dirname(fileURLToPath(import.meta.url)), 'examples')

// This deliberately authored message exercises the comparator/renderer only.
// It is never presented as an observation from a product parser or receiver.
function syntheticComparison(suite, channelCount, { skipped = false, mismatch } = {}) {
  const fixture = suite.fixtures.find((item) => item.id === `normal-${channelCount}ch`)
  const row = fixture.expectations.find((item) => item.type === 'frame')
  const testCase = suite.cases.find((item) => item.fixtureId === fixture.id)
  const expected = row.frame
  const context = {
    source: SOURCE, session: 'synthetic-session', seq: 0, tHostUs: 0,
    layout: expected.channels.map(({ channel_id }) => ({ channel_id, x_sign: 1, y_sign: -1 }))
  }
  const actual = {
    topic: 'sensor/frame', source: SOURCE, session: context.session, seq: context.seq,
    t_host_us: context.tHostUs, t_device_ms: expected.t_device_ms, msg_ver: '0.1',
    payload: {
      source_profile: 'csv',
      channels: expected.channels.map((channel) => ({ ...channel, tip_dx: channel.dx, tip_dy: -channel.dy }))
    }
  }
  if (mismatch) {
    const channel = actual.payload.channels[mismatch.channelId]
    channel[mismatch.field] += 1
  }
  const columns = { t_device_ms: 1 }
  for (const [index, channel] of expected.channels.entries()) {
    RAW_FIELDS.forEach((field, fieldIndex) => {
      columns[`payload.channels[${index}].${field}`] = 2 + 5 * channel.channel_id + fieldIndex
    })
  }
  return {
    caseId: testCase.caseId, fixtureId: fixture.id, lineNumber: row.lineNumber, source: SOURCE,
    comparison: compareSensorFrame(expected, actual, skipped ? { source: SOURCE } : context), columns
  }
}

/** Reuse real preparation/fixture metadata, with separately labelled synthetic comparisons. */
export function buildReportExamples(repoRoot = DEFAULT_ROOT) {
  const suite = buildRegressionCases(repoRoot)
  const result = prepareSensorRegression({ repoRoot, mode: 'prepare' })
  const examples = [
    { id: 'all-pass', cases: [1, 4, 8].map((count) => syntheticComparison(suite, count)) },
    {
      id: 'partial-failure',
      cases: [1, 4, 8].map((count) => syntheticComparison(suite, count,
        count === 4 ? { mismatch: { channelId: 0, field: 'shutter' } } : {}))
    },
    { id: 'skipped', cases: [1, 4, 8].map((count) => syntheticComparison(suite, count, { skipped: true })) },
    { id: 'eight-channel-failure', cases: [syntheticComparison(suite, 8, { mismatch: { channelId: 7, field: 'iqa' } })] }
  ]
  return examples.map(({ id, cases }) => ({
    id, result: structuredClone(result),
    comparisonExamples: {
      schemaVersion: 1, scope: 'sensor-regression-comparison-examples', productCoreInvoked: false, cases
    }
  }))
}

/** Regenerate reviewable text fixtures, or compare bytes without writing with --check. */
export async function main(args = []) {
  if (args.length > 1 || (args.length === 1 && args[0] !== '--check')) {
    console.error('Usage: node tools/regression/report-examples.mjs [--check]')
    return 2
  }
  const check = args.includes('--check')
  const { buildRegressionReport, formatRegressionReport } = await import('./report.mjs')
  if (!check) mkdirSync(EXAMPLE_DIRECTORY, { recursive: true })
  let differences = 0
  for (const example of buildReportExamples()) {
    const content = formatRegressionReport(buildRegressionReport(example.result, { comparisonExamples: example.comparisonExamples }))
    const path = resolve(EXAMPLE_DIRECTORY, `${example.id}.txt`)
    if (check) {
      let saved
      try { saved = readFileSync(path, 'utf8') } catch (error) {
        if (error.code !== 'ENOENT') throw error
      }
      if (saved !== content) {
        differences++
        console.error(`Example differs: tools/regression/examples/${example.id}.txt`)
      }
    } else {
      writeFileSync(path, content, 'utf8')
      console.log(`Wrote tools/regression/examples/${example.id}.txt`)
    }
  }
  if (check && !differences) console.log('4 synthetic report examples match; product core was not invoked.')
  return differences ? 1 : 0
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { process.exitCode = await main(process.argv.slice(2)) } catch (error) {
    console.error(`Report example error: ${error.message}`)
    process.exitCode = 2
  }
}
