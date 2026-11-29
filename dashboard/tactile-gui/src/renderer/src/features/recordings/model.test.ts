import { expect, it } from 'vitest'
import { durationUs, firstReplaySampleUs, fromFiles, hasReplayData, replayState, toFiles } from '../../state/recording'
import { initialState } from '../../state/app'
import { changePlayback, eventAtRecordingOffset, newestFirst, NO_REPLAY_DATA, readRecordingPages, recordedChannelContext, recordedFromFiles, recordedMechanismContext, recordingAtEvent, recordingContext, recordingFromEvents, replayFromFiles, type RecordedPage } from './model'

function armObservation(tHostUs: number, angle: number, device = 'nova2') {
  return {
    type: 'msg', topic: 'robot/state', source: `robot:${device}`, seq: tHostUs, session: 'recorded', msg_ver: '0.2',
    context: 'live', run_id: null, link_gen: 1, t_host_us: tHostUs, t_device_ms: null,
    payload: { schema_version: 1, model: 'nova2', device_id: device, origin: 'ros', source_freshness: 'unverified', valid: true,
      transport_state: 'receiving', sample_stamp: { sec: 1, nanosec: 0 },
      joint_position_rad: { joint1: angle, joint2: 0, joint3: 0, joint4: 0, joint5: 0, joint6: 0 } },
  }
}

function gripperObservation(tHostUs: number, actual: number) {
  return {
    ...armObservation(tHostUs, 0), topic: 'gripper/state', source: 'gripper:ag95',
    payload: { schema_version: 1, model: 'ag95', device_id: 'ag95', origin: 'ros', source_freshness: 'unverified', valid: true,
      transport_state: 'receiving', sample_stamp: { sec: 1, nanosec: 0 }, gap_mm: null, gap_mm_source: 'unavailable',
      actual_position_raw: actual, target_position_raw: 1000, configured_force_percent: 20, init_state: 1, grip_state: 1,
      joint_position_rad: { gripper_finger1_joint: ((1000 - actual) / 1000) * 0.637 } },
  }
}

it('opens a backend recording folder or an exported file, and leaves the old GUI format to fromFiles', () => {
  const metadata = { id: 'r-1', started_t_host_us: 0 }
  const folder = recordedFromFiles({ 'session.json': JSON.stringify(metadata), 'events.jsonl': '{"seq":1}\nnot json\n{"seq":2}\n' })
  expect(folder).toEqual({ metadata, events: [{ seq: 1 }, { seq: 2 }], skipped: [{ offset: 1, reason: 'invalid_event' }] })
  expect(recordedFromFiles({ 'export.json': JSON.stringify({ metadata, events: [{ seq: 1 }], skipped: [] }) })?.events).toHaveLength(1)
  expect(recordedFromFiles({ 'session.json': '{}', 'sensor_mcu0.csv': 't,ch0\n' })).toBeNull()
  expect(() => recordedFromFiles({ 'export.json': '{"hello":1}' })).toThrow('기록 파일이 아닙니다')
  expect(() => recordedFromFiles({ 'export.json': 'not json' })).toThrow('기록 파일이 아닙니다')
})

it('refuses command-only recordings and empty CSV folders instead of opening an empty replay', () => {
  const snapshot = { mode: 'live', devices: [], profiles: [], installations: [], workspace: { mechanisms: [], groups: [] } }
  const gripperOnly = { 'session.json': JSON.stringify({ id: 'r-1', started_t_host_us: 0, snapshot }), 'events.jsonl': '{"type":"msg","topic":"gripper/command","source":"gripper:a","payload":{}}\n' }
  expect(() => replayFromFiles(gripperOnly, initialState)).toThrow(NO_REPLAY_DATA)
  const session = JSON.stringify({ recording_id: 'r-2', recording_started_at: '2026-11-10T16:00:00+09:00' })
  expect(() => replayFromFiles({ 'session.json': session }, initialState)).toThrow('csv 기록이 없습니다')
  const csv = replayFromFiles({ 'session.json': session, 'sensor_A.csv': 'elapsed_us,ch0_dx,ch0_dy\n5,1,2\n' }, initialState)
  expect(csv).toMatchObject({ csv: true, skippedCount: 0, recording: { id: 'r-2', frames: [{ board: 'A', elapsedUs: 5 }] } })
  expect(csv.context).not.toBe(initialState)
})

