import { describe, expect, it } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import type { SensorGroup } from '../../state/app'
import { BarPane, HeatmapPane, oneSource } from './SensorPane'
import { sensorCellStyles } from './sensorCells'

const group: SensorGroup = {
  id: 'profile:board:left', name: 'tip', board: 'board', channels: [7, 2], kinds: {}, rows: 4, cols: 3, mechanismId: null, link: null,
  product: { profile_id: 'tip', version: '1', sensors: [
    { sensor_id: 'a', channel_id: 2, group: 'left', row: 0, col: 0, x_sign: 1, y_sign: 1, position: [0, 0, 0], rotation: [0, 0, 0] },
    { sensor_id: 'b', channel_id: 7, group: 'left', row: 3, col: 2, x_sign: 1, y_sign: 1, position: [0, 0, 0], rotation: [0, 0, 0] }
  ] }
}

describe('product chart placement', () => {
  it('locates sparse cells by channel identity even if displayed channels have a different order', () => {
    expect(sensorCellStyles(group)).toEqual([{ gridRow: '4', gridColumn: '3' }, { gridRow: '1', gridColumn: '1' }])
    const html = renderToStaticMarkup(<HeatmapPane {...oneSource(group, {}, false)} actions={{ onClose: () => {} }} />)
    expect(html).toContain('grid-row:4;grid-column:3')
    expect(html).toContain('grid-row:1;grid-column:1')
    expect(html).not.toContain('grid-column:span')
  })

  it('draws several groups as named blocks, one per group (D23); one group stays unnamed as before', () => {
    const other: SensorGroup = { ...group, id: 'other', name: 'other', channels: [0, 1], product: undefined, rows: 1, cols: 2 }
    const pool = [{ group, values: {}, live: false }, { group: other, values: {}, live: false }]
    const sources = [{ groupId: group.id }, { groupId: 'other', channels: [1] }]
    const html = renderToStaticMarkup(<HeatmapPane sources={sources} pool={pool} actions={{ onClose: () => {} }} />)
    expect(html.match(/class="source-block"/g)).toHaveLength(2)
    expect(html).toContain('tip 외 1')
    expect(html).toContain('히트맵 · 묶음 2개 · |v|')
    const bars = renderToStaticMarkup(<BarPane sources={sources} pool={pool} gridMode="single" actions={{ onClose: () => {} }} />)
    // 한번에: one mean bar per group in one chart.
    expect(bars.match(/class="bar-col"/g)).toHaveLength(2)
    expect(bars.match(/class="bar-group"/g)).toHaveLength(2)
    const one = renderToStaticMarkup(<HeatmapPane {...oneSource(group, {}, false)} actions={{ onClose: () => {} }} />)
    expect(one).not.toContain('source-block')
  })

  it('retains merged trailing cells for a legacy array', () => {
    const { product: _product, ...legacy } = group
    expect(sensorCellStyles(legacy)).toEqual([{ gridColumn: 'span 1', gridRow: 'span 4' }, { gridColumn: 'span 2', gridRow: 'span 4' }])
  })
})
