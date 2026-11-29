import { rawVector } from '../../core/sensorMessage'
import type { AppState, Values } from '../../state/app'

export const MAX_DISPLAY_DEADBAND = 100

export const displayMagnitude = (magnitude: number, deadband: number): number => magnitude <= deadband ? 0 : magnitude

export function displaySensorSample(sample: Values[number], deadband: number): Values[number] {
  if (deadband === 0) return sample
  const raw = rawVector(sample)
  if (!raw || displayMagnitude(Math.hypot(raw.dx, raw.dy), deadband) !== 0) return sample
  const tip = typeof sample.tip_dx === 'number' && typeof sample.tip_dy === 'number' ? { tip_dx: 0, tip_dy: 0 } : {}
  return { ...sample, dx: 0, dy: 0, ...tip }
}

/** Project the same raw-count threshold onto current cells and chart history. */
export function sensorDisplay(state: AppState, deadband: number): AppState {
  if (deadband === 0) return state
  return {
    ...state,
    values: Object.fromEntries(Object.entries(state.values).map(([board, samples]) => [
      board,
      Object.fromEntries(Object.entries(samples).map(([channel, sample]) => [channel, displaySensorSample(sample, deadband)]))
    ])),
    traceFrames: Object.fromEntries(Object.entries(state.traceFrames).map(([board, frames]) => [
      board,
      frames.map((frame) => Object.fromEntries(Object.entries(frame).map(([channel, magnitude]) => [
        channel, channel === 'atUs' || magnitude === undefined ? magnitude : displayMagnitude(magnitude, deadband)
      ])))
    ]))
  }
}
