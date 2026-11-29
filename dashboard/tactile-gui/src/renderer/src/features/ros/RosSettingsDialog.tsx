import { useCallback, useEffect, useRef, useState, type ReactElement, type ReactNode } from 'react'
import type { ApplicationCall, ApplicationState } from '../../api/client'
import { ConfirmDialog, Dialog, Hint, StateChip } from '../../shared/ui/Dialog'
import { ErrorText } from '../../shared/ui/status'
import { ARM_DRIVERS, GRIPPER_DRIVERS, isStableSerialPort, missingRosStateSources, readRosConnectionState, readRosOptions, readRosStatus, ROS_DISCOVERY, ROS_DISTROS, ROS_ROLES, rosConfig, rosDraft, rosDriverTarget, rosLaunchProblem, sameRosConfig, type RosAction, type RosDeviceStatus, type RosDraft, type RosDriverTarget, type RosLaunchDraft, type RosOptions, type RosPhase, type RosRole, type RosStatus } from './model'
import { RosJointFeedback } from './RosJointFeedback'
import { defaultGripperControl } from './model'
import { NumberInput } from '../../shared/ui/NumberInput'

const PHASE: Record<RosPhase, string> = {
  disabled: 'ROS 연결 사용 불가', disconnected: '연결 안 됨', checking: '환경 확인 중', connecting: '상태 연결 중',
  connected: '상태 구독 중', starting: '드라이버 시작 중', disconnecting: '연결 해제 중', error: '오류'
}
const ACTION: Record<RosAction, string> = {
  options: '환경·장치 검색', status: '상태 확인', save: '설정 저장', check: '환경 확인',
  connect: '기존 드라이버 연결', start: '드라이버 시작', disconnect: '연결 해제'
}
const DISCOVERY = { system: '시스템 설정 사용', localhost: '이 PC만', subnet: '같은 네트워크' }
const DEVICE = { unavailable: '미수신', waiting: '수신 대기', receiving: '수신 중', stale: '갱신 없음' }
const OWNER = { none: '—', external: '기존 드라이버', app: '앱에서 시작' }
const ROLE = { arm: '로봇팔', gripper: '그리퍼' }
const DRIVER = { disabled: '사용 안 함', nova2: 'Dobot Nova 2 · 프리셋', ag95: 'DH Robotics AG-160-95 · 프리셋', custom: '사용자 지정 ROS 드라이버' }
const ROS_STATE_KEY = JSON.stringify(['ros/state', 'core', null])
type StartConsent = { revision: string; targets: RosDriverTarget[] }
type RosTab = 'environment' | 'devices' | 'connection'
// Three areas of the same weight as top tabs (D20); 설정 저장 in the footer applies to all of them.
const TABS: { id: RosTab; label: string }[] = [{ id: 'environment', label: '환경' }, { id: 'devices', label: '장비' }, { id: 'connection', label: '연결' }]

function DeviceStatus({ title, status, disabled, children }: { title: string; status?: RosDeviceStatus; disabled?: boolean; children?: ReactNode }): ReactElement {
  return <div className="ros-device-status">
    <div><strong>{title}</strong><StateChip
      tone={disabled ? 'muted' : status?.state === 'receiving' ? 'ok' : status?.state === 'stale' || status?.state === 'waiting' ? 'warn' : 'muted'}
      text={disabled ? '사용 안 함' : status ? DEVICE[status.state] : '미수신'}
    /></div>
    {!disabled && status?.ownership && status.ownership !== 'none' && <p className="muted">{OWNER[status.ownership]}</p>}
    {!disabled && status?.detail && <p className="muted">{status.detail}</p>}
    {children}
  </div>
}

function SuggestedField(props: {
  id: string; label: string; value: string; disabled: boolean; candidates?: string[]; onChange: (value: string) => void
}): ReactElement {
  return <div className="field">
    <label htmlFor={props.id}>{props.label}</label>
    <input id={props.id} className="text-input mono" list={props.candidates?.length ? props.id + '-choices' : undefined}
      value={props.value} maxLength={256} disabled={props.disabled} onChange={(event) => props.onChange(event.target.value)} />
    {props.candidates?.length ? <datalist id={props.id + '-choices'}>
      {props.candidates.map((candidate) => <option key={candidate} value={candidate} />)}
    </datalist> : null}
    {!!props.candidates?.length && <small className="muted">찾은 후보 {props.candidates.length}개</small>}
  </div>
}

