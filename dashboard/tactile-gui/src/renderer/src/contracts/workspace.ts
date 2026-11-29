// Persisted GUI configuration contract; this module has no React, Electron or runtime state dependency.
import type { Mechanism, SensorGroup } from '../state/app'
import { isFeedbackPartId, MAX_MY_FEEDBACK_PARTS } from '../../../shared/myFeedback'

const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)

export interface Workspace { mechanisms: (Omit<Mechanism, 'control'> & { control?: Mechanism['control'] })[]; groups: SensorGroup[] }
const text = (value: unknown, max = 128): value is string => typeof value === 'string' && !!value.trim() && value.length <= max
const identity = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value)
export const isFeedbackSource = (value: unknown): value is string => typeof value === 'string' && /^(robot|gripper):[A-Za-z0-9_-]{1,64}$/.test(value)
function validMyFeedbackSources(value: unknown): boolean {
  if (!object(value)) return false
  const entries = Object.entries(value)
  return entries.length <= MAX_MY_FEEDBACK_PARTS && entries.every(([part, source]) => isFeedbackPartId(part) && isFeedbackSource(source)) &&
    new Set(entries.map(([, source]) => source)).size === entries.length
}
const integer = (value: unknown, min: number, max: number): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max
const vector = (value: unknown): boolean => Array.isArray(value) && value.length === 3 && value.every((n) => typeof n === 'number' && Number.isFinite(n))
const nullableText = (value: unknown): boolean => value === null || text(value)
const stringList = (value: unknown): value is string[] => Array.isArray(value) && value.length <= 256 && value.every((item) => text(item))
const channels = (value: unknown, minimum = 0): value is number[] => Array.isArray(value) && value.length >= minimum && value.length <= 256 &&
  value.every((id) => integer(id, 0, 255)) && new Set(value).size === value.length

/** A complete workspace is accepted together; invalid entries must not disappear during hydration or autosave. */
export function workspaceProblem(value: unknown): string | null {
  if (!object(value) || Object.keys(value).some((key) => !['mechanisms', 'groups'].includes(key)) ||
    !Array.isArray(value.mechanisms) || value.mechanisms.length > 64 || !Array.isArray(value.groups) || value.groups.length > 256) return '작업 구성은 기구 64개·센서 그룹 256개 이내의 배열이어야 합니다'
  try {
    const json = JSON.stringify(value, (_key, item: unknown) => {
      if (typeof item === 'number' && !Number.isFinite(item)) throw new Error('nonfinite')
      return item
    })
    if (new TextEncoder().encode(json).length > 48 * 1024) return '작업 구성은 48 KiB 이하여야 합니다'
  } catch { return '작업 구성에 JSON으로 저장할 수 없는 값이 있습니다' }
  const mechanisms = new Map<string, Record<string, unknown>>()
  for (const m of value.mechanisms) {
    if (!object(m) || !identity(m.id) || mechanisms.has(m.id) || !text(m.name, 120) || !text(m.model, 160) || !stringList(m.links)) return '기구 ID·이름·모델·링크 목록이 올바르지 않습니다'
    if (m.control !== undefined && (!object(m.control) || !['none', 'connecting', 'mock'].includes(String(m.control.state)) ||
      !(m.control.port === null || text(m.control.port, 512)))) return '기구 제어 연결 형식이 올바르지 않습니다'
    if (m.feedbackSource !== undefined && m.feedbackSource !== null && !isFeedbackSource(m.feedbackSource)) return '기구 피드백 출처가 올바르지 않습니다'
    if (m.myFeedbackSources !== undefined && (!m.model.startsWith('my:') || !validMyFeedbackSources(m.myFeedbackSources))) return 'MY 기구 부품별 피드백 출처가 올바르지 않습니다'
    if (m.emptied !== undefined && !stringList(m.emptied)) return '기구 센서 자리 목록이 올바르지 않습니다'
    if (m.parent != null && (!object(m.parent) || !identity(m.parent.id) || !text(m.parent.link) ||
      (m.parent.xyz !== undefined && !vector(m.parent.xyz)) || (m.parent.rpy !== undefined && !vector(m.parent.rpy)))) return '기구 장착 위치·회전이 올바르지 않습니다'
    mechanisms.set(m.id, m)
  }
  for (const [id, mechanism] of mechanisms) {
    if (!object(mechanism.parent)) continue
    const parent = mechanisms.get(mechanism.parent.id as string)
    if (!parent || mechanism.parent.id === id || parent.parent != null) return '기구 장착 대상이 없거나 자기 참조·중첩 장착입니다'
  }
  const ids = new Set<string>()
  const occupied = new Set<string>()
  for (const g of value.groups) {
    if (!object(g) || !identity(g.id) || ids.has(g.id) || !text(g.name, 120) || !identity(g.board) || !channels(g.channels, 1) ||
      !integer(g.rows, 1, 256) || !integer(g.cols, 1, 256) || g.channels.length > g.rows * g.cols ||
      !object(g.kinds) || Object.keys(g.kinds).length > 256 || !Object.entries(g.kinds).every(([id, kind]) => /^(0|[1-9][0-9]*)$/.test(id) && integer(Number(id), 0, 255) &&
        ['shear', 'pressure', 'force', 'vibration', 'temperature'].includes(String(kind)))) return '센서 그룹 ID·채널·격자·종류가 올바르지 않습니다'
    for (const id of g.channels) {
      const channel = `${g.board}:${id}`
      if (occupied.has(channel)) return '같은 보드의 채널이 여러 센서 그룹에 중복 배정되었습니다'
      occupied.add(channel)
    }
    if (g.product !== undefined) return '제품 센서 배치는 작업 구성 대신 제품 프로필·설치 설정으로 저장해야 합니다'
    if (!(g.mechanismId === null || identity(g.mechanismId) && mechanisms.has(g.mechanismId)) || !nullableText(g.link)) return '센서 그룹의 장착 기구·링크가 올바르지 않습니다'
    if (g.mount != null && (!object(g.mount) || !text(g.mount.link) || !['+X', '-X', '+Y', '-Y', '+Z', '-Z'].includes(String(g.mount.face)) ||
      !vector(g.mount.position) || !vector(g.mount.rotation) || !g.mechanismId || g.link !== g.mount.link)) return '센서 장착 위치·회전·링크가 올바르지 않습니다'
    if (g.slot !== undefined && !nullableText(g.slot)) return '센서 자리 링크가 올바르지 않습니다'
    ids.add(g.id)
  }
  return null
}
export const isWorkspace = (value: unknown): value is Workspace => workspaceProblem(value) === null
