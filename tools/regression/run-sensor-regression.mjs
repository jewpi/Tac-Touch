import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DEFAULT_ROOT, prepareSensorRegression } from './suite.mjs'

export function main(args) {
  if (args.length === 1 && args[0] === '--help') {
    console.log('node tools/regression/run-sensor-regression.mjs [--prepare] [--root <repository-root>]')
    console.log('--prepare validates fixtures and transport plans only (exit 0); default reports unavailable product API (exit 2).')
    return 0
  }
  let mode = 'run'
  let repoRoot = DEFAULT_ROOT
  const seen = new Set()
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]
    if (seen.has(arg)) throw new Error(`Duplicate argument: ${arg}`)
    seen.add(arg)
    if (arg === '--prepare') mode = 'prepare'
    else if (arg === '--root') {
      const value = args[++index]
      if (!value || value.startsWith('--')) throw new Error('--root requires a path')
      repoRoot = resolve(value)
    } else throw new Error('Use [--prepare] [--root <repository-root>]; see --help')
  }
  const result = prepareSensorRegression({ repoRoot, mode })
  console.log(JSON.stringify(result, null, 2))
  return result.exitCode
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = main(process.argv.slice(2))
  } catch (error) {
    console.log(JSON.stringify({
      schemaVersion: 1, scope: 'sensor-regression-preparation', productCoreInvoked: false,
      status: 'error', error: { code: 'preparation_error', message: error instanceof Error ? error.message : String(error) }, exitCode: 2
    }, null, 2))
    process.exitCode = 2
  }
}
