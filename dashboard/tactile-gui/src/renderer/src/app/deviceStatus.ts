import type { ApplicationMessage } from '../contracts/protocol'

/**
 * Device problems to show in the dashboard header (S15P31C105-333 오류 표시): a gripper's `fault` from control/state
 * and a robot arm's `fault`/`error` from robot/state, as reported by the backend. The GUI only shows them; it does not
 * judge device health itself.
 */
export function deviceFaults(messages: Iterable<ApplicationMessage>): string[] {
  const faults: string[] = []
  for (const message of messages) {
    if (message.topic !== 'control/state' && message.topic !== 'robot/state') continue
    const payload = message.payload
    const reason = [payload.fault, payload.error].find((value): value is string => typeof value === 'string' && value.trim() !== '')
    if (!reason) continue
    const who = message.topic === 'control/state' ? `그리퍼 ${String(payload.device_key ?? message.source)}` : `로봇암 ${message.source}`
    faults.push(`${who}: ${reason.trim().slice(0, 200)}`)
  }
  return faults
}

/** Control devices the backend reports (control/state), the targets of the 리셋 request. */
export function controlDeviceKeys(messages: Iterable<ApplicationMessage>): string[] {
  const keys: string[] = []
  for (const message of messages)
    if (message.topic === 'control/state' && typeof message.payload.device_key === 'string') keys.push(message.payload.device_key)
  return keys
}
