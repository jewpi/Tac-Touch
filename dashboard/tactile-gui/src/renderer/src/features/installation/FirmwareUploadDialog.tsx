import { useEffect, useRef, useState, type ReactElement } from 'react'
import type { ApplicationCall } from '../../api/client'
import { ConfirmDialog, Dialog, Hint, StateChip } from '../../shared/ui/Dialog'
import { FirmwareReceptionDetails } from './FirmwareReceptionDetails'
import { firmwareInProgress, firmwareProtocolLabel, firmwareTarget, isFirmwareJob, isFirmwareOptions, isFirmwareView, requestFirmware, type FirmwareJob, type FirmwareOptions, type FirmwareTarget, type FirmwareView } from './firmwareUpload'

const STATUS_POLL_MS = 750
const UPLOAD_LABEL = { running: '진행 중', succeeded: '성공', failed: '실패' } as const
const HEADER_LABEL = { not_configured: '등록 규격 없음', waiting: '헤더 확인 중', matched: '일치', mismatch: '불일치' } as const
const RECEPTION_LABEL = { pending: '대기 중', checking: '확인 중', confirmed: '정상 수신', unverified: '확인하지 못함' } as const

export function FirmwareUploadResult({ job, onView, viewDisabled, viewing }: {
  job: FirmwareJob
  onView?: () => void
  viewDisabled?: boolean
  viewing?: boolean
}): ReactElement {
  const headerLabel = job.header_status === 'waiting' && job.reception === 'unverified'
    ? '확인하지 못함' : job.header_status && HEADER_LABEL[job.header_status]
  return (
    <section aria-label="펌웨어 업로드 결과" aria-live="polite">
      <p className="field-label">최근 작업 · {job.model} · {job.port} · {job.version}</p>
      <dl className="detail-list">
        <dt>업로드</dt><dd>{UPLOAD_LABEL[job.upload]}</dd>
        <dt>센서 수신</dt><dd><StateChip tone={job.reception === 'confirmed' ? 'ok' : job.reception === 'unverified' ? 'warn' : 'muted'} text={RECEPTION_LABEL[job.reception]} /></dd>
        {job.expected_protocol && <><dt>예상 규격</dt><dd>{firmwareProtocolLabel(job.expected_protocol)}</dd></>}
        {job.detected_protocol && <><dt>감지 규격</dt><dd>{firmwareProtocolLabel(job.detected_protocol)}</dd></>}
        {headerLabel && <><dt>헤더</dt><dd>{headerLabel}</dd></>}
      </dl>
      {job.detail && <p className="muted">{job.detail}</p>}
      {job.header_detail && job.header_detail !== job.detail && <p className="muted">{job.header_detail}</p>}
      <FirmwareReceptionDetails info={job} />
      {job.upload === 'succeeded' && job.reception === 'confirmed' && onView && (
        <button type="button" className="btn" disabled={viewDisabled || viewing} aria-busy={viewing} onClick={onView}>
          {viewing ? '센서 찾는 중…' : '센서 보기'}
        </button>
      )}
    </section>
  )
}

