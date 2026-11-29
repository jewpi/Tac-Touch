import { lazy, Suspense, useCallback, useEffect, useRef, useState, type ReactElement } from 'react'
import { flushSync } from 'react-dom'
import { canonicalGuiPanelId } from '../../../../shared/mcpGui.mjs'
import type { GuiMcpDashboardEdit } from '../../../../shared/mcpGui.mjs'
import type { GuiMcpCommand, GuiMcpContext, GuiMcpMechanismOrientation, GuiMcpOperationsPanel, GuiMcpPlaybackCommand, GuiMcpSensorGroupCommand, GuiMcpSensorSnapshotSelector, GuiMcpWorkspaceMountCommand } from '../../../../shared/mcpGui.mjs'
import { GuiMcpError, guiMcpErrorInfo } from '../../../../shared/mcpGuiError.mjs'
import { feedbackPartId } from '../../../../shared/myFeedback'
import { Dialog } from '../../shared/ui/Dialog'
import { ErrorText } from '../../shared/ui/status'
import { trackMcpCommands } from '../settings/mcpActivity'
import { blocksGuiInteraction, GuiPanel, type createGuiPanels } from '../../shared/ui/guiPanels'
import { PRESETS, type Mechanism, type MountOn, type Preset } from '../../state/app'
import { forgetAssets, loadAssets, MY_MECHANISM_NAME } from '../../viewer/assets'
import { resolveMyFeedbackParts } from '../../viewer/myFeedbackParts'
import type { DraftSaver } from './MechanismView'
import type { ModelDefinition } from './myMechanismSave'
import type { SavedEditSource, SavedMechanismDraft, SavedMount, SavedMountEditSource } from './savedMechanismEdit'

const MechanismView = lazy(() => import('./MechanismView').then((module) => ({ default: module.MechanismView })))
const SavedEditDialog = lazy(() => import('./SavedMechanismEditDialog').then((module) => ({ default: module.SavedMechanismEditDialog })))
const DEFAULT_MOUNT_LINKS = new Map([['nova2', 'Link6']])
const timeout = (): Error => new GuiMcpError('OUTCOME_UNKNOWN', 'GUI 명령 응답 시간이 지났습니다.')

type GuiPanel = Extract<GuiMcpCommand, { kind: 'open_gui_panel' }>['panel']
type PrepareCommand = Extract<GuiMcpCommand, { kind: 'prepare_my_mechanism' | 'compose_save_my_mechanism' }>
type Triple = [number, number, number]
type ModelId = Preset['visual']
interface CatalogModel {
  id: ModelId
  name: string
  maker: string
}

const builtInModels: CatalogModel[] = PRESETS.map((preset) => ({ id: preset.visual, name: preset.model, maker: preset.maker }))
const exactPreset = (id: string): CatalogModel | undefined => builtInModels.find((model) => model.id === id)

async function catalog(): Promise<CatalogModel[]> {
  const saved = await window.desktop?.listMyMechanisms() ?? []
  return [
    ...builtInModels,
    ...saved.map((model): CatalogModel => ({ id: `my:${model.name}`, name: model.name, maker: 'MY 기구' }))
  ]
}

function findModel(models: CatalogModel[], id: string): CatalogModel {
  const model = models.find((entry) => entry.id === id)
  if (model) return model
  const normalize = (value: string): string => value.normalize('NFKC').toLowerCase().replace(/[\s_-]+/g, '')
  const query = normalize(id)
  const matches = models.filter((entry) => normalize(entry.id) === query || normalize(entry.name) === query)
  if (matches.length === 1) return matches[0]
  if (matches.length > 1) throw new GuiMcpError('TARGET_AMBIGUOUS', `기구 모델 ID를 지정하세요: ${matches.map((entry) => entry.id).join(', ')}`)
  throw new GuiMcpError('MODEL_NOT_FOUND', `기구 모델을 찾을 수 없습니다: ${id}. list_mechanism_presets에서 ID를 확인하세요.`)
}

async function inspect(model: CatalogModel, forPreview = false) {
  try {
    const desktop = window.desktop
    if (!desktop) throw new Error('Model files are read through the desktop app')
    // Preview link choices must come from the same assets that the viewer will render.
    const definitionPromise: Promise<ModelDefinition> = forPreview ? loadAssets(model.id)
      : model.id.startsWith('my:') ? desktop.readMyMechanismDetails(model.id.slice(3))
        : desktop.readPresetUrdf(model.id).then((urdf) => ({ urdf }))
    const [definition, { DISPLAY_ROOT, urdfMountLinks }] = await Promise.all([definitionPromise, import('../../viewer/composeUrdf')])
    const mountLinks = urdfMountLinks({ model: model.id, urdf: definition.urdf, root: DISPLAY_ROOT[model.id] ?? '' })
    const suggested = DEFAULT_MOUNT_LINKS.get(model.id)
    return { info: { ...model, mountLinks, defaultMountLink: suggested && mountLinks.includes(suggested) ? suggested : undefined }, definition }
  } catch {
    throw new Error(`기구 모델을 읽을 수 없습니다: ${model.name}`)
  }
}

interface AssemblyDraft {
  kind: 'assembly'
  id: string
  name: string
  base: CatalogModel
  attachment: CatalogModel
  mountLinks: string[]
  mount: MountOn
}
type Draft = AssemblyDraft | SavedMechanismDraft

interface SavedPreview {
  id: string
  name: string
  modelId: `my:${string}`
}

async function loadSavedPreview(name: string): Promise<SavedPreview> {
  const modelId = `my:${name}` as const
  forgetAssets(modelId)
  try {
    await loadAssets(modelId)
  } catch {
    throw new Error(`저장된 MY 기구를 불러오지 못했습니다: ${name}`)
  }
  return { id: `mcp-saved-preview:${crypto.randomUUID()}`, name, modelId }
}

async function readSavedMountLinks(name: string): Promise<string[]> {
  if (!window.desktop) throw new Error('앱에서만 MY 기구를 확인할 수 있습니다.')
  const [details, { urdfMountLinks }] = await Promise.all([
    window.desktop.readMyMechanismDetails(name), import('../../viewer/composeUrdf')
  ])
  return urdfMountLinks({ model: `my:${details.name}`, urdf: details.urdf, root: '' })
}

function coordinates(values: Triple | undefined, label: string): Triple {
  if (values === undefined) return [0, 0, 0]
  if (!Array.isArray(values) || values.length !== 3 || !values.every(Number.isFinite)) {
    throw new Error(`${label}에는 유한한 숫자 3개를 입력하세요.`)
  }
  return values
}

