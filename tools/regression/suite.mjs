import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { dirname, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createByteTransferPlan, loadTransferSuite } from '../test-input/csv-transfer.mjs'
import { loadRegressionFixtures } from './fixtures.mjs'

export const DEFAULT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const SCENARIOS = 'tests/fixtures/sensor-csv/transfer-scenarios.json'
const COUNTS = ['frame', 'ignored', 'info', 'policy_pending']

function expectationCounts(fixture) {
  return Object.fromEntries(COUNTS.map((type) => [type, fixture.expectations.filter((row) => row.type === type).length]))
}

/** Assemble fixtures and transport plans only; no product or replacement parser is called. */
export function buildRegressionCases(repoRoot = DEFAULT_ROOT) {
  const root = resolve(repoRoot)
  const fixtures = loadRegressionFixtures(root)
  const scenarioPath = resolve(root, SCENARIOS)
  const scenarioBytes = readFileSync(scenarioPath)
  // Keep the predecessor's suite validation and scenario definitions authoritative.
  const normalPlans = loadTransferSuite(scenarioPath).plans
  const scenarios = [...new Map(normalPlans.map((plan) => [plan.scenario.id, plan.scenario])).values()]
  for (const fixture of fixtures.filter((item) => item.kind === 'normal')) {
    const inputPath = resolve(root, fixture.input.csv)
    const matching = normalPlans.filter((plan) => resolve(dirname(scenarioPath), plan.inputs.csv) === inputPath)
    if (matching.length !== scenarios.length || matching.some((plan) => plan.original.sha256 !== fixture.hashes.csv)) {
      throw new Error(`Transfer suite does not cover the same input: ${fixture.id}`)
    }
  }
  const cases = fixtures.flatMap((fixture) => {
    const firstFrame = fixture.expectations.find((row) => row.type === 'frame')
    if (!firstFrame) throw new Error(`No numeric frame expectation in ${fixture.id}`)
    return scenarios.map((scenario) => ({
      caseId: `${fixture.id}/${scenario.id}`,
      fixtureId: fixture.id,
      scenario: { ...scenario },
      transfer: createByteTransferPlan(fixture.csv, scenario, { boundaryLineNumber: firstFrame.lineNumber })
    }))
  })
  return {
    fixtures, cases,
    scenarioInput: { path: relative(root, scenarioPath).split('\\').join('/'), sha256: createHash('sha256').update(scenarioBytes).digest('hex') }
  }
}

/** Stable preparation/report shape for the later product adapter and issue 54. */
export function prepareSensorRegression({ repoRoot = DEFAULT_ROOT, mode = 'run' } = {}) {
  if (!['prepare', 'run'].includes(mode)) throw new Error('mode must be prepare or run')
  const suite = buildRegressionCases(repoRoot)
  const fixtures = suite.fixtures.map((fixture) => ({
    id: fixture.id, kind: fixture.kind, channelCount: fixture.channelCount,
    input: fixture.input, hashes: fixture.hashes, expectationCounts: expectationCounts(fixture)
  }))
  const prepared = mode === 'prepare'
  const policyPendingRows = fixtures.reduce((sum, fixture) => sum + fixture.expectationCounts.policy_pending, 0)
  const cases = suite.cases.map(({ caseId, fixtureId, scenario, transfer }) => ({
    caseId, fixtureId, scenario,
    transfer: {
      byteLength: transfer.transmission.byteLength, sha256: transfer.transmission.sha256,
      boundaryLineNumber: transfer.boundaryLineNumber,
      ...transfer.summary
    },
    status: prepared ? 'prepared' : 'blocked',
    reason: prepared ? 'product_not_executed' : 'core_boundary_unavailable'
  }))
  const policyPendingAssertions = suite.cases.reduce((sum, item) => {
    const fixture = fixtures.find((row) => row.id === item.fixtureId)
    return sum + fixture.expectationCounts.policy_pending
  }, 0)
  return {
    schemaVersion: 1, scope: 'sensor-regression-preparation', mode,
    productCoreInvoked: false,
    target: {
      kind: 'python-core', status: 'unavailable', version: null,
      prerequisites: ['S15P31C105-116', 'S15P31C105-117'],
      requiredCapabilities: ['byte_input', 'frame_output', 'receiver_reset'],
      optionalCapabilities: ['virtual_clock'],
      reason: 'No product sensor byte/parser API has been provided; preparation never substitutes a parser.'
    },
    scenarioInput: suite.scenarioInput,
    fixtures, cases,
    summary: {
      caseCount: cases.length, prepared: prepared ? cases.length : 0,
      executed: 0, passed: 0, failed: 0, blocked: prepared ? 0 : cases.length,
      policyPendingRows, policyPendingAssertions
    },
    exitCode: prepared ? 0 : 2
  }
}
