import { describe, expect, it, vi } from 'vitest'
import { applyFeedbackPose, applyFeedbackPoses, applyRecordedFeedbackPose, validateFeedbackPose, type FeedbackPoseTarget } from './feedbackPose'

const ARM_NAMES = ['joint1', 'joint2', 'joint3', 'joint4', 'joint5', 'joint6']
const armSample = () => ({ model: 'nova2' as const, joint_position_rad: Object.fromEntries(ARM_NAMES.map((name, i) => [name, i / 10])) })
const gripperSample = () => ({ model: 'ag95' as const, joint_position_rad: { gripper_finger1_joint: 0.3185 } })

function target(names: string[], lower = -2, upper = 2) {
  const pose = Object.fromEntries(names.map((name) => [name, 0]))
  const robot: FeedbackPoseTarget['robot'] = {
    joints: Object.fromEntries(names.map((name) => [name, { jointType: 'revolute', limit: { lower, upper } }])),
    setJointValue: vi.fn((name: string, value: number) => { pose[name] = value })
  }
  return { robot, pose }
}

describe('feedback poses in root and mounted RobotModel adapters', () => {
  it('validates a received target without replacing an in-flight display pose', () => {
    const model = target(ARM_NAMES)
    const before = { ...model.pose }
    expect(validateFeedbackPose(model, 'nova2', armSample()).ok).toBe(true)
    expect(model.pose).toEqual(before)
    expect(model.robot.setJointValue).not.toHaveBeenCalled()
  })

  it('updates an arm root and its mounted gripper independently using radians', () => {
    const arm = target(ARM_NAMES)
    const gripper = target(['gripper_finger1_joint'], 0, 0.6524)
    const samples = new Map<string, { status: string; latest: ReturnType<typeof armSample> | ReturnType<typeof gripperSample> }>([
      ['arm', { status: 'fresh', latest: armSample() }],
      ['gripper', { status: 'fresh', latest: gripperSample() }]
    ])
    const result = applyFeedbackPoses([
      { id: 'arm', kind: 'nova2', model: arm },
      { id: 'gripper', kind: 'ag95', model: gripper }
    ], (id) => samples.get(id)!)
    expect([...result.values()].every((item) => item.ok)).toBe(true)
    expect(arm.pose).toEqual(armSample().joint_position_rad)
    expect(gripper.pose.gripper_finger1_joint).toBe(0.3185)
    expect(arm.robot.setJointValue).toHaveBeenCalledTimes(6)
    expect(gripper.robot.setJointValue).toHaveBeenCalledTimes(1)
  })

  it('applies already-received feedback when a mounted model is added later', () => {
    const root = target(ARM_NAMES)
    const mounted = target(['gripper_finger1_joint'], 0, 0.6524)
    const models = [{ id: 'arm', kind: 'nova2', model: root }]
    const selection = (id: string) => ({ status: 'fresh', latest: id === 'arm' ? armSample() : gripperSample() })
    applyFeedbackPoses(models, selection)
    models.push({ id: 'child', kind: 'ag95', model: mounted })
    applyFeedbackPoses(models, selection)
    expect(mounted.pose.gripper_finger1_joint).toBe(0.3185)
  })

  it('preserves the last pose on invalid, stale, waiting, manual or disconnected feedback', () => {
    const model = target(ARM_NAMES)
    const models = [{ id: 'arm', kind: 'nova2', model }]
    applyFeedbackPoses(models, () => ({ status: 'fresh', latest: armSample() }))
    const previous = { ...model.pose }
    vi.mocked(model.robot.setJointValue).mockClear()
    for (const status of ['invalid', 'stale', 'waiting', 'manual', 'disconnected'])
      applyFeedbackPoses(models, () => ({ status, latest: armSample() }))
    expect(model.pose).toEqual(previous)
    expect(model.robot.setJointValue).not.toHaveBeenCalled()
  })

  it('rejects a complete sample before changing any joint if names, model or limits disagree', () => {
    const cases = [
      { ...armSample(), model: 'ag95' as const },
      { model: 'nova2' as const, joint_position_rad: { ...armSample().joint_position_rad, joint7: 0 } },
      { model: 'nova2' as const, joint_position_rad: { ...armSample().joint_position_rad, joint6: 2.1 } },
      { model: 'nova2' as const, joint_position_rad: { ...armSample().joint_position_rad, joint6: Number.NaN } }
    ]
    for (const sample of cases) {
      const model = target(ARM_NAMES)
      expect(applyFeedbackPose(model, 'nova2', sample).ok).toBe(false)
      expect(model.robot.setJointValue).not.toHaveBeenCalled()
    }
  })

  it('does not guess prefixed joints for a composed MY mechanism', () => {
    const model = target(ARM_NAMES.map((name) => `arm_${name}`))
    expect(applyFeedbackPose(model, 'my:arm_gripper', armSample()).ok).toBe(false)
    expect(model.robot.setJointValue).not.toHaveBeenCalled()
  })

  it('writes a complete explicitly mapped sample to its actual URDF joints', () => {
    const mapping = Object.fromEntries(ARM_NAMES.map((name) => [name, `saved_${name}`]))
    const model = target([...ARM_NAMES, ...Object.values(mapping)])
    expect(applyFeedbackPose(model, 'nova2', armSample(), mapping).ok).toBe(true)
    expect(model.robot.setJointValue).toHaveBeenCalledTimes(6)
    expect(model.pose.joint6).toBe(0)
    expect(model.pose.saved_joint6).toBe(0.5)
  })

  it('leaves every mapped joint unchanged if a target is missing, duplicated or out of range', () => {
    const mapping = Object.fromEntries(ARM_NAMES.map((name) => [name, `saved_${name}`]))
    const model = target(Object.values(mapping))
    expect(applyFeedbackPose(model, 'nova2', armSample(), { ...mapping, joint6: 'missing' }).ok).toBe(false)
    expect(applyFeedbackPose(model, 'nova2', armSample(), { ...mapping, joint6: mapping.joint5 }).ok).toBe(false)
    model.robot.joints.saved_joint6.limit.upper = 0.2
    expect(applyFeedbackPose(model, 'nova2', armSample(), mapping).ok).toBe(false)
    expect(model.robot.setJointValue).not.toHaveBeenCalled()
  })

  it('allows finite continuous-joint angles without imposing artificial limits', () => {
    const model = target(ARM_NAMES)
    model.robot.joints.joint6 = { jointType: 'continuous', limit: { lower: -Infinity, upper: Infinity } }
    const sample = { ...armSample(), joint_position_rad: { ...armSample().joint_position_rad, joint6: 7 } }
    expect(applyFeedbackPose(model, 'nova2', sample).ok).toBe(true)
    expect(model.pose.joint6).toBe(7)
    model.robot.joints.joint6.jointType = 'revolute'
    vi.mocked(model.robot.setJointValue).mockClear()
    expect(applyFeedbackPose(model, 'nova2', sample).ok).toBe(false)
    expect(model.robot.setJointValue).not.toHaveBeenCalled()
  })
})