function LaunchEditor(props: {
  role: RosRole; launch: RosLaunchDraft | null; candidates: { package: string; entry: string }[]; disabled: boolean; port: string
  onChange: (launch: RosLaunchDraft | null) => void
}): ReactElement {
  const { role, launch, candidates, disabled, onChange } = props
  const problem = launch ? rosLaunchProblem(launch, role, props.port) : null
  const setArgument = (index: number, key: 'name' | 'value', value: string): void => {
    if (!launch) return
    onChange({ ...launch, arguments: launch.arguments.map((row, i) => i === index ? { ...row, [key]: value } : row) })
  }
  return <details className="ros-advanced">
    <summary>{ROLE[role]} 실행 파일 설정</summary>
    {!launch ? <>
      <p className="muted">실행 중인 드라이버에 연결할 때는 생략할 수 있습니다.</p>
      <button type="button" className="btn" disabled={disabled} onClick={() => onChange({ package: '', entry: '', arguments: [] })}>실행 파일 지정</button>
    </> : <>
      <div className="ros-fields">
        <SuggestedField id={'ros-' + role + '-package'} label={ROLE[role] + ' 패키지'} value={launch.package} disabled={disabled}
          candidates={[...new Set(candidates.map((item) => item.package))]}
          onChange={(value) => onChange({ ...launch, package: value })} />
        <SuggestedField id={'ros-' + role + '-entry'} label={ROLE[role] + ' 실행 파일'} value={launch.entry} disabled={disabled}
          candidates={[...new Set(candidates.filter((item) => item.package === launch.package).map((item) => item.entry))]}
          onChange={(value) => onChange({ ...launch, entry: value })} />
      </div>
      {launch.arguments.map((row, index) => <div className="ros-argument" key={index}>
        <label className="field">인자 이름<input className="text-input mono" value={row.name} maxLength={64} disabled={disabled}
          onChange={(event) => setArgument(index, 'name', event.target.value)} /></label>
        <label className="field">인자 값<input className="text-input mono" value={row.value} maxLength={256} disabled={disabled}
          onChange={(event) => setArgument(index, 'value', event.target.value)} /></label>
        <button type="button" className="btn small" disabled={disabled} onClick={() => onChange({ ...launch, arguments: launch.arguments.filter((_, i) => i !== index) })}>인자 제거</button>
      </div>)}
      {role === 'gripper' && <p className="muted">시리얼 포트를 전달하는 인자의 값에는 <code>$SERIAL_PORT</code>를 입력하고 아래에서 어댑터를 선택하세요.</p>}
      {problem && <ErrorText>{problem}</ErrorText>}
      <div className="ros-actions">
        <button type="button" className="btn small" disabled={disabled || launch.arguments.length >= 16}
          onClick={() => onChange({ ...launch, arguments: [...launch.arguments, { name: '', value: '' }] })}>인자 추가</button>
        <button type="button" className="btn small" disabled={disabled} onClick={() => onChange(null)}>실행 파일 설정 지우기</button>
      </div>
    </>}
  </details>
}

