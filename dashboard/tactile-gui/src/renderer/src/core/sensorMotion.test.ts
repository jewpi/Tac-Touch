import { describe, expect, it } from 'vitest'
import { rawVector, readSensorMessage, tipVector } from './sensorMessage'

const sample = { channel_id: 2, dx: -2048, dy: 1, tip_dx: 2048, tip_dy: 1.5, read_ok: true, suspect_fail: false,
  iqa: 20, motion_status: 0x18, motion_quality: 0.6, status: null, frame_avg: null, shutter: null }
const frame = (channel: object = sample) => ({
  type: 'msg', topic: 'sensor/frame', source: 'sensor:motion_a', session: 'one', seq: 1,
  msg_ver: '0.1', t_host_us: 1000000, t_device_ms: 20,
  payload: { source_profile: 'motion', sequence: 1, schema_version: 3, channels: [channel] }
})

describe('Motion sensor boundary', () => {
  it('preserves raw and already-computed MCU tip values without interpreting Motion status as csv_v2 bits', () => {
    const message = frame()
    const result = readSensorMessage(message)
    expect(result.kind).toBe('message')
    if (result.kind !== 'message' || result.message.topic !== 'sensor/frame') throw new Error('Not a frame')
    expect(result.message).toBe(message)
    expect(rawVector(result.message.payload.channels[0])).toEqual({ dx: -2048, dy: 1 })
    expect(tipVector(result.message.payload.channels[0])).toEqual({ dx: 2048, dy: 1.5 })
  })

  it('keeps unavailable raw values null and failed readings out of display vectors', () => {
    const unavailable = { ...sample, dx: null, dy: null, tip_dx: null, tip_dy: null, read_ok: false }
    expect(readSensorMessage(frame(unavailable)).kind).toBe('message')
    expect(rawVector(unavailable)).toBeNull()
    expect(tipVector(unavailable)).toBeNull()
  })

  it('preserves an unavailable IQA from Motion v1 without relaxing the legacy contract', () => {
    const message = frame({ ...sample, iqa: null })
    expect(readSensorMessage(message).kind).toBe('error')
    expect(readSensorMessage({ ...message, payload: { ...message.payload, motion_wire_version: 1 } }).kind).toBe('message')
  })

  it.each([
    { ...sample, dx: -2049 }, { ...sample, dx: 0.5 }, { ...sample, iqa: 256 },
    { ...sample, motion_status: -1 }, { ...sample, tip_dx: Infinity }, { ...sample, read_ok: null },
    { ...sample, status: 1 }, { ...sample, shutter: 2 }
  ])('rejects invalid Motion fields without falling back to another schema', (channel) => {
    expect(readSensorMessage(frame(channel)).kind).toBe('error')
  })
})
