import { GuiMcpError } from '../../../../shared/mcpGuiError.mjs'
import type { GuiMcpCommand, GuiMcpWorkspaceMountCommand } from '../../../../shared/mcpGui.mjs'
import { feedbackPartId, type MyFeedbackPart } from '../../../../shared/myFeedback'
import { visualOf, type AppState, type Mechanism, type MountOn } from '../../state/app'
import { feedbackSourcesForModel } from '../../state/feedback'

export function describeWorkspaceMount(mount?: MountOn | null) {
  if (!mount) return null
  const zero: [number, number, number] = [0, 0, 0]
  return { parentMechanismId: mount.id, link: mount.link, positionMm: mount.xyz ?? zero, rotationDeg: mount.rpy ?? zero }
}

function workspaceMechanism(state: AppState, id: string): Mechanism {
  const item = state.mechanisms.find((mechanism) => mechanism.id === id)
  if (!item) throw new GuiMcpError('MODEL_NOT_FOUND', '작업 공간에서 지정한 기구를 찾을 수 없습니다.')
  return item
}

export function readMyPartSource(mechanism: Mechanism, partId: string): string | null {
  const sources = mechanism.myFeedbackSources
  return sources && Object.hasOwn(sources, partId) ? sources[partId] : null
}

export function planMyFeedbackAssignment(
  state: AppState,
  command: Extract<GuiMcpCommand, { kind: 'assign_mechanism_feedback' }>,
  verified: { modelId: string; parts: readonly MyFeedbackPart[] }
) {
  const target = workspaceMechanism(state, command.mechanismId)
  if (visualOf(target) !== verified.modelId || !verified.modelId.startsWith('my:')) {
    throw new GuiMcpError('GUI_BUSY', '작업 공간의 MY 기구가 변경됐습니다. get_gui_context로 다시 확인하세요.')
  }
  const partId = command.partId
  if (!partId) throw new GuiMcpError('TARGET_REQUIRED', 'MY 기구의 부품 ID를 get_mechanism_model에서 확인하세요.')
  const part = verified.parts.find((candidate) => feedbackPartId(candidate) === partId)
  if (!part) throw new GuiMcpError('INVALID_ARGUMENTS', '현재 MY 기구에 해당하는 피드백 부품 ID가 없습니다.')
  const source = command.mode === 'manual' ? null : command.source
  if (command.mode === 'auto' || source === undefined) {
    throw new GuiMcpError('INVALID_ARGUMENTS', 'MY 기구의 부품에는 관측 출처 또는 manual을 지정하세요.')
  }
  if (source !== null && !feedbackSourcesForModel(state, part.model).some((candidate) => candidate.id === source)) {
    throw new GuiMcpError('INVALID_ARGUMENTS', '부품과 호환되는 관측 출처를 get_gui_context에서 확인하세요.')
  }
  if (source !== null && verified.parts.some((candidate) =>
    candidate !== part && readMyPartSource(target, feedbackPartId(candidate)) === source)) {
    throw new GuiMcpError('INVALID_ARGUMENTS', '선택한 출처는 같은 MY 기구의 다른 부품에서 사용 중입니다.')
  }
  return { part, action: { type: 'mechanism/my-feedback', id: target.id, partId, source } as const }
}

export function planWorkspaceMount(state: AppState, command: GuiMcpWorkspaceMountCommand,
  verified?: { modelId: string; link: string }) {
  const child = workspaceMechanism(state, command.childMechanismId)
  if (command.kind === 'detach_workspace_mechanism') {
    return { type: 'mechanism/mount', id: child.id, parent: null } as const
  }
  const current = child.parent
  if (command.kind === 'update_workspace_mount' && !current) {
    throw new GuiMcpError('TARGET_REQUIRED', '먼저 작업 공간에서 기구를 장착하세요.')
  }
  const mount = command.kind === 'attach_workspace_mechanism'
    ? { id: command.parentMechanismId, link: command.link }
    : current!
  const parent = workspaceMechanism(state, mount.id)
  if (!visualOf(parent) || !visualOf(child)) {
    throw new GuiMcpError('INVALID_ARGUMENTS', '3D 모델이 있는 작업 공간 기구를 지정하세요.')
  }
  if (parent.id === child.id || parent.parent || state.mechanisms.some((item) => item.parent?.id === child.id)) {
    throw new GuiMcpError('INVALID_ARGUMENTS', '자기 자신과 여러 단계의 기구 장착은 지원하지 않습니다.')
  }
  if (command.kind === 'attach_workspace_mechanism' && (verified?.modelId !== visualOf(parent) || verified?.link !== mount.link)) {
    throw new GuiMcpError('INVALID_ARGUMENTS', '현재 부모 기구의 URDF 링크를 확인하세요.')
  }
  // Preserve the current offsets for retries and partial transform updates on the same link.
  const sameMount = current?.id === mount.id && current.link === mount.link ? current : null
  const xyz = command.positionMm ?? sameMount?.xyz
  const rpy = command.rotationDeg ?? sameMount?.rpy
  return { type: 'mechanism/mount', id: child.id, parent: { id: mount.id, link: mount.link, ...(xyz && { xyz }), ...(rpy && { rpy }) } } as const
}

/** Identify the exact effects before removing a disconnected workspace model. */
export function planMcpMechanismRemoval(state: AppState, mechanismId: string) {
  const target = workspaceMechanism(state, mechanismId)
  if (target.control.state !== 'none') throw new GuiMcpError('GUI_BUSY', '제어 연결이 있는 기구는 MCP로 제거할 수 없습니다.')
  return {
    detachedSensorIds: [...new Set([...state.groups, ...(state.manualGroups ?? [])]
      .filter((group) => group.mechanismId === mechanismId).map((group) => group.id))],
    detachedMechanismIds: state.mechanisms.filter((item) => item.parent?.id === mechanismId).map((item) => item.id)
  }
}
