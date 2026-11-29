import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { captureRawFile, readCaptureResult, readRawCapture } from './raw-capture.mjs'

const HELP = `node tools/capture/raw-capture-cli.mjs capture-file --session <test-session> --input <file> --device <device-key> [--chunk-bytes <N>]
node tools/capture/raw-capture-cli.mjs read --recording <recording-directory>
node tools/capture/raw-capture-cli.mjs read-result --recording <recording-directory>
node tools/capture/raw-capture-cli.mjs --help`

export async function main(args) {
  if (args.length === 1 && args[0] === '--help') { console.log(HELP); return 0 }
  const [command, ...flags] = args
  const allowed = { 'capture-file': ['--session', '--input', '--device', '--chunk-bytes'], read: ['--recording'], 'read-result': ['--recording'] }
  if (!Object.hasOwn(allowed, command)) throw new Error('Expected capture-file, read or read-result; see --help')
  const options = {}
  for (let index = 0; index < flags.length; index += 2) {
    const key = flags[index]
    const value = flags[index + 1]
    if (!allowed[command].includes(key) || Object.hasOwn(options, key) || !value || value.startsWith('--')) throw new Error('Invalid, duplicate or missing option; see --help')
    options[key] = value
  }
  const required = command === 'capture-file' ? ['--session', '--input', '--device'] : ['--recording']
  if (required.some((key) => !Object.hasOwn(options, key))) throw new Error('Missing required option; see --help')
  let result
  if (command === 'read') result = await readRawCapture(options['--recording'])
  else if (command === 'read-result') result = await readCaptureResult(options['--recording'])
  else {
    if (Object.hasOwn(options, '--chunk-bytes') && !/^[1-9]\d*$/.test(options['--chunk-bytes'])) throw new Error('chunk-bytes must be a positive integer')
    result = await captureRawFile(options['--session'], options['--input'], {
      deviceKey: options['--device'], ...(Object.hasOwn(options, '--chunk-bytes') ? { chunkBytes: Number(options['--chunk-bytes']) } : {})
    })
  }
  const status = { 'capture-file': 'completed', read: 'verified', 'read-result': 'inspected' }[command]
  console.log(JSON.stringify({ scope: 'test-raw-capture', status, ...result }, null, 2))
  return 0
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try { process.exitCode = await main(process.argv.slice(2)) } catch (error) {
    const details = { code: error.code ?? 'capture_error', message: error.message }
    for (const key of ['directory', 'recordingSaved', 'cleanupErrors', 'captureResult', 'resultPath', 'resultSaved', 'recordingCompleted', 'resultSaveError']) if (error[key] !== undefined) details[key] = error[key]
    console.error(JSON.stringify({ scope: 'test-raw-capture', status: 'error', error: details }))
    process.exitCode = 2
  }
}
