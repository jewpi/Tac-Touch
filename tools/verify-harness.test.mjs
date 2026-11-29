import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

const tool = fileURLToPath(new URL('./verify-harness.mjs', import.meta.url))

function fixture(t) {
  const temporary = resolve(tmpdir())
  const root = mkdtempSync(join(temporary, 'harness-validation-'))
  t.after(() => {
    const target = resolve(root)
    assert.equal(dirname(target), temporary)
    assert.ok(basename(target).startsWith('harness-validation-'))
    rmSync(target, { recursive: true })
  })
  const write = (name, source) => {
    const target = join(root, name)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, source)
  }
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name)))
  const git = (...args) => execFileSync('git', args, { cwd: root, env, encoding: 'utf8' })
  git('init', '--quiet', root)
  write('README.md', '[map](docs/README.md)\n')
  write('AGENTS.md', '[guidance](docs/README.md)\n')
  write('CLAUDE.md', '@AGENTS.md\n')
  write('CONTRIBUTING.md', '[rules](docs/workflows/README.md)\n')
  write('docs/README.md', '[guidance](topic.md)\n[rules](workflows/README.md)\n')
  write('docs/topic.md', '# Guidance\n')
  write('docs/workflows/README.md', '# Rules\n')
  mkdirSync(join(root, 'tools'), { recursive: true })
  // Reuse the installed parser while keeping fixture files and Git fully isolated.
  write('tools/verify-harness.mjs', readFileSync(tool, 'utf8').replace(
    "from 'mdast-util-from-markdown'", `from '${import.meta.resolve('mdast-util-from-markdown')}'`))
  const run = (...args) => {
    const result = spawnSync(process.execPath, [join(root, 'tools/verify-harness.mjs'), ...args], { cwd: root, env, encoding: 'utf8' })
    assert.ifError(result.error)
    return result
  }
  const expect = (code, message, ...args) => {
    const result = run(...args)
    assert.equal(result.status, code, result.stdout + result.stderr)
    if (message) assert.ok((result.stdout + result.stderr).includes(message), result.stdout + result.stderr)
  }
  return { root, write, run, expect, git }
}

function assertErrors(result, expected) {
  assert.equal(result.status, Number(expected.length > 0), result.stdout + result.stderr)
  const actual = result.stderr.split(/\r?\n/).filter(line => line && !line.startsWith('PARTIAL:'))
  assert.deepEqual(actual.sort(), expected.sort(), result.stdout + result.stderr)
}

test('discovers untracked linked documents and rejects new orphan documents', t => {
  const f = fixture(t)
  f.expect(0, '7 documents')
  f.write('docs/new.md', '# New\n')
  f.expect(1, 'not reachable')
  f.write('docs/README.md', '[guidance](topic.md)\n[rules](workflows/README.md)\n[new](new.md)\n')
  f.expect(0, '8 documents')
})

test('excludes ignored output and supplied originals; skips deleted tracked documents', t => {
  const f = fixture(t)
  f.write('.gitignore', 'generated/\n')
  f.write('generated/broken.md', '[missing](absent.md)\n')
  f.write('reference/original.md', '[missing](absent.md)\n')
  f.write('removed.md', '# Removed\n')
  f.git('add', '--', 'removed.md')
  unlinkSync(join(f.root, 'removed.md'))
  f.expect(0, '7 documents')
})

test('requires an incoming document link, not merely a directory backlink', t => {
  const f = fixture(t)
  f.write('docs/README.md', '[guidance](topic.md)\n[rules](workflows/README.md)\n[area](area/)\n')
  f.write('docs/area/README.md', '# Area\n')
  f.write('docs/area/new.md', '[map](../README.md)\n')
  f.expect(1, 'docs/area/new.md: not reachable')
  f.write('docs/area/README.md', '[new](new.md)\n')
  f.expect(0)
})

test('root instructions accept 200 or more raw characters without a separate common file', t => {
  const f = fixture(t)
  const prefix = '\uFEFF[map](docs/README.md)\r\n'
  assert.throws(() => readFileSync(join(f.root, 'docs/agents.md')), { code: 'ENOENT' })
  for (const length of [199, 200, 5000]) {
    f.write('AGENTS.md', prefix + '가'.repeat(length - [...prefix].length))
    f.expect(0, length + ' characters')
  }
})

