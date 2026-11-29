import { app, BrowserWindow, clipboard, ipcMain, safeStorage, type IpcMainInvokeEvent } from 'electron'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { guiMcpPort, validGuiMcpToken, type McpConnectionStatus } from '../shared/mcpGui.mjs'
import { isMcpClient } from '../shared/mcpClients'
import { resolveMcpAdapterLaunch } from './mcpAdapterLaunch'
import { formatMcpClientConfig, TACTILE_CODEX_PROFILE } from './mcpClientConfig'
import type { createGuiMcpBridge } from './mcpGuiBridge'
import type { createManagedGuiRelay } from './managedGuiRelay'

interface Preference {
  enabled?: boolean
  encryptedToken?: string
  port?: number
}

async function readPreference(path: string): Promise<Preference> {
  let text: string
  try {
    text = await readFile(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {}
    throw error
  }
  const value = JSON.parse(text) as Preference | null
  if (!value || typeof value.enabled !== 'boolean' ||
      (value.encryptedToken !== undefined && typeof value.encryptedToken !== 'string') ||
      (value.port !== undefined && (typeof value.port !== 'number' || guiMcpPort(String(value.port)) !== value.port))) {
    throw new Error('Invalid MCP preference')
  }
  return value
}

async function writePreference(path: string, preference: Preference): Promise<void> {
  const temporary = `${path}.${randomUUID()}.tmp`
  try {
    await mkdir(dirname(path), { recursive: true })
    await writeFile(temporary, JSON.stringify(preference), { flag: 'wx', mode: 0o600 })
    await rename(temporary, path)
  } catch {
    await rm(temporary, { force: true }).catch(() => {})
    throw new Error('MCP 설정을 저장하지 못했습니다.')
  }
}

export function installMcpConnectionSettings(
  windows: Set<BrowserWindow>,
  bridge: Pick<ReturnType<typeof createGuiMcpBridge>, 'start' | 'stop' | 'listening' | 'lastRequestAt' | 'lastClient'>,
  relay?: ReturnType<typeof createManagedGuiRelay>
): { initialize(): Promise<void>; shutdown(): Promise<void> } {
  const path = join(app.getPath('userData'), 'mcp-connection.json')
  const adapterLaunch = resolveMcpAdapterLaunch()
  const hasLocalAdapter = adapterLaunch !== null
  const inheritedToken = process.env.TACTILE_MCP_GUI_TOKEN
  const inheritedPort = process.env.TACTILE_MCP_GUI_PORT
  let preference: Preference = {}
  let enabled = false
  let error: string | undefined
  let token: string | undefined
  let initializing = true
  let updating = false
  let closing = false
  let port = guiMcpPort(undefined)
  let portError: string | undefined

  const listener = relay ?? bridge

  function status(): McpConnectionStatus {
    const listening = listener.listening
    return {
      enabled, port, transport: relay ? 'unix' : 'http', hasLocalAdapter, lastRequestAt: bridge.lastRequestAt, client: bridge.lastClient,
      status: initializing ? 'starting' : listening ? 'listening' : error || enabled ? 'error' : 'off',
      error: initializing || listening ? undefined : error ?? (enabled ? '로컬 MCP 요청을 받을 수 없습니다.' : undefined)
    }
  }

  async function connectionToken(): Promise<string> {
    if (inheritedToken !== undefined) {
      if (!validGuiMcpToken(inheritedToken)) throw new Error('TACTILE_MCP_GUI_TOKEN에 유효한 토큰을 지정하세요.')
      return inheritedToken
    }
    if (!await safeStorage.isAsyncEncryptionAvailable() ||
        (process.platform === 'linux' && safeStorage.getSelectedStorageBackend() === 'basic_text')) {
      throw new Error('운영체제 보안 저장소를 사용할 수 없습니다. 환경 변수로 토큰을 지정해 앱을 실행하세요.')
    }
    if (preference.encryptedToken) {
      try {
        const { result } = await safeStorage.decryptStringAsync(Buffer.from(preference.encryptedToken, 'base64'))
        if (validGuiMcpToken(result)) return result
      } catch {
        // Issue a new credential below if the OS can no longer decrypt the saved one.
      }
    }
    const generated = randomBytes(32).toString('hex')
    const encryptedToken = await safeStorage.encryptStringAsync(generated)
    const next = { ...preference, enabled: true, encryptedToken: encryptedToken.toString('base64') }
    await writePreference(path, next)
    preference = next
    return generated
  }

  async function start(): Promise<void> {
    if (closing || listener.listening) return
    try {
      if (relay) {
        await relay.start()
        error = undefined
        return
      }
      if (portError) throw new Error(portError)
      const candidate = await connectionToken()
      if (closing) return
      try {
        await bridge.start(port, candidate)
      } catch (cause) {
        throw new Error((cause as NodeJS.ErrnoException).code === 'EADDRINUSE'
          ? `다른 프로그램이 이미 사용 중인 포트입니다. (${port})`
          : `포트 ${port}에서 MCP 연결을 시작하지 못했습니다.`)
      }
      token = candidate
      error = undefined
    } catch (cause) {
      token = undefined
      error = cause instanceof Error ? cause.message : 'MCP 연결을 시작하지 못했습니다.'
    }
  }

  function checkWindow(event: IpcMainInvokeEvent): void {
    const win = BrowserWindow.fromWebContents(event.sender)
    if (!win || !windows.has(win) || event.senderFrame !== event.sender.mainFrame) {
      throw new Error('지원하지 않는 MCP 설정 요청입니다.')
    }
  }

  ipcMain.handle('get-mcp-connection', (event) => {
    checkWindow(event)
    return status()
  })
  ipcMain.handle('set-mcp-connection-enabled', async (event, requested: unknown, requestedPort: unknown) => {
    checkWindow(event)
    if (initializing || updating || closing) throw new Error('MCP 연결 설정을 변경 중입니다.')
    if (typeof requested !== 'boolean') throw new Error('MCP 연결 설정값이 올바르지 않습니다.')
    if (requestedPort !== undefined && (relay || !requested || typeof requestedPort !== 'number')) {
      throw new Error('MCP 포트 설정값이 올바르지 않습니다.')
    }
    const nextPort = requestedPort === undefined ? port : guiMcpPort(String(requestedPort))
    if (listener.listening && nextPort !== port) throw new Error('MCP 서버를 중지한 뒤 포트를 변경하세요.')
    updating = true
    try {
      const configuredPort = requestedPort === undefined ? preference.port : nextPort
      if (preference.enabled !== requested || preference.port !== configuredPort) {
        const next = { ...preference, enabled: requested, port: configuredPort }
        await writePreference(path, next)
        preference = next
      }
      if (requestedPort !== undefined) {
        port = nextPort
        portError = undefined
      }
      enabled = requested
      if (enabled) await start()
      else {
        token = undefined
        error = undefined
        await listener.stop()
      }
      return status()
    } finally {
      updating = false
    }
  })
  ipcMain.handle('copy-mcp-connection-settings', (event, client: unknown = 'codex') => {
    checkWindow(event)
    if (!isMcpClient(client)) throw new Error('지원하지 않는 MCP 클라이언트입니다.')
    if (!listener.listening || (!relay && !token)) throw new Error('MCP 연결을 켠 뒤 설정을 복사하세요.')
    const launch = adapterLaunch ?? { command: 'node', args: ['<MCP 서버의 절대 경로>/mcp/server.mjs'] }
    const desktop = relay
      ? { pc: process.env.APPIMAGE ? undefined : join(process.resourcesPath, 'pc'), demo: process.argv.includes('--demo'),
          runtime: process.env.XDG_RUNTIME_DIR, state: process.env.XDG_STATE_HOME } : undefined
    clipboard.writeText(formatMcpClientConfig(client, launch, port, token, desktop))
  })
  ipcMain.handle('copy-tactile-codex-profile', (event) => {
    checkWindow(event)
    if (!relay) throw new Error('관리형 Unix MCP 연결에서 사용하는 설정입니다.')
    clipboard.writeText(TACTILE_CODEX_PROFILE)
  })

  return {
    async initialize() {
      try {
        try {
          preference = await readPreference(path)
        } catch {
          error = '저장된 MCP 설정을 읽지 못했습니다. 연결을 다시 설정하세요.'
        }
        enabled = !error && (preference.enabled ?? (!relay && inheritedToken !== undefined))
        try {
          if (!relay) port = guiMcpPort(preference.port?.toString() ?? inheritedPort)
        } catch {
          portError = 'TACTILE_MCP_GUI_PORT에는 1024~65535 사이의 포트를 지정하세요.'
        }
        if (enabled) await start()
      } finally {
        initializing = false
      }
    },
    shutdown() {
      closing = true
      return listener.stop()
    }
  }
}
