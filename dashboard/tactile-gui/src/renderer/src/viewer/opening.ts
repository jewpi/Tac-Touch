// Gripper 개폐 in mm (S15P31C105-221): the gap between the two fingertip pad faces of a two-finger gripper for its
// driving joint, from the 3D model at sampled joint values. Display only: a URDF geometry figure (the AG95 model
// gives about 96 mm fully open), not a measured stroke of the real gripper; an attached sensor makes the free gap
// smaller by its thickness.

/** Converts the driving joint (rad) and the pad gap (mm) both ways over the joint's limits. */
export interface Opening {
  joint: string
  /** Gap at the most open joint value. */
  max: number
  /** Gap at a joint value; 0 where the pads touch and beyond (the URDF limit lets them pass into each other). */
  mm(rad: number): number
  /** Joint value for a gap; 0 mm is where the pads just touch. */
  rad(mm: number): number
}

/**
 * From samples of the joint value (rad) and the pad gap (m) at it, linear between samples. The gap must change one
 * way over the range; below zero the pads overlap.
 */
export function openingFrom(joint: string, samples: { rad: number; gap: number }[]): Opening | null {
  if (samples.length < 2) return null
  const points = [...samples].sort((a, b) => a.rad - b.rad).map((s) => ({ rad: s.rad, mm: s.gap * 1000 }))
  const rising = points[points.length - 1].mm > points[0].mm
  if (!points.every((p, i) => i === 0 || (rising ? p.mm >= points[i - 1].mm : p.mm <= points[i - 1].mm))) return null
  const lerp = (from: 'rad' | 'mm', to: 'rad' | 'mm', value: number): number => {
    const ordered = from === 'mm' && !rising ? [...points].reverse() : points
    if (value <= ordered[0][from]) return ordered[0][to]
    for (let i = 1; i < ordered.length; i++) {
      const a = ordered[i - 1]
      const b = ordered[i]
      if (value <= b[from]) return b[from] === a[from] ? b[to] : a[to] + ((value - a[from]) / (b[from] - a[from])) * (b[to] - a[to])
    }
    return ordered[ordered.length - 1][to]
  }
  return {
    joint,
    max: Math.max(...points.map((p) => p.mm)),
    mm: (rad) => Math.max(0, lerp('rad', 'mm', rad)),
    rad: (mm) => lerp('mm', 'rad', Math.max(0, mm))
  }
}
