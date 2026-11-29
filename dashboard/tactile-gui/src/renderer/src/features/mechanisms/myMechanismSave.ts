import type { MountOn, SensorGroup } from '../../state/app'
import { loadAssets } from '../../viewer/assets'
import { composeUrdf, DISPLAY_ROOT, freePrefix, urdfNames } from '../../viewer/composeUrdf'
import { defaultRobotPose, type ModelAssets, type ModelKind } from '../../viewer/robotModel'
import { resolveMyFeedbackParts } from '../../viewer/myFeedbackParts'
import { MY_FEEDBACK_JOINTS, type MyFeedbackPart } from '../../../../shared/myFeedback'

export type MyMechanismSaveRequest = Parameters<NonNullable<Window['desktop']>['saveMyMechanism']>[0]
export type ModelDefinition = Pick<ModelAssets, 'urdf' | 'pose' | 'sensors' | 'feedbackParts'>

interface SavePart {
  kind: ModelKind
  pose: Record<string, number>
  sensors?: SensorGroup[]
  definition?: ModelDefinition
}

export interface WorkspaceAssemblySnapshot {
  base: SavePart
  attachment?: SavePart & { mount: MountOn }
}

export type CaptureWorkspaceAssembly = (result: WorkspaceAssemblySnapshot | Error) => void

export async function loadDefaultMechanismPose(kind: ModelKind, definition?: ModelDefinition): Promise<Record<string, number>> {
  return defaultRobotPose(kind, definition ? { ...definition, meshes: {} } : await loadAssets(kind))
}

function feedbackPartsFor(kind: ModelKind, definition: ModelDefinition): MyFeedbackPart[] {
  if (kind === 'nova2' || kind === 'ag95') {
    return [{ model: kind, joints: Object.fromEntries(MY_FEEDBACK_JOINTS[kind].map((joint) => [joint, joint])) }]
  }
  return kind.startsWith('my:') ? definition.feedbackParts ?? resolveMyFeedbackParts(definition.urdf) : []
}

export async function buildMyMechanismSaveRequest(
  name: string,
  base: SavePart,
  attachment?: SavePart & { mount: MountOn }
): Promise<MyMechanismSaveRequest> {
  const [baseAssets, partAssets] = await Promise.all([
    base.definition ?? loadAssets(base.kind),
    attachment ? attachment.definition ?? loadAssets(attachment.kind) : null
  ])
  // Prefix the mounted model's links, joints and sensor slots together. The prefix cannot collide with the base.
  const prefix = attachment && partAssets
    ? freePrefix(new Set(urdfNames(baseAssets.urdf)), urdfNames(partAssets.urdf), `${attachment.kind.replace(/\W/g, '_')}_`) : ''
  const baseSensors = base.sensors ?? []
  const partSensors = attachment?.sensors ?? []
  // A live sensor on a saved plate changes its board and channels without creating a duplicate URDF plate.
  const live = [
    ...baseSensors.flatMap((group) => group.mount && !group.slot ? [{ group, mount: group.mount, link: group.mount.link }] : []),
    ...partSensors.flatMap((group) => group.mount && !group.slot ? [{ group, mount: group.mount, link: `${prefix}${group.mount.link}` }] : [])
  ]
  const composed = composeUrdf(
    name,
    { model: base.kind, urdf: baseAssets.urdf, root: DISPLAY_ROOT[base.kind] ?? '' },
    attachment && partAssets ? {
      part: { model: attachment.kind, urdf: partAssets.urdf, root: DISPLAY_ROOT[attachment.kind] ?? '' },
      prefix,
      mount: attachment.mount
    } : null,
    live.map(({ group, mount, link }) => ({ name: group.name, link, rows: group.rows, cols: group.cols, mount }))
  )
  const filled = (saved: MySensorInfo, groups: SensorGroup[]): MySensorInfo => {
    const group = groups.find((candidate) => candidate.slot === saved.link)
    return group ? { ...saved, board: group.board, channels: group.channels } : saved
  }
  const sensors = [
    ...(baseAssets.sensors ?? []).map((sensor) => filled(sensor, baseSensors)),
    ...(partAssets?.sensors ?? []).map((sensor) => filled(sensor, partSensors))
      .map((sensor) => ({ ...sensor, link: `${prefix}${sensor.link}`, parent: `${prefix}${sensor.parent}` })),
    ...live.map(({ group, mount, link }, index) => ({
      name: group.name,
      link: composed.sensorLinks[index],
      parent: link,
      rows: group.rows,
      cols: group.cols,
      position: mount.position,
      rotation: mount.rotation,
      face: mount.face,
      board: group.board,
      channels: group.channels
    }))
  ]
  // The manifest stores joint positions in radians using the names from the combined URDF.
  const mountedPose = { ...(partAssets?.pose ?? {}), ...attachment?.pose }
  const pose = { ...base.pose, ...Object.fromEntries(Object.entries(mountedPose).map(([joint, value]) => [`${prefix}${joint}`, value])) }
  const feedbackParts = [
    ...feedbackPartsFor(base.kind, baseAssets),
    ...(attachment && partAssets ? feedbackPartsFor(attachment.kind, partAssets).map(({ model, joints }) => ({
      model, joints: Object.fromEntries(Object.entries(joints).map(([source, target]) => [source, `${prefix}${target}`]))
    })) : [])
  ]
  return {
    name, urdf: composed.urdf, parts: attachment ? [base.kind, attachment.kind] : [base.kind], meshes: composed.meshes,
    pose, sensors, mountJoint: attachment ? `${prefix}mount` : undefined,
    feedbackParts: resolveMyFeedbackParts(composed.urdf, feedbackParts)
  }
}
