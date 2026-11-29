import type { ChannelSample, CoreMsg } from '../contracts/protocol'

type SensorRead =
  | { kind: 'message'; message: CoreMsg }
  | { kind: 'ignored' }
  | { kind: 'error' | 'unsupported'; source?: string; detail: string }

const object = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const integer = (v: unknown, min = 0, max = Number.MAX_SAFE_INTEGER): v is number =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= min && v <= max
const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)
const ids = (v: unknown): v is number[] => Array.isArray(v) && v.every((id) => integer(id)) && new Set(v).size === v.length

/** GUI boundary only: no CSV parsing, axis conversion, freshness timer or new wire fields. */
export function readSensorMessage(input: unknown, mock = false): SensorRead {
  if (!object(input)) return { kind: 'ignored' }
  if (input.topic !== 'sensor/frame' && input.topic !== 'sensor/link') return { kind: 'ignored' }
  const source = typeof input.source === 'string' ? input.source : undefined
  const error = (detail: string): SensorRead => ({ kind: 'error', source, detail })
  if (!source || !/^sensor:.+/.test(source)) return error('센서 출처 오류')
  if (input.type !== 'msg') return error('메시지 종류 오류')
  if (!mock) {
    if (typeof input.msg_ver !== 'string') return error('메시지 버전 누락')
    if (input.msg_ver !== '0.1' && input.msg_ver !== '0.2') return { kind: 'unsupported', source, detail: `미지원 메시지 버전: ${input.msg_ver}` }
    if (input.msg_ver === '0.2' && (!['live', 'replay', 'mock'].includes(input.context as string) ||
      !(input.run_id === null || (typeof input.run_id === 'string' && input.run_id.length > 0)) ||
      !(input.link_gen === null || integer(input.link_gen)))) return error('확장 공통 필드 오류')
    if (typeof input.session !== 'string' || !input.session || !integer(input.seq) || !integer(input.t_host_us) ||
      !(input.t_device_ms === null || integer(input.t_device_ms, 0, 0xffffffff))) return error('공통 필드 오류')
  }
  const p = input.payload
  if (!object(p)) return error('payload 오류')
  if (input.topic === 'sensor/link') {
    if (!['connecting', 'connected', 'no_data', 'disconnected'].includes(p.state as string) || typeof p.port !== 'string' ||
      !integer(p.lost) || !integer(p.invalid_lines) || typeof p.profile_unknown !== 'boolean' ||
      (p.channels !== undefined && !ids(p.channels)) ||
      !(p.detail === undefined || p.detail === null || (typeof p.detail === 'string' && p.detail.length <= 500))) return error('연결 상태 필드 오류')
    if (p.layout !== undefined && (!Array.isArray(p.layout) || !p.layout.every((ch) => object(ch) && integer(ch.channel_id) &&
      typeof ch.mux === 'string' && integer(ch.mux_channel)))) return error('연결 상세 오류')
  } else {
    if (!mock && !['csv', 'csv_v2', 'motion'].includes(p.source_profile as string))
      return p.source_profile === undefined ? error('입력 프로필 누락') : { kind: 'unsupported', source, detail: '미지원 입력 프로필' }
    if (p.sequence !== undefined && p.sequence !== null && !integer(p.sequence, 0, 0xffffffff)) return error('장치 순번 오류')
    if (!Array.isArray(p.channels) || !p.channels.length) return error('빈 센서 프레임')
    if (!ids(p.channels.map((ch) => object(ch) ? ch.channel_id : undefined))) return error('채널 번호 오류·중복')
    for (const ch of p.channels) {
      if (!object(ch)) return error('채널 타입 오류')
      if (!mock && p.source_profile === 'motion') {
        // Motion's tip vectors are already computed by the MCU. Do not reinterpret its corporate
        // status as csv_v2 bits or perform a second axis transform in the view.
        if (![ch.dx, ch.dy].every((v) => v === null || integer(v, -2048, 2047)) ||
          ![ch.tip_dx, ch.tip_dy].every((v) => v === null || finite(v)) ||
          typeof ch.read_ok !== 'boolean' || typeof ch.suspect_fail !== 'boolean' ||
          !(integer(ch.iqa, 0, 255) || (p.motion_wire_version === 1 && ch.iqa === null)) ||
          !integer(ch.motion_status, 0, 255) ||
          ch.status !== null || ch.frame_avg !== null || ch.shutter !== null ||
          !(ch.motion_quality === undefined || ch.motion_quality === null || finite(ch.motion_quality))) return error('Motion 센서 값·읽기 상태 필드 오류')
        continue
      }
      if (!finite(ch.dx) || !finite(ch.dy)) return error('이동량 타입 오류')
      if (mock) continue
      const v2 = p.source_profile === 'csv_v2'
      // Older unconfigured replay sources did not include either tip axis.
      const legacyUnconfigured = p.normalization_status === 'unconfigured' && ch.tip_dx === undefined && ch.tip_dy === undefined
      if (![ch.dx, ch.dy].every((v) => integer(v, -2048, 2047) || (v2 && v === -32768)) ||
        ![ch.frame_avg, ch.shutter, ch.iqa].every((v) => integer(v, 0, 255) || (v2 && v === -1)) ||
        !(ch.read_ok === null || typeof ch.read_ok === 'boolean') || typeof ch.suspect_fail !== 'boolean' ||
        !(legacyUnconfigured || (ch.tip_dx === null && ch.tip_dy === null) || (finite(ch.tip_dx) && finite(ch.tip_dy))) ||
        (v2 && (!integer(ch.status, 0, 0xffff) || ([ch.dx, ch.dy].includes(-32768) && ch.read_ok !== false))))
        return error('센서 값·읽기 상태 필드 오류')
    }
  }
  return { kind: 'message', message: input as unknown as CoreMsg }
}

