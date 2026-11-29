import { createHash } from 'node:crypto'
import { constants, createReadStream } from 'node:fs'
import { access, chmod, copyFile, lstat, mkdir, mkdtemp, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'

async function copyTree(source, target, relative, hash) {
  await mkdir(target)
  for (const name of (await readdir(source)).sort()) {
    const input = join(source, name)
    const output = join(target, name)
    const path = relative ? `${relative}/${name}` : name
    const info = await lstat(input)
    if (info.isDirectory()) {
      hash.update(JSON.stringify([path, 'directory']))
      await copyTree(input, output, path, hash)
      continue
    }
    if (!info.isFile()) throw new Error(`Firmware tool bundle requires regular files: ${path}`)
    const mode = info.mode & 0o111 ? 0o755 : 0o644
    await copyFile(input, output)
    await chmod(output, mode)
    hash.update(JSON.stringify([path, mode, (await lstat(output)).size]))
    for await (const chunk of createReadStream(output)) hash.update(chunk)
  }
}

async function requireFile(root, path, executable = false) {
  const absolute = join(root, path)
  if (!(await lstat(absolute)).isFile()) throw new Error(`Firmware tool bundle is missing a file: ${path}`)
  if (executable) await access(absolute, constants.X_OK)
}

async function validate(root, boards) {
  for (const board of boards) {
    if (!(await readdir(join(root, board, 'licenses'))).length) {
      throw new Error(`Firmware tool bundle is missing license notices: ${board}/licenses`)
    }
  }
  if (boards.includes('giga')) await requireFile(root, 'giga/dfu-util', true)
  if (!boards.includes('nano')) return

  await requireFile(root, 'nano/arduino-cli', true)
  for (const index of ['package_index.json', 'library_index.json']) await requireFile(root, `nano/data/${index}`)
  const packages = 'nano/data/packages'
  const samd = `${packages}/arduino/hardware/samd/1.8.14`
  for (const file of ['boards.txt', 'platform.txt']) await requireFile(root, `${samd}/${file}`)
  await requireFile(root, `${packages}/arduino/tools/bossac/1.7.0-arduino3/bossac`, true)
  const discovery = `${packages}/builtin/tools/serial-discovery`
  const versions = await readdir(join(root, discovery), { withFileTypes: true })
  for (const version of versions) {
    if (!version.isDirectory()) continue
    try {
      await requireFile(root, `${discovery}/${version.name}/serial-discovery`, true)
      return
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'EACCES') throw error
    }
  }
  throw new Error('Firmware tool bundle is missing executable Nano serial-discovery')
}

export async function packageFirmwareTools(appOutDir, source) {
  if (source === undefined) return
  if (!isAbsolute(source) || !(await lstat(source)).isDirectory()) {
    throw new Error('TACTILE_LINUX_UPLOADER_DIR must be an absolute directory')
  }
  const boards = (await readdir(source)).sort()
  if (!boards.length || boards.some((board) => board !== 'nano' && board !== 'giga')) {
    throw new Error('Firmware tool bundle must contain the nano and/or giga directories')
  }
  const resources = join(appOutDir, 'resources')
  await mkdir(resources, { recursive: true })
  const temporary = await mkdtemp(join(resources, '.firmware-tools-'))
  try {
    const stage = join(temporary, 'firmware-tools')
    const hash = createHash('sha256')
    await copyTree(source, stage, '', hash)
    await validate(stage, boards)
    await writeFile(join(stage, 'bundle-id'), `${hash.digest('hex')}\n`)
    const destination = join(resources, 'firmware-tools')
    await rm(destination, { recursive: true, force: true })
    await rename(stage, destination)
  } finally {
    await rm(temporary, { recursive: true, force: true })
  }
}
