// Strict boundary for pc/core/ros2's WebSocket payload, after JSON decoding.
export type FeedbackModel = 'nova2' | 'ag95'
export type FeedbackTopic = 'robot/state' | 'gripper/state'
export type FeedbackOrigin = 'ros' | 'mock'
export interface SampleStamp { sec: number; nanosec: number }
interface PayloadBase {
  schema_version: 1
  model: FeedbackModel
  device_id: string
  origin: FeedbackOrigin
  source_freshness: 'unverified'
}
export interface ValidFeedbackPayload extends PayloadBase {
  valid: true
  transport_state: 'receiving'
  joint_position_rad: Record<string, number>
  sample_stamp: SampleStamp
  actual_position_raw?: number
  target_position_raw?: number
  configured_force_percent?: number
  init_state?: number
  grip_state?: number
  gap_mm?: null
  gap_mm_source?: 'unavailable'
}
export interface InvalidFeedbackPayload extends PayloadBase {
  valid: false
  transport_state: 'unavailable'
  joint_position_rad: Record<string, never>
  sample_stamp: null
  detail: string
}
export type FeedbackPayload = ValidFeedbackPayload | InvalidFeedbackPayload
export interface FeedbackFrame {
  type: 'msg'
  topic: FeedbackTopic
  source: string
  session: string
  seq: number
  t_host_us: number
  t_device_ms: number | null
  msg_ver: '0.1' | '0.2'
  context?: 'live' | 'mock' | 'replay'
  run_id?: string | null
  link_gen?: number | null
  payload: FeedbackPayload
  /** Added by wsCore, never trusted from the remote JSON: a cached connection snapshot. */
  snapshot?: boolean
}
export type FeedbackInput =
  | { kind: 'ignored' }
  | { kind: 'message'; message: FeedbackFrame }
  | { kind: 'invalid'; source: string; session: string; seq: number; detail: string }

const object = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v)
const integer = (v: unknown, min = 0, max = Number.MAX_SAFE_INTEGER): v is number => Number.isSafeInteger(v) && (v as number) >= min && (v as number) <= max
const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)
const text = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 128
const keysExactly = (v: Record<string, unknown>, names: string[]): boolean => Object.keys(v).length === names.length && names.every((name) => Object.hasOwn(v, name))
const armJoints = ['joint1', 'joint2', 'joint3', 'joint4', 'joint5', 'joint6']
export const isFeedbackTopic = (topic: unknown): topic is FeedbackTopic => topic === 'robot/state' || topic === 'gripper/state'

export function readFeedbackMessage(input: unknown): FeedbackInput {
  if (!object(input) || input.type !== 'msg' || !isFeedbackTopic(input.topic)) return { kind: 'ignored' }
  // Bad envelopes cannot advance a sequence or invalidate a different session.
  if (!text(input.source) || !text(input.session) || !integer(input.seq)) return { kind: 'ignored' }
  const bad = (detail: string): FeedbackInput => ({ kind: 'invalid', source: input.source as string, session: input.session as string, seq: input.seq as number, detail })
  if (!['0.1', '0.2'].includes(String(input.msg_ver)) || !integer(input.t_host_us) || !(input.t_device_ms === null || integer(input.t_device_ms))) return bad('피드백 봉투 형식 오류')
  if (input.msg_ver === '0.2' && (!['live', 'mock', 'replay'].includes(String(input.context)) ||
      !(input.run_id === null || text(input.run_id)) || !(input.link_gen === null || integer(input.link_gen)))) return bad('피드백 실행 문맥 오류')
  const p = input.payload
  if (!object(p) || p.schema_version !== 1 || (p.model !== 'nova2' && p.model !== 'ag95') ||
      typeof p.device_id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(p.device_id) ||
      (p.origin !== 'ros' && p.origin !== 'mock') || p.source_freshness !== 'unverified' || typeof p.valid !== 'boolean') return bad('피드백 종류·버전 오류')
  if ((p.model === 'nova2' ? 'robot/state' : 'gripper/state') !== input.topic || input.source !== `${p.model === 'nova2' ? 'robot' : 'gripper'}:${p.device_id}`) return bad('피드백 출처·모델 불일치')
  if (!object(p.joint_position_rad)) return bad('피드백 관절 형식 오류')
  if (!p.valid) {
    if (p.transport_state !== 'unavailable' || Object.keys(p.joint_position_rad).length || p.sample_stamp !== null || typeof p.detail !== 'string' || p.detail.length > 512) return bad('무효 피드백 형식 오류')
    return { kind: 'message', message: input as unknown as FeedbackFrame }
  }
  if (p.transport_state !== 'receiving' || !object(p.sample_stamp) || !integer(p.sample_stamp.sec, 0, 2 ** 31 - 1) || !integer(p.sample_stamp.nanosec, 0, 999_999_999)) return bad('피드백 시각·수신 상태 오류')
  const joints = p.joint_position_rad
  if (p.model === 'nova2') {
    if (!keysExactly(joints, armJoints) || !armJoints.every((name) => finite(joints[name]))) return bad('Nova 2 관절 값 오류')
  } else {
    if (!keysExactly(joints, ['gripper_finger1_joint']) || !finite(joints.gripper_finger1_joint) ||
        !integer(p.actual_position_raw, 0, 1000) || !integer(p.target_position_raw, 0, 1000) ||
        !integer(p.configured_force_percent, 20, 100) || !integer(p.init_state, 0, 2) || !integer(p.grip_state, 0, 3) ||
        p.gap_mm !== null || p.gap_mm_source !== 'unavailable' ||
        Math.abs(joints.gripper_finger1_joint - ((1000 - p.actual_position_raw) / 1000) * 0.637) > 1e-9) return bad('AG95 측정 위치·표시 관절 오류')
  }
  return { kind: 'message', message: input as unknown as FeedbackFrame }
}
