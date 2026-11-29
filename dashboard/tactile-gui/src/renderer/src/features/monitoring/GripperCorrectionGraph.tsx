import { useEffect, useId, useState, type ReactElement } from 'react'
import type { GripperHistory, GripperTimelineSegment } from './gripperCorrection'
import { emptyGripperHistory, GRIPPER_WINDOW_US, gripperStepPath, gripperWindowPoints, isGripperTraceFresh, selectGripperKey } from './gripperCorrection'
import { recordedGripperDeviceKeys, selectRecordedGripperKey } from './recordedGripperHistory'

export interface GripperGraphData { history: GripperHistory; connected: boolean; replaying: boolean; replayHistory?: GripperHistory }
const format = (value: number | null | undefined): string => value == null ? '—' : value.toLocaleString('ko-KR', { maximumFractionDigits: 2 })
const NO_SEGMENTS: GripperTimelineSegment[] = []
const POSITION_MAX = 1000
const POSITION_TICKS = [0, 500, POSITION_MAX]
const PLOT_TOP = 16
const PLOT_HEIGHT = 100
const TIME_TICKS = [
  { offsetUs: 0, label: '−30초', align: 'start' },
  { offsetUs: 10_000_000, label: '−20초', align: 'middle' },
  { offsetUs: 20_000_000, label: '−10초', align: 'middle' },
  { offsetUs: GRIPPER_WINDOW_US, label: '현재', align: 'end' },
] as const

export function startGripperPlotClock(onTick: (rendererMs: number) => void): () => void {
  const tick = (): void => onTick(performance.now())
  tick()
  const timer = setInterval(tick, 100)
  return () => clearInterval(timer)
}

function GripperCorrectionPlot({ id, segments, anchor, frozenAtUs, running, replaying }: {
  id: string; segments: GripperTimelineSegment[]; anchor?: number | null
  frozenAtUs?: number; running: boolean; replaying: boolean
}): ReactElement {
  const [rendererMs, setRendererMs] = useState(() => performance.now())
  useEffect(() => running ? startGripperPlotClock(setRendererMs) : undefined, [running])
  const latest = segments.at(-1)
  const last = latest?.points.at(-1)
  const toUs = frozenAtUs ?? Math.max(last?.atUs ?? 0, latest?.endUs ?? 0, rendererMs * 1_000)
  const fromUs = toUs - GRIPPER_WINDOW_US
  const visible = segments.flatMap((segment, index) => {
    const endUs = segment.endUs ?? toUs
    if (endUs <= fromUs) return []
    const previous = segments[index - 1]
    const boundary = previous && segment.startUs >= fromUs
      ? previous.session !== segment.session ? 'Core 재시작' : replaying ? '목표 기록 재개' : '연결 재개' : null
    return [{ ...segment, points: gripperWindowPoints(segment.points, fromUs), endUs, boundary }]
  })
  const x = (atUs: number): number => 44 + (atUs - fromUs) / GRIPPER_WINDOW_US * 916
  const y = (value: number): number => PLOT_TOP + PLOT_HEIGHT - value / POSITION_MAX * PLOT_HEIGHT
  return <svg viewBox="0 0 1000 150" preserveAspectRatio="none" role="img" aria-labelledby={`${id}-title ${id}-description`}>
    <title id={`${id}-title`}>그리퍼 요청 목표 위치 변화</title>
    <desc id={`${id}-description`}>최근 30초의 요청 목표를 0~1000 장치 단위로 표시합니다. 연결이 끊겼거나 새 상태를 받기 전인 구간은 비워 둡니다. 실제 도착을 나타내지 않습니다.</desc>
    <defs><clipPath id={`${id}-position-range`}><rect width="1000" y={PLOT_TOP} height={PLOT_HEIGHT} /></clipPath></defs>
    {POSITION_TICKS.map((value) => <g key={value}>
      <line x1="44" y1={y(value)} x2="960" y2={y(value)} className="gripper-graph-grid" />
      <text x="36" y={y(value) + 4} textAnchor="end">{format(value)}</text>
    </g>)}
    <g clipPath={`url(#${id}-position-range)`}>
      {anchor != null && <line x1="44" y1={y(anchor)} x2="960" y2={y(anchor)} className="gripper-graph-anchor" />}
      {visible.map((segment, index) => <g key={`${segment.session}:${segment.coreStartUs}:${index}`}>
        {segment.boundary && <line x1={x(segment.startUs)} x2={x(segment.startUs)} y1={y(POSITION_MAX)} y2={y(0)}
          stroke="currentColor" strokeDasharray="3 3" opacity=".45"><title>{segment.boundary}</title></line>}
        <path d={gripperStepPath(segment.points, x, y, segment.endUs)} className="gripper-graph-line" />
      </g>)}
      {(running || replaying) && latest?.endUs === null && last && <circle cx={x(toUs)} cy={y(last.position)} r="4" className="gripper-graph-dot" />}
    </g>
    {TIME_TICKS.map(({ offsetUs, label, align }) => <text key={offsetUs} x={x(fromUs + offsetUs)} y="143" textAnchor={align}>{replaying && offsetUs === GRIPPER_WINDOW_US ? '재생 위치' : label}</text>)}
  </svg>
}

