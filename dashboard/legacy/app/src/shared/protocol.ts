// 펌웨어 시리얼 출력 해석
//
// 기업 제공 dxdy_value_iqa_GIGA_4MOT.ino 출력:
//   "# ..."                     설명 줄
//   "time_ms,ch0_dx,..."        CSV 헤더
//   "12340,-18,6,142,37,91,..." 데이터 (time_ms + 채널별 dx,dy,frame_avg,shutter,iqa)
//   읽기 실패 채널은 0,0,0,0,255
//
// 아래 "$" 줄은 GUI 연동용 통신 규격 가안이며 펌웨어 팀과 합의 전이다.
//   $GRIP,<gripping 0|1>,<gap_mm>,<corrections>,<latency_ms|->
//   $ACK,<what>
//   PC → MCU: $SET,ratio=0.90,warn=12,slip=25,rate=100,auto=1 / $GRIP_START,init=10.0 / $RELEASE

import type { ChannelSample, DetectSettings, DeviceMessage, SensorId } from './types'

const FIELDS_PER_CHANNEL = 5

/** 더미 장비로 연결했을 때의 장비 이름 (화면에서 시연 버튼 표시 여부에 씀) */
export const MOCK_DEVICE_LABEL = '더미 장비'

export function isReadFailure(c: Omit<ChannelSample, 'ok'>): boolean {
  return c.dx === 0 && c.dy === 0 && c.frameAvg === 0 && c.shutter === 0 && c.iqa === 255
}

export function parseLine(sensor: SensorId, raw: string): DeviceMessage | null {
  const line = raw.trim()
  if (!line) return null
  if (line.startsWith('#')) return { type: 'info', sensor, text: line.replace(/^#\s*/, '') }
  if (line.startsWith('$GRIP,')) {
    const [, g, gap, corr, lat] = line.split(',')
    const gapMm = Number(gap)
    if (!Number.isFinite(gapMm)) return null
    return {
      type: 'grip',
      status: {
        gripping: g === '1',
        gapMm,
        corrections: Number(corr) || 0,
        latencyMs: lat === undefined || lat === '-' ? null : Number(lat)
      }
    }
  }
  if (line.startsWith('$ACK,')) return { type: 'ack', what: line.slice(5) }
  if (line.startsWith('time_ms')) return null

  const parts = line.split(',')
  if ((parts.length - 1) % FIELDS_PER_CHANNEL !== 0 || parts.length < 1 + FIELDS_PER_CHANNEL) return null
  const nums = parts.map(Number)
  if (nums.some((n) => !Number.isFinite(n))) return null

  const channels: ChannelSample[] = []
  for (let i = 1; i < nums.length; i += FIELDS_PER_CHANNEL) {
    const c = { dx: nums[i], dy: nums[i + 1], frameAvg: nums[i + 2], shutter: nums[i + 3], iqa: nums[i + 4] }
    channels.push({ ...c, ok: !isReadFailure(c) })
  }
  return { type: 'frame', frame: { sensor, timeMs: nums[0], channels } }
}

export function encodeSettings(s: DetectSettings): string {
  return `$SET,ratio=${s.ratio.toFixed(2)},warn=${s.warn},slip=${s.slip},rate=${s.rateHz},auto=${s.autoCorrect ? 1 : 0}\n`
}

export function encodeGripStart(initGapMm: number): string {
  return `$GRIP_START,init=${initGapMm.toFixed(1)}\n`
}

export const CMD_RELEASE = '$RELEASE\n'

/** "$SET,ratio=0.9,..." → { ratio: '0.9', ... } */
export function parseCommand(line: string): { cmd: string; args: Record<string, string> } | null {
  const t = line.trim()
  if (!t.startsWith('$')) return null
  const [cmd, ...rest] = t.slice(1).split(',')
  const args: Record<string, string> = {}
  for (const kv of rest) {
    const [k, v] = kv.split('=')
    if (k) args[k] = v ?? ''
  }
  return { cmd, args }
}
