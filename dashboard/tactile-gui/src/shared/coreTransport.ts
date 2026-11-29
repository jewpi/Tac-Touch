export const MAX_CORE_FRAME = 1024 * 1024
export interface CoreConnection { transport?: 'local' | 'websocket' | 'mock'; url?: string; token?: string }
export type LocalCoreEvent = { id: string; type: 'open' | 'message' | 'close'; data?: string; detail?: string }
export interface LocalCoreBridge {
  open(id: string): Promise<void>
  send(id: string, data: string): Promise<void>
  close(id: string): Promise<void>
  subscribe(listener: (event: LocalCoreEvent) => void): () => void
}
