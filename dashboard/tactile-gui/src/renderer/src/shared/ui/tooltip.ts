import { useEffect } from 'react'

/**
 * One app tooltip for every `title`: the native tooltip appears late (about a second), never on keyboard focus and not
 * in our style, so ⓘ Hints and icon buttons looked like they had no text. While an element with a title is hovered or
 * keyboard-focused, its title moves to `data-tip` and the title is left empty (an empty title shows no native tooltip,
 * and React's later change or removal of the title still lands, so it isn't undone on restore); the text shows in one
 * popover: a manual `popover` sits in the top layer, above a modal <dialog>, so it works inside dialogs too.
 * While shown, the text stays the element's description (aria-description), or its name if it has none.
 */

const SHOW_MS = 350
const GAP = 6

type Held = { el: Element; title: string; addedLabel: boolean; addedDescription: boolean }

const named = (el: Element): boolean =>
  el.hasAttribute('aria-label') || el.hasAttribute('aria-labelledby') || (el.textContent ?? '').trim() !== ''

/** Take the title off `el` for as long as the tooltip shows; `restore` puts everything back. */
export function holdTitle(el: Element): Held | null {
  const title = el.getAttribute('title')
  if (!title) return null
  el.setAttribute('title', '')
  el.setAttribute('data-tip', title)
  const addedLabel = !named(el)
  if (addedLabel) el.setAttribute('aria-label', title)
  const addedDescription = !addedLabel && !el.hasAttribute('aria-description') && el.getAttribute('aria-label') !== title
  if (addedDescription) el.setAttribute('aria-description', title)
  return { el, title, addedLabel, addedDescription }
}

export function restore(held: Held): void {
  const { el, title } = held
  if (el.getAttribute('data-tip') === title) el.removeAttribute('data-tip')
  // Still our empty title: put the text back. Removed or rewritten meanwhile (by React): leave it as it is now.
  if (el.getAttribute('title') === '') el.setAttribute('title', title)
  if (held.addedLabel && el.getAttribute('aria-label') === title) el.removeAttribute('aria-label')
  if (held.addedDescription && el.getAttribute('aria-description') === title) el.removeAttribute('aria-description')
}

/** Below the element, flipped above when it would leave the window, kept inside the window sideways. */
export function place(anchor: DOMRect, tip: { width: number; height: number }, view: { width: number; height: number }): { left: number; top: number } {
  const below = anchor.bottom + GAP
  const top = below + tip.height <= view.height - GAP ? below : Math.max(GAP, anchor.top - GAP - tip.height)
  const centered = anchor.left + anchor.width / 2 - tip.width / 2
  const left = Math.min(Math.max(GAP, centered), Math.max(GAP, view.width - GAP - tip.width))
  return { left, top }
}

export function useTooltips(): void {
  useEffect(() => {
    const tip = document.createElement('div')
    tip.className = 'app-tooltip'
    tip.setAttribute('role', 'tooltip')
    tip.setAttribute('popover', 'manual')
    document.body.appendChild(tip)
    let held: Held | null = null
    let timer: ReturnType<typeof setTimeout> | undefined
    // The held element's title changed while shown: show the new text, or nothing when it was removed.
    const watch = new MutationObserver(() => {
      const el = held?.el
      if (!el) return
      hide()
      if (el.getAttribute('title')) show(el, 0)
    })

    const hide = (): void => {
      clearTimeout(timer)
      watch.disconnect()
      if (tip.matches(':popover-open')) tip.hidePopover()
      if (held) restore(held)
      held = null
    }
    const show = (el: Element, delay: number): void => {
      if (held?.el === el) return
      hide()
      held = holdTitle(el)
      if (!held) return
      watch.observe(el, { attributes: true, attributeFilter: ['title'] })
      const text = held.title
      timer = setTimeout(() => {
        if (!held || held.el !== el || !el.isConnected) return
        tip.textContent = text
        // Measure at the corner: left where the last tooltip was, it would wrap to the room right of that spot.
        tip.style.left = '0px'
        tip.style.top = '0px'
        tip.showPopover()
        const at = place(el.getBoundingClientRect(), tip.getBoundingClientRect(), { width: window.innerWidth, height: window.innerHeight })
        tip.style.left = `${at.left}px`
        tip.style.top = `${at.top}px`
      }, delay)
    }
    const titled = (target: EventTarget | null): Element | null =>
      target instanceof Element ? target.closest('[title], [data-tip]') : null

    const over = (event: PointerEvent): void => {
      const el = titled(event.target)
      if (el && el.getAttribute('title')) show(el, SHOW_MS)
      else if (!el) hide()
    }
    const out = (event: PointerEvent): void => {
      if (held && !(event.relatedTarget instanceof Node && held.el.contains(event.relatedTarget))) hide()
    }
    const focus = (event: FocusEvent): void => {
      const el = titled(event.target)
      if (el && el.getAttribute('title') && el.matches(':focus-visible')) show(el, 0)
    }
    const blur = (): void => hide()
    const key = (event: KeyboardEvent): void => { if (event.key === 'Escape') hide() }

    document.addEventListener('pointerover', over)
    document.addEventListener('pointerout', out)
    document.addEventListener('pointerdown', hide, true)
    document.addEventListener('focusin', focus)
    document.addEventListener('focusout', blur)
    document.addEventListener('keydown', key, true)
    window.addEventListener('scroll', hide, true)
    window.addEventListener('blur', hide)
    return () => {
      hide()
      document.removeEventListener('pointerover', over)
      document.removeEventListener('pointerout', out)
      document.removeEventListener('pointerdown', hide, true)
      document.removeEventListener('focusin', focus)
      document.removeEventListener('focusout', blur)
      document.removeEventListener('keydown', key, true)
      window.removeEventListener('scroll', hide, true)
      window.removeEventListener('blur', hide)
      tip.remove()
    }
  }, [])
}
