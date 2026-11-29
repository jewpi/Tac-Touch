import { FULLSCREEN_TIMEOUT_MS, type WindowFullscreenResult, type WindowFullscreenState } from '../shared/windowFullscreen'

type FullscreenEvent = 'enter-full-screen' | 'leave-full-screen' | 'closed'
interface FullscreenWindow {
  isDestroyed(): boolean
  isFullScreen(): boolean
  setFullScreen(active: boolean): void
  on(event: FullscreenEvent, listener: () => void): void
}

export function createWindowFullscreen(window: FullscreenWindow, publish: (state: WindowFullscreenState) => void) {
  let state = { active: window.isFullScreen(), revision: 0 }
  let pending: { active: boolean; finish: (result: WindowFullscreenResult) => void } | undefined

  const changed = (active: boolean): void => {
    state = { active, revision: state.revision + 1 }
    if (pending?.active === active) pending.finish({ ok: true, state })
    publish(state)
  }
  window.on('enter-full-screen', () => changed(true))
  window.on('leave-full-screen', () => changed(false))
  window.on('closed', () => pending?.finish({ ok: false, reason: 'unavailable' }))

  return async (active: boolean, expiresAt?: number): Promise<WindowFullscreenResult> => {
    if (window.isDestroyed()) return { ok: false, reason: 'unavailable' }
    if (pending) return { ok: false, reason: 'busy' }
    const budget = Math.min(FULLSCREEN_TIMEOUT_MS, expiresAt === undefined ? Infinity : expiresAt - Date.now() - 100)
    if (budget <= 0) return { ok: false, reason: 'timeout' }
    if (state.active === active) return { ok: true, state }
    return new Promise((resolve) => {
      const finish = (result: WindowFullscreenResult): void => {
        if (pending?.finish !== finish) return
        clearTimeout(timer)
        pending = undefined
        resolve(result)
      }
      const timer = setTimeout(() => finish({ ok: false, reason: 'timeout' }), budget)
      pending = { active, finish }
      try { window.setFullScreen(active) }
      catch { finish({ ok: false, reason: 'unavailable' }) }
    })
  }
}
