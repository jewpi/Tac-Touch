// 기구 뷰 (mechanism tab › 기구) with the S15P31C105-36 model: orbit camera, view cube, link highlight,
// a 조작 panel of joint sliders and the sensors attached in 센서 부착. Dropping a sensor here starts 센서 부착;
// clicking an attached one reopens it to adjust the placement.
// Display only: poses are not sent to the gripper or the core.

import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore, type DragEvent, type ReactElement, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import * as THREE from 'three'
import { feedbackPartId, type MyFeedbackPart } from '../../../../shared/myFeedback'
import { channelRange, mechanismKind, visualOf, type Mechanism, type MountOn, type SensorGroup, type SlotSource, type Values } from '../../state/app'
import { forgetAssets, loadAssets, MY_MECHANISM_NAME } from '../../viewer/assets'
import { SENSOR_LINK } from '../../viewer/composeUrdf'
import { createRobotModel, modelLabel, mountViewCube, ORIENTATIONS, type ModelAssets, type ModelKind, type RobotModel } from '../../viewer/robotModel'
import { getMechanismOrientation, setMechanismOrientation, subscribeMechanismOrientation } from '../../viewer/displayOrientation'
import { mountedSensorsKey, showMounted, showSlots } from '../../viewer/sensorMesh'
import { createStage } from '../../viewer/stage'
import { poses, views, type View } from '../../viewer/viewMemory'
import { ControlIcon, MechanismIcon } from '../../icons'
import { isPanelDrag, readDrag } from '../monitoring/LayoutBoard'
import { NumberInput } from '../../shared/ui/NumberInput'
import { GuiPanel } from '../../shared/ui/guiPanels'
import { ConfirmDialog } from '../../shared/ui/Dialog'
import { ErrorText, errorText, Spinner } from '../../shared/ui/status'
import { menuKeys } from '../../shared/ui/menu'
import { productUrdfBlockReason } from './exportPolicy'
import { buildMyMechanismSaveRequest, type CaptureWorkspaceAssembly, type MyMechanismSaveRequest as SaveRequest } from './myMechanismSave'
import { GuiMcpError } from '../../../../shared/mcpGuiError.mjs'
import { SensorOverlay, type Point, type SensorMonitorRequest } from '../monitoring/SensorOverlay'
import { applyFeedbackPose, applyRecordedFeedbackPose, supportsFeedbackPose } from '../../viewer/feedbackPose'
import { FeedbackSourcePanel, IDLE_BADGE, feedbackBadge, feedbackPartLabel, selectedFeedback, useFeedbackContext, type FeedbackContextValue } from './FeedbackContext'
import type { FeedbackSelection } from '../../state/feedback'

// Views of one mechanism open at once (its tab under 전시 모드): turning one turns the others the same way.
const followers = new Map<string, Set<(view: View) => void>>()

interface Viewer {
  model: RobotModel
  feedbackParts: readonly MyFeedbackPart[]
  render: () => void
  refit: () => void
}

interface DisplayedModel {
  model: RobotModel
  kind: ModelKind
  feedbackParts: readonly MyFeedbackPart[]
}

const poseOf = (model: RobotModel): Record<string, number> =>
  Object.fromEntries(model.groups.flatMap((g) => g.joints).map((j) => [j.name, j.jointValue[0]]))

function myFeedbackJoints(context: FeedbackContextValue | null, mechanism: Mechanism, parts: readonly MyFeedbackPart[]): Set<string> {
  return new Set(parts.flatMap((part) => selectedFeedback(context, mechanism, part).status === 'manual' ? [] : Object.values(part.joints)))
}

const partErrorKey = (id: string, part: MyFeedbackPart): string => `${id}:${feedbackPartId(part)}`

function poseWithManual(displayed: Record<string, number>, id: string, controlled: ReadonlySet<string>): Record<string, number> {
  const manual = Object.entries(poses.get(id) ?? {}).filter(([name]) => !controlled.has(name))
  return { ...displayed, ...Object.fromEntries(manual) }
}

export interface DraftSaver {
  busy: () => boolean
  save: (name: string, mount: MountOn, ensureCurrent: () => void, verify: (request: SaveRequest) => Promise<unknown>) => Promise<unknown>
}

interface DraftControls {
  name: string
  setName: (name: string) => void
  bindSaver: (saver: DraftSaver | null) => void
  ready: () => void
  failed: (error: unknown) => void
}

/** 장착 (조작 panel of the base mechanism): the mounted mechanism's adapter offset (mm, °), and taking it off. */
function MountPanel(props: { mounted: Mechanism; onMount: (id: string, parent: MountOn | null) => void; fixed?: boolean }): ReactElement {
  const at = props.mounted.parent!
  const xyz = at.xyz ?? [0, 0, 0]
  const rpy = at.rpy ?? [0, 0, 0]
  const set = (part: 'xyz' | 'rpy', i: number, value: number): void => {
    const next: [number, number, number] = [...(part === 'xyz' ? xyz : rpy)]
    next[i] = Number.isFinite(value) ? value : 0
    props.onMount(props.mounted.id, { ...at, [part]: next })
  }
  return (
    <div className="field mount-panel">
      <span className="field-label">
        장착 · {props.mounted.name} @ <span className="mono">{at.link}</span>
      </span>
      {(['xyz', 'rpy'] as const).map((part) => (
        <div key={part} className="inline mount-row" role="group" aria-label={part === 'xyz' ? '장착 위치 (mm)' : '장착 회전 (°)'}>
          <span className="muted">{part === 'xyz' ? '위치 mm' : '회전 °'}</span>
          {(part === 'xyz' ? xyz : rpy).map((v, i) => (
            <label key={i} className="inline">
              <span className="muted">{part === 'xyz' ? 'xyz'[i] : ['r', 'p', 'y'][i]}</span>
              <NumberInput className="num-input" step={part === 'xyz' ? 1 : 15} value={v} onValue={(value) => set(part, i, value)} />
            </label>
          ))}
        </div>
      ))}
      {!props.fixed && <button type="button" className="btn small" onClick={() => props.onMount(props.mounted.id, null)}>
        {props.mounted.name} 떼기
      </button>}
    </div>
  )
}

/**
 * URDF로 저장 (조작 panel): this mechanism — with the one mounted on it, if any — and every attached sensor as one
 * URDF, saved as a MY 기구 (in the app's MY 기구 folder, optionally exported to a folder). Sensors become plate links;
 * their array size, placement and channels go into the MY 기구 manifest. A MY 기구 can be saved again or mounted, so
 * a gripper with its sensors saved once can then go on an arm.
 */
