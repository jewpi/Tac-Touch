import { describe, expect, it } from 'vitest'
import { missingRosStateSources, rosConfig, rosDraft, sameRosConfig, type RosDeviceStatus, type RosStatus } from './model'

describe('missing ROS state sources', () => {
  const config = rosConfig({ ...rosDraft(null, null), distro: 'humble', arm_driver: 'nova2', gripper_driver: 'ag95' })!
  const missing: RosDeviceStatus = { state: 'unavailable', ownership: 'none', detail: 'No matching ROS state source' }
  const status: RosStatus = { phase: 'connected', detail: '', config, config_revision: 'test', arm: missing, gripper: missing }

  it('identifies missing sources only for configured roles after observation is connected', () => {
    expect(missingRosStateSources(status)).toEqual(['arm', 'gripper'])
    expect(missingRosStateSources({ ...status, phase: 'connecting' })).toEqual([])
    expect(missingRosStateSources({ ...status, config: { ...config, arm_driver: 'disabled' } })).toEqual(['gripper'])
  })

  it('keeps existing and app-started drivers distinct from missing sources', () => {
    expect(missingRosStateSources({ ...status, arm: { ...missing, state: 'stale', ownership: 'external' },
      gripper: { ...missing, ownership: 'app' } })).toEqual([])
    expect(missingRosStateSources({ ...status, arm: { ...missing, state: 'waiting' },
      gripper: { ...missing, ownership: 'external' } })).toEqual([])
    expect(missingRosStateSources({ ...status, gripper: { ...missing, endpoint_unknown: true } })).toEqual(['arm'])
  })

  it('requires a distinct command topic and preserves explicitly selected gripper bounds', () => {
    const draft = { ...rosDraft(config, null), gripper_control: { ...config.gripper_control!, enabled: true } }
    const selected = rosConfig(draft)!
    expect(selected.gripper_control).toMatchObject({ enabled: true, topic: '/gripper_cmd', min_position: 300, min_force: 20 })
    expect(sameRosConfig(selected, JSON.parse(JSON.stringify(selected)))).toBe(true)
    expect(sameRosConfig(selected, { ...selected, gripper_control: { ...selected.gripper_control!, min_position: 400 } })).toBe(false)
    expect(rosConfig({ ...draft, gripper_driver: 'custom' })).toBeNull()
    expect(rosConfig({ ...draft, gripper_control: { ...draft.gripper_control, min_force: 10 } })).toBeNull()
    expect(rosConfig({ ...draft, gripper_control: { ...draft.gripper_control, topic: config.gripper_topic } })).toBeNull()
  })

  it('round-trips the supplied Pick-place minimum 200 without changing other bounds or the default', () => {
    const draft = rosDraft(config, null)
    const changed = rosConfig({ ...draft, gripper_control: { ...draft.gripper_control!, min_position: 200 } })!
    expect(changed.gripper_control).toEqual({ ...config.gripper_control!, enabled: true, min_position: 200 })
    expect(rosConfig(rosDraft(changed, null))).toEqual(changed)
    expect(config.gripper_control?.min_position).toBe(300)
    expect(rosConfig({ ...draft, gripper_control: { ...draft.gripper_control!, min_position: 1001 } })).toBeNull()
    expect(rosConfig({ ...draft, gripper_control: { ...draft.gripper_control!, min_position: 400, max_position: 200 } })).toBeNull()
  })

  it('automatically binds AG95 and normalizes the removed legacy toggle without resetting limits', () => {
    const { gripper_control: _, ...withoutControl } = config
    expect(sameRosConfig(config, withoutControl)).toBe(true)
    expect(rosConfig(rosDraft(withoutControl, null))?.gripper_control).toMatchObject({ enabled: true, topic: '/gripper_cmd', device_key: 'gripper0' })
    const legacy = { ...config, gripper_control: { ...config.gripper_control!, enabled: false, min_position: 400, max_force: 70 } }
    const normalized = rosConfig(rosDraft(legacy, null))!
    expect(normalized.gripper_control).toMatchObject({ enabled: true, min_position: 400, max_force: 70 })
    expect(sameRosConfig(normalized, legacy)).toBe(true)
    expect(rosConfig({ ...rosDraft(null, null), distro: 'humble', gripper_driver: 'disabled' })?.gripper_control?.enabled).toBe(false)
    expect(rosConfig({ ...rosDraft(null, null), distro: 'humble', gripper_driver: 'custom' })?.gripper_control?.enabled).toBe(false)
  })
})
