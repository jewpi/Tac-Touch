import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { TextDecoder } from 'node:util'
import { buildRegressionReport, formatRegressionReport } from './report.mjs'
import { buildReportExamples } from './report-examples.mjs'

const HELP = `센서 회귀시험 결과 출력 (제품을 실행하지 않음)
node tools/regression/report-sensor-regression.mjs --input <53-result.json> [--comparisons <synthetic-examples.json>] [--format text|json] [--output <new-file>]
node tools/regression/report-sensor-regression.mjs --example <all-pass|partial-failure|skipped|eight-channel-failure> [--format text|json] [--output <new-file>]

기본 형식은 text이며 터미널과 --output 파일에 동일한 내용을 출력합니다.
파일의 상위 디렉터리는 먼저 준비하고, 기존 파일을 덮어쓰지 않습니다.
입력 결과의 exitCode를 보존합니다. 보고 도구의 입력/출력 오류는 stderr와 종료 2로 알립니다.
--example은 합성 비교 예제이며 제품 실행/통과 수를 늘리지 않습니다.
`

function options(args) {
  const parsed = { format: 'text' }
  const seen = new Set()
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]
    if (!['--input', '--comparisons', '--example', '--format', '--output'].includes(arg)) {
      throw new Error(`Unknown option ${JSON.stringify(arg)}; see --help`)
    }
    if (seen.has(arg)) throw new Error(`Duplicate option ${arg}`)
    seen.add(arg)
    const value = args[++index]
    if (!value || value.startsWith('--')) throw new Error(`${arg} requires a value`)
    parsed[arg.slice(2)] = value
  }
  if (Boolean(parsed.input) === Boolean(parsed.example)) throw new Error('Choose exactly one of --input or --example')
  if (parsed.comparisons && !parsed.input) throw new Error('--comparisons requires --input')
  if (!['text', 'json'].includes(parsed.format)) throw new Error('--format must be text or json')
  return parsed
}

function readJson(path) {
  const bytes = readFileSync(path)
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
}

/** Report existing results only. Never executes or rejudges a product case. */
export function main(args) {
  if (args.length === 1 && args[0] === '--help') {
    process.stdout.write(HELP)
    return 0
  }
  const parsed = options(args)
  let result
  let comparisonExamples
  if (parsed.example) {
    const example = buildReportExamples().find((item) => item.id === parsed.example)
    if (!example) throw new Error(`Unknown example ${JSON.stringify(parsed.example)}; see --help`)
    result = example.result
    comparisonExamples = example.comparisonExamples
  } else {
    result = readJson(parsed.input)
    if (parsed.comparisons) comparisonExamples = readJson(parsed.comparisons)
  }
  const report = buildRegressionReport(result, { comparisonExamples })
  const output = parsed.format === 'json' ? `${JSON.stringify(report, null, 2)}\n` : formatRegressionReport(report)
  // Exclusive creation also protects input files and symlink/hardlink targets from overwrites.
  if (parsed.output) writeFileSync(parsed.output, output, { encoding: 'utf8', flag: 'wx' })
  process.stdout.write(output)
  return report.exitCode
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = main(process.argv.slice(2))
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    process.stderr.write(`회귀시험 보고서 오류: ${JSON.stringify(message)}\n`)
    process.exitCode = 2
  }
}
