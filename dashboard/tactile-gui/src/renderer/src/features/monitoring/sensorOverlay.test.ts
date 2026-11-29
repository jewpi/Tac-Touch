import { describe, expect, it } from 'vitest'
import { leaderPath, placeWindow } from './SensorOverlay'

// A 1000 × 700 view: windows are 300 × 220, 24 from the side; the right side's x is 676.
const W = 1000
const H = 700
const win = (x: number, y: number): { x: number; y: number; w: number; h: number } => ({ x, y, w: 300, h: 220 })

describe('sensor window placement', () => {
  it('opens beside the pin on its side, moved up past a window it would cover', () => {
    expect(placeWindow({ x: 800, y: 300 }, W, H, [])).toEqual({ x: 676, y: 190 })
    expect(placeWindow({ x: 800, y: 300 }, W, H, [win(676, 300)])).toEqual({ x: 676, y: 68 })
  })

  it('goes below when there is no room above, then to the other side, never onto an open window', () => {
    // Room below the window at the top of the right side.
    expect(placeWindow({ x: 800, y: 120 }, W, H, [win(676, 16)])).toEqual({ x: 676, y: 248 })
    // No room above or below it on the right: the left side.
    expect(placeWindow({ x: 800, y: 320 }, W, H, [win(676, 190)])).toEqual({ x: 24, y: 210 })
    // The 조작 panel fills the right side and a window sits on the left: below that window.
    expect(placeWindow({ x: 800, y: 300 }, W, H, [{ x: 690, y: 0, w: 300, h: 700 }, win(24, 100)])).toEqual({ x: 24, y: 332 })
  })

  it('steps down and right from the last window when no place is free, up and left at the view edge', () => {
    expect(placeWindow({ x: 800, y: 300 }, W, H, [{ x: 0, y: 0, w: W, h: H }], win(24, 16))).toEqual({ x: 48, y: 40 })
    // A 640 × 400 view with the 조작 panel and the last window dragged into the bottom right corner (review of !117).
    const last = { x: 340, y: 360, w: 300, h: 220 }
    expect(placeWindow({ x: 500, y: 200 }, 640, 400, [{ x: 314, y: 0, w: 300, h: 400 }, last], last)).toEqual({ x: 316, y: 336 })
  })
})

describe('sensor leader', () => {
  const nums = (d: string): number[] => d.match(/-?[\d.]+/g)!.map(Number)
  it('ends at the middle of the window side facing the pin and bows down even when level with it', () => {
    // Window to the left of the pin, pin level with its middle: ends at the right side's middle, controls below the chord.
    const [px, py, c1x, c1y, c2x, c2y, ex, ey] = nums(leaderPath({ x: 700, y: 210 }, { x: 100, y: 100, w: 300, h: 220 }))
    expect([px, py, ex, ey]).toEqual([700, 210, 400, 210])
    expect(c1y).toBeGreaterThan(210)
    expect(c2y).toBeGreaterThan(210)
    // It leaves the window side straight out, toward the pin.
    expect(c2x).toBeGreaterThan(400)
    expect(c1x).toBeLessThan(700)
  })

  it('uses the top or bottom middle when the pin is above or below the window', () => {
    const below = nums(leaderPath({ x: 260, y: 600 }, { x: 100, y: 100, w: 300, h: 220 }))
    expect(below.slice(-2)).toEqual([250, 320])
    const above = nums(leaderPath({ x: 240, y: 10 }, { x: 100, y: 100, w: 300, h: 220 }))
    expect(above.slice(-2)).toEqual([250, 100])
  })
})
