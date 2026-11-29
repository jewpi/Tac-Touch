import { BrowserWindow, ipcMain, type WebFrameMain } from 'electron'
import { randomUUID, timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import {
  canonicalGuiPanelId, GUI_MCP_CLIENT_HEADER, guiMcpClientName, guiMcpPort, parseGuiMcpCommand, validGuiMcpToken,
  type GuiMcpCommand, type GuiMcpContext, type GuiMcpPanel, type GuiMcpReply
} from '../shared/mcpGui.mjs'
import { GuiMcpError, guiMcpErrorInfo, type GuiMcpErrorCode } from '../shared/mcpGuiError.mjs'

const HOST = '127.0.0.1'
const MAX_BODY = 4096
const commandTimeout = (kind: string): number => kind === 'export_recording_csv' || kind === 'import_recording_csv' ? 45_000 : 20_000

function send(response: ServerResponse, status: number, body: GuiMcpReply): void {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', Connection: 'close' })
  response.end(JSON.stringify(body))
}

async function handleRequest(
  request: IncomingMessage,
  response: ServerResponse,
  port: number,
  authorization: Buffer,
  dispatch: (command: GuiMcpCommand, client: string | undefined) => Promise<unknown>
): Promise<void> {
  const fail = (status: number, error: string, code: GuiMcpErrorCode = 'INVALID_ARGUMENTS'): void =>
    send(response, status, { ok: false, error: error.slice(0, 500), code })
  if (request.headers.host !== `${HOST}:${port}` || request.headers.origin !== undefined) return fail(403, 'Local MCP clients only', 'GUI_AUTH_FAILED')
  const provided = Buffer.from(request.headers.authorization ?? '')
  if (provided.length !== authorization.length || !timingSafeEqual(provided, authorization)) return fail(401, 'Invalid GUI MCP token', 'GUI_AUTH_FAILED')
  if (request.method !== 'POST' || request.url !== '/command') return fail(404, 'Unknown GUI MCP route')
  if (request.headers['content-type'] !== 'application/json') return fail(415, 'Expected application/json')
  const size = Number(request.headers['content-length'])
  if (!Number.isInteger(size) || size < 1 || size > MAX_BODY) return fail(413, 'Invalid GUI command length')

  let command: GuiMcpCommand
  try {
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(chunk as Buffer)
    command = parseGuiMcpCommand(JSON.parse(Buffer.concat(chunks).toString('utf8')))
  } catch (error) {
    return fail(400, error instanceof SyntaxError ? 'Invalid JSON' : guiMcpErrorInfo(error).message)
  }
  try {
    // Read only after the token check; a display name, never an authorization input.
    const result = await dispatch(command, guiMcpClientName(request.headers[GUI_MCP_CLIENT_HEADER]))
    send(response, 200, { ok: true, result })
  } catch (error) {
    const { code, message } = guiMcpErrorInfo(error)
    fail(409, message, code)
  }
}

export function createGuiMcpBridge(
  windows: Set<BrowserWindow>,
  nativePanels: (win: BrowserWindow) => GuiMcpPanel[] = () => []
): {
  registerWindow(win: BrowserWindow): void
  start(port: number, token: string): Promise<void>
  stop(): Promise<void>
  dispatchLocal(command: GuiMcpCommand, expiresAt: number): Promise<unknown>
  readonly listening: boolean
  readonly lastRequestAt?: string
  readonly lastClient?: string
} {
  let listener: ReturnType<typeof createServer> | undefined
  let lastRequestAt: string | undefined
  let lastClient: string | undefined
  const ready = new WeakMap<BrowserWindow, WebFrameMain>()
  const pending = new Map<string, { win: BrowserWindow; finish: (reply: GuiMcpReply) => void }>()

  const invalidateWindow = (win: BrowserWindow): void => {
    ready.delete(win)
    for (const call of pending.values()) {
      if (call.win === win) call.finish({ ok: false, error: 'GUI window closed or reloaded', code: 'OUTCOME_UNKNOWN' })
    }
  }

  ipcMain.on('mcp-gui-listener', (event, active: unknown) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    const frame = event.senderFrame
    if (!win || !windows.has(win) || !frame || frame !== event.sender.mainFrame) return
    if (active === true) ready.set(win, frame)
    else ready.delete(win)
  })
  ipcMain.on('mcp-gui-result', (event, id: string, reply: GuiMcpReply) => {
    const call = pending.get(id)
    if (call && !call.win.isDestroyed() && event.sender === call.win.webContents && event.senderFrame === event.sender.mainFrame) call.finish(reply)
  })

  const dispatch = async (command: GuiMcpCommand, deadline = Date.now() + commandTimeout(command.kind)): Promise<unknown> => {
    if (deadline <= Date.now()) throw new GuiMcpError('GUI_NOT_READY', 'The GUI relay request expired')
    const win = [...windows].find((candidate) => {
      const frame = ready.get(candidate)
      return frame && !candidate.isDestroyed() && !candidate.webContents.isLoadingMainFrame() && candidate.webContents.mainFrame === frame
    })
    if (!win) throw new GuiMcpError('GUI_NOT_READY', 'Wait for the tactile-gui main window to load and retry.')
    const native = nativePanels(win)[0]
    if (native && command.kind === 'close_gui_panel') {
      const context = await dispatch(parseGuiMcpCommand({ kind: 'get_gui_context' }), deadline) as GuiMcpContext
      if (context.activePanel?.kind !== 'native') return dispatch(command, deadline)
      return { status: 'blocked', panel: canonicalGuiPanelId(command.panel), closedPanels: [], openPanels: context.openPanels,
        blocked: { panel: context.activePanel.id, reason: 'native_dialog' } }
    }
    if (native && !command.kind.startsWith('get_') && !command.kind.startsWith('list_')) {
      throw new GuiMcpError('GUI_BUSY', `Close the operating system dialog ${native.id} in the app first.`)
    }
    if (pending.size >= 8) throw new GuiMcpError('GUI_BUSY', 'The GUI is busy with MCP commands.')
    const contents = win.webContents
    const id = randomUUID()
    const expiresAt = Math.min(deadline, Date.now() + commandTimeout(command.kind))
    if (command.kind === 'export_recording_csv' || command.kind === 'import_recording_csv') {
      if (win.isMinimized()) win.restore()
      win.show()
      win.focus()
    }
    const result = await new Promise<unknown>((resolve, reject) => {
      const finish = (reply: GuiMcpReply): void => {
        clearTimeout(timer)
        pending.delete(id)
        if (reply.ok) resolve(reply.result)
        else reject(new GuiMcpError(reply.code ?? 'COMMAND_FAILED', reply.error))
      }
      const timer = setTimeout(() => finish({
        ok: false,
        code: 'OUTCOME_UNKNOWN',
        error: command.kind === 'save_my_mechanism' || command.kind === 'compose_save_my_mechanism' ||
          command.kind === 'edit_save_my_mechanism' || command.kind === 'replace_saved_my_mechanism'
          ? 'GUI save timed out. Check get_saved_my_mechanism with the requested name before retrying.'
          : 'GUI did not confirm the command in time'
      }), Math.max(0, expiresAt - Date.now()))
      pending.set(id, { win, finish })
      try {
        contents.send('mcp-gui-command', id, command, expiresAt)
      } catch {
        invalidateWindow(win)
      }
    })
    if (command.kind === 'get_gui_context') {
      const open = nativePanels(win)
      if (open.length) {
        const context = result as GuiMcpContext
        return { ...context, openPanels: [...open, ...context.openPanels], activePanel: open[0] }
      }
    }
    if ((command.kind === 'prepare_my_mechanism' || command.kind === 'edit_saved_my_mechanism' || command.kind === 'show_saved_my_mechanism' ||
         command.kind === 'open_saved_my_mechanism_in_workspace' || command.kind === 'show_mock_tip_sensor' ||
         command.kind === 'show_sensor_view' || command.kind === 'show_sensor_monitor_3d' ||
         command.kind === 'set_workspace_mechanism_orientation' || command.kind === 'open_recording_at' ||
         command.kind === 'open_recording' || command.kind === 'open_gui_panel' || command.kind === 'add_preset_mechanism' ||
         ((command.kind === 'compose_save_my_mechanism' || command.kind === 'save_my_mechanism' || command.kind === 'edit_save_my_mechanism' ||
           command.kind === 'replace_saved_my_mechanism') && command.openInWorkspace)) && !win.isDestroyed()) {
      if (win.isMinimized()) win.restore()
      win.show()
      win.focus()
    }
    return result
  }

  return {
    registerWindow(win) {
      if (windows.has(win) || win.isDestroyed()) return
      windows.add(win)
      const contents = win.webContents
      const invalidate = (): void => invalidateWindow(win)
      contents.on('did-start-loading', invalidate)
      contents.on('render-process-gone', invalidate)
      win.once('closed', () => {
        windows.delete(win)
        contents.off('did-start-loading', invalidate)
        contents.off('render-process-gone', invalidate)
        invalidate()
      })
    },
    dispatchLocal(command, expiresAt) {
      lastRequestAt = new Date().toISOString()
      lastClient = undefined // ponytail: the Core relay does not carry the client name yet
      return dispatch(command, expiresAt)
    },
    get listening() { return listener?.listening ?? false },
    get lastRequestAt() { return lastRequestAt },
    get lastClient() { return lastClient },
    async start(port, token) {
      if (listener) throw new Error('The GUI MCP bridge is already running')
      lastRequestAt = undefined
      lastClient = undefined
      if (!validGuiMcpToken(token)) throw new Error('TACTILE_MCP_GUI_TOKEN must contain 32 to 256 URL-safe characters')
      guiMcpPort(String(port))
      const authorization = Buffer.from('Bearer ' + token)
      const server = createServer({ headersTimeout: 5_000, requestTimeout: 5_000 }, (request, response) => {
        void handleRequest(request, response, port, authorization, (command, client) => {
          // A request may still be reading its body when the listener is stopped.
          if (listener !== server) throw new GuiMcpError('GUI_UNREACHABLE', 'The GUI MCP bridge is stopping')
          lastRequestAt = new Date().toISOString()
          lastClient = client
          return dispatch(command)
        }).catch(() => response.destroy())
      })
      listener = server
      try {
        await new Promise<void>((resolve, reject) => {
          const onError = (error: Error): void => {
            server.off('listening', onListening)
            reject(error)
          }
          const onListening = (): void => {
            server.off('error', onError)
            server.on('error', () => console.error('The GUI MCP bridge listener failed'))
            resolve()
          }
          server.once('error', onError)
          server.once('listening', onListening)
          server.listen(port, HOST)
        })
      } catch (error) {
        listener = undefined
        throw error
      }
    },
    async stop() {
      const server = listener
      listener = undefined
      lastRequestAt = undefined
      lastClient = undefined
      if (!server) return
      // Existing dispatched calls can reply before their HTTP connections close.
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))
    }
  }
}
