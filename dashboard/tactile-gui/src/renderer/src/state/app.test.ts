import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createMockCore, type Incoming } from '../core/mockCore'
import type { Res } from '../model/request'
import { appReducer, cellSpans, channelRange, codeName, composite, initialState, isPlaceLink, nameProblem, PRESETS, receiveRate, slotProblem, slotSource, toView, usedChannels, type Action, type AppState } from './app'

const run = (actions: Action[], state: AppState = initialState): AppState => actions.reduce(appReducer, state)
const link = (state: 'connecting' | 'connected' | 'no_data' | 'disconnected', source = 'sensor:mcu0'): Action => ({
  type: 'core',
  mock: true,
  at: '12:00:00',
  msg: { type: 'msg', topic: 'sensor/link', source, payload: { state, port: 'COM5', lost: 0, invalid_lines: 0, profile_unknown: false, channels: [0, 1, 2, 3] } }
})
const frame = (at: string, source = 'sensor:mcu0'): Action => ({
  type: 'core',
  mock: true,
  at,
  msg: { type: 'msg', topic: 'sensor/frame', source, payload: { channels: [{ channel_id: 0, dx: 6, dy: -1 }, { channel_id: 1, dx: 4, dy: -1 }] } }
})
const request: Action = { type: 'collector/request', key: 'mcu0', port: 'COM5', info: 'Arduino GIGA R1' }

it('uses Motion for a new collector and keeps the format on reconnect', () => {
  expect(run([request]).collectors[0].inputFormat).toBe('motion')
  const connected = run([{ ...request, inputFormat: 'csv_v2' }, link('connected'), link('disconnected')])
  expect(run([request], connected).collectors[0].inputFormat).toBe('csv_v2')
})

describe('receiveRate', () => {
  it('counts frames per second over the last 2 s of receive times', () => {
    expect(receiveRate([0, 100, 200, 300, 400])).toBeCloseTo(10)
    // Older frames (a pause, then 100 Hz) do not count.
    expect(receiveRate([0, 5000, 5010, 5020, 5030])).toBeCloseTo(100)
    expect(receiveRate([0, 100])).toBeNull()
    expect(receiveRate(undefined)).toBeNull()
    // Frames stamped at one instant (or a clock that went back): no rate instead of Infinity Hz.
    expect(receiveRate([1, 1, 1])).toBeNull()
    expect(receiveRate([5, 3, 1])).toBeNull()
  })

  it('keeps the receive times of the latest frames on the board', () => {
    const at = (atMs: number): Action => ({ ...frame('12:00:00'), atMs }) as Action
    // Frames count once the board is connected (-38); one before that is ignored and has no receive time.
    const state = run([request, at(-100), link('connected'), at(0), at(100), at(200)])
    expect(state.collectors[0].frameTimes).toEqual([0, 100, 200])
  })
})

