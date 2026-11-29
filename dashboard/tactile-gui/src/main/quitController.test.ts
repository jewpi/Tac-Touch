import { describe, expect, it, vi } from 'vitest'
import { createQuitController, type QuitChoice } from './quitController'
import { CleanupIncompleteError } from './managedCore'

describe('close choice lifecycle', () => {
  it('continues collection without stopping, while cancel leaves the app open', async () => {
    for (const choice of ['continue', 'cancel'] as QuitChoice[]) {
      const stop = vi.fn(), quit = vi.fn()
      const controller = createQuitController({ choose: async () => choice, stop, quit, failed: async () => false, incomplete: async () => false })
      await controller.request()
      expect(stop).not.toHaveBeenCalled()
      expect(quit).toHaveBeenCalledTimes(choice === 'continue' ? 1 : 0)
      expect(controller.approved).toBe(choice === 'continue')
    }
  })
  it('coalesces close events and never approves quit before stop succeeds', async () => {
    let finish!: () => void
    const quit = vi.fn(), choose = vi.fn(async (): Promise<QuitChoice> => 'stop')
    const controller = createQuitController({ choose, stop: () => new Promise<void>((resolve) => { finish = resolve }), quit, failed: async () => false, incomplete: async () => false })
    const first = controller.request()
    expect(controller.request()).toBe(first)
    await Promise.resolve()
    expect(controller.approved).toBe(false)
    expect(quit).not.toHaveBeenCalled()
    finish()
    await first
    expect(choose).toHaveBeenCalledTimes(1)
    expect(quit).toHaveBeenCalledTimes(1)
    await controller.request()
    expect(quit).toHaveBeenCalledTimes(1)
  })
  it('reports stop failures and either retries or leaves the app open', async () => {
    for (const retry of [false, true]) {
      const stop = vi.fn().mockRejectedValueOnce(new Error('stop failed')).mockResolvedValue(undefined)
      const quit = vi.fn(), failed = vi.fn(async () => retry)
      const controller = createQuitController({ choose: async () => 'stop', stop, quit, failed, incomplete: async () => false })
      await controller.request()
      expect(failed).toHaveBeenCalledTimes(1)
      expect(stop).toHaveBeenCalledTimes(retry ? 2 : 1)
      expect(quit).toHaveBeenCalledTimes(retry ? 1 : 0)
    }
  })
  it('keeps cleanup failure visible until acknowledged, without offering stop retry or collection continuation', async () => {
    const error = new CleanupIncompleteError()
    const stop = vi.fn().mockRejectedValue(error), quit = vi.fn(), failed = vi.fn()
    const choose = vi.fn(async (): Promise<QuitChoice> => 'stop')
    const incomplete = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true)
    const controller = createQuitController({ choose, stop, quit, failed, incomplete })
    await controller.request()
    expect(controller.approved).toBe(false)
    expect(quit).not.toHaveBeenCalled()
    expect(incomplete).toHaveBeenLastCalledWith(error)
    await controller.request()
    expect(incomplete).toHaveBeenCalledTimes(2)
    expect(choose).toHaveBeenCalledTimes(1)
    expect(stop).toHaveBeenCalledTimes(1)
    expect(failed).not.toHaveBeenCalled()
    expect(controller.approved).toBe(true)
    expect(quit).toHaveBeenCalledTimes(1)
  })
  it('retains cleanup failure if its acknowledgement dialog fails to open', async () => {
    const stop = vi.fn().mockRejectedValue(new CleanupIncompleteError()), quit = vi.fn()
    const incomplete = vi.fn().mockRejectedValueOnce(new Error('dialog failed')).mockResolvedValueOnce(false)
    const controller = createQuitController({ choose: async () => 'stop', stop, quit, failed: async () => false, incomplete })
    await expect(controller.request()).rejects.toThrow('dialog failed')
    await controller.request()
    expect(incomplete).toHaveBeenCalledTimes(2)
    expect(stop).toHaveBeenCalledTimes(1)
    expect(quit).not.toHaveBeenCalled()
  })
})
