// In-memory application services for the development transport. No hardware or file writes.
import { workspaceProblem } from '../contracts/workspace'
import { isInstallation, isProfile, type Installation, type ProductProfile } from '../contracts/products'
import type { ApplicationMessage, ChannelSample, LinkState, Req, Res } from '../contracts/protocol'

type RecordState = { state: 'idle' | 'recording' | 'error'; active: boolean; duration_us: number; recording_id: string | null; events: number; dropped: number; detail: string }
type Device = { device_key: string; port: string; state: LinkState; channels: number[]; detail: string | null }
type Recorded = { metadata: Record<string, unknown>; events: ApplicationMessage[] }
const clone = <T,>(value: T): T => structuredClone(value)
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
const key = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value)
const profileKey = (id: string, version: string): string => JSON.stringify([id, version])
const nowUs = (): number => Math.round(performance.now() * 1000)

function checkedProfile(value: unknown): ProductProfile {
  if (!isProfile(value) || !key(value.id) || !/^[A-Za-z0-9_.-]{1,64}$/.test(value.version) || ['.', '..'].includes(value.version) ||
    !value.name.trim() || value.name.length > 120 || value.sensors.length < 1 || value.sensors.length > 256) throw new Error('제품 프로필 형식 오류')
  const ids = new Set<string>(), channels = new Set<number>(), cells = new Set<string>()
  for (const sensor of value.sensors) {
    const cell = JSON.stringify([sensor.group, sensor.row, sensor.col])
    if (!key(sensor.sensor_id) || !key(sensor.group) || [sensor.channel_id, sensor.row, sensor.col].some((n) => n > 255) ||
      ids.has(sensor.sensor_id) || channels.has(sensor.channel_id) || cells.has(cell)) throw new Error('센서 ID·채널·격자 칸 오류 또는 중복')
    ids.add(sensor.sensor_id); channels.add(sensor.channel_id); cells.add(cell)
  }
  return clone(value)
}

