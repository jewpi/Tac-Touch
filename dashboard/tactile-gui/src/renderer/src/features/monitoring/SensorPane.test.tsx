import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { TRACE_WINDOW_US, type SensorGroup, type TraceFrame } from '../../state/app'
import { GraphPane } from './SensorPane'

const group: SensorGroup = {
  id: 'S1', name: 'S1', board: 'mcu0', channels: [0], rows: 1, cols: 1, kinds: {},
  mechanismId: null, link: null
}
const other = { ...group, id: 'S2', name: 'S2', board: 'mcu1' }
const groups = [group, other]

function render(traceFrames: Record<string, TraceFrame[]>, traceClockUs?: number, items = ['mcu0:0']): string {
  return renderToStaticMarkup(<GraphPane group={group} selection={{ by: 'channel', kind: 'shear', items }}
    data={{ groups, collectors: groups.map(({ board }) => ({ key: board, name: board })), traceFrames, traceClockUs }}
    live={() => true} actions={{ onClose: () => {} }} />)
}

const lines = (html: string): string[][] =>
  [...html.matchAll(/<polyline\b[^>]*\bpoints="([^"]*)"/g)].map(([, points]) => points.split(' '))

describe('sensor graph time window', () => {
  it('plots different frame rates on the same seconds axis', () => {
    const clockUs = 2 * TRACE_WINDOW_US
    const frames = (rate: number): TraceFrame[] => Array.from({ length: rate * 5 + 1 }, (_, index) => ({
      atUs: clockUs - TRACE_WINDOW_US + index * TRACE_WINDOW_US / (rate * 5),
      0: 1
    }))
    const html = render({ mcu0: frames(30), mcu1: frames(100) }, clockUs, ['mcu0:0', 'mcu1:0'])
    const [fast, slow] = lines(html)
    expect(fast).toHaveLength(501)
    expect(slow).toHaveLength(151)
    for (const series of [fast, slow]) {
      expect(series[0]).toBe('0,155')
      expect(series.at(-1)).toBe('1000,155')
      expect(series[(series.length - 1) / 2]).toBe('500,155')
    }
    expect(html).toContain('>-5</span>')
    expect(html).toContain('<em>초</em>')
  })

  it('honors the chart clock, clipping old values and drawing no line across an invalid sample', () => {
    const html = render({ mcu0: [
      { atUs: 4_000_000, 0: 3000 }, { atUs: 6_000_000, 0: 1 }, { atUs: 6_500_000, 0: 2 },
      { atUs: 7_000_000 }, { atUs: 8_750_000, 0: 1 }, { atUs: 9_000_000, 0: 2 }
    ] }, 10_000_000)
    const [first, second] = lines(html)
    expect(first).toHaveLength(2)
    expect(second).toHaveLength(2)
    expect(Number(first[0].split(',')[0])).toBeCloseTo(200)
    expect(Number(second[1].split(',')[0])).toBeCloseTo(800)
    expect(html).not.toContain('>5000</span>')
  })

  it('keeps the order and right alignment of older history without timestamps', () => {
    const [line] = lines(render({ mcu0: [{ 0: 1 }, { 0: 2 }] }))
    expect(line).toHaveLength(2)
    expect(Number(line[0].split(',')[0])).toBeCloseTo(1000 * 148 / 149)
    expect(line[1]).toBe('1000,140')
  })
})
