import { describe, expect, it, vi } from 'vitest'
import { execFile, type ChildProcess } from 'node:child_process'
import { CleanupIncompleteError, createManagedCore, desktopHelper } from './managedCore'

vi.mock('node:child_process', () => ({ execFile: vi.fn() }))

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}

const endpoint = { path: '/tmp/synthetic.sock', token: 'a'.repeat(32) }
const endpointJson = JSON.stringify(endpoint)

describe('managed desktop lifecycle', () => {
  it('shares bootstrap across windows and keeps its established path without restarting', async () => {
    const startup = deferred<string>()
    const helper = vi.fn(() => startup.promise), core = createManagedCore(helper)
    const one = core.connection(), two = core.connection()
    expect(one).toBe(two)
    startup.resolve(endpointJson)
    await expect(one).resolves.toEqual(endpoint)
    await expect(core.connection()).resolves.toEqual(endpoint)
    expect(helper).toHaveBeenCalledTimes(1)
  })
  it('fences reconnects, waits for pending startup, and stops exactly once', async () => {
    const startup = deferred<string>(), ended = deferred<string>(), calls: boolean[] = []
    const core = createManagedCore((stop) => { calls.push(stop); return stop ? ended.promise : startup.promise })
    const initial = core.connection()
    const stop = core.stop()
    expect(core.stop()).toBe(stop)
    await expect(core.connection()).rejects.toThrow('종료')
    expect(calls).toEqual([false])
    startup.resolve(endpointJson)
    await initial
    await Promise.resolve()
    expect(calls).toEqual([false, true])
    ended.resolve('')
    await stop
    await expect(core.connection()).rejects.toThrow('종료')
    await core.stop()
    expect(calls).toEqual([false, true])
  })
  it('allows a failed stop to be retried while keeping the established endpoint', async () => {
    let stops = 0
    const core = createManagedCore(async (stop) => {
      if (stop && ++stops === 1) throw new Error('not stopped')
      return endpointJson
    })
    await core.connection()
    await expect(core.stop()).rejects.toThrow('not stopped')
    await expect(core.connection()).resolves.toEqual(endpoint)
    await expect(core.stop()).resolves.toBeUndefined()
    expect(stops).toBe(2)
  })
  it('retains confirmed cleanup failure and fences reconnects without rerunning the helper', async () => {
    const error = new CleanupIncompleteError()
    const helper = vi.fn(async (stop: boolean) => {
      if (stop) throw error
      return endpointJson
    })
    const core = createManagedCore(helper)
    await core.connection()
    await expect(core.stop()).rejects.toBe(error)
    await expect(core.connection()).rejects.toThrow('종료')
    await expect(core.stop()).rejects.toBe(error)
    expect(core.stopping).toBe(true)
    expect(helper.mock.calls).toEqual([[false], [true]])
  })
  it('rejects invalid helper endpoints and permits initial-bootstrap retry', async () => {
    const helper = vi.fn().mockResolvedValueOnce('{"path":"relative"}').mockResolvedValueOnce(endpointJson)
    const core = createManagedCore(helper)
    await expect(core.connection()).rejects.toThrow('연결 정보')
    await expect(core.connection()).resolves.toEqual(endpoint)
    expect(helper).toHaveBeenCalledTimes(2)
  })
})

describe('desktop helper exit contract', () => {
  it.each([
    { stop: true, code: 2, confirmed: true },
    { stop: true, code: 1, confirmed: false },
    { stop: true, code: 3, confirmed: false },
    { stop: true, code: 'ENOENT', confirmed: false },
    { stop: true, code: 2, killed: true, confirmed: false },
    { stop: true, code: 2, signal: 'SIGTERM' as const, confirmed: false },
    { stop: false, code: 2, confirmed: false }
  ])('classifies $code on stop=$stop without exposing helper diagnostics', async ({ stop, code, killed, signal, confirmed }) => {
    const error = Object.assign(new Error('private helper diagnostic'), { code, killed, signal })
    vi.mocked(execFile).mockImplementationOnce((_file, _args, _options, callback) => {
      callback?.(error, '', 'private stderr')
      return {} as ChildProcess
    })
    const result = desktopHelper('/tmp/synthetic-resources', false)(stop)
    await expect(result).rejects.toBeInstanceOf(confirmed ? CleanupIncompleteError : Error)
    await expect(result).rejects.not.toThrow('private')
    if (!confirmed) await expect(result).rejects.not.toBeInstanceOf(CleanupIncompleteError)
  })
  it('accepts clean exit and keeps stop timeout above the backend deadline', async () => {
    vi.mocked(execFile).mockImplementationOnce((_file, _args, _options, callback) => {
      callback?.(null, '', '')
      return {} as ChildProcess
    })
    await expect(desktopHelper('/tmp/synthetic-resources', true)(true)).resolves.toBe('')
    expect(execFile).toHaveBeenLastCalledWith('/usr/bin/python3', ['-m', 'core.application.desktop', '--stop', '--demo'],
      expect.objectContaining({ timeout: 60000 }), expect.any(Function))
  })
})