function SavePanel(props: {
  base: Mechanism
  baseKind: ModelKind
  /**
   * Current joint values (rad) of the base and of the mounted mechanism, saved with the URDF as its pose. The mounted
   * one's are read when saving: its model is built after this panel shows, and until then they are null.
   */
  basePose: () => Record<string, number>
  baseSensors: SensorGroup[]
  mounted: { mechanism: Mechanism; kind: ModelKind; pose: () => Record<string, number> | null; sensors: SensorGroup[] } | null
  draft?: DraftControls
}): ReactElement {
  const { mounted, draft } = props
  // A mechanism with its sensors is named after its model and array sizes (AG-160-95_2x2), so arrays tell apart.
  const sizes = [...new Set(props.baseSensors.map((g) => `${g.rows}x${g.cols}`))].join('_')
  const modelName = props.base.model.replace(/^my:/, '').replace(/[^\w+\-가-힣]/g, '_')
  // A MY 기구 saved again keeps its name when it already ends with the sizes (AG-160-95_2x2, not …_2x2_2x2).
  const [localName, setLocalName] = useState(
    mounted ? `${props.base.name}_${mounted.mechanism.name}` : !sizes || modelName.endsWith(`_${sizes}`) ? modelName : `${modelName}_${sizes}`
  )
  const name = draft?.name ?? localName
  const [note, setNote] = useState<{ text: string; saved?: string } | null>(null)
  // While a save runs the button is locked (the main process also refuses a second save of the same name).
  const [saving, setSaving] = useState(false)
  const operation = useRef<'saving' | 'overwrite' | null>(null)
  // Same name: the save waits for 덮어쓰기 in a question in the app's look; 취소 leaves everything as it was.
  const [asking, setAsking] = useState<SaveRequest | null>(null)
  const sensorCount = props.baseSensors.length + (mounted?.sensors.length ?? 0)
  const exportBlocked = productUrdfBlockReason([...props.baseSensors, ...(mounted?.sensors ?? [])])
  const saved = (request: SaveRequest): void => {
    forgetAssets(`my:${request.name}`)
    const count = request.sensors.length ? `·센서 ${request.sensors.length}개` : ''
    setNote({ text: `MY 기구 「${request.name}」로 저장했습니다(지금 관절 각도${count} 포함). 기구 추가 › MY 기구에서 추가합니다`, saved: request.name })
  }
  const failed = (error: unknown, myName: string): void =>
    setNote({
      text: String(error).includes('MY_BUSY')
        ? `MY 기구 「${myName}」를 저장하는 중입니다. 끝난 뒤 다시 저장하세요`
        : `저장하지 못했습니다: ${errorText(error)}`
    })
  const beginSave = (): void => {
    if (operation.current) throw new Error('MY_BUSY: 저장 중이거나 덮어쓰기 확인이 열려 있습니다.')
    operation.current = 'saving'
    setSaving(true)
  }
  const endSave = (): void => {
    if (operation.current === 'saving') operation.current = null
    setSaving(false)
  }
  // 덮어쓰기 is a save too: the same lock and the same busy message.
  const overwrite = async (request: SaveRequest): Promise<void> => {
    if (operation.current !== 'overwrite') return
    setAsking(null)
    operation.current = null
    if (exportBlocked) return setNote({ text: exportBlocked })
    beginSave()
    try {
      await window.desktop?.saveMyMechanism({ ...request, overwrite: true })
      saved(request)
    } catch (error) {
      failed(error, request.name)
    } finally {
      endSave()
    }
  }
  const save = async (
    targetName: string,
    interactive: boolean,
    mount?: MountOn,
    ensureCurrent?: () => void,
    verify?: (request: SaveRequest) => Promise<unknown>
  ): Promise<unknown> => {
    if (exportBlocked) throw new Error(exportBlocked)
    if (!window.desktop) throw new Error('앱에서만 저장할 수 있습니다')
    if (!MY_MECHANISM_NAME.test(targetName)) throw new Error('MY 기구 이름은 영문·숫자·한글·-·_·+ 40자 이하여야 합니다.')
    beginSave()
    try {
      // Not before the mounted model is built here: until then its default pose (the ORCA thumb rest pose) is unknown
      // and would be saved as 0.
      const mountedShown = mounted ? mounted.pose() : {}
      if (!mountedShown) throw new Error(`${mounted!.mechanism.name} 모델을 불러오는 중입니다. 화면에 나타난 뒤 다시 저장하세요`)
      const request = await buildMyMechanismSaveRequest(
        targetName,
        { kind: props.baseKind, pose: props.basePose(), sensors: props.baseSensors },
        mounted ? { kind: mounted.kind, pose: mountedShown, sensors: mounted.sensors, mount: mount ?? mounted.mechanism.parent! } : undefined
      )
      ensureCurrent?.()
      try {
        await window.desktop.saveMyMechanism(request)
      } catch (error) {
        if (!interactive || !String(error).includes('MY_EXISTS')) throw error
        operation.current = 'overwrite'
        setAsking(request)
        return
      }
      saved(request)
      if (verify) return await verify(request)
    } finally {
      endSave()
    }
  }
  const saveRef = useRef(save)
  saveRef.current = save
  const bindSaver = draft?.bindSaver
  useEffect(() => {
    if (!bindSaver) return
    bindSaver({
      busy: () => operation.current !== null,
      save: (targetName, mount, ensureCurrent, verify) => saveRef.current(targetName, false, mount, ensureCurrent, verify)
    })
    return () => bindSaver(null)
  }, [bindSaver])
  const nameOk = MY_MECHANISM_NAME.test(name)
  return (
    <div className="field mount-panel">
      <span className="field-label">
        URDF로 저장 · {props.base.name}
        {mounted ? ` + ${mounted.mechanism.name}` : ''}
        {sensorCount ? ` · 센서 ${sensorCount}개` : ''}
      </span>
      <div className="inline mount-row">
        <input className="text-input mono" aria-label="MY 기구 이름" value={name} disabled={saving} onChange={(e) => (draft?.setName ?? setLocalName)(e.target.value)} title="영문·숫자·한글·-·_·+ 40자 이하" />
        <button type="button" className="btn small" disabled={!nameOk || saving || !!exportBlocked} aria-busy={saving} title={exportBlocked ?? undefined} onClick={() => void save(name, true).catch((error: unknown) => failed(error, name))}>
          {saving ? '저장 중…' : draft ? 'MY 기구로 저장' : 'URDF로 저장'}
        </button>
      </div>
      {exportBlocked && <p className="muted small mount-note" role="status">{exportBlocked}</p>}
      {note && (
        <p className="muted small mount-note">
          {note.text}
          {note.saved && (
            <button type="button" className="btn small" disabled={!!exportBlocked} title={exportBlocked ?? undefined} onClick={() => void window.desktop?.exportMyMechanism(note.saved!)}>
              폴더로 내보내기
            </button>
          )}
        </p>
      )}
      {asking && (
        <ConfirmDialog
          panelId="confirm_overwrite_my_mechanism"
          title="같은 이름의 MY 기구가 있습니다"
          subtitle={asking.name}
          message={'저장된 URDF·자세·센서 정보를 지금 내용으로 바꿉니다.\n다른 이름으로 저장하려면 취소하고 이름을 바꾸세요.'}
          confirm="덮어쓰기"
          onConfirm={() => void overwrite(asking)}
          onCancel={() => {
            operation.current = null
            setAsking(null)
            setNote({ text: '저장하지 않았습니다. 다른 이름을 쓰거나 덮어쓰기를 고르세요' })
          }}
        />
      )}
    </div>
  )
}

