// 장비 ↔ PC 앱 사이에서 오가는 데이터 형식

/** 장비 채널 묶음(센서 하나). 어느 손가락에 붙는지는 sensorLayout.ts에서 정한다 */
export type SensorId = 'A' | 'B'

/** 펌웨어 기본 시리얼 속도 (기업 제공 코드 SERIAL_BAUD) */
export const DEFAULT_BAUD_RATE = 921600

/** 채널 하나의 한 스캔 값 (펌웨어 CSV 기준) */
export interface ChannelSample {
  dx: number // 상대 이동량, counts (signed 12-bit)
  dy: number
  frameAvg: number
  shutter: number
  iqa: number
  /** 읽기 실패(0,0,0,0,255)가 아니면 true */
  ok: boolean
}

export interface SensorFrame {
  sensor: SensorId
  timeMs: number // 4채널 스캔 시작 시각 (보드 부팅 후 ms)
  channels: ChannelSample[]
}

/** 그리퍼 상태. 펌웨어 출력 형식은 아직 미정 (통신 규격 가안: $GRIP 줄) */
export interface GripStatus {
  gripping: boolean
  gapMm: number
  corrections: number
  latencyMs: number | null
}

export type DeviceMessage =
  | { type: 'frame'; frame: SensorFrame }
  | { type: 'grip'; status: GripStatus }
  | { type: 'info'; sensor: SensorId; text: string }
  | { type: 'ack'; what: string }
  | { type: 'link'; sensor: SensorId; connected: boolean; label: string }

/** GUI에서 바꾸는 감지·보정 설정 (기준값은 예시, 기업 협의 필요) */
export interface DetectSettings {
  ratio: number
  warn: number
  slip: number
  rateHz: number
  initGapMm: number
  autoCorrect: boolean
}

export const DEFAULT_SETTINGS: DetectSettings = {
  ratio: 0.9,
  warn: 12,
  slip: 25,
  rateHz: 100,
  initGapMm: 10,
  autoCorrect: true
}

export type CellState = 'ok' | 'warn' | 'slip' | 'fault' | 'idle'

export type ConnectRequest = { mode: 'mock' } | { mode: 'serial'; ports: Partial<Record<SensorId, string>>; baudRate: number }

export interface PortInfo {
  path: string
  manufacturer?: string
}
