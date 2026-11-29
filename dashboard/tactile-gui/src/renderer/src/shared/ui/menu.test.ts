import { describe, expect, it } from 'vitest'
import { menuStep } from './menu'

describe('menuStep', () => {
  it('↑/↓는 감아 돌고 Home/End는 양 끝, 다른 키와 빈 메뉴는 그대로', () => {
    expect(menuStep('ArrowDown', -1, 3)).toBe(0)
    expect(menuStep('ArrowDown', 2, 3)).toBe(0)
    expect(menuStep('ArrowUp', -1, 3)).toBe(2)
    expect(menuStep('ArrowUp', 0, 3)).toBe(2)
    expect(menuStep('ArrowUp', 2, 3)).toBe(1)
    expect(menuStep('Home', 1, 3)).toBe(0)
    expect(menuStep('End', 0, 3)).toBe(2)
    expect(menuStep('Tab', 0, 3)).toBeUndefined()
    expect(menuStep('ArrowDown', -1, 0)).toBeUndefined()
  })
})
