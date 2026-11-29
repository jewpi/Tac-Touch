import type { ReactElement } from 'react'
import { Dialog } from '../../shared/ui/Dialog'
import { newestFirst, type RecordingList } from './model'

// The backend stamps UTC; show the user's clock and keep unreadable values as sent.
const localTime = (value: unknown): string => {
  const at = new Date(String(value ?? ''))
  return Number.isNaN(at.getTime()) ? String(value ?? '') : at.toLocaleString('ko-KR', { hour12: false })
}

const when = (value: unknown): string => {
  const date = typeof value === 'string' ? new Date(value) : null
  return date && !Number.isNaN(date.getTime())
    ? date.toLocaleString('ko-KR', { month: 'long', day: 'numeric', weekday: 'short', hour: '2-digit', minute: '2-digit', second: '2-digit' })
    : '시각 미상'
}

const length = (us: unknown): string | null => {
  if (typeof us !== 'number' || !Number.isFinite(us) || us < 0) return null
  const hundredths = Math.round(us / 10_000)
  const minutes = Math.floor(hundredths / 6_000)
  const seconds = (hundredths % 6_000) / 100
  return minutes ? `${minutes}분 ${seconds}초` : `${seconds}초`
}

const outcomeLabels = new Map([
  ['succeeded', '완료'], ['cancelled', '취소됨'], ['failed', '실패'], ['attention_required', '확인 필요'],
])

function scenarioNames(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.flatMap((run: unknown) => {
    if (run === null || typeof run !== 'object' || Array.isArray(run)) return []
    const { display_name, scenario_id, state } = run as Record<string, unknown>
    const name = typeof display_name === 'string' && display_name ? display_name : scenario_id
    if (typeof name !== 'string' || !name) return []
    const outcome = typeof state === 'string' ? outcomeLabels.get(state) : undefined
    return [outcome ? `${name} (${outcome})` : name]
  })
}

/** Open a stored recording or choose an external recording file or folder. */
export function RecordingsDialog(props: {
  list: RecordingList
  busy: boolean
  recordingInProgress: boolean
  activeRecordingId: string | null
  canBrowseFiles: boolean
  note?: string
  onLoad: (id: string) => void
  onBrowse: (pick: 'file' | 'folder') => void
  onClose: () => void
}): ReactElement {
  const items = props.list.state === 'ready' ? newestFirst(props.list.items) : []
  const browseDisabled = props.busy || props.recordingInProgress || !props.canBrowseFiles
  const browseProblem = props.recordingInProgress ? '기록이 끝난 뒤 열 수 있습니다.'
    : props.canBrowseFiles ? undefined : '데스크톱 앱에서 찾아볼 수 있습니다.'
  return (
    <Dialog
      panelId="recordings"
      closeReason={() => props.busy ? 'operation_pending' : undefined}
      title="기록 목록"
      className="recordings-dialog"
      onClose={props.onClose}
      footer={
        <>
          {props.note ? <span role="alert">{props.note}</span>
            : props.busy && <span role="status" className="muted">기록을 여는 중…</span>}
          <button type="button" className="btn" disabled={browseDisabled}
            title={browseProblem ?? 'session.json, events.jsonl, 센서 CSV 또는 내보낸 JSON을 고릅니다.'} onClick={() => props.onBrowse('file')}>
            파일 찾아보기…
          </button>
          <button type="button" className="btn" disabled={browseDisabled}
            title={browseProblem ?? 'session.json이 있는 기록 폴더를 고릅니다.'} onClick={() => props.onBrowse('folder')}>
            폴더 찾아보기…
          </button>
        </>
      }
    >
      {props.list.state === 'loading' && <p className="recording-empty" role="status">기록 목록을 불러오는 중…</p>}
      {props.list.state === 'error' && <p className="recording-empty" role="alert">{props.list.detail}</p>}
      {props.list.state === 'ready' && !items.length && <p className="recording-empty">저장된 기록이 없습니다.</p>}
      <div className="recording-list">
        {items.map((item, index) => {
          const id = String(item.recording_id ?? item.id)
          const active = id === props.activeRecordingId
          const incomplete = active || item.complete === false
          const automatic = item.origin === 'scenario'
          const date = when(item.started_at)
          const title = automatic ? scenarioNames(item.scenario_runs).join(' / ') || '시나리오 자동 기록' : date
          const details = [automatic && date, length(item.duration_us), `이벤트 ${Number(item.events ?? 0).toLocaleString('ko-KR')}개`].filter(Boolean).join(' · ')
          return (
            <button
              type="button"
              className="recording-item"
              key={`${id}:${index}`} // a copied recording folder repeats its id
              disabled={props.busy || props.recordingInProgress || incomplete}
              title={`${title} · ${id} · ${localTime(item.started_at)}`}
              onClick={() => props.onLoad(id)}
            >
              <span>
                <strong>{title}</strong>
                <small>{details}</small>
              </span>
              {incomplete && <span className="recording-badge">{active ? '기록 중' : '미완료'}</span>}
            </button>
          )
        })}
      </div>
    </Dialog>
  )
}
