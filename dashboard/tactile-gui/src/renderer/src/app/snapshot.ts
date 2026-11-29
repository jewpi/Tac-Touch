import type { AppState, Collector, Mechanism, SensorGroup } from '../state/app'
import { isInstallation, isProfile } from '../contracts/products'
import { isWorkspace, workspaceProblem } from '../contracts/workspace'
import { installedSensorInputFormat, isSensorInputFormat } from '../../../shared/sensorInputFormat.mjs'
export { isWorkspace, workspaceProblem } from '../contracts/workspace'

const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)

const identity = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value)
const integer = (value: unknown, min: number, max: number): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max
const channels = (value: unknown): value is number[] => Array.isArray(value) && value.length <= 256 && value.every((id) => integer(id, 0, 255)) && new Set(value).size === value.length

/** Validation for complete app/state snapshots before changing GUI state or the hydration marker. */
export function snapshotProblem(payload: Record<string, unknown>): string | null {
  const workspace = workspaceProblem(payload.workspace)
  if (workspace) return workspace
  if (!['live', 'replay', 'mock'].includes(String(payload.mode)) || !Array.isArray(payload.devices) || payload.devices.length > 256 ||
    !Array.isArray(payload.profiles) || payload.profiles.length > 1024 || !payload.profiles.every(isProfile) ||
    !Array.isArray(payload.installations) || payload.installations.length > 256 || !payload.installations.every(isInstallation)) return '앱 상태의 실행 모드·장치·프로필·설치 목록이 올바르지 않습니다'
  const devices = new Set<string>()
  for (const device of payload.devices) {
    if (!object(device) || !identity(device.device_key) || devices.has(device.device_key) || typeof device.port !== 'string' || device.port.length > 512 ||
      !['connecting', 'connected', 'no_data', 'disconnected'].includes(String(device.state)) || !channels(device.channels) ||
      !(device.detail == null || typeof device.detail === 'string' && device.detail.length <= 500) ||
      !(device.input_format == null || isSensorInputFormat(device.input_format)) ||
      !(device.generation === undefined || integer(device.generation, 0, Number.MAX_SAFE_INTEGER))) return '장치 식별·연결·채널 상태가 올바르지 않습니다'
    devices.add(device.device_key)
  }
  const profiles = new Set(payload.profiles.map((profile) => JSON.stringify([profile.id, profile.version])))
  const installations = new Set<string>()
  if (profiles.size !== payload.profiles.length) return '제품 프로필 ID·버전이 중복되었습니다'
  for (const installation of payload.installations) {
    if (installations.has(installation.device_key) || !profiles.has(JSON.stringify([installation.profile_id, installation.version]))) return '설치 대상이 중복되었거나 제품 프로필이 없습니다'
    installations.add(installation.device_key)
  }
  return null
}

/** Persist configuration only; measured values, connection state and chart history belong to the runtime. */
export function workspaceOf(state: AppState): { mechanisms: Mechanism[]; groups: SensorGroup[] } {
  return {
    mechanisms: state.mechanisms.map((m) => ({ ...m, control: { state: 'none', port: null } })),
    groups: state.manualGroups ?? state.groups.filter((g) => !g.product)
  }
}

export function disconnected(state: AppState): AppState {
  return {
    ...state, values: {}, traceFrames: {},
    collectors: state.collectors.map((c) => ({
      ...c, link: null, data: 'none', frame: undefined, linkInfo: undefined, lastFrameAt: null, frameTimes: [],
      linkGeneration: undefined, autoLayoutGeneration: undefined
    }))
  }
}

