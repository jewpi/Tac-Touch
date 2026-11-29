import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type ReactElement } from 'react'
import { createPortal } from 'react-dom'
import type { GuiMcpOperationsTab } from '../../../../shared/mcpGui.mjs'
import type { ApplicationCall, ApplicationState } from '../../api/client'
import type { ApplicationMessage, Res } from '../../contracts/protocol'
import { initialScenarioSelection, isReturnHomeScenario, object, readScenarioList, readScenarioRuns, returnHomeJoints, scenarioRecoveryBody, scenarioStartBody, type ScenarioSpec, type ScenarioRun } from '../../contracts/scenarios'
import { correctionStartBody, slipThresholdSettings, type CorrectionPolicy } from '../../contracts/control'
import { controlRecoveryStartBody, readControlRecovery, type ControlRecovery } from '../../contracts/controlRecovery'
import { ConfirmDialog, Dialog, StateChip } from '../../shared/ui/Dialog'
import { NumberInput } from '../../shared/ui/NumberInput'
import { createScenarioListTracker, withSavedScenario } from '../../contracts/scenarioLibrary'
import { ScenarioLibraryEditor } from './ScenarioLibraryEditor'
import { ScenarioPicker } from './ScenarioPicker'
import { canStopScenario, OperationsRunControls } from './OperationsRunControls'
import { ScenarioRunStatus } from './ScenarioRunStatus'
import { ErrorText, errorText, FootNote, type Note } from '../../shared/ui/status'
import type { Tone } from '../../model/status'

const RECOVERY_DISPLAY: Record<Exclude<ControlRecovery['state'], 'idle'>, [Tone, string]> = {
  running: ['muted', '복구 진행 중'],
  succeeded: ['ok', '복구 완료'],
  failed: ['alert', '복구 실패'],
}
const INHIBITION_PENDING = '이전 명령 차단 확인 중 · 명령권 반환 대기'
const TABS: { id: GuiMcpOperationsTab; label: string }[] = [
  { id: 'scenario', label: '시나리오' }, { id: 'library', label: '시나리오 추가·편집' }, { id: 'gripper', label: '그리퍼·보정' }
]
const CONTEXT_LABEL: Record<string, string> = { live: 'ROS 2 실행', mock: '모의 실행', replay: '재생' }

