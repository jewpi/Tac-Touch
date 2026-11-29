import { useCallback, useEffect, useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import { GuiMcpError, guiMcpErrorInfo } from '../../../shared/mcpGuiError.mjs'
import { FULLSCREEN_TIMEOUT_MS, type WindowFullscreenState } from '../../../shared/windowFullscreen'

const unknown = () => new GuiMcpError('OUTCOME_UNKNOWN', '전체 화면 전환을 확인하지 못했습니다.')

async function changeBrowserFullscreen(active: boolean, expiresAt?: number): Promise<void> {
  const budget = Math.min(FULLSCREEN_TIMEOUT_MS, expiresAt === undefined ? Infinity : expiresAt - Date.now() - 100)
  if (budget <= 0) throw unknown()
  if (Boolean(document.fullscreenElement) === active) return
  const changed = active ? document.documentElement.requestFullscreen() : document.exitFullscreen()
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([changed, new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(unknown()), budget) })])
  } finally {
    clearTimeout(timer)
  }
  if (Boolean(document.fullscreenElement) !== active) throw unknown()
}

export function useExhibitFullscreen() {
  const [active, setActive] = useState(false)
  const [changing, setChanging] = useState(false)
  const transition = useRef(false)
  const requested = useRef(false)
  const latest = useRef<WindowFullscreenState | null>(null)

  useEffect(() => {
    const update = (full: boolean): void => {
      if (!full) {
        if (!transition.current) requested.current = false
        setActive(false)
      } else if (requested.current) setActive(true)
    }
    if (window.desktop) return window.desktop.onWindowFullscreenChanged((state) => {
      if (latest.current && state.revision < latest.current.revision) return
      latest.current = state
      update(state.active)
    })
    const changed = () => update(Boolean(document.fullscreenElement))
    document.addEventListener('fullscreenchange', changed)
    return () => document.removeEventListener('fullscreenchange', changed)
  }, [])

  const change = useCallback(async (next: boolean, expiresAt?: number): Promise<void> => {
    if (transition.current) throw new GuiMcpError('GUI_BUSY', '전체 화면을 전환하고 있습니다.')
    transition.current = true
    setChanging(true)
    const previous = requested.current
    requested.current = next
    let confirmed = false
    try {
      if (window.desktop) {
        const result = await window.desktop.setWindowFullscreen(next, expiresAt).catch(() => { throw unknown() })
        if (!result.ok) {
          if (result.reason === 'busy') throw new GuiMcpError('GUI_BUSY', '전체 화면을 전환하고 있습니다.')
          if (result.reason === 'unavailable') throw new GuiMcpError('GUI_NOT_READY', '앱 창에서 전체 화면을 전환할 수 없습니다.')
          throw unknown()
        }
        if (!latest.current || latest.current.revision <= result.state.revision) latest.current = result.state
        if (latest.current.active !== next) {
          requested.current = false
          flushSync(() => setActive(false))
          throw unknown()
        }
      } else {
        await changeBrowserFullscreen(next, expiresAt)
      }
      confirmed = true
    } catch (error) {
      if (guiMcpErrorInfo(error).code !== 'OUTCOME_UNKNOWN') requested.current = previous
      throw error
    } finally {
      transition.current = false
      if (confirmed) {
        flushSync(() => {
          setActive(next)
          setChanging(false)
        })
      } else {
        setChanging(false)
      }
    }
  }, [])

  const exit = useCallback((expiresAt?: number) => change(false, expiresAt), [change])
  return { active, changing, change, exit, inProgress: () => transition.current }
}
