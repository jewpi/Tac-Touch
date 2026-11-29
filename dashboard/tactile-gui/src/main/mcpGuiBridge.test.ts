import type { BrowserWindow } from 'electron'
import { EventEmitter } from 'node:events'
import { request } from 'node:http'
import { createServer, type AddressInfo, type Server } from 'node:net'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createGuiMcpBridge } from './mcpGuiBridge'

const ipc = vi.hoisted(() => ({ on: vi.fn(), fromWebContents: vi.fn() }))
vi.mock('electron', () => ({ ipcMain: { on: ipc.on }, BrowserWindow: { fromWebContents: ipc.fromWebContents } }))

const TOKEN = 'test-only-tactile-mcp-bridge-token'
const HOST = '127.0.0.1'

async function reservePort(): Promise<{ reservation: Server; port: number }> {
  const reservation = createServer()
  await new Promise<void>((resolve, reject) => {
    reservation.once('error', reject)
    reservation.listen(0, HOST, resolve)
  })
  return { reservation, port: (reservation.address() as AddressInfo).port }
}

function release(reservation: Server): Promise<void> {
  return new Promise((resolve, reject) => reservation.close((error) => error ? reject(error) : resolve()))
}

function call(port: number, token = TOKEN, command = { kind: 'list_mechanism_presets' }, client?: string): Promise<{ status: number | undefined; reply: unknown }> {
  const body = JSON.stringify(command)
  return new Promise((resolve, reject) => {
    const req = request({
      hostname: HOST, port, path: '/command', method: 'POST', agent: false,
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body),
        ...(client === undefined ? {} : { 'X-Tactile-Mcp-Client': client }) }
    }, (res) => {
      let data = ''
      res.setEncoding('utf8')
      res.on('data', (chunk: string) => { data += chunk })
      res.on('error', reject)
      res.on('end', () => {
        try {
          resolve({ status: res.statusCode, reply: JSON.parse(data) })
        } catch (error) {
          reject(error)
        }
      })
    })
    req.on('error', reject)
    req.end(body)
  })
}

function emitIpc(channel: string, ...args: unknown[]): void {
  const [, handler] = ipc.on.mock.calls.find(([name]) => name === channel) ?? []
  if (!handler) throw new Error('Missing IPC handler: ' + channel)
  handler(...args)
}

beforeEach(() => {
  ipc.on.mockClear()
  ipc.fromWebContents.mockReset()
})

