// 센서 부착: place a sensor on a mechanism model. 기구 (dropdown, and for a hand or gripper, built-in or inside a MY 기구,
// 기본 위치 or 직접 수정). 기본 위치 attaches it at once to the mechanism's next default spot (viewer/defaultMounts.ts). 직접 수정
// goes on: 링크 (hover/click) › 면 (click: the camera turns slowly to face it) › 위치 (a ghost follows the pointer
// on that face; click fixes it, numbers adjust). The placement is a display setting for the GUI, not a measured
// mounting position.

import { useEffect, useRef, useState, type Dispatch, type ReactElement } from 'react'
import { NumberInput } from '../../shared/ui/NumberInput'
import * as THREE from 'three'
import { takenLinks, visualOf, type Action, type AppState, type Mechanism, type Mount } from '../../state/app'
import { loadAssets } from '../../viewer/assets'
import { createRobotModel, mountViewCube, type RobotModel } from '../../viewer/robotModel'
import { getMechanismOrientation } from '../../viewer/displayOrientation'
import { applyMount, createSensorMesh, disposeFacePreview, facePreview, mountHint, placeOnHit, readMount, SENSOR_PITCH, setGhost, showMounted } from '../../viewer/sensorMesh'
import { createStage, type Stage } from '../../viewer/stage'
import { defaultSpots, mayHaveDefaultSpots, nextDefaultMount } from '../../viewer/defaultMounts'
import { Dialog } from '../../shared/ui/Dialog'
import { Spinner } from '../../shared/ui/status'
import { ChevronRightIcon, HomeIcon } from '../../icons'

const STEPS = ['기구', '링크', '면', '위치']
const TURN_MS = 1400 // slower than the view cube (700 ms): the user follows which face comes to the front
const DOUBLE_MS = 500 // two clicks on one link this close together count as a double-click (Windows default)
const AXES = ['X', 'Y', 'Z'] as const

export const modelKindOf = (m: Mechanism): ReturnType<typeof visualOf> => visualOf(m)

type Placement = Pick<Mount, 'position' | 'rotation'>

