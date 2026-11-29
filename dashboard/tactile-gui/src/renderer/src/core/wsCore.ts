// WebSocket transport: optional authentication precedes subscription. Credentials stay outside application state.
import { APPLICATION_TOPICS, RESPONSE_STATUSES, messageKey, type CallerIdentity, type ApplicationMessage, type ConnectionState, type CoreClient, type Incoming, type Req, type Res } from '../contracts/protocol'

export const DEFAULT_CORE_URL = 'ws://127.0.0.1:8765'
const RETRY_MS = 1000
const MAX_SNAPSHOT_KEYS = 2048
const object = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

export function createWsCore(url = DEFAULT_CORE_URL, Socket: typeof WebSocket = WebSocket, options: { token?: string; local?: boolean } = {}): CoreClient & { dispose(): void } {
  const listeners = new Set<(msg: Incoming) => void>()
  let session = ''
  let state: ConnectionState = 'closed'
  let subscribeId = ''
  let helloId = ''
  let identity: CallerIdentity | undefined
  let detail: string | undefined
  let handshake: ReturnType<typeof setTimeout> | undefined
  let socket: WebSocket | null = null
  let retry: ReturnType<typeof setTimeout> | undefined
  let disposed = false
  const snapshot = new Map<string, ApplicationMessage>()
  const emit = (msg: Incoming): void => listeners.forEach((listener) => listener(msg))
  const connection = (next: ConnectionState): void => {
    state = next
    emit({ type: 'core', state, session, ...(identity ? { identity } : {}), ...(detail ? { detail } : {}) })
  }

  const open = (): void => {
    if (disposed) return
    const ws = (socket = new Socket(url))
    session = ''
    snapshot.clear()
    identity = undefined
    detail = undefined
    helloId = ''
    subscribeId = ''
    const subscribe = (): void => {
      subscribeId = crypto.randomUUID()
      ws.send(JSON.stringify({ type: 'req', req_id: subscribeId, session: '', kind: 'subscribe', body: {} }))
    }
    ws.onopen = () => {
      if (socket !== ws || disposed) return
      connection('open')
      handshake = setTimeout(() => { if (socket === ws && state !== 'ready') { detail = '코어 인증·동기화 시간 초과'; ws.close() } }, 10000)
      if (options.token) {
        helloId = crypto.randomUUID()
        ws.send(JSON.stringify({ type: 'req', req_id: helloId, session: '', kind: 'client/hello', body: { client: 'gui', token: options.token } }))
      } else subscribe()
    }
    ws.onmessage = (event) => {
      if (socket !== ws || disposed) return
      let msg: unknown
      try { msg = JSON.parse(String(event.data)) } catch { return }
      if (!object(msg)) return
      if (msg.type === 'res') {
        if (typeof msg.req_id !== 'string' || typeof msg.session !== 'string' || !RESPONSE_STATUSES.has(String(msg.status))) return
        if (helloId && msg.req_id === helloId) {
          if (subscribeId) return
          if (msg.status !== 'applied' || !object(msg.result) || typeof msg.result.caller_id !== 'string' ||
            !Array.isArray(msg.result.grants) || !msg.result.grants.every((grant) => typeof grant === 'string')) {
            detail = '코어 인증에 실패했습니다'; ws.close(); return
          }
          identity = { caller_id: msg.result.caller_id, grants: msg.result.grants as string[] }
          subscribe()
          return
        }
        if (subscribeId && msg.req_id === subscribeId) {
          if (state === 'ready') return
          if (msg.status !== 'applied' || !msg.session) {
            snapshot.clear()
            detail = '코어 구독이 거절되었습니다. 연결 자격과 조회 권한을 확인하세요.'
            ws.close()
            return
          }
          if (options.local) {
            if (!object(msg.result) || typeof msg.result.caller_id !== 'string' || !msg.result.caller_id ||
              !Array.isArray(msg.result.grants) || !msg.result.grants.every((grant) => typeof grant === 'string')) {
              detail = '로컬 코어 권한 정보를 확인하지 못했습니다'; ws.close(); return
            }
            identity = { caller_id: msg.result.caller_id, grants: msg.result.grants as string[] }
          }
          clearTimeout(handshake)
          session = msg.session
          connection('ready')
          // The gateway sends current state before its subscribe reply. Expose the new session first,
          // so consumers can discard the previous connection's cache before receiving this snapshot.
          for (const pending of snapshot.values()) if (pending.session === session) emit(pending.topic === 'robot/state' || pending.topic === 'gripper/state' ? { ...pending, snapshot: true } : pending)
          snapshot.clear()
          return
        }
        if (state === 'ready' && msg.session === session) emit(msg as unknown as Res)
        return
      }
      if (msg.type !== 'msg' || !APPLICATION_TOPICS.has(String(msg.topic)) || typeof msg.source !== 'string' ||
        typeof msg.session !== 'string' || !msg.session || !object(msg.payload)) return
      // Snapshot is a local transport marker, never accepted from peer JSON.
      const { snapshot: _remoteSnapshot, ...wire } = msg
      const message = { ...wire, ...(msg.topic === 'robot/state' || msg.topic === 'gripper/state' ? { snapshot: false } : {}) } as unknown as ApplicationMessage
      if (state === 'ready') {
        if (message.session === session) emit(message)
      } else if (state === 'open') {
        snapshot.set(messageKey(message), message)
        if (snapshot.size > MAX_SNAPSHOT_KEYS) ws.close()
      }
    }
    ws.onclose = (event) => {
      if (socket !== ws) return
      if (options.local && event && 'detail' in event && typeof event.detail === 'string') detail = event.detail
      clearTimeout(handshake)
      socket = null
      session = ''
      identity = undefined
      snapshot.clear()
      connection('closed')
      if (!disposed) retry = setTimeout(open, RETRY_MS)
    }
    ws.onerror = () => { if (socket === ws) ws.close() }
  }
  open()

  return {
    get identity() { return identity },
    get session() { return session },
    get state() { return state },
    mock: false,
    send(req: Req) {
      if (socket?.readyState === Socket.OPEN && state === 'ready') {
        socket.send(JSON.stringify({ ...req, session }))
        return
      }
      emit({ type: 'res', req_id: req.req_id, session, status: 'rejected', detail: '코어에 연결되지 않음' })
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    dispose() {
      disposed = true
      clearTimeout(retry)
      clearTimeout(handshake)
      socket?.close()
      snapshot.clear()
      listeners.clear()
    }
  }
}