/** Failed raw values remain available for diagnostics, never for current vectors/charts. */
export function rawVector(sample: Omit<ChannelSample, 'channel_id'> | undefined): { dx: number; dy: number } | null {
  return sample && finite(sample.dx) && finite(sample.dy) && sample.read_ok !== false && !(sample.read_ok !== true && sample.suspect_fail)
    ? { dx: sample.dx, dy: sample.dy } : null
}

export function tipVector(sample: Omit<ChannelSample, 'channel_id'> | undefined): { dx: number; dy: number } | null {
  return rawVector(sample) && finite(sample?.tip_dx) && finite(sample?.tip_dy) ? { dx: sample.tip_dx, dy: sample.tip_dy } : null
}

/** One channel cell: tip axes when the core placed the channel, else its raw chip axes (`raw`). Failed reads stay null.
 * The finger average uses tip axes only (데이터 형식 3절); the real-sensor gateway sends no layout yet (tip_dx null). */
export function cellVector(sample: Omit<ChannelSample, 'channel_id'> | undefined): { vector: { dx: number; dy: number }; raw: boolean } | null {
  const tip = tipVector(sample)
  if (tip) return { vector: tip, raw: false }
  const raw = rawVector(sample)
  return raw ? { vector: raw, raw: true } : null
}

/** Cells a 「Σ 합성」 may average: all placed (tip) or all unplaced (raw chip axes), never mixed — tip and raw are
 * different frames (데이터 형식 3절, !95 리뷰). Mixed gives null (`—`). */
export function sigmaCells(cells: { vector: { dx: number; dy: number }; raw: boolean }[]): { vectors: { dx: number; dy: number }[]; raw: boolean } | null {
  const raw = cells.length > 0 && cells.every((c) => c.raw)
  return raw || cells.every((c) => !c.raw) ? { vectors: cells.map((c) => c.vector), raw } : null
}

export function sampleStatus(sample: Omit<ChannelSample, 'channel_id'> | undefined): string {
  if (!sample) return '데이터 없음'
  if (sample.read_ok === false) return '읽기 실패'
  if (sample.read_ok !== true && sample.suspect_fail) return '읽기 실패 의심 / 읽기 미확인'
  return `${sample.read_ok === true ? '읽기 성공 보고' : '읽기 미확인'}${tipVector(sample) ? '' : ' / 배치 미확인'}`
}