export function AttachDialog(props: {
  state: AppState
  groupId: string
  mechanismId: string | null
  /** The mechanism was already chosen (센서 추가 › 기구 배정): start at 링크. */
  chosen?: boolean
  /** A link face clicked in the 기구 view: start at 위치 on that face (a new placement, even for an attached sensor). */
  at?: { link: string; face: string }
  dispatch: Dispatch<Action>
  onClose: () => void
  onModelReady?: (ready: boolean) => void
}): ReactElement {
  const { state } = props
  const group = state.groups.find((g) => g.id === props.groupId)
  const choices = state.mechanisms.filter((m) => modelKindOf(m))
  const [mechanismId, setMechanismId] = useState(props.mechanismId ?? group?.mechanismId ?? choices[0]?.id ?? '')
  const mechanism = choices.find((m) => m.id === mechanismId)
  const kind = mechanism && modelKindOf(mechanism)
  // A sensor already attached to this mechanism opens at 위치 with its placement, ready to adjust.
  const editing = !props.at && group?.mount && group.mechanismId === mechanismId ? group.mount : null
  // A chosen mechanism skips 기구, unless it has default spots: then 기구 offers 기본 위치 first. A MY 기구 has them when
  // it carries an AG95 or ORCA hand, known once its model loads: until then it waits at 기구, then moves on if not.
  const [step, setStep] = useState(editing || props.at ? 3 : props.chosen && !mayHaveDefaultSpots(kind) ? 1 : 0)
  const skipUnlessSpots = useRef(step === 0 && props.chosen)
  // Whether the loaded model has default spots (null until it loads; the built-in hand and gripper are known).
  const [modelSpots, setModelSpots] = useState<boolean | null>(null)
  const withSpots = modelSpots ?? (kind === 'ag95' || kind === 'orca-left')
  // 기본 위치 (checked first) attaches at the next default spot; 직접 수정 goes on to 링크 › 면 › 위치.
  const [mode, setMode] = useState<'default' | 'manual'>('default')
  // The next free default spot, once the model is loaded (null: none, or every spot taken).
  const [preset, setPreset] = useState<{ label: string; mount: Mount } | null>(null)
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading')
  const onModelReady = props.onModelReady
  useEffect(() => {
    if (status !== 'loading') onModelReady?.(status === 'ready')
  }, [status, onModelReady])
  const [hovered, setHovered] = useState<string | null>(null)
  const [link, setLink] = useState<string | null>(editing?.link ?? props.at?.link ?? null)
  const [face, setFace] = useState<string | null>(editing?.face ?? props.at?.face ?? null)
  const [turning, setTurning] = useState(false)
  // The number under the pointer: its axis (position) or turn (rotation) is drawn on the model.
  const [hint, setHint] = useState<{ part: 'position' | 'rotation'; axis: number } | null>(null)
  const [placed, setPlaced] = useState<Placement | null>(editing && { position: editing.position, rotation: editing.rotation })
  const initial = useRef({ mechanismId, link, face, placement: JSON.stringify(placed) }).current
  const { mechanismId: initialMechanism, link: initialLink, face: initialFace, placement: initialPlacement } = initial
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const cubeRef = useRef<SVGSVGElement>(null)
  const scene = useRef<{ model: RobotModel; stage: Stage; ghost: THREE.Mesh } | null>(null)
  // 면: the plane previewing the hovered face of the chosen link.
  const shownFace = useRef<{ face: string; plane: THREE.Object3D } | null>(null)
  // Stage listeners are bound once per model and read the current flow from here.
  const flow = useRef({ step, link, face, placed, turning, hovered })
  flow.current = { step, link, face, placed, turning, hovered }

  const others = state.groups.filter((g) => g.mechanismId === mechanismId && g.id !== props.groupId)
  const othersKey = others.map((g) => `${g.id}:${JSON.stringify(g.mount ?? null)}`).join(',')

  useEffect(() => {
    if (!kind || !group) return
    let disposed = false
    let cleanup = (): void => {}
    setStatus('loading')
    setModelSpots(null)
    loadAssets(kind)
      .then((assets) => {
        const canvas = canvasRef.current
        const cube = cubeRef.current
        if (disposed || !canvas || !cube) return
        // Same orientation as the mechanism view; mounts are in link frames either way.
        const model = createRobotModel(kind, assets, getMechanismOrientation(mechanismId))
        const stage = createStage(canvas, model, kind, { pan: true })
        stage.onRender(mountViewCube(cube, kind === 'orca-left' ? 1 : -1, (direction) => stage.moveTo(direction, stage.center(), 700)))
        const ghost = createSensorMesh(group.rows, group.cols, true)
        const meshes = [...model.linkMeshes.values()].flat()
        // Turn toward a link face and close in so the link fills about half the view.
        const faceLink = (name: string, direction: THREE.Vector3, ms: number, done?: () => void): void => {
          const bounds = new THREE.Box3()
          for (const mesh of model.linkMeshes.get(name) ?? []) bounds.expandByObject(mesh)
          const fill = bounds.getSize(new THREE.Vector3()).length() / 2 / Math.tan(THREE.MathUtils.degToRad(stage.camera.fov / 2))
          stage.moveTo(direction, bounds.getCenter(new THREE.Vector3()), ms, done, fill * 2)
        }

        // 면: show the hovered face of the chosen link as a translucent plane (null: none).
        const previewFace = (link: string, face: string | null): void => {
          if (shownFace.current?.face === face) return
          disposeFacePreview(shownFace.current?.plane)
          shownFace.current = null
          if (face) {
            const plane = facePreview(model.robot.links[link], model.linkMeshes.get(link) ?? [], face)
            model.robot.links[link].add(plane)
            shownFace.current = { face, plane }
          }
          stage.render()
        }

        stage.onMove((event) => {
          const { step, link, face, placed, turning, hovered } = flow.current
          if (step === 1) {
            const hit = stage.pick(event, meshes)
            const name = (hit && model.linkOf(hit.object)) ?? null
            canvas.style.cursor = name ? 'pointer' : ''
            if (name !== hovered) setHovered(name)
          } else if (step === 2 && link && !turning) {
            const view = model.faceView(link, stage.pick(event, model.linkMeshes.get(link) ?? []))
            canvas.style.cursor = view ? 'pointer' : ''
            previewFace(link, view?.face ?? null)
          } else if (step === 3 && link && !placed && !turning) {
            const hit = stage.pick(event, model.linkMeshes.get(link) ?? [])
            // Only the chosen face carries the ghost; elsewhere it hides.
            const onFace = Boolean(hit && model.faceView(link, hit)?.face === face)
            if (hit && onFace) placeOnHit(ghost, model.robot.links[link], hit)
            ghost.visible = onFace
            canvas.style.cursor = onFace ? 'crosshair' : ''
            stage.render()
          }
        })
        // 링크: a second click on the same link within DOUBLE_MS (a double-click) picks it and goes on to 면.
        let lastClick = { link: '', at: -Infinity }
        stage.onClick((event) => {
          const { step, link, placed, turning } = flow.current
          if (step === 1) {
            const hit = stage.pick(event, meshes)
            const name = hit && model.linkOf(hit.object)
            if (!name) return
            setLink(name)
            const double = name === lastClick.link && event.timeStamp - lastClick.at < DOUBLE_MS
            lastClick = double ? { link: '', at: -Infinity } : { link: name, at: event.timeStamp }
            if (double) setStep(2)
          } else if (step === 2 && link && !turning) {
            const view = model.faceView(link, stage.pick(event, model.linkMeshes.get(link) ?? []))
            if (!view) return
            setFace(view.face)
            setTurning(true)
            faceLink(link, view.direction, TURN_MS, () => {
              setTurning(false)
              setStep(3)
            })
          } else if (step === 3 && !placed && ghost.visible) {
            setGhost(ghost, false)
            setPlaced(readMount(ghost))
            canvas.style.cursor = ''
            stage.render()
          }
        })
        // Orbiting mid-turn stops the turn; the face is still chosen.
        stage.onManual(() => {
          if (!flow.current.turning) return
          setTurning(false)
          setStep(3)
        })

        // Opened at a face (adjusting an attached sensor, or a face clicked in the 기구 view): face it; an attached
        // sensor is shown fixed where it is, a new one follows the pointer on that face.
        const { step, link, face, placed } = flow.current
        if (step === 3 && link && face && model.robot.links[link]) {
          if (placed) {
            applyMount(ghost, placed)
            setGhost(ghost, false)
          }
          model.root.updateMatrixWorld(true)
          const direction = new THREE.Vector3().setComponent('XYZ'.indexOf(face[1]), face[0] === '-' ? -1 : 1)
          faceLink(link, direction.transformDirection(model.robot.links[link].matrixWorld), 0)
        }

        scene.current = { model, stage, ghost }
        setStatus('ready')
        stage.render()
        cleanup = () => {
          disposeFacePreview(shownFace.current?.plane)
          stage.dispose()
          scene.current = null
          shownFace.current = null
        }
      })
      .catch((error: unknown) => {
        if (disposed) return
        console.error('mechanism model:', error)
        setStatus('error')
      })
    return () => {
      disposed = true
      cleanup()
    }
  }, [kind, mechanismId])

  // Other sensors already attached to this mechanism, and the next default spot they leave free.
  useEffect(() => {
    const current = scene.current
    if (!current || status !== 'ready') return
    showMounted(current.model, others)
    current.stage.render()
    const spots = defaultSpots(current.model)
    setModelSpots(spots.length > 0)
    setPreset(spots.length ? nextDefaultMount(current.model, takenLinks(state.groups, mechanismId, props.groupId), spots) : null)
    if (skipUnlessSpots.current && !spots.length) setStep(1)
    skipUnlessSpots.current = false
  }, [status, othersKey])

  // Link fading per step: hover 1 / others 0.5 while picking; the chosen link 1 / others 0.1 after.
  useEffect(() => {
    const current = scene.current
    if (!current) return
    // The face preview belongs to 면 only (it stays through the turn to the chosen face, then goes at 위치).
    if (step !== 2 && shownFace.current) {
      disposeFacePreview(shownFace.current.plane)
      shownFace.current = null
    }
    const focus = step === 1 ? (hovered ?? link) : step >= 2 ? link : null
    current.model.fade((name) => (!focus || name === focus ? 1 : step === 1 ? 0.5 : 0.1))
    const { ghost } = current
    if (step === 3 && link) {
      if (ghost.parent !== current.model.robot.links[link]) current.model.robot.links[link].add(ghost)
      if (!placed) {
        setGhost(ghost, true)
        ghost.visible = false
      }
    } else ghost.removeFromParent()
    current.stage.render()
  }, [status, step, hovered, link, placed === null])

  // 기본 위치: the sensor shown where 완료 will put it.
  const byDefault = withSpots && mode === 'default'
  useEffect(() => {
    const current = scene.current
    const target = preset && current?.model.robot.links[preset.mount.link]
    if (!current || !target || !group || step !== 0 || !byDefault) return
    const plate = createSensorMesh(group.rows, group.cols, false)
    applyMount(plate, preset.mount)
    target.add(plate)
    current.stage.render()
    return () => {
      disposeFacePreview(plate)
      current.stage.render()
    }
  }, [status, step, byDefault, preset])

  useEffect(() => {
    const current = scene.current
    const target = link && current?.model.robot.links[link]
    if (!current || !target || !placed || !hint || step !== 3 || !group) return
    const size = Math.max(0.02, Math.max(group.rows, group.cols) * SENSOR_PITCH * 1.2)
    const helper = mountHint(placed, hint.part, hint.axis, size)
    target.add(helper)
    current.stage.render()
    return () => {
      helper.removeFromParent()
      current.stage.render()
    }
  }, [status, step, link, placed, hint])

  if (!group)
    return (
      <Dialog panelId="sensor_placement" title="센서 부착" onClose={props.onClose}>
        <p className="notice">센서를 찾을 수 없습니다</p>
      </Dialog>
    )

  const adjust = (part: 'position' | 'rotation', axis: number, value: number): void => {
    const current = scene.current
    if (!placed || !current || !Number.isFinite(value)) return
    const next: Placement = { position: [...placed.position], rotation: [...placed.rotation] }
    next[part][axis] = value
    setPlaced(next)
    applyMount(current.ghost, next)
    current.stage.render()
  }
  // The step row and 이전 move between steps: an earlier one is always open again (leaving 면 or 위치 drops the chosen
  // face and placement, as 이전 does), a later one once what it needs is chosen.
  const reach = status !== 'ready' ? 0 : !link ? 1 : !face ? 2 : 3
  const canGo = (i: number): boolean => !turning && i !== step && (i < step || i <= reach)
  const goTo = (i: number): void => {
    if (i < step && step >= 2) {
      setPlaced(null)
      setFace(null)
    }
    setStep(i)
  }
  const attach = (mount: Mount): void => {
    if (!mechanism) return
    // A sensor filling a MY 기구 plate keeps it only where it was; moved, the plate shows again as an empty place.
    const old = group.mount
    const kept =
      group.mechanismId === mechanism.id && old?.link === mount.link &&
      mount.position.every((v, i) => v === old.position[i]) && mount.rotation.every((v, i) => v === old.rotation[i])
    props.dispatch({ type: 'groups/update', id: group.id, patch: { mechanismId: mechanism.id, link: mount.link, mount, slot: kept ? group.slot : null } })
    props.onClose()
  }
  const confirm = (): void => {
    if (link && face && placed) attach({ link, face, ...placed })
  }
  const shownLink = step === 1 ? (hovered ?? link) : link

  return (
    <Dialog
      panelId="sensor_placement"
      closeReason={() => (
        mechanismId !== initialMechanism || link !== initialLink || face !== initialFace ||
        JSON.stringify(placed) !== initialPlacement
      ) ? 'unsaved_edits' : undefined}
      title="센서 부착"
      subtitle={`${group.name} · ${group.rows}×${group.cols}`}
      className="attach-dialog"
      onClose={props.onClose}
      footer={
        <>
          <span className="muted mono push-left">{[shownLink, step >= 2 && face].filter(Boolean).join(' · ')}</span>
          {step > 0 && (
            <button type="button" className="btn" disabled={turning} onClick={() => goTo(step - 1)}>
              이전
            </button>
          )}
          {step === 0 && byDefault && (
            <button type="button" className="btn primary" disabled={status !== 'ready' || !preset} onClick={() => preset && attach(preset.mount)}>
              완료
            </button>
          )}
          {step < 2 && !(step === 0 && byDefault) && (
            <button type="button" className="btn primary" disabled={status !== 'ready' || (step === 1 && !link)} onClick={() => setStep(step + 1)}>
              다음
            </button>
          )}
          {step === 3 && (
            <button type="button" className="btn primary" disabled={!placed} onClick={confirm}>
              확정
            </button>
          )}
        </>
      }
    >
      {/* 기본 위치 has no 링크 › 면 › 위치 to go through. */}
      {!(step === 0 && byDefault) && <ol className="stepper attach-steps">
        {STEPS.map((label, i) => (
          <li key={label} className={i === step ? 'current' : i < step ? 'done' : ''} aria-current={i === step ? 'step' : undefined}>
            {i > 0 && <ChevronRightIcon />}
            {canGo(i) ? (
              <button type="button" className="stepper-link" title={`${label} 단계로`} onClick={() => goTo(i)}>
                {label}
              </button>
            ) : (
              label
            )}
          </li>
        ))}
      </ol>}
      {step === 0 && (
        <div className="field">
          <label className="field-label" htmlFor="attach-mechanism">
            기구
          </label>
          <select
            id="attach-mechanism"
            className="text-input"
            value={mechanismId}
            onChange={(event) => {
              setMechanismId(event.target.value)
              setLink(null)
              setHovered(null)
              setFace(null)
              setPlaced(null)
            }}
          >
            {choices.map((m) => (
              <option key={m.id} value={m.id}>
                {m.name} · {m.model}
              </option>
            ))}
          </select>
        </div>
      )}
      {step === 0 && withSpots && (
        <fieldset className="attach-mode">
          <legend className="field-label">부착 위치</legend>
          <label className="inline">
            <input type="radio" name="attach-mode" checked={mode === 'default'} onChange={() => setMode('default')} />
            기본 위치
          </label>
          <label className="inline">
            <input type="radio" name="attach-mode" checked={mode === 'manual'} onChange={() => setMode('manual')} />
            직접 수정
          </label>
          {byDefault && status === 'ready' && (
            <span className="muted">{preset ? `${preset.label}에 붙입니다` : '기본 위치가 모두 차 있습니다. 직접 수정으로 붙이세요.'}</span>
          )}
        </fieldset>
      )}
      <div className="attach-stage">
        {kind && <canvas ref={canvasRef} key={mechanismId} className="mechanism-canvas" aria-label={`${mechanism?.name} 3D 모델`} />}
        {kind && (
          <div className="attach-view" style={status === 'ready' ? undefined : { display: 'none' }}>
            <svg ref={cubeRef} className="view-cube" viewBox="0 0 128 128" role="group" aria-label="뷰 큐브" />
            <button type="button" className="icon-button attach-home" aria-label="원위치" title="원위치" onClick={() => scene.current?.stage.home(700)}>
              <HomeIcon />
            </button>
          </div>
        )}
        {kind && status === 'loading' && <Spinner className="mechanism-loading" label="모델 불러오는 중" />}
        {(!kind || status === 'error') && <p className="notice attach-notice">{kind ? '모델을 불러오지 못했습니다' : '3D 모델이 있는 기구가 없습니다'}</p>}
      </div>
      {step === 3 && placed && (
        <div className="attach-numbers">
          {(['position', 'rotation'] as const).map((part) => (
            <div key={part} className="attach-row" role="group" aria-label={part === 'position' ? '위치 (mm)' : '회전 (°)'}>
              <span className="field-label">{part === 'position' ? '위치 mm' : '회전 °'}</span>
              {AXES.map((axis, i) => (
                <label key={axis} className="inline" onMouseEnter={() => setHint({ part, axis: i })} onMouseLeave={() => setHint(null)}>
                  <span className="muted">{part === 'position' ? axis.toLowerCase() : `r${axis.toLowerCase()}`}</span>
                  <NumberInput className="num-input" step={part === 'position' ? 0.5 : 5} value={placed[part][i]} onValue={(value) => adjust(part, i, value)} />
                </label>
              ))}
            </div>
          ))}
          <button
            type="button"
            className="btn small"
            onClick={() => {
              setPlaced(null)
              if (scene.current) setGhost(scene.current.ghost, true)
            }}
          >
            다시 놓기
          </button>
        </div>
      )}
    </Dialog>
  )
}
