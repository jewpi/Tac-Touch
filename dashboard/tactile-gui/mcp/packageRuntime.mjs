import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { chmod, copyFile, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { Arch } from 'electron-builder'
import { packageFirmwareTools } from './packageFirmwareTools.mjs'

const version = 'v24.22.2'
const baseUrl = `https://nodejs.org/dist/${version}/`
// Official Node release checksums from SHASUMS256.txt.
const checksums = {
  'win-x64/node.exe': '1c331340fa6cac5e4294725959070a143fa0507195a78ad77eed7943f719aac9',
  'win-arm64/node.exe': 'e2d6e75a0bfe4c176316d7c732eb8def9d94570c759eaeab335473a015abb7ea',
  [`node-${version}-linux-x64.tar.xz`]: '48cc0e21e048790e54c0cf5749c2725005313d652651c40b7a21feb9697aaf75',
  [`node-${version}-linux-arm64.tar.xz`]: 'eb187837a2230d4047161ac0be008584e16b46f726e9c9490ee35dc6b17d9ba8'
}
const licenseUrl = `https://raw.githubusercontent.com/nodejs/node/${version}/LICENSE`
const licenseChecksum = '5888dbb9a1d2b18f2c3e6c5f6af1b39de658372b402a0577b002777f14c62ace'

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

async function cachedDownload(path, url, expectedChecksum) {
  try {
    if (sha256(await readFile(path)) === expectedChecksum) return
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  const response = await fetch(url, { signal: AbortSignal.timeout(180_000) })
  if (!response.ok) throw new Error(`Could not download the MCP runtime asset: ${url} (${response.status})`)
  const bytes = Buffer.from(await response.arrayBuffer())
  if (sha256(bytes) !== expectedChecksum) throw new Error(`MCP runtime checksum mismatch: ${url}`)
  const temporary = `${path}.${randomUUID()}.tmp`
  try {
    await writeFile(temporary, bytes)
    await rename(temporary, path)
  } finally {
    await rm(temporary, { force: true })
  }
}

export default async function packageRuntime(context) {
  const platform = context.electronPlatformName
  const arch = Arch[context.arch]
  const windows = platform === 'win32'
  if (!windows && platform !== 'linux') return
  const archive = `node-${version}-linux-${arch}`
  const artifact = windows ? `win-${arch}/node.exe` : `${archive}.tar.xz`
  const checksum = checksums[artifact]
  if (!checksum) throw new Error(`No bundled MCP runtime for ${platform}/${arch}`)
  if (platform === 'linux' && process.env.TACTILE_LINUX_UPLOADER_DIR !== undefined) {
    if (arch !== 'x64') throw new Error('Bundled firmware upload tools require a Linux x64 package')
    await packageFirmwareTools(context.appOutDir, process.env.TACTILE_LINUX_UPLOADER_DIR)
  }

  const cache = join(context.packager.projectDir, 'node_modules', '.cache', 'tactile-mcp', version)
  const runtime = join(context.appOutDir, 'resources', 'mcp')
  await Promise.all([mkdir(cache, { recursive: true }), mkdir(runtime, { recursive: true })])
  const cachedArtifact = join(cache, artifact.replace('/', '-'))
  const license = join(cache, 'LICENSE')
  await Promise.all([
    cachedDownload(cachedArtifact, new URL(artifact, baseUrl), checksum),
    cachedDownload(license, licenseUrl, licenseChecksum)
  ])
  await copyFile(license, join(runtime, 'node-LICENSE.txt'))
  if (windows) {
    await copyFile(cachedArtifact, join(runtime, 'node.exe'))
  } else {
    const binary = join(runtime, 'node')
    const { stdout } = await promisify(execFile)('tar', ['-xJOf', cachedArtifact, `${archive}/bin/node`], {
      encoding: 'buffer', maxBuffer: 200 * 1024 * 1024
    })
    await writeFile(binary, stdout)
    await chmod(binary, 0o755)
  }
}
