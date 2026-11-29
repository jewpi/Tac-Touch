// Read-only repository documentation and entrypoint checks.
import { fromMarkdown } from 'mdast-util-from-markdown'
import { execFileSync } from 'node:child_process'
import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { dirname, isAbsolute, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const full = process.argv.length === 2
const errors = []
const sizeReviews = []
const documents = new Map()
const graph = new Map()
let links = 0
let agentsLength
const slash = value => value.replaceAll('\\', '/')
const key = absolute => slash(relative(root, absolute))
const inside = absolute => {
  const rel = relative(root, absolute)
  return rel !== '..' && !rel.startsWith('../') && !rel.startsWith('..\\') && !isAbsolute(rel)
}
// Supplied originals are immutable inputs, except their maintained navigation README.
const maintained = file => file.endsWith('.md') && (!file.startsWith('reference/') || file === 'reference/README.md')

function* descendants(node) {
  yield node
  for (const child of node.children ?? []) yield* descendants(child)
}

function checkCodeFence(file, source, node) {
  const raw = source.slice(node.position.start.offset, node.position.end.offset)
  const fence = raw.match(/^(`{3,}|~{3,})/)?.[0]
  // CommonMark accepts EOF fences; project policy requires an explicit closing fence.
  if (fence && (node.position.end.line === node.position.start.line
    || !new RegExp('^[ \t>]*' + fence[0] + '{' + fence.length + ',}[ \t]*$').test(raw.split('\n').at(-1)))) {
    errors.push(file + ': unclosed code fence')
  }
}

function checkClaudeImport(tree, source) {
  const lines = source.split('\n')
  // Claude imports must be plain, top-level text on an original standalone line.
  const hasAgentsImport = tree.children.some(block => block.type === 'paragraph' && block.children.some(node =>
    node.type === 'text' && lines.slice(node.position.start.line - 1, node.position.end.line).some(line => /^@AGENTS\.md[ \t]*$/.test(line))))
  if (hasAgentsImport) {
    graph.get('CLAUDE.md').add('AGENTS.md')
    if (!existsSync(resolve(root, 'AGENTS.md'))) errors.push('CLAUDE.md: missing AGENTS.md')
  } else errors.push('CLAUDE.md: missing @AGENTS.md import outside code fences')
}

function checkMarkdown(file, source) {
  const tree = fromMarkdown(source)
  const nodes = [...descendants(tree)]
  const definitions = new Map()
  for (const node of nodes) {
    if (node.type === 'definition' && !definitions.has(node.identifier)) definitions.set(node.identifier, node.url)
  }
  for (const node of nodes) {
    if (['link', 'image', 'linkReference', 'imageReference'].includes(node.type)) {
      checkLink(file, node.position.start.line, node.url ?? definitions.get(node.identifier), !node.type.startsWith('image'))
    }
    if (node.type === 'code') checkCodeFence(file, source, node)
  }
  if (file === 'CLAUDE.md') checkClaudeImport(tree, source)
}

function checkLink(file, line, target, navigation) {
  if (!target || target.startsWith('#') || /^(?:https?:|mailto:)/i.test(target)) return
  try {
    const decoded = decodeURIComponent(target.split(/[?#]/)[0])
    if (!decoded) return
    const absolute = resolve(dirname(resolve(root, file)), decoded)
    links++
    if (/^[a-z][a-z\d+.-]*:/i.test(decoded) || isAbsolute(decoded) || !inside(absolute)) {
      errors.push(`${file}:${line}: use a repository-relative link: ${target}`)
      return
    }
    if (!existsSync(absolute)) {
      errors.push(`${file}:${line}: missing target: ${target}`)
      return
    }
    if (!inside(realpathSync(absolute))) {
      errors.push(`${file}:${line}: link resolves outside repository: ${target}`)
      return
    }
    const info = statSync(absolute)
    if (!navigation) return // Image assets are checked, but never document routes.
    if (info.isFile()) graph.get(file).add(key(absolute))
    // A directory links only its README, never all files under the directory.
    else if (info.isDirectory() && existsSync(resolve(absolute, 'README.md'))) {
      const readme = resolve(absolute, 'README.md')
      if (inside(realpathSync(readme))) graph.get(file).add(key(readme))
      else errors.push(`${file}:${line}: directory README resolves outside repository: ${target}`)
    }
  } catch {
    errors.push(`${file}:${line}: invalid or unreadable link: ${target}`)
  }
}

const gitEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name)))
let files
try {
  files = full
    ? [...new Set(execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z'], { cwd: root, env: gitEnv, encoding: 'utf8' }).split('\0'))]
      .filter(file => maintained(file) && existsSync(resolve(root, file)))
    : [...new Set(process.argv.slice(2))]
} catch {
  console.error('FAIL: cannot discover documents with git ls-files')
  process.exit(1)
}

for (const input of files.sort()) {
  const absolute = resolve(root, input)
  const file = key(absolute)
  if (!inside(absolute)) { errors.push(`${input}: outside repository`); continue }
  if (file.toLowerCase().startsWith('firmware/docs/')) errors.push(`${file}: retired document location; use docs/firmware/`)
  try {
    if (lstatSync(absolute).isSymbolicLink() || !inside(realpathSync(absolute))) throw new Error('unsafe document path')
    documents.set(file, new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(readFileSync(absolute)))
    graph.set(file, new Set())
  } catch (error) {
    errors.push(`${input}: cannot read UTF-8 (${error.code ?? error.message})`)
  }
}

for (const [file, raw] of documents) {
  const source = raw.replace(/^\uFEFF/, '').replaceAll('\r\n', '\n')
  const lineCount = source ? source.split('\n').length - Number(source.endsWith('\n')) : 0
  const characterCount = [...source].length
  if (lineCount > 300 || characterCount > 10000) sizeReviews.push(`${file}: ${lineCount} lines, ${characterCount} characters; review structure before splitting`)
  for (const [index, line] of raw.split(/\r?\n/).entries()) {
    if (line.endsWith(' ') || line.endsWith('\t')) errors.push(`${file}:${index + 1}: trailing whitespace`)
  }
  if (file === 'AGENTS.md') {
    agentsLength = [...raw].length // Includes original spaces, line endings and BOM.
  }
  checkMarkdown(file, source)
}

if (full) {
  for (const file of ['README.md', 'AGENTS.md', 'CLAUDE.md', 'CONTRIBUTING.md', 'docs/README.md', 'docs/workflows/README.md']) {
    if (!documents.has(file)) errors.push(`${file}: required entrypoint missing`)
  }
  if (!graph.get('AGENTS.md')?.has('docs/README.md')) errors.push('AGENTS.md: must link to docs/README.md')
  if (!graph.get('CONTRIBUTING.md')?.has('docs/workflows/README.md')) errors.push('CONTRIBUTING.md: must link to docs/workflows/README.md')
  const reachable = new Set()
  const queue = ['README.md', 'AGENTS.md', 'CLAUDE.md', 'CONTRIBUTING.md']
  for (const file of queue) {
    if (reachable.has(file)) continue
    reachable.add(file)
    for (const next of graph.get(file) ?? []) if (!reachable.has(next)) queue.push(next)
  }
  for (const file of documents.keys()) {
    if (!reachable.has(file)) errors.push(`${file}: not reachable from entrypoints; link it from the document or module map`)
  }
}
for (const review of sizeReviews) console.warn(`REVIEW: ${review}`)
for (const error of errors) console.error(error)
if (errors.length) process.exitCode = 1
if (!full) console.error('PARTIAL: selected-file checks omit map reachability and required entrypoints; run node tools/verify-harness.mjs only when all discovered documents are authorized; otherwise report full verification unperformed.')
const lengthReviewSummary = sizeReviews.length ? `, ${sizeReviews.length} length reviews` : ''
const agentsSummary = agentsLength === undefined ? '' : `, AGENTS.md ${agentsLength} characters`
console.log(`${full ? '' : 'PARTIAL '}${errors.length ? 'FAIL' : 'PASS'}: ${documents.size} documents, ${links} relative links, ${errors.length} errors${lengthReviewSummary}${agentsSummary}`)
