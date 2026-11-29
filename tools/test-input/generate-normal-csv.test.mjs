import assert from 'node:assert/strict'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { test } from 'node:test'
import { URL, fileURLToPath } from 'node:url'

const generator = fileURLToPath(new URL('./generate-normal-csv.mjs', import.meta.url))
const fixtures = fileURLToPath(new URL('../../tests/fixtures/sensor-csv/', import.meta.url))
const config = join(fixtures, 'normal-8ch.config.json')
const suffixes = ['.csv', '.expected.json']
const original = ['original CSV\n', 'original JSON\n']

function withTemp(run) {
  const temp = mkdtempSync(join(tmpdir(), 'normal csv io-'))
  try { run(temp) } finally { rmSync(temp, { recursive: true, force: true }) }
}

function run(prefix, { configPath = config, preload } = {}) {
  const args = preload ? ['--import', `data:text/javascript,${encodeURIComponent(preload)}`] : []
  const result = spawnSync(process.execPath, [...args, generator, '--config', configPath, '--out', prefix], { encoding: 'utf8' })
  assert.ifError(result.error)
  return result
}

function writeOriginal(prefix) {
  suffixes.forEach((suffix, index) => writeFileSync(prefix + suffix, original[index]))
}

function assertOriginal(prefix) {
  suffixes.forEach((suffix, index) => assert.equal(readFileSync(prefix + suffix, 'utf8'), original[index]))
}

function makeSymlink(target, link, context) {
  try { symlinkSync(target, link, 'file'); return true } catch (error) {
    if (!['EPERM', 'ENOSYS', 'EACCES'].includes(error.code)) throw error
    context.skip('File symlinks are unavailable in this environment')
    return false
  }
}

test('successfully replaces both existing outputs with the exact eight-channel fixture', () => withTemp((temp) => {
  const prefix = join(temp, 'output')
  writeOriginal(prefix)
  const result = run(prefix)
  assert.equal(result.status, 0, result.stderr)
  suffixes.forEach((suffix) => assert.equal(readFileSync(prefix + suffix, 'utf8'), readFileSync(join(fixtures, 'normal-8ch' + suffix), 'utf8')))
  assert.deepEqual(readdirSync(temp).sort(), ['output.csv', 'output.expected.json'])
}))

for (const [index, suffix] of suffixes.entries()) {
  for (const kind of ['directory', 'symlink']) {
    test(`rejects a ${kind} ${suffix} target before changing either output`, (context) => withTemp((temp) => {
      const prefix = join(temp, 'output')
      writeOriginal(prefix)
      const target = prefix + suffix
      rmSync(target)
      const protectedFile = join(temp, 'protected.txt')
      writeFileSync(protectedFile, 'preserve linked content\n')
      if (kind === 'directory') mkdirSync(target)
      else if (!makeSymlink(protectedFile, target, context)) return
      const result = run(prefix)
      assert.equal(result.status, 1)
      assert.match(result.stderr, /Output target must be a regular file/)
      assert.equal(readFileSync(prefix + suffixes[1 - index], 'utf8'), original[1 - index])
      assert.equal(readFileSync(protectedFile, 'utf8'), 'preserve linked content\n')
      assert.equal(lstatSync(target).isDirectory(), kind === 'directory')
      assert.equal(lstatSync(target).isSymbolicLink(), kind === 'symlink')
      assert.ok(!readdirSync(temp).some((name) => name.startsWith('.normal-csv-')))
    }))
  }
  test(`rejects an input configuration that is also the ${suffix} output`, () => withTemp((temp) => {
    const prefix = join(temp, 'input')
    writeOriginal(prefix)
    const configPath = prefix + suffix
    const contents = readFileSync(config, 'utf8')
    writeFileSync(configPath, contents)
    const result = run(prefix, { configPath })
    assert.equal(result.status, 1)
    assert.match(result.stderr, /Output would replace the input configuration/)
    assert.equal(readFileSync(configPath, 'utf8'), contents)
    assert.equal(readFileSync(prefix + suffixes[1 - index], 'utf8'), original[1 - index])
  }))
}

test('also preserves input configuration reached through a symlink', (context) => withTemp((temp) => {
  const prefix = join(temp, 'input')
  const contents = readFileSync(config, 'utf8')
  writeFileSync(prefix + '.csv', contents)
  const configPath = join(temp, 'settings.json')
  if (!makeSymlink(prefix + '.csv', configPath, context)) return
  const result = run(prefix, { configPath })
  assert.equal(result.status, 1)
  assert.match(result.stderr, /Output would replace the input configuration/)
  assert.equal(readFileSync(configPath, 'utf8'), contents)
  assert.ok(!existsSync(prefix + '.expected.json'))
}))

test('preserves both old outputs when staging the JSON fails', () => withTemp((temp) => {
  const prefix = join(temp, 'output')
  writeOriginal(prefix)
  const preload = `import fs from 'node:fs'; import { syncBuiltinESMExports } from 'node:module'; import { basename } from 'node:path';
    const write = fs.writeFileSync;
    fs.writeFileSync = (path, ...args) => { if (basename(String(path)) === 'new-1') throw new Error('injected staging failure'); return write(path, ...args); };
    syncBuiltinESMExports();`
  const result = run(prefix, { preload })
  assert.equal(result.status, 1)
  assert.match(result.stderr, /injected staging failure/)
  assertOriginal(prefix)
  assert.deepEqual(readdirSync(temp).sort(), ['output.csv', 'output.expected.json'])
}))

for (const existing of [false, true]) {
  test(`rolls back both files when the second install fails (${existing ? 'existing' : 'new'} outputs)`, () => withTemp((temp) => {
    const prefix = join(temp, 'output')
    if (existing) writeOriginal(prefix)
    const preload = `import fs from 'node:fs'; import { syncBuiltinESMExports } from 'node:module'; import { basename } from 'node:path';
      const rename = fs.renameSync;
      fs.renameSync = (from, to) => { if (basename(String(from)) === 'new-1') throw new Error('injected install failure'); return rename(from, to); };
      syncBuiltinESMExports();`
    const result = run(prefix, { preload })
    assert.equal(result.status, 1)
    assert.match(result.stderr, /injected install failure/)
    if (existing) assertOriginal(prefix)
    assert.deepEqual(readdirSync(temp).sort(), existing ? ['output.csv', 'output.expected.json'] : [])
  }))
}

test('retains and reports the backup directory if restoring an old file also fails', () => withTemp((temp) => {
  const prefix = join(temp, 'output')
  writeOriginal(prefix)
  const preload = `import fs from 'node:fs'; import { syncBuiltinESMExports } from 'node:module'; import { basename } from 'node:path';
    const rename = fs.renameSync;
    fs.renameSync = (from, to) => { if (['new-1', 'old-0'].includes(basename(String(from)))) throw new Error('injected rename failure'); return rename(from, to); };
    syncBuiltinESMExports();`
  const result = run(prefix, { preload })
  assert.equal(result.status, 1)
  assert.match(result.stderr, /rollback was incomplete/)
  const retained = result.stderr.match(/retained files: (.+)/)?.[1]
  assert.ok(retained)
  assert.equal(dirname(retained), temp)
  assert.ok(basename(retained).startsWith('.normal-csv-'))
  assert.equal(readFileSync(join(retained, 'old-0'), 'utf8'), original[0])
  assert.equal(readFileSync(prefix + '.expected.json', 'utf8'), original[1])
}))
