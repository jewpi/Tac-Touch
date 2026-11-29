// Development transport implementing the neutral application contract.
import { createMockApplication } from './mockApplication'
import type { ApplicationMessage, ChannelSample, CoreClient, Incoming, LinkState, PortInfo, Req, Res } from '../contracts/protocol'
// Compatibility exports for existing sensor views; new code imports contracts/protocol.
export type { ChannelSample, CoreClient, CoreMsg, FramePayload, Incoming, LinkPayload, LinkState, PortInfo } from '../contracts/protocol'

const PORTS: PortInfo[] = [
  { path: 'COM5', info: 'Arduino GIGA R1' },
  { path: 'COM6', info: 'Arduino GIGA R1' },
  { path: 'COM3', info: '알 수 없는 장치' }
]

const CHANNELS = [0, 1, 2, 3, 4, 5, 6, 7]

// ponytail: fixed behaviour per port (COM5·COM6 stream, COM3 opens without rows) to exercise 2-3 and 2-3F.
export const STREAMING_PORTS = ['COM5', 'COM6']

const MOCK_GRIPPER = 'mock-gripper'
const MOCK_ROBOT = 'robot:mock-arm'
const GRIPPER_FAULTS = ['모의 오류: 그립 위치 오차 초과 (목표 대비 +3.1 mm)', '모의 오류: 파지력 상한 도달 (12 N)', '모의 오류: 그리퍼 응답 지연 (250 ms 초과)']
const ROBOT_FAULTS = ['모의 오류: 관절 J3 토크 한계 초과', '모의 오류: 목표 자세 도달 실패 (위치 오차 2.4 mm)']
const pick = <T,>(items: T[]): T => items[Math.floor(Math.random() * items.length)]
const gauss = (): number => (Math.random() + Math.random() + Math.random() - 1.5) * 1.15 // ≈ N(0, 1)

/**
 * Shear counts of one board, per frame, shaped like a real grasp cycle instead of a smooth sine:
 * idle (sensor noise ±1 count) → grasp (load ramps up over ~1 s) → hold (load wanders, frame jitter) → occasional
 * slip bursts (a sudden 4–9 count jump on some channels that decays in ~0.5 s) → release, plus rare single-frame
 * glitch spikes. Counts are integers as the sensor reports them. Left channels (0–3) load +x, right ones (4–7) −x.
 * ponytail: random phase lengths and magnitudes picked by eye; not fitted to recorded sensor logs.
 */
export function shearSimulator(channels: number[]): () => ChannelSample[] {
  const gain = channels.map(() => 0.7 + Math.random() * 0.6)
  const slip = channels.map(() => ({ x: 0, y: 0 }))
  let phase: 'idle' | 'grasp' | 'hold' | 'release' = 'idle'
  let left = 10 + Math.random() * 20 // frames until the next phase
  let load = 0
  let target = 0
  const round = (v: number): number => Math.round(v) || 0
  return () => {
    left -= 1
    if (left <= 0) {
      if (phase === 'idle') (phase = 'grasp'), (target = 2 + Math.random() * 3), (left = 8 + Math.random() * 6)
      else if (phase === 'grasp') (phase = 'hold'), (left = 40 + Math.random() * 80)
      else if (phase === 'hold') (phase = 'release'), (left = 6 + Math.random() * 6)
      else (phase = 'idle'), (left = 15 + Math.random() * 30)
    }
    if (phase === 'grasp') load += (target - load) * 0.25
    else if (phase === 'hold') load = Math.max(1, load + gauss() * 0.15)
    else load *= phase === 'release' ? 0.6 : 0.8
    // Slip burst while holding: some channels jump together, the direction mostly along the load.
    if (phase === 'hold' && Math.random() < 0.025) {
      const size = 4 + Math.random() * 5
      const angle = (Math.random() - 0.5) * 1.2
      channels.forEach((_, i) => {
        if (Math.random() < 0.6) {
          const sign = channels[i] < 4 ? 1 : -1
          slip[i] = { x: sign * size * Math.cos(angle) * gain[i], y: size * Math.sin(angle) * gain[i] }
        }
      })
    }
    return channels.map((id, i) => {
      const sign = id < 4 ? 1 : -1
      const holding = phase === 'hold' || phase === 'grasp'
      const jitter = holding ? 0.9 : 0.5
      const glitch = Math.random() < 0.004 ? (Math.random() < 0.5 ? -1 : 1) * (6 + Math.random() * 6) : 0
      const dx = round(sign * load * gain[i] + slip[i].x + gauss() * jitter + glitch)
      const dy = round(-0.3 * load * gain[i] + slip[i].y + gauss() * jitter)
      slip[i] = { x: slip[i].x * 0.65, y: slip[i].y * 0.65 }
      // Synthetic display vectors only; no measured placement or calibration is implied.
      return { channel_id: id, dx, dy, tip_dx: dx, tip_dy: dy, read_ok: null, suspect_fail: false }
    })
  }
}

