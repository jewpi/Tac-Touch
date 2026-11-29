import { expect, it } from 'vitest'
import { holdTitle, place, restore } from './tooltip'

// Just enough of an Element for holdTitle/restore (the tests run without a DOM).
const element = (attrs: Record<string, string>): Element => {
  const a = new Map(Object.entries(attrs))
  return {
    textContent: '',
    getAttribute: (k: string) => a.get(k) ?? null,
    hasAttribute: (k: string) => a.has(k),
    setAttribute: (k: string, v: string) => void a.set(k, v),
    removeAttribute: (k: string) => void a.delete(k)
  } as unknown as Element
}

it('holds the title empty while shown and gives it back unless React changed it meanwhile', () => {
  const el = element({ title: '센서를 추가하면 사용할 수 있습니다' })
  let held = holdTitle(el)!
  expect(el.getAttribute('title')).toBe('')
  expect(el.getAttribute('data-tip')).toBe('센서를 추가하면 사용할 수 있습니다')
  restore(held)
  expect(el.getAttribute('title')).toBe('센서를 추가하면 사용할 수 있습니다')
  expect(el.hasAttribute('data-tip')).toBe(false)
  expect(el.hasAttribute('aria-label')).toBe(false)
  // React removed the title (the button was enabled): it stays removed.
  held = holdTitle(el)!
  el.removeAttribute('title')
  restore(held)
  expect(el.hasAttribute('title')).toBe(false)
  // React rewrote it: the new text stays.
  el.setAttribute('title', '이전')
  held = holdTitle(el)!
  el.setAttribute('title', '새 문구')
  restore(held)
  expect(el.getAttribute('title')).toBe('새 문구')
})

const rect = (left: number, top: number, width: number, height: number): DOMRect =>
  ({ left, top, width, height, right: left + width, bottom: top + height, x: left, y: top, toJSON: () => ({}) }) as DOMRect

it('places the tooltip under its element, centered, and keeps it inside the window', () => {
  const view = { width: 800, height: 600 }
  expect(place(rect(100, 100, 40, 20), { width: 60, height: 24 }, view)).toEqual({ left: 90, top: 126 })
  // No room below: flips above.
  expect(place(rect(100, 580, 40, 16), { width: 60, height: 24 }, view)).toEqual({ left: 90, top: 550 })
  // Near the right edge: pulled back inside.
  expect(place(rect(780, 100, 16, 16), { width: 120, height: 24 }, view).left).toBe(674)
  // Near the left edge: never past the gap.
  expect(place(rect(0, 100, 16, 16), { width: 120, height: 24 }, view).left).toBe(6)
})
