// Renderer bridge: only named requests to the main process, no Node access (sandboxed preload).
import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron'
import type { GuiMcpCommand, GuiMcpReply, McpConnectionStatus } from '../shared/mcpGui.mjs'
import type { McpClient } from '../shared/mcpClients'
import { guiMcpErrorInfo } from '../shared/mcpGuiError.mjs'
import type { CoreConnection, LocalCoreBridge, LocalCoreEvent } from '../shared/coreTransport'
import type { WindowFullscreenResult, WindowFullscreenState } from '../shared/windowFullscreen'
import type { MyFeedbackPart } from '../shared/myFeedback'

/** A sensor plate saved in a MY 기구 (see MySensor in src/main). */
type MySensorInfo = {
  name: string
  link: string
  parent: string
  rows: number
  cols: number
  position: [number, number, number]
  rotation: [number, number, number]
  /** Face of the parent link it was placed on (±X/±Y/±Z); absent in saves before it was recorded. */
  face?: string
  board: string | null
  channels: number[]
}

contextBridge.exposeInMainWorld('desktop', {
  getMcpConnection: (): Promise<McpConnectionStatus> => ipcRenderer.invoke('get-mcp-connection'),
  setMcpConnectionEnabled: (enabled: boolean, port?: number): Promise<McpConnectionStatus> =>
    ipcRenderer.invoke('set-mcp-connection-enabled', enabled, port),
  copyMcpConnectionSettings: (client: McpClient): Promise<void> => ipcRenderer.invoke('copy-mcp-connection-settings', client),
  copyTactileCodexProfile: (): Promise<void> => ipcRenderer.invoke('copy-tactile-codex-profile'),
  setWindowFullscreen: (active: boolean, expiresAt?: number): Promise<WindowFullscreenResult> =>
    ipcRenderer.invoke('set-window-fullscreen', active, expiresAt),
  onWindowFullscreenChanged: (listener: (state: WindowFullscreenState) => void): (() => void) => {
    const onChanged = (_event: IpcRendererEvent, state: WindowFullscreenState): void => listener(state)
    ipcRenderer.on('window-fullscreen-changed', onChanged)
    return () => { ipcRenderer.removeListener('window-fullscreen-changed', onChanged) }
  },
  onMcpGuiCommand: (listener: (command: GuiMcpCommand, expiresAt: number) => Promise<unknown>): (() => void) => {
    const onCommand = (_event: IpcRendererEvent, id: string, command: GuiMcpCommand, expiresAt: number): void => {
      const reply = (value: GuiMcpReply): void => ipcRenderer.send('mcp-gui-result', id, value)
      void Promise.resolve().then(() => listener(command, expiresAt)).then(
        (result) => reply({ ok: true, result }),
        (error: unknown) => {
          const { code, message } = guiMcpErrorInfo(error)
          reply({ ok: false, error: message, code })
        }
      )
    }
    ipcRenderer.on('mcp-gui-command', onCommand)
    ipcRenderer.send('mcp-gui-listener', true)
    return () => {
      ipcRenderer.removeListener('mcp-gui-command', onCommand)
      ipcRenderer.send('mcp-gui-listener', false)
    }
  },
  /** Read the URDF for a built-in preset without loading its meshes. */
  readPresetUrdf: (kind: string): Promise<string> => ipcRenderer.invoke('read-preset-urdf', kind),
  getCoreConnection: (): Promise<CoreConnection> => ipcRenderer.invoke('get-core-connection'),
  localCore: {
    open: (id: string) => ipcRenderer.invoke('core-local-open', id),
    send: (id: string, data: string) => ipcRenderer.invoke('core-local-send', id, data),
    close: (id: string) => ipcRenderer.invoke('core-local-close', id),
    subscribe: (listener: (message: LocalCoreEvent) => void) => {
      const receive = (_event: Electron.IpcRendererEvent, message: LocalCoreEvent): void => listener(message)
      ipcRenderer.on('core-local-event', receive)
      return () => { ipcRenderer.removeListener('core-local-event', receive) }
    }
  } satisfies LocalCoreBridge,
  chooseRosWorkspace: (): Promise<string | null> => ipcRenderer.invoke('choose-ros-workspace'),
  /** URDF text and STL bytes of a mechanism model ('ag95' | 'orca-left' | 'nova2' | 'my:<이름>'). */
  readModel: (kind: string): Promise<{
    urdf: string; meshes: Record<string, Uint8Array>; pose?: Record<string, number>; sensors?: MySensorInfo[]; feedbackParts?: MyFeedbackPart[]
  }> =>
    ipcRenderer.invoke('read-model', kind),
  /** MY 기구 (URDF로 저장): save a composed URDF with meshes copied from the built-in models; list; export a copy. */
  saveMyMechanism: (request: {
    name: string
    urdf: string
    parts: string[]
    meshes: { path: string; model: string; file: string }[]
    pose: Record<string, number>
    /** Sensor plates in the URDF, with their array size, placement and channels. */
    sensors: MySensorInfo[]
    feedbackParts?: MyFeedbackPart[]
    /** Fixed joint connecting the saved assembly's base and attachment. */
    mountJoint?: string
    /** Replace an existing MY 기구 of that name (asked first; without it the save fails with MY_EXISTS). */
    overwrite?: boolean
  }): Promise<string> =>
    ipcRenderer.invoke('save-my-mechanism', request),
  saveEditedMyMechanism: (request: {
    sourceName: string
    name: string
    sourceRevision: string
    urdf: string
    mountJoint: string
    replaceOriginal?: boolean
  }): Promise<string> => ipcRenderer.invoke('save-edited-my-mechanism', request),
  listMyMechanisms: (): Promise<{ name: string; createdAt: string; parts: string[] }[]> => ipcRenderer.invoke('list-my-mechanisms'),
  readMyMechanismDetails: (name: string): Promise<{
    name: string
    createdAt: string
    parts: string[]
    mountJoint?: string
    urdf: string
    revision: string
    pose?: Record<string, number>
    sensors?: MySensorInfo[]
    feedbackParts?: MyFeedbackPart[]
  }> => ipcRenderer.invoke('read-my-mechanism-details', name),
  exportMyMechanism: (name: string): Promise<string | null> => ipcRenderer.invoke('export-my-mechanism', name),
  /** Remove a saved MY 기구 folder (cannot be undone; the dialog asks first). */
  deleteMyMechanism: (name: string): Promise<string> => ipcRenderer.invoke('delete-my-mechanism', name),
  /** 기록 저장: the folder chosen in a save dialog (null when cancelled). */
  saveRecording: (name: string, files: Record<string, string>, expiresAt?: number): Promise<string | null> =>
    ipcRenderer.invoke('save-recording', name, files, expiresAt),
  /** 기록 열기: the record files of a file or recording folder picked in a dialog starting at `folder` (null when cancelled).
   *  MCP calls pass `expiresAt` so the main process refuses a dialog after the request expired. */
  loadRecording: (folder?: string, pick: 'file' | 'folder' | 'csv' = 'file', expiresAt?: number): Promise<Record<string, string> | null> =>
    ipcRenderer.invoke('load-recording', folder, pick, expiresAt),
  /** 설정 › 기록 › 폴더 열기: '' when opened, otherwise the reason. */
  openFolder: (path: string): Promise<string> => ipcRenderer.invoke('open-folder', path),
  /** 라이트·다크 모드: the native title bar follows the app's theme. */
  setTheme: (theme: 'light' | 'dark'): void => ipcRenderer.send('set-theme', theme)
})
