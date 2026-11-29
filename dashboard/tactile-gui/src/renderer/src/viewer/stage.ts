// 3D stage shared by the mechanism view and 센서 부착: scene, lights, camera, orbit controls, on-demand
// rendering, eased camera moves, click (not drag) detection and ray picking. Camera defaults are -36's.

import * as THREE from 'three'
import { OrbitControls } from 'three/addons/controls/OrbitControls.js'
import type { ModelKind, RobotModel } from './robotModel'

export interface Stage {
  camera: THREE.PerspectiveCamera
  controls: OrbitControls
  render(): void
  /** Turn the camera toward `direction` around `target`, optionally to a new distance (smoothstep; instant with reduced motion). */
  moveTo(direction: THREE.Vector3, target: THREE.Vector3, durationMs: number, done?: () => void, distance?: number): void
  /** Back to the starting view. */
  home(durationMs: number): void
  /** After the model turned in place: same view direction and distance, re-centered on the model. */
  refit(): void
  /** Center of the model's current bounds. */
  center(): THREE.Vector3
  /** First hit among `objects` under a pointer event. */
  pick(event: PointerEvent, objects: THREE.Object3D[]): THREE.Intersection | undefined
  /** Called after every frame (e.g. the view cube). */
  onRender(listener: (camera: THREE.Camera) => void): void
  /** Called when the user starts orbiting (cancels any camera move). */
  onManual(listener: () => void): void
  /** A press and release within 5 px: a click, not an orbit drag. */
  onClick(listener: (event: PointerEvent) => void): void
  /** Pointer moves over the canvas. Leaving it is one more call where `pick` finds nothing, so hover states clear. */
  onMove(listener: (event: PointerEvent) => void): void
  dispose(): void
}