/** Apply the backend's authoritative device/install snapshot, preserving GUI-only drafts between snapshots. */
export function synchronize(state: AppState, payload: Record<string, unknown>, hydrateWorkspace: boolean, workspaceBaseline?: string): AppState {
  if (snapshotProblem(payload)) return state
  let mechanisms = state.mechanisms
  let manualGroups = state.manualGroups ?? state.groups.filter((group) => !group.product)
  const workspace = payload.workspace
  if (hydrateWorkspace && isWorkspace(workspace) &&
    (workspaceBaseline === undefined || JSON.stringify(workspaceOf(state)) === workspaceBaseline)) {
    mechanisms = structuredClone(workspace.mechanisms).map((m) => ({ ...m, control: { state: 'none', port: null } }))
    manualGroups = structuredClone(workspace.groups)
  }
  const profiles = Array.isArray(payload.profiles) ? payload.profiles.filter(isProfile) : []
  const installations = Array.isArray(payload.installations) ? payload.installations.filter(isInstallation) : []
  const devices = Array.isArray(payload.devices) ? payload.devices : []
  const invalidated = new Set<string>()
  const collectors = devices.flatMap((device): Collector[] => {
    if (!object(device) || typeof device.device_key !== 'string' || typeof device.port !== 'string') return []
    const previous = state.collectors.find((c) => c.key === device.device_key)
    const link = ['connecting', 'connected', 'no_data', 'disconnected'].includes(device.state as string) ? device.state as Collector['link'] : null
    const channels = Array.isArray(device.channels) ? device.channels.filter((id): id is number => Number.isSafeInteger(id)) : []
    if (!previous || previous.link !== 'connected' || link !== 'connected' || previous.port !== device.port || JSON.stringify(previous.channels) !== JSON.stringify(channels)) invalidated.add(device.device_key)
    const inputFormat = isSensorInputFormat(device.input_format) ? device.input_format :
      previous?.inputFormat ?? installedSensorInputFormat(device.device_key, profiles, installations) ?? 'csv'
    const linkGeneration = payload.mode === 'live' && link !== 'disconnected' && typeof device.generation === 'number'
      ? device.generation : undefined
    return [{ ...(previous ?? { name: device.device_key, info: '', layout: [], lastFrameAt: null, data: 'none' as const }),
      key: device.device_key, port: device.port, inputFormat, link, linkGeneration, channels,
      ...(link !== 'connected' ? { data: 'none' as const, frame: undefined, frameTimes: [] } : {}) }]
  })
  const productGroups: SensorGroup[] = []
  for (const installation of installations) {
    const profile = profiles.find((p) => p.id === installation.profile_id && p.version === installation.version)
    if (!profile) continue
    for (const name of new Set(profile.sensors.map((s) => s.group))) {
      const sensors = profile.sensors.filter((s) => s.group === name).sort((a, b) => a.row - b.row || a.col - b.col)
      const mechanismId = mechanisms.some((m) => m.id === installation.mechanism_id) ? installation.mechanism_id : null
      productGroups.push({
        id: `profile:${installation.device_key}:${name}`, name: `${profile.name} · ${name}`, board: installation.device_key,
        channels: sensors.map((s) => s.channel_id), kinds: {}, rows: Math.max(...sensors.map((s) => s.row)) + 1,
        cols: Math.max(...sensors.map((s) => s.col)) + 1, mechanismId, link: mechanismId ? installation.mount.link : null,
        mount: mechanismId ? { ...installation.mount, face: '+Z' } : null,
        product: { profile_id: profile.id, version: profile.version, sensors }
      })
    }
  }
  const assignedBoards = new Set(installations.map((i) => i.device_key))
  const groups = [...manualGroups.filter((g) => !assignedBoards.has(g.board)), ...productGroups]
  const productSignature = (items: SensorGroup[], board: string): string => JSON.stringify(items.filter((group) => group.board === board && group.product)
    .map((group) => ({ id: group.id, product: group.product, mount: group.mount })).sort((a, b) => a.id.localeCompare(b.id)))
  for (const collector of collectors)
    if (productSignature(state.groups, collector.key) !== productSignature(groups, collector.key)) invalidated.add(collector.key)
  const refreshed = collectors.map((collector) => invalidated.has(collector.key)
    ? { ...collector, data: 'none' as const, frame: undefined, lastFrameAt: null, frameTimes: [], inputError: undefined }
    : collector)
  const keep = <T,>(values: Record<string, T>): Record<string, T> => Object.fromEntries(Object.entries(values).filter(([key]) =>
    !invalidated.has(key) && collectors.some((c) => c.key === key && c.link === 'connected')))
  return { ...state, mechanisms, groups, manualGroups, collectors: refreshed, values: keep(state.values), traceFrames: keep(state.traceFrames) }
}
