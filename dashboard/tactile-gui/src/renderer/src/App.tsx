import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState, type ReactElement } from 'react'
import { flushSync } from 'react-dom'
import { blocksGuiInteraction, createGuiPanels, GuiPanel, GuiPanelsContext } from './shared/ui/guiPanels'
import { ErrorText } from './shared/ui/status'
import { Dashboard, dashboardMiniMechanism } from './features/monitoring/Dashboard'
import { describeDashboard, editDashboard } from './features/monitoring/mcpDashboard'
import type { GuiMcpDashboardEdit } from '../../shared/mcpGui.mjs'
import { describeMcpSensorGroup, readLiveChartSeries, resolveMcpSensorGroup, snapshotMcpSensor } from './features/monitoring/mcpSensorView'
import { sensorDisplay } from './features/monitoring/deadband'
import { ChannelBuildDialog } from './features/devices/ChannelBuildDialog'
import { ChartTargetMenu } from './features/monitoring/ChartTargetMenu'
import { busyPorts, collectorSensorDependencies, detachSensor, DeviceDialog, DeviceSettingsDialog, forgetDisconnectedCollector, type DeviceTab } from './features/devices/DeviceDialog'
import { ExhibitView } from './features/monitoring/ExhibitView'
import { GripperCorrectionGraph } from './features/monitoring/GripperCorrectionGraph'
import { useGripperHistory } from './features/monitoring/useGripperHistory'
import { MechanismMenu, MyMechanismDialog, PresetDialog } from './features/mechanisms/MechanismDialogs'
import { McpGui } from './features/mechanisms/McpGui'
import type { CaptureWorkspaceAssembly, WorkspaceAssemblySnapshot } from './features/mechanisms/myMechanismSave'
import { describeWorkspaceMount, planMcpMechanismRemoval, planMyFeedbackAssignment, planWorkspaceMount, readMyPartSource } from './features/mechanisms/mcpWorkspace'
import { McpConnectionDialog } from './features/settings/McpConnectionDialog'
import { McpStatus } from './features/settings/McpStatus'
import { Ribbon, type Menu } from './app/shell/Ribbon'
import { FirmwareUploadDialog } from './features/installation/FirmwareUploadDialog'
import type { FirmwareView } from './features/installation/firmwareUpload'
import { planMySensorSlotFill, planSensorGroupChange, readSensorGroupChange, sensorGroupMechanismModel } from './features/installation/mcpSensorGroups'
import type { SensorMonitorRequest } from './features/monitoring/SensorOverlay'
import { SensorSettingsDialog } from './features/installation/SensorSettingsDialog'
import { SensorWizard } from './features/installation/SensorWizard'
import { Sidebar } from './app/shell/Sidebar'
import { FullscreenIcon, PanelIcon } from './icons'
import { useTheme } from './app/useTheme'
import { useExhibitFullscreen } from './app/useExhibitFullscreen'
import { useScenarioExhibit } from './app/useScenarioExhibit'
import { describeSensor, isLive, type View } from './model/status'
import { appReducer, codeName, initialState, lastSensorNumber, myPreset, nameProblem, nextMechanismId, PRESETS, takenLinks, toView, visualOf, type Mount, type SensorGroup } from './state/app'
import type { PortInfo } from './contracts/protocol'
import { STREAMING_PORTS } from './core/mockCore'
import { rawVector } from './core/sensorMessage'
import { loadAssets } from './viewer/assets'
import { getMechanismOrientation, setMechanismOrientation } from './viewer/displayOrientation'
import { resolveMyFeedbackParts } from './viewer/myFeedbackParts'
import { FeedbackContext, type FeedbackContextValue } from './features/mechanisms/FeedbackContext'
import { feedbackForSource, feedbackSources } from './state/feedback'
import { useApplication } from './app/useApplication'
import { snapshotProblem, workspaceOf } from './app/snapshot'
import { createWorkspaceSync } from './app/workspaceSync'
import { pendingBoardDisplayLayout } from './state/boardDisplayLayout'
import { applicationNotice } from './app/notifications'
import { controlDeviceKeys, deviceFaults } from './app/deviceStatus'
import { ProfilesDialog } from './features/profiles/ProfilesDialog'
import { isInstallation } from './contracts/products'
import { installedSensorInputFormat } from '../../shared/sensorInputFormat.mjs'
import { isProfile } from './features/profiles/model'
import { useRecordings } from './features/recordings/useRecordings'
import { useTooltips } from './shared/ui/tooltip'
import { RecordingsDialog } from './features/recordings/RecordingsDialog'
import { OperationsDialog } from './features/control/OperationsDialog'
import { OperationsDivider } from './features/control/OperationsDivider'
import { useOperationsPanel } from './features/control/useOperationsPanel'
import { AppSettingsDialog } from './features/settings/AppSettingsDialog'
import { RosSettingsDialog } from './features/ros/RosSettingsDialog'
import { addPanel, addPanels, defaultLayout, leaves, setGridMode, withAddCell, type Layout, type PanelKind } from './state/layout'
import { chartTargets, entityTab, entityTabIds, layoutGroups, moveTab, NONE, recordingMotionTab, refreshTabLayouts, seedReplayTabs, showsDashboard, tabGroups, tabId, tabLayout, tabLayoutKey, type ChartTarget, type Tab, type TabKind } from './state/tabs'
import type { GuiMcpCommand, GuiMcpContext, GuiMcpSensorGroupCommand, GuiMcpSensorSampleView, GuiMcpSensorSelector, GuiMcpSensorSnapshotSelector, GuiMcpWorkspaceMountCommand } from '../../shared/mcpGui.mjs'
import { GuiMcpError, guiMcpErrorInfo } from '../../shared/mcpGuiError.mjs'

// three.js and the model files load only when 센서 부착 opens.
const AttachDialog = lazy(() => import('./features/installation/AttachDialog').then((m) => ({ default: m.AttachDialog })))

const MENUS: { id: Menu; label: string }[] = [
  { id: 'connect', label: '연결' },
  { id: 'chart', label: '차트' },
  { id: 'settings', label: '설정' }
]

type Open = 'mechanism-menu' | 'mechanism-settings' | 'preset' | 'my' | 'device' | 'device-settings' | 'firmware-upload' | 'sensor-settings' | 'channel-build' | 'profiles' | 'app-settings' | 'mcp-settings' | 'ros-settings' | null
type RosBack = 'device' | 'device-settings' | 'mechanism-settings' | null

// Sidebar width limits (px) for the drag handle on its right edge.
const SIDEBAR_MIN = 180
const SIDEBAR_MAX = 480
const FOLD_PAST = 60
const FOLD_MS = 180 // matches .sidebar.folding transition
const clampSidebar = (width: number): number => Math.round(Math.min(SIDEBAR_MAX, Math.max(SIDEBAR_MIN, width)))

const clock = (): string => new Date().toTimeString().slice(0, 8) // HH:MM:SS, local time
const mockSensorTimeout = '모의 센서의 수신과 모니터 표시를 제한 시간 내에 확인하지 못했습니다.'