it('replays validated observations at the host-time cursor, with waiting and unavailable poses independent of live state', () => {
  const unavailable = armObservation(1600, 0)
  const gap = { ...unavailable, payload: { ...unavailable.payload, valid: false, transport_state: 'unavailable',
    sample_stamp: null, joint_position_rad: {}, detail: 'unavailable at capture' } }
  const malformed = armObservation(2100, NaN)
  const recording = recordingFromEvents({ id: 'r', started_t_host_us: 1000 }, [
    armObservation(1500, 0.4), armObservation(1100, 0.1), armObservation(1500, 0.5), gap,
    gripperObservation(1800, 363), malformed,
  ])
  expect(hasReplayData(recording)).toBe(true)
  expect(firstReplaySampleUs(recording)).toBe(100)
  expect(durationUs(recording)).toBe(800)

  const entries = (atUs: number) => replayState(initialState, recording, atUs).feedback?.entries
  expect(entries(0)?.['robot:nova2']).toMatchObject({ context: 'replay', status: 'waiting', latest: null })
  expect(entries(500)?.['robot:nova2']).toMatchObject({ context: 'replay', status: 'fresh', receivedAtMs: null, latest: { joint_position_rad: { joint1: 0.5 } } })
  expect(entries(800)?.['robot:nova2']).toMatchObject({ status: 'invalid', latest: { joint_position_rad: { joint1: 0.5 } } })
  expect(entries(800)?.['gripper:ag95']).toMatchObject({ status: 'fresh', latest: { actual_position_raw: 363, target_position_raw: 1000 } })
  expect(entries(99)?.['robot:nova2']?.latest).toBeNull()

  const stateWithFeedback = { ...initialState, feedback: replayState(initialState, recording, 800).feedback }
  const csv = replayFromFiles({ 'session.json': '{"recording_id":"csv","recording_started_at":"2026-11-10T16:00:00+09:00"}',
    'sensor_a.csv': 'elapsed_us,ch0_dx,ch0_dy\n5,1,2\n' }, stateWithFeedback)
  expect(replayState(csv.context, csv.recording, 999).feedback?.entries).toEqual({})
  expect(stateWithFeedback.feedback?.entries['gripper:ag95'].latest).toBeDefined()
})

it('opens and seeks a motion-only original and presents unique devices with no archived model', () => {
  const snapshot = { mode: 'live', devices: [], profiles: [], installations: [], workspace: { mechanisms: [], groups: [] } }
  const metadata = { id: 'r', started_t_host_us: 1000, snapshot }
  const earlier = armObservation(1200, 0.2)
  const later = gripperObservation(1700, 500)
  const opened = replayFromFiles({ 'session.json': JSON.stringify(metadata), 'events.jsonl': [earlier, later].map((event) => JSON.stringify(event)).join('\n') }, initialState)
  expect(opened.recording.frames).toEqual([])
  expect(opened.context.mechanisms).toMatchObject([
    { model: 'AG-160-95', feedbackSource: 'gripper:ag95', control: { state: 'none' } },
    { model: 'Nova 2', feedbackSource: 'robot:nova2', control: { state: 'none' } },
  ])
  expect(snapshot.workspace.mechanisms).toEqual([])
  const seek = recordingAtEvent(metadata, [earlier, later], later)
  expect(seek).toMatchObject({ atUs: 700, boardKey: null })
  expect(changePlayback(seek.recording, { atUs: 200, playing: false }, 200, { kind: 'seek_recording', atUs: 700 }))
    .toEqual({ atUs: 700, playing: false })

  const existing = { ...initialState, mechanisms: [{ id: 'archived', name: 'archived', model: 'Nova 2', links: [],
    feedbackSource: null, control: { state: 'none' as const, port: null } }] }
  expect(recordedMechanismContext(existing, opened.recording).mechanisms.filter((item) => item.model === 'Nova 2')).toEqual(existing.mechanisms)
  const ambiguous = recordingFromEvents(metadata, [earlier, armObservation(1400, 0.3, 'other-nova2')])
  expect(recordedMechanismContext(initialState, ambiguous)).toBe(initialState)
})

