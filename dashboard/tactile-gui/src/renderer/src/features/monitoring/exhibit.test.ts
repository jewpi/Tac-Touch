import { describe, expect, it } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { appReducer, initialState, PRESETS, type SensorGroup } from '../../state/app'
import type { GraphSelection, Layout } from '../../state/layout'
import { ExhibitView, fingerSensors } from './ExhibitView'

const sensor = (id: string, link: string | null): SensorGroup => ({
  id,
  name: id,
  kinds: {},
  board: 'mcu0',
  channels: [0],
  rows: 1,
  cols: 1,
  mechanismId: 'mech1',
  link: null,
  mount: link ? { link, face: '+X', position: [0, 0, 0], rotation: [0, 0, 0] } : null
})

describe('전시 모드 finger sensors', () => {
  it('puts the finger1 / left link on the left and finger2 / right on the right, whatever the order', () => {
    const right = sensor('S1', 'gripper_finger2_finger_tip_link')
    const left = sensor('S2', 'gripper_finger1_finger_tip_link')
    expect(fingerSensors([right, left])).toEqual([left, right])
    expect(fingerSensors([sensor('S3', 'right_pad'), sensor('S4', 'left_pad')]).map((g) => g?.id)).toEqual(['S4', 'S3'])
  })

  it('falls back to the attachment order, and leaves a side empty without a second sensor', () => {
    expect(fingerSensors([sensor('S1', 'palm'), sensor('S2', 'thumb')]).map((g) => g?.id)).toEqual(['S1', 'S2'])
    expect(fingerSensors([sensor('S1', 'palm')]).map((g) => g?.id)).toEqual(['S1', undefined])
    // A sensor on one named finger only stays on that side; the other side is empty, never the same sensor twice.
    expect(fingerSensors([sensor('S1', 'ag95_gripper_finger2_finger_tip_link')]).map((g) => g?.id)).toEqual([undefined, 'S1'])
    expect(fingerSensors([sensor('S1', 'gripper_finger1_finger_tip_link')]).map((g) => g?.id)).toEqual(['S1', undefined])
    expect(fingerSensors([sensor('S1', 'gripper_finger2_finger_tip_link'), sensor('S2', 'palm')]).map((g) => g?.id)).toEqual(['S2', 'S1'])
    expect(fingerSensors([])).toEqual([undefined, undefined])
  })
})

describe('전시 모드 그래프', () => {
  it.each<[GraphSelection['by'], string]>([
    ['group', 'remaining'],
    ['board', 'mcu0'],
    ['channel', 'mcu0:0']
  ])('keeps the selected %s line when the layout’s original group is removed', (by, item) => {
    const state = appReducer(initialState, { type: 'mechanism/add', preset: PRESETS[0] })
    const graph = { by, kind: 'shear' as const, items: [null, item] }
    const layout: Layout = [{ id: 'row', height: 280, node: {
      id: 'graph', kind: 'graph', groupId: 'removed', weight: 1, graph
    } }]
    const html = renderToStaticMarkup(createElement(ExhibitView, {
      state: {
        ...state,
        groups: [sensor('remaining', null)],
        collectors: [{ key: 'mcu0', name: 'Board', port: 'MOCK', info: '', link: 'connected',
          channels: [0], layout: [], lastFrameAt: null, data: 'fresh' }],
        traceFrames: { mcu0: [{ 0: 0 }, { 0: 3 }] }
      },
      mechanism: state.mechanisms[0],
      layout,
      live: () => true,
      onExit: async () => {},
      onError: () => {},
      changing: false
    }))
    expect(html).toContain('<polyline')
    expect(html).toContain('stroke="var(--series-2)"')
  })
})
