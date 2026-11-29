import { randomUUID } from 'node:crypto'
import { parseGuiMcpCommand, type GuiMcpCommand } from '../shared/mcpGui.mjs'
import { guiMcpErrorInfo } from '../shared/mcpGuiError.mjs'
import { connectAuthenticatedLocalCore } from './localCore'
import type { ManagedEndpoint } from './managedCore'

interface RelayMessage {
  type?: string
  req_id?: string
  status?: string
  session?: string
  relay_id?: string
  command?: unknown
  expires_at_ms?: number
}

/** One main-owned GUI relay connection, on the same listener as the normal GUI and MCP clients. */
export function createManagedGuiRelay(
  endpoint: () => Promise<ManagedEndpoint>,
  dispatch: (command: GuiMcpCommand, expiresAt: number) => Promise<unknown>,
  invalidate: (value: ManagedEndpoint) => void
) {
  let connection: ReturnType<typeof connectAuthenticatedLocalCore> | undefined
  let startup: Promise<void> | undefined
  let reconnect: ReturnType<typeof setTimeout> | undefined
  let generation = 0
  let listening = false

  const stop = async (): Promise<void> => {
    ++generation
    clearTimeout(reconnect)
    listening = false
    connection?.close()
    connection = undefined
    await startup?.catch(() => undefined)
  }

  const start = (): Promise<void> => {
    if (listening) return Promise.resolve()
    if (startup) return startup
    clearTimeout(reconnect)
    const current = ++generation
    startup = (async () => {
      const config = await endpoint()
      if (current !== generation) return
      const subscribeId = randomUUID(), registerId = randomUUID()
      let session: string | undefined
      let registered!: () => void
      let failed!: (error: unknown) => void
      const ready = new Promise<void>((resolve, reject) => { registered = resolve; failed = reject })
      const timer = setTimeout(() => failed(new Error('GUI 중계 등록 시간 초과')), 5000)
      const send = (id: string, kind: string, body: object): void => {
        local.send(JSON.stringify({ type: 'req', req_id: id, kind, body, ...(session ? { session } : {}) }))
      }
      const relay = async (message: RelayMessage): Promise<void> => {
        const expiresAt = message.expires_at_ms
        if (!message.relay_id || typeof expiresAt !== 'number' ||
            !Number.isSafeInteger(expiresAt) || message.session !== session) return
        let reply
        try {
          const result = await dispatch(parseGuiMcpCommand(message.command), expiresAt)
          reply = { ok: true, result }
        } catch (error) {
          const { code, message: detail } = guiMcpErrorInfo(error)
          reply = { ok: false, code, error: detail }
        }
        if (current === generation && listening) {
          try { send(randomUUID(), 'gui/relay-reply', { relay_id: message.relay_id, ...reply }) }
          catch { local.close() }
        }
      }
      const local = connectAuthenticatedLocalCore(config.path, config.token, registerId, (event) => {
        if (event.type === 'close') {
          if (connection === local) {
            const wasListening = listening
            connection = undefined
            listening = false
            if (current === generation) {
              invalidate(config)
              if (wasListening) reconnect = setTimeout(() => {
                if (current === generation) void start().catch(() => undefined)
              }, 1000)
            }
          }
          failed(new Error('GUI 중계 연결이 닫혔습니다.'))
          return
        }
        if (current !== generation) return
        try {
          if (event.type === 'open') {
            send(subscribeId, 'subscribe', {})
            return
          }
          if (!event.data) return
          const message = JSON.parse(event.data) as RelayMessage
          if (message.type === 'res' && message.req_id === subscribeId) {
            if (message.status !== 'applied' || !message.session) throw new Error('GUI 중계 구독 실패')
            session = message.session
            send(registerId, 'gui/relay-register', {})
          } else if (message.type === 'res' && message.req_id === registerId) {
            if (message.status !== 'applied' || message.session !== session) throw new Error('GUI 중계 등록 실패')
            listening = true
            registered()
          } else if (message.type === 'gui_req' && listening) {
            void relay(message)
          }
        } catch (error) {
          failed(error)
          local.close()
        }
      })
      connection = local
      try { await ready } catch (error) { local.close(); throw error }
      finally { clearTimeout(timer) }
    })().finally(() => { startup = undefined })
    return startup
  }
  return { start, stop, get listening() { return listening } }
}
