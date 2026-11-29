import type { ApplicationMessage } from '../contracts/protocol'

/** Feature diagnostics are user-visible and never interpreted as sensor input. */
export function applicationNotice(message: ApplicationMessage): string | null {
  if (message.topic === 'app/error' && typeof message.payload.detail === 'string')
    return message.payload.detail.trim().slice(0, 1000) || '앱 내부 오류가 발생했습니다'
  if (message.topic === 'control/event' && typeof message.payload.reason === 'string')
    return `${message.source}: ${message.payload.reason.trim().slice(0, 1000)}`
  return null
}