describe('MY 기구 sensor slots', () => {
  const slot = (link: string, channels: number[]): MySensorInfo => ({
    name: link.slice(-2),
    link,
    parent: 'gripper_finger1_finger_tip_link',
    rows: 2,
    cols: 2,
    position: [-7, 0, 28.2],
    rotation: [-89.9, -90, 0],
    face: '-X',
    board: 'mcu0',
    channels
  })
  // mcu0 connected, its link reporting channels 0–7 (from the CSV header).
  const request: Action = { type: 'collector/request', key: 'mcu0', port: 'COM5', info: '' }
  const header: Action = {
    type: 'core',
    mock: true,
    at: '12:00:00',
    msg: { type: 'msg', topic: 'sensor/link', source: 'sensor:mcu0', payload: { state: 'connected', port: 'COM5', lost: 0, invalid_lines: 0, profile_unknown: false, channels: [0, 1, 2, 3, 4, 5, 6, 7] } }
  }
  const base = run([{ type: 'mechanism/add', preset: PRESETS[0] }, request, header])
  const mech = base.mechanisms[0].id

  it('fills a saved plate with a sensor on the chosen board, placed and with channels as saved', () => {
    const state = appReducer(base, { type: 'slots/fill', mechanismId: mech, fills: [{ sensor: slot('tactile_sensor_S1', [0, 1, 2, 3]), board: 'mcu0' }] })
    expect(state.groups).toMatchObject([
      {
        board: 'mcu0',
        channels: [0, 1, 2, 3],
        rows: 2,
        cols: 2,
        mechanismId: mech,
        slot: 'tactile_sensor_S1',
        mount: { link: 'gripper_finger1_finger_tip_link', face: '-X', position: [-7, 0, 28.2], rotation: [-89.9, -90, 0] }
      }
    ])
  })

  it('skips a filled slot, channels in use, and a board that is not connected', () => {
    const left = slot('tactile_sensor_S1', [0, 1, 2, 3])
    const state = appReducer(base, {
      type: 'slots/fill',
      mechanismId: mech,
      fills: [
        { sensor: left, board: 'mcu0' },
        { sensor: left, board: 'mcu0' },
        { sensor: slot('tactile_sensor_S2', [3, 4, 5, 6]), board: 'mcu0' },
        { sensor: slot('tactile_sensor_S3', [4, 5, 6, 7]), board: 'mcu9' }
      ]
    })
    expect(state.groups.map((g) => g.slot)).toEqual(['tactile_sensor_S1'])
    expect(slotProblem(state, mech, left, 'mcu0')).toBe('이미 센서가 있는 자리입니다')
    expect(slotProblem(state, mech, slot('tactile_sensor_S2', [3, 4, 5, 6]), 'mcu0')).toBe('ch3 사용 중')
    expect(slotProblem(state, mech, slot('tactile_sensor_S2', [4, 5, 6, 7]), 'mcu9')).toBe('연결된 보드가 아닙니다')
    expect(slotProblem(state, mech, slot('tactile_sensor_S2', [4, 5, 6, 7]), 'mcu0')).toBeNull()
  })

  it('takes over the sensor already on exactly the saved channels instead of a new one', () => {
    // S1 on mcu0 ch0–3, attached nowhere (added before the MY 기구): it fills the place, no second sensor.
    const added = appReducer(base, { type: 'groups/add', groups: [{ board: 'mcu0', channels: [0, 1, 2, 3], rows: 2, cols: 2, mechanismId: null, link: null }] })
    const left = slot('tactile_sensor_S1', [0, 1, 2, 3])
    expect(slotSource(added, mech, left, 'mcu0')).toMatchObject({ kind: 'take', moves: false, reshape: false })
    const state = appReducer(added, { type: 'slots/fill', mechanismId: mech, fills: [{ sensor: left, board: 'mcu0' }] })
    expect(state.groups).toHaveLength(1)
    expect(state.groups[0]).toMatchObject({ id: added.groups[0].id, mechanismId: mech, slot: 'tactile_sensor_S1', mount: { link: 'gripper_finger1_finger_tip_link' } })
  })

  it('moves a sensor attached elsewhere to the place picked', () => {
    // S1 on mcu0 ch0–3 is attached to another mechanism (the gripper the MY 기구 was saved from).
    let state = run([{ type: 'mechanism/add', preset: PRESETS[0] }], base)
    const other = state.mechanisms[1].id
    state = appReducer(state, {
      type: 'groups/add',
      groups: [{ board: 'mcu0', channels: [0, 1, 2, 3], rows: 2, cols: 2, mechanismId: other, link: 'gripper_finger1_finger_tip_link', mount: { link: 'gripper_finger1_finger_tip_link', face: '-X', position: [0, 0, 0], rotation: [0, 0, 0] } }]
    })
    const left = slot('tactile_sensor_S1', [0, 1, 2, 3])
    expect(slotSource(state, mech, left, 'mcu0')).toMatchObject({ kind: 'take', moves: true })
    const moved = appReducer(state, { type: 'slots/fill', mechanismId: mech, fills: [{ sensor: left, board: 'mcu0' }] })
    expect(moved.groups).toHaveLength(1)
    expect(moved.groups[0]).toMatchObject({ mechanismId: mech, slot: 'tactile_sensor_S1', mount: { face: '-X', position: [-7, 0, 28.2] } })
  })

  it('takes a sensor of another array size and gives it the saved plate size (1×4 → 2×2)', () => {
    const left = slot('tactile_sensor_S1', [0, 1, 2, 3])
    // Attached nowhere but 1×4: picked in the place menu, it becomes 2×2.
    const loose = appReducer(base, { type: 'groups/add', groups: [{ board: 'mcu0', channels: [0, 1, 2, 3], rows: 1, cols: 4, mechanismId: null, link: null }] })
    expect(slotSource(loose, mech, left, 'mcu0')).toMatchObject({ kind: 'take', moves: false, reshape: true })
    const picked = appReducer(loose, { type: 'slots/fill', mechanismId: mech, fills: [{ sensor: left, board: 'mcu0' }] })
    expect(picked.groups).toHaveLength(1)
    expect(picked.groups[0]).toMatchObject({ id: loose.groups[0].id, slot: 'tactile_sensor_S1', channels: [0, 1, 2, 3], rows: 2, cols: 2 })
    // Attached to another mechanism: moved from the place menu, the same.
    let state = run([{ type: 'mechanism/add', preset: PRESETS[0] }], base)
    state = appReducer(state, {
      type: 'groups/add',
      groups: [{ board: 'mcu0', channels: [0, 1, 2, 3], rows: 1, cols: 4, mechanismId: state.mechanisms[1].id, link: 'gripper_finger1_finger_tip_link', mount: { link: 'gripper_finger1_finger_tip_link', face: '-X', position: [0, 0, 0], rotation: [0, 0, 0] } }]
    })
    const moved = appReducer(state, { type: 'slots/fill', mechanismId: mech, fills: [{ sensor: left, board: 'mcu0' }] })
    expect(moved.groups).toHaveLength(1)
    expect(moved.groups[0]).toMatchObject({ mechanismId: mech, slot: 'tactile_sensor_S1', rows: 2, cols: 2 })
  })

  it('takes a sensor on the same channels in another cell order, in the saved order', () => {
    // A 2×2 made with 순서대로 채우기 (ch0 ch1 / ch2 ch3) and a place saved as ch0 ch2 / ch1 ch3 (the company layout).
    const left = slot('tactile_sensor_S1', [0, 2, 1, 3])
    const loose = appReducer(base, { type: 'groups/add', groups: [{ board: 'mcu0', channels: [0, 1, 2, 3], rows: 2, cols: 2, mechanismId: null, link: null }] })
    expect(slotSource(loose, mech, left, 'mcu0')).toMatchObject({ kind: 'take', moves: false, reshape: true })
    const picked = appReducer(loose, { type: 'slots/fill', mechanismId: mech, fills: [{ sensor: left, board: 'mcu0' }] })
    expect(picked.groups[0]).toMatchObject({ id: loose.groups[0].id, slot: 'tactile_sensor_S1', channels: [0, 2, 1, 3], rows: 2, cols: 2 })
  })

  it('waits for the board channels: none before its header, and only saved channels the board has', () => {
    const left = slot('tactile_sensor_S1', [0, 1, 2, 3])
    // Just requested (still connecting, no channels yet): the place stays empty, then fills once the header comes.
    const connecting = run([{ type: 'mechanism/add', preset: PRESETS[0] }, request])
    const fill = (state: AppState, sensor = left): AppState => appReducer(state, { type: 'slots/fill', mechanismId: mech, fills: [{ sensor, board: 'mcu0' }] })
    expect(slotProblem(connecting, mech, left, 'mcu0')).toBe('보드 채널 확인 전')
    expect(fill(connecting)).toBe(connecting)
    expect(fill(appReducer(connecting, header)).groups).toMatchObject([{ channels: [0, 1, 2, 3], slot: 'tactile_sensor_S1' }])
    // A saved channel the board does not have.
    const far = slot('tactile_sensor_S2', [99])
    expect(slotProblem(base, mech, far, 'mcu0')).toBe('이 보드에 ch99 없음')
    expect(fill(base, far)).toBe(base)
  })

  it('removes a board with every sensor on it, attached ones off their mechanisms too; a MY 기구 keeps its plates', () => {
    const fills = [slot('tactile_sensor_S1', [0, 1, 2, 3]), slot('tactile_sensor_S2', [4, 5, 6, 7])].map((sensor) => ({ sensor, board: 'mcu0' }))
    const filled = appReducer(base, { type: 'slots/fill', mechanismId: mech, fills })
    expect(filled.groups.map((g) => isPlaceLink(g))).toEqual([true, true])
    // A sensor made in the app on the same board goes too.
    const own = appReducer(filled, { type: 'groups/add', groups: [{ board: 'mcu0', channels: [8], rows: 1, cols: 1, mechanismId: null, link: null }] })
    const removed = appReducer(own, { type: 'collector/remove', key: 'mcu0' })
    expect(removed.collectors).toEqual([])
    expect(removed.groups).toEqual([])
    expect(removed.mechanisms.map((m) => m.id)).toEqual([mech])
    // Connected again, nothing fills the places on its own; the place menu does.
    const back = run([request, header], removed)
    expect(back.groups).toEqual([])
    expect(appReducer(back, { type: 'slots/fill', mechanismId: mech, fills }).groups.map((g) => g.slot)).toEqual(['tactile_sensor_S1', 'tactile_sensor_S2'])
    // A board a product profile set up keeps its sensors.
    const product = { ...own, groups: own.groups.map((g, i) => (i === 0 ? { ...g, product: { profile_id: 'plate', version: '1', sensors: [] } } : g)) }
    expect(appReducer(product, { type: 'collector/remove', key: 'mcu0' })).toBe(product)
  })
})