export function createMockCore(options: { stepMs?: number; frameMs?: number; maxRecordedEvents?: number; faultAfterMs?: number } = {}): CoreClient & { dispose(): void } {
  const { stepMs = 500, frameMs = 100, maxRecordedEvents = 100000, faultAfterMs = 20000 } = options
  const session = 'mock-core'
  const listeners = new Set<(msg: Incoming) => void>()
  const timers = new Set<ReturnType<typeof setTimeout>>()
  // One frame stream per board source ('sensor:<device_key>').
  const streams = new Map<string, ReturnType<typeof setInterval>>()

  let sequence = 0
  const emit = (msg: Incoming): void => {
    const message = msg.type === 'msg' ? { ...msg, session, seq: ++sequence, msg_ver: '0.1', t_host_us: Math.round(performance.now() * 1000), t_device_ms: null } : msg
    listeners.forEach((listener) => listener(message))
    if (message.type === 'msg') application.observe(message)
  }
  const later = (ms: number, fn: () => void): void => {
    const timer = setTimeout(() => {
      timers.delete(timer)
      fn()
    }, ms)
    timers.add(timer)
  }
  const reply = (req: Req, status: Res['status'], detail: string, result?: unknown): void =>
    emit({ type: 'res', req_id: req.req_id, session, status, detail, result })
  const application = createMockApplication({ maxRecordedEvents, reply, publish: (topic, payload) => emit({ type: 'msg', topic, source: 'core', payload } as ApplicationMessage) })
  const link = (source: string, state: LinkState, port: string, channels: number[] = []): void => {
    application.updateDevice({ device_key: source.slice(7), port, state, channels, detail: null })
    emit({
      type: 'msg',
      topic: 'sensor/link',
      source,
      payload: {
        state,
        port,
        lost: 0,
        invalid_lines: 0,
        profile_unknown: false,
        channels,
        // Mock wiring: one MUX per finger (0x70 left, 0x71 right), as in the wireframe example.
        layout: channels.map((id) => ({ channel_id: id, mux: id < 4 ? '0x70' : '0x71', mux_channel: id % 4 }))
      }
    })
  }

  // Mock gripper·robot arm: their state topics carry an occasional mock fault, cleared by control/request reset.
  // Display test only; nothing here models a real device's error codes.
  const control = { generation: 0, fault: null as string | null, robotError: null as string | null }
  let nextFaultAt = performance.now() + faultAfterMs
  const publishControl = (): void => {
    emit({ type: 'msg', topic: 'control/state', source: `gripper:${MOCK_GRIPPER}`, payload: { device_key: MOCK_GRIPPER, owner: null, generation: control.generation, reserved_by: null, fault: control.fault, adapter: 'mock' } } as unknown as Incoming)
    emit({ type: 'msg', topic: 'robot/state', source: MOCK_ROBOT, payload: { state: control.robotError ? 'error' : 'idle', error: control.robotError } } as unknown as Incoming)
  }
  const maybeFault = (): void => {
    const now = performance.now()
    if (now < nextFaultAt || control.fault || control.robotError) return
    nextFaultAt = now + 40000 + Math.random() * 50000
    if (Math.random() < 0.6) control.fault = pick(GRIPPER_FAULTS)
    else control.robotError = pick(ROBOT_FAULTS)
    publishControl()
  }

  const stopStream = (source: string): void => {
    clearInterval(streams.get(source))
    streams.delete(source)
  }

  const startStream = (source: string): void => {
    stopStream(source)
    const board = shearSimulator(CHANNELS)
    const emitFrame = (): void => {
      maybeFault()
      emit({ type: 'msg', topic: 'sensor/frame', source, payload: { source_profile: 'csv_v2', channels: board().map((sample) => application.transform(source.slice(7), sample)) } })
    }
    streams.set(source, setInterval(emitFrame, frameMs))
    if (stepMs === 0) emitFrame()
  }

  return {
    session,
    mock: true,
    state: 'ready',
    subscribe(listener) {
      listeners.add(listener)
      // Match the gateway: hydrate the application before the first user edit or device event.
      // ApplicationClient caches this synchronous snapshot and replays it after its ready event.
      application.publishState()
      publishControl()
      return () => {
        listeners.delete(listener)
      }
    },
    send(req) {
      if (req.kind === 'control/request' && (req.body as Record<string, unknown>)['action'] === 'reset') {
        if ((req.body as Record<string, unknown>)['device_key'] !== MOCK_GRIPPER) return reply(req, 'rejected', '모의 코어에 없는 제어 장치')
        // Mock only: the arm has no reset path in the backend yet, so the mock clears both device errors here.
        control.fault = control.robotError = null
        control.generation += 1
        nextFaultAt = performance.now() + 40000 + Math.random() * 50000
        publishControl()
        return reply(req, 'applied', '모의 그리퍼·로봇암 오류 초기화', { device_key: MOCK_GRIPPER, generation: control.generation, fault: null })
      }
      if (application.handle(req)) return
      const body = req.body as Record<string, string>
      switch (req.kind) {
        case 'firmware/options':
          return reply(req, 'applied', '', { options: [], reason: '설치 가능한 펌웨어가 없습니다.' })
        case 'firmware/status':
          return reply(req, 'applied', '')
        case 'device/ports':
          later(stepMs, () => reply(req, 'applied', '', PORTS)) // a port scan takes a moment
          return
        case 'device/connect': {
          reply(req, 'accepted', '연결 요청 접수')
          if (body['role'] === 'mechanism') {
            later(stepMs, () => reply(req, 'applied', '모의 제어 연결'))
            return
          }
          const source = `sensor:${body['device_key']}`
          const port = body['port']
          link(source, 'connecting', port)
          later(stepMs, () => {
            link(source, 'connected', port, CHANNELS)
            reply(req, 'applied', `${port} 열림`)
            if (STREAMING_PORTS.includes(port)) later(stepMs, () => startStream(source))
            else later(stepMs * 2, () => link(source, 'no_data', port, CHANNELS))
          })
          return
        }
        case 'device/disconnect':
          if (body['role'] !== 'mechanism') {
            const source = `sensor:${body['device_key']}`
            stopStream(source)
            link(source, 'disconnected', body['port'])
          }
          reply(req, 'applied', '연결 끊기')
          return
        default:
          reply(req, 'rejected', '지원하지 않는 요청(모의 코어)')
      }
    },
    dispose() {
      streams.forEach(clearInterval)
      streams.clear()
      timers.forEach(clearTimeout)
      timers.clear()
      listeners.clear()
    }
  }
}
