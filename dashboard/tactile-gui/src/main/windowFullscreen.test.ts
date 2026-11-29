import { EventEmitter } from 'node:events'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createWindowFullscreen } from './windowFullscreen'

class NativeWindow extends EventEmitter {
  active = false
  destroyed = false
  setFullScreen = vi.fn((_active: boolean): void => {})
  isFullScreen = (): boolean => this.active
  isDestroyed = (): boolean => this.destroyed

  finish(active: boolean): void {
    this.active = active
    this.emit(active ? 'enter-full-screen' : 'leave-full-screen')
  }
}

afterEach(() => { vi.useRealTimers() })

describe('native fullscreen transitions', () => {
  it('waits for the native event in both directions and rejects overlapping changes', async () => {
    const window = new NativeWindow()
    const publish = vi.fn()
    const change = createWindowFullscreen(window, publish)
    const opened = vi.fn()
    const opening = change(true).then(opened)
    expect(window.setFullScreen).toHaveBeenCalledWith(true)
    await expect(change(false)).resolves.toEqual({ ok: false, reason: 'busy' })
    expect(opened).not.toHaveBeenCalled()
    window.finish(true)
    await opening
    expect(opened).toHaveBeenCalledWith({ ok: true, state: { active: true, revision: 1 } })
    await expect(change(true)).resolves.toEqual({ ok: true, state: { active: true, revision: 1 } })
    expect(window.setFullScreen).toHaveBeenCalledTimes(1)

    const closed = vi.fn()
    const closing = change(false).then(closed)
    expect(window.setFullScreen).toHaveBeenLastCalledWith(false)
    expect(closed).not.toHaveBeenCalled()
    window.finish(false)
    await closing
    expect(closed).toHaveBeenCalledWith({ ok: true, state: { active: false, revision: 2 } })
    expect(publish.mock.calls).toEqual([[{ active: true, revision: 1 }], [{ active: false, revision: 2 }]])
  })

  it('returns a timeout before the relay deadline and still publishes a late native change', async () => {
    vi.useFakeTimers()
    const window = new NativeWindow()
    const publish = vi.fn()
    const change = createWindowFullscreen(window, publish)
    const opening = change(true, Date.now() + 450)
    await vi.advanceTimersByTimeAsync(350)
    await expect(opening).resolves.toEqual({ ok: false, reason: 'timeout' })
    expect(publish).not.toHaveBeenCalled()
    window.finish(true)
    expect(publish).toHaveBeenCalledWith({ active: true, revision: 1 })
    const closing = change(false)
    window.finish(false)
    await expect(closing).resolves.toEqual({ ok: true, state: { active: false, revision: 2 } })
  })

  it('does not dispatch an expired transition and abandons a pending transition on window close', async () => {
    const window = new NativeWindow()
    const change = createWindowFullscreen(window, vi.fn())
    await expect(change(true, Date.now() - 1)).resolves.toEqual({ ok: false, reason: 'timeout' })
    expect(window.setFullScreen).not.toHaveBeenCalled()
    const opening = change(true)
    window.destroyed = true
    window.emit('closed')
    await expect(opening).resolves.toEqual({ ok: false, reason: 'unavailable' })
    await expect(change(false)).resolves.toEqual({ ok: false, reason: 'unavailable' })
  })
})
