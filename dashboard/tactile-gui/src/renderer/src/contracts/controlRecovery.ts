import { object } from './scenarios'

export interface ControlRecoveryDevices { robot: string; gripper: string }
export interface ControlRecovery {
  job_id: string | null; command_id: string | null; state: 'idle' | 'running' | 'succeeded' | 'failed'
  phase: string; detail: string; devices: Partial<ControlRecoveryDevices>; actions: string[]
  robot_mode: number | null; error: string | null
}

export function readControlRecovery(value: unknown): ControlRecovery | null {
  if (!object(value) || !['idle', 'running', 'succeeded', 'failed'].includes(String(value.state)) ||
    ![value.job_id, value.command_id, value.error].every((v) => v === null || typeof v === 'string') ||
    typeof value.phase !== 'string' || typeof value.detail !== 'string' || !object(value.devices) ||
    Object.entries(value.devices).some(([role, source]) => !['robot', 'gripper'].includes(role) || typeof source !== 'string' || !new RegExp(`^${role}:[A-Za-z0-9_-]{1,64}$`).test(source)) ||
    !Array.isArray(value.actions) || !value.actions.every((action) => typeof action === 'string') ||
    !(value.robot_mode === null || typeof value.robot_mode === 'number' && Number.isSafeInteger(value.robot_mode))) return null
  return value as unknown as ControlRecovery
}

export function controlRecoveryStartBody(devices: ControlRecoveryDevices, confirmIdle: boolean, commandId: string): Record<string, unknown> {
  if (!confirmIdle) throw new Error('장비 유휴 상태와 주변을 확인한 뒤 복구를 시작하세요')
  const robot = devices.robot.trim(), gripper = devices.gripper.trim()
  if (!/^robot:[A-Za-z0-9_-]{1,64}$/.test(robot) || !/^gripper:[A-Za-z0-9_-]{1,64}$/.test(gripper))
    throw new Error('복구할 로봇암과 그리퍼 장비 출처를 확인하세요')
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(commandId)) throw new Error('복구 요청 ID를 확인하세요')
  return { action: 'start', command_id: commandId, devices: { robot, gripper }, confirm_idle: true }
}
