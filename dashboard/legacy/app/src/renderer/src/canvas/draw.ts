// 캔버스 그리기 공통 도구

import type { CellState } from '@shared/types'

/** CSS 변수 값 (테마·글꼴이 바뀌면 함께 바뀜) */
export function cssVar(name: string): string {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim()
}

/** 부모(.cwrap) 크기에 맞춰 캔버스 해상도를 맞추고 2D 컨텍스트를 돌려준다 */
export function prepCanvas(cv: HTMLCanvasElement): { x: CanvasRenderingContext2D; w: number; h: number } {
  const dpr = window.devicePixelRatio || 1
  const w = cv.parentElement!.clientWidth
  const h = cv.parentElement!.clientHeight
  if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(h * dpr)) {
    cv.width = Math.max(1, Math.round(w * dpr))
    cv.height = Math.max(1, Math.round(h * dpr))
    cv.style.width = w + 'px'
    cv.style.height = h + 'px'
  }
  const x = cv.getContext('2d')!
  x.setTransform(dpr, 0, 0, dpr, 0, 0)
  x.clearRect(0, 0, w, h)
  return { x, w, h }
}

/** 둥근 사각형 경로 */
export function roundRect(x: CanvasRenderingContext2D, X: number, Y: number, W: number, H: number, r: number): void {
  x.beginPath()
  x.moveTo(X + r, Y)
  x.arcTo(X + W, Y, X + W, Y + H, r)
  x.arcTo(X + W, Y + H, X, Y + H, r)
  x.arcTo(X, Y + H, X, Y, r)
  x.arcTo(X, Y, X + W, Y, r)
  x.closePath()
}

/** 벡터 v 방향의 화살표. 길이는 |v| / vmax × R, 너무 짧으면 점 */
interface ArrowOptions {
  center: readonly [number, number]
  vector: readonly [number, number]
  radius: number
  maxMagnitude: number
  color: string
  lineWidth: number
}

export function arrow(x: CanvasRenderingContext2D, options: Readonly<ArrowOptions>): void {
  const {
    center: [cx, cy],
    vector: v,
    radius: R,
    maxMagnitude: vmax,
    color,
    lineWidth: lw
  } = options
  const L = Math.min(R, (Math.hypot(v[0], v[1]) / vmax) * R)
  if (L < 5) {
    x.fillStyle = color
    x.globalAlpha = 0.45
    x.beginPath()
    x.arc(cx, cy, 2.5, 0, 7)
    x.fill()
    x.globalAlpha = 1
    return
  }
  const a = Math.atan2(v[1], v[0])
  const ex = cx + Math.cos(a) * L
  const ey = cy + Math.sin(a) * L
  const hs = 6 + lw * 1.6
  x.strokeStyle = color
  x.fillStyle = color
  x.lineWidth = lw
  x.lineCap = 'round'
  x.beginPath()
  x.moveTo(cx - Math.cos(a) * L * 0.15, cy - Math.sin(a) * L * 0.15)
  x.lineTo(ex - Math.cos(a) * hs * 0.5, ey - Math.sin(a) * hs * 0.5)
  x.stroke()
  x.beginPath()
  x.moveTo(ex, ey)
  x.lineTo(ex - Math.cos(a - 0.5) * hs, ey - Math.sin(a - 0.5) * hs)
  x.lineTo(ex - Math.cos(a + 0.5) * hs, ey - Math.sin(a + 0.5) * hs)
  x.closePath()
  x.fill()
}

export const STATE_WORD: Record<CellState, string> = { ok: '안정', warn: '전조', slip: '미끄러짐', fault: '신호 확인', idle: '비접촉' }

const STATE_COLOR: Record<CellState, string> = {
  slip: '--slip',
  warn: '--warn',
  fault: '--fault',
  idle: '--metal',
  ok: '--ok'
}

/** 상태의 대표 색 (접촉면·글자) */
export function stateColor(s: CellState): string {
  return cssVar(STATE_COLOR[s])
}
