/** Apply complete feedback poses atomically. Device angles are never clamped to fit a display model. */
import { MY_FEEDBACK_JOINTS } from '../../../shared/myFeedback'

export interface FeedbackPoseTarget {
  robot: {
    joints: Record<string, { jointType?: string; limit: { lower: number; upper: number } }>
    setJointValue(name: string, value: number): unknown
  }
}

interface PosePayload {
  model: 'nova2' | 'ag95'
  joint_position_rad: Record<string, number>
}

export interface FeedbackPoseResult {
  ok: boolean
  detail: string | null
}

export interface FeedbackPoseModel {
  id: string
  kind: string
  model: FeedbackPoseTarget
}

export const supportsFeedbackPose = (kind: string): kind is keyof typeof MY_FEEDBACK_JOINTS => kind === 'nova2' || kind === 'ag95'

/** Validate without touching the displayed model, so numeric feedback can stay ahead of its animation. */
export function validateFeedbackPose(target: FeedbackPoseTarget, kind: string, payload: PosePayload, joints?: Readonly<Record<string, string>>): FeedbackPoseResult {
  if (!supportsFeedbackPose(kind)) return { ok: false, detail: '이 기구는 피드백 관절 매핑이 지정되지 않았습니다' }
  if (payload.model !== kind) return { ok: false, detail: '피드백과 기구 모델이 다릅니다' }
  const names: readonly string[] = MY_FEEDBACK_JOINTS[kind]
  const values = payload.joint_position_rad
  if (Object.keys(values).length !== names.length || names.some((name) => !Object.hasOwn(values, name)))
    return { ok: false, detail: '피드백 관절 이름 또는 개수가 기구와 다릅니다' }
  if (joints && (Object.keys(joints).length !== names.length ||
      names.some((name) => !Object.hasOwn(joints, name) || !joints[name]) ||
      new Set(Object.values(joints)).size !== names.length))
    return { ok: false, detail: '저장된 피드백 관절 매핑이 올바르지 않습니다' }
  for (const name of names) {
    const targetName = joints ? joints[name] : name
    const joint = Object.hasOwn(target.robot.joints, targetName) ? target.robot.joints[targetName] : undefined
    const value = values[name]
    if (!joint) return { ok: false, detail: `모델에 관절이 없습니다: ${targetName}` }
    if (!Number.isFinite(value)) return { ok: false, detail: `유효한 관절각이 아닙니다: ${targetName}` }
    // A continuous joint has no position bounds, but still requires a finite numeric angle.
    if (joint.jointType !== 'continuous') {
      const { lower, upper } = joint.limit
      if (!Number.isFinite(lower) || !Number.isFinite(upper) || lower > upper)
        return { ok: false, detail: `모델의 관절 한계를 확인해야 합니다: ${targetName}` }
      if (value < lower || value > upper) return { ok: false, detail: `모델 관절 범위를 벗어났습니다: ${targetName}` }
    }
  }
  return { ok: true, detail: null }
}

export function applyFeedbackPose(target: FeedbackPoseTarget, kind: string, payload: PosePayload, joints?: Readonly<Record<string, string>>): FeedbackPoseResult {
  const result = validateFeedbackPose(target, kind, payload, joints)
  if (result.ok)
    for (const [name, value] of Object.entries(payload.joint_position_rad)) target.robot.setJointValue(joints ? joints[name] : name, value)
  return result
}

interface RecordedPose {
  key: string
  kind: string
  payload: PosePayload
  joints?: Readonly<Record<string, string>>
}

/** Each replay cursor determines the whole displayed pose, even when seeking before a part's first frame. */
export function applyRecordedFeedbackPose(
  target: FeedbackPoseTarget & { rest: Readonly<Record<string, number>> },
  poses: Iterable<RecordedPose>
): Record<string, string> {
  const applied = new Set<string>()
  const errors: Record<string, string> = {}
  for (const { key, kind, payload, joints } of poses) {
    const result = applyFeedbackPose(target, kind, payload, joints)
    if (!result.ok) {
      errors[key] = result.detail ?? '관절 표시 오류'
      continue
    }
    for (const name of Object.keys(payload.joint_position_rad)) applied.add(joints ? joints[name] : name)
  }
  for (const [name, value] of Object.entries(target.rest)) {
    if (!applied.has(name)) target.robot.setJointValue(name, value)
  }
  return errors
}

/** Root and mounted models use their mechanism IDs, so a child's unprefixed URDF stays independent. */
export function applyFeedbackPoses(
  models: Iterable<FeedbackPoseModel>,
  selection: (id: string) => { status: string; latest: PosePayload | null }
): Map<string, FeedbackPoseResult> {
  const results = new Map<string, FeedbackPoseResult>()
  for (const item of models) {
    const feedback = selection(item.id)
    if (feedback.status === 'fresh' && feedback.latest)
      results.set(item.id, applyFeedbackPose(item.model, item.kind, feedback.latest))
  }
  return results
}
