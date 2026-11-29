import { describe, expect, it } from 'vitest'
import type { ApplicationMessage } from '../contracts/protocol'
import { controlDeviceKeys, deviceFaults } from './deviceStatus'

const msg = (topic: string, source: string, payload: Record<string, unknown>): ApplicationMessage =>
  ({ type: 'msg', topic, source, payload }) as unknown as ApplicationMessage

describe('device status for the dashboard header', () => {
  it('lists gripper and robot faults the backend reports, and nothing else', () => {
    const faults = deviceFaults([
      msg('control/state', 'gripper:g0', { device_key: 'g0', fault: 'scenario state uncertain' }),
      msg('control/state', 'gripper:g1', { device_key: 'g1', fault: null }),
      msg('robot/state', 'robot:nova2', { error: 'joint limit' }),
      msg('sensor/link', 'sensor:mcu0', { fault: 'ignored' })
    ])
    expect(faults).toEqual(['그리퍼 g0: scenario state uncertain', '로봇암 robot:nova2: joint limit'])
    expect(controlDeviceKeys([msg('control/state', 'gripper:g0', { device_key: 'g0' })])).toEqual(['g0'])
  })
})