it('lists recordings newest first across offsets, unreadable times last', () => {
  const items = [
    { id: 'r-fff', started_at: '2026-11-10T08:14:38+00:00' },
    { id: 'r-000', started_at: '2026-11-11T10:07:15+09:00' },
    { id: 'r-bad', started_at: 'unknown' },
    { id: 'r-aaa', started_at: '2026-11-11T01:14:48+00:00' }
  ]
  expect(newestFirst(items).map((item) => item.id)).toEqual(['r-aaa', 'r-000', 'r-fff', 'r-bad'])
  expect(items[0].id).toBe('r-fff')
})

it('looks up original JSONL offsets across pages even when an earlier line was skipped', () => {
  const first = { t_host_us: 1000 }
  const target = { t_host_us: 1200 }
  const page: RecordedPage = {
    metadata: {}, total: 9, next_offset: 7, events: [first, target],
    skipped: [{ offset: 5, reason: 'invalid_event' }]
  }
  expect(eventAtRecordingOffset(page, 4, 6)).toBe(target)
  expect(eventAtRecordingOffset(page, 4, 7)).toBeUndefined()
  expect(() => eventAtRecordingOffset(page, 4, 5)).toThrow('읽을 수 없습니다')
  expect(() => eventAtRecordingOffset(page, 4, 9)).toThrow('이벤트 번호가 없습니다')
})

it('seeks to a detection timestamp after the last sensor frame and shows the referenced sensor values', () => {
  const frame = { type: 'msg', topic: 'sensor/frame', source: 'sensor:board', session: 's', seq: 2, msg_ver: '0.1', t_host_us: 1300, t_device_ms: 10,
    payload: { source_profile: 'csv', channels: [{ channel_id: 0, dx: 1, dy: 2, tip_dx: null, tip_dy: null, read_ok: null, suspect_fail: false, frame_avg: 10, shutter: 1, iqa: 20 }] } }
  const event = { type: 'msg', topic: 'detect/result', source: 'detect:board', t_host_us: 1350, payload: { src_source: 'sensor:board' } }
  const result = recordingAtEvent({ id: 'r', started_t_host_us: 1000 }, [frame, event], event)
  expect(result).toMatchObject({ atUs: 350, boardKey: 'board' })
  expect(durationUs(result.recording)).toBe(350)
  expect(result.recording.frames).toHaveLength(1)
  const context = recordedChannelContext(initialState, result.recording, result.boardKey)
  expect(context.collectors).toMatchObject([{ key: 'board', channels: [0] }])
  expect(context.groups).toMatchObject([{ board: 'board', channels: [0], rows: 1, cols: 1 }])
  expect(replayState(context, result.recording, result.atUs).values.board?.[0]).toMatchObject({ dx: 1, dy: 2 })
  expect(initialState.groups).toHaveLength(0)
  expect(initialState.collectors).toHaveLength(0)
  expect(recordedChannelContext(context, result.recording, result.boardKey)).toBe(context)
  expect(() => recordingAtEvent({ id: 'r' }, [frame], {})).toThrow('호스트 시각')
})

