import type { MountOn } from '../../state/app'
import { SENSOR_LINK } from '../../viewer/composeUrdf'
import type { ModelAssets } from '../../viewer/robotModel'
import { GuiMcpError } from '../../../../shared/mcpGuiError.mjs'

export type Triple = [number, number, number]

interface SavedEditMetadata {
  name: string
  createdAt: string
  revision: string
  parts: string[]
  modelId: `my:${string}`
}

export interface SavedMountEditSource extends SavedEditMetadata {
  urdf: string
}

export interface SavedEditSource extends SavedEditMetadata {
  assets: ModelAssets
}

export interface SavedMount {
  joint: string
  parent: string
  child: string
  xyz: Triple
  rpy: Triple
}

export interface SavedMechanismDraft {
  kind: 'saved'
  id: string
  name: string
  source: SavedEditSource
  selected: SavedMount
  mount: MountOn
}

function parseUrdf(urdf: string): XMLDocument {
  const xml = new DOMParser().parseFromString(urdf, 'text/xml')
  if (xml.documentElement.tagName !== 'robot' || xml.querySelector('parsererror')) throw new Error('저장된 MY 기구의 URDF가 올바르지 않습니다.')
  return xml
}

function vector(text: string | null | undefined, convert: (value: number) => number): Triple {
  if (text == null) return [0, 0, 0]
  const values = text.trim().split(/\s+/).map(Number).map(convert)
  if (values.length !== 3 || !values.every(Number.isFinite)) throw new Error('저장된 장착 위치·회전 값이 올바르지 않습니다.')
  return [values[0], values[1], values[2]]
}

function findJoint(xml: XMLDocument, name: string): Element {
  const joints = [...xml.documentElement.children].filter((element) => element.tagName === 'joint' && element.getAttribute('name') === name)
  if (joints.length !== 1 || joints[0].getAttribute('type') !== 'fixed') {
    throw new GuiMcpError('INVALID_ARGUMENTS', `저장된 고정 장착 관절을 찾을 수 없습니다: ${name}`)
  }
  return joints[0]
}

function describeMount(xml: XMLDocument, name: string): SavedMount {
  const joint = findJoint(xml, name)
  const parent = joint.querySelector('parent')?.getAttribute('link')
  const child = joint.querySelector('child')?.getAttribute('link')
  const links = new Set([...xml.documentElement.children].filter((element) => element.tagName === 'link').map((element) => element.getAttribute('name')))
  if (!parent || !child || !links.has(parent) || !links.has(child) || SENSOR_LINK.test(child)) {
    throw new GuiMcpError('INVALID_ARGUMENTS', `수정할 수 있는 기구 장착 관절이 아닙니다: ${name}`)
  }
  const origin = joint.querySelector('origin')
  return {
    joint: name, parent, child,
    xyz: vector(origin?.getAttribute('xyz'), (value) => value * 1000),
    rpy: vector(origin?.getAttribute('rpy'), (value) => value * (180 / Math.PI))
  }
}

export function readSavedMount(urdf: string, name: string): SavedMount {
  return describeMount(parseUrdf(urdf), name)
}

/** Read just the revision and URDF for an edit that will be saved without opening a 3D preview. */
export async function loadSavedMountEdit(name: string, mountJoint?: string): Promise<{ source: SavedMountEditSource; mount: SavedMount }> {
  const desktop = window.desktop
  if (!desktop) throw new Error('앱에서만 MY 기구를 편집할 수 있습니다.')
  const details = await desktop.readMyMechanismDetails(name).catch((error: unknown) => {
    if (String(error).includes('MY_NOT_FOUND')) throw new GuiMcpError('MODEL_NOT_FOUND', `저장된 MY 기구를 찾을 수 없습니다: ${name}`)
    throw error
  })
  const modelId = `my:${details.name}` as const
  const xml = parseUrdf(details.urdf)
  if (details.mountJoint && mountJoint && details.mountJoint !== mountJoint) {
    throw new GuiMcpError('INVALID_ARGUMENTS', `이 기구에 등록된 장착 관절은 ${details.mountJoint}입니다.`)
  }
  const specified = mountJoint ?? details.mountJoint
  const candidates = specified ? [specified] : [...xml.documentElement.children].flatMap((element) => {
    const joint = element.getAttribute('name')
    const child = element.querySelector('child')?.getAttribute('link')
    return element.tagName === 'joint' && element.getAttribute('type') === 'fixed' && joint?.endsWith('_mount') && child && !SENSOR_LINK.test(child) ? [joint] : []
  })
  if (candidates.length !== 1) {
    throw new GuiMcpError(candidates.length ? 'TARGET_AMBIGUOUS' : 'TARGET_REQUIRED',
      candidates.length ? `편집할 mountJoint를 지정하세요: ${candidates.join(', ')}` : '저장된 MY 기구에서 편집할 장착 관절을 찾지 못했습니다.')
  }
  const mount = describeMount(xml, candidates[0])
  return {
    source: { name: details.name, createdAt: details.createdAt, revision: details.revision, parts: details.parts, modelId, urdf: details.urdf },
    mount
  }
}

