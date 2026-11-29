import { afterEach, describe, expect, it, vi } from 'vitest'
import { createRequestBoundary } from '../model/request'
import type { Incoming } from '../contracts/protocol'
import { createWsCore } from './wsCore'

// Stand-in for the browser WebSocket: the test plays the gateway.
class FakeSocket {
  static OPEN = 1
  static all: FakeSocket[] = []
  readyState = 0
  sent: Record<string, unknown>[] = []
  onopen?: () => void
  onmessage?: (event: { data: string }) => void
  onclose?: () => void
  constructor(readonly url: string) {
    FakeSocket.all.push(this)
  }
  send(text: string): void {
    this.sent.push(JSON.parse(text))
  }
  close(): void {
    this.readyState = 3
    this.onclose?.()
  }
  open(): void {
    this.readyState = 1
    this.onopen?.()
  }
  deliver(msg: object): void {
    this.onmessage?.({ data: JSON.stringify(msg) })
  }
}

const start = (): { core: ReturnType<typeof createWsCore>; got: Incoming[]; ws: FakeSocket } => {
  FakeSocket.all = []
  const core = createWsCore('ws://test', FakeSocket as unknown as typeof WebSocket)
  const got: Incoming[] = []
  core.subscribe((msg) => got.push(msg))
  return { core, got, ws: FakeSocket.all[0] }
}

afterEach(() => vi.useRealTimers())

describe('WebSocket core client', () => {
  it('subscribes on open and takes the session from the gateway', () => {
    const { core, got, ws } = start()
    ws.open()
    expect(ws.sent[0]).toMatchObject({ type: 'req', kind: 'subscribe', session: '' })
    expect(got).toEqual([{ type: 'core', state: 'open', session: '' }])
    ws.deliver({ type: 'res', req_id: ws.sent[0].req_id, session: 's1', status: 'applied', detail: '현재 상태를 보냄' })
    expect(core.session).toBe('s1')
  })

  it('buffers current-state snapshots until the subscribe session is confirmed', () => {
    const { got, ws } = start()
    ws.open()
    const frame = { type: 'msg', topic: 'sensor/frame', source: 'sensor:mcu0', session: 's1', payload: { channels: [{ channel_id: 0, dx: 1, dy: -2 }] } }
    const detect = { type: 'msg', topic: 'detect/result', source: 'detect', session: 's1', payload: {} }
    ws.deliver(frame)
    ws.deliver(detect)
    ws.deliver({ type: 'msg', topic: 'unregistered/topic', source: 'core', session: 's1', payload: {} })
    ws.deliver({ type: 'res', req_id: null, session: 's1', status: 'rejected' })
    expect(got).toHaveLength(1)
    ws.deliver({ type: 'res', req_id: ws.sent[0].req_id, session: 's1', status: 'applied' })
    expect(got.slice(1)).toEqual([{ type: 'core', state: 'ready', session: 's1' }, frame, detect])
  })

  it('marks feedback handshake caches locally and ignores the peer snapshot flag', () => {
    const { core, got, ws } = start()
    ws.open()
    const feedback = { type: 'msg', topic: 'robot/state', source: 'robot:nova2', session: 's1', payload: {} }
    ws.deliver({ ...feedback, snapshot: false })
    ws.deliver({ type: 'res', req_id: ws.sent[0].req_id, session: 's1', status: 'applied' })
    expect(got.at(-1)).toMatchObject({ ...feedback, snapshot: true })
    ws.deliver({ ...feedback, snapshot: true })
    expect(got.at(-1)).toMatchObject({ ...feedback, snapshot: false })
    core.dispose()
  })

  it('never lets another session or an old socket change the subscribed session', () => {
    vi.useFakeTimers()
    const { core, got, ws } = start()
    ws.open()
    ws.deliver({ type: 'res', req_id: ws.sent[0].req_id, session: 's1', status: 'applied' })
    ws.close()
    vi.advanceTimersByTime(1000)
    const ws2 = FakeSocket.all[1]
    ws2.open()
    ws2.deliver({ type: 'res', req_id: ws2.sent[0].req_id, session: 's2', status: 'applied' })
    const before = got.length
    ws.deliver({ type: 'res', req_id: 'r1', session: 's1', status: 'applied' })
    ws2.deliver({ type: 'msg', topic: 'app/state', source: 'core', session: 's1', payload: {} })
    expect(got).toHaveLength(before)
    expect(core.session).toBe('s2')
    core.dispose()
  })

  it('stamps the learned session so the request boundary accepts the reply', () => {
    const { core, ws } = start()
    ws.open()
    ws.deliver({ type: 'res', req_id: ws.sent[0].req_id, session: 's1', status: 'applied' })
    const boundary = createRequestBoundary({ session: () => core.session, send: (req) => core.send(req), makeId: () => 'r1' })
    boundary.request('device/ports', {})
    expect(ws.sent[1]).toMatchObject({ req_id: 'r1', session: 's1', kind: 'device/ports' })
    expect(boundary.receive({ type: 'res', req_id: 'r1', session: 's1', status: 'applied' })).toBe(true)
  })

  it('rejects a request at once while not connected', () => {
    const { core, got } = start()
    core.send({ type: 'req', req_id: 'r1', session: '', kind: 'device/ports', body: {} })
    expect(got).toEqual([{ type: 'res', req_id: 'r1', session: '', status: 'rejected', detail: '코어에 연결되지 않음' }])
  })

  it('after a reconnect, rejects requests until the new subscribe is applied, and never sends the old session (!93 리뷰)', () => {
    vi.useFakeTimers()
    const { core, got, ws } = start()
    ws.open()
    ws.deliver({ type: 'res', req_id: ws.sent[0].req_id, session: 's1', status: 'applied' })
    ws.close()
    vi.advanceTimersByTime(1000)
    const ws2 = FakeSocket.all[1]
    ws2.open()
    core.send({ type: 'req', req_id: 'r1', session: '', kind: 'device/ports', body: {} })
    expect(ws2.sent).toHaveLength(1) // subscribe only
    expect(got.at(-1)).toMatchObject({ type: 'res', req_id: 'r1', status: 'rejected' })
    ws2.deliver({ type: 'res', req_id: ws2.sent[0].req_id, session: 's2', status: 'applied' })
    core.send({ type: 'req', req_id: 'r2', session: '', kind: 'device/ports', body: {} })
    expect(ws2.sent[1]).toMatchObject({ req_id: 'r2', session: 's2' })
    core.dispose()
  })

  it('reports a closed link and reconnects until disposed', () => {
    vi.useFakeTimers()
    const { core, got, ws } = start()
    ws.open()
    ws.close()
    expect(got.at(-1)).toEqual({ type: 'core', state: 'closed', session: '' })
    vi.advanceTimersByTime(1000)
    expect(FakeSocket.all).toHaveLength(2)
    core.dispose()
    vi.advanceTimersByTime(5000)
    expect(FakeSocket.all).toHaveLength(2)
  })
})

