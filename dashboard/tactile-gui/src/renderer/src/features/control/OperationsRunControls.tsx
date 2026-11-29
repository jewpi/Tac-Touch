import { useId, useState, type ReactElement } from 'react'
import type { ScenarioRun } from '../../contracts/scenarios'

export const canStopScenario = (run: ScenarioRun): boolean =>
  run.state === 'starting' || run.state === 'ready' || run.state === 'running'

const runName = (run: ScenarioRun): string => run.display_name ?? run.scenario_id
const clock = (seconds: number): string =>
  [Math.floor(seconds / 60), seconds % 60].map((value) => String(value).padStart(2, '0')).join(':')

export function OperationsRunControls({ runs, usable, pendingStops, onStop }: {
  runs: readonly ScenarioRun[]
  usable: boolean
  pendingStops: ReadonlySet<string>
  onStop: (run: ScenarioRun) => void
}): ReactElement {
  const [selectedId, setSelectedId] = useState('')
  const nameId = useId()
  const active = runs.filter((run) => canStopScenario(run) || run.state === 'stopping')
  const selected = active.length === 1 ? active[0] : active.find((run) => run.run_id === selectedId)
  const waiting = !!selected && (selected.state === 'stopping' || pendingStops.has(selected.run_id))
  const remaining = selected?.state === 'running' && selected.phase === 'HOLD' ? selected.hold_remaining_seconds : null
  const status = waiting ? '중지 확인 중' : selected?.state === 'starting' ? '시작 중'
    : selected?.state === 'ready' ? '준비됨' : selected?.phase === 'HOLD' ? '유지 중'
    : selected?.phase === 'LOWER_TO_PICK' ? '내려놓는 중' : selected?.phase === 'RELEASE' ? '그리퍼 열기'
    : selected ? '실행 중' : active.length ? '중지할 실행을 선택하세요' : '대기'

  return <div className="operations-run-controls" role="group" aria-label="진행 중인 시나리오">
    <div className="operations-run-summary">
      {active.length > 1
        ? <select id={nameId} aria-label="중지할 시나리오" value={selected?.run_id ?? ''} onChange={(event) => setSelectedId(event.target.value)}>
          <option value="">진행 중인 시나리오 선택</option>
          {active.map((run) => <option key={run.run_id} value={run.run_id}>
            {runName(run)} · {run.devices?.gripper ?? run.devices?.robot ?? run.run_id}
          </option>)}
        </select>
        : <span id={nameId} className="operations-run-name" title={selected ? runName(selected) : undefined}>
          {selected ? runName(selected) : '진행 중인 시나리오 없음'}
        </span>}
      <div className="operations-run-meta">
        <span role="status">{status}</span>
        {!waiting && typeof remaining === 'number' && <span role="timer" aria-live="off">남은 시간 {clock(remaining)}</span>}
      </div>
    </div>
    <button type="button" className="btn operations-stop" aria-describedby={nameId}
      disabled={!usable || !selected || waiting} onClick={() => { if (selected) onStop(selected) }}>중지 요청</button>
  </div>
}