export async function loadSavedEdit(name: string, mountJoint?: string): Promise<{ source: SavedEditSource; mount: SavedMount }> {
  const desktop = window.desktop
  if (!desktop) throw new Error('앱에서만 MY 기구를 편집할 수 있습니다.')
  const { source: { urdf, ...metadata }, mount } = await loadSavedMountEdit(name, mountJoint)
  const assets = await desktop.readModel(metadata.modelId)
  const after = await desktop.readMyMechanismDetails(metadata.name)
  if (assets.urdf !== urdf || after.revision !== metadata.revision) {
    throw new GuiMcpError('SAVED_MECHANISM_CHANGED', '편집할 MY 기구가 읽는 동안 변경됐습니다. 다시 열어 주세요.')
  }
  return { source: { ...metadata, assets }, mount }
}

function updatedSavedUrdf(urdf: string, selected: SavedMount, mount: MountOn, copyName?: string): string {
  if (mount.link !== selected.parent) throw new Error('저장된 기구의 장착 링크는 유지해야 합니다.')
  const xyz = mount.xyz ?? selected.xyz
  const rpy = mount.rpy ?? selected.rpy
  const xyzChanged = xyz.some((value, index) => value !== selected.xyz[index])
  const rpyChanged = rpy.some((value, index) => value !== selected.rpy[index])
  if (!xyzChanged && !rpyChanged && copyName === undefined) return urdf
  const xml = parseUrdf(urdf)
  if (copyName !== undefined) xml.documentElement.setAttribute('name', copyName)
  if (xyzChanged || rpyChanged) {
    const joint = findJoint(xml, selected.joint)
    const origin = joint.querySelector('origin') ?? joint.appendChild(xml.createElement('origin'))
    const setVector = (attribute: string, original: Triple, next: Triple, scale: number): void => {
      const tokens = origin.getAttribute(attribute)?.trim().split(/\s+/) ?? ['0', '0', '0']
      origin.setAttribute(attribute, next.map((value, index) => value === original[index] ? tokens[index] : String(value * scale)).join(' '))
    }
    // Keep the original tokens for unchanged axes to avoid a degrees↔radians round trip.
    if (xyzChanged) setVector('xyz', selected.xyz, xyz, 1 / 1000)
    if (rpyChanged) setVector('rpy', selected.rpy, rpy, Math.PI / 180)
  }
  return new XMLSerializer().serializeToString(xml)
}

export function updatedSavedAssets(source: SavedEditSource, selected: SavedMount, mount: MountOn): ModelAssets {
  const urdf = updatedSavedUrdf(source.assets.urdf, selected, mount)
  return urdf === source.assets.urdf ? source.assets : { ...source.assets, urdf }
}

export function buildSavedEditRequest(name: string, source: SavedEditSource | SavedMountEditSource, selected: SavedMount, mount: MountOn, replaceOriginal?: boolean) {
  const sourceUrdf = 'assets' in source ? source.assets.urdf : source.urdf
  return {
    name, sourceName: source.name, sourceRevision: source.revision,
    urdf: updatedSavedUrdf(sourceUrdf, selected, mount, name === source.name ? undefined : name),
    mountJoint: selected.joint, replaceOriginal
  }
}
