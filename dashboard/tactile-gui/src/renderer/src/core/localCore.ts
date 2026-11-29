import type { LocalCoreBridge, LocalCoreEvent } from '../../../shared/coreTransport'
import { createWsCore } from './wsCore'

/** Adapt trusted IPC events to the same handshake/session/reconnect path as explicit developer WebSockets. */
export function createLocalCore(bridge: LocalCoreBridge) {
  class LocalSocket {
    static OPEN = 1
    readyState = 0
    onopen: (() => void) | null = null
    onmessage: ((event: { data: string }) => void) | null = null
    onclose: ((event: { detail?: string }) => void) | null = null
    onerror: (() => void) | null = null
    private readonly id = crypto.randomUUID()
    private readonly off: () => void
    constructor() {
      this.off = bridge.subscribe((event) => this.receive(event))
      void bridge.open(this.id).catch(() => this.finish('로컬 백엔드 연결을 시작하지 못했습니다. 다시 연결하는 중입니다.'))
    }
    private receive(event: LocalCoreEvent): void {
      if (event.id !== this.id || this.readyState === 3) return
      if (event.type === 'open') { this.readyState = 1; this.onopen?.() }
      else if (event.type === 'message' && typeof event.data === 'string') this.onmessage?.({ data: event.data })
      else if (event.type === 'close') this.finish(event.detail)
    }
    private finish(detail?: string): void {
      if (this.readyState === 3) return
      this.readyState = 3
      this.off()
      void bridge.close(this.id).catch(() => undefined)
      this.onclose?.({ detail })
    }
    send(data: string): void {
      if (this.readyState !== 1) return
      void bridge.send(this.id, data).catch(() => this.finish('로컬 코어에 요청을 전달하지 못했습니다.'))
    }
    close(): void { this.finish() }
  }
  return createWsCore('local', LocalSocket as unknown as typeof WebSocket, { local: true })
}