test('the root common instructions remain a required entrypoint', t => {
  const f = fixture(t)
  unlinkSync(join(f.root, 'AGENTS.md'))
  f.expect(1, 'AGENTS.md: required entrypoint missing')
})

test('rejects fenced Claude imports and non-closing fence suffixes', t => {
  const f = fixture(t)
  f.write('CLAUDE.md', '```text\n```suffix\n@AGENTS.md\n```\n')
  f.expect(1, 'missing @AGENTS.md')
  f.write('CLAUDE.md', '@AGENTS.md\n~~~text\n[example](absent.md)\n~~~\n')
  f.expect(0)
})

test('rejects missing links, outside links and invalid UTF-8', t => {
  const f = fixture(t)
  for (const [source, error] of [
    ['[missing](absent.md)\n', 'missing target'],
    ['[outside](../../outside.md)\n', 'repository-relative link'],
    [Buffer.from([0xc3, 0x28]), 'cannot read UTF-8']
  ]) {
    f.write('docs/probe.md', source)
    f.expect(1, error, 'docs/probe.md')
  }
})

test('unused reference definitions do not make an orphan reachable', t => {
  const f = fixture(t)
  f.write('docs/orphan.md', '# Orphan\n')
  f.write('docs/README.md', '[guidance](topic.md)\n[rules](workflows/README.md)\n[unused]: orphan.md\n')
  f.expect(1, 'docs/orphan.md: not reachable')
  f.write('docs/README.md', '[guidance](topic.md)\n[rules](workflows/README.md)\n[used][id]\n\n[id]: orphan.md\n')
  f.expect(0)
})

test('verification is read-only and selected-file checks do not require a complete map', t => {
  const f = fixture(t)
  f.write('standalone.md', '# Standalone\n')
  const before = readFileSync(join(f.root, 'standalone.md'))
  const selected = f.run('standalone.md')
  assert.equal(selected.status, 0, selected.stdout + selected.stderr)
  assert.ok(selected.stdout.startsWith('PARTIAL PASS: 1 documents'))
  assert.deepEqual(readFileSync(join(f.root, 'standalone.md')), before)
  assert.ok(selected.stderr.includes('selected-file checks omit map reachability'))
  assert.ok(selected.stderr.includes('otherwise report full verification unperformed'))
})

test('checks whitespace in a newly created file before staging', t => {
  const f = fixture(t)
  f.write('docs/README.md', '[guidance](topic.md)\n[rules](workflows/README.md)\n[new](new.md)\n')
  f.write('docs/new.md', '# New \n')
  f.expect(1, 'docs/new.md:1: trailing whitespace')
  f.write('docs/new.md', '# New\n')
  f.expect(0)
})

test('code and comment examples cannot supply the Claude import', t => {
  const f = fixture(t)
  for (const source of ['`example\n@AGENTS.md\n`\n', '    @AGENTS.md\n', '<!--\n@AGENTS.md\n-->\n']) {
    f.write('CLAUDE.md', source)
    f.expect(1, 'missing @AGENTS.md')
  }
  f.write('CLAUDE.md', '`example\n@AGENTS.md\n`\n\n@AGENTS.md\n')
  f.expect(0)
})

test('the first definition wins for case and whitespace equivalent reference labels', t => {
  const f = fixture(t)
  f.write('docs/orphan.md', '# Orphan\n')
  for (const [label, first, second] of [['id', 'ID', ' id '], ['a b', 'A B', ' a   b ']]) {
    f.write('docs/topic.md', `[route][${label}]\n\n[${first}]: missing.md\n\n[${second}]: orphan.md\n`)
    f.expect(1, 'missing target: missing.md')
    f.write('docs/topic.md', `[route][${label}]\n\n[${first}]: orphan.md\n\n[${second}]: missing.md\n`)
    f.expect(0)
  }
})

test('backticks in inline and reference destinations are literal filename characters', t => {
  const f = fixture(t)
  f.write('docs/orphan.md', '# Orphan\n')
  for (const source of ['[route](orphan.md`x`)\n', '[route][id]\n\n[id]: orphan.md`x`\n']) {
    f.write('docs/topic.md', source)
    f.expect(1, 'missing target: orphan.md`x`')
  }
  f.write('docs/orphan.md`x`', '# Literal filename\n')
  f.write('docs/topic.md', '[real](orphan.md)\n[other](orphan.md`x`)\n')
  f.expect(0)
})

