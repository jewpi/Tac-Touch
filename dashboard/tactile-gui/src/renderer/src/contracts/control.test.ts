import { describe, expect, it } from 'vitest'
import { correctionStartBody, slipThresholdSettings } from './control'

const request = { deviceKey: 'g0', generation: 2, source: 'sensor:board', inputFormat: 'motion', policy: 'hold_motion' as const, position: 500, force: 20, maximum: 16 }
describe('correction policy requests', () => {
  it('sends the same Motion limit to the session and policy without relaxing the position floor', () => {
    expect(correctionStartBody({ ...request, maximum: 4 })).toMatchObject({ policy: 'hold_motion', anchor_position: 500, max_close_delta: 4,
      settings: { min_grip_position: 50, position_feedback_max_close_delta: 4 } })
    expect(correctionStartBody({ ...request, inputFormat: 'csv_v2', policy: 'bounded_step', maximum: 0 })).not.toHaveProperty('settings')
  })

  it('rejects mismatched inputs and out-of-range Motion anchors before sending', () => {
    for (const invalid of [{ policy: 'bounded_step' as const }, { inputFormat: 'csv' }, { inputFormat: undefined }, { position: 50 }, { maximum: 0 }, { maximum: 451 }, { force: 101 }])
      expect(() => correctionStartBody({ ...request, ...invalid })).toThrow()
  })

  it('sends a session threshold below the old release threshold without conflicting settings', () => {
    expect(correctionStartBody({ ...request, slipThreshold: 0.1 })).toMatchObject({ settings: {
      slip_trigger_score: 0.1, slip_release_score: 0.1, min_grip_position: 50, position_feedback_max_close_delta: 16 } })
    expect(slipThresholdSettings(0.8)).toEqual({ slip_trigger_score: 0.8, slip_release_score: 0.8, position_relax_score_threshold: 0.8 })
    for (const invalid of [0, 1, -0.1, 1.1, NaN, Infinity]) {
      expect(() => correctionStartBody({ ...request, slipThreshold: invalid })).toThrow('임계값')
    }
  })
})
