// 그리퍼 그림: 로봇암·집게·물체·간격 치수 + 양쪽 손가락 센서 칸
// 2지 그리퍼 기준 (FINGERS의 0번 = 왼쪽 집게, 1번 = 오른쪽 집게)

import { FINGERS } from '@shared/sensorLayout'
import { live } from '../state/buffers'
import { fingerState } from '../state/engine'
import { useStore } from '../state/store'
import { STATE_WORD, cssVar, prepCanvas, roundRect, stateColor } from './draw'
import { drawPad } from './pad'

/** 간격 1 mm를 몇 px로 그릴지 */
const MM_TO_PX = 13
const JAW_W = 20

export function drawGripper(cv: HTMLCanvasElement, initGap: number): void {
  const wrap = cv.parentElement!
  const w = wrap.clientWidth
  const availH = wrap.clientHeight
  if (!w || !availH) return

  // 배치: 넓으면 [왼쪽 패드] [그리퍼] [오른쪽 패드], 좁으면 그리퍼 아래에 패드 두 개
  const wide = w >= 600
  const P = wide ? Math.max(90, Math.min(240, (w - 262) / 2, availH - 74)) : Math.min(190, (w - 16) / 2)
  const { x, h } = prepCanvas(cv)
  const F = cssVar('--f')
  const yo = wide ? Math.max(0, (h - (P + 72)) / 2) : 0
  const gx = w / 2
  const gy = 8 + yo
  const pads: [number, number][] = wide
    ? [
        [Math.max(0, gx - 128 - P), 40 + yo],
        [Math.min(w - P, gx + 128), 40 + yo]
      ]
    : [
        [w / 2 - P - 8, 250],
        [w / 2 + 8, 250]
      ]

  live.gapShown += (live.grip.gapMm - live.gapShown) * 0.15
  const gp = live.gapShown * MM_TO_PX
  const jawH = wide ? P * 0.62 + 20 : 130
  const top = gy + 26
  const states = FINGERS.map((_, f) => fingerState(f))

  // 로봇암과 레일
  roundRect(x, gx - 44, gy, 88, 22, 4)
  x.fillStyle = cssVar('--brand')
  x.fill()
  x.fillStyle = cssVar('--panel')
  x.font = `600 11px ${F}`
  x.textAlign = 'center'
  x.textBaseline = 'middle'
  x.fillText('로봇암', gx, gy + 11)
  x.fillStyle = cssVar('--metal')
  roundRect(x, gx - 96, top, 192, 16, 3)
  x.fill()

  // 집게 + 접촉면 (손가락 상태 색)
  const lx = gx - gp / 2 - JAW_W
  const rx = gx + gp / 2
  roundRect(x, lx, top + 14, JAW_W, jawH, 3)
  x.fill()
  roundRect(x, rx, top + 14, JAW_W, jawH, 3)
  x.fill()
  x.fillStyle = stateColor(states[0])
  x.fillRect(lx + JAW_W - 5, top + 14 + jawH * 0.25, 5, jawH * 0.55)
  x.fillStyle = stateColor(states[1])
  x.fillRect(rx, top + 14 + jawH * 0.25, 5, jawH * 0.55)

  // 물체 (놓으면 아래로 떨어지는 모습)
  const oy = top + 14 + jawH * 0.52
  const drop = live.grip.gripping ? 0 : Math.min(30, Math.max(0, (live.gapShown - initGap) * 8))
  x.fillStyle = cssVar('--panel-2')
  x.strokeStyle = cssVar('--muted')
  x.lineWidth = 1.2
  x.beginPath()
  x.ellipse(gx, oy + drop, Math.max(4, Math.min(gp, initGap * MM_TO_PX) / 2 - 1), jawH * 0.33, 0, 0, 7)
  x.fill()
  x.stroke()
  x.fillStyle = cssVar('--muted')
  x.font = `12px ${F}`
  x.fillText('물체', gx, oy + drop)

  // 간격 치수 (보정돼서 시작 간격보다 좁으면 빨강)
  const dy = top + 14 + jawH + 16
  const dc = live.grip.gripping && live.grip.gapMm < initGap ? cssVar('--slip') : cssVar('--fg')
  x.strokeStyle = dc
  x.lineWidth = 1
  x.beginPath()
  x.moveTo(lx + JAW_W, dy)
  x.lineTo(rx, dy)
  x.moveTo(lx + JAW_W, dy - 5)
  x.lineTo(lx + JAW_W, dy + 5)
  x.moveTo(rx, dy - 5)
  x.lineTo(rx, dy + 5)
  x.stroke()
  x.fillStyle = dc
  x.font = `700 14px ${F}`
  x.textBaseline = 'top'
  x.fillText(live.grip.gapMm.toFixed(1) + ' mm', gx, dy + 6)

  // 패드 제목(손가락 + 상태)과 아래쪽 설명(미끄러짐 형태)
  const texts = useStore.getState().fingers
  pads.forEach(([px, py], f) => {
    const name = `${FINGERS[f].name} 손가락`
    x.textAlign = 'left'
    x.textBaseline = 'bottom'
    x.font = `600 13px ${F}`
    x.fillStyle = cssVar('--fg')
    x.fillText(name, px, py - 9)
    const tw = x.measureText(name).width
    x.font = `700 13px ${F}`
    x.fillStyle = stateColor(states[f])
    x.fillText(STATE_WORD[states[f]], px + tw + 8, py - 9)
    x.font = `12px ${F}`
    x.fillStyle = cssVar('--muted')
    x.textBaseline = 'top'
    x.fillText(texts[f]?.text ?? '', px, py + P + 7, P - 54)
    x.textAlign = 'right'
    x.font = `11px ${F}`
    x.fillText('아래쪽 ▼', px + P, py + P + 8)
  })

  // 패드 ↔ 집게 연결선
  if (wide) {
    x.save()
    x.setLineDash([2, 4])
    x.strokeStyle = cssVar('--muted')
    x.lineWidth = 1
    x.beginPath()
    x.moveTo(pads[0][0] + P + 6, pads[0][1] + P / 2)
    x.lineTo(lx - 6, top + 14 + jawH * 0.5)
    x.stroke()
    x.beginPath()
    x.moveTo(pads[1][0] - 6, pads[1][1] + P / 2)
    x.lineTo(rx + JAW_W + 6, top + 14 + jawH * 0.5)
    x.stroke()
    x.restore()
  }

  pads.forEach(([px, py], f) => drawPad(x, px, py, P, f, F))
}