test('link destinations and titles are not rescanned as independent routes', t => {
  const f = fixture(t)
  f.write('docs/orphan.md', '# Orphan\n')
  f.write('docs/README.md', '[guide](topic.md "[hidden](orphan.md)")\n')
  f.expect(1, 'docs/orphan.md: not reachable')
  f.write('docs/topic.md', '[real](orphan.md)\n')
  f.write('docs/README.md', '[guide](topic.md "[hidden](missing.md)")\n')
  f.expect(0)
  f.write('docs/image.png', Buffer.from([1, 2, 3]))
  f.write('docs/topic.md', '[![image](image.png)](orphan.md "[hidden](missing.md)")\n')
  f.expect(0)
})


test('headings and thematic breaks cannot join mandatory navigation links', t => {
  const f = fixture(t)
  for (const interrupt of ['# Heading', '---', '===', '***']) {
    f.write('AGENTS.md', '[route\n' + interrupt + '\n](docs/README.md)\n')
    f.expect(1, 'AGENTS.md: must link to docs/README.md')
  }
  f.write('AGENTS.md', '# [guidance](docs/README.md)\n')
  f.expect(0)
})

test('an inner link defeats its outer link while linked images remain routes', t => {
  const f = fixture(t)
  f.write('AGENTS.md', '[outer [inner](README.md)](docs/README.md)\n')
  f.expect(1, 'AGENTS.md: must link to docs/README.md')
  f.write('docs/image.png', Buffer.from([1, 2, 3]))
  f.write('AGENTS.md', '[![image](docs/image.png)](docs/README.md)\n')
  f.expect(0)
})


test('fixture Git and verifier ignore inherited repository and index overrides', t => {
  const outside = fixture(t)
  outside.git('add', '--', 'README.md')
  const index = join(outside.root, '.git/index')
  const before = readFileSync(index)
  const overrides = { GIT_DIR: join(outside.root, '.git'), GIT_WORK_TREE: outside.root, GIT_INDEX_FILE: index }
  const saved = Object.fromEntries(Object.keys(overrides).map(name => [name, process.env[name]]))
  try {
    Object.assign(process.env, overrides)
    const inner = fixture(t)
    inner.write('probe.txt', '# Probe\n')
    inner.git('add', '--', 'probe.txt')
    assert.equal(inner.git('ls-files').trim(), 'probe.txt')
    inner.expect(0, '7 documents')
    assert.deepEqual(readFileSync(index), before)
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  }
})


test('block boundaries inside multiline titles cannot supply required navigation', t => {
  const f = fixture(t)
  for (const boundary of ['# Heading', '---', '--', '-', '===', '***', '___']) {
    f.write('AGENTS.md', '[route](docs/README.md "title\n' + boundary + '\n")\n')
    f.expect(1, 'AGENTS.md: must link to docs/README.md')
  }
  f.write('AGENTS.md', '[route](docs/README.md "title\ncontinued")\n')
  f.expect(0)
})

test('inline code cannot hide a real link after a thematic or setext boundary', t => {
  const f = fixture(t)
  for (const boundary of ['---', '--', '-', '===', '***', '___']) {
    f.write('AGENTS.md', '\u0060open\n' + boundary + '\n[guidance](docs/README.md)\n\u0060\n')
    f.expect(0)
  }
  f.write('AGENTS.md', '\u0060example ---\n[hidden](docs/README.md)\n\u0060\n')
  f.expect(1, 'AGENTS.md: must link to docs/README.md')
})


test('direct verifier discovery ignores inherited Git repository and index overrides', t => {
  const external = fixture(t)
  external.git('add', '--', 'README.md', 'AGENTS.md', 'CLAUDE.md', 'CONTRIBUTING.md', 'docs')
  const externalIndex = join(external.root, '.git/index')
  const before = readFileSync(externalIndex)
  const f = fixture(t)
  f.write('docs/orphan.md', '# Orphan\n')
  const result = spawnSync(process.execPath, [join(f.root, 'tools/verify-harness.mjs')], {
    cwd: f.root,
    env: { ...process.env, GIT_DIR: join(external.root, '.git'), GIT_WORK_TREE: external.root, GIT_INDEX_FILE: externalIndex },
    encoding: 'utf8'
  })
  assert.ifError(result.error)
  assert.equal(result.status, 1, result.stdout + result.stderr)
  assert.ok(result.stderr.includes('docs/orphan.md: not reachable'), result.stdout + result.stderr)
  assert.deepEqual(readFileSync(externalIndex), before)
})


