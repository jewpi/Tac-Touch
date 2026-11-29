import { describe, expect, it } from 'vitest'
import { feedbackPartId, isMyFeedbackParts, type MyFeedbackPart } from './myFeedback'

const arm: MyFeedbackPart = { model: 'nova2', joints: { joint1: 'joint1', joint2: 'joint2', joint3: 'joint3', joint4: 'joint4', joint5: 'joint5', joint6: 'joint6' } }
const gripper: MyFeedbackPart = { model: 'ag95', joints: { gripper_finger1_joint: 'my_AG_160_95_2x2_gripper_finger1_joint' } }

describe('MY ROS feedback manifest', () => {
  it('accepts portable joint maps and uses the first canonical target as the part identity', () => {
    expect(isMyFeedbackParts([arm, gripper])).toBe(true)
    expect(feedbackPartId(arm)).toBe('joint1')
    expect(feedbackPartId(gripper)).toBe('my_AG_160_95_2x2_gripper_finger1_joint')
  })

  it('rejects incomplete, overlapping, sparse and device-specific data', () => {
    expect(isMyFeedbackParts([{ model: 'nova2', joints: { joint1: 'joint1' } }])).toBe(false)
    expect(isMyFeedbackParts([arm, { model: 'ag95', joints: { gripper_finger1_joint: 'joint2' } }])).toBe(false)
    expect(isMyFeedbackParts(Array(1))).toBe(false)
    expect(isMyFeedbackParts([{ ...gripper, source: 'gripper:ag95' }])).toBe(false)
  })
})
