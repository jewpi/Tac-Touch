import { describe, expect, it } from 'vitest'
import { readFeedbackMessage } from './feedbackMessage'

const frame = (gripper = false): Record<string, any> => ({
  type: 'msg', topic: gripper ? 'gripper/state' : 'robot/state', source: gripper ? 'gripper:ag95' : 'robot:nova2',
  session: 's1', seq: 1, t_host_us: 12_000, t_device_ms: null, msg_ver: '0.1',
  payload: {
    schema_version: 1, model: gripper ? 'ag95' : 'nova2', device_id: gripper ? 'ag95' : 'nova2',
    origin: 'ros', source_freshness: 'unverified', valid: true, transport_state: 'receiving',
    sample_stamp: { sec: 123, nanosec: 456 },
    joint_position_rad: gripper ? { gripper_finger1_joint: 0.15925 } : { joint1: 0, joint2: -0.2, joint3: 0.3, joint4: 0.4, joint5: 0.5, joint6: 0.6 },
    ...(gripper ? { actual_position_raw: 750, target_position_raw: 0, configured_force_percent: 40, init_state: 1, grip_state: 1, gap_mm: null, gap_mm_source: 'unavailable' } : {}),
  },
})

describe('ROS feedback message boundary', () => {
  it('accepts 0.2 only with explicit context, run and connection generation fields', () => {
    for (const context of ['live', 'mock', 'replay']) {
      const value = { ...frame(), msg_ver: '0.2', context, run_id: null, link_gen: 3 }
      expect(readFeedbackMessage(value)).toMatchObject({ kind: 'message', message: { context } })
      for (const patch of [{ context: undefined }, { context: 'demo' }, { run_id: undefined }, { link_gen: -1 }, { link_gen: true }])
        expect(readFeedbackMessage({ ...value, ...patch }).kind).toBe('invalid')
    }
  })

  it('keeps named radians, zero, ROS stamp and unverified source freshness', () => {
    const input = readFeedbackMessage(frame())
    expect(input.kind).toBe('message')
    if (input.kind !== 'message') throw new Error('message expected')
    expect(input.message.payload.joint_position_rad.joint1).toBe(0)
    expect(input.message.payload.joint_position_rad.joint2).toBe(-0.2)
    expect(input.message.payload.sample_stamp).toEqual({ sec: 123, nanosec: 456 })
    expect(input.message.payload.source_freshness).toBe('unverified')
  })

  it('keeps measured raw, target and configured force separate from display radians and unavailable mm', () => {
    const value = frame(true)
    const input = readFeedbackMessage(value)
    expect(input).toMatchObject({ kind: 'message', message: { payload: { actual_position_raw: 750, target_position_raw: 0, configured_force_percent: 40, gap_mm: null } } })
    value.payload.joint_position_rad.gripper_finger1_joint = 750
    expect(readFeedbackMessage(value).kind).toBe('invalid')
  })

  it('rejects missing, extra, boolean and non-finite joint values', () => {
    for (const joints of [
      { joint1: 0 },
      { ...frame().payload.joint_position_rad, joint7: 0 },
      { ...frame().payload.joint_position_rad, joint1: true },
      { ...frame().payload.joint_position_rad, joint1: Number.NaN },
      { ...frame().payload.joint_position_rad, joint1: Number.POSITIVE_INFINITY },
    ]) {
      const value = frame()
      value.payload.joint_position_rad = joints
      expect(readFeedbackMessage(value).kind).toBe('invalid')
    }
  })

  it('rejects wrong source, model, origin, timestamps and invalid raw fields', () => {
    for (const update of [
      (v: Record<string, any>) => { v.source = 'gripper:nova2' },
      (v: Record<string, any>) => { v.payload.model = 'orca-left' },
      (v: Record<string, any>) => { v.payload.origin = 'measured' },
      (v: Record<string, any>) => { v.payload.sample_stamp.nanosec = 1_000_000_000 },
      (v: Record<string, any>) => { v.payload.source_freshness = 'verified' },
      (v: Record<string, any>) => { v.payload.transport_state = 'unavailable' },
    ]) {
      const value = frame()
      update(value)
      expect(readFeedbackMessage(value).kind).toBe('invalid')
    }
    for (const patch of [{ actual_position_raw: 1001 }, { actual_position_raw: true }, { configured_force_percent: 10 }, { gap_mm: 20 }]) {
      const value = frame(true)
      Object.assign(value.payload, patch)
      expect(readFeedbackMessage(value).kind).toBe('invalid')
    }
  })

  it('accepts explicit invalid feedback only without a pose or fabricated stamp', () => {
    const value = frame()
    Object.assign(value.payload, { valid: false, transport_state: 'unavailable', joint_position_rad: {}, sample_stamp: null, detail: 'ROS feedback timed out' })
    expect(readFeedbackMessage(value).kind).toBe('message')
    value.payload.joint_position_rad = { joint1: 0 }
    expect(readFeedbackMessage(value).kind).toBe('invalid')
  })

  it('ignores unrelated topics and envelopes without a trustworthy session or sequence', () => {
    expect(readFeedbackMessage({ type: 'msg', topic: 'sensor/frame' }).kind).toBe('ignored')
    expect(readFeedbackMessage({ ...frame(), seq: -1 }).kind).toBe('ignored')
    expect(readFeedbackMessage({ ...frame(), session: '' }).kind).toBe('ignored')
  })
})