export function FirmwareUploadDialog({ call, preferredBoard, onClose, onView }: {
  call: ApplicationCall
  preferredBoard?: string
  onClose: () => void
  onView?: (target: FirmwareView) => void
}): ReactElement {
  const [catalog, setCatalog] = useState<FirmwareOptions | null>(null)
  const [selected, setSelected] = useState<string | null>(null)
  const [job, setJob] = useState<FirmwareJob | null>(null)
  const [statusReady, setStatusReady] = useState(false)
  const [statusNotice, setStatusNotice] = useState('')
  const [requestNotice, setRequestNotice] = useState('')
  const [scan, setScan] = useState(0)
  const [statusRevision, setStatusRevision] = useState(0)
  const [confirm, setConfirm] = useState<FirmwareTarget | null>(null)
  const [starting, setStarting] = useState(false)
  const startingRef = useRef(false)
  const [viewing, setViewing] = useState(false)
  const viewingRef = useRef(false)
  useEffect(() => () => { viewingRef.current = false }, [])

  useEffect(() => {
    let disposed = false
    void requestFirmware(call, 'firmware/options').then((response) => {
      if (disposed) return
      setCatalog(response.status === 'applied' && isFirmwareOptions(response.result)
        ? response.result
        : { options: [], reason: response.detail || '업로드 가능한 보드를 확인하지 못했습니다.' })
    })
    return () => { disposed = true }
  }, [call, scan])

  useEffect(() => {
    let disposed = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const readStatus = async (continueOnError: boolean): Promise<void> => {
      const response = await requestFirmware(call, 'firmware/status')
      if (disposed) return
      const result = response.result ?? null
      if (response.status === 'applied' && (result === null || isFirmwareJob(result))) {
        setJob(result)
        setStatusReady(true)
        setStatusNotice('')
        if (firmwareInProgress(result)) timer = setTimeout(() => { void readStatus(true) }, STATUS_POLL_MS)
      } else {
        setStatusReady(false)
        setStatusNotice(response.detail || '업로드 상태를 확인하지 못했습니다.')
        if (continueOnError) timer = setTimeout(() => { void readStatus(true) }, STATUS_POLL_MS)
      }
    }
    void readStatus(false)
    return () => { disposed = true; clearTimeout(timer) }
  }, [call, statusRevision])

  const target = firmwareTarget(catalog?.options ?? [], selected, preferredBoard)
  const busy = starting || viewing || firmwareInProgress(job)
  const refresh = (): void => {
    setCatalog(null)
    setStatusReady(false)
    setScan((value) => value + 1)
    setStatusRevision((value) => value + 1)
  }
  const start = async (confirmed: FirmwareTarget): Promise<void> => {
    if (startingRef.current || viewingRef.current || busy || !statusReady || target?.target_id !== confirmed.target_id) return
    startingRef.current = true
    setStarting(true)
    setConfirm(null)
    setRequestNotice('')
    const response = await requestFirmware(call, 'firmware/upload', confirmed)
    if (response.status === 'applied' && isFirmwareJob(response.result)) {
      setJob(response.result)
    } else {
      setRequestNotice(response.detail || '업로드 요청 결과를 확인하지 못했습니다.')
    }
    setStatusReady(false)
    setStatusRevision((value) => value + 1)
    startingRef.current = false
    setStarting(false)
  }
  const viewSensor = async (): Promise<void> => {
    if (!onView || viewingRef.current || startingRef.current || !statusReady || confirm
        || job?.upload !== 'succeeded' || job.reception !== 'confirmed') return
    viewingRef.current = true
    setViewing(true)
    setRequestNotice('')
    const response = await requestFirmware(call, 'firmware/view', job.id)
    if (!viewingRef.current) return
    viewingRef.current = false
    setViewing(false)
    const result = response.result
    if (response.status === 'applied' && isFirmwareView(result) && result.id === job.id) onView(result)
    else setRequestNotice(response.detail || '업로드한 보드의 센서 포트를 확인하지 못했습니다.')
  }

  // One status line, most important first (this request's failure, then status, board search, progress); the rest fold.
  const [notice, ...otherNotices] = [
    requestNotice, statusNotice, catalog?.reason, starting && '업로드 요청 중입니다.', catalog === null && '연결된 수집 보드를 찾는 중입니다.'
  ].filter((text): text is string => Boolean(text))

  return (
    <>
      <Dialog panelId="firmware_upload" className="firmware-upload" title="펌웨어 업로드" onClose={() => { viewingRef.current = false; onClose() }} footer={
        <>
          <button type="button" className="btn" disabled={starting || viewing} onClick={refresh}>다시 찾기</button>
          <button type="button" className="btn primary" disabled={!target || busy || !statusReady} onClick={() => target && setConfirm(target)}>
            업로드 시작
          </button>
        </>
      }>
        <div className="field">
          <label className="field-label" htmlFor="firmware-upload-board">수집 보드</label>
          <select id="firmware-upload-board" className="text-input" value={target?.target_id ?? ''} disabled={busy || !catalog?.options.length} onChange={(event) => setSelected(event.target.value)}>
            <option value="">보드 선택</option>
            {catalog?.options.map((candidate) => <option key={candidate.target_id} value={candidate.target_id}>
              {candidate.model} · {candidate.port} · {candidate.version}{candidate.expected_protocol && ` · ${firmwareProtocolLabel(candidate.expected_protocol)}`}
            </option>)}
          </select>
          <p className="muted firmware-note">
            시나리오·기록·보정을 끝내고 장치 연결을 해제한 뒤 업로드하세요.
            <Hint text="업로드는 보드 전체에 적용됩니다." />
          </p>
        </div>
        {notice && <p className="notice" role="status">{notice}</p>}
        {otherNotices.length > 0 && <details className="firmware-notices">
          <summary>다른 알림 {otherNotices.length}건</summary>
          {otherNotices.map((text, i) => <p key={i} className="muted">{text}</p>)}
        </details>}
        {job && <FirmwareUploadResult job={job} onView={onView && viewSensor} viewDisabled={!statusReady || starting || Boolean(confirm)} viewing={viewing} />}
      </Dialog>
      {confirm && <ConfirmDialog
        panelId="confirm_firmware_upload"
        title="펌웨어 업로드 확인"
        message={`보드 ${confirm.model}\n포트 ${confirm.port}\n적용 버전 ${confirm.version}${confirm.expected_protocol ? `\n예상 규격 ${firmwareProtocolLabel(confirm.expected_protocol)}` : ''}`}
        confirm="업로드"
        onConfirm={() => { void start(confirm) }}
        onCancel={() => setConfirm(null)}
      />}
    </>
  )
}
