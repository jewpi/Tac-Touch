// 더미 장비: 실제 장비 없이 앱을 실행·시연하기 위한 가짜 MCU.
// 펌웨어와 같은 CSV 형식으로 손가락별 센서를 출력하고,
// MCU가 할 미끄러짐 보정을 흉내 내 $GRIP 줄(통신 규격 가안)도 보낸다.
// 40초 시나리오 (2지 그리퍼 기준): 정상 → 왼쪽 전조 → 왼쪽 미끄러짐·보정 → 오른쪽 전조
//   → 오른쪽 미끄러짐·보정 → 오른쪽 ch2 읽기 실패 → 놓기 → 다시 파지

import { parseCommand } from '@shared/protocol'
import { CELLS_PER_FINGER, FINGERS, TOTAL_CELLS, cellIndex } from '@shared/sensorLayout'
import type { SensorId } from '@shared/types'

type Emit = (sensor: SensorId, line: string) => void

const LOOP_S = 40
const CHANNELS = Array.from({ length: CELLS_PER_FINGER }, (_, c) => c)
const HEADER = 'time_ms,' + CHANNELS.map((c) => `ch${c}_dx,ch${c}_dy,ch${c}_frame_avg,ch${c}_shutter,ch${c}_iqa`).join(',')
/** 상태 줄($GRIP)과 응답($ACK)을 보내는 채널 (첫 번째 센서) */
const CONTROL_SENSOR = FINGERS[0].sensor

/** 놓았을 때 집게 간격 */
const RELEASE_GAP_MM = 14
/** MCU 보정 흉내: 최대 횟수, 보정 사이 최소 간격(초) */
const MAX_CORRECTIONS = 3
const CORRECTION_COOLDOWN_S = 0.8

// 시나리오 구간 (초)
const SCENE = {
  leftWarn: [6, 10.4],
  leftSlip: 10,
  rightWarn: [16, 20.4],
  rightSlip: 20,
  rightFault: [27, 33],
  released: [33, 37]
} as const

// 미끄러짐 순간 칸별 크기 (왼쪽 ch0–3, 오른쪽 ch0–3)
const LEFT_SLIP_AMP = [22, 24, 31, 27, 13, 15, 18, 14]
const RIGHT_SLIP_AMP = [12, 13, 14, 12, 24, 30, 26, 23]

function nz(a: number): number {
  return (Math.random() - 0.5) * 2 * a
}
function smooth(t: number): number {
  const x = Math.max(0, Math.min(1, t))
  return x * x * (3 - 2 * x)
}
/** t0에서 0.4초 동안 오르고 1.2초 동안 내려가는 곡선 (0~1) */
function bump(t: number, t0: number): number {
  if (t >= t0 && t < t0 + 0.4) return (t - t0) / 0.4
  if (t >= t0 + 0.4 && t < t0 + 1.6) return Math.exp(-(t - t0 - 0.4) * 4)
  return 0
}
const within = (t: number, [a, b]: readonly [number, number]): boolean => t >= a && t < b

export class MockDevice {
  private timer: NodeJS.Timeout | null = null
  private startedAt = 0
  private emitted = 0
  private t = 0 // 시나리오 시각 (초)
  private readonly bootMs = Date.now()

  // MCU 상태
  private ratio = 0.9
  private slip = 25
  private rateHz = 100
  private autoCorrect = true
  private initGap = 10
  private gap = 10
  private corrections = 0
  private latency: number | null = null
  private lastCorrAt = -1e9
  private scans = 0
  private manualGrip: boolean | null = null
  private lastGripSent = ''

  constructor(private readonly emit: Emit) {}

