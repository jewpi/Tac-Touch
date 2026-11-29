import { isSensorMessage, messageKey, RESPONSE_STATUSES, type CallerIdentity, type ApplicationMessage, type ConnectionState, type CoreClient, type Incoming, type Req, type Res } from '../contracts/protocol'

export type ApplicationCall = (kind: string, body: Record<string, unknown>, onResult?: (result: Res) => void) => void
export interface ApplicationRequest {
  req: Req
  status: Res['status'] | 'sent'
  detail?: string
  result?: unknown
}
export interface ApplicationState {
  connection: ConnectionState
  session: string
  identity?: CallerIdentity
  connectionDetail?: string
  /** Latest server-owned feature state; sensor samples are delivered separately to sensor views. */
  messages: ReadonlyMap<string, ApplicationMessage>
  pending: number
  lastRequest: ApplicationRequest | null
}
export interface ApplicationClient {
  readonly mock: boolean
  request(kind: string, body: Record<string, unknown>, onResult?: (result: Res) => void): Req
  subscribe(listener: (message: Incoming) => void, replay?: boolean): () => void
  subscribeState(listener: () => void): () => void
  getState(): ApplicationState
  dispose(): void
}

/** Shared application client; lifecycle and request handling are independent of React and Electron. */
export function createApplicationClient(
  transport: CoreClient & { dispose(): void },
  options: { requestTimeoutMs?: number; lateResultRetentionMs?: number; maxPending?: number; maxTracked?: number; makeId?: () => string } = {}
): ApplicationClient {
  const { requestTimeoutMs = 15000, lateResultRetentionMs = 60000, maxPending = 256, maxTracked = 512, makeId = () => crypto.randomUUID() } = options
  const listeners = new Set<(message: Incoming) => void>()
  const stateListeners = new Set<() => void>()
  const latest = new Map<string, ApplicationMessage>()
  const pending = new Map<string, { req: Req; callback?: (result: Res) => void; waiting: boolean; timer: ReturnType<typeof setTimeout> }>()
  let disposed = false
  let state: ApplicationState = {
    connection: transport.state ?? (transport.mock ? 'ready' : 'closed'),
    session: transport.session, identity: transport.identity, messages: new Map(), pending: 0, lastRequest: null
  }
  const waitingCount = (): number => [...pending.values()].filter((entry) => entry.waiting).length
  const changed = (patch: Partial<ApplicationState>): void => {
    state = { ...state, ...patch, pending: waitingCount() }
    stateListeners.forEach((listener) => listener())
  }
  const emit = (message: Incoming): void => listeners.forEach((listener) => listener(message))
  const finish = (response: Res): boolean => {
    const entry = pending.get(response.req_id)
    if (!entry || response.session !== entry.req.session || !RESPONSE_STATUSES.has(response.status)) return false
    if (response.status === 'applied' || response.status === 'rejected') {
      clearTimeout(entry.timer)
      pending.delete(response.req_id)
    } else if ((response.status === 'timeout' || response.status === 'unknown') && entry.waiting) {
      entry.waiting = false
      clearTimeout(entry.timer)
      entry.timer = setTimeout(() => { pending.delete(response.req_id) }, lateResultRetentionMs)
    }
    changed({ lastRequest: { req: entry.req, status: response.status, detail: response.detail, result: response.result } })
    entry.callback?.(response)
    emit(response)
    return true
  }
  const abandon = (detail: string): void => {
    for (const { req } of [...pending.values()]) {
      finish({ type: 'res', req_id: req.req_id, session: req.session, status: 'unknown', detail })
      const entry = pending.get(req.req_id)
      if (entry) clearTimeout(entry.timer)
      pending.delete(req.req_id)
    }
    changed({})
  }
  const receive = (message: Incoming): void => {
    if (disposed) return
    if (message.type === 'core') {
      const session = message.session ?? transport.session
      if (message.state !== 'ready' || session !== state.session) {
        latest.clear()
        changed({ connection: message.state, session, identity: message.identity, connectionDetail: message.detail, messages: new Map() })
        abandon('코어 연결이 변경되어 요청 결과를 확인할 수 없음')
      } else changed({ connection: message.state, session, identity: message.identity, connectionDetail: message.detail })
      emit(message)
      return
    }
    if (message.type === 'res') { finish(message); return }
    if (state.connection !== 'ready' || (!transport.mock && message.session !== state.session)) return
    const key = messageKey(message)
    latest.set(key, message)
    if (!isSensorMessage(message)) changed({ messages: new Map(state.messages).set(key, message) })
    emit(message)
  }
  const off = transport.subscribe(receive)

  return {
    mock: transport.mock,
    getState: () => state,
    request(kind, body, callback) {
      const req: Req = { type: 'req', req_id: makeId(), session: state.session, kind, body }
      // Retain timed-out results briefly for late same-id completion, with a separate history cap.
      if (pending.size >= maxTracked) {
        const expired = [...pending].find(([, entry]) => !entry.waiting)
        if (expired) { clearTimeout(expired[1].timer); pending.delete(expired[0]) }
      }
      if (disposed || state.connection !== 'ready' || waitingCount() >= maxPending || pending.size >= maxTracked) {
        const result: Res = {
          type: 'res', req_id: req.req_id, session: req.session, status: 'rejected',
          detail: disposed ? '앱 연결이 종료됨' : state.connection !== 'ready' ? '코어 동기화가 완료되지 않음' : '대기 중인 요청이 너무 많음'
        }
        changed({ lastRequest: { req, status: result.status, detail: result.detail } })
        callback?.(result)
        emit(result)
        return req
      }
      // Register before send: mock transports and local adapters may reply synchronously.
      const timeoutMs = kind === 'control/recovery' && body.action === 'start' ? 60000 : requestTimeoutMs
      const timer = setTimeout(() => finish({
        type: 'res', req_id: req.req_id, session: req.session, status: 'timeout',
        detail: '응답 대기 시간 초과 / 실제 적용 여부 미확인'
      }), timeoutMs)
      pending.set(req.req_id, { req, callback, waiting: true, timer })
      changed({ lastRequest: { req, status: 'sent' } })
      try { transport.send(req) } catch {
        finish({ type: 'res', req_id: req.req_id, session: req.session, status: 'unknown', detail: '요청 전송 결과를 확인할 수 없음' })
      }
      return req
    },
    subscribe(listener, replay = false) {
      listeners.add(listener)
      if (replay) {
        listener({ type: 'core', state: state.connection, session: state.session, ...(state.identity ? { identity: state.identity } : {}) })
        for (const message of latest.values()) listener(message)
      }
      return () => { listeners.delete(listener) }
    },
    subscribeState(listener) {
      stateListeners.add(listener)
      return () => { stateListeners.delete(listener) }
    },
    dispose() {
      if (disposed) return
      disposed = true
      off()
      abandon('앱 연결이 종료되어 요청 결과를 확인할 수 없음')
      transport.dispose()
      latest.clear()
      changed({ connection: 'closed', session: '', messages: new Map() })
      listeners.clear()
      stateListeners.clear()
    }
  }
}
