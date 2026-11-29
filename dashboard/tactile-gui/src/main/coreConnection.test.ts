import { describe, expect, it } from 'vitest'
import { coreConnection } from './coreConnection'

describe('runtime core connection', () => {
  it('keeps credentials in runtime configuration and defaults to the local gateway', () => {
    expect(coreConnection({})).toEqual({})
    expect(coreConnection({ TACTILE_GUI_TOKEN: 'test-only-token' })).toEqual({ url: 'ws://127.0.0.1:8765/', token: 'test-only-token' })
    expect(coreConnection({ TACTILE_CORE_URL: 'ws://localhost:9000' })).toEqual({ url: 'ws://localhost:9000/' })
  })
  it.each(['ws://remote.example:8765', 'https://localhost', 'ws://user:pass@localhost', 'ws://localhost?token=x', 'ws://localhost/#token'])('refuses credential forwarding to %s', (url) => {
    expect(() => coreConnection({ TACTILE_CORE_URL: url, TACTILE_GUI_TOKEN: 'test-only-token' })).toThrow()
  })
})
