// Menus (design plan 4.2): the role=menu popovers share one dismiss rule and one arrow-key rule.

import { useEffect, useRef, type KeyboardEvent, type RefObject } from 'react'

/** Index of the item a key moves to among `count` enabled items from `at` (−1: none focused); undefined for other keys. */
export const menuStep = (key: string, at: number, count: number): number | undefined => {
  if (!count) return undefined
  const to = ({ ArrowDown: at + 1, ArrowUp: at < 0 ? -1 : at - 1, Home: 0, End: -1 } as Record<string, number>)[key]
  return to === undefined ? undefined : (to + count) % count
}

/** ↑/↓ (wrapping), Home/End between the enabled items; the role=menu element's onKeyDown. */
export const menuKeys = (event: KeyboardEvent<HTMLElement>): void => {
  const items = [...event.currentTarget.querySelectorAll<HTMLElement>('[role=menuitem]:not(:disabled)')]
  const to = menuStep(event.key, items.indexOf(document.activeElement as HTMLElement), items.length)
  if (to === undefined) return
  event.preventDefault()
  items[to].focus()
}

/**
 * A menu opened from a button: focus its first enabled item, close on Escape or a press outside it (or outside
 * `owner`, so a press on the opening button is left to that button and closes the menu by toggling).
 */
export function useMenu(ref: RefObject<HTMLElement | null>, onClose: () => void, owner?: string): void {
  // The app re-renders on every sensor frame; keep listeners and focus set up once.
  const close = useRef(onClose)
  close.current = onClose
  useEffect(() => {
    const press = (event: MouseEvent): void => {
      const box = (owner && ref.current?.closest(owner)) || ref.current
      if (!box?.contains(event.target as Node)) close.current()
    }
    const escape = (event: globalThis.KeyboardEvent): void => {
      if (event.key === 'Escape') close.current()
    }
    document.addEventListener('mousedown', press)
    document.addEventListener('keydown', escape)
    ref.current?.querySelector<HTMLElement>('[role=menuitem]:not(:disabled)')?.focus()
    return () => {
      document.removeEventListener('mousedown', press)
      document.removeEventListener('keydown', escape)
    }
  }, [owner, ref])
}
