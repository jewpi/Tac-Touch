import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { ScenarioRun } from '../../contracts/scenarios'
import { OperationsRunControls } from './OperationsRunControls'

const run: ScenarioRun = { run_id: 'r1', scenario_id: 'hold-arm-v1', display_name: '실린더 · 보정 ON',
  state: 'running', phase: 'HOLD', hold_seconds: 30, hold_remaining_seconds: 18 }
const render = (runs: ScenarioRun[], options: { usable?: boolean; pendingStops?: ReadonlySet<string> } = {}) =>
  renderToStaticMarkup(<OperationsRunControls runs={runs} usable={options.usable ?? true}
    pendingStops={options.pendingStops ?? new Set()} onStop={vi.fn()} />)

describe('fixed scenario controls', () => {
  it('shows remaining Core time and allows stopping during timed hold and lowering', () => {
    const holding = render([run])
    expect(holding).toContain('실린더 · 보정 ON')
    expect(holding).toContain('남은 시간 00:18')
    expect(holding).not.toContain('disabled')
    const lowering = render([{ ...run, phase: 'LOWER_TO_PICK', hold_remaining_seconds: null }])
    expect(lowering).toContain('내려놓는 중')
    expect(lowering).not.toContain('role="timer"')
    expect(lowering).not.toContain('disabled')
  })

  it('keeps the stop action visible but disabled during a pending stop, when idle, or without permission', () => {
    for (const html of [render([{ ...run, state: 'stopping' }]), render([run], { usable: false }),
      render([run], { pendingStops: new Set([run.run_id]) }), render([{ ...run, state: 'succeeded' }])]) {
      expect(html).toContain('중지 요청')
      expect(html).toContain('disabled')
    }
    expect(render([run], { pendingStops: new Set([run.run_id]) })).toContain('중지 확인 중')
  })

  it('requires choosing an exact target if more than one run can stop', () => {
    const html = render([run, { ...run, run_id: 'r2', devices: { gripper: 'gripper:other' } }])
    expect(html).toContain('중지할 시나리오')
    expect(html).toContain('gripper:other')
    expect(html).toContain('disabled')
  })
})