test('destinations preserve backslashes before non-punctuation characters', t => {
  const f = fixture(t)
  f.write('docsguide.md', '# Wrong stripped target\n')
  const sources = ['[guide](docs\\guide.md)\n', '[guide](<docs\\guide.md>)\n']
  for (const source of sources) {
    f.write('probe.md', source)
    f.expect(1, String.raw`missing target: docs\guide.md`, 'probe.md')
  }
  f.write(String.raw`docs\guide.md`, '# Actual target\n')
  for (const source of sources) {
    f.write('probe.md', source)
    f.expect(0, null, 'probe.md')
  }
  f.write('docs/parens(name).md', '# Escaped punctuation\n')
  f.write('probe.md', '[guide](docs/parens\\(name\\).md)\n')
  f.expect(0, null, 'probe.md')
})

test('opaque link titles cannot supply a standalone Claude import', t => {
  const f = fixture(t)
  for (const source of [
    '[readme](README.md "\n@AGENTS.md\n")\n',
    '[readme](<README.md> "\n@AGENTS.md\n")\n'
  ]) {
    f.write('CLAUDE.md', source)
    f.expect(1, 'missing @AGENTS.md')
    f.write('CLAUDE.md', source + '\n@AGENTS.md\n')
    f.expect(0)
  }
})


test('escaped comments can route documents; real comments cannot', t => {
  const f = fixture(t)
  f.write('AGENTS.md', '\\<!-- [guidance](docs/README.md) -->\n')
  f.expect(0)
  f.write('AGENTS.md', '<!-- [hidden](docs/README.md) -->\n')
  f.expect(1, 'AGENTS.md: must link to docs/README.md')
})

test('masking cannot manufacture a standalone Claude import from a longer line', t => {
  const f = fixture(t)
  for (const source of [
    '@AGENTS.md \u0060not-an-import\u0060\n',
    '@AGENTS.md <!-- not-an-import -->\n'
  ]) {
    f.write('CLAUDE.md', source)
    f.expect(1, 'missing @AGENTS.md')
    f.write('CLAUDE.md', source + '\n@AGENTS.md\n')
    f.expect(0)
  }
})


test('length review starts above 10000 Unicode characters and never fails or rewrites a file', t => {
  const f = fixture(t)
  const boundary = '# ' + '😀'.repeat(9997) + '\n'
  const rawBoundary = '\uFEFF' + boundary.replaceAll('\n', '\r\n')
  f.write('문서.md', rawBoundary)
  const atLimit = f.run('문서.md')
  assert.equal(atLimit.status, 0, atLimit.stdout + atLimit.stderr)
  assert.ok(!atLimit.stderr.includes('REVIEW:'), atLimit.stderr)
  assert.equal(readFileSync(join(f.root, '문서.md'), 'utf8'), rawBoundary)
  f.write('문서.md', boundary + '가')
  const aboveLimit = f.run('문서.md')
  assert.equal(aboveLimit.status, 0, aboveLimit.stdout + aboveLimit.stderr)
  assert.ok(aboveLimit.stderr.includes('REVIEW: 문서.md: 2 lines, 10001 characters'), aboveLimit.stderr)
  assert.equal(readFileSync(join(f.root, '문서.md'), 'utf8'), boundary + '가')
})

test('length review starts above 300 lines without counting the final newline as a line', t => {
  const f = fixture(t)
  const boundary = '# Probe\n' + 'line\n'.repeat(299)
  f.write('문서.md', boundary.replaceAll('\n', '\r\n'))
  const atLimit = f.run('문서.md')
  assert.equal(atLimit.status, 0, atLimit.stdout + atLimit.stderr)
  assert.ok(!atLimit.stderr.includes('REVIEW:'), atLimit.stderr)
  f.write('문서.md', boundary + 'line\n')
  const aboveLimit = f.run('문서.md')
  assert.equal(aboveLimit.status, 0, aboveLimit.stdout + aboveLimit.stderr)
  assert.ok(aboveLimit.stderr.includes('REVIEW: 문서.md: 301 lines'), aboveLimit.stderr)
})

