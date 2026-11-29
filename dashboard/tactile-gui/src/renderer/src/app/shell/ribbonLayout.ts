/** A ribbon group's width laid out in full and folded to one button (px, its divider and gaps not included). */
export interface GroupWidth {
  full: number
  small: number
}

/** Which groups fold, and the run start..end-1 shown (all of them unless ◀ ▶ page through). */
export interface RibbonFit {
  folded: boolean[]
  start: number
  end: number
}

/**
 * Lays the groups into `room` px, each also taking `extra` (its divider and gaps), as PowerPoint narrows its ribbon:
 * groups fold to one button from the right (a one-tool group folds no narrower, so it stays); if all folded still
 * overflow, the run from `start` that fits is shown with a ◀ / ▶ (`arrow` px each) where groups are left out.
 */
export function ribbonLayout(groups: GroupWidth[], room: number, extra: number, arrow: number, start: number): RibbonFit {
  const folded = groups.map(() => false)
  const width = (i: number): number => (folded[i] ? groups[i].small : groups[i].full) + extra
  const total = (): number => groups.reduce((sum, _, i) => sum + width(i), 0)
  for (let i = groups.length - 1; i >= 0 && total() > room; i--) folded[i] = groups[i].small < groups[i].full
  if (total() <= room) return { folded, start: 0, end: groups.length }
  // The end of the run from `from`: always at least one group, with room kept for the arrows it needs.
  const endFrom = (from: number): number => {
    let used = from > 0 ? arrow : 0
    let end = from
    while (end < groups.length) {
      const next = end + 1 < groups.length ? arrow : 0
      if (end > from && used + width(end) + next > room) break
      used += width(end)
      end += 1
    }
    return end
  }
  let first = Math.min(Math.max(start, 0), groups.length - 1)
  // Paged to the end: pull back while the earlier group still fits, so no empty space is left on the right.
  while (first > 0 && endFrom(first - 1) === groups.length) first -= 1
  return { folded, start: first, end: endFrom(first) }
}