async function prepare(command: PrepareCommand): Promise<{
  draft: AssemblyDraft; baseDefinition: ModelDefinition; attachmentDefinition: ModelDefinition
}> {
  const exactBase = exactPreset(command.baseId)
  const exactAttachment = exactPreset(command.attachmentId)
  const models = exactBase && exactAttachment ? builtInModels : await catalog()
  const base = exactBase ?? findModel(models, command.baseId)
  const attachment = exactAttachment ?? findModel(models, command.attachmentId)
  const name = command.name ?? `${base.name}_${attachment.name}`.replace(/[^\w+\-가-힣]/g, '_').slice(0, 40)
  if (!MY_MECHANISM_NAME.test(name)) throw new Error('MY 기구 이름은 영문·숫자·한글·-·_·+ 40자 이하여야 합니다.')
  const xyz = coordinates(command.positionMm, '장착 위치(mm)')
  const rpy = coordinates(command.rotationDeg, '장착 회전(°)')
  const forPreview = command.kind === 'prepare_my_mechanism'
  const [{ info: baseModel, definition: baseDefinition }, { definition: attachmentDefinition }] = await Promise.all([
    inspect(base, forPreview), inspect(attachment, forPreview)
  ])
  const link = command.mountLink ?? baseModel.defaultMountLink
  if (!link) throw new GuiMcpError('TARGET_REQUIRED', '장착 링크가 필요합니다. get_mechanism_model에서 mountLinks를 확인하세요.')
  if (!baseModel.mountLinks.includes(link)) throw new GuiMcpError('INVALID_ARGUMENTS', `${base.name}에서 장착할 링크를 찾을 수 없습니다: ${link}`)
  const id = crypto.randomUUID()
  return {
    draft: { kind: 'assembly', id, name, base, attachment, mountLinks: baseModel.mountLinks, mount: { id: `mcp-preview:${id}`, link, xyz, rpy } },
    baseDefinition, attachmentDefinition
  }
}

async function prepareSavedEdit(name: string, mountJoint?: string): Promise<SavedMechanismDraft> {
  const { loadSavedEdit } = await import('./savedMechanismEdit')
  const [{ source, mount: selected }, models] = await Promise.all([loadSavedEdit(name, mountJoint), catalog()])
  const taken = new Set(models.map((model) => model.name.toLowerCase()))
  let suffix = '_사본'
  let copy = `${source.name.slice(0, 40 - suffix.length)}${suffix}`
  for (let index = 2; taken.has(copy.toLowerCase()); index++) {
    suffix = `_사본${index}`
    copy = `${source.name.slice(0, 40 - suffix.length)}${suffix}`
  }
  const id = crypto.randomUUID()
  return {
    kind: 'saved', id, name: copy, source, selected,
    mount: { id: `mcp-preview:${id}`, link: selected.parent, xyz: selected.xyz, rpy: selected.rpy }
  }
}

function describeDraft(draft: Draft, status: 'preview_loading' | 'preview_open' | 'draft_updated') {
  const target = draft.kind === 'saved'
    ? { sourceName: draft.source.name, sourceRevision: draft.source.revision, modelId: draft.source.modelId, mountJoint: draft.selected.joint }
    : { baseId: draft.base.id, attachmentId: draft.attachment.id }
  return {
    status, draftId: draft.id, name: draft.name, kind: draft.kind, ...target,
    mountLink: draft.mount.link, positionMm: draft.mount.xyz, rotationDeg: draft.mount.rpy
  }
}

type SaveRequest = Parameters<NonNullable<Window['desktop']>['saveMyMechanism']>[0]
type SaveVerification = Pick<SaveRequest, 'name' | 'urdf' | 'mountJoint'> &
  Partial<Pick<SaveRequest, 'parts' | 'pose' | 'sensors'>>

function sameManifest(a: unknown, b: unknown): boolean {
  const canonical = (value: unknown): string => JSON.stringify(value, (_key, item: unknown) =>
    item && typeof item === 'object' && !Array.isArray(item) ? Object.fromEntries(Object.entries(item).sort(([left], [right]) => left.localeCompare(right))) : item)
  return canonical(a) === canonical(b)
}
type SavedResult = Awaited<ReturnType<typeof readSaved>>

async function readSaved(name: string, expected?: SaveVerification) {
  if (!window.desktop) throw new Error('앱에서만 MY 기구를 확인할 수 있습니다.')
  const details = await window.desktop.readMyMechanismDetails(name).catch((error: unknown) => {
    if (String(error).includes('MY_NOT_FOUND')) throw new GuiMcpError('MODEL_NOT_FOUND', `저장된 MY 기구를 찾을 수 없습니다: ${name}`)
    throw error
  })
  if (expected && (details.name !== expected.name || details.urdf !== expected.urdf || details.mountJoint !== expected.mountJoint)) {
    throw new Error('저장 요청과 현재 저장된 MY 기구가 일치하지 않습니다.')
  }
  if ((expected?.parts && !sameManifest(expected.parts, details.parts)) ||
      (expected?.pose && !sameManifest(expected.pose, details.pose ?? {})) ||
      (expected?.sensors && !sameManifest(expected.sensors, details.sensors ?? []))) {
    throw new Error('저장 요청과 현재 MY 기구의 자세·센서 정보가 일치하지 않습니다.')
  }
  const result = { status: 'saved', name: details.name, modelId: `my:${details.name}`, parts: details.parts, createdAt: details.createdAt, revision: details.revision }
  if (!details.mountJoint) return { ...result, mountAvailable: false }

  const { readSavedMount } = await import('./savedMechanismEdit')
  const mount = readSavedMount(details.urdf, details.mountJoint)
  return {
    ...result, mountAvailable: true, mountJoint: mount.joint, mountLink: mount.parent, childLink: mount.child,
    positionMm: mount.xyz, rotationDeg: mount.rpy
  }
}

async function verifySaved(request: SaveVerification, verifyManifest = false) {
  try {
    const { name, urdf, mountJoint } = request
    return await readSaved(name, verifyManifest ? request : { name, urdf, mountJoint })
  } catch {
    throw new GuiMcpError('OUTCOME_UNKNOWN', `MY 기구 「${request.name}」 저장은 완료됐지만 URDF를 다시 읽어 확인하지 못했습니다. get_saved_my_mechanism으로 확인하세요.`)
  }
}

function rethrowSaveError(failure: unknown, name: string): never {
  if (String(failure).includes('MY_EXISTS')) throw new GuiMcpError('NAME_EXISTS', `같은 이름의 MY 기구가 있습니다: ${name}. 다른 이름으로 다시 저장하세요.`)
  if (String(failure).includes('MY_BUSY')) throw new GuiMcpError('GUI_BUSY', '이 MY 기구를 읽거나 저장하는 중입니다. 잠시 뒤 다시 요청하세요.')
  if (String(failure).includes('MY_CHANGED')) throw new GuiMcpError('SAVED_MECHANISM_CHANGED', '원본 MY 기구가 변경됐습니다. 다시 열어 주세요.')
  throw failure
}

