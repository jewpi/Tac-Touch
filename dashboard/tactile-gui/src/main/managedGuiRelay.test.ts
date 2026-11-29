import { expect, it, vi } from 'vitest'
import type { LocalCoreEvent } from '../shared/coreTransport'
import { createManagedGuiRelay } from './managedGuiRelay'
import { connectAuthenticatedLocalCore } from './localCore'

vi.mock('./localCore', () => ({ connectAuthenticatedLocalCore: vi.fn() }))

it('relays a registered GUI command and re-registers after Core disconnects without replay', async () => {
  vi.useFakeTimers()
  try {
    const sockets: { disconnect: () => void; message: (value: unknown) => void; requests: Record<string, unknown>[] }[] = []
    vi.mocked(connectAuthenticatedLocalCore).mockImplementation((_path, _token, id, emit) => {
      const requests: Record<string, unknown>[] = []
      const sendEvent = (event: Omit<LocalCoreEvent, 'id'>): void => emit({ id, ...event })
      const message = (value: unknown): void => sendEvent({ type: 'message', data: JSON.stringify(value) })
      const disconnect = (): void => sendEvent({ type: 'close' })
      sockets.push({ disconnect, message, requests })
      void Promise.resolve().then(() => sendEvent({ type: 'open' }))
      return {
        close: disconnect,
        send(data) {
          const request = JSON.parse(String(data))
          requests.push(request)
          void Promise.resolve().then(() => message({ type: 'res', req_id: request.req_id, status: 'applied', session: 'core' }))
        }
      }
    })
    const config = { path: '/test.sock', token: 'test-gui-token' }
    const invalidate = vi.fn()
    const dispatch = vi.fn(async () => ({ active: true }))
    const relay = createManagedGuiRelay(async () => config, dispatch, invalidate)
    await relay.start()
    expect(relay.listening).toBe(true)
    expect(sockets[0].requests.map(({ kind }) => kind)).toEqual(['subscribe', 'gui/relay-register'])

    const expiresAt = Date.now() + 20_000
    sockets[0].message({ type: 'gui_req', session: 'other', relay_id: 'ignored', command: { kind: 'get_gui_context' }, expires_at_ms: expiresAt })
    sockets[0].message({ type: 'gui_req', session: 'core', relay_id: 'ok', command: { kind: 'get_gui_context' }, expires_at_ms: expiresAt })
    await vi.advanceTimersByTimeAsync(0)
    expect(dispatch).toHaveBeenCalledExactlyOnceWith({ kind: 'get_gui_context' }, expiresAt)
    expect(sockets[0].requests.at(-1)).toMatchObject({
      kind: 'gui/relay-reply', session: 'core', body: { relay_id: 'ok', ok: true, result: { active: true } }
    })

    sockets[0].disconnect()
    expect(invalidate).toHaveBeenCalledExactlyOnceWith(config)
    await vi.advanceTimersByTimeAsync(1000)
    expect(relay.listening).toBe(true)
    expect(sockets[1].requests.map(({ kind }) => kind)).toEqual(['subscribe', 'gui/relay-register'])
    expect(dispatch).toHaveBeenCalledOnce()

    await relay.stop()
    await vi.advanceTimersByTimeAsync(1000)
    expect(relay.listening).toBe(false)
    expect(sockets).toHaveLength(2)
  } finally {
    vi.useRealTimers()
  }
})