interface GripperState {
  device_key: string; owner: string | null; generation: number; adapter: string; fault: string | null
  target: { position: number; force: number } | null; correction: Record<string, unknown> | null
  observed_position?: number | null
  inhibition_pending?: boolean
  publication?: { outcome: string } | null
  limits?: { min_position: number; max_position: number; min_force: number; max_force: number; verified?: boolean }
}
export function OperationsDialog(props: { application: ApplicationState; call: ApplicationCall; replaying: boolean; onClose: () => void
  placement: 'sidebar' | 'dialog'; width: number; onPlacement: (placement: 'sidebar' | 'dialog') => void
  tab?: GuiMcpOperationsTab; onTabChange?: (tab: GuiMcpOperationsTab) => void
  onScenarioStarted?: (runId: string, session: string) => void
  exhibitRunId?: string
  exhibitControls?: HTMLElement | null
}): ReactElement {
  const [localTab, setLocalTab] = useState<GuiMcpOperationsTab>('scenario')
  const tab = props.tab ?? localTab
  const tabsId = useId()
  const tabBar = useRef<HTMLDivElement>(null)
  const scenarioTab = useRef<HTMLButtonElement>(null)
  const scenarioEquipment = useRef<HTMLDetailsElement>(null)
  const recoveryEquipment = useRef<HTMLDetailsElement>(null)
  const selectTab = (next: GuiMcpOperationsTab): void => {
    if (props.tab === undefined) setLocalTab(next)
    props.onTabChange?.(next)
  }
  useLayoutEffect(() => {
    const body = tabBar.current?.closest('.dialog-body')
    if (body) body.scrollTop = 0
  }, [tab])
  const [devices, setDevices] = useState<Record<string, GripperState>>({})
  const [key, setKey] = useState('')
  const [position, setPosition] = useState(500)
  const [force, setForce] = useState(20)
  const [source, setSource] = useState('')
  const [maximum, setMaximum] = useState(16)
  const [correctionForce, setCorrectionForce] = useState(20)
  const [slipThreshold, setSlipThreshold] = useState(0.2)
  const [policy, setPolicy] = useState<CorrectionPolicy>('bounded_step')
  const [scenarios, setScenarios] = useState<ScenarioSpec[]>([])
  const [scenarioLists] = useState(createScenarioListTracker)
  const [scenario, setScenario] = useState('')
  const [runs, setRuns] = useState<ScenarioRun[]>([])
  const [pendingStops, setPendingStops] = useState<ReadonlySet<string>>(() => new Set())
  const stopRequests = useRef(new Set<string>())
  const controlMessages = useRef(new Map<string, ApplicationMessage>())
  const scenarioMessage = useRef<ApplicationMessage>()
  const controlRequestId = useRef(0)
  const runRequestId = useRef(0)
  const [argumentsInput, setArgumentsInput] = useState<Record<string, string>>({})
  const [assigned, setAssigned] = useState<Record<string, string>>({})
  const [context, setContext] = useState('mock')
  const [launcherAlive, setLauncherAlive] = useState(false)
  const [recovering, setRecovering] = useState<ScenarioRun | null>(null)
  const [equipmentRecovery, setEquipmentRecovery] = useState<ControlRecovery | null>(null)
  const [confirmEquipmentRecovery, setConfirmEquipmentRecovery] = useState(false)
  const [recoveryRobot, setRecoveryRobot] = useState('')
  const [recoveryGripper, setRecoveryGripper] = useState('')
  const [recoveryPending, setRecoveryPending] = useState(false)
  const [recoveryUncertain, setRecoveryUncertain] = useState(false)
  const recoveryCommand = useRef<string | null>(null)
  const [libraryState, setLibraryState] = useState({ busy: false, dirty: false })
  const [note, setNoteValue] = useState<Note>({ text: '조작창 표시는 참고용입니다. 실제 동작과 도착은 장비에서 확인하세요.' })
  const setNote = (next: Note | string): void => setNoteValue(typeof next === 'string' ? { text: next } : next)
  const ready = props.application.connection === 'ready'
  const actor = props.application.identity?.caller_id ?? 'dev-open'
  const mayDrive = !props.application.identity || props.application.identity.grants.includes('drive')
  const mayRecover = props.application.identity?.grants.includes('admin') === true
  const mayEdit = !props.application.identity || props.application.identity.grants.includes('edit')
  const usable = ready && !props.replaying && mayDrive
  const selected = scenarios.find((s) => s.scenario_id === scenario)
  const returningHome = isReturnHomeScenario(selected)
  const requiresHome = selected?.args?.require_home === true || argumentsInput.require_home === 'true'
  const startsFromCurrent = selected?.args?.start_from_current === true || argumentsInput.start_from_current === 'true'
  const assignedSources = selected?.required_roles.map((role) => assigned[role]?.trim() ?? '') ?? []
  const missingRoles = assignedSources.filter((device) => !device).length
  const deviceReadiness = missingRoles ? `미배정 역할 ${missingRoles}개 · 장비 상세에서 선택`
    : new Set(assignedSources).size < assignedSources.length ? '장비 출처 중복 · 장비 상세에서 확인'
      : assignedSources.length ? `장비 ${assignedSources.length}개 배정` : '필요한 장비 역할 없음'
  const missingArgument = selected && !selected.saved && Object.entries(selected.args_schema).some(([name, rule]) => rule.required && !argumentsInput[name])
  const scenarioGripper = assigned.gripper?.trim()
  const scenarioGripperState = scenarioGripper ? devices[scenarioGripper] ?? devices[scenarioGripper.replace(/^gripper:/, '')] : undefined
  const blockingRuns = runs.filter((run) => run.state === 'attention_required' && !run.recovered)
  const recentRun = runs.filter((run) => !canStopScenario(run) && run.state !== 'stopping').at(-1)
  const current = devices[key]
  const watchInhibition = ready && !!key && current?.inhibition_pending === true
  const activeThreshold = current?.correction?.slip_trigger_score
  useEffect(() => { if (typeof activeThreshold === 'number') setSlipThreshold(activeThreshold) }, [key, activeThreshold])
  const snapshot = [...props.application.messages.values()].find((message) => message.topic === 'app/state')?.payload
  const homeGrippers = Object.values(devices).filter((device) => device.adapter === snapshot?.mode).map((device) => device.device_key)
  const recoveryMessage = [...props.application.messages.values()].filter((message) => message.topic === 'control/recovery').at(-1)?.payload
  const recoveryBusy = recoveryPending || recoveryUncertain || equipmentRecovery?.state === 'running'
  const workspaceArms = object(snapshot?.workspace) && Array.isArray(snapshot.workspace.mechanisms)
    ? snapshot.workspace.mechanisms.filter(object).filter((item) => [item.model, item.modelId].some((model) =>
      typeof model === 'string' && model.replace(/\s+/g, '').toLowerCase() === 'nova2')) : []
  const uniqueArm = workspaceArms.length === 1 ? [workspaceArms[0].name, workspaceArms[0].id].find((value) =>
    typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value)) : undefined
  const suggestedRobot = assigned.robot || (uniqueArm ? `robot:${uniqueArm}` : '')
  useEffect(() => { setRecoveryRobot((previous) => previous || suggestedRobot) }, [suggestedRobot])
  useEffect(() => { setRecoveryGripper((previous) => previous || (key ? `gripper:${key}` : '')) }, [key])
  useEffect(() => {
    recoveryCommand.current = null; setEquipmentRecovery(null); setRecoveryPending(false); setRecoveryUncertain(false)
  }, [props.application.session])
  const sensorSources = Array.isArray(snapshot?.devices) ? snapshot.devices.filter(object).filter((device) => typeof device.device_key === 'string') : []
  const selectedSource = sensorSources.find((device) => `sensor:${device.device_key}` === source)
  const inputFormat = typeof selectedSource?.input_format === 'string' ? selectedSource.input_format : undefined
  const bindings = object(snapshot?.correction_inputs) ? snapshot.correction_inputs : null
  const assignedInput = bindings?.[source.slice(7)]
  const binding = object(assignedInput) ? assignedInput : null
  const bindingProblem = binding?.status === 'blocked' ? String(binding.detail ?? '센서 배정을 확인하세요')
    : binding?.status === 'assigned' && binding.gripper_id !== key ? '선택한 센서의 그리퍼 배정과 제어 대상이 다릅니다' : null
  const correctionProblem = !usable ? '연결·운전 권한을 확인하세요'
    : current?.owner !== actor ? '먼저 명령권 획득을 눌러주세요'
      : !source ? '보정에 사용할 센서 출처를 선택하세요'
        : !inputFormat || selectedSource?.state !== 'connected' ? '선택한 센서의 연결과 입력 형식을 확인하세요' : bindingProblem
  useEffect(() => { setPolicy(inputFormat === 'motion' ? 'hold_motion' : 'bounded_step') }, [inputFormat])
  const refreshRecovery = (): void => {
    props.call('control/recovery', { action: 'status' }, (response) => {
      if (response.status !== 'applied') return
      const next = readControlRecovery(response.result)
      if (!next) { setNote('장비 복구 상태 형식을 확인하지 못했습니다'); return }
      if (recoveryCommand.current && next.command_id !== recoveryCommand.current) return
      setEquipmentRecovery(next); setRecoveryUncertain(false)
      if (next.state !== 'running') { recoveryCommand.current = null; setRecoveryPending(false) }
    })
  }
  const refreshScenarios = (): void => {
    const request = scenarioLists.start()
    props.call('scenario/request', { action: 'list' }, (response) => {
      if (response.status !== 'applied' || !scenarioLists.accept(request)) return
      const list = readScenarioList(response.result)
      if (!list) { setNote({ text: '시나리오 목록 형식을 확인하지 못했습니다', error: true }); return }
      const visible = list.filter((entry) => entry.listed)
      setScenarios(visible)
      setScenario((previous) => visible.some((entry) => entry.scenario_id === previous) ? previous : '')
    })
  }
  const refreshControl = useCallback((deviceKey?: string, onComplete?: () => void): void => {
    const requestId = ++controlRequestId.current
    const previousMessages = new Map(controlMessages.current)
    let completed = false
    props.call('control/request', { action: 'status', ...(deviceKey ? { device_key: deviceKey } : {}) }, (response) => {
      if (completed || response.status === 'accepted') return
      completed = true
      onComplete?.()
      if (requestId !== controlRequestId.current) return
      if (response.status !== 'applied' || !object(response.result)) {
        if (!deviceKey) setNoteValue({ text: response.detail ?? '제어 상태를 확인하지 못했습니다', error: true })
        return
      }
      // A control-state notification that arrived after the request wins over its snapshot.
      const records = deviceKey ? { [deviceKey]: response.result } : response.result
      const changes = Object.entries(records).filter(([id, value]) => object(value) && value.device_key === id &&
        controlMessages.current.get(id) === previousMessages.get(id)) as [string, GripperState][]
      if (!changes.length) return
      setDevices((previous) => ({ ...previous, ...Object.fromEntries(changes) }))
      if (!deviceKey) setKey((previous) => previous || changes[0][0])
    })
  }, [props.call])
  const refresh = (): void => {
    refreshRecovery()
    refreshControl()
    refreshScenarios()
    const requestId = ++runRequestId.current
    const previousMessage = scenarioMessage.current
    props.call('scenario/request', { action: 'status' }, (response) => {
      if (response.status !== 'applied' || requestId !== runRequestId.current || scenarioMessage.current !== previousMessage) return
      const next = readScenarioRuns(response.result)
      if (next && object(response.result)) {
        setRuns(next)
        setLauncherAlive(response.result.launcher_alive === true)
      } else setNote({ text: '실행 상태 형식을 확인하지 못했습니다', error: true })
    })
  }
  useEffect(() => {
    ++controlRequestId.current
    ++runRequestId.current
    controlMessages.current.clear()
    scenarioMessage.current = undefined
    scenarioLists.invalidate()
    stopRequests.current.clear()
    setDevices({})
    setKey('')
    setRuns([])
    setLauncherAlive(false)
    setPendingStops((previous) => previous.size ? new Set<string>() : previous)
    if (ready) refresh()
  }, [ready, props.application.session])
  useEffect(() => {
    const changed: [string, GripperState][] = []
    let running: ApplicationMessage | undefined
    for (const message of props.application.messages.values()) {
      if (message.topic === 'control/state' && typeof message.payload.device_key === 'string') {
        const key = message.payload.device_key
        if (controlMessages.current.get(key) === message) continue
        controlMessages.current.set(key, message)
        changed.push([key, message.payload as unknown as GripperState])
      } else if (message.topic === 'scenario/state') running = message
    }
    if (changed.length) {
      setDevices((previous) => ({ ...previous, ...Object.fromEntries(changed) }))
      setKey((previous) => previous || changed[0][0])
    }
    // Unrelated Core notifications keep older messages in the Map. Do not reapply them.
    if (!running || running === scenarioMessage.current) return
    scenarioMessage.current = running
    const next = readScenarioRuns(running.payload)
    if (next && object(running.payload)) {
      setRuns(next)
      setLauncherAlive(running.payload.launcher_alive === true)
    }
  }, [props.application.messages])
  useEffect(() => {
    const recoveryState = readControlRecovery(recoveryMessage)
    if (recoveryCommand.current && recoveryState?.command_id !== recoveryCommand.current) return
    if (recoveryState) {
      setEquipmentRecovery(recoveryState); setRecoveryUncertain(false)
      if (recoveryState.state !== 'running' && recoveryState.command_id === recoveryCommand.current) {
        recoveryCommand.current = null; setRecoveryPending(false)
      }
    }
  }, [recoveryMessage])
  useEffect(() => {
    if (!usable || current?.owner !== actor) return
    const timer = setInterval(() => props.call('control/request', { action: 'renew', device_key: key, generation: current.generation, ttl_ms: 10000 }), 3000)
    return () => clearInterval(timer)
  }, [usable, current?.owner, current?.generation, key, actor, props.call])
  const command = (kind: string, body: Record<string, unknown>, onResult?: (result: Res) => void): void => props.call(kind, body, (r) => {
    onResult?.(r)
    if (r.status === 'accepted') { setNote(r.detail ?? '요청 처리 중 · 상태를 확인하세요'); refresh(); return }
    setNote({ text: r.detail ?? (r.status === 'applied' ? '요청 처리됨 · 실제 장비 반영은 별도 확인' : '요청 결과 미확인'), error: r.status !== 'applied' }); refresh()
  })
  const stopScenario = (run: ScenarioRun): void => {
    if (!usable || !canStopScenario(run) || stopRequests.current.has(run.run_id)) return
    stopRequests.current.add(run.run_id)
    setPendingStops(new Set(stopRequests.current))
    command('scenario/request', { action: 'stop', run_id: run.run_id }, (result) => {
      if (result.status === 'accepted' || result.status === 'applied') return
      if (stopRequests.current.delete(run.run_id)) setPendingStops(new Set(stopRequests.current))
    })
  }
  useEffect(() => {
    if (!stopRequests.current.size) return
    const stillPending = new Set(runs.filter(canStopScenario).map((run) => run.run_id).filter((id) => stopRequests.current.has(id)))
    if (stillPending.size === stopRequests.current.size) return
    stopRequests.current = stillPending
    setPendingStops(stillPending)
  }, [runs])
  useEffect(() => {
    if (!watchInhibition) return
    let watching = true
    let timer: ReturnType<typeof setTimeout>
    const schedule = (): void => {
      if (watching) timer = setTimeout(() => refreshControl(key, schedule), 250)
    }
    schedule()
    return () => { watching = false; clearTimeout(timer) }
  }, [watchInhibition, key, refreshControl])
  useEffect(() => {
    if (!ready || !recoveryBusy) return
    const timer = setInterval(refreshRecovery, 1000)
    return () => clearInterval(timer)
  }, [ready, recoveryBusy, props.call])
  const startEquipmentRecovery = (): void => {
    setConfirmEquipmentRecovery(false)
    if (!usable || recoveryBusy || recoveryCommand.current) return
    try {
      const commandId = crypto.randomUUID()
      const body = controlRecoveryStartBody({ robot: recoveryRobot, gripper: recoveryGripper }, true, commandId)
      recoveryCommand.current = commandId; setRecoveryPending(true); setRecoveryUncertain(false)
      setNote('암·그리퍼 복구를 요청했습니다. 진행 상태를 확인하세요.')
      props.call('control/recovery', body, (response) => {
        if (recoveryCommand.current && recoveryCommand.current !== commandId) return
        const next = readControlRecovery(response.result)
        if (next) setEquipmentRecovery(next)
        if (response.status === 'accepted') return
        recoveryCommand.current = null; setRecoveryPending(false)
        setRecoveryUncertain(response.status === 'timeout' || response.status === 'unknown')
        setNote(response.detail ?? (response.status === 'applied' ? '암·그리퍼 복구 완료 · 기존 동작은 재개하지 않습니다.' : '장비 복구 결과를 확인하세요.'))
        refresh()
      })
    } catch (error) {
      if (recoveryEquipment.current) recoveryEquipment.current.open = true
      setNote({ text: errorText(error, '복구할 장비를 확인하세요'), error: true })
    }
  }
  const runControls = <OperationsRunControls runs={props.exhibitRunId ? runs.filter((run) => run.run_id === props.exhibitRunId) : runs}
    usable={usable} pendingStops={pendingStops} onStop={stopScenario} />
  return <><Dialog panelId="operations" title="운전 · 시나리오" subtitle={props.replaying ? '재생 중에는 실물 운전을 요청할 수 없습니다' : '장비별 명령권과 보정·실행 상태를 확인합니다'} wide onClose={props.onClose}
    presentation={props.placement} width={props.width} className="operations-panel"
    suspended={!!props.exhibitRunId}
    headerActions={<button type="button" className="btn small operations-placement" onClick={() => props.onPlacement(props.placement === 'sidebar' ? 'dialog' : 'sidebar')}>
      {props.placement === 'sidebar' ? '창으로 열기' : '사이드 패널로 이동'}
    </button>}
    closeReason={() => libraryState.busy ? 'operation_pending' : libraryState.dirty ? 'unsaved_edits' : undefined}
    footer={<>
      {!props.exhibitRunId && runControls}
      <FootNote note={props.application.connectionDetail ? { text: props.application.connectionDetail } : note} />
    </>}>
    <div ref={tabBar} className="operations-tabbar">
      <div className="segmented operations-tabs" role="tablist" aria-label="운전 · 시나리오 영역">
        {TABS.map(({ id, label }) => <button key={id} ref={id === 'scenario' ? scenarioTab : undefined} type="button" role="tab"
          id={`${tabsId}-${id}`} aria-controls={`${tabsId}-${id}-panel`} aria-selected={tab === id} onClick={() => selectTab(id)}>{label}</button>)}
      </div>
    </div>
    <div role="tabpanel" id={`${tabsId}-scenario-panel`} aria-labelledby={`${tabsId}-scenario`} hidden={tab !== 'scenario'}>
      <div className="scenario-overview">
        <section className="scenario-start">
          {tab === 'scenario' && <ScenarioPicker key={props.placement} scenarios={scenarios} value={scenario}
            disabled={libraryState.busy || libraryState.dirty} onOpen={() => { if (ready) refreshScenarios() }}
            onChange={(id) => {
              const spec = scenarios.find((entry) => entry.scenario_id === id)
              const initial = initialScenarioSelection(spec, snapshot, key, homeGrippers)
              setScenario(id); setArgumentsInput({}); setAssigned(initial.devices); setContext(initial.context)
            }} />}
          {returningHome && <p className="muted">물체를 받침에 내려놓거나 제거하고 이동 경로를 비운 뒤 실행하세요. 그리퍼 위치 1000을 확인한 뒤 팔을 홈 관절값 {returnHomeJoints(selected?.args)}°로 이동합니다.</p>}
          <div className="operation-actions scenario-launch-actions">
            <button type="button" className="btn primary" disabled={!usable || !selected || !launcherAlive || libraryState.busy || libraryState.dirty} onClick={() => {
              if (!selected) return
              try {
                let awaitingStart = true
                command('scenario/request', scenarioStartBody(selected, argumentsInput, assigned, context,
                  source ? { source, policy, force: correctionForce, max_close_delta: maximum,
                    ...(policy === 'hold_motion' ? { settings: slipThresholdSettings(slipThreshold) } : {}) } : undefined),
                (result) => {
                  if (!awaitingStart || result.status === 'accepted') return
                  // A completion received after a timeout still updates the run list, but cannot take over the screen.
                  awaitingStart = false
                  if (result.status === 'applied' && object(result.result) && typeof result.result.run_id === 'string') {
                    props.onScenarioStarted?.(result.result.run_id, result.session)
                  }
                })
              }
              catch (error) {
                if (scenarioEquipment.current) scenarioEquipment.current.open = true
                setNote({ text: errorText(error, '실행 인자를 확인하세요'), error: true })
              }
            }}>실행</button>
            <button type="button" className="btn" disabled={!usable || recoveryBusy} onClick={() => setConfirmEquipmentRecovery(true)}>암·그리퍼 복구 / 리셋</button>
          </div>
          <p className="muted"><StateChip tone={launcherAlive ? 'ok' : 'muted'} text={launcherAlive ? '런처 연결됨' : '런처 연결 안 됨'} />{!mayDrive ? ' · 구동 권한 없음' : ''}</p>
          {selected ? <>
            <p className="muted">{CONTEXT_LABEL[context]} · {deviceReadiness}{missingArgument ? ' · 필수 인자 입력 필요' : ''}</p>
            {requiresHome && <p className="muted">팔을 초기 자세에 두고 그리퍼를 연 뒤 시작하세요. 초기 위치 복귀는 별도로 실행합니다.</p>}
            {startsFromCurrent && <p className="muted">팔의 정지와 그리퍼 개방을 확인한 뒤 현재 자세에서 시작합니다.</p>}
            {scenarioGripperState?.fault && <ErrorText>{scenarioGripperState.fault}</ErrorText>}
          </> : !scenarios.length && <p className="muted">등록된 시나리오가 없습니다.</p>}
          {recoveryPending && !equipmentRecovery && <p role="status">복구 요청 처리 중…</p>}
          {recoveryUncertain && <p role="status">복구 결과 미확인 · 상태를 다시 조회하고 있습니다. 중복 실행하지 마세요.</p>}
          {equipmentRecovery && equipmentRecovery.state !== 'idle' && <>
            <p role="status"><StateChip tone={RECOVERY_DISPLAY[equipmentRecovery.state][0]} text={RECOVERY_DISPLAY[equipmentRecovery.state][1]} /> {equipmentRecovery.phase} · {equipmentRecovery.detail}</p>
            {equipmentRecovery.error && <ErrorText>{equipmentRecovery.error}</ErrorText>}
          </>}
        </section>
        <section className="scenario-recent" aria-label="최근 실행 결과">
          <h3>최근 실행 결과</h3>
          {recentRun ? <div className="scenario-run"><ScenarioRunStatus run={recentRun} compact /></div> : <p className="muted">표시할 결과가 없습니다.</p>}
        </section>
        {blockingRuns.length > 0 && <section className="scenario-recent" aria-label="실행 확인 필요">
          <h3>실행 확인 필요</h3>
          {blockingRuns.map((run) => <div className="scenario-run" key={run.run_id}>
            {run !== recentRun && <ScenarioRunStatus run={run} compact />}
            <button className="btn small" disabled={!ready || props.replaying || !mayRecover || run.context !== 'mock'}
              title={!mayRecover ? '확인 대기 해제에는 관리자 권한이 필요합니다' : run.context !== 'mock' ? '실물 실행의 확인 대기 해제는 지원하지 않습니다' : '모의 장치 상태를 확인한 뒤 예약을 해제합니다'}
              onClick={() => setRecovering(run)}>모의 실행 확인 대기 해제</button>
          </div>)}
          <p className="muted">확인 대기 해제는 관리자 권한을 가진 모의 실행에만 제공됩니다. 실물 장치의 정지를 확인한 것으로 처리하지 않습니다.</p>
        </section>}
        {selected && <details className="scenario-disclosure" ref={scenarioEquipment}>
          <summary>장비 상세</summary>
          <div className="scenario-disclosure-content">
            <div className="product-form scenario-run-fields">
              <label>실행 문맥<select value={context} onChange={(e) => setContext(e.target.value)}>{selected.contexts.map((c) => <option key={c}>{c}</option>)}</select></label>
              {selected.required_roles.map((role) => <label key={role}>{role} 장비 출처<input value={assigned[role] ?? ''} placeholder={`${role}:장비이름`} onChange={(e) => setAssigned((old) => ({ ...old, [role]: e.target.value }))} /></label>)}
              {!selected.saved && !returningHome && Object.entries(selected.args_schema).map(([name, rule]) => <label key={name}>{name}{rule.required ? ' *' : ''}{rule.type === 'boolean'
                ? <select value={argumentsInput[name] ?? ''} onChange={(e) => setArgumentsInput((old) => ({ ...old, [name]: e.target.value }))}><option value="">기본값</option><option value="true">참</option><option value="false">거짓</option></select>
                : <input type={rule.type === 'string' ? 'text' : 'number'} step={rule.type === 'integer' ? 1 : 'any'} min={rule.min} max={rule.max} value={argumentsInput[name] ?? ''} onChange={(e) => setArgumentsInput((old) => ({ ...old, [name]: e.target.value }))} />}</label>)}
            </div>
            {!returningHome && <p className="muted">{selected.saved ? '저장된 파지·보정 설정을 사용합니다.' : '그리퍼·보정 탭의 센서·보정량·힘·임계값을 적용합니다. 센서 미선택 시 기구에 배정된 센서와 기본 보정을 사용합니다.'}</p>}
          </div>
        </details>}
        <details className="scenario-disclosure" ref={recoveryEquipment}>
          <summary>복구 입력칸</summary>
          <div className="scenario-disclosure-content">
            <div className="product-form scenario-run-fields">
              <label>로봇암 장비 출처<input value={recoveryRobot} placeholder="robot:arm0" disabled={recoveryBusy} onChange={(event) => setRecoveryRobot(event.target.value)} /></label>
              <label>그리퍼 장비 출처<input value={recoveryGripper} placeholder="gripper:gripper0" disabled={recoveryBusy} onChange={(event) => setRecoveryGripper(event.target.value)} /></label>
            </div>
            {equipmentRecovery && equipmentRecovery.state !== 'idle' && <p className="muted">실행한 작업: {equipmentRecovery.actions.join(' → ') || '없음'}{equipmentRecovery.robot_mode !== null ? ` · 관측 RobotMode: ${equipmentRecovery.robot_mode}` : ''}</p>}
          </div>
        </details>
        <details className="scenario-disclosure">
          <summary>이전 실행 이력</summary>
          <div className="scenario-disclosure-content">
            {runs.length ? [...runs].reverse().map((run) => <div className="scenario-run" key={run.run_id}><ScenarioRunStatus run={run} /></div>)
              : <p className="muted">표시할 실행 이력이 없습니다.</p>}
          </div>
        </details>
      </div>
    </div>
    <div role="tabpanel" id={`${tabsId}-library-panel`} aria-labelledby={`${tabsId}-library`} hidden={tab !== 'library'}>
      <ScenarioLibraryEditor call={props.call} ready={ready} canEdit={mayEdit} scenarios={scenarios}
        sensors={sensorSources.map((device) => `sensor:${String(device.device_key)}`)} onStateChange={setLibraryState} onNote={setNote}
        onRefresh={refreshScenarios}
        onSaved={(entry) => {
          scenarioLists.invalidate()
          setScenarios((previous) => withSavedScenario(previous, entry)); setScenario(entry.scenario_id)
          if (entry.scenario_id !== selected?.scenario_id) {
            const initial = initialScenarioSelection(entry, snapshot, key, homeGrippers)
            setArgumentsInput({}); setContext(initial.context); setAssigned(initial.devices)
          }
          selectTab('scenario')
          scenarioTab.current?.focus({ preventScroll: true })
          refreshScenarios()
        }}
        onDeleted={(id) => {
          scenarioLists.invalidate()
          setScenarios((previous) => previous.filter((entry) => entry.scenario_id !== id))
          if (scenario === id) {
            setScenario(''); setArgumentsInput({}); setAssigned({})
          }
          refreshScenarios()
        }} />
    </div>
    <div role="tabpanel" id={`${tabsId}-gripper-panel`} aria-labelledby={`${tabsId}-gripper`} hidden={tab !== 'gripper'}>
      <div className="operation-sections">
        <section><h3>그리퍼</h3><div className="product-form">
          <label>대상<select value={key} onChange={(e) => setKey(e.target.value)}><option value="">선택</option>{Object.keys(devices).map((id) => <option key={id}>{id}</option>)}</select></label>
          <label>목표 위치 (장치 단위)<NumberInput min={current?.limits?.min_position ?? 0} max={current?.limits?.max_position ?? 1000} value={position} onValue={setPosition} emptyValue={0} /></label>
          <label>힘 (%)<NumberInput min={current?.limits?.min_force ?? 0} max={current?.limits?.max_force ?? 100} value={force} onValue={setForce} emptyValue={0} /></label>
        </div><p className="muted">{current ? `연결: ${current.adapter} · 명령권: ${current.owner ?? '없음'}` : '연결된 제어 장치가 없습니다.'}</p>
        {current?.target && <p>마지막 요청 목표: {current.target.position} / 힘 {current.target.force}% · 도착 미확인</p>}
        {current?.publication && <p className="muted">명령 상태: {({ queued: '발행 대기', published: 'ROS 발행됨 · 실제 도달 별도 확인', rejected: '발행 거절', unconfirmed: '발행 확인 안 됨', inhibited: '이전 요청 차단' } as Record<string, string>)[current.publication.outcome] ?? current.publication.outcome}</p>}
        {typeof current?.observed_position === 'number' && <p>관측 위치: {current.observed_position} (장치 단위) <button className="btn small" onClick={() => setPosition(current.observed_position!)}>보정 기준 위치로 사용</button></p>}
        {current?.adapter === 'unconfigured' && <p className="muted">ROS 2 설정에서 AG95 드라이버를 선택하고 상태 수신을 확인하세요.</p>}
        {current?.fault && <ErrorText>{current.fault}</ErrorText>}
        <p className="operations-inhibition">
          <span aria-hidden="true">{INHIBITION_PENDING}</span>
          <span role="status">{current?.inhibition_pending ? INHIBITION_PENDING : ''}</span>
        </p>
        <div className="operation-actions">
          <button className="btn" disabled={!usable || !current || current.adapter === 'unconfigured' || !!current.owner} onClick={() => command('control/request', { action: 'claim', device_key: key, ttl_ms: 10000 })}>명령권 획득</button>
          <button className="btn" disabled={!usable || current?.owner !== actor} onClick={() => command('control/request', { action: 'move', device_key: key, generation: current?.generation, position, force, command_id: crypto.randomUUID() })}>목표 전송</button>
          <button className="btn" disabled={!usable || current?.owner !== actor} onClick={() => command('control/request', { action: 'release', device_key: key, generation: current?.generation })}>명령권 반환</button>
        </div></section>
        <section><h3>자동 보정</h3><div className="product-form"><label>센서 출처<select value={source} onChange={(e) => {
          setSource(e.target.value)
          const selected = sensorSources.find((device) => `sensor:${device.device_key}` === e.target.value)
          setPolicy(selected?.input_format === 'motion' ? 'hold_motion' : 'bounded_step')
        }}><option value="">선택</option>{sensorSources.map((device) => <option key={String(device.device_key)} value={`sensor:${device.device_key}`}>{`sensor:${device.device_key}`} · {String(device.input_format ?? '형식 미확인')}</option>)}</select></label>
          <label>보정 정책<select value={policy} onChange={(e) => setPolicy(e.target.value as CorrectionPolicy)}><option value="bounded_step" disabled={inputFormat === 'motion'}>bounded_step · 일반 CSV</option><option value="hold_motion" disabled={inputFormat !== 'motion'}>hold_motion · Motion</option></select></label>
          <label>최대 닫힘 보정량<NumberInput min={policy === 'hold_motion' ? 1 : 0} value={maximum} onValue={setMaximum} emptyValue={0} /></label>
          <label>보정 힘 제한 (%)<NumberInput min={current?.limits?.min_force ?? 0} max={current?.limits?.max_force ?? 100} value={correctionForce} onValue={setCorrectionForce} emptyValue={0} /></label>
          {policy === 'hold_motion' && <label>슬립 점수 임계값<NumberInput min={0} max={1} step={0.01} value={slipThreshold} onValue={setSlipThreshold} emptyValue={0} disabled={!!current?.correction} /></label>}</div>
          {policy === 'hold_motion' && <p className="muted">Motion 정책의 최소 위치는 50입니다. 최대 보정량은 시작 위치 − 50 이하로 설정합니다.</p>}
          {policy === 'hold_motion' && <p className="muted">임계값은 0 초과·1 미만이며 낮을수록 민감합니다. 보정 시작 시 적용하며 변경하려면 보정을 중지하세요.{typeof activeThreshold === 'number' ? ` 현재 적용: ${activeThreshold}` : ''}</p>}
          <p className="muted">현재 보정: {current?.correction ? '동작 중' : '중지'} · 시작 위치는 위 목표 위치, 힘은 보정 힘 제한을 사용합니다.</p>
          {binding?.status === 'assigned' && <p className="muted">센서 배정: {Array.isArray(binding.groups) ? binding.groups.join(', ') : source} → {String(binding.gripper_id ?? '미배정')}</p>}
          {correctionProblem && !current?.correction && <p className="muted">보정 준비: {correctionProblem}</p>}
          <div className="operation-actions"><button className="btn" disabled={!!correctionProblem} onClick={() => {
            if (!current) return
            try { command('control/correction', correctionStartBody({ deviceKey: key, generation: current.generation, source, inputFormat, policy, position, force: correctionForce, maximum, slipThreshold })) }
            catch (error) { setNote({ text: errorText(error, '보정 설정을 확인하세요'), error: true }) }
          }}>보정 시작</button>
          <button className="btn" disabled={!usable || !current?.correction || current.correction.return_owner !== actor} onClick={() => command('control/correction', { action: 'stop', device_key: key, generation: current?.generation })}>보정 중지</button></div>
        </section>
      </div>
    </div>
  </Dialog>
  {props.exhibitRunId && props.exhibitControls && createPortal(runControls, props.exhibitControls)}
  {!props.exhibitRunId && confirmEquipmentRecovery && <ConfirmDialog panelId="confirm_equipment_recovery" title="암·그리퍼 복구를 시작할까요?"
    subtitle={`${recoveryRobot || '로봇암 미선택'} · ${recoveryGripper || '그리퍼 미선택'}`}
    message="장비에 진행 중인 동작이 없고 주변이 안전한지 확인하세요. 상태에 따라 오류 해제·전원·활성화를 실행합니다. 기존 시나리오와 자동 보정은 재개하지 않으며 그리퍼를 열거나 초기화하지 않습니다."
    confirm="장비 유휴·주변 확인 · 복구 시작" onCancel={() => setConfirmEquipmentRecovery(false)} onConfirm={startEquipmentRecovery} />}
  {!props.exhibitRunId && recovering && <ConfirmDialog panelId="confirm_recover_scenario" title="모의 실행의 확인 대기를 해제할까요?" subtitle={recovering.run_id}
    message="모의 장치에 진행 중인 명령이 없음을 확인한 뒤 예약과 오류를 정리합니다. 실행은 재개하지 않으며, 실물 장치의 정지 확인에는 사용할 수 없습니다."
    confirm="모의 상태 확인 · 해제" onCancel={() => setRecovering(null)} onConfirm={() => {
      try { command('scenario/request', scenarioRecoveryBody(recovering, devices, true)); setRecovering(null) }
      catch (error) { setNote({ text: errorText(error, '최신 장치 상태를 확인하세요'), error: true }); setRecovering(null) }
    }} />}</>
}
