import { useEffect, useRef, useState } from 'react'
import uPlot from 'uplot'
import 'uplot/dist/uPlot.min.css'
import { CELL_POS_NAME, CELLS_PER_FINGER, FINGERS, cellsOf } from '@shared/sensorLayout'
import { cssVar } from '../canvas/draw'
import { BUFFER_LEN, CHART_FRAME_MS, SPEED_AXIS_MAX } from '../config'
import { live } from '../state/buffers'
import { useStore, type ChartView } from '../state/store'
import { Segmented } from './ui/toggle-group'

const SERIES_COLORS = ['--s0', '--s1', '--s2', '--s3']

/** 손가락 f의 칸들 중 시점마다 가장 큰 이동량 */
function fingerMax(f: number): (number | null)[] {
  const cells = cellsOf(f)
  const out = new Array<number | null>(BUFFER_LEN)
  for (let k = 0; k < BUFFER_LEN; k++) {
    let m = -1
    for (const c of cells) {
      const v = live.spd[c][k]
      if (v !== null && v > m) m = v
    }
    out[k] = m < 0 ? null : m
  }
  return out
}

function seriesFor(view: ChartView): { names: string[]; data: () => (number | null)[][] } {
  if (view === 'fingers') {
    return { names: FINGERS.map((f) => `${f.name} 손가락`), data: () => FINGERS.map((_, f) => fingerMax(f)) }
  }
  const cells = cellsOf(Number(view.slice(1)))
  return { names: cells.map((_, i) => `ch${i} ${CELL_POS_NAME[i]}`), data: () => cells.map((c) => live.spd[c]) }
}

const VIEW_OPTIONS: { value: ChartView; label: string }[] = [
  { value: 'fingers', label: '손가락별' },
  ...FINGERS.map((f, i): { value: ChartView; label: string } => ({ value: `f${i}`, label: `${f.name} ${CELLS_PER_FINGER}칸` }))
]

