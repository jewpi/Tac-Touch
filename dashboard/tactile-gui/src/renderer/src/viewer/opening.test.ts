import { describe, expect, it } from 'vitest'
import { openingFrom } from './opening'

describe('openingFrom', () => {
  // AG95 URDF pad gaps (m) from its fingertip mesh: open at 0 rad, the pads touch at about 0.64 and overlap at the
  // 0.6524 limit.
  const samples = [
    { rad: 0, gap: 0.09598 },
    { rad: 0.3, gap: 0.05498 },
    { rad: 0.6, gap: 0.00648 },
    { rad: 0.6524, gap: -0.00206 }
  ]

  it('gives the pad gap in mm and the joint value back, 0 mm where the pads touch', () => {
    const opening = openingFrom('gripper_finger1_joint', samples)!
    expect(opening.max).toBeCloseTo(95.98)
    expect(opening.mm(0)).toBeCloseTo(95.98)
    expect(opening.mm(0.3)).toBeCloseTo(54.98)
    expect(opening.rad(54.98)).toBeCloseTo(0.3)
    // Touching: between 0.6 and the limit, where the gap crosses 0; past it the gap shows 0, not negative.
    expect(opening.rad(0)).toBeCloseTo(0.6 + (0.0524 * 6.48) / (6.48 + 2.06))
    expect(opening.mm(0.6524)).toBe(0)
    // Outside the range: the nearest end.
    expect(opening.rad(200)).toBeCloseTo(0)
    expect(opening.rad(-5)).toBeCloseTo(opening.rad(0))
  })

  it('refuses samples that do not change one way', () => {
    expect(openingFrom('j', [...samples, { rad: 0.7, gap: 0.01 }])).toBeNull()
    expect(openingFrom('j', samples.slice(0, 1))).toBeNull()
  })
})
