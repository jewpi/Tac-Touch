import { describe, expect, it } from 'vitest'
import { type MyFeedbackPart } from '../../../../shared/myFeedback'
import { appReducer, initialState, myPreset, PRESETS, type AppState } from '../../state/app'
import { feedbackBadge, feedbackLabel, selectedFeedback, type FeedbackContextValue } from './FeedbackContext'

const configured = () => appReducer(initialState, { type: 'mechanism/add', preset: PRESETS[2] })
const contextFor = (state: AppState, replaying = false): FeedbackContextValue => ({ state, replaying, select: () => {}, selectPart: () => {} })
const sample = (context: 'live' | 'mock' | 'replay') => ({
  type: 'msg', topic: 'robot/state', source: 'robot:nova2', session: 'session', seq: 1,
  t_host_us: 100, t_device_ms: null, msg_ver: '0.2', context, run_id: null, link_gen: 1,
  payload: { schema_version: 1, model: 'nova2', device_id: 'nova2', origin: context === 'mock' ? 'mock' : 'ros', source_freshness: 'unverified',
    valid: true, transport_state: 'receiving', sample_stamp: { sec: 0, nanosec: 1 },
    joint_position_rad: { joint1: 0, joint2: 0.1, joint3: 0.2, joint4: 0.3, joint5: 0.4, joint6: 0.5 } }
})

describe('feedback display context', () => {
  it('labels live, mock and replay frames independently of the model source key', () => {
    for (const [context, label] of [['live', 'ROS 실물 입력 · 수신 중'], ['mock', '모의 · 수신 중'], ['replay', '기록 자세']] as const) {
      let state = appReducer(configured(), { type: 'feedback/transport', state: 'ready', session: 'session' })
      state = appReducer(state, { type: 'feedback/message', message: sample(context), atMs: 1 })
      const feedback = selectedFeedback(contextFor(state), state.mechanisms[0])
      expect(feedback.status).toBe('fresh')
      expect(feedbackLabel(feedback)).toBe(label)
    }
  })
  it('never uses the live pose while displaying a recorded workspace, and does not change its source assignment', () => {
    let state = appReducer(configured(), { type: 'feedback/transport', state: 'ready', session: 'session' })
    state = appReducer(state, { type: 'feedback/message', message: sample('live'), atMs: 1 })
    state = appReducer(state, { type: 'mechanism/feedback', id: state.mechanisms[0].id, source: 'robot:nova2' })
    expect(selectedFeedback(contextFor(state, true), state.mechanisms[0])).toMatchObject({ status: 'waiting', context: 'replay', latest: null })
    expect(state.mechanisms[0].feedbackSource).toBe('robot:nova2')
    expect(selectedFeedback(contextFor(state), state.mechanisms[0]).latest).not.toBeNull()
  })

  it('labels a held historical pose with its original simulation source', () => {
    const frame = sample('replay')
    let state = appReducer(configured(), { type: 'feedback/transport', state: 'ready', session: 'session' })
    state = appReducer(state, { type: 'feedback/message', message: { ...frame, payload: { ...frame.payload, origin: 'mock' } }, atMs: 1 })
    const replay = () => selectedFeedback(contextFor(state, true), state.mechanisms[0])
    expect(replay().latest?.joint_position_rad.joint6).toBe(0.5)
    expect(feedbackBadge(replay())).toEqual({ text: '기록 자세 · 모의', tone: 'ok' })
    state = appReducer(state, { type: 'feedback/message', atMs: 2, message: { ...frame, seq: 2,
      payload: { ...frame.payload, origin: 'mock', valid: false, joint_position_rad: {}, transport_state: 'unavailable', sample_stamp: null, detail: '수신 중단' }
    } })
    expect(replay()).toMatchObject({ status: 'invalid', detail: '수신 중단' })
    expect(replay().latest?.joint_position_rad.joint6).toBe(0.5)
    expect(feedbackBadge(replay())).toEqual({ text: '마지막 기록 자세 · 모의', tone: 'warn' })
  })
  it('keeps manual preview selected despite newly arriving feedback', () => {
    let state = appReducer(configured(), { type: 'feedback/transport', state: 'ready', session: 'session' })
    state = appReducer(state, { type: 'mechanism/feedback', id: state.mechanisms[0].id, source: null })
    state = appReducer(state, { type: 'feedback/message', message: sample('live'), atMs: 1 })
    expect(selectedFeedback(contextFor(state), state.mechanisms[0])).toMatchObject({ status: 'manual', latest: null })
  })

  it('uses an explicitly saved part source for corresponding live and recorded observations', () => {
    const part: MyFeedbackPart = {
      model: 'nova2',
      joints: Object.fromEntries(Array.from({ length: 6 }, (_, index) => [`joint${index + 1}`, `arm_joint${index + 1}`]))
    }
    let state = appReducer(initialState, { type: 'mechanism/add', preset: myPreset('assembly') })
    state = appReducer(state, { type: 'feedback/transport', state: 'ready', session: 'session' })
    state = appReducer(state, { type: 'feedback/message', message: sample('live'), atMs: 1 })
    const id = state.mechanisms[0].id
    const select = (source: string | null) => {
      state = appReducer(state, { type: 'mechanism/my-feedback', id, partId: 'arm_joint1', source })
    }
    const feedback = (replaying = false) => selectedFeedback(contextFor(state, replaying), state.mechanisms[0], part)
    expect(feedback()).toMatchObject({ status: 'manual', latest: null })
    select('robot:missing')
    expect(feedback()).toMatchObject({ status: 'waiting', source: 'robot:missing', latest: null })
    select('robot:nova2')
    expect(feedback()).toMatchObject({ status: 'fresh', source: 'robot:nova2' })
    expect(feedback(true)).toMatchObject({ status: 'waiting', context: 'replay', latest: null })
    state = appReducer(state, { type: 'feedback/message', message: { ...sample('replay'), seq: 2 }, atMs: 2 })
    expect(feedback(true)).toMatchObject({ status: 'fresh', context: 'replay', source: 'robot:nova2', latest: { model: 'nova2' } })
    select(null)
    expect(feedback()).toMatchObject({ status: 'manual', source: null, latest: null })
  })
})