export function App(): ReactElement {
  useTooltips()
  const [guiPanels] = useState(createGuiPanels)
  const [state, dispatch] = useReducer(appReducer, initialState)
  const currentState = useRef(state)
  currentState.current = state
  const [menu, setMenu] = useState<Menu>('connect')
  const [theme, setTheme] = useTheme()
  const [deadband, setDeadband] = useState(0)
  const currentDeadband = useRef(deadband)
  currentDeadband.current = deadband
  const [ribbonOpen, setRibbonOpen] = useState(true)
  const [sidebarOpen, setSidebarOpen] = useState(true)
  const [sidebarWidth, setSidebarWidth] = useState(240)
  const operations = useOperationsPanel(sidebarOpen ? sidebarWidth : 0)
  const [folding, setFolding] = useState(false)
  const [miniOpen, setMiniOpen] = useState(false)
  const [liveTab, setLiveTab] = useState<string>(NONE)
  const [liveTabs, setLiveTabs] = useState<Tab[]>([])
  const [replayTab, setReplayTab] = useState<string>(NONE)
  const [replayTabs, setReplayTabs] = useState<Tab[]>([])
  const [modelRevisions, setModelRevisions] = useState<Record<string, number>>({})
  const currentModelRevisions = useRef(modelRevisions)
  currentModelRevisions.current = modelRevisions
  const [modelRenderRequest, setModelRenderRequest] = useState<{ mechanismId: string; onRender: (ready: boolean) => void } | null>(null)
  const [assemblyCapture, setAssemblyCapture] = useState<{ mechanismId: string; capture: CaptureWorkspaceAssembly } | null>(null)
  const cancelModelRender = useRef<(() => void) | null>(null)
  useEffect(() => () => cancelModelRender.current?.(), [])
  const [sensorMonitorRequest, setSensorMonitorRequest] = useState<(SensorMonitorRequest & { mechanismId: string }) | null>(null)
  const cancelSensorMonitor = useRef<(() => void) | null>(null)
  useEffect(() => () => cancelSensorMonitor.current?.(), [])
  const [open, setOpen] = useState<Open>(null)
  const [rosBack, setRosBack] = useState<RosBack>(null)
  const [deviceTab, setDeviceTab] = useState<DeviceTab>('collector')
  // 장치 연결: a board whose progress to show; 장치 설정: the device picked first.
  const [deviceBoard, setDeviceBoard] = useState<string | null>(null)
  const [deviceFirmwareView, setDeviceFirmwareView] = useState<FirmwareView>()
  const [deviceSetting, setDeviceSetting] = useState<string | undefined>()
  const [profileBoard, setProfileBoard] = useState<string | undefined>()
  const [sensorSetting, setSensorSetting] = useState<string | undefined>()
  const [buildBoard, setBuildBoard] = useState('')
  const [wizard, setWizard] = useState(false)
  // Board the wizard starts with when opened from 장치 설정.
  const [wizardBoard, setWizardBoard] = useState<string | undefined>()
  // 센서 부착: the dropped sensor and the mechanism it was dropped on.
  // 장치 설정 opened from 장치 연결 (port gear): the tab its ‹ returns to.
  const [settingsBack, setSettingsBack] = useState<DeviceTab | null>(null)
  const [attach, setAttach] = useState<{ groupId: string; mechanismId: string; chosen?: boolean; at?: { link: string; face: string }; onModelReady?: (ready: boolean) => void } | null>(null)
  const startAttach = (groupId: string, mechanismId: string, at?: { link: string; face: string }, chosen = false): void => {
    if (recordings.replaying) return
    const group = state.groups.find((g) => g.id === groupId)
    if (group?.product) { setProfileBoard(group.board); setOpen('profiles'); return }
    setAttach({ groupId, mechanismId, at, chosen })
  }
  // Sidebar selection; null or a removed id falls back to the most recently added mechanism.
  const [liveSelectedId, setLiveSelectedId] = useState<string | null>(null)
  const [replaySelectedId, setReplaySelectedId] = useState<string | null>(null)
  // 전시 모드: the selected mechanism on one screen, without tabs, sidebar or ribbon.
  const fullscreen = useExhibitFullscreen()
  const exhibit = fullscreen.active
  const changeFullscreen = fullscreen.change
  const [scenarioExhibitControls, setScenarioExhibitControls] = useState<HTMLDivElement | null>(null)

  const workspaceSync = useRef(createWorkspaceSync(JSON.stringify(workspaceOf(initialState))))
  const [workspaceNote, setWorkspaceNote] = useState('')
  const mcpWorkspaceSaves = useRef(new Set<(workspace: string, verified: boolean) => void>())
  const [serviceNotice, setServiceNotice] = useState<string | null>(null)
  const fullscreenError = useCallback((error: unknown): void => setServiceNotice(guiMcpErrorInfo(error).message), [])
  const { client, call, state: application } = useApplication({
    onSessionChange: () => { workspaceSync.current.disconnected(); dispatch({ type: 'runtime/disconnected' }) },
    onConnectionChange: (connection, session) => { dispatch({ type: 'feedback/transport', state: connection, session }); if (connection !== 'ready') { workspaceSync.current.disconnected(); dispatch({ type: 'runtime/disconnected' }) } },
    onSensorMessage: (msg, mock) => dispatch({ type: 'core', msg, at: clock(), atMs: performance.now(), mock }),
    onMessage: (msg) => {
      if (msg.topic === 'robot/state' || msg.topic === 'gripper/state') dispatch({ type: 'feedback/message', message: msg, atMs: performance.now() })
      const notice = applicationNotice(msg)
      if (notice) setServiceNotice(notice)
      if (msg.topic !== 'app/state') return
      const problem = snapshotProblem(msg.payload)
      if (problem) { setWorkspaceNote(problem); return }
      const workspaceBaseline = workspaceSync.current.snapshot(JSON.stringify(msg.payload.workspace))
      dispatch({ type: 'runtime/snapshot', payload: msg.payload, hydrateWorkspace: workspaceBaseline !== undefined, workspaceBaseline })
    }
  })
  const gripperHistory = useGripperHistory(client)
  const runtime = [...application.messages.values()].find((m) => m.topic === 'app/state')?.payload
  const profiles = Array.isArray(runtime?.profiles) ? runtime.profiles.filter(isProfile) : []
  const installations = Array.isArray(runtime?.installations) ? runtime.installations.filter(isInstallation) : []
  const ready = application.connection === 'ready'
  // 앱 설정 › 기록 저장: the folder the core writes recordings to (set by --data-dir when it starts).
  const recordingDir = typeof runtime?.recording_dir === 'string' && runtime.recording_dir ? runtime.recording_dir : null
  const recordingDirProblem = !runtime ? '코어에 연결되면 표시합니다'
    : !recordingDir ? client?.mock ? '모의 모드에서는 기록을 메모리에만 둡니다' : '코어가 기록 폴더를 알려 주지 않았습니다'
    : !window.desktop?.openFolder ? '데스크톱 앱에서만 열 수 있습니다'
    : null
  // 앱 설정 › 기록 저장 › 폴더 열기: resolves to '' when opened, otherwise the reason to show.
  const openRecordingFolder = (): Promise<string> =>
    recordingDir && window.desktop?.openFolder
      ? window.desktop.openFolder(recordingDir).then((reason) => (reason ? `기록 폴더를 열지 못했습니다: ${reason}` : ''), () => '기록 폴더를 열지 못했습니다')
      : Promise.resolve(recordingDirProblem ?? '')
  const faults = deviceFaults(application.messages.values())
  const controlKeys = controlDeviceKeys(application.messages.values())
  // 리셋: asks the backend to clear each control device's error state. Only mock devices are reset there; a live one is
  // refused and the reason shown, and no device command is sent from here.
  const resetDevices =
    ready && controlKeys.length
      ? () => {
          if (recordings.replaying) return setServiceNotice('기록 재생 중에는 리셋할 수 없습니다')
          for (const key of controlKeys)
            call('control/request', { action: 'reset', device_key: key }, (r) => {
              if (r.status === 'accepted') return
              setServiceNotice(r.status === 'applied' ? `${key} 리셋됨 (모의 장치 상태만 초기화, 실물 동작 아님)` : `${key} 리셋 실패: ${r.detail ?? '응답 없음'}`)
            })
        }
      : undefined
  const backendStatus = client?.mock ? '모의 모드'
    : !ready ? (application.connection === 'open' ? '상태 동기화 중' : '연결 끊김')
    : runtime?.mode === 'mock' ? '모의 입력'
    : runtime?.mode === 'replay' ? '재생 입력' : null
  const recordings = useRecordings(state, application, call, client)
  const { shown, log } = recordings
  const shownRef = useRef(shown)
  shownRef.current = shown
  const { replaying } = recordings
  const tab = replaying ? replayTab : liveTab
  const tabs = replaying ? replayTabs : liveTabs
  const setTab = replaying ? setReplayTab : setLiveTab
  const setTabs = replaying ? setReplayTabs : setLiveTabs
  const selectedId = replaying ? replaySelectedId : liveSelectedId
  const setSelectedId = replaying ? setReplaySelectedId : setLiveSelectedId
  const displayed = useMemo(() => sensorDisplay(shown, deadband), [shown, deadband])
  useEffect(() => {
    const timer = setInterval(() => dispatch({ type: 'feedback/tick', atMs: performance.now() }), 250)
    return () => clearInterval(timer)
  }, [])
  const workspace = JSON.stringify(workspaceOf(state))
  const workspaceReady = workspaceSync.current.hydrated
  useEffect(() => {
    if (!ready || !workspaceSync.current.needsSave(workspace)) return
    const timer = setTimeout(() => {
      const saved = workspaceSync.current.beginSave(workspace)
      call('app/workspace', { action: 'save', workspace: JSON.parse(workspace) }, (res) => {
        if (res.status === 'accepted') return
        const verified = res.status === 'applied' && JSON.stringify(res.result) === workspace
        const applied = verified && saved()
        for (const settle of mcpWorkspaceSaves.current) settle(workspace, applied)
        if (applied) setWorkspaceNote('')
        else if (!verified) setWorkspaceNote(res.detail || '작업 구성 저장 결과를 확인하지 못했습니다')
      })
    }, 400)
    return () => clearTimeout(timer)
  }, [workspace, workspaceReady, ready, call])

  const requireWorkspace = (expiresAt: number): void => {
    if (!ready || !workspaceSync.current.hydrated) throw new GuiMcpError('GUI_NOT_READY', '작업 공간 동기화가 준비되지 않았습니다.')
    if (Date.now() >= expiresAt) throw new GuiMcpError('OUTCOME_UNKNOWN', '작업 공간 변경 요청 시간이 지났습니다.')
  }

  const confirmWorkspaceSave = async (expiresAt: number): Promise<'saved' | 'unconfirmed'> => {
    const changedWorkspace = JSON.stringify(workspaceOf(currentState.current))
    return workspaceSync.current.hasSaved(changedWorkspace) ? 'saved' : new Promise<'saved' | 'unconfirmed'>((resolve) => {
      const finish = (verified: boolean): void => {
        clearTimeout(timer)
        mcpWorkspaceSaves.current.delete(settle)
        resolve(verified ? 'saved' : 'unconfirmed')
      }
      const settle = (reportedWorkspace: string, verified: boolean): void => {
        if (reportedWorkspace === changedWorkspace) finish(verified)
      }
      const timer = setTimeout(() => finish(false), Math.max(0, expiresAt - Date.now() - 300))
      mcpWorkspaceSaves.current.add(settle)
    })
  }

  const assignMechanismFeedback = async (
    command: Extract<GuiMcpCommand, { kind: 'assign_mechanism_feedback' }>,
    expiresAt: number,
    ensureCurrent: () => void
  ) => {
    requireWorkspace(expiresAt)
    const { mechanismId, partId } = command
    const target = currentState.current.mechanisms.find((item) => item.id === mechanismId)
    if (!target) throw new GuiMcpError('MODEL_NOT_FOUND', '작업 공간에서 지정한 기구를 찾을 수 없습니다.')
    const modelId = visualOf(target)
    if (modelId?.startsWith('my:')) {
      if (!partId) throw new GuiMcpError('TARGET_REQUIRED', 'MY 기구의 부품 ID를 get_mechanism_model에서 확인하세요.')
      if (!window.desktop) throw new GuiMcpError('GUI_NOT_READY', '앱에서만 저장된 MY 기구를 확인할 수 있습니다.')
      const revision = currentModelRevisions.current[modelId]
      const session = client?.getState().session
      const details = await window.desktop.readMyMechanismDetails(modelId.slice(3)).catch((error: unknown) => {
        if (String(error).includes('MY_BUSY')) throw new GuiMcpError('GUI_BUSY', '이 MY 기구를 저장 중입니다. 잠시 뒤 다시 확인하세요.')
        throw new GuiMcpError('MODEL_NOT_FOUND', '저장된 MY 기구 파일을 읽을 수 없습니다.')
      })
      ensureCurrent()
      requireWorkspace(expiresAt)
      const connection = client?.getState()
      if (connection?.connection !== 'ready') throw new GuiMcpError('GUI_NOT_READY', '작업 공간 동기화가 준비되지 않았습니다.')
      if (currentModelRevisions.current[modelId] !== revision || connection.session !== session) {
        throw new GuiMcpError('GUI_BUSY', '기구 또는 백엔드가 변경됐습니다. get_gui_context로 다시 확인하세요.')
      }
      const parts = resolveMyFeedbackParts(details.urdf, details.feedbackParts)
      const { action, part } = planMyFeedbackAssignment(currentState.current, command, { modelId, parts })
      flushSync(() => dispatch(action))
      const updated = currentState.current.mechanisms.find((item) => item.id === mechanismId)
      const { source } = action
      if (!updated || readMyPartSource(updated, partId) !== source) {
        throw new GuiMcpError('OUTCOME_UNKNOWN', '부품의 수신원 적용 결과를 확인하지 못했습니다. get_gui_context로 다시 확인하세요.')
      }
      const feedbackStatus = source === null ? 'manual' : feedbackForSource(currentState.current, part.model, source).status
      return { status: 'assigned', mechanismId, partId, mode: source === null ? 'manual' : 'source', source,
        feedbackStatus, affectsDeviceControl: false, persistence: await confirmWorkspaceSave(expiresAt) }
    }

    if (partId !== undefined || (modelId !== 'nova2' && modelId !== 'ag95')) {
      throw new GuiMcpError('INVALID_ARGUMENTS', '피드백을 지원하는 프리셋을 지정하고 부품 ID는 생략하세요.')
    }
    const mode = command.mode ?? 'source'
    const source = mode === 'manual' ? null : command.source
    if (typeof source === 'string' && !feedbackSources(currentState.current, target).some((item) => item.id === source)) {
      throw new GuiMcpError('INVALID_ARGUMENTS', '이 기구에 호환되는 관측 출처를 지정하세요.')
    }
    if (target.feedbackSource !== source) flushSync(() => dispatch({ type: 'mechanism/feedback', id: mechanismId, source }))
    return { status: 'assigned', mechanismId, mode, source, affectsDeviceControl: false, persistence: await confirmWorkspaceSave(expiresAt) }
  }

  const changeSensorGroup = async (command: GuiMcpSensorGroupCommand, expiresAt: number, verifiedModel?: string) => {
    requireWorkspace(expiresAt)
    const installedBoards = new Set(installations.map(({ device_key }) => device_key))
    const change = planSensorGroupChange(currentState.current, installedBoards, command, verifiedModel)
    flushSync(() => { for (const action of change.actions) dispatch(action) })
    const group = readSensorGroupChange(currentState.current, change)
    return { status: group ? 'sensor_group_applied' : 'sensor_group_removed', groupId: change.groupId, group,
      persistence: await confirmWorkspaceSave(expiresAt) }
  }

  const renameSensorBoard = (boardKey: string, name: string) => {
    const collectors = currentState.current.collectors
    const board = collectors.find(({ key }) => key === boardKey)
    if (!board) throw new GuiMcpError('TARGET_REQUIRED', '현재 작업 공간의 수집 보드 키를 지정하세요.')
    const problem = nameProblem(name, collectors.filter(({ key }) => key !== boardKey).map((item) => item.name))
    if (problem) throw new GuiMcpError('INVALID_ARGUMENTS', problem)
    if (board.name !== name) flushSync(() => dispatch({ type: 'collector/rename', key: boardKey, name }))
    if (currentState.current.collectors.find(({ key }) => key === boardKey)?.name !== name) {
      throw new GuiMcpError('OUTCOME_UNKNOWN', '수집 보드의 표시 이름을 확인하지 못했습니다.')
    }
    return { status: 'board_renamed', boardKey, name, scope: 'session' }
  }

  const removeSensorBoard = async (boardKey: string, expiresAt: number) => {
    requireWorkspace(expiresAt)
    const current = currentState.current
    const collector = current.collectors.find(({ key }) => key === boardKey)
    if (!collector) throw new GuiMcpError('TARGET_REQUIRED', '현재 작업 공간의 수집 보드 키를 지정하세요.')
    // The board's sensors go with it, and so do their attachments to mechanisms (as 제거 in 장치 설정 does).
    const { removed, attached, product } = collectorSensorDependencies(current.groups, boardKey)
    if (product.length) throw new GuiMcpError('INVALID_ARGUMENTS', `제품 프로필이 적용된 보드입니다(${product.join(', ')}). 제품 설치 설정에서 변경하세요.`)
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new GuiMcpError('OUTCOME_UNKNOWN', '보드 제거 결과를 확인하지 못했습니다. get_app_state로 확인하세요.')),
        Math.max(0, expiresAt - Date.now() - 300))
      forgetDisconnectedCollector(boardKey, call, (action) => flushSync(() => dispatch(action)), (res) => {
        clearTimeout(timer)
        if (res.status === 'applied') resolve()
        else if (res.detail === 'Disconnect the collector before removing it') {
          reject(new GuiMcpError('INVALID_ARGUMENTS', '먼저 disconnect_sensor로 보드 연결을 끊으세요.'))
        } else reject(new GuiMcpError('COMMAND_FAILED', res.detail ?? '수집 보드 제거가 거절되었습니다.'))
      })
    })
    const after = currentState.current
    if (after.collectors.some(({ key }) => key === boardKey) || after.groups.some(({ board }) => board === boardKey)) {
      throw new GuiMcpError('OUTCOME_UNKNOWN', '제거 후 보드나 센서 연결이 남았습니다. 작업 공간과 get_app_state를 확인하세요.')
    }
    return { status: 'board_removed', boardKey, removedSensorGroupIds: removed, detachedSensorGroupIds: attached, persistence: await confirmWorkspaceSave(expiresAt) }
  }

  const openSensorPlacement = (groupId: string, mechanismId: string, expiresAt: number) => {
    const current = currentState.current
    const group = current.groups.find(({ id }) => id === groupId)
    if (!group || group.product) throw new GuiMcpError('INVALID_ARGUMENTS', '작업 공간의 수동 센서 그룹을 지정하세요.')
    sensorGroupMechanismModel(current, mechanismId)
    return new Promise((resolve, reject) => {
      let completed = false
      const finish = (loaded: boolean): void => {
        if (completed) return
        completed = true
        clearTimeout(timer)
        if (!loaded || Date.now() >= expiresAt) {
          setAttach((active) => active?.onModelReady === finish ? null : active)
          reject(new GuiMcpError('GUI_NOT_READY', '센서 부착 모델의 표시를 확인하지 못했습니다.'))
          return
        }
        resolve({ status: 'opened', panelId: 'sensor_placement', groupId, mechanismId })
      }
      const timer = setTimeout(() => finish(false), Math.max(0, expiresAt - Date.now() - 100))
      setAttach({ groupId, mechanismId, chosen: true, onModelReady: finish })
    })
  }
  const closeSensorPlacement = (): void => {
    attach?.onModelReady?.(false)
    setAttach(null)
  }

  const changeWorkspaceMount = async (command: GuiMcpWorkspaceMountCommand, expiresAt: number, verified?: { modelId: string; link: string }) => {
    requireWorkspace(expiresAt)
    const action = planWorkspaceMount(currentState.current, command, verified)
    const expected = describeWorkspaceMount(action.parent)
    const readMount = () => describeWorkspaceMount(currentState.current.mechanisms.find(({ id }) => id === action.id)?.parent)
    if (JSON.stringify(readMount()) !== JSON.stringify(expected)) flushSync(() => dispatch(action))
    const mount = readMount()
    if (JSON.stringify(mount) !== JSON.stringify(expected)) throw new GuiMcpError('OUTCOME_UNKNOWN', '기구 장착 상태를 확인하지 못했습니다.')
    return { status: mount ? 'mounted' : 'detached', childMechanismId: action.id, mount, persistence: await confirmWorkspaceSave(expiresAt) }
  }

  const mechanism = shown.mechanisms.find((m) => m.id === selectedId) ?? shown.mechanisms.at(-1)
  const hasExhibitModel = Boolean(mechanism && visualOf(mechanism))
  const canOpenFullscreen = !exhibit && !fullscreen.changing && hasExhibitModel
  const scenarioExhibitBlocked = useCallback(
    () => guiPanels.list().some((panel) => panel.id !== 'operations' && blocksGuiInteraction(panel)),
    [guiPanels]
  )
  const { runId: exhibitRunId, track: trackScenarioExhibit, cancelWaiting: cancelScenarioExhibit } = useScenarioExhibit(
    application, fullscreen,
    hasExhibitModel && operations.open && operations.tab === 'scenario' && !recordings.replaying &&
      !open && !attach && !wizard && !recordings.browsing,
    scenarioExhibitBlocked, fullscreenError
  )
  const openFullscreen = useCallback((): void => {
    cancelScenarioExhibit()
    void changeFullscreen(true).catch(fullscreenError)
  }, [cancelScenarioExhibit, changeFullscreen, fullscreenError])
  useEffect(() => {
    const shortcut = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || event.key !== 'F11' || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
      event.preventDefault()
      if (!event.repeat && canOpenFullscreen && !document.querySelector('dialog[open][aria-modal="true"]')) openFullscreen()
    }
    window.addEventListener('keydown', shortcut)
    return () => window.removeEventListener('keydown', shortcut)
  }, [canOpenFullscreen, openFullscreen])
  // The selected mechanism's view; with a board key, that board's connection and data state.
  const viewOf = (board?: string): View => toView(state, ready, mechanism?.id, board)
  const shownView = (board?: string): View => toView(shown, ready || recordings.replaying, mechanism?.id, board)
  const exhibitSensor = describeSensor(shownView())

  // A MY 기구's saved sensor places are filled only from the place's menu (or MCP), never on their own: adding a MY 기구
  // or connecting a board does not attach a sensor. A board a saved plate names gets no generic display group either
  // (it would take the plate's channels and block the place menu); other boards get theirs.
  // Key the async check on candidates and model IDs, not on every sensor sample.
  const displayLayoutQueue = state.collectors.flatMap((board) => {
    const pending = pendingBoardDisplayLayout(board)
    return pending ? [[board.key, pending.generation, pending.jobId].join(':')] : []
  }).join(',')
  const savedModels = state.mechanisms.flatMap((item) => item.model.startsWith('my:') ? [item.model] : []).join('|')
  useEffect(() => {
    if (!ready || !workspaceReady || replaying || !displayLayoutQueue) return
    let cancelled = false
    const apply = (reserved: Set<string>): void => {
      if (cancelled) return
      for (const candidate of displayLayoutQueue.split(',')) {
        const [key, generation, jobId] = candidate.split(':')
        dispatch({ type: 'collector/display-layout', key, generation: Number(generation), jobId: jobId || undefined, reserved: reserved.has(key) })
      }
    }
    if (!savedModels) {
      apply(new Set())
      return
    }
    void Promise.all(savedModels.split('|').map((model) => loadAssets(model as `my:${string}`)))
      .then((models) => apply(new Set(models.flatMap((model) => (model.sensors ?? []).flatMap((sensor) => sensor.board ? [sensor.board] : [])))))
      .catch(() => {}) // the 기구 view reports unreadable saved model assets
    return () => { cancelled = true }
  }, [ready, workspaceReady, replaying, displayLayoutQueue, savedModels])

  const anything = Boolean(mechanism || shown.collectors.length || shown.groups.length || wizard)

  // Any menu click opens a collapsed ribbon at that menu (one click, not one to switch and one to open).
  const selectMenu = (id: Menu): void => {
    setRibbonOpen(true)
    setMenu(id)
  }

  // Selecting a mechanism tab selects its mechanism; a dashboard tab switches the menu to 차트 (wireframe).
  // Tabs opened automatically on add keep the current menu (the user may be mid-setup in 연결).
  const selectTab = (next: string, list: Tab[] = tabs, byUser = true): void => {
    setTab(next)
    const target = list.find((t) => t.id === next)
    if (target?.kind === 'mechanism' && target.refId) setSelectedId(target.refId)
    if (byUser && !replaying && target && showsDashboard(target)) setMenu('chart')
  }

  // Open (or just activate) the tab of a mechanism, collector board or sensor group.
  const openTab = (kind: Exclude<TabKind, 'custom'>, refId: string): void => {
    const id = tabId(kind, refId)
    const next = tabs.some((t) => t.id === id) ? tabs : [...tabs, entityTab(shown, kind, refId)]
    setTabs(next)
    selectTab(id, next)
  }

  const closeTab = (id: string): void => {
    const rest = tabs.filter((t) => t.id !== id)
    setTabs(rest)
    if (tab === id) selectTab(rest.at(-1)?.id ?? NONE, rest)
  }

  // When the registered entities change: drop tabs of removed ones, refresh auto layouts, and open
  // the tab of the newest added one. Keyed on ids and sensor assignment, not on sensor frames, so
  // cell ids (and pane state such as the grid toggle) stay stable while values stream. Mount changes also refresh defaults.
  const known = useRef<Record<'live' | 'replay', { ids: string[]; layoutKey?: string }>>({ live: { ids: [] }, replay: { ids: [] } })
  const wasReplaying = useRef(false)
  const seededRecording = useRef<string | null>(null)
  const entityKey = tabLayoutKey(shown)
  // Commit the replay seed before openMcpRecording selects its requested collector.
  useLayoutEffect(() => {
    const ids = entityTabIds(shown)
    const enteringReplay = replaying && !wasReplaying.current
    const returningToLive = !replaying && wasReplaying.current
    wasReplaying.current = replaying
    if (returningToLive) seededRecording.current = null
    if (replaying && (enteringReplay || seededRecording.current !== recordings.replayId)) {
      seededRecording.current = recordings.replayId
      known.current.replay = { ids, layoutKey: entityKey }
      const seed = seedReplayTabs(shown, liveTabs, liveTab, recordings.motionSources, recordings.correctionDeviceKeys)
      setReplayTabs(seed.tabs)
      setReplayTab(seed.active)
      const active = seed.tabs.find((item) => item.id === seed.active)
      setReplaySelectedId(active?.kind === 'mechanism' ? active.refId : liveSelectedId)
      return
    }
    const scope = replaying ? 'replay' : 'live'
    const previous = known.current[scope]
    if (previous.layoutKey === entityKey) return
    const added = ids.filter((id) => !previous.ids.includes(id))
    known.current[scope] = { ids, layoutKey: entityKey }
    let next = refreshTabLayouts(shown, tabs)
    const newest = added.at(-1)
    if (newest) {
      const [kind, refId] = newest.split(/:(.*)/) as [Exclude<TabKind, 'custom'>, string]
      if (!next.some((t) => t.id === newest)) next = [...next, entityTab(shown, kind, refId)]
    }
    setTabs(next)
    if (newest && !sensorMonitorRequest && !returningToLive) selectTab(newest, next, false)
    else if (!next.some((t) => t.id === tab) && tab !== NONE) selectTab(next.at(-1)?.id ?? NONE, next, false)
  }, [entityKey, replaying, recordings.replayId, recordings.motionSources, recordings.correctionDeviceKeys]) // reacts to recording/configuration changes, not playback frames

  const closeAllTabs = (): void => {
    setTabs([])
    selectTab(NONE, [])
  }

  const updateTab = (id: string, patch: Partial<Tab>): void => setTabs((list) => list.map((t) => (t.id === id ? { ...t, ...patch } : t)))
  const setLayout = (id: string, layout: Layout): void => updateTab(id, { layout, auto: false })
  const resetLayout = (id: string): void => {
    const target = tabs.find((t) => t.id === id)
    if (target) updateTab(id, { layout: tabLayout(shown, target), auto: true })
  }
  const setMechanismView = (id: string, view: Tab['view']): void => {
    updateTab(id, { view })
    if (!replaying && view === 'dashboard') setMenu('chart')
  }

  const addMyMechanism = (name: string): void => {
    setSelectedId(nextMechanismId(state))
    dispatch({ type: 'mechanism/add', preset: myPreset(name) })
  }

  const showMainMechanism = (mechanismId: string, view: Tab['view'] = 'mechanism'): void => {
    const id = tabId('mechanism', mechanismId)
    setSelectedId(mechanismId)
    setTabs((list) => list.some((item) => item.id === id)
      ? list.map((item) => item.id === id ? { ...item, view } : item)
      : [...list, { ...entityTab(shown, 'mechanism', mechanismId), view }])
    setTab(id)
    if (view === 'dashboard') setMenu('chart')
  }

  const renderWorkspaceMechanism = (mechanismId: string, expiresAt: number, add?: () => void): Promise<void> => {
    if (cancelModelRender.current || cancelSensorMonitor.current) {
      return Promise.reject(new GuiMcpError('GUI_BUSY', '작업 공간에서 다른 MCP 화면을 여는 중입니다.'))
    }
    return new Promise((resolve, reject) => {
      const timeoutMessage = '작업 공간의 기구 모델 렌더링을 제한 시간 내에 확인하지 못했습니다.'
      if (Date.now() >= expiresAt) return reject(new GuiMcpError('OUTCOME_UNKNOWN', timeoutMessage))
      const finish = (message?: string): void => {
        if (cancelModelRender.current !== cancel) return
        clearTimeout(timer)
        cancelModelRender.current = null
        setModelRenderRequest(null)
        if (message) reject(new GuiMcpError('OUTCOME_UNKNOWN', message))
        else resolve()
      }
      const cancel = (): void => finish('작업 공간이 닫혔습니다.')
      const timer = setTimeout(() => finish(timeoutMessage), expiresAt - Date.now())
      cancelModelRender.current = cancel
      setModelRenderRequest({
        mechanismId,
        onRender: (rendered) => finish(Date.now() >= expiresAt
          ? timeoutMessage : rendered ? undefined : '작업 공간의 기구 모델을 렌더링하지 못했습니다.')
      })
      add?.()
      showMainMechanism(mechanismId)
    })
  }

  const captureWorkspaceAssembly = (mechanismId: string, expiresAt: number): Promise<WorkspaceAssemblySnapshot> => {
    if (cancelModelRender.current || cancelSensorMonitor.current) {
      throw new GuiMcpError('GUI_BUSY', '작업 공간에서 다른 MCP 화면을 여는 중입니다.')
    }
    const target = () => {
      const current = currentState.current
      const base = current.mechanisms.find(({ id }) => id === mechanismId)
      if (!base || !visualOf(base)) throw new GuiMcpError('MODEL_NOT_FOUND', '작업 공간 기구를 지정하세요.')
      const children = current.mechanisms.filter((item) => item.parent?.id === mechanismId)
      if (children.length > 1) throw new GuiMcpError('INVALID_ARGUMENTS', '장착 기구가 하나 이하인 조립 상태를 지정하세요.')
      if (children.some((item) => !visualOf(item))) throw new GuiMcpError('MODEL_NOT_FOUND', '장착된 기구의 모델이 없습니다.')
      const ids = new Set([mechanismId, ...children.map(({ id }) => id)])
      const sensors = current.groups.filter((group) => group.mechanismId && ids.has(group.mechanismId) && group.mount)
      if (!children.length && !sensors.length) throw new GuiMcpError('INVALID_ARGUMENTS', '장착된 기구나 부착된 센서가 없습니다.')
      return JSON.stringify([base.model, children.map(({ id, model, parent }) => ({ id, model, parent })), sensors])
    }
    const expected = target()
    return new Promise((resolve, reject) => {
      const finish: CaptureWorkspaceAssembly = (result) => {
        if (cancelModelRender.current !== cancel) return
        clearTimeout(timer)
        cancelModelRender.current = null
        setAssemblyCapture(null)
        if (result instanceof Error) return reject(result)
        try {
          if (expected !== target()) throw new Error('Assembly changed')
          resolve(result)
        } catch {
          reject(new GuiMcpError('OUTCOME_UNKNOWN', '조립 상태가 변경되었습니다. 현재 구성을 확인한 뒤 다시 요청하세요.'))
        }
      }
      const cancel = () => finish(new GuiMcpError('OUTCOME_UNKNOWN', '조립 상태의 3D 모델을 확인하지 못했습니다.'))
      const timer = setTimeout(cancel, Math.max(0, expiresAt - Date.now()))
      cancelModelRender.current = cancel
      setAssemblyCapture({ mechanismId, capture: finish })
      showMainMechanism(mechanismId)
    })
  }

  const openMyMechanismWorkspace = async (name: string, expiresAt: number): Promise<unknown> => {
    const modelId = `my:${name}`
    const current = currentState.current
    const existing = current.mechanisms.find((item) => item.model === modelId && item.id === selectedId)
      ?? current.mechanisms.find((item) => item.model === modelId)
    const mechanismId = existing?.id ?? nextMechanismId(current)
    await renderWorkspaceMechanism(mechanismId, expiresAt, existing ? undefined : () => dispatch({ type: 'mechanism/add', preset: myPreset(name) }))
    return { status: 'workspace_open', name, modelId, mechanismId }
  }

  const showMockTipSensor = async (name: string, tip: 1 | 2, link: string, expiresAt: number, ensureAvailable: () => void): Promise<unknown> => {
    if (!client?.mock || !ready) throw new Error('모의 센서 모니터는 GUI 내장 모의 코어에서만 열 수 있습니다.')
    const modelId = `my:${name}`
    const model = currentState.current.mechanisms.find((item) => item.model === modelId && item.id === selectedId)
      ?? currentState.current.mechanisms.find((item) => item.model === modelId)
    if (!model) throw new Error('저장된 MY 기구를 먼저 작업 공간에 열어 주세요.')
    const mechanismId = model.id
    const channels = tip === 1 ? [0, 2, 1, 3] : [4, 6, 5, 7]
    // Display placement from the repository's AG95 exhibition example, in the tip link's frame.
    const mount: Mount = { link, face: '-X', position: [-6.5, 0, 28], rotation: tip === 1 ? [0.1, -90, 0] : [-180, 90, 0] }
    const check = (): void => {
      ensureAvailable()
      if (Date.now() >= expiresAt) throw new Error(mockSensorTimeout)
      if (client.getState().connection !== 'ready') throw new Error('내장 모의 코어 연결이 끊겼습니다.')
      if (!currentState.current.mechanisms.some((item) => item.id === mechanismId && item.model === modelId)) {
        throw new Error('작업 공간의 MY 기구가 닫혔습니다.')
      }
    }
    const groups = () => {
      const state = currentState.current
      return [...state.groups, ...workspaceOf(state).groups]
    }
    const tipGroup = () => groups().find((group) => group.mechanismId === mechanismId && (group.mount?.link ?? group.link) === link)
    const existing = tipGroup()
    const same = (left: number[], right: number[]): boolean => left.length === right.length && left.every((value, index) => value === right[index])
    if (existing && (existing.product || existing.slot || existing.rows !== 2 || existing.cols !== 2 ||
      !same(existing.channels, channels) || existing.mount?.face !== mount.face ||
      !same(existing.mount.position, mount.position) || !same(existing.mount.rotation, mount.rotation))) {
      throw new Error('이 손끝에 다른 센서가 있습니다. 기존 센서를 유지합니다.')
    }
    const free = (key: string): boolean => groups().every((group) => group.board !== key ||
      (!group.product && (group.id === existing?.id || group.channels.every((channel) => !channels.includes(channel)))))
    const request = <T,>(kind: string, body: Record<string, unknown>): Promise<T> => new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(mockSensorTimeout)), Math.max(0, expiresAt - Date.now()))
      client.request(kind, body, (result) => {
        if (result.status === 'accepted') return
        clearTimeout(timer)
        if (result.status === 'applied') resolve(result.result as T)
        else reject(new Error(result.detail ?? '모의 코어 요청이 실패했습니다.'))
      })
    })
    let boardKey = existing?.board ?? currentState.current.collectors.find((board) => STREAMING_PORTS.includes(board.port) &&
      board.link === 'connected' && channels.every((channel) => board.channels.includes(channel)) && free(board.key))?.key
    check()
    if (!boardKey) {
      const ports = await request<PortInfo[]>('device/ports', {})
      check()
      const latest = currentState.current
      const busy = busyPorts(latest)
      const port = STREAMING_PORTS.map((path) => ports.find((item) => item.path === path && !busy.has(path))).find(Boolean)
      if (!port) throw new Error('사용할 수 있는 모의 수집 포트(COM5·COM6)가 없습니다.')
      const key = codeName('mcp_mock_tip', [...latest.collectors.map((item) => item.key), ...groups().map((item) => item.board)])
      dispatch({ type: 'collector/request', key, port: port.path, info: `모의 ${port.info}`, inputFormat: 'csv' })
      try {
        await request('device/connect', { role: 'collector', port: port.path, device_key: key, input_format: 'csv' })
      } catch (error) {
        dispatch({ type: 'collector/error', key, detail: error instanceof Error ? error.message : '모의 연결 실패' })
        throw error
      }
      boardKey = key
    }
    const board = boardKey
    const samples = () => {
      const latest = currentState.current
      const collector = latest.collectors.find((item) => item.key === board)
      const frameAt = collector?.frameTimes?.at(-1)
      if (!collector || !STREAMING_PORTS.includes(collector.port) || frameAt === undefined || performance.now() - frameAt > 1000 ||
        !isLive(toView(latest, true, mechanismId, board))) return null
      const vectors = channels.map((channel) => rawVector(latest.values[board]?.[channel]))
      return vectors.every((vector) => vector !== null)
        ? channels.map((channel, index) => ({ channel, ...vectors[index]! })) : null
    }
    while (!samples()) {
      check()
      const collector = currentState.current.collectors.find((item) => item.key === board)
      if (!collector || !STREAMING_PORTS.includes(collector.port) || collector.link === 'disconnected' || collector.link === 'no_data') {
        throw new Error('선택한 모의 수집 보드에 데이터가 없습니다.')
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 50))
    }
    check()
    if (!free(board) || tipGroup()?.id !== existing?.id) throw new Error('수집 채널 또는 손끝 센서 구성이 변경됐습니다. 다시 요청하세요.')
    const groupId = existing?.id ?? `S${lastSensorNumber(currentState.current) + 1}`
    const groupName = existing?.name ?? `모의 손끝 ${tip}`
    return new Promise((resolve, reject) => {
      const finish = (error?: string): void => {
        if (cancelSensorMonitor.current !== cancel) return
        clearTimeout(timer)
        cancelSensorMonitor.current = null
        setSensorMonitorRequest(null)
        const values = samples()
        if (error || !values || Date.now() >= expiresAt) reject(new Error(error ?? mockSensorTimeout))
        else resolve({
          status: 'monitoring', source: 'mock', name, modelId, mechanismId, groupId, groupName, tip, link, board, channels,
          rows: 2, cols: 2, face: mount.face, positionMm: mount.position, rotationDeg: mount.rotation, units: 'counts', samples: values
        })
      }
      const cancel = (): void => finish('모의 센서 작업이 끝나기 전에 작업 공간이 닫혔습니다.')
      const timer = setTimeout(() => finish(mockSensorTimeout), Math.max(0, expiresAt - Date.now()))
      cancelSensorMonitor.current = cancel
      setSensorMonitorRequest({ mechanismId, groupId, onReady: () => finish() })
      if (!existing) {
        dispatch({ type: 'groups/add', groups: [{ board, channels, rows: 2, cols: 2, mechanismId, link, mount }] })
        dispatch({ type: 'groups/update', id: groupId, patch: { name: groupName } })
      }
      showMainMechanism(mechanismId)
    })
  }

  const addCustomTab = (): Tab => {
    const n = Math.max(0, ...tabs.filter((t) => t.kind === 'custom').map((t) => Number(t.id.slice(6)))) + 1
    const custom: Tab = { id: `custom${n}`, kind: 'custom', refId: null, name: `커스텀 ${n}`, layout: defaultLayout([]), auto: false, view: 'dashboard' }
    const next = [...tabs, custom]
    setTabs(next)
    selectTab(custom.id, next)
    return custom
  }

  const findMcpTab = (id = tab): Tab => {
    const target = tabs.find((item) => item.id === id)
    if (!target) throw new GuiMcpError('TARGET_REQUIRED', 'get_gui_context에서 열린 탭의 ID를 확인하세요.')
    return target
  }
  const showMcpTab = (id: string) => {
    const target = findMcpTab(id)
    flushSync(() => selectTab(target.id))
    return { status: 'focused', tabId: target.id }
  }
  const renderGripperGraph = (target?: Tab): ReactElement | undefined => {
    if (target?.kind !== 'mechanism' || !target.gripperGraph?.visible) return undefined
    const selected = shown.mechanisms.find((m) => m.id === target.refId)
    const preferredKey = selected?.feedbackSource?.replace(/^gripper:/, '') ?? selected?.name
    return <GripperCorrectionGraph data={{ history: gripperHistory, connected: ready, replaying,
      replayHistory: recordings.replayGripperHistory }}
      deviceKey={target.gripperGraph.deviceKey} preferredKey={preferredKey}
      onDeviceKey={(deviceKey) => setTabs((list) => {
        const next = { ...target, gripperGraph: { visible: true, ...(deviceKey && { deviceKey }) } }
        return list.some((t) => t.id === target.id) ? list.map((t) => t.id === target.id ? next : t) : [...list, next]
      })} />
  }
  const getMcpDashboard = (id?: string) =>
    describeDashboard(findMcpTab(id), shown, replaying, gripperHistory, recordings.replayGripperHistory)
  const updateMcpDashboard = (id: string | undefined, edit: GuiMcpDashboardEdit) => {
    const target = findMcpTab(id)
    const patch = editDashboard(target, shown, edit)
    flushSync(() => updateTab(target.id, patch))
    return { status: 'updated', ...describeDashboard({ ...target, ...patch }, shown, replaying, gripperHistory, recordings.replayGripperHistory) }
  }
  const showMcpDashboardMiniMechanism = () => {
    const target = findMcpTab()
    const mechanism = showsDashboard(target) ? dashboardMiniMechanism(shown, target) : undefined
    if (!mechanism || !visualOf(mechanism)) throw new GuiMcpError('TARGET_REQUIRED', '3D 기구가 있는 대시보드 탭을 선택하세요.')
    const panelId = `dashboard-controls:${mechanism.id}`
    flushSync(() => setMiniOpen(true))
    const panel = guiPanels.list().find(({ id }) => id === panelId)
    if (!panel) throw new GuiMcpError('OUTCOME_UNKNOWN', '조작창이 표시되었는지 확인하지 못했습니다.')
    return { status: 'opened', panelId, bounds: panel.bounds }
  }

  const activeTab = tabs.find((t) => t.id === tab)
  const activeBoard = activeTab && showsDashboard(activeTab) ? activeTab : undefined
  const activeModal = open ?? (attach ? 'sensor-placement' : wizard ? 'sensor-wizard' : exhibit ? 'exhibit' : recordings.browsing ? 'recordings'
    : operations.open && operations.layout.placement === 'dialog' ? 'operations' : null)
  const resolveMcpSensor = (selector: GuiMcpSensorSelector) => resolveMcpSensorGroup(shown.groups, selector, {
    activeSensorId: activeTab?.kind === 'sensor' ? activeTab.refId : null,
    mechanismId: mechanism?.id
  })
  const mcpSensorSnapshot = (group: SensorGroup, sampleView?: GuiMcpSensorSampleView) => snapshotMcpSensor(shown, group, {
    connected: ready, mock: client?.mock === true, replayCursorUs: replaying ? log.timeUs : undefined,
    sampleView, displayDeadbandCounts: deadband
  })
  const showMcpSensor = (selector: GuiMcpSensorSnapshotSelector, includeSnapshot: boolean) => {
    const group = resolveMcpSensor(selector)
    flushSync(() => openTab('sensor', group.id))
    return {
      status: 'sensor_view_open', tabId: tabId('sensor', group.id), group: describeMcpSensorGroup(group),
      mode: replaying ? 'replay' : 'live', ...(includeSnapshot ? { snapshot: mcpSensorSnapshot(group, selector.sampleView) } : {})
    }
  }
  const showSensorMonitor3d = (selector: GuiMcpSensorSnapshotSelector, expiresAt: number, ensureCurrent: () => void) => {
    if (cancelModelRender.current || cancelSensorMonitor.current) {
      throw new GuiMcpError('GUI_BUSY', '작업 공간에서 다른 MCP 화면을 여는 중입니다.')
    }
    const group = resolveMcpSensor(selector)
    const mechanismId = group.mechanismId
    if (!mechanismId || !group.mount) throw new GuiMcpError('INVALID_ARGUMENTS', '기구에 부착된 센서 그룹을 지정하세요.')
    const model = sensorGroupMechanismModel(currentState.current, mechanismId)
    return new Promise((resolve, reject) => {
      const finish = (error?: Error): void => {
        if (cancelSensorMonitor.current !== cancel) return
        clearTimeout(timer)
        cancelSensorMonitor.current = null
        setSensorMonitorRequest(null)
        if (error) return reject(error)
        try {
          ensureCurrent()
          const latest = currentState.current
          const current = latest.groups.find(({ id }) => id === group.id)
          if (!current?.mount || current.mechanismId !== mechanismId || sensorGroupMechanismModel(latest, mechanismId) !== model) {
            throw new GuiMcpError('OUTCOME_UNKNOWN', '센서 그룹의 배치가 변경되었습니다. 작업 공간을 확인하세요.')
          }
          const snapshot = snapshotMcpSensor(latest, current, {
            connected: client?.getState().connection === 'ready', mock: client?.mock === true,
            sampleView: selector.sampleView, displayDeadbandCounts: currentDeadband.current
          })
          resolve({ status: 'sensor_monitor_open', tabId: tabId('mechanism', mechanismId),
            panelId: `sensor-monitor:${mechanismId}:${group.id}`, snapshot })
        } catch (failure) {
          reject(failure)
        }
      }
      const cancel = (): void => finish(new GuiMcpError('OUTCOME_UNKNOWN', '3D 센서 창 표시를 확인하지 못했습니다. 작업 공간을 확인하세요.'))
      const timer = setTimeout(cancel, Math.max(0, expiresAt - Date.now()))
      cancelSensorMonitor.current = cancel
      setSensorMonitorRequest({ mechanismId, groupId: group.id, waitForSamples: false, onReady: () => finish() })
      showMainMechanism(mechanismId)
    })
  }
  const getMcpContext = (): GuiMcpContext => {
    const openPanels = guiPanels.list()
    const mechanisms = shown.mechanisms.map((item) => {
      const modelId = visualOf(item) ?? undefined
      const savedName = modelId?.startsWith('my:') ? modelId.slice(3) : undefined
      return { id: item.id, name: item.name, modelId, savedName,
        displayOrientation: modelId ? getMechanismOrientation(item.id) : undefined,
        mount: describeWorkspaceMount(item.parent),
        feedbackMode: item.feedbackSource === null ? 'manual' as const : item.feedbackSource ? 'source' as const : 'auto' as const,
        feedbackSource: item.feedbackSource ?? undefined,
        ...(savedName !== undefined && { myFeedbackSources: item.myFeedbackSources ?? {} }),
        feedbackSources: feedbackSources(shown, item).map(({ id, origin, status }) => ({ id, origin, status })) }
    })
    return {
      tabs: tabs.map((item) => ({ id: item.id, kind: item.kind,
        name: item.name || (item.kind === 'mechanism' ? mechanisms.find(({ id }) => id === item.refId)?.name : undefined) || item.refId || item.id })),
      activeTab: activeTab ? {
        id: activeTab.id, kind: activeTab.kind, refId: activeTab.refId ?? undefined,
        view: showsDashboard(activeTab) ? 'dashboard' : 'mechanism',
        name: activeTab.name || (activeTab.kind === 'mechanism' ? mechanism?.name : undefined) || activeTab.refId || activeTab.id
      } : null,
      selectedMechanism: mechanisms.find((item) => item.id === mechanism?.id) ?? null,
      mechanisms,
      observedFeedbackSources: replaying ? [] : feedbackSources(shown).map(({ id, model, origin, status }) => ({ id, model, origin, status })),
      collectors: shown.collectors.map(({ key, name, link }) => ({ boardKey: key, name, link })),
      groups: shown.groups.map((group) => ({
        id: group.id, name: group.name, board: group.board,
        mechanismId: group.mechanismId ?? undefined, link: group.mount?.link ?? group.link ?? undefined, slotLink: group.slot ?? undefined
      })),
      core: { mode: client ? client.mock ? 'mock' : 'backend' : 'unknown', connection: application.connection },
      modal: activeModal,
      openPanels,
      activePanel: openPanels[0] ?? null,
      replaying: recordings.replaying,
      displayDeadbandCounts: deadband,
      operationsPanel: { visible: operations.open && !exhibitRunId, placement: operations.layout.placement, width: operations.width, tab: operations.tab }
    }
  }

  const showMcpRecording = (boardKey: string | null, sources: readonly string[], correctionDeviceKeys: readonly string[]): string | null => {
    const playback = shownRef.current
    const chart = recordingMotionTab(playback, replayTabs, sources, correctionDeviceKeys)
      ?? (boardKey ? entityTab(playback, 'collector', boardKey) : null)
    if (!chart) return null
    flushSync(() => {
      setReplayTabs((list) => list.some((item) => item.id === chart.id)
        ? list.map((item) => item.id === chart.id ? chart : item)
        : [...list, chart])
      setReplayTab(chart.id)
      if (chart.kind === 'mechanism') setReplaySelectedId(chart.refId)
    })
    return chart.id
  }
  // Ribbon 격자/그래프: add a panel for the tab's first sensor not yet shown, else the tab's first sensor again (a
  // sensor tab gets another chart of its own sensor, never another sensor). A mechanism or board tab with no sensors
  // of its own yet takes any sensor, one not shown first. A custom tab opens a menu to pick the sensor, board or
  // mechanism the chart is for (S15P31C105-237).
  const [chartForm, setChartForm] = useState<PanelKind | null>(null)
  useEffect(() => setChartForm(null), [tab, menu])
  const addPanelToBoard = (kind: PanelKind): void => {
    if (!activeBoard || !state.groups.length) return
    if (activeBoard.kind === 'custom') return setChartForm(chartForm === kind ? null : kind)
    const layout = activeBoard.layout
    const shown = new Set(leaves(layout).map((c) => c.groupId))
    const own = tabGroups(state, activeBoard)
    const group = own.find((id) => !shown.has(id)) ?? own[0] ?? state.groups.find((g) => !shown.has(g.id))?.id ?? state.groups[0].id
    setLayout(activeBoard.id, addPanel(layout, kind, group))
  }
  const pickChartTarget = (target: ChartTarget): void => {
    if (activeBoard && chartForm) setLayout(activeBoard.id, withAddCell(addPanels(activeBoard.layout, chartForm, layoutGroups(state, target.groupIds))))
    setChartForm(null)
  }
  const customBoard = activeBoard?.kind === 'custom' ? activeBoard : undefined

  // Sidebar outline: the active tab's own item and the sensors shown on it.
  const current = new Set(
    activeTab
      ? [activeTab.id, ...leaves(activeBoard?.layout ?? []).flatMap((c) => (c.groupId ? [tabId('sensor', c.groupId)] : []))]
      : []
  )

  // 장치 연결 right after 기구 추가 shows only the 기구 tab.
  const [deviceMechanismOnly, setDeviceMechanismOnly] = useState(false)
  const openDevice = (initial: DeviceTab, board: string | null = null, mechanismOnly = false, firmwareView?: FirmwareView): void => {
    setDeviceMechanismOnly(mechanismOnly)
    setDeviceTab(initial)
    setDeviceBoard(board)
    setDeviceFirmwareView(firmwareView)
    setOpen('device')
  }
  const viewFirmwareSensor = (view: FirmwareView): void => {
    const connected = state.collectors.find((collector) =>
      collector.key === view.device_key && collector.port === view.port && collector.link === 'connected')
    if (connected) {
      openTab('collector', connected.key)
      setOpen(null)
    } else {
      openDevice('collector', view.device_key, false, view)
    }
  }

  const openRosSettings = (back: RosBack = null): void => {
    setRosBack(back)
    setOpen('ros-settings')
  }

  // Sidebar gear: 기구 설정 / 장치 설정 (one dialog) with that mechanism or board picked, or 센서 설정 for that sensor.
  const openSettings = (kind: 'mechanism' | 'collector' | 'sensor', refId: string): void => {
    if (recordings.replaying) return
    setSettingsBack(null)
    if (kind === 'mechanism') {
      setSelectedId(refId)
      setDeviceSetting(`mechanism:${refId}`)
      setOpen('mechanism-settings')
    } else if (kind === 'sensor') {
      const group = state.groups.find((g) => g.id === refId) ?? state.groups[0]
      if (group?.product) { setProfileBoard(group.board); setOpen('profiles'); return }
      setSensorSetting(refId)
      setOpen('sensor-settings')
    } else {
      setDeviceSetting(`collector:${refId}`)
      setOpen('device-settings')
    }
  }

  const feedbackState = replaying ? shown : state
  const feedbackContext = useMemo<FeedbackContextValue>(() => ({
    state: feedbackState, replaying, replayId: recordings.replayId,
    select: (id, source) => { if (!replaying) dispatch({ type: 'mechanism/feedback', id, source }) },
    selectPart: (id, partId, source) => { if (!replaying) dispatch({ type: 'mechanism/my-feedback', id, partId, source }) }
  }), [feedbackState, replaying, recordings.replayId])

  return (
    <GuiPanelsContext.Provider value={guiPanels}>
    <FeedbackContext.Provider value={feedbackContext}>
    <div className="app">
      <header className="topbar">
        <span className="logo">Tac-Touch</span>
        <button
          type="button"
          className="icon-button head-icon-button"
          aria-expanded={sidebarOpen}
          aria-label={sidebarOpen ? '사이드바 접기' : '사이드바 펼치기'}
          onClick={() => setSidebarOpen(!sidebarOpen)}
        >
          <PanelIcon />
        </button>
        <span className="topbar-divider" aria-hidden="true" />
        <nav className="menu" aria-label="주 메뉴">
          {MENUS.map(({ id, label }) => (
            <button key={id} type="button" className="menu-pill" aria-pressed={menu === id} disabled={replaying} title={replaying ? '실시간으로 돌아가면 사용할 수 있습니다' : undefined} onClick={() => selectMenu(id)}>
              {label}
            </button>
          ))}
        </nav>
        <div className="topbar-actions">
          <span className={`backend-status ${client?.mock || ready ? 'warn' : application.connection === 'open' ? 'muted' : 'alert'}`} role="status">{backendStatus}</span>
          <McpStatus onOpenSettings={() => setOpen('mcp-settings')} />
          <button
            type="button"
            className="icon-button head-icon-button"
            aria-label="전체 화면"
            aria-keyshortcuts="F11"
            disabled={!canOpenFullscreen}
            title={mechanism ? `전체 화면 (F11로 열기, Esc로 끝내기) · ${mechanism.name}` : '전체 화면: 기구를 추가하면 사용할 수 있습니다'}
            onClick={openFullscreen}
          >
            <FullscreenIcon />
          </button>
        </div>
      </header>

      {ribbonOpen && !recordings.replaying && (
        <Ribbon
          menu={menu}
          hasMechanism={Boolean(mechanism)}
          hasSensor={state.groups.length > 0}
          open={
            recordings.browsing ? 'recordings' : open === 'profiles' ? 'sensor-settings' :
            open === 'mechanism-menu' || open === 'mechanism-settings' || open === 'device' || open === 'device-settings' || open === 'firmware-upload' || open === 'sensor-settings' || open === 'app-settings' || open === 'mcp-settings' || open === 'ros-settings'
              ? open
              : wizard
                ? 'sensor'
                : operations.open ? 'operations' : null
          }
          onSensorSettings={() => openSettings('sensor', '')}
          onScenario={() => operations.setOpen(true)}
          onRecordings={log.onLoad}
          onMcpSettings={() => setOpen('mcp-settings')}
          mechanismMenu={
            open === 'mechanism-menu' && <MechanismMenu onPick={(source) => setOpen(source)} onClose={() => setOpen(null)} />
          }
          onMechanismMenu={() => setOpen(open === 'mechanism-menu' ? null : 'mechanism-menu')}
          onMechanismSettings={() => mechanism && openSettings('mechanism', mechanism.id)}
          onDevice={() => openDevice(mechanism && mechanism.control.state !== 'mock' && state.collectors.length ? 'mechanism' : 'collector')}
          onFirmwareUpload={() => setOpen('firmware-upload')}
          onRosSettings={() => openRosSettings()}
          onSensor={() => {
            setWizardBoard(undefined)
            setWizard(!wizard)
          }}
          canAddPanel={Boolean(activeBoard && state.groups.length)}
          onAddPanel={addPanelToBoard}
          picksTarget={Boolean(customBoard)}
          chartForm={customBoard ? chartForm : null}
          chartMenu={
            customBoard &&
            chartForm && <ChartTargetMenu form={chartForm} targets={chartTargets(state, customBoard.layout)} onPick={pickChartTarget} onClose={() => setChartForm(null)} />
          }
          onAppSettings={() => setOpen('app-settings')}
          onCollapse={() => setRibbonOpen(false)}
        />
      )}

      {recordings.replaying && <p className="workspace-notice">기록 당시의 제품·설치 구성으로 재생 중입니다. <button className="btn small" onClick={log.onLive}>실시간으로 돌아가기</button></p>}
      {workspaceNote && <ErrorText className="workspace-notice">{workspaceNote}</ErrorText>}
      {serviceNotice && <p className="workspace-notice" role="alert">{serviceNotice} <button className="btn small" onClick={() => setServiceNotice(null)}>닫기</button></p>}
      <div className="body" ref={operations.bodyRef}>
        {sidebarOpen && (
          <>
            <Sidebar state={shown} width={sidebarWidth} folding={folding} live={(board) => isLive(viewOf(board))} current={current} onOpen={openTab} onSettings={openSettings} onAttach={startAttach}
              onDetach={(groupId) => !replaying && dispatch(detachSensor(groupId))} />
            <span
              className="sidebar-resizer"
              role="separator"
              aria-orientation="vertical"
              aria-label="사이드바 너비 조절"
              aria-valuenow={sidebarWidth}
              aria-valuemin={SIDEBAR_MIN}
              aria-valuemax={SIDEBAR_MAX}
              tabIndex={0}
              onPointerDown={(event) => {
                if (event.button !== 0) return
                event.preventDefault()
                const handle = event.currentTarget
                const x0 = event.clientX
                const w0 = sidebarWidth
                handle.setPointerCapture(event.pointerId)
                handle.classList.add('dragging')
                const move = (e: PointerEvent): void => {
                  const raw = w0 + e.clientX - x0
                  // Past the minimum by FOLD_PAST px, the sidebar shrinks to nothing and folds.
                  if (raw < SIDEBAR_MIN - FOLD_PAST) {
                    end()
                    setFolding(true)
                    setTimeout(() => {
                      setSidebarOpen(false)
                      setFolding(false)
                      setSidebarWidth(Math.max(SIDEBAR_MIN, w0)) // reopens at the width before the drag
                    }, FOLD_MS)
                    return
                  }
                  setSidebarWidth(clampSidebar(raw))
                }
                const end = (): void => {
                  handle.classList.remove('dragging')
                  handle.removeEventListener('pointermove', move)
                  handle.removeEventListener('pointerup', end)
                  handle.removeEventListener('pointercancel', end)
                }
                handle.addEventListener('pointermove', move)
                handle.addEventListener('pointerup', end)
                handle.addEventListener('pointercancel', end)
              }}
              onKeyDown={(event) => {
                const step = event.key === 'ArrowLeft' ? -16 : event.key === 'ArrowRight' ? 16 : 0
                if (!step) return
                event.preventDefault()
                setSidebarWidth(clampSidebar(sidebarWidth + step))
              }}
            />
          </>
        )}
        <main className="main">
          {anything || tabs.length ? (
            <Dashboard
              state={displayed}
              gripperGraph={renderGripperGraph}
              onGripperGraph={(id, visible) => updateTab(id, { gripperGraph: { ...tabs.find((t) => t.id === id)?.gripperGraph, visible } })}
              view={shownView()}
              boardView={shownView}
              log={{
                ...log,
                openFileProblem: window.desktop?.loadRecording ? undefined : '데스크톱 앱에서만 열 수 있습니다',
                onOpenFile: () => void recordings.openFile('file')
              }}
              tabs={tabs}
              tab={tab}
              onTab={(id) => selectTab(id)}
              onCloseTab={closeTab}
              onAddTab={addCustomTab}
              miniOpen={miniOpen}
              onMiniOpen={setMiniOpen}
              onCloseAllTabs={closeAllTabs}
              onMountMechanism={(id, parent) => !recordings.replaying && dispatch({ type: 'mechanism/mount', id, parent })}
              // Chosen in the place's menu: a sensor on another place may move here, and an emptied place fills again.
              onFillSlot={(mechanismId, sensor, board) => !recordings.replaying && dispatch({ type: 'slots/fill', mechanismId, fills: [{ sensor, board }] })}
              onMoveTab={(from, to, after) => setTabs((list) => moveTab(list, from, to, after))}
              onMechanismView={setMechanismView}
              modelRevisions={modelRevisions}
              modelRenderRequest={modelRenderRequest ?? undefined}
              assemblyCapture={assemblyCapture ?? undefined}
              sensorMonitorRequest={sensorMonitorRequest ?? undefined}
              onLayout={setLayout}
              onGridMode={(id, cellId, mode) => {
                setTabs((list) => list.map((item) => item.id === id
                  ? { ...item, layout: setGridMode(item.layout, cellId, mode) } : item))
              }}
              onSensorSettings={(id) => openSettings('sensor', id)}
              onAttach={startAttach}
              onResetLayout={resetLayout}
              faults={faults}
              onResetDevices={resetDevices}
            />
          ) : (
            <p className="empty-message">
              수집 보드를 연결하고 센서 데이터를 확인하세요
              <br />
              기구 없이 시작하고, 나중에 센서를 배정할 수 있습니다
            </p>
          )}
          {wizard && (
            <SensorWizard
              key={wizardBoard ?? ''}
              board={wizardBoard}
              state={state}
              deadband={deadband}
              dispatch={dispatch}
              onConnectBoard={(board) => openDevice('collector', board)}
              onAttach={(groupId, mechanismId) => startAttach(groupId, mechanismId, undefined, true)}
              onClose={() => setWizard(false)}
            />
          )}
        </main>
        {operations.open && !exhibitRunId && operations.layout.placement === 'sidebar' && <OperationsDivider width={operations.width}
          min={operations.bounds.min} max={operations.bounds.max} onWidth={(width) => operations.update({ width })} />}
        {operations.open && <OperationsDialog application={application} call={call} replaying={recordings.replaying}
          placement={operations.layout.placement} width={operations.width} onPlacement={(placement) => operations.update({ placement })}
          tab={operations.tab} onTabChange={operations.setTab} onScenarioStarted={trackScenarioExhibit}
          exhibitRunId={exhibitRunId} exhibitControls={scenarioExhibitControls}
          onClose={() => operations.setOpen(false)} />}
      </div>

      {open === 'profiles' && <ProfilesDialog state={state} profiles={profiles} installations={installations} initialBoard={profileBoard} call={call} ready={ready} onClose={() => setOpen(null)} />}
      {open === 'app-settings' && <AppSettingsDialog theme={theme} onTheme={setTheme} deadband={deadband} onDeadband={setDeadband} recordingDir={recordingDir} recordingDirProblem={recordingDirProblem} onOpenFolder={openRecordingFolder} onClose={() => setOpen(null)} />}
      {open === 'firmware-upload' && <FirmwareUploadDialog call={call} onView={replaying ? undefined : viewFirmwareSensor} onClose={() => setOpen(null)} />}
      {open === 'mcp-settings' && <McpConnectionDialog onClose={() => setOpen(null)} />}
      {open === 'ros-settings' && <RosSettingsDialog application={application} call={call} replaying={recordings.replaying}
        onClose={() => setOpen(null)} onBack={rosBack ? () => setOpen(rosBack) : undefined} />}
      {recordings.browsing && <RecordingsDialog list={recordings.list} busy={recordings.browserBusy} note={recordings.browserNotice}
        activeRecordingId={recordings.activeRecordingId} recordingInProgress={log.recording} canBrowseFiles={Boolean(window.desktop?.loadRecording)}
        onLoad={(id) => void recordings.load(id)} onBrowse={(pick) => void recordings.openFile(pick)} onClose={recordings.closeBrowser} />}
      {open === 'preset' && (
        <PresetDialog
          taken={state.mechanisms.map((m) => m.name)}
          onAdd={(preset, name) => {
            // Its tab opens (mechanism list effect); 장치 연결 › 기구 follows for its control port.
            const id = nextMechanismId(state)
            dispatch({ type: 'mechanism/add', preset, name })
            setSelectedId(id)
            openDevice('mechanism', null, true)
          }}
          onClose={() => setOpen(null)}
        />
      )}
      {open === 'my' && (
        <MyMechanismDialog
          inUse={state.mechanisms.flatMap((m) => (m.model.startsWith('my:') ? [m.model.slice(3)] : []))}
          onAdd={addMyMechanism}
          onClose={() => setOpen(null)}
        />
      )}
      {attach && (
        <Suspense fallback={<GuiPanel id="sensor_placement" title="센서 부착" kind="dialog" close={closeSensorPlacement} />}>
          <AttachDialog state={state} groupId={attach.groupId} mechanismId={attach.mechanismId} chosen={attach.chosen} at={attach.at}
            dispatch={dispatch} onClose={closeSensorPlacement} onModelReady={attach.onModelReady} />
        </Suspense>
      )}
      {open === 'device' && (
        <DeviceDialog
          state={state}
          dispatch={dispatch}
          call={call}
          initialTab={deviceTab}
          mechanismId={mechanism?.id ?? null}
          boardKey={deviceBoard}
          firmwareView={deviceFirmwareView}
          savedProfileFormat={(boardKey) => installedSensorInputFormat(boardKey, profiles, installations)}
          mechanismOnly={deviceMechanismOnly}
          onCollectorReady={deviceFirmwareView && !replaying ? (key) => openTab('collector', key) : undefined}
          onRosSettings={() => openRosSettings('device')}
          onAddMechanism={() => setOpen('preset')}
          onSettings={(owner) => {
            setDeviceSetting(`${owner.role}:${owner.key}`)
            setSettingsBack(owner.role === 'collector' ? 'collector' : 'mechanism')
            setOpen('device-settings')
          }}
          onClose={() => setOpen(null)}
        />
      )}
      {open === 'sensor-settings' && (
        <SensorSettingsDialog
          state={state}
          dispatch={dispatch}
          initial={sensorSetting || undefined}
          onAttach={(groupId, mechanismId) => startAttach(groupId, mechanismId, undefined, true)}
          onClose={() => setOpen(null)}
        />
      )}
      {(open === 'device-settings' || open === 'mechanism-settings') && (
        // 기구 설정 is the same dialog with the mechanism picked; keyed so switching between them re-picks.
        <DeviceSettingsDialog
          key={open}
          panelId={open === 'device-settings' ? 'device_settings' : 'mechanism_settings'}
          onBack={settingsBack ? () => openDevice(settingsBack, null, deviceMechanismOnly) : undefined}
          state={state}
          dispatch={dispatch}
          call={call}
          fullSession={ready && !replaying ? application.session : undefined}
          fullUnavailable={replaying ? '기록 재생 중에는 전체 재검사를 요청할 수 없습니다.' : !ready ? '코어 연결을 확인하세요.' : undefined}
          initial={deviceSetting}
          onRosSettings={() => openRosSettings(open)}
          onAddSensor={(board) => {
            setWizardBoard(board)
            setWizard(true)
            setOpen(null)
          }}
          onBuild={(board) => {
            setBuildBoard(board)
            setOpen('channel-build')
          }}
          onClose={() => setOpen(null)}
        />
      )}
      {open === 'channel-build' && (
        <ChannelBuildDialog
          board={buildBoard}
          onClose={() => {
            setOpen('device-settings') // back to 장치 설정
          }}
        />
      )}
      {exhibit && mechanism && (
        <ExhibitView
          state={displayed}
          gripperGraph={renderGripperGraph(tabs.find((t) => t.id === tabId('mechanism', mechanism.id)) ?? entityTab(shown, 'mechanism', mechanism.id))}
          mechanism={mechanism}
          // The mechanism tab's dashboard as the user left it; its default layout when the tab is not open.
          layout={tabs.find((t) => t.id === tabId('mechanism', mechanism.id))?.layout ?? tabLayout(shown, { kind: 'mechanism', refId: mechanism.id })}
          live={(board) => isLive(shownView(board))}
          onExit={fullscreen.exit}
          onError={fullscreenError}
          changing={fullscreen.changing}
          scenarioControls={exhibitRunId ? setScenarioExhibitControls : undefined}
          // Same as the mechanism tab header: this mechanism's sensor link/data alert, then the device faults.
          faults={[...(exhibitSensor.tone === 'alert' ? [exhibitSensor.text] : []), ...faults]}
          onResetDevices={resetDevices}
        />
      )}
      {open === 'mechanism-menu' && <GuiPanel id="mechanism_menu" title="기구 추가 메뉴" kind="overlay" close={() => setOpen(null)} />}
      {customBoard && chartForm && <GuiPanel id="chart_target" title="차트 대상 선택" kind="overlay" close={() => setChartForm(null)} />}
      <McpGui
        closePanels={guiPanels.close}
        fullscreenInProgress={fullscreen.inProgress}
        getContext={getMcpContext}
        createDashboard={() => {
          const custom = flushSync(addCustomTab)
          return { status: 'opened', ...describeDashboard(custom, shown, replaying) }
        }}
        getDashboard={getMcpDashboard}
        updateDashboard={updateMcpDashboard}
        showTab={showMcpTab}
        showDashboardMiniMechanism={showMcpDashboardMiniMechanism}
        updateFloatingWidget={guiPanels.updateWidget}
        updateOperationsPanel={(command) => operations.update(command)}
        getLiveChartSeries={(command) => {
          const source = command.sampleView === 'raw' ? state : replaying ? sensorDisplay(state, deadband) : displayed
          return readLiveChartSeries(source, command, ready, deadband)
        }}
        renameSensorBoard={renameSensorBoard}
        removeSensorBoard={removeSensorBoard}
        showCollectorDashboard={(boardKey) => {
          if (!currentState.current.collectors.some(({ key }) => key === boardKey)) {
            throw new GuiMcpError('TARGET_REQUIRED', '현재 작업 공간의 수집 보드 키를 지정하세요.')
          }
          flushSync(() => openTab('collector', boardKey))
          return tabId('collector', boardKey)
        }}
        showSensorView={showMcpSensor}
        getSensorSnapshot={(selector) => mcpSensorSnapshot(resolveMcpSensor(selector), selector.sampleView)}
        getDisplayDeadband={() => ({ counts: deadband, unit: 'counts' })}
        setDisplayDeadband={(counts) => {
          flushSync(() => setDeadband(counts))
          return { counts, unit: 'counts' }
        }}
        showSensorMonitor3d={showSensorMonitor3d}
        getSensorGroupMechanismModel={(mechanismId) => sensorGroupMechanismModel(currentState.current, mechanismId)}
        getTakenLinks={(mechanismId, groupId) => takenLinks(currentState.current.groups, mechanismId, groupId)}
        changeSensorGroup={changeSensorGroup}
        openSensorPlacement={openSensorPlacement}
        changeWorkspaceMount={changeWorkspaceMount}
        captureWorkspaceAssembly={captureWorkspaceAssembly}
        openPanel={(panel, expiresAt) => {
          if (panel === 'operations') return operations.setOpen(true)
          if (panel === 'devices') return openDevice('collector')
          if (panel === 'recordings') return recordings.log.onLoad()
          if (panel === 'ros_settings') return openRosSettings()
          if (panel === 'app_settings') return setOpen('app-settings')
          if (panel === 'sensor_wizard') {
            setWizardBoard(undefined)
            setWizard(true)
            return
          }
          if (panel === 'exhibit') {
            if (!mechanism || !visualOf(mechanism)) throw new GuiMcpError('TARGET_REQUIRED', '표시할 3D 기구를 선택하세요.')
            cancelScenarioExhibit()
            return fullscreen.change(true, expiresAt)
          }
          if (panel === 'device_settings' || panel === 'mechanism_settings') {
            setSettingsBack(null)
            setDeviceSetting(panel === 'mechanism_settings' && mechanism ? `mechanism:${mechanism.id}` : undefined)
          }
          if (panel === 'sensor_settings') setSensorSetting(undefined)
          if (panel === 'profiles') setProfileBoard(undefined)
          const panels = {
            my_mechanisms: 'my', mechanism_presets: 'preset', profiles: 'profiles',
            mcp_settings: 'mcp-settings', device_settings: 'device-settings', mechanism_settings: 'mechanism-settings',
            sensor_settings: 'sensor-settings', mechanism_menu: 'mechanism-menu'
          } as const
          if (panel === 'mechanism_menu') setMenu('connect')
          setOpen(panels[panel])
        }}
        closeTab={(tabId) => {
          if (tabId === 'all') {
            const closedTabs = tabs.map(({ id }) => id)
            flushSync(closeAllTabs)
            return { status: 'closed', tabId, closedTabs }
          }
          if (!tabs.some((item) => item.id === tabId)) throw new GuiMcpError('INVALID_ARGUMENTS', '열려 있는 탭 ID를 지정하세요.')
          flushSync(() => closeTab(tabId))
          return { status: 'closed', tabId }
        }}
        addPresetMechanism={async (modelId, expiresAt) => {
          const preset = PRESETS.find((item) => item.visual === modelId)
          if (!preset) throw new GuiMcpError('MODEL_NOT_FOUND', '프리셋을 찾을 수 없습니다.')
          const mechanismId = nextMechanismId(currentState.current)
          await renderWorkspaceMechanism(mechanismId, expiresAt, () => dispatch({ type: 'mechanism/add', preset }))
          return { status: 'workspace_open', mechanismId, modelId }
        }}
        showWorkspaceMechanism={async (mechanismId, view, expiresAt) => {
          const target = currentState.current.mechanisms.find((item) => item.id === mechanismId)
          if (!target) throw new GuiMcpError('MODEL_NOT_FOUND', '작업 공간에서 지정한 기구를 찾을 수 없습니다.')
          const modelId = visualOf(target)
          if (view === 'mechanism') {
            if (!modelId) throw new GuiMcpError('MODEL_NOT_FOUND', '이 기구에는 3D 모델이 없습니다.')
            await renderWorkspaceMechanism(mechanismId, expiresAt)
          } else {
            if (cancelModelRender.current || cancelSensorMonitor.current) throw new GuiMcpError('GUI_BUSY', '작업 공간에서 다른 MCP 화면을 여는 중입니다.')
            flushSync(() => showMainMechanism(mechanismId, view))
          }
          return { status: 'workspace_open', mechanismId, modelId, tabId: tabId('mechanism', mechanismId), view }
        }}
        setWorkspaceMechanismOrientation={async (mechanismId, orientation, expiresAt, ensureCurrent) => {
          const target = currentState.current.mechanisms.find((item) => item.id === mechanismId)
          const modelId = target && visualOf(target)
          if (!modelId) throw new GuiMcpError('MODEL_NOT_FOUND', '작업 공간에서 지정한 기구의 3D 모델을 찾을 수 없습니다.')
          await renderWorkspaceMechanism(mechanismId, expiresAt)
          ensureCurrent()
          const current = currentState.current.mechanisms.find((item) => item.id === mechanismId)
          if (!current || visualOf(current) !== modelId) {
            throw new GuiMcpError('MODEL_NOT_FOUND', '작업 공간에서 지정한 기구의 3D 모델이 변경되었습니다.')
          }
          flushSync(() => setMechanismOrientation(mechanismId, orientation))
          return { status: 'orientation_applied', mechanismId, orientation, tabId: tabId('mechanism', mechanismId) }
        }}
        renameWorkspaceMechanism={async (mechanismId, name, expiresAt) => {
          requireWorkspace(expiresAt)
          const mechanisms = currentState.current.mechanisms
          const target = mechanisms.find((item) => item.id === mechanismId)
          if (!target) throw new GuiMcpError('MODEL_NOT_FOUND', '작업 공간에서 지정한 기구를 찾을 수 없습니다.')
          const problem = nameProblem(name, mechanisms.filter((item) => item !== target).map((item) => item.name))
          if (problem) throw new GuiMcpError('INVALID_ARGUMENTS', problem)
          if (target.name !== name) flushSync(() => dispatch({ type: 'mechanism/rename', id: mechanismId, name }))
          return { status: 'renamed', mechanismId, name, persistence: await confirmWorkspaceSave(expiresAt) }
        }}
        assignMechanismFeedback={assignMechanismFeedback}
        fillMyMechanismSensorSlot={async (command, modelId, sensor, expiresAt) => {
          requireWorkspace(expiresAt)
          const installedBoards = new Set(installations.map(({ device_key }) => device_key))
          const action = planMySensorSlotFill(currentState.current, installedBoards, command, modelId, sensor)
          if (action) flushSync(() => dispatch(action))
          const group = currentState.current.groups.find((item) => item.mechanismId === command.mechanismId &&
            item.slot === command.slotLink && item.board === command.boardKey)
          if (!group) throw new GuiMcpError('OUTCOME_UNKNOWN', '센서 자리 연결 결과를 확인하지 못했습니다.')
          return { status: 'sensor_slot_filled', groupId: group.id, mechanismId: command.mechanismId, slotLink: command.slotLink,
            boardKey: command.boardKey, channels: group.channels, persistence: await confirmWorkspaceSave(expiresAt) }
        }}
        removeWorkspaceMechanism={(mechanismId) => {
          const { detachedSensorIds, detachedMechanismIds } = planMcpMechanismRemoval(currentState.current, mechanismId)
          flushSync(() => dispatch({ type: 'mechanism/remove', id: mechanismId }))
          if (currentState.current.mechanisms.some((item) => item.id === mechanismId)) throw new GuiMcpError('OUTCOME_UNKNOWN', '기구 제거 결과를 확인하지 못했습니다.')
          setMechanismOrientation(mechanismId, 'up')
          return { status: 'removed', mechanismId, detachedSensorIds, detachedMechanismIds, savedModelPreserved: true }
        }}
        hasWorkspaceModel={(name) => currentState.current.mechanisms.some((item) => item.model === `my:${name}`)}
        openWorkspace={openMyMechanismWorkspace}
        invalidateWorkspaceModel={(name) => {
          const id = `my:${name}`
          setModelRevisions((revisions) => ({ ...revisions, [id]: (revisions[id] ?? 0) + 1 }))
        }}
        showMockTipSensor={showMockTipSensor}
        openRecordingAt={async (recordingId, eventIndex, ensureCurrent) => {
          const opened = await recordings.openAt(recordingId, eventIndex, ensureCurrent)
          return { ...opened, tabId: showMcpRecording(opened.boardKey, opened.feedbackSources, opened.correctionDeviceKeys) }
        }}
        openFullRecording={async (recordingId, ensureCurrent) => {
          const opened = await recordings.openFull(recordingId, ensureCurrent)
          return { ...opened, tabId: showMcpRecording(opened.boardKey, opened.feedbackSources, opened.correctionDeviceKeys) }
        }}
        controlRecordingPlayback={recordings.controlPlayback}
        importRecordingCsv={async (source, expiresAt, ensureCurrent) => {
          const imported = await recordings.importMcpCsv(source, expiresAt, ensureCurrent)
          return imported.status === 'cancelled' ? imported : { ...imported,
            tabId: showMcpRecording(imported.boardKey, imported.feedbackSources, imported.correctionDeviceKeys) }
        }}
        exportRecordingCsv={recordings.exportMcpCsv}
        returnToLive={() => flushSync(log.onLive)}
      />
    </div>
    </FeedbackContext.Provider>
    </GuiPanelsContext.Provider>
  )
}