test('central firmware documents with Korean names need no extra map and retired module docs stay retired', t => {
  const f = fixture(t)
  f.write('docs/firmware/MOT6010-코드-설명.md', '# Sensor\n')
  f.write('firmware/README.md', '[코드 설명](../docs/firmware/MOT6010-코드-설명.md)\n')
  f.write('README.md', '[map](docs/README.md)\n[firmware](firmware/README.md)\n')
  f.write('docs/README.md', '[guidance](topic.md)\n[rules](workflows/README.md)\n[펌웨어](firmware/MOT6010-코드-설명.md)\n')
  f.expect(0, '9 documents')
  f.write('firmware/docs/README.md', '# Retired map\n')
  f.write('firmware/README.md', '[old map](docs/README.md)\n[코드 설명](../docs/firmware/MOT6010-코드-설명.md)\n')
  f.expect(1, 'firmware/docs/README.md: retired document location; use docs/firmware/')
  const differentlyCased = fixture(t)
  differentlyCased.write('firmware/Docs/README.md', '# Retired map\n')
  differentlyCased.write('docs/README.md', '[guidance](topic.md)\n[rules](workflows/README.md)\n[old](../firmware/Docs/README.md)\n')
  differentlyCased.expect(1, 'firmware/Docs/README.md: retired document location; use docs/firmware/')
})

// CommonMark text and reference forms replace the old scanner's custom rules.
test('quoted and listed text cannot supply a top-level Claude import', t => {
  const f = fixture(t)
  for (const source of ['> @AGENTS.md\n', '- @AGENTS.md\n']) {
    f.write('CLAUDE.md', source)
    f.expect(1, 'missing @AGENTS.md')
  }
})

test('malformed references and images cannot supply the mandatory AGENTS route', t => {
  const f = fixture(t)
  f.write('docs/image.png', Buffer.from([1, 2, 3]))
  for (const source of [
    '[guidance](docs/README.md\n',
    '![guidance](docs/README.md)\n',
    '![see [guidance](docs/README.md)](docs/image.png)\n',
    '[missing][id]\n'
  ]) {
    f.write('AGENTS.md', source)
    f.expect(1, 'AGENTS.md: must link to docs/README.md')
  }
})

test('batched Markdown navigation cases preserve every expected route and orphan', t => {
  const f = fixture(t)
  const cases = [
    ["[example](orphan.md\n",false],
    ["[example](<orphan.md>\n",false],
    ["[example](orphan.md \"unfinished title)\n",false],
    ["[example](orphan.md \"title\"\n",false],
    ["[real](orphan.md \"optional title\")\n",true],
    ["![example](orphan.md)\n",false],
    ["![example][id]\n\n[id]: orphan.md\n",false],
    ["![example][]\n\n[example]: orphan.md\n",false],
    ["[![badge][image]](orphan.md)\n\n[image]: image.png\n",true],
    ["```html\n<!--\n```\n\n[real](orphan.md)\n<!-- note -->\n",true],
    ["<!--\n```text\n[hidden](missing.md)\n-->\n[real](orphan.md)\n",true],
    ["`<!--`\n[real](orphan.md)\n<!-- note -->\n",true],
    ["`example\n[missing](missing.md)\n`\n",false],
    ["`example\n[hidden](orphan.md)\n`\n",false],
    ["``example `\n[hidden](orphan.md)\n``\n",false],
    ["`unmatched [real](orphan.md)\n",true],
    ["`unmatched\n\n[real](orphan.md)\n",true],
    ["# Guidance\n\n    [missing](missing.md)\n\n\t[other](other.md)\n",false],
    ["# Guidance\n\n    [hidden](orphan.md)\n",false],
    ["# Guidance\n\n\t[hidden](orphan.md)\n",false],
    ["Paragraph\n    [real](orphan.md)\n",true],
    ["    ```\n    [hidden](missing.md)\n\n[real](orphan.md)\n",true],
    ["![see [route](orphan.md)](image.png)\n",false],
    ["![see [route][route]][image]\n\n[route]: orphan.md\n\n[image]: image.png\n",false],
    ["[![see [unused](missing.md)](image.png)](orphan.md)\n",false],
    ["![see [unused](missing.md)](image.png)\n[real](orphan.md)\n",true],
    ["[route](\n\norphan.md\n)\n",false],
    ["[route](orphan.md \"title\n\ncontinued\")\n",false],
    ["[route\n\nmore](orphan.md)\n",false],
    ["[route][i\n\nd]\n\n[i d]: orphan.md\n",false],
    ["[route](\n```text\nexample\n```\norphan.md)\n",false],
    ["[route](\n orphan.md\n \"title\"\n)\n",true],
    ["[label `code\ninterior\nend`](orphan.md)\n",true],
    ["[route][id]\n\n[id]: orphan.md \"unfinished\n",false],
    ["[route][id]\n\n[id]: missing.md \"unfinished\n\n[id]: orphan.md \"valid title\"\n",true],
    ["[route][id]\n\n[id]: orphan.md (unfinished\n",false],
    ["[route][id]\n\n[id]: missing.md (unfinished\n\n[id]: orphan.md \"valid title\"\n",true],
    ["[route][id]\n\n[id]: orphan.md trailing text\n",false],
    ["[route][id]\n\n[id]: missing.md trailing text\n\n[id]: orphan.md \"valid title\"\n",true],
    ["[route][id]\n[id]: orphan.md\n",false],
    ["[id]\n\n[id]: orphan.md\n",true],
    ["[id][]\n\n[id]: orphan.md\n",true],
    ["[route][id]\n\n[id]:\n  orphan.md\n",true],
    ["[route\n\nmore][id]\n\n[id]: orphan.md\n",true],
    ["\\![real](orphan.md)\n",true],
    ["\\![real][id]\n\n[id]: orphan.md\n",true],
  ]
  const map = ['[guidance](topic.md)', '[rules](workflows/README.md)']
  const expected = []
  for (const [index, [source, reachable]] of cases.entries()) {
    const directory = 'docs/case-' + index
    f.write(directory + '/source.md', source)
    f.write(directory + '/orphan.md', '# Orphan\n')
    f.write(directory + '/image.png', Buffer.from([1, 2, 3]))
    map.push('[case ' + index + '](case-' + index + '/source.md)')
    if (!reachable) expected.push(directory + '/orphan.md: not reachable from entrypoints; link it from the document or module map')
  }
  f.write('docs/README.md', map.join('\n') + '\n')
  assertErrors(f.run(), expected)
})

