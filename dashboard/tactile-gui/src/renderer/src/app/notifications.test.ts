import { describe, expect, it } from 'vitest'
import { APPLICATION_TOPICS, type ApplicationMessage } from '../contracts/protocol'
import { applicationNotice } from './notifications'

describe('application diagnostics', () => {
  it('allows backend failures and correction invalidation events and displays their reason', () => {
    expect(APPLICATION_TOPICS.has('app/error')).toBe(true)
    expect(APPLICATION_TOPICS.has('control/event')).toBe(true)
    expect(applicationNotice({ type: 'msg', topic: 'app/error', source: 'core', payload: { detail: '기록 불완전' } })).toBe('기록 불완전')
    expect(applicationNotice({ type: 'msg', topic: 'control/event', source: 'gripper:g0', payload: { reason: '센서 입력 만료' } })).toBe('gripper:g0: 센서 입력 만료')
  })

  it('does not treat malformed diagnostics or ordinary state as a user notification', () => {
    for (const message of [
      { type: 'msg', topic: 'app/error', source: 'core', payload: { detail: 42 } },
      { type: 'msg', topic: 'control/event', source: 'gripper:g0', payload: {} },
      { type: 'msg', topic: 'app/state', source: 'core', payload: { detail: 'state' } }
    ] as ApplicationMessage[]) expect(applicationNotice(message)).toBeNull()
  })
})