describe('local GUI MCP listener lifecycle', () => {
  it('reports an operating system picker above app panels and leaves the renderer unchanged when asked to close it', async () => {
    const appPanel = { id: 'ros_settings', title: 'ROS 2', kind: 'dialog', dismissible: true }
    const nativePanel = { id: 'native_ros_workspace', title: 'Select folder', kind: 'native',
      dismissible: false, closeReason: 'native_dialog' } as const
    const bridge = createGuiMcpBridge(new Set(), () => [nativePanel])
    const contents = Object.assign(new EventEmitter(), {
      mainFrame: {}, isLoadingMainFrame: () => false,
      send: vi.fn((_channel: string, id: string, received: unknown) => {
        expect(received).toEqual({ kind: 'get_gui_context' })
        emitIpc('mcp-gui-result', { sender: contents, senderFrame: contents.mainFrame }, id,
          { ok: true, result: { openPanels: [appPanel], activePanel: appPanel } })
      })
    })
    const win = Object.assign(new EventEmitter(), { webContents: contents, isDestroyed: () => false }) as unknown as BrowserWindow
    ipc.fromWebContents.mockReturnValue(win)
    bridge.registerWindow(win)
    emitIpc('mcp-gui-listener', { sender: contents, senderFrame: contents.mainFrame }, true)
    await expect(bridge.dispatchLocal({ kind: 'close_gui_panel', panel: 'all' }, Date.now() + 1000)).resolves.toEqual({
      status: 'blocked', panel: 'all', closedPanels: [], openPanels: [nativePanel, appPanel],
      blocked: { panel: nativePanel.id, reason: 'native_dialog' }
    })
    expect(contents.send).toHaveBeenCalledOnce()
  })
  it.each([
    { kind: 'close_gui_panel', panel: 'device' },
    { kind: 'close_gui_tab', tabId: 'sensor:S1' },
    { kind: 'remove_workspace_mechanism', mechanismId: 'mech1' },
    { kind: 'add_preset_mechanism', modelId: 'nova2' },
    { kind: 'update_operations_panel', placement: 'sidebar', width: 620 }
  ])('forwards the validated $kind request to the ready renderer', async (command) => {
    const { reservation, port } = await reservePort()
    await release(reservation)
    const bridge = createGuiMcpBridge(new Set())
    const contents = Object.assign(new EventEmitter(), {
      mainFrame: {}, isLoadingMainFrame: () => false,
      send: vi.fn((_channel: string, id: string, received: unknown) => {
        expect(received).toEqual(command)
        emitIpc('mcp-gui-result', { sender: contents, senderFrame: contents.mainFrame }, id, { ok: true, result: { status: 'ok' } })
      })
    })
    const win = Object.assign(new EventEmitter(), {
      webContents: contents, isDestroyed: () => false, isMinimized: () => false, show: () => {}, focus: () => {}
    }) as unknown as BrowserWindow
    ipc.fromWebContents.mockReturnValue(win)
    bridge.registerWindow(win)
    emitIpc('mcp-gui-listener', { sender: contents, senderFrame: contents.mainFrame }, true)
    try {
      await bridge.start(port, TOKEN)
      await expect(call(port, TOKEN, command)).resolves.toEqual({ status: 200, reply: { ok: true, result: { status: 'ok' } } })
    } finally {
      await bridge.stop()
    }
  })
  it('reports a bind failure and can start after the port is free', async () => {
    const { reservation, port } = await reservePort()
    const bridge = createGuiMcpBridge(new Set())
    try {
      await expect(bridge.start(port, TOKEN)).rejects.toHaveProperty('code', 'EADDRINUSE')
      expect(bridge.listening).toBe(false)
    } finally {
      await release(reservation)
    }
    try {
      await bridge.start(port, TOKEN)
      expect(bridge.listening).toBe(true)
    } finally {
      await bridge.stop()
    }
    expect(bridge.listening).toBe(false)
  })

  it('retains the same renderer registration while stopping and restarting', async () => {
    const { reservation, port } = await reservePort()
    await release(reservation)
    let markSent!: (id: string) => void
    const sent = new Promise<string>((resolve) => { markSent = resolve })
    const contents = Object.assign(new EventEmitter(), {
      mainFrame: {}, isLoadingMainFrame: () => false,
      send: vi.fn((_channel: string, id: string) => markSent(id))
    })
    const win = Object.assign(new EventEmitter(), { webContents: contents, isDestroyed: () => false }) as unknown as BrowserWindow
    ipc.fromWebContents.mockReturnValue(win)
    const bridge = createGuiMcpBridge(new Set())
    bridge.registerWindow(win)
    const event = { sender: contents, senderFrame: contents.mainFrame }
    const answer = (id: string): void => emitIpc('mcp-gui-result', event, id, { ok: true, result: { models: [] } })

    // The renderer announces readiness before the bridge is ever started.
    emitIpc('mcp-gui-listener', event, true)
    try {
      await bridge.start(port, TOKEN)
      expect(bridge.lastRequestAt).toBeUndefined()
      await expect(call(port, 'invalid-test-token', undefined, 'intruder')).resolves.toMatchObject({ status: 401 })
      await expect(call(port, TOKEN, { kind: 'unknown-command' }, 'codex')).resolves.toMatchObject({ status: 400 })
      expect(bridge.lastRequestAt).toBeUndefined()
      expect(bridge.lastClient).toBeUndefined()
      const first = call(port)
      const id = await Promise.race([
        sent, first.then(() => { throw new Error('Call did not reach the ready renderer') })
      ])
      expect(bridge.lastRequestAt).toMatch(/^\d{4}-\d{2}-\d{2}T/)
      const stopping = bridge.stop()
      expect(bridge.listening).toBe(false)
      expect(bridge.lastRequestAt).toBeUndefined()
      try {
        await expect(call(port)).rejects.toHaveProperty('code', 'ECONNREFUSED')
      } finally {
        answer(id)
        await stopping
      }
      await expect(first).resolves.toEqual({ status: 200, reply: { ok: true, result: { models: [] } } })

      contents.send.mockImplementation((_channel, nextId) => answer(nextId))
      await bridge.start(port, TOKEN)
      expect(bridge.lastRequestAt).toBeUndefined()
      await expect(call(port, TOKEN, undefined, 'codex-mcp-client<script>')).resolves.toMatchObject({ status: 200 })
      expect(bridge.lastRequestAt).toMatch(/^\d{4}-\d{2}-\d{2}T/)
      expect(bridge.lastClient).toBe('codex-mcp-clientscript')
      await expect(call(port, 'invalid-test-token', undefined, 'intruder')).resolves.toMatchObject({ status: 401 })
      expect(bridge.lastClient).toBe('codex-mcp-clientscript')
      await expect(call(port)).resolves.toMatchObject({ status: 200 })
      expect(bridge.lastClient).toBeUndefined()
      expect(ipc.on.mock.calls.map(([name]) => name)).toEqual(['mcp-gui-listener', 'mcp-gui-result'])
    } finally {
      await bridge.stop()
    }
  })

  it.each(['did-start-loading', 'render-process-gone'])('requires a fresh renderer after %s', async (lifecycleEvent) => {
    const { reservation, port } = await reservePort()
    await release(reservation)
    const windows = new Set<BrowserWindow>()
    const bridge = createGuiMcpBridge(windows)
    const contents = Object.assign(new EventEmitter(), {
      mainFrame: {}, isLoadingMainFrame: () => false,
      send: vi.fn<(_channel: string, id: string) => void>()
    })
    const win = Object.assign(new EventEmitter(), { webContents: contents, isDestroyed: () => false })
    const browserWindow = win as unknown as BrowserWindow
    ipc.fromWebContents.mockReturnValue(browserWindow)
    bridge.registerWindow(browserWindow)
    bridge.registerWindow(browserWindow)

    const rendererEvent = () => ({ sender: contents, senderFrame: contents.mainFrame })
    const oldEvent = rendererEvent()
    contents.send.mockImplementation((_channel, id) => emitIpc('mcp-gui-result', rendererEvent(), id, { ok: true, result: {} }))
    emitIpc('mcp-gui-listener', oldEvent, true)
    const notReady = { status: 409, reply: { ok: false, code: 'GUI_NOT_READY' } }
    try {
      await bridge.start(port, TOKEN)
      await expect(call(port)).resolves.toMatchObject({ status: 200 })

      // A navigation or crash invalidates readiness even when no calls are pending.
      contents.emit(lifecycleEvent)
      await expect(call(port)).resolves.toMatchObject(notReady)
      expect(contents.send).toHaveBeenCalledTimes(1)

      // An old document's queued registration cannot make its replacement ready.
      emitIpc('mcp-gui-listener', oldEvent, true)
      contents.mainFrame = {}
      await expect(call(port)).resolves.toMatchObject(notReady)
      emitIpc('mcp-gui-listener', rendererEvent(), true)
      await expect(call(port)).resolves.toMatchObject({ status: 200 })

      contents.send.mockImplementationOnce(() => { contents.emit(lifecycleEvent) })
      await expect(call(port)).resolves.toMatchObject({ status: 409, reply: { ok: false, code: 'OUTCOME_UNKNOWN' } })
      await expect(call(port)).resolves.toMatchObject(notReady)

      expect(contents.listenerCount('did-start-loading')).toBe(1)
      expect(contents.listenerCount('render-process-gone')).toBe(1)
      expect(win.listenerCount('closed')).toBe(1)
      win.emit('closed')
      expect(windows.has(browserWindow)).toBe(false)
      expect(contents.listenerCount('did-start-loading')).toBe(0)
      expect(contents.listenerCount('render-process-gone')).toBe(0)
      expect(win.listenerCount('closed')).toBe(0)
      emitIpc('mcp-gui-listener', rendererEvent(), true)
      await expect(call(port)).resolves.toMatchObject(notReady)
    } finally {
      await bridge.stop()
    }
  })
})
