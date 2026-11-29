import { afterEach, describe, expect, it, vi } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import type { Res } from '../../contracts/protocol'
import { createMotionFullMonitor, EMPTY_MOTION_FULL, motionFullControls, type MotionFullJob, type MotionFullView } from './motionFull'
import { MotionFullPanel } from './MotionFullPanel'

const JOB_ID = '1234567890abcdef1234567890abcdef'
const job = (state: MotionFullJob['state'], extra: Partial<MotionFullJob> = {}): MotionFullJob => ({
  job_id: JOB_ID, source: 'sensor:board', state, channels: [], recovered: false, ...extra
})
const inspection = (job: MotionFullJob | null, interlocked = false, recovery: { job_id: string; ready: boolean } | null = null) => ({
  supported: true, available: !interlocked, reason: interlocked ? '재검사 중' : null, interlocked, job, recovery
})
const recovery = (ready: boolean) => ({ job_id: JOB_ID, ready })

function panel(view: MotionFullView): string {
  const controls = motionFullControls(view)
  return renderToStaticMarkup(<MotionFullPanel boardName="센서 보드"
    model={{ view, controls, currentControls: () => controls, start: vi.fn(), recover: vi.fn() }} />)
}
function setup(session = 's1') {
  vi.useFakeTimers()
  const sent: { kind: string; body: Record<string, unknown>; reply: (response: Res) => void }[] = []
  const monitor = createMotionFullMonitor((kind, body, reply) => sent.push({ kind, body, reply: reply! }),
    'board', session, () => {}, { now: Date.now })
  const reply = (index: number, result: unknown, status: Res['status'] = 'applied', sourceSession = session): void => {
    sent[index].reply({ type: 'res', session: sourceSession, req_id: String(index), status, result })
  }
  monitor.inspect()
  return { sent, monitor, reply }
}
afterEach(() => {
  vi.clearAllTimers()
  vi.useRealTimers()
})