describe('recorded feedback poses', () => {
  it('restores independent root and mounted defaults when seeking before their first samples', () => {
    const arm = { ...target(ARM_NAMES), rest: Object.fromEntries(ARM_NAMES.map((name) => [name, -0.2])) }
    const gripper = { ...target(['gripper_finger1_joint']), rest: { gripper_finger1_joint: 0.1 } }
    applyRecordedFeedbackPose(arm, [{ key: 'arm', kind: 'nova2', payload: armSample() }])
    applyRecordedFeedbackPose(gripper, [{ key: 'gripper', kind: 'ag95', payload: gripperSample() }])
    expect(arm.pose).toEqual(armSample().joint_position_rad)
    expect(gripper.pose).toEqual(gripperSample().joint_position_rad)
    applyRecordedFeedbackPose(arm, [])
    applyRecordedFeedbackPose(gripper, [])
    expect(arm.pose).toEqual(arm.rest)
    expect(gripper.pose).toEqual(gripper.rest)
  })

  it('applies MY part mappings and restores defaults for each missing or invalid part', () => {
    const mapping = Object.fromEntries(ARM_NAMES.map((name) => [name, `saved_${name}`]))
    const jaws = { gripper_finger1_joint: 'saved_gripper' }
    const names = [...Object.values(mapping), 'saved_gripper']
    const assembly = { ...target(names), rest: Object.fromEntries(names.map((name) => [name, 0.1])) }
    const arm = { key: 'arm', kind: 'nova2', payload: armSample(), joints: mapping }
    const gripper = { key: 'gripper', kind: 'ag95', payload: gripperSample(), joints: jaws }
    expect(applyRecordedFeedbackPose(assembly, [arm, gripper])).toEqual({})
    expect(assembly.pose.saved_joint6).toBe(0.5)
    expect(assembly.pose.saved_gripper).toBe(0.3185)
    const invalidArm = { ...arm, payload: { ...arm.payload, joint_position_rad: { ...arm.payload.joint_position_rad, joint6: 5 } } }
    expect(applyRecordedFeedbackPose(assembly, [invalidArm])).toHaveProperty('arm')
    expect(assembly.pose).toEqual(assembly.rest)
  })
})