it.each([0, 200000])('opens event %i of a 200,001-row recording using only nearby pages', async (target) => {
  const total = 200001
  const requested: number[] = []
  const start = 1000
  const loaded = await readRecordingPages(async (offset, limit) => {
    requested.push(offset)
    const end = Math.min(offset + limit, total)
    return {
      metadata: { id: 'r', started_t_host_us: start },
      events: Array.from({ length: end - offset }, (_, i) => ({
        type: 'msg', topic: 'sensor/frame', source: 'sensor:a', session: 's',
        seq: offset + i, msg_ver: '0.1', t_host_us: start + offset + i, t_device_ms: 0,
        payload: { source_profile: 'csv', channels: [{ channel_id: 0, dx: 1, dy: 2, tip_dx: null, tip_dy: null,
          read_ok: null, suspect_fail: false, frame_avg: 10, shutter: 1, iqa: 20 }] }
      })),
      total: end === total ? total : null,
      next_offset: end < total ? end : null
    }
  }, target)
  expect(requested).toEqual(target === 0 ? [0, 1000] : [199000, 200000])
  expect(loaded.events).toHaveLength(1001)
  expect(recordingAtEvent(loaded.metadata, loaded.events, loaded.targetEvent)).toMatchObject({ atUs: target, boardKey: 'a' })
})

it('projects canonical recording timestamps without replacing them with GUI receive times', () => {
  const frame = { type: 'msg', topic: 'sensor/frame', source: 'sensor:a', session: 's', seq: 2, msg_ver: '0.1', t_host_us: 1300, t_device_ms: 10,
    payload: { source_profile: 'csv', channels: [{ channel_id: 0, dx: 1, dy: 2, tip_dx: null, tip_dy: null, read_ok: null, suspect_fail: false, frame_avg: 10, shutter: 1, iqa: 20 }] } }
  const result = recordingFromEvents({ recording_id: 'r', started_at: '2026-11-05T10:00:00+09:00', started_t_host_us: 1000 }, [
    { type: 'msg', topic: 'gripper/command', source: 'gripper:a', payload: {} }, frame, { ...frame, payload: {} }
  ])
  expect(result.frames).toHaveLength(1)
  expect(result.frames[0]).toMatchObject({ board: 'a', elapsedUs: 300 })
  expect(result.frames[0].channels[0].tip_dx).toBeNull()
})

it('preserves failed Motion readings and MCU tip axes in the replay projection', () => {
  const frame = { type: 'msg', topic: 'sensor/frame', source: 'sensor:giga', session: 's', seq: 1, msg_ver: '0.1', t_host_us: 1000, t_device_ms: 0,
    payload: { source_profile: 'motion', schema_version: 3, sequence: 1, channels: [
      // MotionParser requires an integer IQA even when ok=0; 255 is a failed optical reading, never null.
      { channel_id: 0, dx: null, dy: null, tip_dx: null, tip_dy: null, read_ok: false, suspect_fail: false, frame_avg: null, shutter: null, iqa: 255, status: null, motion_status: 0, motion_quality: null },
      { channel_id: 2, dx: -2048, dy: 2, tip_dx: 2048, tip_dy: -2, read_ok: true, suspect_fail: false, frame_avg: null, shutter: null, iqa: 20, status: null, motion_status: 0, motion_quality: 0.8 }
    ] } }
  const result = recordingFromEvents({ id: 'r', started_t_host_us: 1000 }, [frame])
  expect(result.frames).toHaveLength(1)
  expect(result.frames[0].channels[0].read_ok).toBe(false)
  expect(result.frames[0].channels[0].dx).toBeNull()
  expect(result.frames[0].channels[1]).toMatchObject({ dx: -2048, tip_dx: 2048, tip_dy: -2 })
  const invalidIqa = { ...frame, payload: { ...frame.payload, channels: [{ ...frame.payload.channels[0], iqa: null }] } }
  expect(recordingFromEvents({ id: 'r', started_t_host_us: 1000 }, [invalidIqa]).frames).toHaveLength(0)
})

