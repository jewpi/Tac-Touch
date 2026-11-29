import { afterEach, describe, expect, it, vi } from 'vitest'
import type { LocalCoreBridge, LocalCoreEvent } from '../../../shared/coreTransport'
import { createLocalCore } from './localCore'

function fakeBridge() {
  const listeners = new Set<(event: LocalCoreEvent) => void>()
  const bridge: LocalCoreBridge = {
    open: vi.fn(async () => {}), send: vi.fn(async () => {}), close: vi.fn(async () => {}),
    subscribe: (listener) => { listeners.add(listener); return () => { listeners.delete(listener) } }
  }
  const emit = (event: LocalCoreEvent) => listeners.forEach((listener) => listener(event))
  return { bridge, listeners, emit }
}
const identity = { caller_id: 'local-gui', grants: ['observe', 'edit', 'policy', 'drive', 'admin'] }
afterEach(() => vi.useRealTimers())

describe('local renderer core adapter', () => {
  it('subscribes without a token and learns local caller permissions', () => {
    const { bridge, emit, listeners } = fakeBridge(), core = createLocalCore(bridge)
    const id = vi.mocked(bridge.open).mock.calls[0][0]
    emit({ id, type: 'open' })
    const request = JSON.parse(vi.mocked(bridge.send).mock.calls[0][1])
    expect(request.kind).toBe('subscribe')
    expect(request.body).toEqual({})
    emit({ id, type: 'message', data: JSON.stringify({ type: 'res', req_id: request.req_id, session: 'one', status: 'applied', result: identity }) })
    expect(core.state).toBe('ready')
    expect(core.identity).toEqual(identity)
    core.dispose()
    expect(listeners.size).toBe(0)
  })
  it('reconnects with a new ID/session and never resends a prior command', () => {
    vi.useFakeTimers()
    const { bridge, emit } = fakeBridge(), core = createLocalCore(bridge)
    const id = vi.mocked(bridge.open).mock.calls[0][0]
    emit({ id, type: 'open' })
    const subscribe = JSON.parse(vi.mocked(bridge.send).mock.calls[0][1])
    emit({ id, type: 'message', data: JSON.stringify({ type: 'res', req_id: subscribe.req_id, session: 'one', status: 'applied', result: identity }) })
    core.send({ type: 'req', req_id: 'command', session: 'one', kind: 'control/request', body: { action: 'move' } })
    emit({ id, type: 'close', detail: 'stopped' })
    expect(core.state).toBe('closed')
    expect(core.identity).toBeUndefined()
    vi.advanceTimersByTime(1000)
    const next = vi.mocked(bridge.open).mock.calls[1][0]
    expect(next).not.toBe(id)
    emit({ id, type: 'open' })
    expect(core.state).toBe('closed')
    emit({ id: next, type: 'open' })
    const sent = vi.mocked(bridge.send).mock.calls.map(([, text]) => JSON.parse(text))
    expect(sent.map((req) => req.kind)).toEqual(['subscribe', 'control/request', 'subscribe'])
    expect(sent[2].session).toBe('')
    core.dispose()
  })
  it('refuses ready when the local server omits its trusted caller identity', () => {
    const { bridge, emit } = fakeBridge(), core = createLocalCore(bridge)
    const id = vi.mocked(bridge.open).mock.calls[0][0]
    emit({ id, type: 'open' })
    const request = JSON.parse(vi.mocked(bridge.send).mock.calls[0][1])
    emit({ id, type: 'message', data: JSON.stringify({ type: 'res', req_id: request.req_id, session: 'one', status: 'applied', result: {} }) })
    expect(core.state).toBe('closed')
    core.dispose()
  })
})