function failedStep(error: unknown) {
  const { code, message } = guiMcpErrorInfo(error)
  return { status: 'failed', code, error: message }
}

function patchedAxes(previous: Triple | undefined, full: Triple | undefined, patch: [number | undefined, number | undefined, number | undefined]): Triple {
  return full ?? [patch[0] ?? previous?.[0] ?? 0, patch[1] ?? previous?.[1] ?? 0, patch[2] ?? previous?.[2] ?? 0]
}

type MountPatch = Omit<Extract<GuiMcpCommand, { kind: 'update_my_mechanism_draft' }>, 'kind' | 'draftId' | 'name'>

function patchMount(mount: MountOn, change: MountPatch): MountOn {
  const { positionPatchMm: xyz, rotationPatchDeg: rpy } = change
  return {
    ...mount,
    link: change.mountLink ?? mount.link,
    xyz: patchedAxes(mount.xyz, change.positionMm, [xyz?.x, xyz?.y, xyz?.z]),
    rpy: patchedAxes(mount.rpy, change.rotationDeg, [rpy?.roll, rpy?.pitch, rpy?.yaw])
  }
}

async function saveEditedMount(
  source: SavedEditSource | SavedMountEditSource, selected: SavedMount, mount: MountOn, name: string, replaceOriginal: boolean, beforeSave: () => void
): Promise<SavedResult> {
  const desktop = window.desktop
  if (!desktop) throw new GuiMcpError('GUI_NOT_READY', '앱에서만 MY 기구를 저장할 수 있습니다.')
  if (!MY_MECHANISM_NAME.test(name)) throw new GuiMcpError('INVALID_ARGUMENTS', 'MY 기구 이름은 영문·숫자·한글·-·_·+ 40자 이하여야 합니다.')
  const { buildSavedEditRequest } = await import('./savedMechanismEdit')
  const request = buildSavedEditRequest(name, source, selected, mount, replaceOriginal)
  beforeSave()
  try {
    await desktop.saveEditedMyMechanism(request)
  } catch (failure) {
    rethrowSaveError(failure, name)
  }
  forgetAssets(`my:${name}`)
  return verifySaved(request)
}

function PreviewDialog(props: {
  draft: AssemblyDraft
  onClose: () => void
  closeReason: () => 'unsaved_edits' | 'operation_pending'
  setMount: (mount: MountOn) => void
  setName: (name: string) => void
  bindSaver: (id: string, saver: DraftSaver | null) => void
  ready: () => void
  failed: () => void
  error: string | null
}): ReactElement {
  const { draft } = props
  const { mount } = draft
  const bindSaver = useCallback((saver: DraftSaver | null) => props.bindSaver(draft.id, saver), [props.bindSaver, draft.id])
  const base: Mechanism = { id: mount.id, model: draft.base.name, name: draft.base.name, links: [], control: { state: 'none', port: null } }
  const attachment: Mechanism = { ...base, id: `${mount.id}:attachment`, model: draft.attachment.name, name: draft.attachment.name, parent: mount }
  return (
    <Dialog panelId="my_mechanism_draft" closeReason={props.closeReason} title="MY 기구 장착 미리보기" subtitle={`${draft.base.name} + ${draft.attachment.name} · ${mount.link}`} className="mcp-mechanism-draft" onClose={props.onClose}>
      {props.error ? <ErrorText>{props.error}</ErrorText> : (
        <Suspense fallback={<p role="status">3D 미리보기를 여는 중…</p>}>
          <MechanismView
            mechanism={base}
            kind={draft.base.id}
            groups={[]}
            mounted={[{ mechanism: attachment, kind: draft.attachment.id, groups: [] }]}
            onMount={(_id, next) => { if (next) props.setMount(next) }}
            onAttach={() => {}}
            live={() => false}
            values={{}}
            sensorPins={false}
            draft={{ name: draft.name, setName: props.setName, bindSaver, ready: props.ready, failed: props.failed }}
          />
        </Suspense>
      )}
    </Dialog>
  )
}

function SavedPreviewDialog(props: {
  preview: SavedPreview
  onClose: () => void
  ready: () => void
  failed: () => void
  error: string | null
}): ReactElement {
  const { preview } = props
  const mechanism: Mechanism = {
    id: preview.id, name: preview.name, model: preview.modelId, links: [],
    control: { state: 'none', port: null }
  }
  return (
    <Dialog panelId="saved_my_mechanism_preview" title="저장된 MY 기구 미리보기" subtitle={preview.name} className="mcp-mechanism-draft mcp-saved-preview" onClose={props.onClose}>
      {props.error ? <ErrorText>{props.error}</ErrorText> : (
        <Suspense fallback={<p role="status">3D 미리보기를 여는 중…</p>}>
          <MechanismView
            mechanism={mechanism}
            kind={preview.modelId}
            groups={[]}
            onAttach={() => {}}
            live={() => false}
            values={{}}
            sensorPins={false}
            savedPreview={{ ready: props.ready, failed: props.failed }}
          />
        </Suspense>
      )}
    </Dialog>
  )
}