function motionFrame(hostUs: number, sourceUs: unknown, options: { board?: string; session?: string; generation?: number; epoch?: number } = {}) {
  return {
    type: 'msg', topic: 'sensor/frame', source: `sensor:${options.board ?? 'giga'}`, session: options.session ?? 's',
    seq: hostUs, msg_ver: '0.2', context: 'live', run_id: null, link_gen: options.generation ?? 1,
    t_host_us: hostUs, t_device_ms: null,
    payload: { source_profile: 'motion', source_time_us: sourceUs, collection_epoch: options.epoch ?? 1,
      channels: [{ channel_id: 0, dx: 1, dy: 2, tip_dx: 1, tip_dy: 2, read_ok: true, suspect_fail: false,
        frame_avg: null, shutter: null, iqa: 20, status: null, motion_status: 1 }] }
  }
}

it('reconstructs Motion sample spacing within a receipt burst while keeping host-clock observations aligned', () => {
  const events = [
    motionFrame(1_120_000, 1_060_000),
    motionFrame(1_120_000, 1_070_000),
    motionFrame(1_121_000, 1_030_000, { board: 'other' }),
    motionFrame(1_122_000, 1_080_000),
    armObservation(1_075_000, 0)
  ]
  const original = structuredClone(events)
  const recording = recordingFromEvents({ id: 'r', started_t_host_us: 1_000_000 }, events)
  expect(recording.frames.map(({ board, elapsedUs }) => [board, elapsedUs])).toEqual([
    ['other', 30_000], ['giga', 60_000], ['giga', 70_000], ['giga', 80_000]
  ])
  expect(recording.feedback?.get('robot:nova2')?.frames[0].elapsedUs).toBe(75_000)
  expect(replayState(initialState, recording, 75_000).traceFrames.giga.map(({ atUs }) => atUs)).toEqual([60_000, 70_000])
  expect(events).toEqual(original)
})

it('falls back to host time for missing or invalid sensor times and for backward clock changes', () => {
  const recording = recordingFromEvents({ id: 'r', started_t_host_us: 1_000_000 }, [
    motionFrame(1_100_000, 1_080_000),
    motionFrame(1_110_000, 1_090_000),
    motionFrame(1_130_000, 1_085_000),
    motionFrame(1_140_000, 1_135_000),
    motionFrame(1_150_000, 1_138_000, { generation: 2 }),
    motionFrame(1_160_000, 1_155_000, { generation: 2 }),
    motionFrame(1_170_000, 1_158_000, { generation: 2, epoch: 2 }),
    motionFrame(1_180_000, 1_175_000, { generation: 2, epoch: 2 }),
    motionFrame(1_190_000, 1_178_000, { generation: 2, epoch: 2, session: 'new' }),
    motionFrame(1_200_000, undefined, { session: 'new' }),
    motionFrame(1_210_000, 1_208_000.5, { session: 'new' }),
    motionFrame(1_220_000, 1_221_000, { session: 'new' }),
    motionFrame(1_230_000, 19, { session: 'new' })
  ])
  expect(recording.frames.map(({ elapsedUs }) => elapsedUs)).toEqual([
    80_000, 90_000, 130_000, 135_000, 150_000, 155_000, 170_000, 175_000, 190_000, 200_000, 210_000, 220_000, 230_000
  ])
})

it('plays the full recorded duration including the quiet tail and keeps exact-event windows local', () => {
  const metadata = { id: 'r', started_t_host_us: 1_000_000, ended_t_host_us: 11_000_000, duration_us: 10_000_000 }
  const frame = motionFrame(1_110_000, 1_100_000)
  expect(durationUs(recordingFromEvents(metadata, [frame]))).toBe(10_000_000)
  expect(durationUs(recordingAtEvent(metadata, [frame], frame).recording)).toBe(110_000)
  expect(durationUs(recordingFromEvents({ id: 'r', started_t_host_us: 1_000_000, duration_us: '10' }, [frame]))).toBe(100_000)
  expect(durationUs(recordingFromEvents({ id: 'r', started_t_host_us: 1_000_000, duration_us: 10_000_000 }, [frame]))).toBe(10_000_000)
})

