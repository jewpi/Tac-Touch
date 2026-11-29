import { useEffect, useState } from 'react'

export type Theme = 'light' | 'dark'

const STORAGE_KEY = 'tactile-gui.theme'

/** Saved choice, else the OS setting. Storage can be unavailable (blocked or private); then the OS setting wins. */
export function initialTheme(): Theme {
  try {
    const saved = localStorage.getItem(STORAGE_KEY)
    if (saved === 'light' || saved === 'dark') return saved
  } catch {
    // fall through to the OS setting
  }
  return window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
}

/**
 * 라이트·다크 모드: sets data-theme on <html> (styles.css swaps the color tokens) and the native title bar, and keeps
 * the user's choice across launches.
 */
export function useTheme(): [Theme, (theme: Theme) => void] {
  const [theme, setTheme] = useState<Theme>(initialTheme)
  useEffect(() => {
    document.documentElement.dataset.theme = theme
    window.desktop?.setTheme?.(theme)
  }, [theme])
  const choose = (next: Theme): void => {
    setTheme(next)
    try {
      localStorage.setItem(STORAGE_KEY, next)
    } catch {
      // the choice still applies for this session
    }
  }
  return [theme, choose]
}