describe('app reducer', () => {
  it('starts empty: no board, no mechanism, grip unavailable', () => {
    const view = toView(initialState, true)
    expect(view.link.state).toBe('none')
    expect(view.gripper).toBe('none')
  })

  it('follows a collector from request through streaming to disconnect', () => {
    let state = run([request])
    expect(toView(state, true).link.state).toBe('connecting')
    state = run([link('connected')], state)
    expect(toView(state, true)).toMatchObject({ link: { state: 'connected' }, data: 'none' })
    state = run([frame('12:00:01')], state)
    expect(toView(state, true)).toMatchObject({ data: 'fresh' })
    expect(state.values.mcu0[0]).toEqual({ dx: 6, dy: -1 })
    state = run([link('disconnected')], state)
    expect(toView(state, true)).toMatchObject({ link: { state: 'disconnected' }, data: 'stale', lastReceived: '12:00:01' })
  })

  it('ignores messages from another source', () => {
    const state = run([request, link('connected', 'sensor:mcu9'), frame('12:00:01', 'sensor:mcu9')])
    expect(state.collectors[0].link).toBeNull()
    expect(state.values).toEqual({ mcu0: {} })
  })

  it('keeps several boards apart: same channel ids, own state, removal with its own sensors only', () => {
    let state = run([
      request,
      { type: 'collector/request', key: 'mcu1', port: 'COM6', info: '' },
      link('connected'),
      link('connected', 'sensor:mcu1'),
      frame('12:00:01'),
      frame('12:00:02', 'sensor:mcu1'),
      link('disconnected', 'sensor:mcu1')
    ])
    expect(state.collectors.map((c) => [c.key, c.link, c.lastFrameAt])).toEqual([
      ['mcu0', 'connected', '12:00:01'],
      ['mcu1', 'disconnected', '12:00:02']
    ])
    expect(Object.keys(state.values)).toEqual(['mcu0', 'mcu1'])
    expect(toView(state, true, null, 'mcu0').data).toBe('fresh')
    expect(toView(state, true, null, 'mcu1').data).toBe('stale')
    // A retry under the same name restarts that board instead of adding one.
    state = run([{ type: 'collector/request', key: 'mcu1', port: 'COM3', info: '' }], state)
    expect(state.collectors.map((c) => [c.key, c.port, c.link])).toEqual([
      ['mcu0', 'COM5', 'connected'],
      ['mcu1', 'COM3', null]
    ])
    state = run([{ type: 'groups/add', groups: [{ board: 'mcu0', channels: [0], rows: 1, cols: 1, mechanismId: null, link: null }] }], state)
    expect([...usedChannels(state, 'mcu0')]).toEqual([0])
    expect([...usedChannels(state, 'mcu1')]).toEqual([])
    state = run([{ type: 'collector/remove', key: 'mcu1' }], state)
    expect(state.collectors.map((c) => c.key)).toEqual(['mcu0'])
    expect(Object.keys(state.values)).toEqual(['mcu0'])
    expect(state.groups.map((g) => g.board)).toEqual(['mcu0'])
    // A board with a sensor goes with it.
    state = run([{ type: 'collector/remove', key: 'mcu0' }], state)
    expect([state.collectors, state.groups]).toEqual([[], []])
  })

  it("mounts a mechanism on another one's link, not on itself or in a loop, and takes it off with its parent", () => {
    let state = run([
      { type: 'mechanism/add', preset: PRESETS[2] },
      { type: 'mechanism/add', preset: PRESETS[0] }
    ])
    const [arm, gripper] = state.mechanisms
    state = run([{ type: 'mechanism/mount', id: gripper.id, parent: { id: arm.id, link: 'Link6' } }], state)
    expect(state.mechanisms[1].parent).toEqual({ id: arm.id, link: 'Link6' })
    expect(run([{ type: 'mechanism/mount', id: arm.id, parent: { id: gripper.id, link: 'gripper_base_link' } }], state)).toBe(state)
    expect(run([{ type: 'mechanism/mount', id: arm.id, parent: { id: arm.id, link: 'Link1' } }], state)).toBe(state)
    // One level only: nothing goes on the mounted gripper, and the arm cannot go anywhere while it carries one.
    state = run([{ type: 'mechanism/add', preset: PRESETS[1] }], state)
    const hand = state.mechanisms[2]
    expect(run([{ type: 'mechanism/mount', id: hand.id, parent: { id: gripper.id, link: 'gripper_base_link' } }], state)).toBe(state)
    expect(run([{ type: 'mechanism/mount', id: arm.id, parent: { id: hand.id, link: 'palm' } }], state)).toBe(state)
    expect(run([{ type: 'mechanism/remove', id: arm.id }], state).mechanisms[0].parent).toBeNull()
    expect(run([{ type: 'mechanism/mount', id: gripper.id, parent: null }], state).mechanisms[1].parent).toBeNull()
  })

  it('adds a mechanism and tracks its control link', () => {
    let state = run([{ type: 'mechanism/add', preset: PRESETS[0] }])
    expect(state.mechanisms[0]).toMatchObject({ name: 'gripper0', model: 'AG-160-95' })
    expect(toView(state, true).gripper).toBe('unconnected')
    state = run([{ type: 'mechanism/control', id: 'mech1', state: 'mock', port: 'COM4' }], state)
    expect(toView(state, true).gripper).toBe('mock')
  })

  it('adds several mechanisms without reusing names or ids after a removal', () => {
    const add: Action = { type: 'mechanism/add', preset: PRESETS[0] }
    let state = run([add, add, add])
    expect(state.mechanisms.map((m) => [m.id, m.name])).toEqual([
      ['mech1', 'gripper0'],
      ['mech2', 'gripper1'],
      ['mech3', 'gripper2']
    ])
    state = run([{ type: 'mechanism/remove', id: 'mech1' }, add, { type: 'mechanism/add', preset: PRESETS[1] }], state)
    expect(state.mechanisms.map((m) => [m.id, m.name])).toEqual([
      ['mech2', 'gripper1'],
      ['mech3', 'gripper2'],
      ['mech4', 'gripper0'],
      ['mech5', 'hand0']
    ])
  })

  it('renames mechanisms, boards and sensors; names must be non-empty and unique', () => {
    let state = run([
      { type: 'mechanism/add', preset: PRESETS[0], name: '  왼팔 ' },
      request,
      { type: 'groups/add', groups: [{ board: 'mcu0', channels: [0], rows: 1, cols: 1, mechanismId: null, link: null }] }
    ])
    expect([state.mechanisms[0].name, state.collectors[0].name, state.groups[0].name, state.groups[0].kinds]).toEqual(['왼팔', 'mcu0', 'S1', {}])
    state = run(
      [
        { type: 'mechanism/rename', id: 'mech1', name: '오른팔' },
        { type: 'collector/rename', key: 'mcu0', name: '손가락 보드' },
        { type: 'groups/update', id: 'S1', patch: { name: '엄지' } },
        request // reconnecting keeps the board's display name
      ],
      state
    )
    expect([state.mechanisms[0].name, state.collectors[0].name, state.collectors[0].key, state.groups[0].name]).toEqual(['오른팔', '손가락 보드', 'mcu0', '엄지'])
    expect(nameProblem(' ', [])).toBe('이름을 입력하세요')
    expect(nameProblem('엄지', ['엄지'])).toBe('이미 쓰는 이름입니다')
    expect(nameProblem('검지', ['엄지'])).toBeNull()
    expect(codeName('hand', ['hand0', 'hand2'])).toBe('hand1')
  })

  it('stores a 3D mount with the assignment and drops it with the mechanism', () => {
    const mount = { link: 'gripper_finger1_finger_tip_link', face: '+Y', position: [1.5, 20, -3] as [number, number, number], rotation: [90, 0, 0] as [number, number, number] }
    let state = run([
      { type: 'mechanism/add', preset: PRESETS[0] },
      { type: 'groups/add', groups: [{ board: 'mcu0', channels: [0, 1, 2, 3], rows: 2, cols: 2, mechanismId: null, link: null }] },
      { type: 'groups/update', id: 'S1', patch: { mechanismId: 'mech1', link: mount.link, mount } }
    ])
    expect(state.groups[0]).toMatchObject({ mechanismId: 'mech1', link: 'gripper_finger1_finger_tip_link', mount })
    state = run([{ type: 'mechanism/remove', id: 'mech1' }], state)
    expect(state.groups[0]).toMatchObject({ mechanismId: null, link: null, mount: null })
  })

  it('merges extra array cells into the last channels', () => {
    // 2×2 with 3 channels: the last one widens over the empty cell.
    expect(cellSpans(3, 2, 2)).toEqual([
      { col: 1, row: 1 },
      { col: 1, row: 1 },
      { col: 2, row: 1 }
    ])
    // 3×2 with 2 channels: the only used row grows down over the two empty rows.
    expect(cellSpans(2, 3, 2)).toEqual([
      { col: 1, row: 3 },
      { col: 1, row: 3 }
    ])
  })

  it('keeps sensors as unassigned when their mechanism is removed and uses the chosen mechanism for grip', () => {
    let state = run([
      { type: 'mechanism/add', preset: PRESETS[0] },
      { type: 'mechanism/add', preset: PRESETS[0] },
      { type: 'mechanism/control', id: 'mech2', state: 'mock', port: 'COM4' },
      { type: 'groups/add', groups: [{ board: 'mcu0', channels: [0, 1, 2, 3], rows: 2, cols: 2, mechanismId: 'mech1', link: 'left_finger' }] }
    ])
    expect(toView(state, true, 'mech1').gripper).toBe('unconnected')
    expect(toView(state, true, 'mech2').gripper).toBe('mock')
    state = run([{ type: 'mechanism/remove', id: 'mech1' }], state)
    expect(state.mechanisms.map((m) => m.id)).toEqual(['mech2'])
    expect(state.groups[0]).toMatchObject({ id: 'S1', mechanismId: null, link: null })
  })

  it('numbers sensor groups and marks their channels as used', () => {
    const state = run([
      { type: 'groups/add', groups: [{ board: 'mcu0', channels: [0, 1, 2, 3], rows: 2, cols: 2, mechanismId: null, link: null }] },
      {
        type: 'groups/add',
        groups: [
          { board: 'mcu0', channels: [4], rows: 1, cols: 1, mechanismId: null, link: null },
          { board: 'mcu0', channels: [5], rows: 1, cols: 1, mechanismId: null, link: null }
        ]
      }
    ])
    expect(state.groups.map((g) => g.id)).toEqual(['S1', 'S2', 'S3'])
    expect([...usedChannels(state, 'mcu0')]).toEqual([0, 1, 2, 3, 4, 5])
  })

  it('edits and removes a sensor; numbering continues after a removal', () => {
    const add = (channels: number[]): Action => ({ type: 'groups/add', groups: [{ board: 'mcu0', channels, rows: 1, cols: channels.length, mechanismId: null, link: null }] })
    let state = run([add([0, 1]), add([2])])
    state = run([{ type: 'groups/update', id: 'S1', patch: { channels: [0, 1, 3], rows: 2, cols: 2, mechanismId: 'mech1', link: 'left_finger' } }], state)
    expect(state.groups[0]).toMatchObject({ id: 'S1', board: 'mcu0', channels: [0, 1, 3], rows: 2, cols: 2, mechanismId: 'mech1' })
    expect([...usedChannels(state, 'mcu0')]).toEqual([0, 1, 3, 2])
    state = run([{ type: 'groups/remove', id: 'S2' }, add([2])], state)
    expect(state.groups.map((g) => g.id)).toEqual(['S1', 'S2'])
    state = run([{ type: 'groups/remove', id: 'S1' }, add([0])], state)
    expect(state.groups.map((g) => g.id)).toEqual(['S2', 'S3'])
  })

  it('names channels as a range when consecutive, else in their cell order', () => {
    expect(channelRange([0, 1, 2, 3])).toBe('ch0–ch3')
    expect(channelRange([2, 0, 3, 1])).toBe('ch2·ch0·ch3·ch1')
    expect(channelRange([5])).toBe('ch5')
  })

  it('composites channel vectors for display', () => {
    expect(composite([{ dx: 6, dy: -1 }, { dx: 4, dy: -1 }])).toEqual({ dx: 5, dy: -1 })
    expect(composite([])).toBeNull()
  })
})

