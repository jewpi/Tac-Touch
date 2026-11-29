import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron'
import type { ConnectRequest, DeviceMessage, PortInfo } from '@shared/types'

const api = {
  listPorts: (): Promise<PortInfo[]> => ipcRenderer.invoke('ports:list'),
  connect: (req: ConnectRequest): Promise<{ ok: boolean; error?: string }> => ipcRenderer.invoke('device:connect', req),
  disconnect: (): Promise<void> => ipcRenderer.invoke('device:disconnect'),
  send: (line: string): Promise<void> => ipcRenderer.invoke('device:send', line),
  onBatch: (cb: (msgs: DeviceMessage[]) => void): (() => void) => {
    const h = (_e: IpcRendererEvent, msgs: DeviceMessage[]): void => cb(msgs)
    ipcRenderer.on('device:batch', h)
    return () => ipcRenderer.removeListener('device:batch', h)
  }
}

export type TacApi = typeof api
contextBridge.exposeInMainWorld('tac', api)