export function RosSettingsDialog(props: {
  application: ApplicationState
  call: ApplicationCall
  replaying: boolean
  onClose: () => void
  onBack?: () => void
}): ReactElement {
  const { application, call } = props
  const canRequest = application.connection === 'ready' && !!application.identity &&
    application.identity.caller_id !== 'dev-open' && application.identity.grants.includes('edit') && !props.replaying
  const canDrive = canRequest && application.identity?.grants.includes('drive') === true
  const [status, setStatus] = useState<RosStatus | null>(null)
  const [options, setOptions] = useState<RosOptions | null>(null)
  const [draft, setDraft] = useState<RosDraft | null>(null)
  const [pending, setPending] = useState<RosAction | null>(null)
  const [note, setNote] = useState<{ text: string; error?: boolean } | null>(null)
  const [uncertain, setUncertain] = useState(false)
  const [startRoles, setStartRoles] = useState<RosRole[]>([])
  const [startConsent, setStartConsent] = useState<StartConsent | null>(null)
  const [confirmedIdle, setConfirmedIdle] = useState(false)
  const [confirmDisconnect, setConfirmDisconnect] = useState(false)
  const [tabChoice, setTabChoice] = useState<RosTab | null>(null)
  const requestState = useRef({ generation: 0, busy: false })
  const stream = application.messages.get(ROS_STATE_KEY)

  const request = useCallback((action: RosAction, body: Record<string, unknown> = {}): void => {
    if (requestState.current.busy) return
    const generation = ++requestState.current.generation
    requestState.current.busy = true
    setPending(action)
    setNote(null)
    call('ros/request', { action, ...body }, (result) => {
      if (generation !== requestState.current.generation || result.status === 'accepted') return
      requestState.current.busy = false
      setPending(null)
      const next = readRosStatus(result.result)
      if (next) setStatus((previous) => ({ ...next, discovery: next.discovery === undefined ? previous?.discovery : next.discovery }))
      if (result.status !== 'applied') {
        const unknown = result.status === 'timeout' || result.status === 'unknown'
        if (unknown) setUncertain(true)
        setNote({ error: true, text: ACTION[action] + ' · ' +
          (unknown ? '결과를 확인하지 못했습니다. 상태를 다시 확인해 주세요.' : result.detail || '요청이 거절되었습니다.') })
        return
      }
      const nextOptions = action === 'options' ? readRosOptions(result.result) : null
      if (!next || (action === 'options' && !nextOptions)) {
        setUncertain(true)
        setNote({ error: true, text: ACTION[action] + ' · 코어 응답 형식을 확인하지 못했습니다.' })
        return
      }
      if (nextOptions) setOptions(nextOptions)
      if (action === 'save') {
        setDraft(null)
        setStartRoles([])
      }
      setUncertain(false)
      if (action !== 'options' && action !== 'status') {
        setNote({ text: ACTION[action] + ' · ' + (result.detail || '요청을 처리했습니다.') })
      }
    })
  }, [call])

  useEffect(() => {
    setStatus(null)
    setOptions(null)
    setPending(null)
    setNote(null)
    setUncertain(false)
    setStartConsent(null)
    setStartRoles([])
    setConfirmDisconnect(false)
    if (canRequest) request('options')
    return () => {
      requestState.current.generation++
      requestState.current.busy = false
    }
  }, [canRequest, application.session, request])

  useEffect(() => {
    if (!canRequest || !stream) return
    const next = readRosConnectionState(stream.payload)
    if (next) setStatus((previous) => ({ ...next, config: previous?.config ?? null,
      config_revision: previous?.config_revision ?? null, discovery: previous?.discovery }))
  }, [canRequest, stream])

  const form = draft ?? rosDraft(status?.config ?? null, options)
  const control = form.gripper_control ?? defaultGripperControl()
  const config = rosConfig(form)
  const saved = sameRosConfig(config, status?.config ?? null)
  const idle = status?.phase === 'disconnected' || status?.phase === 'error'
  const canEdit = canRequest && !!options && idle && !pending && !uncertain
  const canUseSaved = canEdit && saved && !!status?.config_revision
  const canSaveControl = !(config?.gripper_control?.enabled || status?.config?.gripper_control?.enabled) || canDrive
  const distroInstalled = options?.distros.some((entry) => entry.id === form.distro && entry.available)
  const appOwned = status?.arm.ownership === 'app' || status?.gripper.ownership === 'app'
  const enabled = form.arm_driver !== 'disabled' || form.gripper_driver !== 'disabled'
  const discovery = status?.discovery
  const missingSources = missingRosStateSources(status)
  const startable = canDrive && !!options && saved && !!status?.config_revision && !!distroInstalled &&
    !pending && !uncertain && !appOwned && (idle || status?.phase === 'connected')
  const availableTargets = ROS_ROLES.flatMap((role) => {
    if (status?.[role].ownership === 'external') return []
    const target = rosDriverTarget(config, options, role)
    return target ? [target] : []
  })
  const targets = availableTargets.filter(({ role }) => startRoles.includes(role))
  const startAllowed = startable && targets.length > 0 && targets.length === startRoles.length
  const confirmedTarget = startable && startConsent && status?.config_revision === startConsent.revision &&
    startConsent.targets.every(({ role }) => availableTargets.some((target) => target.role === role))
  const canDisconnect = canDrive && !pending && !uncertain && (status?.phase === 'connected' || (status?.phase === 'error' && appOwned))
  const ports = options?.ports.filter((port) => isStableSerialPort(port.path)) ?? []
  const chooseWorkspace = window.desktop?.chooseRosWorkspace
  const edit = <K extends keyof RosDraft>(key: K, value: RosDraft[K]): void => {
    setDraft((previous) => ({ ...(previous ?? form), [key]: value }))
    setStartRoles([])
  }
  const selectArm = (driver: RosDraft['arm_driver']): void => {
    setDraft({ ...form, arm_driver: driver, arm_id: driver === 'custom' ? 'arm' : driver === 'nova2' ? 'nova2' : null,
      arm_topic: driver === 'custom' ? '/joint_states' : '/joint_states_robot', arm_launch: null })
    setStartRoles([])
  }
  const selectGripper = (driver: RosDraft['gripper_driver']): void => {
    setDraft({ ...form, gripper_driver: driver, gripper_id: driver === 'custom' ? 'gripper' : driver === 'ag95' ? 'ag95' : null,
      gripper_topic: driver === 'custom' ? '/gripper/joint_states' : '/gripper/state', gripper_launch: null,
      gripper_control: { ...control, enabled: driver === 'ag95' } })
    setStartRoles([])
  }
  const pickWorkspace = (): void => {
    void chooseWorkspace?.().then((path) => { if (path) edit('workspace', path) })
      .catch(() => setNote({ error: true, text: '작업공간 폴더를 선택하지 못했습니다.' }))
  }
  const connectionNotice = props.replaying ? '기록 재생 중에는 ROS 연결을 변경할 수 없습니다.' :
    application.connection !== 'ready' ? application.connectionDetail || 'PC 백엔드 연결을 기다리고 있습니다.' :
      !canRequest ? 'ROS 2 설정에는 편집 권한이 있는 PC 백엔드 연결이 필요합니다.' : null
  // Until the user picks a tab, a saved setup opens on 연결 (where checking, connecting and starting are) and a new one on 환경.
  const tab = tabChoice ?? (status?.config ? 'connection' : 'environment')
  // Pin that first tab once the status is known, so saving a new setup does not switch tabs on its own.
  useEffect(() => { if (status && tabChoice === null) setTabChoice(status.config ? 'connection' : 'environment') }, [status, tabChoice])
  const saveHint = !idle ? '' : !config ? '배포판, 도메인 ID와 고급 설정의 입력 형식을 확인하세요.' :
    !distroInstalled ? '선택한 ROS 배포판을 이 PC에서 찾지 못했습니다.' : saved ? '저장한 설정입니다.' : '연결하기 전에 설정을 저장하세요.'

  return <>
    <Dialog panelId="ros_settings" closeReason={() => pending && pending !== 'options' ? 'operation_pending' :
      draft && !saved ? 'unsaved_edits' : undefined} title="ROS 2 설정" subtitle="로봇팔과 그리퍼의 ROS 상태 출처를 선택합니다." wide className="ros-dialog" onClose={props.onClose} onBack={props.onBack}
      footer={<>
        <span role="status" className="muted">{pending ? ACTION[pending] + ' 중…' : saveHint}</span>
        <button type="button" className="btn" disabled={!canRequest || !!pending} onClick={() => request('options')}>새로고침</button>
        <button type="button" className="btn primary" disabled={!canEdit || !canSaveControl || !config || saved || !distroInstalled}
          onClick={() => { if (config) request('save', { config }) }}>설정 저장</button>
      </>}>
      {connectionNotice && <p className="notice" role="status">{connectionNotice}</p>}
      {note && (note.error ? <ErrorText>{note.text}</ErrorText> : <p className="muted" role="status">{note.text}</p>)}
      <div className="segmented" role="tablist" aria-label="ROS 2 설정 영역">
        {TABS.map(({ id, label }) => <button key={id} type="button" role="tab" aria-selected={tab === id} onClick={() => setTabChoice(id)}>{label}</button>)}
      </div>
      {tab === 'environment' && <section className="ros-section" role="tabpanel" aria-label="환경">
        <div className="ros-fields">
          <label className="field">배포판
            <select className="text-input" value={form.distro} disabled={!canEdit} onChange={(event) => edit('distro', event.target.value as RosDraft['distro'])}>
              <option value="">배포판 선택</option>
              {ROS_DISTROS.map((id) => {
                const available = options?.distros.some((entry) => entry.id === id && entry.available)
                return <option key={id} value={id} disabled={!available}>{id === 'humble' ? 'Humble' : 'Jazzy'}{options && !available ? ' · 설치 없음' : ''}</option>
              })}
            </select>
          </label>
          <label className="field">ROS 도메인 ID
            <input className="text-input" type="number" min={0} max={232} step={1} value={form.domain_id} disabled={!canEdit}
              onChange={(event) => edit('domain_id', event.target.value)} />
          </label>
          <div className="field ros-full-width">
            <span className="ros-note"><label htmlFor="ros-workspace">작업공간</label>
              <Hint text="별도 작업공간이 필요하면 이 PC에서 신뢰할 수 있는 폴더를 선택하세요." /></span>
            <div className="ros-inline">
              <input id="ros-workspace" className="text-input mono" placeholder="/home/…/ros_ws" maxLength={512} value={form.workspace}
                disabled={!canEdit} onChange={(event) => edit('workspace', event.target.value)} />
              {chooseWorkspace && <button type="button" className="btn" disabled={!canEdit} onClick={pickWorkspace}>폴더 선택</button>}
            </div>
          </div>
        </div>
        <details className="ros-advanced">
          <summary>고급 설정</summary>
          <div className="ros-fields">
            <label className="field">검색 범위
              <select className="text-input" value={form.discovery} disabled={!canEdit} onChange={(event) => edit('discovery', event.target.value as RosDraft['discovery'])}>
                {ROS_DISCOVERY.map((key) => <option key={key} value={key}>{DISCOVERY[key]}</option>)}
              </select>
            </label>
            <label className="field">RMW 구현
              <input className="text-input mono" value={form.rmw} placeholder="시스템 설정 사용" maxLength={128} disabled={!canEdit}
                onChange={(event) => edit('rmw', event.target.value)} />
            </label>
            {form.gripper_driver === 'ag95' && <>
              <SuggestedField id="ros-gripper-command" label="그리퍼 명령 토픽" value={control.topic} disabled={!canEdit}
                onChange={(value) => edit('gripper_control', { ...control, topic: value })} />
              <SuggestedField id="ros-gripper-control-id" label="제어 장치 ID" value={control.device_key} disabled={!canEdit}
                onChange={(value) => edit('gripper_control', { ...control, device_key: value })} />
              {([
                { key: 'min_position', label: '그리퍼 최소 위치 (장치 단위)', min: 0, max: 1000 },
                { key: 'max_position', label: '그리퍼 최대 위치 (장치 단위)', min: 0, max: 1000 },
                { key: 'min_force', label: '그리퍼 최소 힘 제한 (%)', min: 20, max: 100 },
                { key: 'max_force', label: '그리퍼 최대 힘 제한 (%)', min: 20, max: 100 }
              ] as const).map(({ key, label, min, max }) => <label className="field" key={key}>{label}
                <NumberInput className="text-input" min={min} max={max} step={1} value={control[key]}
                  disabled={!canEdit || !canDrive} onValue={(value) => edit('gripper_control', { ...control, [key]: value })} />
              </label>)}
              <small className="muted ros-full-width">현재 장비에 허용할 위치·힘 범위를 지정합니다. 연결 해제 후 저장하고 다시 연결하면 적용되며, 저장만으로 목표 명령을 보내지 않습니다.</small>
            </>}
          </div>
        </details>
      </section>}
      {tab === 'devices' && <section className="ros-section" role="tabpanel" aria-label="장비">
        <p className="muted ros-note">로봇팔과 그리퍼를 따로 고릅니다.
          <Hint text="환경 설정을 저장하고 연결 탭에서 환경 확인을 누르면 토픽과 실행 파일 후보가 표시됩니다." /></p>
        <div className="ros-fields">
          <div className="ros-role-config">
            <label className="field">로봇팔 드라이버
              <select className="text-input" value={form.arm_driver} disabled={!canEdit}
                onChange={(event) => selectArm(event.target.value as RosDraft['arm_driver'])}>
                {ARM_DRIVERS.map((driver) => <option key={driver} value={driver}>{DRIVER[driver]}</option>)}
              </select>
            </label>
            {form.arm_driver !== 'disabled' && <SuggestedField id="ros-arm-topic" label="로봇팔 관절 토픽" value={form.arm_topic}
              candidates={discovery?.arm_topics} disabled={!canEdit} onChange={(value) => edit('arm_topic', value)} />}
            {form.arm_driver === 'custom' && <>
              <label className="field">로봇팔 장치 ID
                <input className="text-input mono" value={form.arm_id ?? ''} placeholder="arm" maxLength={64} disabled={!canEdit}
                  onChange={(event) => edit('arm_id', event.target.value)} />
              </label>
              <LaunchEditor role="arm" launch={form.arm_launch} candidates={discovery?.launch_files ?? []} disabled={!canEdit} port=""
                onChange={(value) => edit('arm_launch', value)} />
            </>}
          </div>
          <div className="ros-role-config">
            <label className="field">그리퍼 드라이버
              <select className="text-input" value={form.gripper_driver} disabled={!canEdit}
                onChange={(event) => selectGripper(event.target.value as RosDraft['gripper_driver'])}>
                {GRIPPER_DRIVERS.map((driver) => <option key={driver} value={driver}>{DRIVER[driver]}</option>)}
              </select>
            </label>
            {form.gripper_driver === 'custom' && <>
              <SuggestedField id="ros-gripper-topic" label="그리퍼 관절 토픽" value={form.gripper_topic}
                candidates={discovery?.gripper_joint_topics} disabled={!canEdit} onChange={(value) => edit('gripper_topic', value)} />
              <label className="field">그리퍼 장치 ID
                <input className="text-input mono" value={form.gripper_id ?? ''} placeholder="gripper" maxLength={64} disabled={!canEdit}
                  onChange={(event) => edit('gripper_id', event.target.value)} />
              </label>
              <LaunchEditor role="gripper" launch={form.gripper_launch} candidates={discovery?.launch_files ?? []} disabled={!canEdit} port={form.gripper_port}
                onChange={(value) => edit('gripper_launch', value)} />
            </>}
            {form.gripper_driver === 'ag95' && <>
              <SuggestedField id="ros-gripper-topic" label="그리퍼 상태 토픽" value={form.gripper_topic}
                candidates={discovery?.gripper_topics} disabled={!canEdit} onChange={(value) => edit('gripper_topic', value)} />
              <SuggestedField id="ros-gripper-service" label="그리퍼 조회 서비스" value={form.gripper_service}
                candidates={discovery?.gripper_services} disabled={!canEdit} onChange={(value) => edit('gripper_service', value)} />
              <p className="muted">연결하면 운전 창의 수동 조작과 자동 보정이 자동으로 연동됩니다. 목표 전송이나 보정 시작을 눌렀을 때 명령을 보냅니다.</p>
            </>}
          </div>
        </div>
        {(form.arm_driver === 'custom' || form.gripper_driver === 'custom') &&
          <p className="muted ros-note">사용자 지정 장비는 관절 값 목록에 표시됩니다.
            <Hint text="사용자 지정 장비의 JointState는 관절 값 목록에 표시됩니다. 3D 자세 연동은 지원 프리셋에서 사용할 수 있습니다." /></p>}
        {!canSaveControl && <p className="muted">그리퍼 설정 저장에는 운전 권한이 필요합니다.</p>}
      </section>}
      {tab === 'connection' && <div className="ros-tab" role="tabpanel" aria-label="연결">
        <section className="ros-section" aria-label="연결 확인">
          <h3 className="ros-note">기존 드라이버에 연결
            <Hint text="이미 실행 중인 드라이버에 연결하면 선택한 장비의 상태를 받습니다." /></h3>
          <div className="ros-actions">
            <button type="button" className="btn" disabled={!canUseSaved} onClick={() => request('check', { config_revision: status?.config_revision })}>환경 확인</button>
            <button type="button" className="btn" disabled={!canUseSaved || !distroInstalled || !enabled}
              onClick={() => request('connect', { config_revision: status?.config_revision })}>기존 드라이버 연결</button>
            <button type="button" className="btn" disabled={!canDisconnect} onClick={() => {
              if (appOwned) setConfirmDisconnect(true)
              else request('disconnect')
            }}>연결 해제</button>
          </div>
          {status && <div className="ros-status" role="status">
            <StateChip tone={status.phase === 'connected' && !missingSources.length ? 'ok' : status.phase === 'error' ? 'alert' : idle ? 'muted' : 'warn'}
              text={missingSources.length ? '상태 출처 확인 필요' : PHASE[status.phase]} />
            {status.detail && <p>{status.detail}</p>}
            {missingSources.length > 0 && <p className="muted">설정한 {missingSources.map((role) => ROLE[role]).join('·')} 상태 출처를 찾지 못했습니다.</p>}
          </div>}
          <div className="ros-fields">
            <DeviceStatus title="로봇팔" status={status?.arm} disabled={(status?.config?.arm_driver ?? form.arm_driver) === 'disabled'}>
              {status?.arm.state === 'receiving' && status.config?.arm_driver === 'custom' && status.config.arm_id &&
                <RosJointFeedback application={application} source={'robot:' + status.config.arm_id} />}
            </DeviceStatus>
            <DeviceStatus title="그리퍼" status={status?.gripper} disabled={(status?.config?.gripper_driver ?? form.gripper_driver) === 'disabled'}>
              {status?.gripper.state === 'receiving' && status.config?.gripper_driver === 'custom' && status.config.gripper_id &&
                <RosJointFeedback application={application} source={'gripper:' + status.config.gripper_id} />}
            </DeviceStatus>
          </div>
        </section>
        <section className="ros-section ros-driver-start" id="ros-driver-start" aria-label="앱에서 드라이버 시작">
          <h3 className="ros-note">앱에서 드라이버 시작
            <Hint text="시작할 장비의 설정을 저장하고 아래에서 대상을 선택하세요. 시작하기 전에 확인 창에서 장비가 정지해 있는지 확인합니다." /></h3>
          <div className="ros-fields">
            {form.arm_driver === 'nova2' && <label className="field">로봇 IP
              <input className="text-input mono" value={form.robot_ip} placeholder="로봇 IPv4 주소" maxLength={15} disabled={!canEdit}
                onChange={(event) => edit('robot_ip', event.target.value)} />
            </label>}
            {(form.gripper_driver === 'ag95' || form.gripper_launch?.arguments.some((arg) => arg.value === '$SERIAL_PORT')) &&
              <label className="field">그리퍼 RS485 어댑터
              <select className="text-input mono" value={form.gripper_port} disabled={!canEdit}
                onChange={(event) => edit('gripper_port', event.target.value)}>
                <option value="">어댑터 선택</option>
                {form.gripper_port && !ports.some((port) => port.path === form.gripper_port) &&
                  <option value={form.gripper_port} disabled>{form.gripper_port} · 연결 안 됨</option>}
                {ports.map((port) => <option key={port.path} value={port.path}>{port.info ? port.info + ' · ' : ''}{port.path}</option>)}
              </select>
            </label>}
          </div>
          <div className="ros-start-roles">
            {ROS_ROLES.map((role) => {
              const driver = role === 'arm' ? form.arm_driver : form.gripper_driver
              const existing = status?.[role].ownership === 'external'
              const ready = availableTargets.some((target) => target.role === role)
              const hint = driver === 'disabled' ? '사용 안 함' : existing ? '기존 드라이버 감지됨' : ready ? DRIVER[driver] :
                driver === 'nova2' ? '로봇 IP 필요' : driver === 'ag95' ? '연결된 RS485 어댑터 필요' : '실행 파일 또는 어댑터 설정 필요'
              return <div key={role}>
                <label className="ros-check">
                  <input type="checkbox" checked={startRoles.includes(role)} disabled={!startable || (!ready && !startRoles.includes(role))}
                    onChange={(event) => setStartRoles((previous) => event.target.checked ? [...previous, role] : previous.filter((item) => item !== role))} />
                  {ROLE[role]} 시작
                </label>
                <small className="muted">{hint}</small>
              </div>
            })}
          </div>
          {appOwned && <p className="muted">다른 드라이버를 시작하기 전에 앱에서 시작한 연결을 해제하세요.</p>}
          {canRequest && !canDrive && <p className="muted">드라이버 시작과 연결 해제에는 운전 권한이 필요합니다.</p>}
          <button type="button" className="btn danger-outline" disabled={!startAllowed} onClick={() => {
            if (!status?.config_revision || !startAllowed) return
            setConfirmedIdle(false)
            setStartConsent({ revision: status.config_revision, targets })
          }}>선택한 드라이버 시작</button>
        </section>
      </div>}
    </Dialog>
    {startConsent && <Dialog panelId="confirm_ros_start" panelKind="confirmation" title="드라이버를 시작할까요?" className="confirm-dialog ros-start-confirm" onClose={() => setStartConsent(null)} footer={<>
      <button type="button" className="btn" onClick={() => setStartConsent(null)}>취소</button>
      <button type="button" className="btn danger-outline" disabled={!confirmedIdle || !confirmedTarget} onClick={() => {
        if (!confirmedIdle || !confirmedTarget) return
        request('start', { confirm: true, confirm_idle: true, config_revision: startConsent.revision, targets: startConsent.targets.map(({ role }) => role) })
        setStartConsent(null)
      }}>확인 후 시작</button>
    </>}>
      {startConsent.targets.map((target) => <div key={target.role} className="ros-driver-summary">
        <strong>{ROLE[target.role]} · {DRIVER[target.driver]}</strong>
        <p>패키지 <code>{target.package}</code></p>
        <p>실행 파일 <code>{target.entry}</code></p>
        {target.robotIp && <p>로봇 IP <code>{target.robotIp}</code></p>}
        {target.gripperPort && <p>그리퍼 어댑터 <code>{target.gripperPort}</code></p>}
        {Object.entries(target.arguments).map(([name, value]) => <p key={name}><code>{name} := {value}</code></p>)}
      </div>)}
      {startConsent.targets.some(({ driver }) => driver === 'ag95') &&
        <p className="error-text">AG-160-95 드라이버가 장치를 초기화하고 힘과 속도 설정을 씁니다. 초기화 중 그리퍼 팁이 움직일 수 있으니 주변과 파지 공간을 비우고 현장 절차에 따라 장비 상태를 확인하세요.</p>}
      {startConsent.targets.some(({ driver }) => driver === 'custom') &&
        <p className="error-text">실행 파일이 장비를 초기화하거나 움직일 수 있습니다. 장비와 인자를 확인하세요.</p>}
      <label className="ros-check"><input type="checkbox" checked={confirmedIdle} onChange={(event) => setConfirmedIdle(event.target.checked)} />
        선택한 장비가 정지해 있고 해당 드라이버가 실행 중이지 않음을 확인했습니다.
      </label>
      {!confirmedTarget && <ErrorText>저장 설정이나 연결 상태가 바뀌었습니다. 다시 확인하세요.</ErrorText>}
    </Dialog>}
    {confirmDisconnect && <ConfirmDialog panelId="confirm_ros_disconnect" title="ROS 연결을 해제할까요?" confirm="연결 해제"
      message="앱이 시작한 드라이버도 종료합니다. 장비가 실제로 정지했는지는 현장에서 확인하세요."
      onCancel={() => setConfirmDisconnect(false)} onConfirm={() => {
        if (canDisconnect) request('disconnect')
        setConfirmDisconnect(false)
      }} />}
  </>
}