export function MechanismView(props: {
  mechanism: Mechanism
  kind: ModelKind | null
  /** Sensors assigned to this mechanism; those with a mount are drawn on their links. */
  groups: SensorGroup[]
  /** 센서 부착 for a sensor dropped on the view, or an attached one clicked (to adjust it). */
  onAttach: (groupId: string, at?: { link: string; face: string }) => void
  /**
   * Every sensor: with it, clicking a link opens a menu to attach one of them on the clicked face (or to face it).
   * Without it (mini view), a click on the highlighted link only turns to that face.
   */
  sensors?: SensorGroup[]
  /** Mechanisms mounted on this one's links (a gripper on an arm), drawn there with their sensors. */
  mounted?: { mechanism: Mechanism; kind: ModelKind; groups: SensorGroup[] }[]
  /** Every mechanism, for the menu's 기구 붙이기; onMount puts one on a link of this one (or takes it off: null). */
  mechanisms?: Mechanism[]
  onMount?: (id: string, parent: MountOn | null) => void
  /** Values for the sensor windows (the replayed ones while replaying). */
  values: Record<string, Values>
  live: (board: string) => boolean
  /**
   * Mini view (대시보드 › 조작): the 조작 panel is drawn into this element, always open, and the view has no
   * 조작창 button of its own.
   */
  panelTarget?: HTMLElement | null
  /**
   * 전시 모드: after each frame, whether the finger1/left finger is drawn right of the finger2/right one on screen
   * (the camera looks at the gripper from its back), so the sensor panes can follow what is seen.
   */
  onFlip?: (flipped: boolean) => void
  /** false (전시 모드): no sensor pins or windows on the view; the sensors are shown beside it. */
  sensorPins?: boolean
  sensorMonitorRequest?: SensorMonitorRequest
  sensorOverlayScope?: 'dashboard' | 'mini'
  /**
   * MY 기구 센서 자리 (the full 기구 view): connected boards, why a saved sensor cannot come from one (null: it can),
   * and filling it — clicking an empty dimmed plate offers the boards.
   */
  boards?: { key: string; name: string }[]
  slotSource?: (sensor: MySensorInfo, board: string) => SlotSource
  onFillSlot?: (sensor: MySensorInfo, board: string) => void
  /** An isolated assembly preview with a suggested MY name and a render acknowledgement. */
  draft?: DraftControls
  /** A saved MY model opened in an isolated viewer at its persisted pose. */
  savedPreview?: { ready: () => void; failed: (error: unknown) => void }
  /** An editable saved copy supplies its current URDF and unchanged saved meshes in memory. */
  previewAssets?: ModelAssets
  /** A request to observe this main view, including a model which has already drawn. */
  onModelRender?: (ready: boolean) => void
  captureAssembly?: CaptureWorkspaceAssembly
}): ReactElement {
  const mini = props.panelTarget !== undefined
  const { mechanism, kind } = props
  const isPreview = !!(props.draft || props.savedPreview)
  const context = useFeedbackContext()
  const feedbackContext = isPreview && context?.replaying ? null : context
  const replaying = feedbackContext?.replaying === true
  const replayId = replaying ? feedbackContext.replayId : null
  const feedbackControlled = kind !== null && supportsFeedbackPose(kind) && selectedFeedback(feedbackContext, mechanism).status !== 'manual'
  const [poseErrors, setPoseErrors] = useState<Record<string, string>>({})
  const displayedModels = useRef(new Map<string, DisplayedModel>())
  const feedbackJoints = useRef(new WeakMap<RobotModel, Set<string>>())
  const [mountedVersion, setMountedVersion] = useState(0)
  const [dropping, setDropping] = useState(false)
  const mountKey = mountedSensorsKey(props.groups)
  // Sensor plates saved in a MY 기구 (empty: dimmed, filled by a sensor: hidden under that sensor's plate).
  const [slots, setSlots] = useState<MySensorInfo[]>([])
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const cubeRef = useRef<SVGSVGElement>(null)
  const viewer = useRef<Viewer | null>(null)
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading')
  // The model on screen, as state: the effects that dress it (sensor plates, mounted mechanisms) depend on it, so each
  // new model gets them again. status alone would not tell: a rebuild while the view stays open (the load effect
  // running again, as after a code reload in development) can go loading → ready in one render (S15P31C105-236).
  const [sceneModel, setSceneModel] = useState<RobotModel | null>(null)
  const [values, setValues] = useState<Record<string, number>>({})
  const [panel, setPanel] = useState(true)
  const [group, setGroup] = useState(0)
  const [link, setLink] = useState('')
  const highlightId = useId()
  const draftRef = useRef(props.draft)
  draftRef.current = props.draft
  const savedPreviewRef = useRef(props.savedPreview)
  savedPreviewRef.current = props.savedPreview
  const rootFeedbackParts = isPreview ? undefined : viewer.current?.feedbackParts
  const rootFeedbackJoints = myFeedbackJoints(feedbackContext, mechanism, rootFeedbackParts ?? [])
  const jointFeedbackControlled = (name: string): boolean => replaying || feedbackControlled || rootFeedbackJoints.has(name)
  useEffect(() => {
    if (!isPreview) return
    return () => {
      setMechanismOrientation(mechanism.id, 'up')
      poses.delete(mechanism.id)
      views.delete(mechanism.id)
    }
  }, [isPreview, mechanism.id])
  const subscribeOrientation = useCallback((notify: () => void) => subscribeMechanismOrientation(mechanism.id, notify), [mechanism.id])
  const readOrientation = useCallback(() => getMechanismOrientation(mechanism.id), [mechanism.id])
  const orientation = useSyncExternalStore(subscribeOrientation, readOrientation)
  useLayoutEffect(() => {
    // Keep the camera direction and re-center on the turned model.
    viewer.current?.model.orient(orientation)
    viewer.current?.refit()
  }, [orientation])
  // The canvas click handler reads the current highlight without re-binding.
  const linkRef = useRef('')
  linkRef.current = link
  const attachRef = useRef(props.onAttach)
  attachRef.current = props.onAttach
  const flipRef = useRef(props.onFlip)
  flipRef.current = props.onFlip
  const canAttachHere = !replaying && props.sensors !== undefined
  // The menu at a clicked link face: attach a sensor there, or turn to face it.
  const [menu, setMenu] = useState<{ x: number; y: number; link: string; face: string; turn: () => void } | null>(null)
  const menuSlot = menu ? slots.find((s) => s.link === menu.link) : undefined
  useEffect(() => {
    if (!menu) return
    const close = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') setMenu(null)
    }
    window.addEventListener('keydown', close)
    return () => window.removeEventListener('keydown', close)
  }, [menu])
  // Sensor pins and windows: where each attached sensor is on screen, and the overlay's re-placing after a frame.
  const locate = useRef<(() => Map<string, Point>) | null>(null)
  const placeOverlay = useRef<() => void>(() => {})

  useEffect(() => {
    if (!kind) return
    let disposed = false
    let cleanup = (): void => {}
    setStatus('loading')
    const assetsPromise = props.previewAssets ? Promise.resolve(props.previewAssets) : loadAssets(kind)
    assetsPromise
      .then((assets) => {
        const canvas = canvasRef.current
        const cube = cubeRef.current
        if (disposed || !canvas || !cube) return
        const model = createRobotModel(kind, assets, getMechanismOrientation(mechanism.id))
        if (!replaying) for (const [name, value] of Object.entries(poses.get(mechanism.id) ?? {})) model.robot.setJointValue(name, value)
        const isHand = kind === 'orca-left'
        // Dragging with the right or wheel button (or Shift + left) moves the view up/down and sideways.
        const stage = createStage(canvas, model, kind, { pan: true })
        const view = views.get(mechanism.id)
        if (view) {
          stage.camera.position.copy(view.position)
          stage.controls.target.copy(view.target)
          stage.controls.update()
        }

        // Camera moves (cube, face click): 700 ms smoothstep; the picked cube part stays pressed until the next move.
        let pressed: SVGGElement | null = null
        const release = (): void => {
          pressed?.setAttribute('aria-pressed', 'false')
          pressed = null
        }
        const updateCube = mountViewCube(cube, isHand ? 1 : -1, (direction, _label, part) => {
          release()
          stage.moveTo(direction, stage.center(), 700, () => {
            part.setAttribute('aria-pressed', 'true')
            pressed = part
          })
        })
        stage.onRender(updateCube)
        const at = new THREE.Vector3()
        locate.current = () => {
          const points = new Map<string, Point>()
          model.root.updateMatrixWorld(true)
          model.root.traverse((object) => {
            const id = object.userData['sensor'] as string | undefined
            if (!id || !object.userData['sensorAnchor']) return
            object.getWorldPosition(at).project(stage.camera)
            if (at.z < 1 && Math.abs(at.x) <= 1 && Math.abs(at.y) <= 1)
              points.set(id, { x: ((at.x + 1) / 2) * canvas.clientWidth, y: ((1 - at.y) / 2) * canvas.clientHeight })
          })
          return points
        }
        stage.onRender(() => placeOverlay.current())
        // Kept on every move, not only when the view closes: 전시 모드 opens over the tab and shows the same view, and
        // the tab still under it follows, so ending 전시 모드 shows the angle it ended with.
        let following = false
        const follow = (next: View): void => {
          following = true
          stage.camera.position.copy(next.position)
          stage.controls.target.copy(next.target)
          stage.controls.update()
          stage.render()
          following = false
        }
        const together = followers.get(mechanism.id) ?? new Set()
        followers.set(mechanism.id, together.add(follow))
        stage.onRender(() => {
          if (following) return
          const next = { position: stage.camera.position.clone(), target: stage.controls.target.clone() }
          views.set(mechanism.id, next)
          for (const other of together) if (other !== follow) other(next)
        })
        // Screen x of each finger: the mean of its links' origins (a mounted gripper's links are under model.root too).
        stage.onRender(() => {
          if (!flipRef.current) return
          const xs = { left: [] as number[], right: [] as number[] }
          model.root.traverse((object) => {
            if (!('isURDFLink' in object)) return
            const side = /finger1|left/i.test(object.name) ? 'left' : /finger2|right/i.test(object.name) ? 'right' : null
            if (side) xs[side].push(object.getWorldPosition(at).project(stage.camera).x)
          })
          const mean = (list: number[]): number => list.reduce((a, b) => a + b, 0) / list.length
          if (xs.left.length && xs.right.length) flipRef.current(mean(xs.left) > mean(xs.right))
        })
        stage.onManual(release)
        stage.onManual(() => setMenu(null))
        // Attached sensor plates (redrawn by showMounted) are picked before links.
        const sensorAt = (event: PointerEvent): string | undefined => {
          const plates: THREE.Object3D[] = []
          model.root.traverse((object) => {
            if (object.userData['sensor']) plates.push(object)
          })
          return stage.pick(event, plates)?.object.userData['sensor'] as string | undefined
        }
        stage.onMove((event) => {
          canvas.style.cursor = sensorAt(event) ? 'pointer' : ''
        })
        // A click (not a drag) on a sensor adjusts it; on the highlighted link it turns the camera to face the clicked side.
        const allMeshes = [...model.linkMeshes.values()].flat()
        stage.onClick((event) => {
          const sensor = sensorAt(event)
          if (sensor) return attachRef.current(sensor)
          // With a link highlighted only that link answers; otherwise (when attaching here is offered) any link.
          const name = linkRef.current
          if (!name && !canAttachHere) return
          const meshes = name ? (model.linkMeshes.get(name) ?? []) : allMeshes
          const nearest = stage.pick(event, meshes)
          // A sensor place set flush in its link's surface ties with that surface: within 1 mm of it the place answers,
          // so its menu (fill it again) opens. A filled place is hidden and answers through its sensor above.
          const place = stage.pick(event, meshes.filter((mesh) => mesh.visible && SENSOR_LINK.test(model.linkOf(mesh) ?? '')))
          const hit = place && nearest && place.distance - nearest.distance < 0.001 ? place : nearest
          const link = hit && model.linkOf(hit.object)
          const view = link ? model.faceView(link, hit) : null
          if (!link || !view) return setMenu(null)
          const turn = (): void => {
            release()
            stage.moveTo(view.direction, view.target, 700)
          }
          if (!canAttachHere) return turn()
          const box = canvas.getBoundingClientRect()
          // Kept inside the view near its right and bottom edges (menu about 280 × 200 px).
          const x = Math.max(8, Math.min(event.clientX - box.left, box.width - 288))
          const y = Math.max(8, Math.min(event.clientY - box.top, box.height - 208))
          setMenu({ x, y, link, face: view.face, turn })
        })

        viewer.current = { model, feedbackParts: assets.feedbackParts ?? [], render: stage.render, refit: stage.refit }
        setValues(poseOf(model))
        setGroup(isHand ? 1 : 0) // the thumb first, as in -36
        setLink('')
        setSlots(assets.sensors ?? [])
        setSceneModel(model)
        setStatus('ready')
        stage.render()
        cleanup = () => {
          together.delete(follow)
          stage.dispose()
          locate.current = null
          viewer.current = null
          setSceneModel(null)
        }
      })
      .catch((error: unknown) => {
        if (disposed) return
        console.error('mechanism model:', error)
        setStatus('error')
        draftRef.current?.failed(error)
        savedPreviewRef.current?.failed(error)
      })
    return () => {
      disposed = true
      cleanup()
    }
  }, [mechanism.id, kind, props.previewAssets, replaying, replayId])

  const onModelRender = props.onModelRender
  useEffect(() => {
    if (status === 'error') onModelRender?.(false)
    else if (status === 'ready' && sceneModel && viewer.current) onModelRender?.(true)
  }, [status, sceneModel, onModelRender])

  useEffect(() => {
    if (!sceneModel || !viewer.current) return
    showMounted(sceneModel, props.groups)
    showSlots(sceneModel, slots, props.groups)
    viewer.current.render()
  }, [sceneModel, mountKey, slots])

  // Mounted mechanisms: each one's own model (its pose from its tab) hung on this model's link, with its sensors.
  // Only the scene changes; neither URDF is edited.
  const workspace = feedbackContext?.state
  const mounted = props.mounted ?? workspace?.mechanisms.flatMap((item) => {
    const childKind = visualOf(item)
    return item.parent?.id === mechanism.id && childKind ? [{ mechanism: item, kind: childKind, groups: workspace.groups.filter((group) => group.mechanismId === item.id) }] : []
  }) ?? []
  const mountedKey = mounted
    .map((m) => `${m.mechanism.id}@${JSON.stringify(m.mechanism.parent)}:${m.kind}:${mountedSensorsKey(m.groups)}`)
    .join(',')
  const attached = useRef<THREE.Object3D[]>([])
  // Joint values of each mounted model as built here (its defaults, such as the ORCA thumb rest pose, included), for
  // URDF로 저장: the poses Map has a mechanism only after its joints were moved in its tab.
  const mountedPoses = useRef(new Map<string, Record<string, number>>())
  const mountedState = useRef<'loading' | 'ready' | 'error'>('loading')
  useEffect(() => {
    mountedState.current = 'loading'
    const current = viewer.current
    if (!sceneModel || !current) return
    let disposed = false
    for (const root of attached.current) root.removeFromParent()
    attached.current = []
    displayedModels.current.clear()
    mountedPoses.current.clear()
    current.render()
    Promise.all(
      mounted.map(async (m) => {
        const link = m.mechanism.parent && sceneModel.robot.links[m.mechanism.parent.link]
        if (!link) {
          if (draftRef.current) throw new Error('장착할 링크를 3D 모델에서 찾지 못했습니다')
          return
        }
        const assets = await loadAssets(m.kind)
        if (disposed) return
        const child = createRobotModel(m.kind, assets)
        if (!replaying) for (const [name, value] of Object.entries(poses.get(m.mechanism.id) ?? {})) child.robot.setJointValue(name, value)
        mountedPoses.current.set(m.mechanism.id, poseOf(child))
        showMounted(child, m.groups)
        showSlots(child, assets.sensors ?? [], m.groups)
        // Exactly what URDF로 저장 writes: the mounted model in its own URDF frame (no display turn such as the ORCA
        // hand's upright +90° X) moved by the adapter offset of the fixed joint: mm → m, URDF rpy = three's 'ZYX' Euler.
        const [x, y, z] = m.mechanism.parent?.xyz ?? [0, 0, 0]
        const [r, p, w] = (m.mechanism.parent?.rpy ?? [0, 0, 0]).map(THREE.MathUtils.degToRad)
        child.root.position.set(x / 1000, y / 1000, z / 1000)
        child.root.quaternion.setFromEuler(new THREE.Euler(r, p, w, 'ZYX'))
        link.add(child.root)
        attached.current.push(child.root)
        displayedModels.current.set(m.mechanism.id, { model: child, kind: m.kind, feedbackParts: assets.feedbackParts ?? [] })
      })
    )
      .then(() => {
        if (disposed) return
        mountedState.current = 'ready'
        setMountedVersion((value) => value + 1)
        current.render()
        draftRef.current?.ready()
        savedPreviewRef.current?.ready()
      })
      .catch((error: unknown) => {
        if (disposed) return
        mountedState.current = 'error'
        setMountedVersion((value) => value + 1)
        console.error('mounted mechanism:', error)
        draftRef.current?.failed(error)
        savedPreviewRef.current?.failed(error)
      })
    return () => {
      disposed = true
    }
  }, [sceneModel, mountedKey, replaying])

  // Feedback controls only rendered joints. Stored manual poses and mounting transforms stay separate.
  useEffect(() => {
    const current = viewer.current
    if (!sceneModel || !kind || !current) return
    const models = new Map(displayedModels.current)
    models.set(mechanism.id, { model: sceneModel, kind, feedbackParts: current.feedbackParts })
    const errors: Record<string, string> = {}
    for (const [id, item] of models) {
      const target = id === mechanism.id ? mechanism : mounted.find((child) => child.mechanism.id === id)?.mechanism
      if (!target) continue
      const parts = isPreview ? [] : item.feedbackParts
      const selected = selectedFeedback(feedbackContext, target)
      const sources = [{ key: id, kind: item.kind, feedback: selected, joints: undefined }, ...parts.map((part) => ({
        key: partErrorKey(id, part), kind: part.model, feedback: selectedFeedback(feedbackContext, target, part), joints: part.joints
      }))]
      if (replaying) {
        const recorded = sources.flatMap(({ feedback, ...pose }) => feedback.latest ? [{ ...pose, payload: feedback.latest }] : [])
        Object.assign(errors, applyRecordedFeedbackPose(item.model, recorded))
      } else {
        const controlled = supportsFeedbackPose(item.kind) && selected.status !== 'manual' && selected.status !== 'unbound'
          ? new Set(item.model.groups.flatMap((group) => group.joints.map((joint) => joint.name)))
          : myFeedbackJoints(feedbackContext, target, parts)
        const released = [...(feedbackJoints.current.get(item.model) ?? [])].filter((name) => !controlled.has(name))
        if (released.length) {
          // Release only the selected part's joints into the manual pose, leaving other sources independent.
          const displayed = poseOf(item.model)
          const manualPose = { ...poses.get(id) }
          for (const name of released) if (Object.hasOwn(displayed, name)) manualPose[name] = displayed[name]
          poses.set(id, manualPose)
        }
        feedbackJoints.current.set(item.model, controlled)
        for (const [name, value] of Object.entries(poses.get(id) ?? {})) {
          if (!controlled.has(name)) item.model.robot.setJointValue(name, value)
        }
        for (const { key, kind: modelKind, feedback, joints } of sources) {
          if (feedback.status !== 'fresh' || !feedback.latest) continue
          const result = applyFeedbackPose(item.model, modelKind, feedback.latest, joints)
          if (!result.ok) errors[key] = result.detail ?? '관절 표시 오류'
        }
      }
      if (id === mechanism.id) setValues(poseOf(item.model))
      else mountedPoses.current.set(id, poseOf(item.model))
    }
    setPoseErrors((old) => JSON.stringify(old) === JSON.stringify(errors) ? old : errors)
    current.render()
  }, [sceneModel, mountedVersion, feedbackContext, mechanism.feedbackSource, mechanism.myFeedbackSources, kind, isPreview, replaying])

  const captureAssembly = props.captureAssembly
  const captured = useRef<CaptureWorkspaceAssembly | null>(null)
  useEffect(() => {
    if (!captureAssembly || captured.current === captureAssembly) return
    const finish: CaptureWorkspaceAssembly = (result) => {
      captured.current = captureAssembly
      captureAssembly(result)
    }
    if (status === 'error' || mountedState.current === 'error') {
      return finish(new GuiMcpError('MODEL_NOT_FOUND', '저장할 조립 모델을 불러오지 못했습니다.'))
    }
    if (!sceneModel || !kind || status !== 'ready' || mountedState.current !== 'ready') return
    const child = mounted[0]
    const sensors = props.groups.filter((group) => group.mount)
    const childSensors = child?.groups.filter((group) => group.mount) ?? []
    const blocked = productUrdfBlockReason([...sensors, ...childSensors])
    if (blocked) return finish(new GuiMcpError('INVALID_ARGUMENTS', blocked))
    const base = { kind, pose: poseOf(sceneModel), sensors }
    if (!child) return finish({ base })
    const displayed = displayedModels.current.get(child.mechanism.id)?.model
    if (!displayed || !child.mechanism.parent) {
      return finish(new GuiMcpError('MODEL_NOT_FOUND', '장착된 기구를 3D에서 확인할 수 없습니다.'))
    }
    finish({ base, attachment: { kind: child.kind, pose: poseOf(displayed), mount: child.mechanism.parent, sensors: childSensors } })
  }, [captureAssembly, kind, sceneModel, status, mountedVersion, mountedKey, mountKey])

  // Drop target for 센서 부착: one sensor row from the sidebar (a mechanism or board row carries several).
  const drop = {
    onDragOver: (event: DragEvent): void => {
      if (!isPanelDrag(event)) return
      event.preventDefault()
      event.dataTransfer.dropEffect = 'copy'
      setDropping(true)
    },
    onDragLeave: (event: DragEvent): void => {
      if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDropping(false)
    },
    onDrop: (event: DragEvent): void => {
      setDropping(false)
      const payload = readDrag(event)
      if (payload?.type !== 'groups' || payload.groupIds.length !== 1) return
      event.preventDefault()
      props.onAttach(payload.groupIds[0])
    }
  }

  if (!kind)
    return (
      <div className={`home-view ${dropping ? 'drop-over' : ''}`} {...drop}>
        <MechanismIcon kind={mechanismKind(mechanism)} tier="G" />
        <strong>
          {mechanism.name} · {mechanism.model}
        </strong>
      </div>
    )

  const model = viewer.current?.model
  const setJoint = (name: string, value: number): void => {
    const current = viewer.current
    const joint = current?.model.robot.joints[name]
    if (!current || !joint || jointFeedbackControlled(name)) return
    current.model.robot.setJointValue(name, THREE.MathUtils.clamp(value, joint.limit.lower, joint.limit.upper))
    const pose = poseOf(current.model)
    poses.set(mechanism.id, { ...poses.get(mechanism.id), [name]: pose[name] })
    setValues(pose)
    current.render()
  }
  const highlight = (name: string): void => {
    setLink(name)
    viewer.current?.model.selectLink(name || null)
    viewer.current?.render()
  }
  const reset = (): void => {
    const current = viewer.current
    if (!current || replaying || feedbackControlled) return
    for (const [name, value] of Object.entries(current.model.rest)) {
      if (!jointFeedbackControlled(name)) current.model.robot.setJointValue(name, value)
    }
    poses.delete(mechanism.id)
    setValues(poseOf(current.model))
    current.render()
  }
  const turn = (next: typeof orientation): void => {
    if (next === orientation) viewer.current?.refit()
    else setMechanismOrientation(mechanism.id, next)
  }
  const shown = model?.groups[group] ?? model?.groups[0]
  // In playback the badge names missing recorded poses too, so a model's rest pose isn't mistaken for an observation.
  const unconnected = (feedback: FeedbackSelection): boolean => feedback.status === 'manual' || feedback.status === 'unbound'
  const feedbackItems = [mechanism, ...mounted.map((item) => item.mechanism)]
  const row = (item: Mechanism, key: string, label: string, part?: MyFeedbackPart) => {
    const feedback = selectedFeedback(feedbackContext, item, part)
    return { key, label, idle: !replaying && unconnected(feedback), feedback }
  }
  const candidateRows = feedbackItems.flatMap((item) => {
    const prefix = feedbackItems.length > 1 ? `${item.name} · ` : ''
    const parts = item.id === mechanism.id ? rootFeedbackParts : displayedModels.current.get(item.id)?.feedbackParts
    if (item.model.startsWith('my:') && parts?.length) return parts.map((part) =>
      row(item, partErrorKey(item.id, part), `${prefix}${feedbackPartLabel(part, parts)}`, part))
    return ['Nova 2', 'AG-160-95'].includes(item.model)
      ? [row(item, item.id, `${prefix}${item.model}`)] : []
  })
  const feedbackRows = candidateRows.some((row) => !row.idle) ? candidateRows : []
  const portal = (panelElement: ReactElement): ReactNode => (mini ? props.panelTarget && createPortal(panelElement, props.panelTarget) : panelElement)
  const assemblyControls = props.onMount && (
    <>
      {mounted.map((m) => <MountPanel key={m.mechanism.id} mounted={m.mechanism} onMount={props.onMount!} fixed={!!props.draft} />)}
      {mounted.length <= 1 && (mounted.length === 1 || props.groups.some((g) => g.mount)) && (
        <SavePanel
          key={mounted[0]?.mechanism.id ?? 'alone'}
          base={mechanism}
          baseKind={kind}
          basePose={() => {
            const displayed = model ? poseOf(model) : values
            return replaying || feedbackControlled ? displayed : poseWithManual(displayed, mechanism.id, rootFeedbackJoints)
          }}
          baseSensors={props.groups.filter((g) => g.mount)}
          draft={props.draft}
          mounted={
            mounted[0]
              ? {
                  mechanism: mounted[0].mechanism,
                  kind: mounted[0].kind,
                  // Use the pose built here, with any subsequent edits from the attached mechanism's tab.
                  pose: () => {
                    const child = mounted[0].mechanism
                    const built = mountedPoses.current.get(child.id)
                    if (!built || replaying) return built ?? null
                    if (child.model.startsWith('my:')) {
                      const controlled = myFeedbackJoints(feedbackContext, child, displayedModels.current.get(child.id)?.feedbackParts ?? [])
                      return poseWithManual(built, child.id, controlled)
                    }
                    return selectedFeedback(feedbackContext, child).status === 'manual' ? { ...built, ...poses.get(child.id) } : { ...built }
                  },
                  sensors: mounted[0].groups.filter((g) => g.mount)
                }
              : null
          }
        />
      )}
      {mounted.length > 1 && <p className="muted small mount-note">장착된 기구가 둘 이상이면 URDF로 저장할 수 없습니다. 하나만 남기고 저장하세요</p>}
    </>
  )

  return (
    <div className={`mechanism-view ${dropping ? 'drop-over' : ''}`} {...(props.savedPreview ? {} : drop)}>
      {feedbackRows.length > 0 && <div role="status" className="feedback-badges">
        {feedbackRows.map(({ key, label, idle, feedback }) => {
          const error = poseErrors[key]
          const badge = idle ? IDLE_BADGE : feedbackBadge(feedback)
          return <span key={key} className={`feedback-badge ${error ? 'alert' : badge.tone}`} title={replaying ? feedback.detail ?? undefined : idle ? undefined : '표시 전용 · 장치 시각 미검증'}>
            {label} · {error && replaying ? '기록 자세 표시 불가' : badge.text}{error ? ` · ${error}` : ''}</span>
        })}
      </div>}
      <canvas ref={canvasRef} className="mechanism-canvas" aria-label={`${mechanism.name} 3D 모델`} title={modelLabel(kind)} />
      <svg ref={cubeRef} className="view-cube" viewBox="0 0 128 128" role="group" aria-label="뷰 큐브" style={status === 'ready' ? undefined : { display: 'none' }} />
      {status === 'loading' && <Spinner className="mechanism-loading" label="모델 불러오는 중" />}
      {status === 'error' && (
        <div className="home-view mechanism-error">
          <MechanismIcon kind={mechanismKind(mechanism)} tier="G" />
          <ErrorText>모델을 불러오지 못했습니다</ErrorText>
        </div>
      )}
      {status === 'ready' && props.sensorPins !== false && (
        <SensorOverlay
          mechanismId={mechanism.id}
          groups={[...props.groups, ...mounted.flatMap((m) => m.groups)].filter((g) => g.mount)}
          values={props.values}
          live={props.live}
          locate={locate}
          update={placeOverlay}
          monitorRequest={props.sensorMonitorRequest}
          scope={props.sensorOverlayScope}
        />
      )}
      {menu && <GuiPanel id={`mechanism-link-menu:${mechanism.id}`} title="기구 링크 메뉴" kind="overlay" close={() => setMenu(null)} />}
      {menu && (
        // Sensors not yet attached come first; picking an attached one moves it to this face. A saved MY 기구
        // sensor plate offers the boards to fill it from instead.
        <div className="attach-menu" role="menu" aria-label={`${menu.link} ${menu.face} 면`} style={{ left: menu.x, top: menu.y }} onKeyDown={menuKeys}>
          <div className="attach-menu-head mono">
            {menu.link} · {menu.face}
          </div>
          {menuSlot ? (
            // A saved sensor plate: fill it from a board (saved channels and placement), or say what fills it.
            <>
              <p className="muted">
                센서 자리 {menuSlot.name} · {menuSlot.rows}×{menuSlot.cols} · {channelRange(menuSlot.channels)}
                {menuSlot.board ? ` (저장 때 ${menuSlot.board})` : ''}
              </p>
              {props.groups.find((g) => g.slot === menuSlot.link) ? (
                <p className="muted">{props.groups.find((g) => g.slot === menuSlot.link)!.name}이(가) 이 자리를 받고 있습니다</p>
              ) : props.boards?.length ? (
                props.boards.map((board) => {
                  // A new sensor on free channels, the sensor already on exactly those channels (moved here when it is
                  // on another place; changed to this plate's array size and cell order when they differ), or why not.
                  const source = props.slotSource?.(menuSlot, board.key) ?? { kind: 'blocked', reason: '' }
                  const where = source.kind === 'take' ? (props.mechanisms ?? []).find((m) => m.id === source.group.mechanismId)?.name : undefined
                  const resized = source.kind === 'take' && (source.group.rows !== menuSlot.rows || source.group.cols !== menuSlot.cols)
                  const reshapeNote =
                    source.kind === 'take' && source.reshape ? (resized ? `${source.group.rows}×${source.group.cols} → 자리 ${menuSlot.rows}×${menuSlot.cols}` : '칸 순서를 자리 배치로') : ''
                  const notes = [reshapeNote, source.kind === 'take' && source.moves && where ? `지금 ${where}` : ''].filter(Boolean)
                  const label =
                    source.kind === 'blocked'
                      ? source.reason
                      : source.kind === 'new'
                        ? '새 센서로 받기'
                        : `${source.group.name} ${source.moves ? '옮겨 오기' : '연결'}${notes.length ? ` (${notes.join(', ')})` : ''}`
                  return (
                    <button
                      key={board.key}
                      type="button"
                      role="menuitem"
                      disabled={source.kind === 'blocked'}
                      title={label}
                      onClick={() => {
                        setMenu(null)
                        props.onFillSlot?.(menuSlot, board.key)
                      }}
                    >
                      <strong>{board.name}</strong>
                      <span className="muted mono">{channelRange(menuSlot.channels)}</span>
                      <span className="muted">{label}</span>
                    </button>
                  )
                })
              ) : (
                <p className="muted">수집 보드를 먼저 연결하세요</p>
              )}
            </>
          ) : props.sensors?.length ? (
            [...props.sensors]
              .sort((a, b) => Number(Boolean(a.mount)) - Number(Boolean(b.mount)))
              .map((g) => (
                <button
                  key={g.id}
                  type="button"
                  role="menuitem"
                  title={`${g.name} · ${g.rows}×${g.cols} · ${channelRange(g.channels)}`}
                  onClick={() => {
                    setMenu(null)
                    attachRef.current(g.id, { link: menu.link, face: menu.face })
                  }}
                >
                  <strong>{g.name}</strong>
                  <span className="muted mono">
                    {g.rows}×{g.cols} · {channelRange(g.channels)}
                  </span>
                  {g.mount && <span className="muted attach-menu-action">옮기기</span>}
                </button>
              ))
          ) : (
            <p className="muted">붙일 센서가 없습니다. 센서 추가로 먼저 만드세요</p>
          )}
          {props.onMount && !menuSlot && (
            // 기구 붙이기: another mechanism (with a 3D model) hung on this link; one already here can come off.
            <>
              <p className="menu-popover-title">기구</p>
              {(props.mechanisms ?? [])
                // One level only: this mechanism is not mounted itself, and what goes on it carries nothing.
                .filter((m) => !mechanism.parent && m.id !== mechanism.id && m.parent?.id !== mechanism.id && !(props.mechanisms ?? []).some((c) => c.parent?.id === m.id) && visualOf(m))
                .map((m) => (
                  <button
                    key={m.id}
                    type="button"
                    role="menuitem"
                    title={`${m.name} · ${m.model}`}
                    onClick={() => {
                      setMenu(null)
                      props.onMount?.(m.id, { id: mechanism.id, link: menu.link })
                    }}
                  >
                    <strong>{m.name}</strong>
                    <span className="muted">{m.model}</span>
                    <span className="muted attach-menu-action">{m.parent ? '옮겨 붙이기' : '붙이기'}</span>
                  </button>
                ))}
              {mounted
                .filter((m) => m.mechanism.parent?.link === menu.link)
                .map((m) => (
                  <button
                    key={m.mechanism.id}
                    type="button"
                    role="menuitem"
                    title={m.mechanism.name}
                    onClick={() => {
                      setMenu(null)
                      props.onMount?.(m.mechanism.id, null)
                    }}
                  >
                    <strong>{m.mechanism.name}</strong>
                    <span className="muted attach-menu-action">떼기</span>
                  </button>
                ))}
            </>
          )}
          <button
            type="button"
            role="menuitem"
            className="attach-menu-turn"
            onClick={() => {
              menu.turn()
              setMenu(null)
            }}
          >
            이 면 정면으로 보기
          </button>
        </div>
      )}
      {status === 'ready' &&
        model &&
        !props.savedPreview &&
        (shown || props.draft) &&
        (mini || panel || props.draft) &&
        portal(
          <section className="control-panel" style={props.draft && !panel ? { display: 'none' } : undefined} aria-label={`${mechanism.name} 조작`}>
            <header className="control-panel-head">
              <strong>조작</strong>
              <span className="muted" title={mechanism.name}>{mechanism.name}</span>
            </header>
            {props.draft && assemblyControls}
            <FeedbackSourcePanel mechanism={mechanism} parts={rootFeedbackParts} />
            {mounted.map((item) => <FeedbackSourcePanel key={item.mechanism.id} mechanism={item.mechanism} named
              parts={isPreview ? undefined : displayedModels.current.get(item.mechanism.id)?.feedbackParts} />)}
            {model.groups.length > 1 && (
              <div className="segmented small" role="tablist" aria-label="부위">
                {model.groups.map((g, i) => (
                  <button key={g.name} type="button" role="tab" aria-selected={g === shown} onClick={() => setGroup(i)}>
                    {g.name}
                  </button>
                ))}
              </div>
            )}
            {shown?.joints.map((joint, i) => (
              <label key={joint.name} className="joint-row" title={joint.name}>
                <span>{model.groups.length > 1 || shown.joints.length > 1 ? `q${i + 1}` : '개폐'}</span>
                <input
                  type="range"
                  disabled={jointFeedbackControlled(joint.name)}
                  min={joint.limit.lower}
                  max={joint.limit.upper}
                  step={0.0001}
                  value={values[joint.name] ?? 0}
                  onChange={(event) => setJoint(joint.name, Number(event.target.value))}
                />
                {/* Typed in degrees (easier to match a photo or the teach pendant), a gripper's 개폐 in mm of pad gap
                    (from the model's fingertip meshes); the joint itself stays in rad. */}
                {(() => {
                  const rad = values[joint.name] ?? 0
                  if (jointFeedbackControlled(joint.name)) return <output className="joint-value mono">{rad.toFixed(3)} rad</output>
                  const opening = model.openings.find((o) => o.joint === joint.name)
                  const deg = Math.round(THREE.MathUtils.radToDeg(rad) * 10) / 10
                  return opening ? (
                    <span className="joint-value">
                      <NumberInput
                        className="num-input mono"
                        aria-label={`${joint.name} 벌림 (mm)`}
                        title={`손끝 패드 면 사이 간격(모델 기준, 맞닿음 0 mm) · ${deg}° · ${rad.toFixed(3)} rad`}
                        step={1}
                        min={0}
                        max={Math.round(opening.max)}
                        value={Math.round(opening.mm(rad) * 10) / 10}
                        onValue={(mm) => setJoint(joint.name, opening.rad(mm))}
                      />
                      mm
                    </span>
                  ) : (
                    <span className="joint-value">
                      <NumberInput
                        className="num-input mono"
                        aria-label={`${joint.name} 각도 (°)`}
                        title={`${rad.toFixed(3)} rad`}
                        step={1}
                        min={Math.round(THREE.MathUtils.radToDeg(joint.limit.lower))}
                        max={Math.round(THREE.MathUtils.radToDeg(joint.limit.upper))}
                        value={deg}
                        onValue={(typed) => setJoint(joint.name, THREE.MathUtils.degToRad(typed))}
                      />
                      °
                    </span>
                  )
                })()}
              </label>
            ))}
            <div className="field">
              <label className="field-label" htmlFor={highlightId}>
                링크 강조
              </label>
              <select id={highlightId} className="text-input mono" value={link} onChange={(event) => highlight(event.target.value)}>
                <option value="">없음</option>
                {model.links.map((name) => (
                  <option key={name} value={name}>
                    {name}
                  </option>
                ))}
              </select>
            </div>
            <div className="field">
              <span className="field-label">방향</span>
              <div className="segmented small" role="tablist" aria-label="방향" title="그리퍼 팁이 향하는 쪽(화면 표시용, 센서 부착 위치는 그대로)">
                {ORIENTATIONS.map(([value, label]) => (
                  <button key={value} type="button" role="tab" aria-selected={value === orientation} onClick={() => turn(value)}>
                    {label}
                  </button>
                ))}
              </div>
            </div>
            {!props.draft && !replaying && assemblyControls}
            <button type="button" className="btn small" disabled={!model.groups.some((part) => part.joints.some((joint) => !jointFeedbackControlled(joint.name)))} onClick={reset}>
              기본 자세
            </button>
          </section>
        )}
      {!mini && !props.savedPreview && panel && (
        <GuiPanel id={`mechanism-controls:${mechanism.id}`} title={`${mechanism.name} 조작창`} kind="overlay" close={() => setPanel(false)} />
      )}
      {!mini && !props.savedPreview && (
        <button
          type="button"
          className="control-window"
          aria-label="조작창"
          aria-pressed={panel}
          disabled={status !== 'ready'}
          title={panel ? '조작창 닫기' : '조작창 열기'}
          onClick={() => setPanel(!panel)}
        >
          <ControlIcon />
        </button>
      )}
    </div>
  )
}