export function createMockApplication(options: {
  publish: (topic: 'app/state' | 'record/state' | 'config/layout', payload: Record<string, unknown>) => void
  reply: (req: Req, status: Res['status'], detail: string, result?: unknown) => void
  maxRecordedEvents: number
}): {
  publishState(): void
  handle(req: Req): boolean
  updateDevice(device: Device): void
  device(key: string): Device | undefined
  transform(device: string, sample: ChannelSample): ChannelSample
  observe(message: ApplicationMessage): void
} {
  const devices = new Map<string, Device>()
  const profiles = new Map<string, ProductProfile>()
  const installations = new Map<string, Installation>()
  const recordings = new Map<string, Recorded>()
  let workspace: Record<string, unknown> = { mechanisms: [], groups: [] }
  let recording: RecordState = { state: 'idle', active: false, duration_us: 0, recording_id: null, events: 0, dropped: 0, detail: '' }
  let active: Recorded | null = null
  const currentRecordState = (): RecordState => ({ ...recording, active: !!active, duration_us: active ? Math.max(0, nowUs() - Number(active.metadata.started_t_host_us)) : recording.duration_us })
  const snapshot = (): Record<string, unknown> => clone({
    mode: 'mock', devices: [...devices.values()], profiles: [...profiles.values()],
    installations: [...installations.values()], recording: currentRecordState(), recording_dir: null, workspace
  })
  const publish = (): void => options.publish('app/state', snapshot())
  const recordState = (): void => options.publish('record/state', currentRecordState())
  const layout = (): Record<string, unknown> => ({
    layout_version: [...installations.values()].map((i) => `${i.device_key}:${i.profile_id}@${i.version}`).join('|') || 'unconfigured',
    estimated: false,
    channels: [...installations.values()].flatMap((i) => profiles.get(profileKey(i.profile_id, i.version))!.sensors.map((sensor) => ({
      ...clone(sensor), source: `sensor:${i.device_key}`, tip: `${i.device_key}/${sensor.group}`
    }))), installations: clone([...installations.values()])
  })
  const getProfile = (id: unknown, version: unknown): ProductProfile => {
    if (typeof id !== 'string' || typeof version !== 'string') throw new Error('프로필 ID와 버전 필요')
    const profile = profiles.get(profileKey(id, version))
    if (!profile) throw new Error('저장된 프로필 버전을 찾을 수 없음')
    return clone(profile)
  }
  const profileRequest = (body: Record<string, unknown>): unknown => {
    if (body.action === 'list') return clone([...profiles.values()])
    if (body.action === 'get') return getProfile(body.profile_id, body.version)
    if (body.action === 'validate' || body.action === 'save') {
      const profile = checkedProfile(body.profile)
      if (body.action === 'save') {
        const id = profileKey(profile.id, profile.version), old = profiles.get(id)
        if (old && JSON.stringify(old) !== JSON.stringify(profile)) throw new Error('이미 저장된 버전은 수정할 수 없음. 새 버전으로 저장')
        profiles.set(id, profile)
        publish()
      }
      return clone(profile)
    }
    if (body.action === 'unapply') {
      if (active) throw new Error('기록 종료 후 프로필을 해제할 수 있음')
      if (!key(body.device_key)) throw new Error('장치 식별자 필요')
      installations.delete(body.device_key)
      const currentLayout = layout()
      options.publish('config/layout', currentLayout)
      publish()
      return { device_key: body.device_key, layout: currentLayout }
    }
    if (body.action === 'apply') {
      if (active) throw new Error('기록 종료 후 프로필을 적용할 수 있음')
      if (!isInstallation(body) || !key(body.device_key) || !body.mount.link) throw new Error('설치 설정 형식 오류')
      const profile = getProfile(body.profile_id, body.version)
      const device = devices.get(body.device_key)
      if (!device || device.state !== 'connected') throw new Error('연결된 수집 보드 필요')
      if (profile.input_format !== 'csv_v2') throw new Error('모의 보드는 csv_v2 프로필만 지원')
      if (profile.sensors.some((sensor) => !device.channels.includes(sensor.channel_id))) throw new Error('보드에 없는 채널')
      const installation: Installation = clone({ profile_id: body.profile_id, version: body.version, device_key: body.device_key,
        mechanism_id: body.mechanism_id, gripper_id: body.gripper_id, mount: body.mount })
      installations.set(body.device_key, installation)
      const currentLayout = layout()
      options.publish('config/layout', currentLayout)
      publish()
      return { installation, layout: currentLayout }
    }
    throw new Error('지원하지 않는 프로필 작업')
  }
  const recordRequest = (body: Record<string, unknown>): unknown => {
    if (body.action === 'status') return currentRecordState()
    if (body.action === 'list') return [...recordings.values()].map(({ metadata }) => {
      const { snapshot: _snapshot, ...rest } = metadata
      return clone(rest)
    })
    if (body.action === 'start') {
      if (active) throw new Error('진행 중인 기록을 먼저 종료해야 함')
      const id = `mock-${crypto.randomUUID()}`
      active = { metadata: { schema_version: 1, id, recording_id: id, started_at: new Date().toISOString(), started_t_host_us: nowUs(), snapshot: snapshot(), complete: false, events: 0, dropped: 0 }, events: [] }
      recordings.set(id, active)
      // Bound completed history too; the mock is intentionally an in-memory session.
      while (recordings.size > 10) recordings.delete(recordings.keys().next().value!)
      recording = { state: 'recording', active: true, duration_us: 0, recording_id: id, events: 0, dropped: 0, detail: '' }
      recordState(); publish()
      return currentRecordState()
    }
    if (body.action === 'stop') {
      if (active) {
        recording = currentRecordState()
        const complete = recording.state !== 'error' && recording.dropped === 0
        active.metadata = { ...active.metadata, ended_at: new Date().toISOString(), complete, events: recording.events, dropped: recording.dropped, duration_us: recording.duration_us, detail: recording.detail }
        if (complete) recording = { ...recording, state: 'idle' }
        active = null
        recording = { ...recording, active: false }
      }
      recordState(); publish()
      return currentRecordState()
    }
    if (body.action === 'get') {
      const offset = body.offset ?? 0, limit = body.limit ?? 500
      if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0 || typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1 || limit > 1000) throw new Error('offset >= 0, limit은 1~1000 정수')
      const record = typeof body.recording_id === 'string' ? recordings.get(body.recording_id) : undefined
      if (!record) throw new Error('기록을 찾을 수 없음')
      if (record === active) throw new Error('기록 종료 후 읽을 수 있음')
      const events = record.events.slice(offset, offset + limit), total = record.events.length
      return clone({ metadata: record.metadata, events, total, next_offset: offset + events.length < total ? offset + events.length : null })
    }
    throw new Error('지원하지 않는 기록 작업')
  }

  return {
    publishState: publish,
    handle(req) {
      if (!['app/state', 'app/workspace', 'profile/request', 'record/request', 'control/request', 'scenario/request', 'device/forget'].includes(req.kind)) return false
      try {
        let result: unknown
        if (req.kind === 'app/state') { publish(); result = snapshot() }
        else if (req.kind === 'device/forget') {
          if (req.body.role !== 'collector' || !key(req.body.device_key)) throw new Error('수집 보드 식별자가 필요합니다')
          const device = devices.get(req.body.device_key)
          if (device && device.state !== 'disconnected') throw new Error('연결을 해제한 뒤 장치를 제거하세요')
          const forgotten = devices.delete(req.body.device_key)
          publish(); result = { device_key: req.body.device_key, forgotten }
        }
        else if (req.kind === 'profile/request') result = profileRequest(req.body)
        else if (req.kind === 'record/request') result = recordRequest(req.body)
        else if (req.kind === 'scenario/request' && req.body.action === 'list') result = { scenarios: [] }
        else if (req.kind === 'scenario/request' && req.body.action === 'status') result = { runs: [], launcher_alive: false }
        else if (req.kind === 'control/request' && req.body.action === 'status') result = {}
        else if (req.kind === 'app/workspace') {
          if (req.body.action === 'save') {
            const problem = workspaceProblem(req.body.workspace)
            if (problem || !object(req.body.workspace)) throw new Error(problem ?? 'workspace 형식 오류')
            workspace = clone(req.body.workspace)
            publish()
          } else if (req.body.action !== 'get') throw new Error('지원하지 않는 workspace 작업')
          result = clone(workspace)
        } else throw new Error('구동·시나리오 실행은 이 모의 코어에서 지원하지 않음')
        options.reply(req, 'applied', '모의 앱 응답', result)
      } catch (error) { options.reply(req, 'rejected', error instanceof Error ? error.message : String(error)) }
      return true
    },
    device: (id) => devices.get(id),
    updateDevice(device) { devices.set(device.device_key, clone(device)); publish() },
    transform(id, sample) {
      const installation = installations.get(id)
      const sensor = installation && profiles.get(profileKey(installation.profile_id, installation.version))?.sensors.find((s) => s.channel_id === sample.channel_id)
      return sensor ? { ...sample, tip_dx: sample.dx === null ? null : sample.dx * sensor.x_sign, tip_dy: sample.dy === null ? null : sample.dy * sensor.y_sign } : sample
    },
    observe(message) {
      if (!active || message.topic === 'app/state' || message.topic === 'record/state') return
      if (recording.state === 'error' || active.events.length >= options.maxRecordedEvents) {
        recording = { ...recording, state: 'error', dropped: recording.dropped + 1, detail: '모의 기록 메모리 한도 초과' }
      } else {
        active.events.push(clone(message))
        recording = { ...recording, events: active.events.length }
      }
      recordState()
    }
  }
}
