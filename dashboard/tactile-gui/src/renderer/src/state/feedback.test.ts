import { describe, expect, it } from 'vitest'
import { appReducer, initialState, PRESETS, type AppState } from './app'
import { feedbackFor, feedbackSources, FEEDBACK_EXPIRES_MS } from './feedback'

const frame = (seq = 1, session = 's1', id = 'nova2'): Record<string, any> => ({
  type: 'msg', topic: 'robot/state', source: `robot:${id}`, session, seq, t_host_us: 123, t_device_ms: null, msg_ver: '0.1',
  payload: { schema_version: 1, model: 'nova2', device_id: id, origin: 'ros', source_freshness: 'unverified', valid: true, transport_state: 'receiving', sample_stamp: { sec: 1, nanosec: seq }, joint_position_rad: { joint1: 0, joint2: 0.2, joint3: 0.3, joint4: 0.4, joint5: 0.5, joint6: 0.6 } },
})
const arm = PRESETS.find((preset) => preset.visual === 'nova2')!
const ready = (): AppState => appReducer(appReducer(initialState, { type: 'mechanism/add', preset: arm }), { type: 'feedback/transport', state: 'ready', session: 's1' })
const receive = (state: AppState, value = frame(), atMs = 0): AppState => appReducer(state, { type: 'feedback/message', message: value, atMs })
const selected = (state: AppState) => feedbackFor(state, state.mechanisms[0])

describe('feedback state and mechanism bindings', () => {
  it('waits for new feedback after an initial cached snapshot; remote times never provide a GUI age', () => {
    let state = receive(ready(), { ...frame(), snapshot: true }, 500)
    expect(selected(state)).toMatchObject({ status: 'waiting', receivedAtMs: null })
    state = receive(state, frame(2), 600)
    expect(selected(state)).toMatchObject({ status: 'fresh', receivedAtMs: 600, latest: { source_freshness: 'unverified' } })
  })

  it('expires on the local monotonic deadline and duplicates do not refresh it', () => {
    let state = receive(ready(), frame(), 100)
    state = receive(state, frame(), 100 + FEEDBACK_EXPIRES_MS - 1)
    state = appReducer(state, { type: 'feedback/tick', atMs: 100 + FEEDBACK_EXPIRES_MS })
    expect(selected(state).status).toBe('stale')
    expect(selected(state).latest?.joint_position_rad.joint2).toBe(0.2)
    expect(receive(state, frame(), 5000)).toBe(state)
    state = receive(state, frame(2), 5001)
    expect(selected(state).status).toBe('fresh')
  })

  it('disconnects immediately and does not revive the old same-session snapshot', () => {
    let state = receive(ready())
    state = appReducer(state, { type: 'feedback/transport', state: 'closed' })
    expect(selected(state).status).toBe('disconnected')
    expect(receive(state, frame(2), 200)).toBe(state)
    state = appReducer(state, { type: 'feedback/transport', state: 'open' })
    state = appReducer(state, { type: 'feedback/transport', state: 'ready', session: 's1' })
    state = receive(state, { ...frame(), snapshot: true }, 500)
    expect(selected(state).status).toBe('disconnected')
    state = receive(state, frame(2), 600)
    expect(selected(state).status).toBe('fresh')
  })

  it('resets sequence comparison on a new core session and rejects the old execution', () => {
    let state = receive(ready(), frame(90))
    state = appReducer(state, { type: 'feedback/transport', state: 'ready', session: 's2' })
    expect(feedbackSources(state)).toEqual([])
    expect(receive(state, frame(91), 20)).toBe(state)
    state = receive(state, frame(0, 's2'), 30)
    expect(selected(state).status).toBe('fresh')
    expect(selected(state).receivedAtMs).toBe(30)
  })

  it('marks explicit and malformed newer feedback invalid immediately, retaining only the diagnostic last pose', () => {
    let state = receive(ready())
    const bad = frame(2)
    Object.assign(bad.payload, { valid: false, transport_state: 'unavailable', joint_position_rad: {}, sample_stamp: null, detail: 'query timed out' })
    state = receive(state, bad, 10)
    expect(selected(state)).toMatchObject({ status: 'invalid', receivedAtMs: 0, detail: 'query timed out' })
    expect(selected(state).latest?.joint_position_rad.joint1).toBe(0)
    const malformed = frame(3)
    malformed.payload.joint_position_rad.joint1 = true
    state = receive(state, malformed, 20)
    expect(selected(state).status).toBe('invalid')
    expect(receive(state, frame(2), 30)).toBe(state)
    state = receive(state, frame(4), 40)
    expect(selected(state).status).toBe('fresh')
  })

  it('requires explicit binding for multiple mechanisms or multiple sources and supports manual display', () => {
    let state = receive(ready())
    expect(selected(state).source).toBe('robot:nova2')
    state = appReducer(state, { type: 'mechanism/add', preset: arm })
    expect(selected(state).status).toBe('ambiguous')
    state = appReducer(state, { type: 'mechanism/feedback', id: state.mechanisms[0].id, source: 'robot:nova2' })
    expect(selected(state).status).toBe('fresh')
    state = appReducer(state, { type: 'mechanism/feedback', id: state.mechanisms[0].id, source: null })
    expect(selected(state).status).toBe('manual')
    let single = receive(ready())
    single = receive(single, frame(1, 's1', 'nova2-other'), 50)
    expect(selected(single).status).toBe('ambiguous')
    expect(feedbackSources(single, single.mechanisms[0])).toHaveLength(2)
  })

  it('does not auto-bind ORCA or MY mechanisms to a robot with unrelated joints', () => {
    let state = receive(ready())
    state = appReducer(state, { type: 'mechanism/add', preset: PRESETS.find((preset) => preset.visual === 'orca-left')! })
    expect(feedbackFor(state, state.mechanisms[1]).status).toBe('unbound')
  })

  it('expires the arm independently while a bound gripper still receives fresh raw feedback', () => {
    let state = receive(ready(), frame(), 0)
    state = appReducer(state, { type: 'mechanism/add', preset: PRESETS.find((preset) => preset.visual === 'ag95')! })
    const gripper = {
      ...frame(), topic: 'gripper/state', source: 'gripper:ag95',
      payload: {
        schema_version: 1, model: 'ag95', device_id: 'ag95', origin: 'mock', source_freshness: 'unverified',
        valid: true, transport_state: 'receiving', sample_stamp: { sec: 1, nanosec: 1 },
        joint_position_rad: { gripper_finger1_joint: 0.15925 }, actual_position_raw: 750, target_position_raw: 0,
        configured_force_percent: 40, init_state: 1, grip_state: 1, gap_mm: null, gap_mm_source: 'unavailable',
      },
    }
    state = receive(state, gripper, 1000)
    state = appReducer(state, { type: 'feedback/tick', atMs: FEEDBACK_EXPIRES_MS })
    expect(selected(state).status).toBe('stale')
    const selectedGripper = feedbackFor(state, state.mechanisms[1])
    expect(selectedGripper).toMatchObject({ source: 'gripper:ag95', status: 'fresh', latest: { origin: 'mock', actual_position_raw: 750, target_position_raw: 0, gap_mm: null } })
  })
})
