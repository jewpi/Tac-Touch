import { Buffer } from 'node:buffer'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createTestSession, finishTestSession, readTestSession } from './session-metadata.mjs'

const USAGE = `node tools/capture/session-cli.mjs create --config <spec.json> --out <output-root>
node tools/capture/session-cli.mjs read --session <directory>
node tools/capture/session-cli.mjs finish --session <directory> [--ended-at <ISO-with-offset>]
node tools/capture/session-cli.mjs --help`

export function main(args) {
  if (args.length === 1 && args[0] === '--help') {
    console.log(USAGE)
    return 0
  }
  const [command, ...flags] = args
  const allowed = { create: ['--config', '--out'], read: ['--session'], finish: ['--session', '--ended-at'] }
  if (!Object.hasOwn(allowed, command)) throw new Error('Expected create, read or finish; see --help')
  const options = {}
  for (let index = 0; index < flags.length; index += 2) {
    const key = flags[index]
    const value = flags[index + 1]
    if (!allowed[command].includes(key) || Object.hasOwn(options, key) || !value || value.startsWith('--')) throw new Error('Invalid, duplicate or missing option; see --help')
    options[key] = value
  }
  const required = command === 'create' ? ['--config', '--out'] : ['--session']
  if (required.some((key) => !Object.hasOwn(options, key))) throw new Error('Missing required option; see --help')
  let result
  if (command === 'create') {
    const bytes = readFileSync(resolve(options['--config']))
    const text = bytes.toString('utf8')
    if (!bytes.equals(Buffer.from(text))) throw new Error('Configuration must be valid UTF-8 JSON')
    let spec
    try { spec = JSON.parse(text) } catch { throw new Error('Configuration must be valid JSON') }
    result = createTestSession(options['--out'], spec)
  } else if (command === 'read') result = readTestSession(options['--session'])
  else result = finishTestSession(options['--session'], Object.hasOwn(options, '--ended-at') ? { endedAt: options['--ended-at'] } : {})
  console.log(JSON.stringify({ scope: 'test-session', status: { create: 'created', read: 'read', finish: 'finished' }[command], ...result }, null, 2))
  return 0
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try { process.exitCode = main(process.argv.slice(2)) } catch (error) {
    const details = { code: error.code ?? 'invalid_request', message: error.message }
    if (error.metadataSaved !== undefined) details.metadataSaved = error.metadataSaved
    if (error.directory !== undefined) details.directory = error.directory
    if (error.cleanupError !== undefined) details.cleanupError = error.cleanupError
    console.error(JSON.stringify({ scope: 'test-session', status: 'error', error: details }))
    process.exitCode = 2
  }
}
