import type { ApplicationCall } from '../../api/client'
import type { Res } from '../../contracts/protocol'

const STATES = ['pending', 'running', 'awaiting_sample', 'complete', 'no_channels', 'failed', 'unknown', 'rejected'] as const
const VERDICTS = ['pass', 'fail', 'not_tested'] as const
type JobState = typeof STATES[number]
type Verdict = typeof VERDICTS[number]
type Mutation = 'start' | 'recover'

export interface MotionFullJob {
  job_id: string
  source: string
  state: JobState
  channels: { ch: number; verdict: Verdict }[]
  recovered: boolean
  deadline_ms?: number
  reason?: string
  result?: string
}

interface Inspection {
  supported: boolean
  available: boolean
  reason: string | null
  interlocked: boolean
  job: MotionFullJob | null
  recovery: { job_id: string; ready: boolean } | null
}

export interface MotionFullView {
  inspection: Inspection | null
  pending: Mutation | null
  uncertain: boolean
  note: string | null
  inspectError: string | null
  elapsedSeconds: number | null
  elapsedFromRequest: boolean
}

export const EMPTY_MOTION_FULL: MotionFullView = {
  inspection: null, pending: null, uncertain: false, note: null, inspectError: null,
  elapsedSeconds: null, elapsedFromRequest: false
}

const CORE_REASONS = new Map([
  ['A verified Motion v1 device and current header are required', '장치 연결과 Motion 헤더 수신을 확인하세요.'],
  ['This sensor firmware does not support Motion FULL', '이 센서 펌웨어는 전체 재검사를 지원하지 않습니다.'],
  ['The Uno R3 test firmware only supports Motion v1 reception', 'Uno R3 시험 펌웨어는 Motion 수신만 지원합니다.'],
  ['Motion FULL requests are disabled', '이 코어 연결에서 전체 재검사를 사용할 수 없습니다.'],
  ['Motion FULL requires diagnostic permission', '전체 재검사 권한이 필요합니다.'],
  ['Motion FULL is active', '전체 재검사가 이미 진행 중입니다.'],
  ['Motion FULL is active or requires recovery', '전체 재검사가 진행 중이거나 전원 재인가 확인이 필요합니다.'],
  ['Motion FULL requires an eligible connection', '전체 재검사에 사용할 센서 연결을 확인하세요.'],
  ['Motion FULL requires sensor-only operation', '기록과 기구 제어를 종료하고 실행 예약을 해제한 뒤 시도하세요.'],
  ['Sensor firmware upload or reception verification is in progress', '펌웨어 업로드 또는 수신 확인을 마친 뒤 시도하세요.'],
  ['Motion FULL recovery requires the same device on a new connection', '같은 보드의 전원을 다시 넣고 다시 연결하세요.'],
  ['Motion FULL recovery requires the current eligible connection', '복구할 보드의 연결과 Motion 헤더 수신을 확인하세요.'],
  ['Motion FULL intent storage unavailable', '코어에서 검사 기록을 저장할 수 없습니다.']
])

export const motionFullReason = (reason: string): string => CORE_REASONS.get(reason) ?? reason

const record = (value: unknown): Record<string, unknown> | null =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null

const isJobId = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{32}$/.test(value)

function readJob(value: unknown): MotionFullJob | null {
  const job = record(value)
  if (!job || !isJobId(job.job_id)
      || typeof job.source !== 'string' || !job.source.startsWith('sensor:')
      || !STATES.includes(job.state as JobState) || typeof job.recovered !== 'boolean'
      || !Array.isArray(job.channels) || job.channels.length > 8) return null
  const channels: MotionFullJob['channels'] = []
  for (const value of job.channels) {
    const channel = record(value)
    if (!channel || typeof channel.ch !== 'number' || !Number.isInteger(channel.ch) || channel.ch < 0 || channel.ch > 31
        || !VERDICTS.includes(channel.verdict as Verdict) || channels.some(({ ch }) => ch === channel.ch)) return null
    channels.push({ ch: channel.ch, verdict: channel.verdict as Verdict })
  }
  return {
    job_id: job.job_id, source: job.source, state: job.state as JobState, channels, recovered: job.recovered,
    ...(typeof job.deadline_ms === 'number' && Number.isSafeInteger(job.deadline_ms) && job.deadline_ms > 0
      ? { deadline_ms: job.deadline_ms } : {}),
    ...(typeof job.reason === 'string' ? { reason: job.reason } : {}),
    ...(typeof job.result === 'string' ? { result: job.result } : {})
  }
}

function readInspection(value: unknown): Inspection | null {
  const data = record(value)
  if (!data || typeof data.supported !== 'boolean' || typeof data.available !== 'boolean'
      || typeof data.interlocked !== 'boolean' || !(data.reason === null || typeof data.reason === 'string')) return null
  const job = data.job === null ? null : readJob(data.job)
  if (data.job !== null && !job) return null
  let recovery: Inspection['recovery'] = null
  if (data.recovery !== null && data.recovery !== undefined) {
    const hint = record(data.recovery)
    if (!data.interlocked || !hint || !isJobId(hint.job_id) || typeof hint.ready !== 'boolean') return null
    recovery = { job_id: hint.job_id, ready: hint.ready }
  }
  return { supported: data.supported, available: data.available, reason: data.reason, interlocked: data.interlocked, job, recovery }
}

