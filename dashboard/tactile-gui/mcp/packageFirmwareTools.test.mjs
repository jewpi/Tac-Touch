import assert from 'node:assert/strict'
import { constants } from 'node:fs'
import { access, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'vitest'
import { packageFirmwareTools } from './packageFirmwareTools.mjs'

async function setup(t) {
  const directory = await mkdtemp(join(tmpdir(), 'tactile-firmware-tools-'))
  t.onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const source = join(directory, 'source')
  const app = join(directory, 'app')
  const giga = join(source, 'giga')
  await mkdir(join(giga, 'licenses'), { recursive: true })
  await writeFile(join(giga, 'licenses', 'NOTICE'), 'Fixture notice')
  await writeFile(join(giga, 'dfu-util'), 'Fixture executable', { mode: 0o755 })
  return { source, app, giga, packaged: join(app, 'resources', 'firmware-tools') }
}

test('packaging without an uploader directory keeps the app resource-free', async (t) => {
  const { app, packaged } = await setup(t)
  await packageFirmwareTools(app, undefined)
  await assert.rejects(access(packaged), { code: 'ENOENT' })
})

test('packaging a single board preserves its executable and produces a content ID', async (t) => {
  const { source, app, giga, packaged } = await setup(t)
  await packageFirmwareTools(app, source)
  await access(join(packaged, 'giga', 'dfu-util'), constants.X_OK)
  const marker = join(packaged, 'bundle-id')
  const original = await readFile(marker, 'ascii')
  assert.match(original, /^[a-f0-9]{64}\n$/)
  await packageFirmwareTools(app, source)
  assert.equal(await readFile(marker, 'ascii'), original)
  await writeFile(join(giga, 'dfu-util'), 'New fixture')
  await packageFirmwareTools(app, source)
  assert.notEqual(await readFile(marker, 'ascii'), original)
})

test.skipIf(process.platform === 'win32')('packaging rejects symlinks and leaves no installed bundle on failure', async (t) => {
  const { source, app, giga, packaged } = await setup(t)
  await symlink(join(giga, 'dfu-util'), join(giga, 'link'))
  await assert.rejects(packageFirmwareTools(app, source), /requires regular files/)
  await assert.rejects(access(packaged), { code: 'ENOENT' })
})
