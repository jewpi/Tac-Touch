export const FULLSCREEN_TIMEOUT_MS = 8_000

export interface WindowFullscreenState {
  active: boolean
  revision: number
}

export type WindowFullscreenResult =
  | { ok: true; state: WindowFullscreenState }
  | { ok: false; reason: 'busy' | 'timeout' | 'unavailable' }