const active = (job?: MotionFullJob | null): boolean =>
  job?.state === 'pending' || job?.state === 'running' || job?.state === 'awaiting_sample'

export function motionFullControls(view: MotionFullView) {
  const { inspection, pending, uncertain } = view
  const locked = Boolean(pending || uncertain || inspection?.interlocked || active(inspection?.job))
  const recovery = inspection?.recovery
  const canReconnect = Boolean(recovery && !pending && !uncertain)
  const canStart = Boolean(inspection?.supported && inspection.available && !locked)
  const canRecover = Boolean(recovery?.ready && canReconnect)
  const reason = pending ? '전체 재검사 요청을 확인하는 중입니다.'
    : uncertain ? '요청 결과를 확인할 수 없어 장치 상태를 확인하는 중입니다.'
      : locked ? motionFullReason(inspection?.reason ?? '전체 재검사가 진행 중이거나 복구 확인이 필요합니다.') : null
  return { locked, canReconnect, canStart, canRecover, reason }
}

/** One selected collector. Polls observations, and sends each explicit action once. */
export function createMotionFullMonitor(
  call: ApplicationCall, deviceKey: string, session: string, changed: (view: MotionFullView) => void,
  { intervalMs = 1000, now = () => performance.now() } = {}
) {
  let view = EMPTY_MOTION_FULL
  let timer: ReturnType<typeof setTimeout> | undefined
  let generation = 0
  let disposed = false
  let observedAt: number | null = null
  let elapsedJob: string | undefined

  const publish = (next: MotionFullView): void => {
    const job = next.inspection?.job
    if (job?.job_id !== elapsedJob && !next.pending) {
      elapsedJob = job?.job_id
      observedAt = active(job) ? now() : null
      next = { ...next, elapsedFromRequest: false, elapsedSeconds: null }
    }
    if (observedAt !== null) {
      next = { ...next, elapsedSeconds: Math.max(0, Math.floor((now() - observedAt) / 1000)) }
      if (!active(job) && !next.pending && !next.uncertain) observedAt = null
    }
    view = next
    changed(view)
  }

  const schedule = (delay = intervalMs): void => {
    clearTimeout(timer)
    if (!disposed) timer = setTimeout(inspect, delay)
  }

  // A local timeout can be followed by a late response. Only the first outcome
  // changes this view; the next read supplies the authoritative current job.
  const receive = (token: number, finish: (res: Res) => void) => {
    let done = false
    return (res: Res): void => {
      if (done || disposed || token !== generation || res.session !== session || res.status === 'accepted') return
      done = true
      finish(res)
    }
  }

  function inspect(): void {
    if (disposed || view.pending) return
    const token = ++generation
    call('diagnostic/request', { action: 'inspect', device_key: deviceKey }, receive(token, (res) => {
      const inspection = res.status === 'applied' ? readInspection(res.result) : null
      const previous = view.inspection
      publish(inspection
        ? { ...view, inspection, uncertain: false, inspectError: null }
        : { ...view, inspection: previous && { ...previous, available: false,
            recovery: previous.recovery && { ...previous.recovery, ready: false } },
            inspectError: res.detail || '전체 재검사 상태를 확인하지 못했습니다.' })
      schedule()
    }))
  }

  function mutate(action: Mutation, jobId?: string): void {
    const { canStart, canRecover } = motionFullControls(view)
    if (disposed || (action === 'start' ? !canStart : !canRecover || view.inspection?.recovery?.job_id !== jobId)) return
    const token = ++generation
    clearTimeout(timer)
    if (action === 'start') {
      observedAt = now()
      elapsedJob = undefined
    }
    publish({ ...view, pending: action, uncertain: false, note: null,
      ...(action === 'start' ? { elapsedFromRequest: true, elapsedSeconds: 0 } : {}) })
    const body = action === 'start' ? { action, device_key: deviceKey }
      : { action, device_key: deviceKey, job_id: jobId, power_cycle_confirmed: true }
    call('diagnostic/request', body, receive(token, (res) => {
      const previous = view.inspection
      const result = res.status === 'applied' ? record(res.result) : null
      const recovered = action === 'recover' && result?.job_id === jobId && result?.recovered === true
      const job = action === 'start' || (recovered && previous?.job?.job_id === jobId) ? readJob(result) : null
      const receipt = recovered && result !== null && Object.keys(result).length === 2
      if (action === 'start' && job) elapsedJob = job.job_id
      const uncertain = res.status === 'unknown' || res.status === 'timeout' || res.status === 'applied' && !job && !receipt
      const inspection = previous && { ...previous, available: false,
        recovery: job || receipt ? null : previous.recovery && { ...previous.recovery, ready: false },
        ...(job ? { job, interlocked: true, reason: null } : {}) }
      publish({ ...view, pending: null, inspection, uncertain,
        note: job ? null : receipt ? '전원 재인가를 확인했습니다.' : res.detail || '전체 재검사 요청 결과를 확인하지 못했습니다.' })
      schedule(0)
    }))
  }

  return {
    inspect,
    start: () => mutate('start'),
    recover: (jobId: string) => mutate('recover', jobId),
    getView: () => view,
    dispose() {
      disposed = true
      clearTimeout(timer)
    }
  }
}
