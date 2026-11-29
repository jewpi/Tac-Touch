import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { deviceFaults } from '../app/deviceStatus'
import type { ApplicationMessage } from '../contracts/protocol'
import { createMockCore, shearSimulator, type Incoming } from './mockCore'

describe('mock shear signal', () => {
  it('reports integer counts that move around, with left and right fingers loaded in opposite x', () => {
    const board = shearSimulator([0, 1, 2, 3, 4, 5, 6, 7])
    const frames = Array.from({ length: 2000 }, board)
    const dx = frames.flatMap((f) => f.map((s) => s.dx as number))
    expect(dx.every(Number.isInteger)).toBe(true)
    expect(new Set(dx).size).toBeGreaterThan(8)
    expect(Math.max(...dx.map(Math.abs))).toBeGreaterThanOrEqual(6) // slip bursts or glitches show up
    const sum = (id: number): number => frames.reduce((total, f) => total + (f[id].dx as number), 0)
    expect(sum(0)).toBeGreaterThan(0)
    expect(sum(7)).toBeLessThan(0)
  })
})

describe('mock gripper·robot arm faults', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it('raises a mock fault while streaming and clears it on reset', () => {
    const core = createMockCore({ stepMs: 1, frameMs: 5, faultAfterMs: -1 })
    const latest = new Map<string, ApplicationMessage>()
    const replies: Incoming[] = []
    core.subscribe((m) => {
      if (m.type === 'res') replies.push(m)
      else if (m.type === 'msg') latest.set(`${m.topic}:${m.source}`, m as ApplicationMessage)
    })
    expect(deviceFaults(latest.values())).toEqual([])
    core.send({ type: 'req', req_id: 'c', session: core.session, kind: 'device/connect', body: { role: 'collector', port: 'COM5', device_key: 'mcu0' } })
    vi.advanceTimersByTime(30)
    expect(deviceFaults(latest.values())).toHaveLength(1)

    core.send({ type: 'req', req_id: 'r', session: core.session, kind: 'control/request', body: { action: 'reset', device_key: 'mock-gripper' } })
    expect(replies.at(-1)).toMatchObject({ req_id: 'r', status: 'applied' })
    expect(deviceFaults(latest.values())).toEqual([])
    core.dispose()
  })
})
