import { afterEach, describe, expect, it, vi } from 'vitest'
import type { CoreClient, Incoming, Req, Res } from '../contracts/protocol'
import { createApplicationClient } from './client'

class Transport implements CoreClient {
  mock = false
  session = 's1'
  state: 'open' | 'ready' | 'closed' = 'ready'
  listeners = new Set<(message: Incoming) => void>()
  sent: Req[] = []
  send = (req: Req): void => { this.sent.push(req) }
  subscribe(listener: (message: Incoming) => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }
  deliver(message: Incoming): void { this.listeners.forEach((listener) => listener(message)) }
  dispose(): void { this.listeners.clear() }
}
afterEach(() => vi.useRealTimers())

const frame = (session = 's1'): Incoming => ({
  type: 'msg', topic: 'sensor/frame', source: 'sensor:one', session,
  payload: { channels: [{ channel_id: 0, dx: 1, dy: 0 }] }
})

describe('application client', () => {
  it('registers before sending, handling synchronous accepted and applied mock results', () => {
    const transport = new Transport()
    transport.send = (req) => {
      for (const status of ['accepted', 'applied'] as const)
        transport.deliver({ type: 'res', req_id: req.req_id, session: req.session, status })
    }
    const client = createApplicationClient(transport)
    const result = vi.fn()
    client.request('device/connect', {}, result)
    expect(result.mock.calls.map(([res]) => res.status)).toEqual(['accepted', 'applied'])
    expect(client.getState()).toMatchObject({ pending: 0, lastRequest: { status: 'applied' } })
    client.dispose()
  })

  it('separates sensor events from feature snapshots and replays the latest state to a new observer', () => {
    const transport = new Transport()
    const client = createApplicationClient(transport)
    transport.deliver(frame())
    const stateMessage: Incoming = { type: 'msg', topic: 'app/state', source: 'core', session: 's1', payload: { devices: [] } }
    transport.deliver(stateMessage)
    expect(client.getState().messages.size).toBe(1)
    const messages: Incoming[] = []
    client.subscribe((message) => messages.push(message), true)
    expect(messages).toEqual([{ type: 'core', state: 'ready', session: 's1' }, frame(), stateMessage])
    client.dispose()
  })

  it('preserves multiple tip results from one detector source using the gateway snapshot key', () => {
    const transport = new Transport()
    const client = createApplicationClient(transport)
    for (const tip of ['board/left', 'board/right'])
      transport.deliver({ type: 'msg', topic: 'detect/result', source: 'detect:board', session: 's1', payload: { tip, state: 'stable' } })
    expect([...client.getState().messages.values()].map((message) => (message.payload as Record<string, unknown>).tip)).toEqual(['board/left', 'board/right'])
    client.dispose()
  })

  it('marks outstanding requests unknown on disconnect and does not send them after reconnect', () => {
    const transport = new Transport()
    const client = createApplicationClient(transport)
    const result = vi.fn()
    const req = client.request('control/request', { action: 'grip' }, result)
    transport.deliver({ type: 'core', state: 'closed', session: '' })
    expect(result).toHaveBeenCalledWith(expect.objectContaining({ status: 'unknown' }))
    expect(client.getState().pending).toBe(0)
    transport.deliver({ type: 'core', state: 'open', session: '' })
    client.request('device/ports', {}, result)
    expect(result).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'rejected' }))
    transport.deliver({ type: 'core', state: 'ready', session: 's2' })
    transport.deliver({ type: 'res', req_id: req.req_id, session: 's1', status: 'applied' })
    expect(transport.sent).toHaveLength(1)
    expect(result.mock.calls).toHaveLength(2)
    client.dispose()
  })

  it('discards old-session samples and clears the previous feature snapshot on a new session', () => {
    const transport = new Transport()
    const client = createApplicationClient(transport)
    const messages: Incoming[] = []
    client.subscribe((message) => messages.push(message))
    transport.deliver({ type: 'msg', topic: 'record/state', source: 'core', session: 's1', payload: { state: 'recording' } })
    transport.deliver({ type: 'core', state: 'ready', session: 's2' })
    expect(client.getState().messages.size).toBe(0)
    transport.deliver(frame('s1'))
    transport.deliver(frame('s2'))
    expect(messages.filter((message) => message.type === 'msg' && message.topic === 'sensor/frame')).toEqual([frame('s2')])
    client.dispose()
  })

  it('ignores unrelated and wrong-session replies without completing a request', () => {
    const transport = new Transport()
    const client = createApplicationClient(transport)
    const result = vi.fn()
    const req = client.request('device/ports', {}, result)
    transport.deliver({ type: 'res', req_id: 'unrelated', session: 's1', status: 'applied' })
    transport.deliver({ type: 'res', req_id: req.req_id, session: 'old', status: 'applied' })
    expect(result).not.toHaveBeenCalled()
    expect(client.getState().pending).toBe(1)
    client.dispose()
  })

  it('allows a late same-id result after timeout without claiming timeout means command failure', () => {
    vi.useFakeTimers()
    const transport = new Transport()
    const client = createApplicationClient(transport, { requestTimeoutMs: 50 })
    const results: Res[] = []
    const req = client.request('record/request', { action: 'start' }, (res) => results.push(res))
    vi.advanceTimersByTime(50)
    expect(results).toMatchObject([{ status: 'timeout', detail: '응답 대기 시간 초과 / 실제 적용 여부 미확인' }])
    expect(client.getState().pending).toBe(0)
    transport.deliver({ type: 'res', req_id: req.req_id, session: 's1', status: 'applied' })
    expect(results).toHaveLength(2)
    expect(results[1].status).toBe('applied')
    client.dispose()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('bounds timed-out callback history separately from active requests', () => {
    vi.useFakeTimers()
    const transport = new Transport()
    const client = createApplicationClient(transport, { requestTimeoutMs: 10, lateResultRetentionMs: 30, maxPending: 1, maxTracked: 1 })
    const first = vi.fn(), second = vi.fn()
    const req = client.request('first', {}, first)
    vi.advanceTimersByTime(10)
    expect(client.getState().pending).toBe(0)
    client.request('second', {}, second)
    transport.deliver({ type: 'res', req_id: req.req_id, session: 's1', status: 'applied' })
    expect(first).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(40)
    expect(vi.getTimerCount()).toBe(0)
    expect(second).toHaveBeenCalledWith(expect.objectContaining({ status: 'timeout' }))
    client.dispose()
  })
  it('waits up to 60 seconds only for equipment recovery while preserving the default request timeout', () => {
    vi.useFakeTimers()
    const transport = new Transport()
    const client = createApplicationClient(transport)
    const recovery = vi.fn(), status = vi.fn()
    const req = client.request('control/recovery', { action: 'start' }, recovery)
    client.request('control/recovery', { action: 'status' }, status)
    transport.deliver({ type: 'res', req_id: req.req_id, session: 's1', status: 'accepted', result: { state: 'running' } })
    vi.advanceTimersByTime(45000)
    expect(status).toHaveBeenCalledWith(expect.objectContaining({ status: 'timeout' }))
    expect(recovery.mock.calls.map(([res]) => res.status)).toEqual(['accepted'])
    transport.deliver({ type: 'res', req_id: req.req_id, session: 's1', status: 'applied', result: { state: 'succeeded' } })
    expect(recovery).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'applied' }))
    client.dispose()
  })

  it('rejects excess requests and clears callbacks, listeners and timers on dispose', () => {
    vi.useFakeTimers()
    const transport = new Transport()
    const client = createApplicationClient(transport, { maxPending: 1 })
    const result = vi.fn()
    client.request('one', {}, result)
    client.request('two', {}, result)
    expect(transport.sent).toHaveLength(1)
    expect(result).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'rejected' }))
    client.dispose()
    expect(result).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'unknown' }))
    expect(transport.listeners.size).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
    expect(client.getState().connection).toBe('closed')
  })
})