/** `pan`: the right or wheel button, or Shift + left, drags the view sideways (left still orbits, the wheel zooms). */
export function createStage(canvas: HTMLCanvasElement, model: RobotModel, kind: ModelKind, options: { pan?: boolean } = {}): Stage {
  const isHand = kind === 'orca-left'
  // The hand and the arm are framed by their bounds; the gripper keeps -36's fixed framing.
  const fitBounds = kind !== 'ag95'
  const scene = new THREE.Scene()
  const key = new THREE.DirectionalLight(0xffffff, 3.2)
  key.position.set(-0.3, -0.4, 0.5)
  const fill = new THREE.DirectionalLight(0xdfe8ff, 1.6)
  fill.position.set(0.3, 0.2, 0.3)
  scene.add(model.root, new THREE.HemisphereLight(0xffffff, 0x8a8f99, 2.6), key, fill)
  // Transparent canvas: the view's background shows through.
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true })
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2))
  const camera = new THREE.PerspectiveCamera(36, 1, 0.001, 10)
  camera.up.set(0, 0, 1)
  const controls = new OrbitControls(camera, canvas)
  controls.enablePan = Boolean(options.pan)
  if (options.pan) {
    // OrbitControls already pans on Shift/Ctrl + left once panning is on.
    controls.mouseButtons = { LEFT: THREE.MOUSE.ROTATE, MIDDLE: THREE.MOUSE.PAN, RIGHT: THREE.MOUSE.PAN }
    // No middle-click autoscroll while dragging the view.
    canvas.addEventListener('mousedown', (event) => event.button === 1 && event.preventDefault())
  }
  const bounds = new THREE.Box3().setFromObject(model.root)
  const distance = fitBounds ? bounds.getSize(new THREE.Vector3()).length() * 1.6 : 0.4
  // The gripper is framed 0.1 m along its finger axis, which turns with the chosen orientation.
  const aim = (): THREE.Vector3 => {
    model.root.updateMatrixWorld(true)
    return fitBounds ? new THREE.Box3().setFromObject(model.root).getCenter(new THREE.Vector3()) : model.root.localToWorld(new THREE.Vector3(0, 0, 0.1))
  }
  controls.target.copy(aim())
  // Zooming in still reaches a finger tip (the gripper's 0.1 m) when the model is a whole arm.
  controls.minDistance = Math.min(distance * 0.25, 0.1)
  controls.maxDistance = distance * 2.5
  // Default view from -36: above (35° hand, 30° gripper) and to the side.
  const pitch = THREE.MathUtils.degToRad(isHand ? 35 : 30)
  const azimuth = isHand ? (Math.PI * 3) / 4 : 0.45
  const flat = distance * Math.cos(pitch)
  camera.position.copy(controls.target).add(new THREE.Vector3(flat * Math.sin(azimuth), -flat * Math.cos(azimuth), distance * Math.sin(pitch)))
  controls.update()
  const homeTarget = controls.target.clone()
  const homeOffset = camera.position.clone().sub(homeTarget)

  const renderListeners: ((camera: THREE.Camera) => void)[] = []
  const manualListeners: (() => void)[] = []
  let width = 0
  let height = 0
  // Rendered on demand (camera, pose or highlight change), never in an idle loop.
  const render = (): void => {
    const box = canvas.getBoundingClientRect()
    if (!box.width || !box.height) return
    if (box.width !== width || box.height !== height) {
      renderer.setSize(box.width, box.height, false)
      camera.aspect = box.width / box.height
      camera.updateProjectionMatrix()
      width = box.width
      height = box.height
    }
    renderer.render(scene, camera)
    for (const listener of renderListeners) listener(camera)
  }

  let frame = 0
  const settle = (): void => {
    cancelAnimationFrame(frame)
    frame = 0
  }
  const moveTo = (direction: THREE.Vector3, target: THREE.Vector3, durationMs: number, done?: () => void, distance?: number): void => {
    settle()
    const fromDist = camera.position.distanceTo(controls.target)
    const toDist = THREE.MathUtils.clamp(distance ?? fromDist, controls.minDistance, controls.maxDistance)
    const fromTarget = controls.target.clone()
    const fromDirection = camera.position.clone().sub(fromTarget).normalize()
    const rotation = new THREE.Quaternion().setFromUnitVectors(fromDirection, direction.clone().normalize())
    const turn = new THREE.Quaternion()
    const along = new THREE.Vector3()
    const start = performance.now()
    const duration = matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : durationMs
    const step = (now: number): void => {
      const t = duration ? Math.min(1, (now - start) / duration) : 1
      const eased = t * t * (3 - 2 * t)
      turn.identity().slerp(rotation, eased)
      along.copy(fromDirection).applyQuaternion(turn)
      controls.target.lerpVectors(fromTarget, target, eased)
      camera.position.copy(controls.target).addScaledVector(along, THREE.MathUtils.lerp(fromDist, toDist, eased))
      controls.update()
      render()
      if (t < 1) frame = requestAnimationFrame(step)
      else {
        frame = 0
        done?.()
      }
    }
    frame = requestAnimationFrame(step)
  }
  controls.addEventListener('change', render)
  controls.addEventListener('start', () => {
    settle()
    for (const listener of manualListeners) listener()
  })

  const raycaster = new THREE.Raycaster()
  const pick = (event: PointerEvent, objects: THREE.Object3D[]): THREE.Intersection | undefined => {
    if (event.type === 'pointerleave') return undefined
    const rect = canvas.getBoundingClientRect()
    raycaster.setFromCamera(new THREE.Vector2(((event.clientX - rect.left) / rect.width) * 2 - 1, -((event.clientY - rect.top) / rect.height) * 2 + 1), camera)
    model.root.updateMatrixWorld(true)
    return raycaster.intersectObjects(objects, false)[0]
  }

  const clickListeners: ((event: PointerEvent) => void)[] = []
  const moveListeners: ((event: PointerEvent) => void)[] = []
  let press: { id: number; x: number; y: number } | null = null
  const down = (event: PointerEvent): void => {
    press = event.isPrimary && event.button === 0 ? { id: event.pointerId, x: event.clientX, y: event.clientY } : null
  }
  const up = (event: PointerEvent): void => {
    const start = press
    press = null
    if (!start || start.id !== event.pointerId || Math.hypot(event.clientX - start.x, event.clientY - start.y) > 5) return
    for (const listener of clickListeners) listener(event)
  }
  const move = (event: PointerEvent): void => {
    for (const listener of moveListeners) listener(event)
  }
  canvas.addEventListener('pointerdown', down)
  canvas.addEventListener('pointerup', up)
  canvas.addEventListener('pointermove', move)
  canvas.addEventListener('pointerleave', move)
  const observer = new ResizeObserver(render)
  observer.observe(canvas)

  return {
    camera,
    controls,
    render,
    moveTo,
    home: (durationMs) => moveTo(homeOffset, homeTarget, durationMs, undefined, homeOffset.length()),
    refit: () => {
      settle()
      const shift = aim().sub(controls.target)
      controls.target.add(shift)
      camera.position.add(shift)
      homeTarget.add(shift)
      controls.update()
      render()
    },
    center: () => new THREE.Box3().setFromObject(model.root).getCenter(new THREE.Vector3()),
    pick,
    onRender: (listener) => renderListeners.push(listener),
    onManual: (listener) => manualListeners.push(listener),
    onClick: (listener) => clickListeners.push(listener),
    onMove: (listener) => moveListeners.push(listener),
    dispose: () => {
      settle()
      observer.disconnect()
      canvas.removeEventListener('pointerdown', down)
      canvas.removeEventListener('pointerup', up)
      canvas.removeEventListener('pointermove', move)
      canvas.removeEventListener('pointerleave', move)
      controls.dispose()
      renderer.dispose()
    }
  }
}