export function SpeedChart(): JSX.Element {
  const ref = useRef<HTMLDivElement>(null)
  const plot = useRef<uPlot | null>(null)
  const view = useStore((s) => s.chartView)
  const setView = useStore((s) => s.setChartView)
  const rateHz = useStore((s) => s.applied.rateHz) || 100
  const [vis, setVis] = useState<boolean[]>([])
  const { names } = seriesFor(view)

  useEffect(() => {
    const el = ref.current!
    const { names, data } = seriesFor(view)
    setVis(names.map(() => true))
    const colors = SERIES_COLORS.map(cssVar)
    const muted = cssVar('--muted')
    const faint = cssVar('--faint')
    const F = cssVar('--f')
    const xs = (): number[] => {
      const r = useStore.getState().applied.rateHz || 100
      return Array.from({ length: BUFFER_LEN }, (_, i) => (i - (BUFFER_LEN - 1)) / r)
    }

    // 기준선(전조·미끄러짐)과 보정 시점 세로선
    const overlays = (u: uPlot): void => {
      const { warn, slip } = useStore.getState().applied
      const x = u.ctx
      const dpr = devicePixelRatio
      const { left, top, width, height } = u.bbox
      x.save()
      x.font = `600 ${11 * dpr}px ${F}`
      const lines: [number, string, string][] = [
        [warn, cssVar('--warn'), '전조 ' + warn],
        [slip, cssVar('--slip'), '미끄러짐 ' + slip]
      ]
      for (const [v, c, t] of lines) {
        const y = u.valToPos(v, 'y', true)
        x.strokeStyle = c
        x.lineWidth = 1.2 * dpr
        x.setLineDash([5 * dpr, 4 * dpr])
        x.beginPath()
        x.moveTo(left, y)
        x.lineTo(left + width, y)
        x.stroke()
        x.fillStyle = c
        x.textAlign = 'right'
        x.textBaseline = 'bottom'
        x.fillText(t, left + width - 2 * dpr, y - 2 * dpr)
      }
      x.setLineDash([])
      const brand = cssVar('--brand')
      for (const m of live.marks) {
        const px = left + (m / (BUFFER_LEN - 1)) * width
        x.strokeStyle = brand
        x.lineWidth = 1.5 * dpr
        x.beginPath()
        x.moveTo(px, top)
        x.lineTo(px, top + height)
        x.stroke()
        x.fillStyle = brand
        x.textAlign = 'left'
        x.textBaseline = 'top'
        x.fillText('보정', px + 4 * dpr, top + 2 * dpr)
      }
      x.restore()
    }

    const ticks = Array.from({ length: SPEED_AXIS_MAX / 10 + 1 }, (_, i) => i * 10)
    const u = new uPlot(
      {
        width: el.clientWidth,
        height: el.clientHeight,
        legend: { show: false },
        cursor: { show: false },
        scales: { x: { time: false }, y: { range: [0, SPEED_AXIS_MAX] } },
        axes: [
          {
            stroke: muted,
            grid: { stroke: faint },
            ticks: { show: false },
            font: `11px ${F}`,
            incrs: [1, 2, 5],
            values: (_u, vals) => vals.map((v) => (v === 0 ? '지금' : `${v}초`))
          },
          { stroke: muted, grid: { stroke: faint }, ticks: { show: false }, font: `11px ${F}`, size: 34, splits: () => ticks }
        ],
        series: [{}, ...names.map((n, i) => ({ label: n, stroke: colors[i % colors.length], width: 1.8, points: { show: false } }))],
        hooks: { draw: [overlays] }
      },
      [xs(), ...data()] as uPlot.AlignedData,
      el
    )
    plot.current = u
    const ro = new ResizeObserver(() => u.setSize({ width: el.clientWidth, height: el.clientHeight }))
    ro.observe(el)
    let raf = 0
    let last = 0
    const loop = (t: number): void => {
      if (t - last > CHART_FRAME_MS) {
        last = t
        u.setData([xs(), ...data()] as uPlot.AlignedData)
      }
      raf = requestAnimationFrame(loop)
    }
    raf = requestAnimationFrame(loop)
    return () => {
      cancelAnimationFrame(raf)
      ro.disconnect()
      u.destroy()
      plot.current = null
    }
  }, [view])

  const toggle = (i: number): void => {
    const next = names.map((_, k) => (k === i ? !(vis[k] ?? true) : (vis[k] ?? true)))
    setVis(next)
    plot.current?.setSeries(i + 1, { show: next[i] })
  }

  return (
    <section className="flex h-[40%] min-h-[250px] flex-col border-t border-border px-7 pb-3 pt-3" aria-label="미끄러짐 이동량 파형">
      <div className="mb-1 flex flex-wrap items-center gap-x-5 gap-y-1">
        <h2 className="m-0 text-[13px] font-semibold">미끄러짐 이동량</h2>
        <span className="text-xs text-muted-foreground">counts / 스캔 · 최근 {(BUFFER_LEN / rateHz).toFixed(0)}초</span>
        <div className="flex flex-wrap gap-4">
          {names.map((n, i) => (
            <button
              key={n}
              type="button"
              aria-pressed={vis[i] !== false}
              onClick={() => toggle(i)}
              className="flex cursor-pointer items-center gap-1.5 text-xs text-muted-foreground aria-[pressed=false]:opacity-40"
            >
              <i
                className="inline-block h-[3px] w-4 rounded-full"
                style={{ background: `var(${SERIES_COLORS[i % SERIES_COLORS.length]})` }}
              />
              {n}
            </button>
          ))}
        </div>
        <Segmented size="sm" aria-label="그래프 보기" className="ml-auto" value={view} onChange={setView} options={VIEW_OPTIONS} />
      </div>
      <div className="cwrap" ref={ref} />
    </section>
  )
}
