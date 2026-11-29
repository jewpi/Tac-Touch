import type { BrowserWindow } from 'electron'
import { mkdtemp, readFile, readdir, rm, rmdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { installMcpConnectionSettings } from './mcpConnectionSettings'

const mocks = vi.hoisted(() => ({
  getPath: vi.fn(),
  isPackaged: vi.fn(),
  fromWebContents: vi.fn(),
  handle: vi.fn(),
  copy: vi.fn(),
  encryptionAvailable: vi.fn(),
  decrypt: vi.fn()
}))
vi.mock('electron', () => ({
  app: { getPath: mocks.getPath, getAppPath: mocks.getPath, get isPackaged() { return mocks.isPackaged() } },
  BrowserWindow: { fromWebContents: mocks.fromWebContents },
  clipboard: { writeText: mocks.copy },
  ipcMain: { handle: mocks.handle },
  safeStorage: {
    isAsyncEncryptionAvailable: mocks.encryptionAvailable,
    getSelectedStorageBackend: () => 'gnome_libsecret',
    decryptStringAsync: mocks.decrypt
  }
}))
const TEST_TOKEN = 'test-only-tactile-mcp-settings-token'
const PORT = 9186
let directory: string

beforeEach(async () => {
  vi.resetAllMocks()
  vi.stubEnv('APPIMAGE', undefined)
  vi.stubEnv('TACTILE_MCP_GUI_TOKEN', undefined)
  vi.stubEnv('TACTILE_MCP_GUI_PORT', undefined)
  directory = await mkdtemp(join(tmpdir(), 'tactile-mcp-settings-test-'))
  mocks.getPath.mockReturnValue(directory)
  await writeFile(join(directory, 'mcp-connection.json'), JSON.stringify({
    enabled: true, port: PORT, encryptedToken: Buffer.from('fixture').toString('base64')
  }))
})

afterEach(async () => {
  vi.unstubAllEnvs()
  await rm(join(directory, 'mcp-connection.json'), { force: true })
  await rmdir(directory)
})

function setup(managed = false) {
  let listening = false
  const bridge = {
    start: vi.fn(async () => { listening = true }),
    stop: vi.fn(async () => { listening = false }),
    registerWindow: vi.fn(),
    lastRequestAt: undefined as string | undefined,
    lastClient: undefined as string | undefined,
    get listening() { return listening }
  }
  let registered = false
  const relay = {
    start: vi.fn(async () => { registered = true }),
    stop: vi.fn(async () => { registered = false }),
    get listening() { return registered }
  }
  const window = {} as BrowserWindow
  const sender = { mainFrame: {} }
  const event = { sender, senderFrame: sender.mainFrame }
  mocks.fromWebContents.mockReturnValue(window)
  const settings = installMcpConnectionSettings(new Set([window]), bridge, managed ? relay : undefined)
  const invoke = (channel: string, ...args: unknown[]) => {
    const handler = mocks.handle.mock.calls.find(([name]) => name === channel)?.[1]
    if (!handler) throw new Error('Missing settings IPC handler: ' + channel)
    return handler(event, ...args)
  }
  return { bridge, relay, settings, invoke, status: () => invoke('get-mcp-connection') }
}

function delayKeyring(): () => void {
  let unlock!: (value: { result: string }) => void
  const keyring = new Promise<{ result: string }>((resolve) => { unlock = resolve })
  mocks.encryptionAvailable.mockResolvedValue(true)
  mocks.decrypt.mockReturnValue(keyring)
  return () => unlock({ result: TEST_TOKEN })
}

it('registers settings before startup and exposes a pending status during slow keyring access', async () => {
  const unlock = delayKeyring()
  const { bridge, settings, invoke, status } = setup()
  expect(status()).toMatchObject({ status: 'starting' })
  expect(mocks.encryptionAvailable).not.toHaveBeenCalled()

  const startup = settings.initialize()
  try {
    await vi.waitFor(() => expect(mocks.decrypt).toHaveBeenCalledTimes(1))
    expect(status()).toMatchObject({ status: 'starting', port: PORT })
    await expect(invoke('set-mcp-connection-enabled', false)).rejects.toThrow('MCP 연결 설정을 변경 중입니다.')
    expect(bridge.start).not.toHaveBeenCalled()
  } finally {
    unlock()
    await startup
  }
  expect(bridge.start).toHaveBeenCalledExactlyOnceWith(PORT, TEST_TOKEN)
  expect(status()).toMatchObject({ status: 'listening', port: PORT })
})

it('reports an unavailable keyring through connection status', async () => {
  mocks.encryptionAvailable.mockResolvedValue(false)
  const { bridge, settings, status } = setup()
  await settings.initialize()
  expect(bridge.start).not.toHaveBeenCalled()
  expect(status()).toMatchObject({ status: 'error', enabled: true, error: expect.stringContaining('보안 저장소') })
})

it('reports the last AI client name with the last request', () => {
  const { bridge, status } = setup()
  expect(status().client).toBeUndefined()
  Object.assign(bridge, { lastRequestAt: '2026-11-12T00:00:00.000Z', lastClient: 'codex-mcp-client' })
  expect(status()).toMatchObject({ lastRequestAt: '2026-11-12T00:00:00.000Z', client: 'codex-mcp-client' })
})

it('does not start the server when the keyring finishes after app shutdown', async () => {
  const unlock = delayKeyring()
  const { bridge, settings } = setup()
  const startup = settings.initialize()
  try {
    await vi.waitFor(() => expect(mocks.decrypt).toHaveBeenCalledTimes(1))
    await settings.shutdown()
  } finally {
    unlock()
    await startup
  }
  expect(bridge.start).not.toHaveBeenCalled()
})

it.skipIf(process.platform !== 'linux')('copies an AppImage launch without embedding the GUI mount path', async () => {
  const image = join(directory, 'Tactile Touch GUI.AppImage')
  await writeFile(image, '')
  try {
    mocks.isPackaged.mockReturnValue(true)
    vi.stubEnv('APPIMAGE', image)
    vi.stubEnv('TACTILE_MCP_GUI_TOKEN', TEST_TOKEN)
    const { bridge, relay, settings, invoke, status } = setup(true)
    await settings.initialize()
    expect(status()).toMatchObject({ status: 'listening', transport: 'unix', hasLocalAdapter: true })
    expect(bridge.start).not.toHaveBeenCalled()
    expect(relay.start).toHaveBeenCalledOnce()
    expect(mocks.encryptionAvailable).not.toHaveBeenCalled()

    invoke('copy-mcp-connection-settings', 'claude-code')
    const launch = JSON.parse(mocks.copy.mock.calls[0][0]).mcpServers['tactile-gui']
    expect(launch).toMatchObject({
      command: image,
      args: ['-e', expect.stringContaining('process.execPath')],
      env: { ELECTRON_RUN_AS_NODE: '1', TACTILE_MCP_DESKTOP_MODE: 'live' }
    })
    expect(launch.env).not.toHaveProperty('TACTILE_MCP_DESKTOP_PC')
    expect(launch.env).not.toHaveProperty('TACTILE_MCP_GUI_PORT')
    expect(launch.env).not.toHaveProperty('TACTILE_MCP_GUI_TOKEN')
  } finally {
    await rm(image)
  }
})

it('copies only Codex approval settings independently of the managed listener', async () => {
  const config = join(directory, 'config.toml')
  const existing = 'approval_policy = "never"\n'
  await writeFile(config, existing)
  try {
    const { bridge, relay, invoke } = setup(true)

    invoke('copy-tactile-codex-profile')

    expect(mocks.copy).toHaveBeenCalledExactlyOnceWith([
      'sandbox_mode = "danger-full-access"',
      'approvals_reviewer = "user"',
      'approval_policy = { granular = { sandbox_approval = false, rules = false, mcp_elicitations = true, request_permissions = false, skill_approval = false } }',
      ''
    ].join('\n'))
    expect(bridge.start).not.toHaveBeenCalled()
    expect(relay.start).not.toHaveBeenCalled()
    expect(await readFile(config, 'utf8')).toBe(existing)
    expect((await readdir(directory)).sort()).toEqual(['config.toml', 'mcp-connection.json'])
  } finally {
    await rm(config)
  }
})