describe('Motion FULL settings requests', () => {
  it('locks immediately, sends one start, ignores an older inspect and only polls afterward', () => {
    const { sent, monitor, reply } = setup()
    reply(0, inspection(null))
    vi.advanceTimersByTime(1000)
    monitor.start()
    monitor.start()
    expect(sent.map(({ kind, body }) => ({ kind, ...body }))).toEqual([
      { kind: 'diagnostic/request', action: 'inspect', device_key: 'board' },
      { kind: 'diagnostic/request', action: 'inspect', device_key: 'board' },
      { kind: 'diagnostic/request', action: 'start', device_key: 'board' }
    ])
    expect(motionFullControls(monitor.getView())).toMatchObject({ locked: true, canReconnect: false, canStart: false })
    reply(1, inspection(null))
    expect(monitor.getView().pending).toBe('start')
    reply(2, job('pending'))
    vi.advanceTimersByTime(0)
    reply(3, inspection(job('running'), true))
    vi.advanceTimersByTime(2000)
    expect(sent).toHaveLength(5) // one inspection at a time
    reply(4, inspection(job('awaiting_sample'), true))
    expect(monitor.getView()).toMatchObject({ elapsedSeconds: 2, elapsedFromRequest: true })
    expect(motionFullControls(monitor.getView()).canReconnect).toBe(false)
    vi.advanceTimersByTime(1000)
    reply(5, inspection(job('complete')))
    expect(motionFullControls(monitor.getView())).toMatchObject({ locked: false, canStart: true })
    expect(monitor.getView().elapsedSeconds).toBe(3)
    expect(sent.filter(({ body }) => body.action !== 'inspect')).toHaveLength(1)
  })

  it('rechecks an unknown start without a retry and ignores late or old-session replies', () => {
    const { sent, monitor, reply } = setup()
    reply(0, inspection(null), 'applied', 'previous-session')
    monitor.start()
    expect(sent).toHaveLength(1)
    reply(0, inspection(null))
    monitor.start()
    reply(1, null, 'timeout')
    expect(monitor.getView().uncertain).toBe(true)
    monitor.start()
    expect(sent).toHaveLength(2)
    vi.advanceTimersByTime(0)
    reply(2, inspection(job('unknown'), true, recovery(false)))
    reply(1, job('pending'))
    expect(monitor.getView().inspection?.job?.state).toBe('unknown')
    expect(motionFullControls(monitor.getView())).toMatchObject({ locked: true, canReconnect: true, canStart: false })
    monitor.dispose()
    vi.advanceTimersByTime(5000)
    expect(sent.map(({ body }) => body.action)).toEqual(['inspect', 'start', 'inspect'])
  })

  it('uses inspect after reopening and sends recovery only for an explicitly confirmed current job', () => {
    const { sent, monitor, reply } = setup('new-session')
    reply(0, inspection(job('unknown', { source: 'sensor:old-board-alias' }), true, recovery(true)))
    expect(motionFullControls(monitor.getView()).canRecover).toBe(true)
    monitor.recover('different-job')
    expect(sent).toHaveLength(1)
    monitor.recover(JOB_ID)
    monitor.recover(JOB_ID)
    expect(sent[1].body).toEqual({
      action: 'recover', device_key: 'board', job_id: JOB_ID, power_cycle_confirmed: true
    })
    reply(1, job('unknown', { recovered: true }))
    vi.advanceTimersByTime(0)
    reply(2, inspection(job('unknown', { recovered: true })))
    expect(monitor.getView().inspection?.job).toMatchObject({ state: 'unknown', recovered: true })
    expect(motionFullControls(monitor.getView())).toMatchObject({ locked: false, canRecover: false })
    expect(sent.map(({ body }) => body.action)).toEqual(['inspect', 'recover', 'inspect'])
  })

  it('keeps a selected board locked when the backend withholds another owner’s job', () => {
    const { sent, monitor, reply } = setup()
    reply(0, inspection(null, true))
    expect(motionFullControls(monitor.getView())).toMatchObject({
      locked: true, canReconnect: false, canRecover: false, canStart: false
    })
    vi.advanceTimersByTime(1000)
    reply(1, { supported: true })
    expect(motionFullControls(monitor.getView()).locked).toBe(true)
    monitor.start()
    expect(sent.every(({ body }) => body.action === 'inspect')).toBe(true)
  })

  it('enables link changes before MCP-owned recovery is ready and sends an explicit confirmation once', () => {
    const { sent, monitor, reply } = setup()
    reply(0, inspection(null, true, recovery(false)))
    expect(motionFullControls(monitor.getView())).toMatchObject({
      locked: true, canReconnect: true, canRecover: false, canStart: false
    })
    expect(panel(monitor.getView())).toMatch(/disabled=""[^>]*>전원 재인가 확인/)
    monitor.recover(JOB_ID)
    expect(sent.map(({ body }) => body.action)).toEqual(['inspect'])

    vi.advanceTimersByTime(1000)
    reply(1, inspection(null, true, recovery(true)))
    expect(motionFullControls(monitor.getView()).canRecover).toBe(true)
    expect(panel(monitor.getView())).toContain('class="btn small">전원 재인가 확인')
    vi.advanceTimersByTime(1000)
    monitor.recover(JOB_ID)
    monitor.recover(JOB_ID)
    expect(sent[3].body).toEqual({ action: 'recover', device_key: 'board', job_id: JOB_ID, power_cycle_confirmed: true })
    reply(2, inspection(null, true, recovery(false)))
    reply(3, { job_id: JOB_ID, recovered: true }, 'applied', 'previous-session')
    expect(monitor.getView().pending).toBe('recover')
    reply(3, { job_id: JOB_ID, recovered: true })
    expect(monitor.getView()).toMatchObject({ inspection: { job: null }, pending: null, uncertain: false })
    expect(panel(monitor.getView())).toContain('전원 재인가를 확인했습니다.')
    expect(panel(monitor.getView())).not.toContain(JOB_ID)
    expect(motionFullControls(monitor.getView())).toMatchObject({ locked: true, canRecover: false, canStart: false })
    vi.advanceTimersByTime(0)
    reply(4, inspection(null))
    expect(motionFullControls(monitor.getView())).toMatchObject({ locked: false, canStart: true })
    expect(sent.map(({ body }) => body.action)).toEqual(['inspect', 'inspect', 'inspect', 'recover', 'inspect'])
  })

  it('rechecks a lost recovery reply without accepting a late receipt or retrying', () => {
    const { sent, monitor, reply } = setup()
    reply(0, inspection(null, true, recovery(true)))
    monitor.recover(JOB_ID)
    reply(1, null, 'timeout')
    expect(monitor.getView().uncertain).toBe(true)
    vi.advanceTimersByTime(0)
    reply(2, inspection(null, true, recovery(false)))
    reply(1, { job_id: JOB_ID, recovered: true })
    expect(monitor.getView().inspection?.recovery).toEqual(recovery(false))
    expect(motionFullControls(monitor.getView()).canRecover).toBe(false)
    expect(sent.map(({ body }) => body.action)).toEqual(['inspect', 'recover', 'inspect'])
  })

  it('does not trust an unexpected job response or re-enable confirmation after a malformed inspect', () => {
    const { sent, monitor, reply } = setup()
    reply(0, inspection(null, true, recovery(true)))
    monitor.recover(JOB_ID)
    reply(1, job('failed', { recovered: true, channels: [{ ch: 3, verdict: 'fail' }] }))
    expect(monitor.getView()).toMatchObject({ inspection: { job: null }, uncertain: true })
    vi.advanceTimersByTime(0)
    reply(2, { ...inspection(null, true), recovery: { ...recovery(true), ready: 'true' } })
    expect(motionFullControls(monitor.getView()).canRecover).toBe(false)
    monitor.recover(JOB_ID)
    expect(sent.map(({ body }) => body.action)).toEqual(['inspect', 'recover', 'inspect'])
  })

  it('can read an older Core inspection without enabling unverified recovery', () => {
    const { monitor, reply } = setup()
    const { recovery: _unused, ...oldCore } = inspection(null)
    reply(0, oldCore)
    expect(motionFullControls(monitor.getView()).canStart).toBe(true)
    vi.advanceTimersByTime(1000)
    reply(1, { ...oldCore, available: false, interlocked: true, job: job('unknown') })
    expect(motionFullControls(monitor.getView())).toMatchObject({
      locked: true, canReconnect: false, canRecover: false, canStart: false
    })
  })

  it('does not send commands to unsupported or currently unavailable boards', () => {
    const { sent, monitor, reply } = setup()
    reply(0, { ...inspection(null), supported: false })
    monitor.start()
    vi.advanceTimersByTime(1000)
    reply(1, { ...inspection(null), available: false, reason: '기록 중입니다.' })
    monitor.start()
    expect(sent.every(({ body }) => body.action === 'inspect')).toBe(true)
  })
})

