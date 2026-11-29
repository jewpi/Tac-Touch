import { describe, expect, it } from 'vitest'
import { clampOperationsWidth, operationsWidthBounds, readOperationsLayout } from './operationsLayout'

describe('operations panel layout', () => {
  it('starts docked and restores a valid width and placement', () => {
    expect(readOperationsLayout(null)).toEqual({ placement: 'sidebar', width: 440 })
    expect(readOperationsLayout('{"placement":"dialog","width":640}')).toEqual({ placement: 'dialog', width: 640 })
    expect(readOperationsLayout('{"placement":"sidebar","width":420}')).toEqual({ placement: 'sidebar', width: 420 })
  })
  it('recovers invalid browser storage without hiding the panel offscreen', () => {
    for (const stored of ['{', '[]', 'null', 'false', '"value"', '{"placement":"float","width":"500"}']) {
      expect(readOperationsLayout(stored)).toEqual({ placement: 'sidebar', width: 440 })
    }
    expect(readOperationsLayout('{"width":100000}').width).toBe(960)
    expect(readOperationsLayout('{"width":-50}').width).toBe(320)
    expect(clampOperationsWidth(NaN)).toBe(440)
  })
  it('keeps the workspace visible beside a maximized left sidebar at the minimum window size', () => {
    const available = 1100 - 480
    expect(operationsWidthBounds(available)).toEqual({ min: 306, max: 306 })
    const width = clampOperationsWidth(960, available)
    expect(width).toBe(306)
    expect(available - width - 8).toBeGreaterThanOrEqual(306)
    expect(clampOperationsWidth(960, 1560 - 240)).toBe(960)
  })
  it('adapts to a narrow viewport and never overflows the remaining workspace', () => {
    for (const available of [0, 4, 280, 400, 620, 860, 1600]) {
      const { min, max } = operationsWidthBounds(available)
      const width = clampOperationsWidth(900, available)
      expect(width).toBeGreaterThanOrEqual(min)
      expect(width).toBeLessThanOrEqual(max)
      expect(width).toBeLessThanOrEqual(available)
      if (available >= 648) expect(available - width - 8).toBeGreaterThanOrEqual(320)
    }
    const saved = readOperationsLayout('{"placement":"sidebar","width":640}')
    expect(clampOperationsWidth(saved.width, 620)).toBe(306)
    expect(clampOperationsWidth(saved.width, 1200)).toBe(640)
  })
})