test('batched selected-file cases keep parsing and fence errors independent', t => {
  const f = fixture(t)
  const cases = [
    ["<!-- [hidden](missing.md)\n[hidden][missing] -->\n\\[example](missing.md)\n\\[example][missing]\n",null],
    ["[sensor](%EC%84%BC%EC%84%9C(%EC%98%88%EC%8B%9C).md)\n[same][id]\n\n[id]: <센서(예시).md>\n",null],
    ["[![image](image.png)](missing.md)\n","1: missing target: missing.md"],
    ["[![image](image.png)](target.md)\n",null],
    ["[real](orphan.md)\n![missing](missing.png)\n","2: missing target: missing.png"],
    ["[missing](\n  missing.md\n)\n","1: missing target: missing.md"],
    ["[ok](existing`file.md) [bad](missing.md) `\n","1: missing target: missing.md"],
    ["[![image](image.png)](target.md \"`\") [bad](missing.md) `\n","1: missing target: missing.md"],
    ["[![image](image.png)](target.md \"`\")\n",null],
    ["[route][id`x] [bad](missing.md) `\n\n[id`x]: target.md\n","1: missing target: missing.md"],
    ["[route][id`x]\n\n[id`x]: target.md\n",null],
    ["[self]( \"title\")\n","1: missing target: \"title\""],
    ["[self]( \"two words\")\n",null],
    ["[self](<> \"two words\")\n",null],
    ["\\<!-- [missing](missing.md) -->\n","1: missing target: missing.md"],
    ["<!-- [hidden](missing.md) -->\n",null],
    ["[missing][id]\n",null],
    ["```text\nexample\n","unclosed code fence"],
    ["- ```text\n  example\n","unclosed code fence"],
    ["> ```text\n> example\n","unclosed code fence"],
    ["```text\nexample\n````\n",null],
    ["- ```text\n  example\n  ```\n",null],
    ["> ~~~text\n> example\n> ~~~\n",null],
  ]
  const files = []
  const expected = []
  for (const [index, [source, error]] of cases.entries()) {
    const directory = 'docs/selected-' + index
    const file = directory + '/source.md'
    f.write(file, source)
    for (const name of ['센서(예시).md', 'target.md', 'orphan.md', 'existing`file.md']) f.write(directory + '/' + name, '# Target\n')
    f.write(directory + '/image.png', Buffer.from([1, 2, 3]))
    files.push(file)
    if (error) expected.push(file + ':' + (error.startsWith('unclosed') ? ' ' : '') + error)
  }
  assertErrors(f.run(...files), expected)
})