describe('Motion FULL status display', () => {
  const display = (current: MotionFullJob, interlocked = false, pendingRecovery = false) => panel({
    ...EMPTY_MOTION_FULL, inspection: inspection(current, interlocked, pendingRecovery ? recovery(true) : null), elapsedSeconds: 15
  })

  it('distinguishes fresh input, zero qualified channels and waiting for input', () => {
    expect(display(job('complete'))).toContain('수집 재개')
    expect(display(job('no_channels', { channels: [{ ch: 3, verdict: 'fail' }] }))).toContain('통과 채널 없음')
    const html = display(job('awaiting_sample', { channels: [{ ch: 0, verdict: 'pass' }] }), true)
    expect(html).toContain('새 센서값 대기')
    expect(html).toContain('ch0 통과')
    expect(html).toContain('15초')
    expect(html).not.toContain('수집 재개')
  })

  it('keeps a verified failure distinct from unknown after recovery', () => {
    const failed = display(job('failed', { recovered: true, result: 'bus_error' }))
    expect(failed).toContain('센서 버스 격리 실패')
    expect(failed).not.toContain('미확인')
    expect(display(job('unknown', { recovered: true }))).toContain('이전 검사 결과 미확인')
    expect(display(job('unknown'), true, true)).toContain('전원 재인가 확인')
  })

  it('keeps a failed request visible beside a disabled reason instead of folding it', () => {
    const html = panel({ ...EMPTY_MOTION_FULL, inspection: inspection(job('running'), true), note: '요청이 거절되었습니다.' })
    expect(html).toMatch(/class="error-text"[^>]*>요청이 거절되었습니다\./)
    expect(html).not.toContain('다른 알림')
  })
})