describe('mock core', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  const connect = (port: string): { messages: Incoming[]; dispose: () => void } => {
    const core = createMockCore({ stepMs: 10, frameMs: 5 })
    const messages: Incoming[] = []
    core.subscribe((msg) => messages.push(msg))
    core.send({ type: 'req', req_id: 'r1', session: core.session, kind: 'device/connect', body: { role: 'collector', port, device_key: 'mcu0' } })
    return { messages, dispose: core.dispose }
  }

  it('opens COM5 and streams frames with connection details', () => {
    const { messages, dispose } = connect('COM5')
    vi.advanceTimersByTime(40)
    const links = messages.filter((m) => m.type === 'msg' && m.topic === 'sensor/link')
    expect(links.map((m) => m.type === 'msg' && m.topic === 'sensor/link' && m.payload.state)).toEqual(['connecting', 'connected'])
    expect(messages.filter((m): m is Res => m.type === 'res').map((r) => r.status)).toEqual(['accepted', 'applied'])
    expect(messages.some((m) => m.type === 'msg' && m.topic === 'sensor/frame')).toBe(true)
    const connected = links[1]
    expect(connected.type === 'msg' && connected.topic === 'sensor/link' && connected.payload.layout?.[4]).toEqual({ channel_id: 4, mux: '0x71', mux_channel: 0 })
    dispose()
  })

  it('reports no_data for a port that opens without rows (2-3F)', () => {
    const { messages, dispose } = connect('COM3')
    vi.advanceTimersByTime(40)
    const states = messages.flatMap((m) => (m.type === 'msg' && m.topic === 'sensor/link' ? [m.payload.state] : []))
    expect(states).toEqual(['connecting', 'connected', 'no_data'])
    expect(messages.some((m) => m.type === 'msg' && m.topic === 'sensor/frame')).toBe(false)
    dispose()
  })

  it('streams two boards separately and stops only the disconnected one', () => {
    const core = createMockCore({ stepMs: 10, frameMs: 5 })
    const frames: string[] = []
    core.subscribe((msg) => {
      if (msg.type === 'msg' && msg.topic === 'sensor/frame') frames.push(msg.source)
    })
    const connect = (key: string, port: string): void =>
      core.send({ type: 'req', req_id: key, session: core.session, kind: 'device/connect', body: { role: 'collector', port, device_key: key } })
    connect('mcu0', 'COM5')
    connect('mcu1', 'COM6')
    vi.advanceTimersByTime(40)
    expect(new Set(frames)).toEqual(new Set(['sensor:mcu0', 'sensor:mcu1']))
    core.send({ type: 'req', req_id: 'd', session: core.session, kind: 'device/disconnect', body: { role: 'collector', port: 'COM6', device_key: 'mcu1' } })
    frames.length = 0
    vi.advanceTimersByTime(40)
    expect(new Set(frames)).toEqual(new Set(['sensor:mcu0']))
    core.dispose()
  })

  it('rejects unknown request kinds', () => {
    const core = createMockCore()
    const replies: Incoming[] = []
    core.subscribe((msg) => replies.push(msg))
    core.send({ type: 'req', req_id: 'x', session: core.session, kind: 'config/request', body: {} })
    expect(replies.filter((message) => message.type === 'res')).toMatchObject([{ type: 'res', req_id: 'x', status: 'rejected' }])
    core.dispose()
  })
})
