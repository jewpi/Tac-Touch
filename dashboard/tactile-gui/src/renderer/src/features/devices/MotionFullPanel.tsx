import { useEffect, useRef, useState, type ReactElement } from 'react'
import type { ApplicationCall } from '../../api/client'
import type { Tone } from '../../model/status'
import { ConfirmDialog, StateChip } from '../../shared/ui/Dialog'
import { ErrorText } from '../../shared/ui/status'
import {
  createMotionFullMonitor, EMPTY_MOTION_FULL, motionFullControls, motionFullReason,
  type MotionFullJob, type MotionFullView
} from './motionFull'

type Monitor = ReturnType<typeof createMotionFullMonitor>

export function useMotionFull(call: ApplicationCall, deviceKey?: string, session?: string) {
  const scope = deviceKey && session ? JSON.stringify([session, deviceKey]) : null
  const monitor = useRef<{ scope: string; instance: Monitor } | null>(null)
  const [latest, setLatest] = useState<{ scope: string; view: MotionFullView } | null>(null)
  useEffect(() => {
    if (!scope || !deviceKey || !session) return
    const instance = createMotionFullMonitor(call, deviceKey, session, (view) => setLatest({ scope, view }))
    monitor.current = { scope, instance }
    instance.inspect()
    return () => {
      instance.dispose()
      monitor.current = null
    }
  }, [call, deviceKey, scope, session])
  const view = scope && latest?.scope === scope ? latest.view : EMPTY_MOTION_FULL
  const current = () => monitor.current?.scope === scope ? monitor.current.instance : null
  return {
    view,
    controls: motionFullControls(view),
    currentControls: () => motionFullControls(current()?.getView() ?? EMPTY_MOTION_FULL),
    start: () => current()?.start(),
    recover: (jobId: string) => current()?.recover(jobId)
  }
}

const STATUS: Record<MotionFullJob['state'], string> = {
  pending: '검사 접수 확인 중',
  running: '센서 전체 재검사 중',
  awaiting_sample: '검사 완료 · 새 센서값 대기',
  complete: '전체 재검사 완료 · 수집 재개',
  no_channels: '전체 재검사 완료 · 통과 채널 없음',
  failed: '전체 재검사 실패',
  unknown: '이전 검사 결과 미확인',
  rejected: '전체 재검사 요청 거절'
}
const TONE: Record<MotionFullJob['state'], Tone> = {
  pending: 'muted', running: 'muted', awaiting_sample: 'muted', complete: 'ok',
  no_channels: 'warn', failed: 'alert', unknown: 'warn', rejected: 'alert'
}
const VERDICT = { pass: '통과', fail: '실패', not_tested: '미검사' }
const VERDICT_TONE: Record<keyof typeof VERDICT, Tone> = { pass: 'ok', fail: 'alert', not_tested: 'muted' }
const FAILURE = new Map([
  ['timeout', '보드 검사 시간 초과'], ['bus_error', '센서 버스 격리 실패'],
  ['disconnected', '보드 연결 끊김'], ['transport_error', '보드 송수신 오류']
])

export function MotionFullPanel({ model, boardName, unavailable }: {
  model: ReturnType<typeof useMotionFull>
  boardName: string
  unavailable?: string
}): ReactElement {
  const { view, controls } = model
  const { inspection, pending, uncertain, elapsedSeconds, elapsedFromRequest } = view
  const recovery = inspection?.recovery
  const job = recovery && inspection?.job?.job_id !== recovery.job_id ? null : inspection?.job
  const [confirmJob, setConfirmJob] = useState<string | null>(null)
  const canRecover = !unavailable && controls.canRecover
  if (confirmJob !== null && (!canRecover || confirmJob !== recovery?.job_id)) setConfirmJob(null)
  const status = pending === 'recover' ? '복구 확인 요청 중'
    : pending ? '전체 재검사 요청 중'
      : uncertain ? '검사 요청 결과 확인 중'
        : job ? STATUS[job.state] : recovery ? '이전 검사 복구 확인 필요' : inspection ? null : '전체 재검사 상태 확인 중'
  const tone: Tone = pending || uncertain ? 'muted' : job ? TONE[job.state] : recovery ? 'warn' : 'muted'
  const detail = unavailable ?? controls.reason ?? (!controls.canStart ? inspection?.reason : null)
  const reason = detail ? motionFullReason(detail) : null
  // One line shown (a disabled reason first), the rest folded like 펌웨어 업로드's 「다른 알림 n건」 (D18).
  // A request that failed or could not be confirmed is never folded: it is the answer to the click just made.
  const note = view.note && motionFullReason(view.note)
  const noteFailed = Boolean(note) && view.note !== '전원 재인가를 확인했습니다.'
  const [notice, ...otherNotices] = [reason, noteFailed ? null : note].filter((text): text is string => Boolean(text))
  const timing = [
    elapsedSeconds !== null && `${elapsedFromRequest ? '요청 경과' : '상태 확인 경과'} ${elapsedSeconds}초`,
    job?.deadline_ms && `보드 검사 기한 ${Math.ceil(job.deadline_ms / 1000)}초`
  ].filter(Boolean).join(' · ')
  return (
    <section className="field" aria-label="센서 전체 재검사">
      <div className="motion-full-head">
        <span className="field-label">센서 전체 재검사</span>
        {status && <span role="status" title={timing || undefined}><StateChip tone={tone} text={status} /></span>}
      </div>
      <div className="inline">
        <button type="button" className="btn small" disabled={Boolean(unavailable) || !controls.canStart}
          title={reason ?? undefined} onClick={model.start}>전체 재검사</button>
        {recovery && (
          <button type="button" className="btn small" disabled={!canRecover}
            title={!canRecover ? unavailable ?? '같은 보드의 전원을 다시 넣고 연결하세요.' : undefined}
            onClick={() => setConfirmJob(recovery.job_id)}>전원 재인가 확인</button>
        )}
      </div>
      {notice && <p role="status" className="notice">{notice}</p>}
      {otherNotices.length > 0 && <details className="firmware-notices">
        <summary>다른 알림 {otherNotices.length}건</summary>
        {otherNotices.map((text, i) => <p key={i} className="muted">{text}</p>)}
      </details>}
      {noteFailed && <ErrorText>{note}</ErrorText>}
      {view.inspectError &&<ErrorText>{motionFullReason(view.inspectError)}</ErrorText>}
      {job?.channels.length ? (
        <div className="motion-full-channels" role="group" aria-label="채널별 결과">
          {job.channels.map(({ ch, verdict }) => <StateChip key={ch} tone={VERDICT_TONE[verdict]} text={`ch${ch} ${VERDICT[verdict]}`} />)}
        </div>
      ) : null}
      {job?.state === 'failed' && job.result && <ErrorText>실패 사유 · {FAILURE.get(job.result) ?? job.result}</ErrorText>}
      {job?.recovered && <p className="muted small">전원 재인가를 확인했습니다. 이전 검사 결과는 그대로 표시합니다.</p>}
      {confirmJob !== null && confirmJob === recovery?.job_id && canRecover && (
        <ConfirmDialog
          panelId="confirm_motion_full_recovery"
          title="보드의 전원을 다시 넣었나요?"
          subtitle={boardName}
          message="같은 보드의 전원을 다시 넣고 연결했을 때만 확인하세요. 이전 검사 기록은 그대로 남습니다."
          confirm="전원 재인가 확인"
          onConfirm={() => { model.recover(confirmJob); setConfirmJob(null) }}
          onCancel={() => setConfirmJob(null)}
        />
      )}
    </section>
  )
}
