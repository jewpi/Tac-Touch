import { describe, expect, it } from 'vitest'
import { initialState, TRACE_WINDOW_US, type AppState } from './app'
import { durationUs, folderName, fromFiles, replayState, toFiles, type Recording } from './recording'
import { rawVector } from '../core/sensorMessage'

const recording: Recording = {
  id: 'r1',
  startedAt: '2026-10-29T14:30:05+09:00',
  frames: [
    { board: 'mcu0', elapsedUs: 0, channels: [{ channel_id: 0, dx: 3, dy: 4 }, { channel_id: 1, dx: -1, dy: 0 }] },
    { board: 'mcu1', elapsedUs: 50_000, channels: [{ channel_id: 0, dx: 1, dy: 1 }] },
    { board: 'mcu0', elapsedUs: 100_000, channels: [{ channel_id: 0, dx: 6, dy: 8 }, { channel_id: 1, dx: -2, dy: 0 }] }
  ]
}

describe('recording', () => {
  it('saves in the recorder layout and reads back the same frames', () => {
    const files = toFiles(recording)
    expect(Object.keys(files).sort()).toEqual(['sensor_mcu0.csv', 'sensor_mcu1.csv', 'session.json'])
    const [header, first] = files['sensor_mcu0.csv'].split('\n')
    expect(header.startsWith('recording_id,recording_started_at,elapsed_us,t_host_us,seq,sequence,scan_start_ms,ch0_read_ok,ch0_dx,ch0_dy')).toBe(true)
    const columns = header.split(',')
    const cells = first.split(',')
    expect(cells.length).toBe(columns.length)
    expect(cells[columns.indexOf('ch0_dx')]).toBe('3')
    expect(cells[columns.indexOf('ch0_read_ok')]).toBe('')
    expect(cells[columns.indexOf('ch0_status')]).toBe('')
    expect(fromFiles(files)).toEqual(recording)
    expect(durationUs(recording)).toBe(100_000)
    expect(() => fromFiles({ 'sensor_mcu0.csv': files['sensor_mcu0.csv'] })).toThrow()
  })

  it('preserves a quiet tail through the sensor CSV compatibility format', () => {
    const saved: Recording = { ...recording, timelineEndUs: 5_000_000 }
    expect(fromFiles(toFiles(saved))).toEqual(saved)
  })

  it('replays values and frame history up to a point; other boards show none', () => {
    const state: AppState = {
      ...initialState,
      collectors: [{ key: 'mcu0', name: 'mcu0', port: 'COM5', info: '', link: 'disconnected', channels: [0, 1], layout: [], lastFrameAt: null, data: 'none' }],
      values: { mcu0: { 0: { dx: 99, dy: 99 } }, mcu9: { 0: { dx: 1, dy: 1 } } },
      traceFrames: { mcu0: [], mcu9: [{ 0: 1 }] }
    }
    const at = replayState(state, recording, 60_000)
    expect(at.values['mcu0']).toEqual({ 0: { dx: 3, dy: 4 }, 1: { dx: -1, dy: 0 } })
    expect(at.values['mcu1']).toEqual({ 0: { dx: 1, dy: 1 } })
    expect(at.values['mcu9']).toEqual({})
    expect(at.traceFrames.mcu9).toEqual([])
    expect(at.traceClockUs).toBe(60_000)
    expect(replayState(state, recording, 100_000).traceFrames.mcu0).toEqual([{ 0: 5, 1: 1, atUs: 0 }, { 0: 10, 1: 2, atUs: 100_000 }])
    expect(at.collectors[0].link).toBe('connected')
  })

  it('preserves valid history and puts gaps at failed or missing samples during replay', () => {
    const saved: Recording = { ...recording, frames: [recording.frames[0],
      { board: 'mcu0', elapsedUs: 1, channels: [{ channel_id: 0, dx: 0, dy: 0, read_ok: false }] },
      { board: 'mcu0', elapsedUs: 2, channels: [{ channel_id: 0, dx: 3, dy: 4, read_ok: true }] }] }
    const failed = replayState(initialState, saved, 1)
    expect(failed.values.mcu0[1]).toBeUndefined()
    expect(failed.values.mcu0[0].read_ok).toBe(false)
    expect(rawVector(failed.values.mcu0[0])).toBeNull()
    expect(failed.traceFrames.mcu0).toEqual([{ 0: 5, 1: 1, atUs: 0 }, { atUs: 1 }])
    expect(replayState(initialState, saved, 2).traceFrames.mcu0).toEqual([{ 0: 5, 1: 1, atUs: 0 }, { atUs: 1 }, { 0: 5, atUs: 2 }])
  })

  it('keeps equal-time frame order and restores values when seeking earlier', () => {
    const saved: Recording = { ...recording, frames: [
      { board: 'mcu0', elapsedUs: 10, channels: [{ channel_id: 0, dx: 1, dy: 0 }, { channel_id: 1, dx: 2, dy: 0 }] },
      { board: 'mcu0', elapsedUs: 20, channels: [{ channel_id: 0, dx: 3, dy: 0, read_ok: false }] },
      { board: 'mcu1', elapsedUs: 20, channels: [{ channel_id: 0, dx: 5, dy: 0 }] },
      { board: 'mcu0', elapsedUs: 20, channels: [{ channel_id: 0, dx: 6, dy: 0 }, { channel_id: 1, dx: 7, dy: 0 }] },
      { board: 'mcu0', elapsedUs: 20, channels: [{ channel_id: 0, dx: 8, dy: 0 }, { channel_id: 1, dx: 9, dy: 0 }] }
    ] }
    const tied = replayState(initialState, saved, 20)
    expect(tied.values.mcu0).toEqual({ 0: { dx: 8, dy: 0 }, 1: { dx: 9, dy: 0 } })
    expect(tied.traceFrames.mcu0).toEqual([{ 0: 1, 1: 2, atUs: 10 }, { atUs: 20 }, { 0: 6, 1: 7, atUs: 20 }, { 0: 8, 1: 9, atUs: 20 }])
    expect(tied.traceFrames.mcu1).toEqual([{ 0: 5, atUs: 20 }])
    expect(replayState(initialState, saved, 19).traceFrames.mcu0).toEqual([{ 0: 1, 1: 2, atUs: 10 }])
    expect(replayState(initialState, saved, 9).traceFrames.mcu0).toBeUndefined()
    expect(replayState(initialState, saved, 20)).toEqual(tied)
  })

  it('keeps a fixed time window of high- and low-rate boards, including the boundary', () => {
    const intervalUs = 10_000
    const atUs = TRACE_WINDOW_US + 1_000_000
    const saved: Recording = { ...recording, frames: [
      { board: 'mcu1', elapsedUs: 0, channels: [{ channel_id: 0, dx: 5, dy: 0 }] },
      ...Array.from({ length: atUs / intervalUs + 2 }, (_, index) => ({
        board: 'mcu0', elapsedUs: index * intervalUs, channels: [{ channel_id: 0, dx: index, dy: 0 }]
      }))
    ] }
    const late = replayState(initialState, saved, atUs)
    expect(late.traceFrames.mcu0).toHaveLength(TRACE_WINDOW_US / intervalUs + 1)
    expect(late.traceFrames.mcu0[0]).toEqual({ 0: 100, atUs: atUs - TRACE_WINDOW_US })
    expect(late.traceFrames.mcu0.at(-1)).toEqual({ 0: atUs / intervalUs, atUs })
    expect(late.traceFrames.mcu1).toEqual([])
    expect(late.values.mcu1[0].dx).toBe(5)
    expect(replayState(initialState, saved, intervalUs).traceFrames.mcu0).toEqual([{ 0: 0, atUs: 0 }, { 0: 1, atUs: intervalUs }])
  })

  it('preserves raw values, status, quality and tip through files before replay', () => {
    const saved: Recording = { ...recording, frames: [{ board: 'mcu0', elapsedUs: 0, channels: [
      { channel_id: 0, dx: 0, dy: 0, frame_avg: 0, shutter: 0, iqa: 0, status: 3, read_ok: true, suspect_fail: false, tip_dx: 0, tip_dy: 0 },
      { channel_id: 1, dx: 0, dy: 0, frame_avg: 0, shutter: 0, iqa: 0, status: 256, read_ok: false },
      { channel_id: 2, dx: 0, dy: 0, frame_avg: 0, shutter: 0, iqa: 0, status: 768, read_ok: false },
      { channel_id: 3, dx: -2048, dy: 2047, frame_avg: 0, shutter: 0, iqa: 0, status: 1, read_ok: true, tip_dx: 2048, tip_dy: 2047 },
      { channel_id: 4, dx: 0, dy: 0, frame_avg: 255, shutter: 45, iqa: 0, status: 2, read_ok: false },
      { channel_id: 5, dx: -32768, dy: -32768, frame_avg: -1, shutter: -1, iqa: -1, status: 64, read_ok: false }
    ] }] }
    const loaded = fromFiles(toFiles(saved))
    expect(loaded).toEqual(saved)
    const replayed = replayState(initialState, loaded, 0)
    expect(rawVector(replayed.values.mcu0[0])).toEqual({ dx: 0, dy: 0 })
    expect(rawVector(replayed.values.mcu0[3])).toEqual({ dx: -2048, dy: 2047 })
    for (const id of [1, 2, 4, 5]) {
      expect(rawVector(replayed.values.mcu0[id])).toBeNull()
      expect(replayed.traceFrames.mcu0[0][id]).toBeUndefined()
    }
  })

  it('uses stored status defensively when read_ok is missing or contradictory', () => {
    const saved: Recording = { ...recording, frames: [{ board: 'mcu0', elapsedUs: 0, channels: [
      { channel_id: 0, dx: 0, dy: 0, status: 256 },
      { channel_id: 1, dx: 0, dy: 0, status: 768, read_ok: true },
      { channel_id: 2, dx: -32768, dy: 0, status: 1, read_ok: true },
      { channel_id: 3, dx: 0, dy: 0, status: 1, read_ok: false },
      { channel_id: 4, dx: 0, dy: 0, status: 3 }
    ] }] }
    const loaded = fromFiles(toFiles(saved))
    expect(loaded.frames[0].channels.map((channel) => channel.read_ok)).toEqual([false, false, false, false, true])
    const replayed = replayState(initialState, loaded, 0)
    expect(rawVector(replayed.values.mcu0[0])).toBeNull()
    expect(rawVector(replayed.values.mcu0[1])).toBeNull()
    expect(rawVector(replayed.values.mcu0[4])).toEqual({ dx: 0, dy: 0 })
  })

  it('names the save folder by the local clock, not the UTC stamp', () => {
    const zone = process.env.TZ
    process.env.TZ = 'Asia/Seoul'
    try {
      expect(folderName(recording)).toBe('20261029-143005_r1')
      expect(folderName({ ...recording, startedAt: '2026-11-11T01:14:48.5+00:00' })).toBe('20261111-101448_r1')
      expect(folderName({ ...recording, startedAt: 'unknown' })).toBe('r1')
    } finally {
      if (zone === undefined) delete process.env.TZ
      else process.env.TZ = zone
    }
  })

  it('ignores sensor CSVs left in a reused folder by another recording', () => {
    const single: Recording = { ...recording, frames: recording.frames.filter((frame) => frame.board === 'mcu0') }
    const leftover = toFiles(recording)['sensor_mcu1.csv']
    expect(fromFiles({ ...toFiles(single), 'sensor_mcu1.csv': leftover })).toEqual(single)
  })

  it('reads old dx/dy files without inventing read success or a tip placement', () => {
    const files = {
      'session.json': JSON.stringify({ recording_id: 'r1', recording_started_at: recording.startedAt }),
      'sensor_mcu0.csv': 'elapsed_us,ch0_dx,ch0_dy\n0,0,0\n'
    }
    const loaded = fromFiles(files)
    expect(loaded.frames[0].channels).toEqual([{ channel_id: 0, dx: 0, dy: 0 }])
    expect(loaded.frames[0].channels[0].read_ok).toBeUndefined()
    expect(loaded.frames[0].channels[0].tip_dx).toBeUndefined()
  })

  it('rejects partial rows, partial motion, invalid statuses and invalid booleans', () => {
    const files = { 'session.json': JSON.stringify({ recording_id: 'r1', recording_started_at: recording.startedAt }) }
    for (const csv of [
      'elapsed_us,ch0_dx,ch0_dy\n0,0\n',
      'elapsed_us,ch0_dx,ch0_dy\n0,0,\n',
      'elapsed_us,ch0_dx\n0,0\n',
      'elapsed_us,ch0_dx,ch0_dy,ch0_status\n0,0,0,65536\n',
      'elapsed_us,ch0_dx,ch0_dy,ch0_read_ok\n0,0,0,true\n',
      'elapsed_us,ch0_dx,ch0_dy\n0,NaN,0\n'
    ]) expect(() => fromFiles({ ...files, 'sensor_mcu0.csv': csv })).toThrow()
  })
})