export function GripperCorrectionGraph(props: {
  data: GripperGraphData
  deviceKey?: string
  preferredKey?: string
  onDeviceKey?: (key: string) => void
}): ReactElement {
  const { connected, replaying, replayHistory } = props.data
  const history = replaying ? replayHistory ?? emptyGripperHistory() : props.data.history
  const keys = replaying ? recordedGripperDeviceKeys(history)
    : [...new Set([...Object.keys(history.devices), ...Object.keys(history.segments)])]
  const key = replaying ? selectRecordedGripperKey(history, props.deviceKey, props.preferredKey)
    : props.deviceKey ?? (props.preferredKey && keys.includes(props.preferredKey)
      ? props.preferredKey : selectGripperKey(history) || (keys.length === 1 ? keys[0] : ''))
  const trace = Object.hasOwn(history.devices, key) ? history.devices[key] : undefined
  const segments = Object.hasOwn(history.segments, key) ? history.segments[key] : NO_SEGMENTS
  const id = useId()
  const fresh = isGripperTraceFresh(history, key)
  const showReadout = fresh || (!replaying && !connected)
  const position = showReadout ? trace?.position : null
  const anchor = showReadout ? trace?.anchor : null
  const delta = anchor != null && position != null ? anchor - position : null
  const controlStatus = trace?.fault ? '보정 오류' : trace?.active ? '보정 중' : '보정 대기 / 종료'
  const status = replaying ? fresh ? `기록 재생 · ${controlStatus}` : key ? '기록 재생 · 이 위치의 그리퍼 상태 없음' : '기록 재생'
    : !connected ? '연결 끊김 · 마지막 수신값' : !fresh || !trace ? '그리퍼 상태 수신 대기'
      : controlStatus
  const replayEmpty = !keys.length ? '기록된 그리퍼 보정 데이터가 없습니다.'
    : !key ? '보정 그래프에 표시할 기록 그리퍼를 선택하세요.' : '이 재생 위치까지 표시할 목표 기록이 없습니다.'
  return <section className={`pane gripper-correction-graph${!replaying && !connected ? ' inactive' : ''}`} aria-label="그리퍼 보정 그래프">
    <header className="gripper-graph-header">
      <strong>그리퍼 보정 그래프</strong>
      <span className={trace?.fault && fresh ? 'gripper-graph-fault' : 'muted'}>{status}</span>
      {trace?.mock && showReadout && <span className="gripper-graph-mock">모의</span>}
      <label className="gripper-graph-target">대상 <select aria-label="보정 그래프 그리퍼" value={key} onChange={(event) => props.onDeviceKey?.(event.target.value)} disabled={!props.onDeviceKey || (replaying && !keys.length)}>
        <option value="">그리퍼 선택</option>
        {!replaying && props.deviceKey && !keys.includes(props.deviceKey) && <option value={props.deviceKey}>{props.deviceKey}</option>}
        {keys.map((device) => <option key={device}>{device}</option>)}
      </select></label>
    </header>
    <div className="gripper-graph-content">
      <div className="gripper-graph-number">
        <span className="muted">마지막 요청 목표 · 장치 단위</span>
        <strong>{format(position)}</strong>
        <span>시작 {format(anchor)} <span aria-hidden="true">→</span> 현재 {format(position)}</span>
        <span className="gripper-graph-delta">{delta == null ? replaying ? '표시할 보정 차이 기록 없음' : '보정 시작값 수신 대기' : delta >= 0 ? `추가 조임 ${format(delta)}` : `시작 대비 열림 ${format(-delta)}`}</span>
      </div>
      <div className="gripper-graph-plot">
        <GripperCorrectionPlot id={id} segments={segments} anchor={anchor}
          frozenAtUs={replaying ? history.frozenAtUs ?? 0 : history.frozenAtUs} replaying={replaying} running={connected && !replaying && segments.length > 0} />
        {!segments.length && <span className="gripper-graph-empty">{replaying ? replayEmpty : '목표 명령을 수신하면 그래프가 표시됩니다.'}</span>}
      </div>
    </div>
    <p className="gripper-graph-note">요청 목표 기준 · 실제 도착 미확인{showReadout && trace?.observed != null ? ` · ${replaying ? '기록된 ' : connected ? '' : '마지막 '}관측 위치 ${format(trace.observed)}` : ''}{trace?.fault && fresh ? ` · ${trace.fault}` : ''}</p>
  </section>
}
