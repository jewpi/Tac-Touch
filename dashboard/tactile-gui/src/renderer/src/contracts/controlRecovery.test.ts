import { describe, expect, it } from 'vitest'
import { controlRecoveryStartBody, readControlRecovery } from './controlRecovery'

const commandId = '12345678-1234-4234-8234-123456789abc'
const devices = { robot: 'robot:arm0', gripper: 'gripper:gripper0' }
const running = { job_id: 'recovery-1', command_id: commandId, state: 'running', phase: 'clear_error', detail: 'Clearing robot error',
  devices, actions: ['ClearError'], robot_mode: 9, error: null }

describe('arm and gripper recovery contract', () => {
  it('requires exact device sources and explicit idle confirmation while preserving one command id', () => {
    expect(controlRecoveryStartBody({ ...devices, robot: ' robot:arm0 ' }, true, commandId)).toEqual({
      action: 'start', command_id: commandId, devices, confirm_idle: true })
    expect(() => controlRecoveryStartBody(devices, false, commandId)).toThrow('유휴')
    expect(() => controlRecoveryStartBody({ ...devices, robot: 'arm0' }, true, commandId)).toThrow('장비 출처')
    expect(() => controlRecoveryStartBody({ ...devices, gripper: 'robot:arm0' }, true, commandId)).toThrow('장비 출처')
    expect(() => controlRecoveryStartBody(devices, true, 'old')).toThrow('요청 ID')
  })
  it('reads progress, terminal errors and idle snapshots without treating service actions as completion', () => {
    expect(readControlRecovery(running)).toEqual(running)
    expect(readControlRecovery({ ...running, state: 'failed', phase: 'verify_gripper', error: 'No fresh gripper state' }))
      .toMatchObject({ state: 'failed', error: 'No fresh gripper state' })
    expect(readControlRecovery({ ...running, state: 'idle', phase: '', devices: {}, actions: [], job_id: null,
      command_id: null, robot_mode: null })).toMatchObject({ state: 'idle' })
    for (const invalid of [{ state: 'accepted' }, { devices: { robot: 1 } }, { actions: [1] }, { robot_mode: NaN }, { error: {} }])
      expect(readControlRecovery({ ...running, ...invalid })).toBeNull()
  })
})
