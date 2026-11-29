/** Canonical ROS pose joints for each supported part. Values in the mapping are composed URDF joint names. */
export const MY_FEEDBACK_JOINTS = {
  nova2: ['joint1', 'joint2', 'joint3', 'joint4', 'joint5', 'joint6'],
  ag95: ['gripper_finger1_joint']
} as const

export interface MyFeedbackPart {
  model: keyof typeof MY_FEEDBACK_JOINTS
  joints: Record<string, string>
}

export const MAX_MY_FEEDBACK_PARTS = 64
export const isFeedbackPartId = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_]{1,256}$/.test(value)
export const feedbackPartId = (part: MyFeedbackPart): string => part.joints[MY_FEEDBACK_JOINTS[part.model][0]]

const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)

/** Validate the manifest shape at the IPC boundary, before the renderer checks the targets in the URDF. */
export function isMyFeedbackParts(value: unknown): value is MyFeedbackPart[] {
  if (!Array.isArray(value) || value.length > MAX_MY_FEEDBACK_PARTS) return false
  const used = new Set<string>()
  for (const part of value as unknown[]) {
    if (!object(part) || Object.keys(part).length !== 2 || (part.model !== 'nova2' && part.model !== 'ag95') || !object(part.joints)) return false
    const names = MY_FEEDBACK_JOINTS[part.model]
    if (Object.keys(part.joints).length !== names.length) return false
    for (const name of names) {
      const target = part.joints[name]
      if (!Object.hasOwn(part.joints, name) || !isFeedbackPartId(target) || used.has(target)) return false
      used.add(target)
    }
  }
  return true
}
