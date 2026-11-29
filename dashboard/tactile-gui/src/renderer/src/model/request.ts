// GUI → core request boundary (docs/architecture/코어-인터페이스.md 4절).
// accepted/applied/rejected/timeout/unknown follow the core result states; 'sent' is the GUI's own observation.

import type { Shown } from './status'

import type { Req, Res, ResStatus } from '../contracts/protocol'
export type { Req, Res, ResStatus } from '../contracts/protocol'

export interface Tracked {
  req: Req
  status: ResStatus | 'sent'
  detail: string
}

const RES_STATUS: Record<Tracked['status'], Shown> = {
  sent: { symbol: '…', text: '전송됨 / 결과 대기', tone: 'muted' },
  accepted: { symbol: '…', text: '접수 / 처리 대기', tone: 'warn' },
  applied: { symbol: '✓', text: '정상 응답 확인 (목표 도달은 별도)', tone: 'ok' },
  rejected: { symbol: '✕', text: '거절', tone: 'alert' },
  timeout: { symbol: '⏱', text: '응답 대기 시간 초과 (실패 확정 아님)', tone: 'warn' },
  unknown: { symbol: '?', text: '결과 미확인', tone: 'warn' }
}

const SETTLED = new Set<Tracked['status']>(['applied', 'rejected'])
const RESULT_STATES = new Set<string>(['accepted', 'applied', 'rejected', 'timeout', 'unknown'])

export interface RequestBoundary {
  request(kind: string, body: Record<string, unknown>): Req
  /** Returns false for results of another core session, unknown requests or invalid states. */
  receive(res: Res): boolean
  get(reqId: string): Tracked | null
  pending(): boolean
  last(): Tracked | null
}

export function createRequestBoundary(options: {
  /** A function when the session is learned after start (the WebSocket core gets it from the gateway). */
  session: string | (() => string)
  send: (req: Req) => void
  makeId?: () => string
}): RequestBoundary {
  const { send, makeId = () => crypto.randomUUID() } = options
  const current = typeof options.session === 'function' ? options.session : () => options.session as string
  const requests = new Map<string, Tracked>()
  let latest: string | null = null

  return {
    request(kind, body) {
      const req: Req = { type: 'req', req_id: makeId(), session: current(), kind, body }
      requests.set(req.req_id, { req, status: 'sent', detail: '' })
      latest = req.req_id
      send(req)
      return req
    },
    receive(res) {
      if (res.type !== 'res' || res.session !== current() || !RESULT_STATES.has(res.status)) return false
      const entry = requests.get(res.req_id)
      if (!entry) return false
      entry.status = res.status
      entry.detail = res.detail ?? ''
      return true
    },
    get: (reqId) => requests.get(reqId) ?? null,
    pending: () => [...requests.values()].some((entry) => !SETTLED.has(entry.status)),
    last: () => (latest ? (requests.get(latest) ?? null) : null)
  }
}

export function describeResult(entry: Tracked | null): Shown {
  if (!entry) return { symbol: '—', text: '보낸 요청 없음', tone: 'muted' }
  const shown = RES_STATUS[entry.status]
  const action = entry.req.body['action'] === 'release' ? '놓기' : '파지'
  return { ...shown, text: `${action}: ${shown.text}${entry.detail ? ` · ${entry.detail}` : ''}` }
}

/** Development stand-in for the core until -40: replies accepted, then applied. */
export function createMockHandler(deliver: (res: Res) => void, delayMs = 600): (req: Req) => void {
  return (req) => {
    const reply = (status: ResStatus, detail: string): void =>
      deliver({ type: 'res', req_id: req.req_id, session: req.session, status, detail })
    setTimeout(() => reply('accepted', '모의 접수'), 0)
    setTimeout(() => reply('applied', '모의 응답'), delayMs)
  }
}
