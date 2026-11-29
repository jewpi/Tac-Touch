import { app } from 'electron'
import { existsSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'

export interface McpAdapterLaunch {
  command: string
  args: string[]
  env?: Record<string, string>
}

// The AppImage mounts itself for the lifetime of the adapter. Resolve both
// bundled paths inside that mount, independently of the GUI's mount.
const appImageBootstrap = `
const { dirname, join } = require('node:path')
const { pathToFileURL } = require('node:url')
const resources = join(dirname(process.execPath), 'resources')
if (process.env.TACTILE_MCP_DESKTOP_MODE) {
  process.env.TACTILE_MCP_DESKTOP_PC = join(resources, 'pc')
}
import(pathToFileURL(join(resources, 'mcp', 'server.mjs')).href)
`.trim()

export function resolveMcpAdapterLaunch(): McpAdapterLaunch | null {
  if (!app.isPackaged) {
    const entry = join(app.getAppPath(), 'mcp', 'server.mjs')
    return existsSync(entry) ? { command: 'node', args: [entry] } : null
  }
  // The Windows portable launcher extracts to a temporary directory.
  if (process.platform === 'win32' && process.env.PORTABLE_EXECUTABLE_FILE) return null
  const appImage = process.platform === 'linux' && process.env.APPIMAGE
  if (appImage) {
    return isAbsolute(appImage) && existsSync(appImage)
      ? { command: appImage, args: ['-e', appImageBootstrap], env: { ELECTRON_RUN_AS_NODE: '1' } }
      : null
  }
  const runtime = join(process.resourcesPath, 'mcp')
  const command = join(runtime, process.platform === 'win32' ? 'node.exe' : 'node')
  const entry = join(runtime, 'server.mjs')
  return existsSync(command) && existsSync(entry) ? { command, args: [entry] } : null
}
