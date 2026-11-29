// 손가락 하나의 2×2 센서 칸 그리기

import { CELLS_PER_FINGER, cellIndex } from '@shared/sensorLayout'
import type { CellState } from '@shared/types'
import { SPEED_AXIS_MAX } from '../config'
import { avgVec, latestSpeed, live } from '../state/buffers'
import { cellState } from '../state/engine'
import { arrow, cssVar, roundRect } from './draw'

const GAP = 8

interface PadCell {
  X: number
  Y: number
  size: number
  channel: number
  index: number
  state: CellState
  font: string
}

function drawFault(x: CanvasRenderingContext2D, cell: Readonly<PadCell>): void {
  const { X, Y, size: cs, font } = cell
  // 빗금 + 점선 테두리 + "읽기 실패"
  x.save()
  roundRect(x, X, Y, cs, cs, 6)
  x.clip()
  x.strokeStyle = cssVar('--line')
  x.lineWidth = 1
  for (let s = -cs; s < cs; s += 9) {
    x.beginPath()
    x.moveTo(X + s, Y + cs)
    x.lineTo(X + s + cs, Y)
    x.stroke()
  }
  x.restore()
  x.save()
  x.setLineDash([4, 3])
  x.strokeStyle = cssVar('--fault')
  x.lineWidth = 1.5
  roundRect(x, X + 0.75, Y + 0.75, cs - 1.5, cs - 1.5, 6)
  x.stroke()
  x.restore()
  x.fillStyle = cssVar('--fg')
  x.textAlign = 'center'
  x.textBaseline = 'middle'
  x.font = `600 ${Math.max(13, Math.trunc(cs * 0.13))}px ${font}`
  x.fillText('읽기 실패', X + cs / 2, Y + cs / 2)
}

function foreground(state: CellState, colors: Readonly<Record<CellState, string>>): string {
  if (state === 'slip') return '#fff'
  if (state === 'ok') return cssVar('--fg')
  if (state === 'idle') return cssVar('--muted')
  return colors[state]
}

function drawMovement(x: CanvasRenderingContext2D, cell: Readonly<PadCell>, colors: Readonly<Record<CellState, string>>): void {
  const { X, Y, size: cs, channel: c, state: st, font } = cell
  // 정상·비접촉은 면 색만, 전조만 테두리로 강조 (미끄러짐은 꽉 찬 빨강)
  if (st === 'warn') {
    x.lineWidth = 2
    x.strokeStyle = colors.warn
    roundRect(x, X + 1, Y + 1, cs - 2, cs - 2, 6)
    x.stroke()
  }
  const fg = foreground(st, colors)
  if (st === 'idle') {
    x.fillStyle = fg
    x.textAlign = 'center'
    x.textBaseline = 'middle'
    x.font = `500 ${Math.max(12, Math.trunc(cs * 0.11))}px ${font}`
    x.fillText('비접촉', X + cs / 2, Y + cs / 2)
    return
  }
  arrow(x, {
    center: [X + cs / 2, Y + cs / 2 - 4],
    vector: avgVec(c) ?? [0, 0],
    radius: cs * 0.32,
    maxMagnitude: SPEED_AXIS_MAX,
    color: fg,
    lineWidth: st === 'ok' ? 2.2 : 3.4
  })
  x.textAlign = 'left'
  x.textBaseline = 'alphabetic'
  x.fillStyle = fg
  x.font = `700 ${Math.max(16, Math.trunc(cs * 0.18))}px ${font}`
  x.fillText(String(Math.round(latestSpeed(c) ?? 0)), X + 9, Y + cs - 9)
}

function drawLabels(x: CanvasRenderingContext2D, cell: Readonly<PadCell>): void {
  const { X, Y, size: cs, channel: c, index: i, state: st, font } = cell
  // 채널 번호(오른쪽 위), 신호 품질(오른쪽 아래)
  x.font = `500 11px ${font}`
  x.fillStyle = st === 'slip' ? 'rgba(255,255,255,.85)' : cssVar('--muted')
  x.textAlign = 'right'
  x.textBaseline = 'top'
  x.fillText('ch' + i, X + cs - 8, Y + 7)
  if (st !== 'fault') {
    x.textBaseline = 'alphabetic'
    x.fillText('Q ' + live.iqa[c], X + cs - 8, Y + cs - 10)
  }
}

/** (ox, oy)에서 한 변 P 크기로 손가락 f의 칸들을 그린다 */
export function drawPad(x: CanvasRenderingContext2D, ox: number, oy: number, P: number, f: number, font: string): void {
  const cols = Math.round(Math.sqrt(CELLS_PER_FINGER))
  const cs = (P - GAP * (cols - 1)) / cols
  const COL: Record<CellState, string> = {
    ok: cssVar('--ok'),
    warn: cssVar('--warn'),
    slip: cssVar('--slip'),
    fault: cssVar('--fault'),
    idle: cssVar('--line')
  }
  const BG: Record<CellState, string> = {
    ok: cssVar('--ok-bg'),
    warn: cssVar('--warn-bg'),
    slip: cssVar('--slip'),
    fault: cssVar('--fault-bg'),
    idle: cssVar('--panel-2')
  }
  const now = performance.now()

  for (let i = 0; i < CELLS_PER_FINGER; i++) {
    const cell: PadCell = {
      X: ox + (i % cols) * (cs + GAP),
      Y: oy + Math.floor(i / cols) * (cs + GAP),
      size: cs,
      channel: cellIndex(f, i),
      index: i,
      state: cellState(cellIndex(f, i), now),
      font
    }
    roundRect(x, cell.X, cell.Y, cs, cs, 6)
    x.fillStyle = BG[cell.state]
    x.fill()
    if (cell.state === 'fault') drawFault(x, cell)
    else drawMovement(x, cell, COL)
    drawLabels(x, cell)
  }
}