it('exports a canonical recording to CSV files that the former GUI import replays with the same values', () => {
  // Backend device keys allow upper case and hyphens (pc/core/profiles/service.py KEY).
  // Every field is a value, not null: CSV leaves null as an empty cell, which reads back as absent.
  const frame = (seq: number, t: number, dx: number) => ({ type: 'msg', topic: 'sensor/frame', source: 'sensor:Nano-A', session: 's', seq, msg_ver: '0.1', t_host_us: t, t_device_ms: 0,
    payload: { source_profile: 'csv', channels: [{ channel_id: 0, dx, dy: -dx, tip_dx: dx, tip_dy: -dx, read_ok: true, suspect_fail: false, frame_avg: 10, shutter: 1, iqa: 20, status: 1 }] } })
  const canonical = recordingFromEvents({ recording_id: 'r-1', recording_started_at: '2026-11-10T16:00:00+09:00', started_t_host_us: 1000 },
    [frame(1, 1000, 3), { type: 'msg', topic: 'gripper/command', source: 'gripper:a', payload: {} }, frame(2, 11000, 5)])
  expect(canonical.frames).toHaveLength(2)
  const files = toFiles(canonical)
  expect(Object.keys(files).sort()).toEqual(['sensor_Nano-A.csv', 'session.json'])
  expect(fromFiles(files)).toEqual(canonical)
})

it('restores the recorded configuration in an isolated state with no command ownership', () => {
  const snapshot = { mode: 'live', devices: [{ device_key: 'old', port: 'COM1', state: 'connected', channels: [0] }], profiles: [], installations: [],
    workspace: { mechanisms: [{ id: 'mech1', name: 'recorded', model: 'AG-160-95', links: [], control: { state: 'none', port: null } }], groups: [] } }
  const state = recordingContext({ snapshot })
  expect(state.collectors[0].key).toBe('old')
  expect(state.mechanisms[0].control).toEqual({ state: 'none', port: null })
  state.mechanisms[0].name = 'changed'
  expect(snapshot.workspace.mechanisms[0].name).toBe('recorded')
  expect(() => recordingContext({})).toThrow('기록 당시')
})

it('plays and pauses idempotently and restarts an ended event window at its loaded start', () => {
  const recording = { id: 'r', startedAt: '', frames: [{ board: 'board', elapsedUs: 1000, channels: [] }] }
  const current = { atUs: 400, playing: true }
  expect(changePlayback(recording, current, 300, { kind: 'play_recording' })).toEqual(current)
  const paused = { ...current, playing: false }
  expect(changePlayback(recording, current, 300, { kind: 'pause_recording' })).toEqual(paused)
  expect(changePlayback(recording, paused, 300, { kind: 'pause_recording' })).toEqual(paused)
  expect(changePlayback(recording, { atUs: 1000, playing: false }, 300, { kind: 'play_recording' }))
    .toEqual({ atUs: 300, playing: true })
})

it('bounds seeks to the loaded window and stops playing at its end', () => {
  const recording = { id: 'r', startedAt: '', frames: [{ board: 'board', elapsedUs: 1000, channels: [] }] }
  const current = { atUs: 400, playing: true }
  expect(changePlayback(recording, current, 300, { kind: 'seek_recording', atUs: 500 })).toEqual({ atUs: 500, playing: true })
  expect(changePlayback(recording, current, 300, { kind: 'seek_recording', atUs: 1000 })).toEqual({ atUs: 1000, playing: false })
  for (const atUs of [299, 1001, 300.5]) {
    expect(() => changePlayback(recording, current, 300, { kind: 'seek_recording', atUs })).toThrow('이동 위치')
  }
  expect(() => changePlayback(recording, null, 300, { kind: 'pause_recording' })).toThrow('먼저 여세요')
})
