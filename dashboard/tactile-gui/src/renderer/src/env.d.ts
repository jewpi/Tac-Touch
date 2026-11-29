/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** Core gateway URL (e.g. ws://127.0.0.1:8765). Unset: the in-app mock core. */
  readonly RENDERER_VITE_CORE_URL?: string
}

/** A sensor plate saved in a MY 기구: its URDF link, the link it is on, array size, placement (mm, XYZ °), channels. */
interface MySensorInfo {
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

// Bridge from src/preload (absent when the renderer runs in a plain browser, e.g. vite preview).
interface Window {
  desktop?: {
    getMcpConnection(): Promise<import('../../shared/mcpGui.mjs').McpConnectionStatus>
    setMcpConnectionEnabled(enabled: boolean, port?: number): Promise<import('../../shared/mcpGui.mjs').McpConnectionStatus>
    copyMcpConnectionSettings(client: import('../../shared/mcpClients').McpClient): Promise<void>
    copyTactileCodexProfile(): Promise<void>
    setWindowFullscreen(active: boolean, expiresAt?: number): Promise<import('../../shared/windowFullscreen').WindowFullscreenResult>
    onWindowFullscreenChanged(listener: (state: import('../../shared/windowFullscreen').WindowFullscreenState) => void): () => void
    onMcpGuiCommand?(handler: (command: import('../../shared/mcpGui.mjs').GuiMcpCommand, expiresAt: number) => Promise<unknown>): () => void
    readPresetUrdf(kind: string): Promise<string>
    getCoreConnection?(): Promise<import('../../shared/coreTransport').CoreConnection>
    localCore?: import('../../shared/coreTransport').LocalCoreBridge
    chooseRosWorkspace?(): Promise<string | null>
    readModel(kind: string): Promise<{
      urdf: string; meshes: Record<string, Uint8Array>; pose?: Record<string, number>; sensors?: MySensorInfo[];
      feedbackParts?: import('../../shared/myFeedback').MyFeedbackPart[]
    }>
    saveMyMechanism(request: {
      name: string
      urdf: string
      parts: string[]
      meshes: { path: string; model: string; file: string }[]
      pose: Record<string, number>
      sensors: MySensorInfo[]
      feedbackParts?: import('../../shared/myFeedback').MyFeedbackPart[]
      mountJoint?: string
      overwrite?: boolean
    }): Promise<string>
    saveEditedMyMechanism(request: {
      sourceName: string
      name: string
      sourceRevision: string
      urdf: string
      mountJoint: string
      replaceOriginal?: boolean
    }): Promise<string>
    listMyMechanisms(): Promise<{ name: string; createdAt: string; parts: string[] }[]>
    readMyMechanismDetails(name: string): Promise<{
      name: string
      createdAt: string
      parts: string[]
      mountJoint?: string
      urdf: string
      revision: string
      pose?: Record<string, number>
      sensors?: MySensorInfo[]
      feedbackParts?: import('../../shared/myFeedback').MyFeedbackPart[]
    }>
    exportMyMechanism(name: string): Promise<string | null>
    deleteMyMechanism(name: string): Promise<string>
    saveRecording(name: string, files: Record<string, string>, expiresAt?: number): Promise<string | null>
    /** 기록 열기: `folder` is where the dialog starts; MCP passes its deadline as `expiresAt`. */
    loadRecording(folder?: string, pick?: 'file' | 'folder' | 'csv', expiresAt?: number): Promise<Record<string, string> | null>
    openFolder(path: string): Promise<string>
    /** Native title bar and window chrome follow the app's 라이트·다크 모드. */
    setTheme?(theme: 'light' | 'dark'): void
  }
}
