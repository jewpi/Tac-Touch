import { describe, expect, it } from 'vitest'
import { ribbonLayout } from './ribbonLayout'

// The 연결 ribbon's shape: 기구·센서·장치 hold two tools, 운영 one (folding it saves nothing).
const groups = [{ full: 140, small: 60 }, { full: 140, small: 60 }, { full: 160, small: 60 }, { full: 64, small: 64 }]
const extra = 25 // divider + two gaps
const arrow = 36

describe('ribbon layout', () => {
  it('shows every group in full when they fit', () => {
    expect(ribbonLayout(groups, 610, extra, arrow, 0)).toEqual({ folded: [false, false, false, false], start: 0, end: 4 })
  })

  it('folds from the right, skipping a one-tool group, only as far as needed', () => {
    // Full: 165 + 165 + 185 + 89 = 604. Folding 장치 saves 100.
    expect(ribbonLayout(groups, 550, extra, arrow, 0).folded).toEqual([false, false, true, false])
    // 85 + 85 + 85 + 89 = 344 with every foldable group folded.
    expect(ribbonLayout(groups, 344, extra, arrow, 0)).toEqual({ folded: [true, true, true, false], start: 0, end: 4 })
  })

  it('pages with arrows when even the folded groups overflow, keeping at least one group', () => {
    expect(ribbonLayout(groups, 300, extra, arrow, 0)).toEqual({ folded: [true, true, true, false], start: 0, end: 3 })
    // From the second group: ◀ 36 + 85 + 85 + 89 = 295, no ▶ needed.
    expect(ribbonLayout(groups, 300, extra, arrow, 1)).toMatchObject({ start: 1, end: 4 })
    // Asked past the end: pulled back so the right side is not left empty.
    expect(ribbonLayout(groups, 300, extra, arrow, 3)).toMatchObject({ start: 1, end: 4 })
    expect(ribbonLayout(groups, 50, extra, arrow, 2)).toMatchObject({ start: 2, end: 3 })
  })
})
