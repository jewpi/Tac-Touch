import { describe, expect, it, vi } from 'vitest'
import { appReducer, initialState, type Collector, type SensorGroup } from '../../state/app'
import type { Res } from '../../contracts/protocol'
import { collectorSensorDependencies, detachSensor, forgetCollector, type Call } from './DeviceDialog'

const sensor = (id: string, extra: Partial<SensorGroup> = {}): SensorGroup =>
  ({ id, name: id, board: 'board', kinds: {}, channels: [0], rows: 1, cols: 1, mechanismId: null, link: null, ...extra })

describe('board removal takes its sensors; 떼기 takes a sensor off its mechanism', () => {
  it('lists every sensor on the board and the attached ones; a product profile keeps the board', () => {
    const groups = [
      sensor('S1'),
      sensor('S2', { mechanismId: 'mech1', link: 'tip', slot: 'tactile_sensor_S1' }),
      sensor('S3', { board: 'other' })
    ]
    expect(collectorSensorDependencies(groups, 'board')).toEqual({ removed: ['S1', 'S2'], attached: ['S2'], product: [] })
    const product = sensor('P1', { product: { profile_id: 'plate', version: '1', sensors: [] } })
    expect(collectorSensorDependencies([...groups, product], 'board').product).toEqual(['P1'])
  })

  it('detaches a sensor from its mechanism and keeps it on its board', () => {
    const attached = sensor('S2', { mechanismId: 'mech1', link: 'tip', mount: { link: 'tip', face: '+X', position: [0, 0, 0], rotation: [0, 0, 0] }, slot: 'tactile_sensor_S1' })
    const [after] = appReducer({ ...initialState, groups: [attached] }, detachSensor('S2')).groups
    expect(after).toMatchObject({ id: 'S2', board: 'board', mechanismId: null, link: null, mount: null, slot: null })
  })
})

const collector: Collector = { key: 'board', name: 'Board', port: 'COM5', info: '', link: 'connected', channels: [], layout: [], lastFrameAt: null, data: 'none' }
const response = (status: Res['status']): Res => ({ type: 'res', req_id: 'request', session: 'test', status })
const setup = () => {
  const requests: { kind: string; reply: (res: Res) => void }[] = []
  const call: Call = (kind, _body, reply) => { requests.push({ kind, reply: reply! }) }
  const dispatch = vi.fn(), result = vi.fn()
  return { requests, call, dispatch, result }
}

describe('collector removal handshake', () => {
  it('waits for disconnect and forget acknowledgements before deleting local state', () => {
    const app = setup()
    forgetCollector(collector, app.call, app.dispatch, app.result)
    expect(app.requests.map((r) => r.kind)).toEqual(['device/disconnect'])
    app.requests[0].reply(response('accepted'))
    expect(app.dispatch).not.toHaveBeenCalled()
    app.requests[0].reply(response('applied'))
    expect(app.requests.map((r) => r.kind)).toEqual(['device/disconnect', 'device/forget'])
    expect(app.dispatch).not.toHaveBeenCalled()
    app.requests[1].reply(response('applied'))
    expect(app.dispatch).toHaveBeenCalledWith({ type: 'collector/remove', key: 'board' })
  })

  it('keeps the local board when either operation is rejected or uncertain', () => {
    for (const status of ['rejected', 'timeout', 'unknown'] as const) {
      const app = setup()
      forgetCollector(collector, app.call, app.dispatch, app.result)
      app.requests[0].reply(response(status))
      expect(app.requests).toHaveLength(1)
      expect(app.dispatch).not.toHaveBeenCalled()
      const disconnected = setup()
      forgetCollector({ ...collector, link: 'disconnected' }, disconnected.call, disconnected.dispatch, disconnected.result)
      expect(disconnected.requests[0].kind).toBe('device/forget')
      disconnected.requests[0].reply(response(status))
      expect(disconnected.dispatch).not.toHaveBeenCalled()
    }
  })
})