export function McpGui(props: {
  openPanel: (panel: GuiPanel, expiresAt: number) => void | Promise<void>
  fullscreenInProgress: () => boolean
  closePanels: ReturnType<typeof createGuiPanels>['close']
  closeTab: (tabId: string) => unknown
  addPresetMechanism: (modelId: string, expiresAt: number) => Promise<unknown>
  showWorkspaceMechanism: (mechanismId: string, view: 'mechanism' | 'dashboard', expiresAt: number) => Promise<unknown>
  setWorkspaceMechanismOrientation: (mechanismId: string, orientation: GuiMcpMechanismOrientation, expiresAt: number,
    ensureCurrent: () => void) => Promise<unknown>
  renameWorkspaceMechanism: (mechanismId: string, name: string, expiresAt: number) => Promise<unknown>
  assignMechanismFeedback: (command: Extract<GuiMcpCommand, { kind: 'assign_mechanism_feedback' }>, expiresAt: number,
    ensureCurrent: () => void) => Promise<unknown>
  fillMyMechanismSensorSlot: (command: Extract<GuiMcpCommand, { kind: 'fill_my_mechanism_sensor_slot' }>,
    modelId: string, sensor: MySensorInfo, expiresAt: number) => Promise<unknown>
  removeWorkspaceMechanism: (mechanismId: string) => unknown
  captureWorkspaceAssembly: (mechanismId: string, expiresAt: number) =>
    Promise<import('./myMechanismSave').WorkspaceAssemblySnapshot>
  changeWorkspaceMount: (command: GuiMcpWorkspaceMountCommand, expiresAt: number, verified?: { modelId: string; link: string }) => Promise<unknown>
  getContext: () => GuiMcpContext
  updateOperationsPanel: (command: Extract<GuiMcpCommand, { kind: 'update_operations_panel' }>) => GuiMcpOperationsPanel
  createDashboard: () => unknown
  getDashboard: (tabId?: string) => unknown
  updateDashboard: (tabId: string | undefined, edit: GuiMcpDashboardEdit) => unknown
  showTab: (tabId: string) => unknown
  showDashboardMiniMechanism: () => unknown
  updateFloatingWidget: ReturnType<typeof createGuiPanels>['updateWidget']
  openRecordingAt: (recordingId: string, eventIndex: number, ensureCurrent: () => void) => Promise<unknown>
  openFullRecording: (recordingId: string, ensureCurrent: () => void) => Promise<unknown>
  controlRecordingPlayback: (command: GuiMcpPlaybackCommand) => unknown
  importRecordingCsv: (source: 'csv' | 'file' | 'folder', expiresAt: number, ensureCurrent: () => void) => Promise<unknown>
  exportRecordingCsv: (expiresAt: number) => Promise<unknown>
  returnToLive: () => void
  hasWorkspaceModel: (name: string) => boolean
  invalidateWorkspaceModel: (name: string) => void
  openWorkspace: (name: string, expiresAt: number, reloadModel?: boolean) => Promise<unknown>
  showMockTipSensor: (name: string, tip: 1 | 2, link: string, expiresAt: number, ensureAvailable: () => void) => Promise<unknown>
  getLiveChartSeries: (command: Extract<GuiMcpCommand, { kind: 'get_live_chart_series' }>) => unknown
  renameSensorBoard: (boardKey: string, name: string) => unknown
  removeSensorBoard: (boardKey: string, expiresAt: number) => Promise<unknown>
  showCollectorDashboard: (boardKey: string) => string
  showSensorView: (selector: GuiMcpSensorSnapshotSelector, includeSnapshot: boolean) => unknown
  getSensorSnapshot: (selector: GuiMcpSensorSnapshotSelector) => unknown
  getDisplayDeadband: () => { counts: number; unit: 'counts' }
  setDisplayDeadband: (counts: number) => { counts: number; unit: 'counts' }
  showSensorMonitor3d: (selector: GuiMcpSensorSnapshotSelector, expiresAt: number, ensureCurrent: () => void) => Promise<unknown>
  getSensorGroupMechanismModel: (mechanismId: string) => ModelId
  /** Links other sensor groups on the mechanism are mounted on (their default spots are taken). */
  getTakenLinks: (mechanismId: string, groupId: string) => string[]
  openSensorPlacement: (groupId: string, mechanismId: string, expiresAt: number) => Promise<unknown>
  changeSensorGroup: (command: GuiMcpSensorGroupCommand, expiresAt: number, verifiedModel?: ModelId) => Promise<unknown>
}): ReactElement | null {
  const [draft, setDraft] = useState<Draft | null>(null)
  const [savedPreview, setSavedPreview] = useState<SavedPreview | null>(null)
  const [error, setError] = useState<string | null>(null)
  const handlers = useRef(props)
  handlers.current = props
  const previewActive = useRef(false)
  const current = useRef<Draft | null>(null)
  const currentSaved = useRef<SavedPreview | null>(null)
  const rendered = useRef(false)
  const pending = useRef<{ expiresAt: number; timer: ReturnType<typeof setTimeout>; resolve: (result: unknown) => void; reject: (error: Error) => void } | null>(null)
  const saver = useRef<DraftSaver | null>(null)
  const savedSaving = useRef(false)
  const replace = useCallback((next: Draft | null): void => {
    current.current = next
    setDraft(next)
  }, [])
  const replaceSaved = useCallback((next: SavedPreview | null): void => {
    currentSaved.current = next
    setSavedPreview(next)
  }, [])
  const takePending = useCallback(() => {
    const waiter = pending.current
    pending.current = null
    if (waiter) {
      clearTimeout(waiter.timer)
      previewActive.current = false
    }
    return waiter
  }, [])
  const close = useCallback((reason: string): void => {
    takePending()?.reject(new Error(reason))
    rendered.current = false
    saver.current = null
    replace(null)
    replaceSaved(null)
  }, [takePending, replace, replaceSaved])
  const settleReady = useCallback((): void => {
    const active = current.current
    const waiter = pending.current
    if (!active || !waiter || !rendered.current || (active.kind === 'assembly' && !saver.current)) return
    if (Date.now() >= waiter.expiresAt) return close(timeout().message)
    takePending()?.resolve(describeDraft(active, 'preview_open'))
  }, [close, takePending])
  const bindSaver = useCallback((id: string, next: DraftSaver | null): void => {
    if (current.current?.id !== id) return
    saver.current = next
    settleReady()
  }, [settleReady])
  const saveEditedDraft = useCallback(async (
    active: SavedMechanismDraft, name: string, replaceOriginal: boolean, ensureCurrent: () => void
  ): Promise<SavedResult> => {
    if (savedSaving.current) throw new GuiMcpError('GUI_BUSY', 'MY 기구를 저장 중입니다.')
    savedSaving.current = true
    try {
      const { updatedSavedAssets } = await import('./savedMechanismEdit')
      const result = await saveEditedMount(active.source, active.selected, active.mount, name, replaceOriginal, () => {
        ensureCurrent()
        if (current.current?.id !== active.id) throw new GuiMcpError('DRAFT_NOT_FOUND', '열려 있는 MY 기구 초안을 찾을 수 없습니다.')
      })
      if (replaceOriginal) handlers.current.invalidateWorkspaceModel(name)
      if (current.current?.id === active.id) {
        replace(replaceOriginal ? {
          ...active,
          source: { ...active.source, assets: updatedSavedAssets(active.source, active.selected, active.mount), revision: result.revision, createdAt: result.createdAt },
          selected: { ...active.selected, xyz: active.mount.xyz ?? active.selected.xyz, rpy: active.mount.rpy ?? active.selected.rpy }
        } : { ...active, name })
      }
      return result
    } catch (failure) {
      return rethrowSaveError(failure, name)
    } finally {
      savedSaving.current = false
    }
  }, [replace])
  useEffect(() => {
    let connected = true
    const busy = (panel?: string): Error => new GuiMcpError('GUI_BUSY', panel
      ? `열린 창 ${panel}을(를) 먼저 닫으세요. close_gui_panel로 닫을 수 있는지 확인하세요.`
      : '다른 GUI 작업이 처리 중입니다.')
    const ensureAvailable = (allowReplay = false, replaceablePreview?: SavedPreview | null, allowOperations = false): void => {
      if (!connected) throw new GuiMcpError('GUI_NOT_READY', 'GUI 연결이 끝났습니다.')
      if (handlers.current.fullscreenInProgress()) throw busy()
      const context = handlers.current.getContext()
      const ownPreview = replaceablePreview && currentSaved.current === replaceablePreview && !current.current
      const blocker = context.openPanels.find((panel) =>
        blocksGuiInteraction(panel) && !(ownPreview && panel.id === 'saved_my_mechanism_preview') &&
          !(allowOperations && panel.id === 'operations' && panel.kind === 'dialog'))
      if (blocker) throw busy(blocker.id)
      if (!allowReplay && context.replaying) {
        throw new GuiMcpError('GUI_BUSY', '기록 재생 중입니다. 실시간으로 돌아온 뒤 다시 실행하세요.')
      }
    }
    const selectedName = (name?: string, visibleName?: string): string => {
      const resolved = name ?? visibleName ?? handlers.current.getContext().selectedMechanism?.savedName
      if (!resolved) throw new GuiMcpError('TARGET_REQUIRED', 'MY 기구 이름을 지정하거나 작업 공간에서 저장된 MY 기구를 선택하세요.')
      return resolved
    }
    const unsubscribe = window.desktop?.onMcpGuiCommand?.(trackMcpCommands(async (command, expiresAt) => {
      const ensureCurrent = (): void => {
        if (!connected) throw new GuiMcpError('GUI_NOT_READY', 'GUI 연결이 끝났습니다.')
        if (Date.now() >= expiresAt) throw timeout()
      }
      const revealDeadline = expiresAt - 500
      const revealSaved = async (result: SavedResult) => {
        try {
          ensureCurrent()
          if (Date.now() >= revealDeadline) throw timeout()
          if (previewActive.current) throw busy()
          ensureAvailable()
        } catch (error) {
          return { ...result, workspace: failedStep(error) }
        }
        previewActive.current = true
        try {
          const workspace = await handlers.current.openWorkspace(result.name, revealDeadline)
          return { ...result, workspace }
        } catch (error) {
          return { ...result, workspace: failedStep(error) }
        } finally {
          previewActive.current = false
        }
      }
      const openValidatedWorkspace = async (name: string, deadline: number): Promise<unknown> => {
        let inWorkspace = handlers.current.hasWorkspaceModel(name)
        if (inWorkspace) {
          await readSavedMountLinks(name)
          inWorkspace = handlers.current.hasWorkspaceModel(name)
        }
        if (!inWorkspace) {
          const { modelId } = await loadSavedPreview(name)
          const [assets, { createRobotModel }] = await Promise.all([loadAssets(modelId), import('../../viewer/robotModel')])
          ensureCurrent()
          // Validate the model before it is added to the workspace.
          createRobotModel(modelId, assets)
        }
        ensureCurrent()
        ensureAvailable()
        if (Date.now() >= deadline) throw timeout()
        return handlers.current.openWorkspace(name, deadline)
      }
      ensureCurrent()
      const visiblePreview = currentSaved.current
      if (command.kind === 'get_gui_context') {
        const context = handlers.current.getContext()
        return {
          ...context,
          modal: context.modal ?? (current.current ? 'my_mechanism_draft' : currentSaved.current ? 'saved_my_mechanism_preview' : null),
          savedPreview: visiblePreview ? { name: visiblePreview.name, modelId: visiblePreview.modelId } : null,
          activeDraft: current.current ? describeDraft(current.current, rendered.current ? 'preview_open' : 'preview_loading') : null
        }
      }
      if (command.kind === 'list_mechanism_presets') return { models: await catalog() }
      if (command.kind === 'get_mechanism_model') {
        const model = exactPreset(command.modelId) ?? findModel(await catalog(), command.modelId)
        const { info, definition } = await inspect(model)
        if (!model.id.startsWith('my:')) return info
        const feedbackParts = resolveMyFeedbackParts(definition.urdf, definition.feedbackParts)
          .map((part) => ({ partId: feedbackPartId(part), ...part }))
        return { ...info, sensorSlots: definition.sensors ?? [], feedbackParts }
      }
      if (command.kind === 'get_saved_my_mechanism') return readSaved(command.name)
      if (command.kind === 'get_dashboard_layout') return handlers.current.getDashboard(command.tabId)
      if (command.kind === 'create_dashboard_tab') {
        ensureAvailable(true)
        return handlers.current.createDashboard()
      }
      if (command.kind === 'update_dashboard_layout') {
        ensureAvailable(true)
        return handlers.current.updateDashboard(command.tabId, command.edit)
      }
      if (command.kind === 'show_gui_tab') {
        ensureAvailable(true)
        return handlers.current.showTab(command.tabId)
      }
      if (command.kind === 'show_dashboard_mini_mechanism') {
        ensureAvailable(true)
        return handlers.current.showDashboardMiniMechanism()
      }
      if (command.kind === 'update_floating_widget') {
        ensureAvailable(true)
        return handlers.current.updateFloatingWidget(command.panelId, command)
      }
      if (command.kind === 'get_live_chart_series') return handlers.current.getLiveChartSeries(command)
      if (command.kind === 'get_gui_sensor_snapshot') return handlers.current.getSensorSnapshot(command)
      if (command.kind === 'get_display_deadband') return handlers.current.getDisplayDeadband()
      if (command.kind === 'set_display_deadband') {
        ensureAvailable(true)
        return handlers.current.setDisplayDeadband(command.counts)
      }
      if (command.kind === 'show_sensor_monitor_3d') {
        ensureAvailable()
        return handlers.current.showSensorMonitor3d(command, expiresAt, () => {
          ensureCurrent()
          ensureAvailable()
        })
      }
      if (command.kind === 'open_sensor_placement') {
        ensureAvailable()
        const opened = await handlers.current.openSensorPlacement(command.groupId, command.mechanismId, expiresAt)
        ensureCurrent()
        if (!handlers.current.getContext().openPanels.some(({ id }) => id === 'sensor_placement')) {
          throw new GuiMcpError('OUTCOME_UNKNOWN', '센서 부착 창이 열려 있는지 확인하지 못했습니다.')
        }
        return opened
      }
      if (command.kind === 'attach_sensor_group') {
        ensureAvailable()
        const modelId = handlers.current.getSensorGroupMechanismModel(command.mechanismId)
        if (command.placement === 'default') {
          // The same next free default spot as 센서 부착's 기본 위치, from the model's geometry.
          // A MY 기구 has them when it carries an AG95 gripper or ORCA hand.
          const [assets, { createRobotModel }, { defaultSpots, nextDefaultMount }] = await Promise.all([
            loadAssets(modelId), import('../../viewer/robotModel'), import('../../viewer/defaultMounts')
          ])
          ensureCurrent()
          ensureAvailable()
          const model = createRobotModel(modelId, assets)
          const spots = defaultSpots(model)
          if (!spots.length) throw new GuiMcpError('INVALID_ARGUMENTS', '이 기구에는 기본 위치가 없습니다. link·face·positionMm·rotationDeg로 지정하세요.')
          const next = nextDefaultMount(model, handlers.current.getTakenLinks(command.mechanismId, command.groupId), spots)
          if (!next) throw new GuiMcpError('INVALID_ARGUMENTS', '기본 위치가 모두 차 있습니다. link·face·positionMm·rotationDeg로 지정하세요.')
          const { link, face, position, rotation } = next.mount
          const explicit = { kind: command.kind, groupId: command.groupId, mechanismId: command.mechanismId, link, face: face as '+X', positionMm: position, rotationDeg: rotation }
          return { ...(await handlers.current.changeSensorGroup(explicit, expiresAt, modelId) as object), defaultSpot: next.label }
        }
        const { info } = await inspect(exactPreset(modelId) ?? { id: modelId, name: modelId, maker: 'MY 기구' })
        ensureCurrent()
        ensureAvailable()
        if (!command.link || !info.mountLinks.includes(command.link)) throw new GuiMcpError('INVALID_ARGUMENTS', '기구의 URDF에서 장착 링크를 찾을 수 없습니다.')
        return handlers.current.changeSensorGroup(command, expiresAt, modelId)
      }
      if (command.kind === 'create_sensor_group' || command.kind === 'update_sensor_group' || command.kind === 'assign_sensor_group' ||
          command.kind === 'unassign_sensor_group' || command.kind === 'remove_sensor_group') {
        ensureAvailable()
        return handlers.current.changeSensorGroup(command, expiresAt)
      }
      if (command.kind === 'close_gui_panel') {
        const panel = canonicalGuiPanelId(command.panel)
        if (handlers.current.fullscreenInProgress() && (panel === 'exhibit' || panel === 'top' || panel === 'all')) throw busy()
        return handlers.current.closePanels(panel, command.discardUnsaved ?? false, ensureCurrent, expiresAt)
      }
      if (command.kind === 'update_operations_panel') {
        ensureAvailable(true, undefined, true)
        return flushSync(() => handlers.current.updateOperationsPanel(command))
      }
      if (command.kind === 'open_gui_panel') {
        const { panel } = command
        const open = () => handlers.current.getContext().openPanels.some(({ id }) => id === panel)
        const alreadyOpen = open()
        if (alreadyOpen && panel !== 'exhibit') return { status: 'already_open', panel }
        if (!alreadyOpen) {
          if (previewActive.current) throw busy()
          ensureAvailable(panel === 'recordings' || panel === 'operations')
        }
        if (panel === 'exhibit') {
          await handlers.current.openPanel(panel, expiresAt)
          ensureCurrent()
        } else {
          flushSync(() => handlers.current.openPanel(panel, expiresAt))
        }
        if (!open()) throw new GuiMcpError('OUTCOME_UNKNOWN', `창 ${panel}이(가) 열렸는지 확인하지 못했습니다.`)
        return { status: alreadyOpen ? 'already_open' : 'opened', panel }
      }
      if (command.kind === 'close_gui_tab') {
        ensureAvailable(true)
        return handlers.current.closeTab(command.tabId)
      }
      if (command.kind === 'attach_workspace_mechanism') {
        ensureAvailable()
        const parent = handlers.current.getContext().mechanisms.find(({ id }) => id === command.parentMechanismId)
        if (!parent?.modelId) throw new GuiMcpError('MODEL_NOT_FOUND', '작업 공간의 부모 기구와 3D 모델을 확인하세요.')
        const { info } = await inspect(exactPreset(parent.modelId) ?? { id: parent.modelId as ModelId, name: parent.name, maker: 'MY 기구' })
        ensureCurrent()
        ensureAvailable()
        if (!info.mountLinks.includes(command.link)) throw new GuiMcpError('INVALID_ARGUMENTS', '부모 기구의 URDF에서 장착 링크를 찾을 수 없습니다.')
        return handlers.current.changeWorkspaceMount(command, expiresAt, { modelId: parent.modelId, link: command.link })
      }
      if (command.kind === 'update_workspace_mount' || command.kind === 'detach_workspace_mechanism') {
        ensureAvailable()
        return handlers.current.changeWorkspaceMount(command, expiresAt)
      }
      if (command.kind === 'remove_workspace_mechanism') {
        ensureAvailable()
        return handlers.current.removeWorkspaceMechanism(command.mechanismId)
      }
      if (command.kind === 'add_preset_mechanism') {
        ensureAvailable()
        return handlers.current.addPresetMechanism(command.modelId, expiresAt)
      }
      if (command.kind === 'show_workspace_mechanism') {
        ensureAvailable()
        return handlers.current.showWorkspaceMechanism(command.mechanismId, command.view ?? 'mechanism', expiresAt)
      }
      if (command.kind === 'set_workspace_mechanism_orientation') {
        ensureAvailable()
        return handlers.current.setWorkspaceMechanismOrientation(command.mechanismId, command.orientation, expiresAt, () => {
          ensureCurrent()
          ensureAvailable()
        })
      }
      if (command.kind === 'rename_workspace_mechanism') {
        ensureAvailable()
        return handlers.current.renameWorkspaceMechanism(command.mechanismId, command.name, expiresAt)
      }
      if (command.kind === 'assign_mechanism_feedback') {
        ensureAvailable()
        return handlers.current.assignMechanismFeedback(command, expiresAt, () => {
          ensureCurrent()
          ensureAvailable()
        })
      }
      if (command.kind === 'fill_my_mechanism_sensor_slot') {
        ensureAvailable()
        const modelId = handlers.current.getSensorGroupMechanismModel(command.mechanismId)
        if (!modelId.startsWith('my:') || !window.desktop) throw new GuiMcpError('MODEL_NOT_FOUND', '작업 공간의 MY 기구를 지정하세요.')
        const saved = await window.desktop.readMyMechanismDetails(modelId.slice(3))
        ensureCurrent()
        ensureAvailable()
        const sensor = saved.sensors?.find(({ link }) => link === command.slotLink)
        if (!sensor) throw new GuiMcpError('INVALID_ARGUMENTS', '저장된 MY 기구에서 센서 자리 링크를 찾을 수 없습니다.')
        return handlers.current.fillMyMechanismSensorSlot(command, modelId, sensor, expiresAt)
      }
      if (command.kind === 'return_to_live') {
        if (handlers.current.getContext().replaying) {
          ensureAvailable(true)
          handlers.current.returnToLive()
        }
        return { status: 'live' }
      }
      if (command.kind === 'save_workspace_mechanism') {
        ensureAvailable()
        const desktop = window.desktop
        if (!desktop) throw new GuiMcpError('GUI_NOT_READY', '앱에서만 MY 기구를 저장할 수 있습니다.')
        const assembly = await handlers.current.captureWorkspaceAssembly(command.mechanismId, expiresAt)
        const { buildMyMechanismSaveRequest } = await import('./myMechanismSave')
        const request = await buildMyMechanismSaveRequest(command.name, assembly.base, assembly.attachment)
        ensureCurrent()
        ensureAvailable()
        try {
          await desktop.saveMyMechanism(request)
        } catch (failure) {
          rethrowSaveError(failure, request.name)
        }
        return { ...await verifySaved(request, true), mechanismId: command.mechanismId, sensorCount: request.sensors.length }
      }
      if (command.kind === 'compose_save_my_mechanism') {
        const desktop = window.desktop
        if (!desktop) throw new Error('앱에서만 MY 기구를 저장할 수 있습니다.')
        const [{ draft: assembly, baseDefinition, attachmentDefinition }, { buildMyMechanismSaveRequest, loadDefaultMechanismPose }] = await Promise.all([
          prepare(command), import('./myMechanismSave')
        ])
        const [basePose, attachmentPose] = await Promise.all([
          loadDefaultMechanismPose(assembly.base.id, baseDefinition), loadDefaultMechanismPose(assembly.attachment.id, attachmentDefinition)
        ])
        const request = await buildMyMechanismSaveRequest(assembly.name,
          { kind: assembly.base.id, pose: basePose, definition: baseDefinition },
          { kind: assembly.attachment.id, pose: attachmentPose, mount: assembly.mount, definition: attachmentDefinition }
        )
        ensureCurrent()
        try {
          await desktop.saveMyMechanism(request)
        } catch (failure) {
          rethrowSaveError(failure, request.name)
        }
        forgetAssets(`my:${request.name}`)
        const result = await verifySaved(request)
        return command.openInWorkspace ? revealSaved(result) : result
      }
      if (command.kind === 'edit_save_my_mechanism') {
        const name = selectedName(command.sourceName, visiblePreview?.name)
        const { loadSavedMountEdit } = await import('./savedMechanismEdit')
        const { source, mount } = await loadSavedMountEdit(name, command.mountJoint)
        const initial = { id: source.modelId, link: mount.parent, xyz: mount.xyz, rpy: mount.rpy }
        const result = await saveEditedMount(source, mount, patchMount(initial, command), command.name, false, ensureCurrent)
        if (!command.openInWorkspace) return result
        if (visiblePreview && currentSaved.current === visiblePreview && !previewActive.current &&
            !handlers.current.getContext().replaying && !handlers.current.getContext().openPanels.some((panel) =>
              blocksGuiInteraction(panel) && panel.id !== 'saved_my_mechanism_preview')) {
          flushSync(() => close('저장된 MY 기구 미리보기를 닫았습니다.'))
        }
        return revealSaved(result)
      }
      if ('draftId' in command) {
        const active = current.current
        if (!active || active.id !== command.draftId) throw new GuiMcpError('DRAFT_NOT_FOUND', '열려 있는 MY 기구 초안을 찾을 수 없습니다.')
        if (command.kind === 'get_my_mechanism_draft') return describeDraft(active, rendered.current ? 'preview_open' : 'preview_loading')
        if (saver.current?.busy() || savedSaving.current) throw busy()
        if (command.kind === 'cancel_my_mechanism_draft') {
          flushSync(() => close('MY 기구 초안을 닫았습니다.'))
          return { status: 'cancelled', draftId: active.id }
        }
        if (!rendered.current || (active.kind === 'assembly' && !saver.current)) throw new GuiMcpError('GUI_NOT_READY', 'MY 기구 미리보기가 준비되지 않았습니다.')
        if (command.kind === 'update_my_mechanism_draft') {
          const link = command.mountLink ?? active.mount.link
          if (active.kind === 'saved' && link !== active.selected.parent) throw new GuiMcpError('INVALID_ARGUMENTS', '저장된 기구의 장착 링크는 유지해야 합니다.')
          if (active.kind === 'assembly' && !active.mountLinks.includes(link)) {
            throw new GuiMcpError('INVALID_ARGUMENTS', `${active.base.name}에서 장착할 링크를 찾을 수 없습니다: ${link}`)
          }
          const next: Draft = {
            ...active,
            name: command.name ?? active.name,
            mount: patchMount(active.mount, command)
          }
          replace(next)
          return describeDraft(next, 'draft_updated')
        }
        const replacing = command.kind === 'replace_saved_my_mechanism'
        if (replacing && active.kind !== 'saved') {
          throw new GuiMcpError('INVALID_ARGUMENTS', '저장된 기구를 다시 연 초안에서만 원본을 교체할 수 있습니다.')
        }
        const name = replacing && active.kind === 'saved' ? active.source.name : ('name' in command ? command.name : undefined) ?? active.name
        let result: SavedResult
        try {
          if (active.kind === 'saved') result = await saveEditedDraft(active, name, replacing, ensureCurrent)
          else result = await saver.current!.save(name, active.mount, () => {
            ensureCurrent()
            if (current.current?.id !== active.id) throw new GuiMcpError('DRAFT_NOT_FOUND', 'MY 기구 초안이 닫혔습니다.')
          }, async (request) => {
            const result = await verifySaved(request)
            if (current.current?.id === active.id) replace({ ...active, name })
            return result
          }) as SavedResult
        } catch (failure) {
          rethrowSaveError(failure, name)
        }
        if ((command.closeDraft || command.openInWorkspace) && current.current?.id === active.id) {
          flushSync(() => close('저장된 MY 기구 초안을 닫았습니다.'))
        }
        return command.openInWorkspace ? revealSaved(result) : result
      }
      if (previewActive.current) throw busy()
      if (visiblePreview &&
        (command.kind === 'open_saved_my_mechanism_in_workspace' || command.kind === 'show_mock_tip_sensor' || command.kind === 'edit_saved_my_mechanism')) {
        ensureAvailable(false, visiblePreview)
        flushSync(() => close('저장된 MY 기구 미리보기를 닫았습니다.'))
      }
      if (command.kind === 'rename_sensor_board') {
        ensureAvailable()
        return handlers.current.renameSensorBoard(command.boardKey, command.name)
      }
      if (command.kind === 'remove_sensor_board') {
        ensureAvailable()
        return handlers.current.removeSensorBoard(command.boardKey, expiresAt)
      }
      if (command.kind === 'show_collector_dashboard') {
        ensureAvailable()
        const tabId = handlers.current.showCollectorDashboard(command.boardKey)
        if (handlers.current.getContext().activeTab?.id !== tabId) {
          throw new GuiMcpError('OUTCOME_UNKNOWN', '수집 보드 탭이 열렸는지 확인하지 못했습니다.')
        }
        return { status: 'board_dashboard_open', boardKey: command.boardKey, tabId }
      }
      if (command.kind === 'show_sensor_view') {
        ensureAvailable(true)
        return handlers.current.showSensorView(command, command.includeSnapshot ?? false)
      }
      if (command.kind === 'play_recording' || command.kind === 'pause_recording' || command.kind === 'seek_recording') {
        ensureAvailable(true)
        return handlers.current.controlRecordingPlayback(command)
      }
      if (command.kind === 'open_recording_at' || command.kind === 'open_recording' ||
          command.kind === 'import_recording_csv' || command.kind === 'export_recording_csv') {
        ensureAvailable(true)
        previewActive.current = true
        const check = (): void => {
          ensureCurrent()
          ensureAvailable(true)
        }
        try {
          if (command.kind === 'export_recording_csv') return await handlers.current.exportRecordingCsv(expiresAt)
          if (command.kind === 'import_recording_csv') return await handlers.current.importRecordingCsv(command.source ?? 'csv', expiresAt, check)
          if (command.kind === 'open_recording') return await handlers.current.openFullRecording(command.recordingId, check)
          return await handlers.current.openRecordingAt(command.recordingId, command.eventIndex, check)
        } finally {
          previewActive.current = false
        }
      }
      const replaceablePreview = command.kind === 'show_saved_my_mechanism' || command.kind === 'prepare_my_mechanism'
        ? visiblePreview : null
      ensureAvailable(false, replaceablePreview)
      if (command.kind === 'show_mock_tip_sensor') {
        previewActive.current = true
        try {
          const { tip } = command
          const name = selectedName(command.name, visiblePreview?.name)
          const mountLinks = await readSavedMountLinks(name)
          const link = `ag95_gripper_finger${tip}_finger_tip_link`
          if (!mountLinks.includes(link)) throw new Error(`저장된 MY 기구에 AG95 손끝 링크가 없습니다: ${link}`)
          const check = (): void => { ensureCurrent(); ensureAvailable() }
          check()
          if (!command.openInWorkspace) return await handlers.current.showMockTipSensor(name, tip, link, expiresAt, check)
          let workspace: unknown
          try {
            workspace = await openValidatedWorkspace(name, revealDeadline)
          } catch (error) {
            return { workspace: failedStep(error), monitor: { status: 'skipped' } }
          }
          try {
            if (Date.now() >= revealDeadline) throw timeout()
            const monitor = await handlers.current.showMockTipSensor(name, tip, link, revealDeadline, check)
            return { workspace, monitor }
          } catch (error) {
            return { workspace, monitor: failedStep(error) }
          }
        } finally {
          previewActive.current = false
        }
      }
      if (command.kind === 'open_saved_my_mechanism_in_workspace') {
        previewActive.current = true
        try {
          return await openValidatedWorkspace(command.name, expiresAt)
        } finally {
          previewActive.current = false
        }
      }
      previewActive.current = true
      let next: { draft: Draft } | { saved: SavedPreview }
      try {
        next = command.kind === 'show_saved_my_mechanism'
          ? { saved: await loadSavedPreview(command.name) }
          : command.kind === 'edit_saved_my_mechanism'
            ? { draft: await prepareSavedEdit(selectedName(command.name, visiblePreview?.name), command.mountJoint) }
            : { draft: (await prepare(command)).draft }
        ensureCurrent()
        if (replaceablePreview && currentSaved.current !== replaceablePreview) throw busy()
        ensureAvailable(false, replaceablePreview)
      } catch (failure) {
        previewActive.current = false
        throw failure
      }
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          if (pending.current?.timer === timer) close(timeout().message)
        }, Math.max(0, expiresAt - Date.now()))
        pending.current = { expiresAt, timer, resolve, reject }
        setError(null)
        if ('draft' in next) {
          if (replaceablePreview) replaceSaved(null)
          replace(next.draft)
        }
        else replaceSaved(next.saved)
      })
    }))
    return () => {
      connected = false
      unsubscribe?.()
      takePending()?.reject(new Error('GUI 연결이 끝났습니다.'))
    }
  }, [close, replace, replaceSaved, takePending, saveEditedDraft])

  if (savedPreview) return (
    <SavedPreviewDialog
      key={savedPreview.id}
      preview={savedPreview}
      error={error}
      onClose={() => {
        if (currentSaved.current?.id === savedPreview.id) close('미리보기 창을 닫았습니다.')
      }}
      ready={() => {
        if (currentSaved.current?.id !== savedPreview.id) return
        if (pending.current && Date.now() >= pending.current.expiresAt) return close(timeout().message)
        takePending()?.resolve({ status: 'preview_open', name: savedPreview.name, modelId: savedPreview.modelId })
      }}
      failed={() => {
        if (currentSaved.current?.id !== savedPreview.id) return
        const message = '저장된 MY 기구를 렌더링하지 못했습니다.'
        takePending()?.reject(new Error(message))
        setError(message)
      }}
    />
  )
  if (!draft) return null
  const draftView = {
    error,
    closeReason: (): 'operation_pending' | 'unsaved_edits' =>
      saver.current?.busy() || savedSaving.current ? 'operation_pending' : 'unsaved_edits',
    onClose: () => {
      if (!saver.current?.busy() && !savedSaving.current) close('미리보기 창을 닫았습니다.')
    },
    setMount: (mount: MountOn) => {
      const active = current.current
      if (active?.id === draft.id && !saver.current?.busy() && !savedSaving.current) replace({ ...active, mount })
    },
    setName: (name: string) => {
      const active = current.current
      if (active?.id === draft.id && !saver.current?.busy() && !savedSaving.current) replace({ ...active, name })
    },
    ready: () => {
      if (current.current?.id !== draft.id) return
      rendered.current = true
      settleReady()
    },
    failed: () => {
      if (current.current?.id !== draft.id) return
      const message = '기구 장착 미리보기를 렌더링하지 못했습니다.'
      rendered.current = false
      takePending()?.reject(new Error(message))
      setError(message)
    }
  }
  if (draft.kind === 'saved') return (
    <Suspense fallback={<GuiPanel id="my_mechanism_draft" title="MY 기구 편집" kind="dialog"
      close={draftView.onClose} closeReason={draftView.closeReason} />}>
      <SavedEditDialog
        {...draftView}
        draft={draft}
        onSave={async () => {
          const active = current.current
          if (active?.kind !== 'saved' || active.id !== draft.id) throw new GuiMcpError('DRAFT_NOT_FOUND', '열려 있는 MY 기구 초안을 찾을 수 없습니다.')
          return saveEditedDraft(active, active.name, false, () => {})
        }}
      />
    </Suspense>
  )
  return (
    <PreviewDialog
      {...draftView}
      draft={draft}
      bindSaver={bindSaver}
    />
  )
}