describe('authenticated application connection', () => {
  it('authenticates before subscribing and never exposes credentials as application events', () => {
    FakeSocket.all = []
    const core = createWsCore('ws://test', FakeSocket as unknown as typeof WebSocket, { token: 'test-only-secret' })
    const got: Incoming[] = []
    core.subscribe((m) => got.push(m))
    const ws = FakeSocket.all[0]
    ws.open()
    expect(ws.sent[0]).toMatchObject({ kind: 'client/hello', body: { client: 'gui', token: 'test-only-secret' } })
    core.send({ type: 'req', req_id: 'early', session: '', kind: 'scenario/request', body: { action: 'start' } })
    expect(ws.sent).toHaveLength(1)
    ws.deliver({ type: 'res', req_id: ws.sent[0].req_id, session: 's1', status: 'applied', result: { caller_id: 'operator', grants: ['observe'] } })
    expect(ws.sent[1]).toMatchObject({ kind: 'subscribe' })
    ws.deliver({ type: 'res', req_id: ws.sent[1].req_id, session: 's1', status: 'applied' })
    expect(core.identity).toEqual({ caller_id: 'operator', grants: ['observe'] })
    ws.deliver({ type: 'msg', topic: 'scenario/event', source: 'scenario:r1', session: 's1', msg_ver: '0.2', context: 'mock', run_id: 'r1', link_gen: null, payload: { name: 'phase_changed' } })
    expect(got.at(-1)).toMatchObject({ topic: 'scenario/event', run_id: 'r1' })
    ws.deliver({ type: 'msg', topic: 'control/recovery', source: 'control', session: 's1', msg_ver: '0.2', context: 'live',
      payload: { state: 'running', phase: 'clear_error' } })
    expect(got.at(-1)).toMatchObject({ topic: 'control/recovery', payload: { phase: 'clear_error' } })
    expect(JSON.stringify(got)).not.toContain('test-only-secret')
    core.dispose()
  })
  it('does not fall back to unauthenticated subscription after an authentication rejection', () => {
    vi.useFakeTimers()
    FakeSocket.all = []
    const core = createWsCore('ws://test', FakeSocket as unknown as typeof WebSocket, { token: 'test-only-secret' })
    const ws = FakeSocket.all[0]
    ws.open()
    ws.deliver({ type: 'res', req_id: ws.sent[0].req_id, session: 's1', status: 'rejected' })
    expect(core.state).toBe('closed')
    expect(ws.sent).toHaveLength(1)
    vi.advanceTimersByTime(1000)
    const next = FakeSocket.all[1]
    next.open()
    expect(next.sent[0]).toMatchObject({ kind: 'client/hello' })
    expect(core.identity).toBeUndefined()
    core.dispose()
  })
})