  start(): void {
    this.stop()
    this.startedAt = Date.now()
    this.emitted = 0
    for (const { sensor: s } of FINGERS) {
      this.emit(s, '# MOT6010 four-sensor TCA9548A readout (dummy)')
      this.emit(s, '# sensor_addr=0x74')
      this.emit(s, `# mux_addr=0x70 channels=${CHANNELS.join(',')}`)
      for (const c of CHANNELS) this.emit(s, `# sensor=${c} mux_channel=${c} init=ok pid=0x00 0x00`)
      this.emit(s, HEADER)
    }
    this.sendGrip(true)
    this.timer = setInterval(() => this.pump(), 5)
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  /** PC → MCU 명령 처리 */
  write(line: string): void {
    const p = parseCommand(line)
    if (!p) return
    if (p.cmd === 'SET') {
      if (p.args.ratio) this.ratio = Number(p.args.ratio)
      if (p.args.slip) this.slip = Number(p.args.slip)
      if (p.args.rate) this.rateHz = Number(p.args.rate)
      if (p.args.auto) this.autoCorrect = p.args.auto === '1'
      this.startedAt = Date.now()
      this.emitted = 0
    } else if (p.cmd === 'GRIP_START') {
      this.manualGrip = true
      this.initGap = Number(p.args.init) || this.initGap
      this.regrip()
    } else if (p.cmd === 'RELEASE') {
      this.manualGrip = false
      this.gap = RELEASE_GAP_MM
    } else if (p.cmd === 'DEMO') {
      // 자동 시나리오로 복귀
      this.manualGrip = null
      this.t = 0
      this.regrip()
    } else return
    this.emit(CONTROL_SENSOR, `$ACK,${p.cmd}`)
    this.sendGrip(true)
  }

  private gripping(): boolean {
    if (this.manualGrip !== null) return this.manualGrip
    return !within(this.t, SCENE.released)
  }

  private regrip(): void {
    this.gap = this.initGap
    this.corrections = 0
    this.latency = null
  }

  private pump(): void {
    const due = Math.floor(((Date.now() - this.startedAt) * this.rateHz) / 1000)
    let n = Math.min(due - this.emitted, 50)
    while (n-- > 0) {
      this.emitted++
      this.scan()
    }
  }

  /** 시나리오 시각 t에서 칸별 이동량 크기 (100 Hz 기준 counts, null = 읽기 실패) */
  private magnitudes(grip: boolean): (number | null)[] {
    const v: (number | null)[] = Array.from({ length: TOTAL_CELLS }, () => (grip ? Math.max(0, 2.2 + nz(1.6)) : Math.abs(nz(0.4))))
    if (!grip || this.manualGrip !== null) return v
    const t = this.t
    const add = (c: number, x: number): void => {
      v[c] = (v[c] ?? 0) + x
    }
    if (within(t, SCENE.leftWarn)) {
      const e = smooth((t - SCENE.leftWarn[0]) / 3.6)
      add(cellIndex(0, 2), 4 + 10 * e)
      add(cellIndex(0, 3), 2 + 9 * e)
    }
    if (within(t, SCENE.rightWarn)) {
      const e = smooth((t - SCENE.rightWarn[0]) / 3.6)
      add(cellIndex(1, 0), 3 + 9.5 * e)
      add(cellIndex(1, 1), 3 + 10 * e)
    }
    const k1 = bump(t, SCENE.leftSlip)
    const k2 = bump(t, SCENE.rightSlip)
    for (let c = 0; c < TOTAL_CELLS; c++) add(c, (LEFT_SLIP_AMP[c] ?? 0) * k1 + (RIGHT_SLIP_AMP[c] ?? 0) * k2)
    if (within(t, SCENE.rightFault)) v[cellIndex(1, 2)] = null
    return v
  }

  private scan(): void {
    const wasGrip = this.gripping()
    if (this.manualGrip === null) {
      this.t += 1 / this.rateHz
      if (this.t >= LOOP_S) this.t -= LOOP_S
    }
    const grip = this.gripping()
    if (grip !== wasGrip) {
      if (grip) this.regrip()
      else this.gap = RELEASE_GAP_MM
    }

    const v = this.magnitudes(grip)
    // 샘플링이 빠를수록 한 스캔의 이동량은 작아진다
    const scale = 100 / this.rateHz

    // MCU 보정 흉내
    this.scans++
    const maxV = Math.max(...v.map((x) => x ?? 0))
    const cooled = this.scans - this.lastCorrAt > CORRECTION_COOLDOWN_S * this.rateHz
    if (grip && this.autoCorrect && maxV >= this.slip && cooled && this.corrections < MAX_CORRECTIONS) {
      this.gap = Math.round(this.gap * this.ratio * 10) / 10
      this.corrections++
      this.lastCorrAt = this.scans
      this.latency = Math.round((5.4 + Math.random() * 1.5) * 10) / 10
    }

    // 센서마다 펌웨어와 같은 CSV 한 줄
    const timeMs = Date.now() - this.bootMs
    FINGERS.forEach(({ sensor }, f) => {
      const fields: string[] = [String(timeMs)]
      for (const ch of CHANNELS) {
        const mag = v[cellIndex(f, ch)]
        if (mag === null) {
          fields.push('0', '0', '0', '0', '255') // 펌웨어의 읽기 실패 값
          continue
        }
        const m = mag * scale
        const a = Math.PI / 2 + nz(0.3) + (m < 5 ? nz(2.5) : 0) // 화면 아래(+dy) 방향
        let iqa: number
        if (grip) {
          const movementPenalty = mag > 20 ? 15 : 0
          iqa = Math.round(120 + nz(5) - movementPenalty)
        } else iqa = Math.round(28 + nz(4))
        fields.push(
          String(Math.round(m * Math.cos(a))),
          String(Math.round(m * Math.sin(a))),
          String(Math.round(140 + nz(6))),
          String(Math.round(36 + nz(3))),
          String(iqa)
        )
      }
      this.emit(sensor, fields.join(','))
    })
    this.sendGrip(false)
  }

  private sendGrip(force: boolean): void {
    const line = `$GRIP,${this.gripping() ? 1 : 0},${this.gap.toFixed(1)},${this.corrections},${this.latency ?? '-'}`
    if (force || line !== this.lastGripSent) {
      this.lastGripSent = line
      this.emit(CONTROL_SENSOR, line)
    }
  }
}
