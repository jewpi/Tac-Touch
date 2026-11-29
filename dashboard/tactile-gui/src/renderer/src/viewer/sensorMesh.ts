// A sensor on a mechanism model (센서 부착 and the mechanism view): a thin plate sized by the array
// (rows × cols at SENSOR_PITCH). Display size only, not the sensor's measured dimensions.

import * as THREE from 'three'
import type { Mount, SensorGroup } from '../state/app'
import type { RobotModel } from './robotModel'

export const SENSOR_PITCH = 0.007 // m per taxel cell
export const SENSOR_THICKNESS = 0.002 // m

// A plate set flush into a finger lies at the same depth as the finger's surface, and either surface could win per
// pixel (a blotchy plate with no outline). The plate is drawn a little toward the camera where depths tie (it does
// not move), and its outline is drawn EDGE_MARGIN outside the plate, which polygon offset does not reach.
const EDGE_MARGIN = 0.0001 // m

/**
 * Plate material, after the tactile tip module on the real gripper: a dark, glossy window (the red dots are added by
 * createSensorMesh), drawn ahead of a surface at the same depth.
 */
export const sensorPlateMaterial = (): THREE.MeshStandardMaterial =>
  new THREE.MeshStandardMaterial({ color: 0x1d1517, metalness: 0.3, roughness: 0.22, polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -4 })

// A taxel dot: a small bright red core in a soft red glow that fades out (a radial gradient, added onto the dark
// window like light), unlit so it reads as an LED in the window.
const DOT_RADIUS = 0.0007 // m
const GLOW_RADIUS = 0.0024 // m
let glowTexture: THREE.Texture | null = null
const glowMap = (): THREE.Texture | null => {
  if (glowTexture || typeof document === 'undefined') return glowTexture
  const canvas = document.createElement('canvas')
  canvas.width = canvas.height = 64
  const context = canvas.getContext('2d')
  if (!context) return null
  const gradient = context.createRadialGradient(32, 32, 0, 32, 32, 32)
  gradient.addColorStop(0, 'rgba(255,255,255,0.9)')
  gradient.addColorStop(0.35, 'rgba(255,255,255,0.35)')
  gradient.addColorStop(1, 'rgba(255,255,255,0)')
  context.fillStyle = gradient
  context.fillRect(0, 0, 64, 64)
  glowTexture = new THREE.CanvasTexture(canvas)
  return glowTexture
}
const dotMaterial = (glow: boolean): THREE.MeshBasicMaterial =>
  new THREE.MeshBasicMaterial({
    color: 0xff2b2b,
    ...(glow ? { map: glowMap(), transparent: true, opacity: 0.85, depthWrite: false, blending: THREE.AdditiveBlending } : {}),
    polygonOffset: true,
    polygonOffsetFactor: -2,
    polygonOffsetUnits: -8
  })

export function createSensorMesh(rows: number, cols: number, ghost: boolean): THREE.Mesh {
  const [w, h, t] = [cols * SENSOR_PITCH, rows * SENSOR_PITCH, SENSOR_THICKNESS]
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(w, h, t), sensorPlateMaterial())
  const outline = new THREE.BoxGeometry(w + 2 * EDGE_MARGIN, h + 2 * EDGE_MARGIN, t + 2 * EDGE_MARGIN)
  mesh.add(new THREE.LineSegments(new THREE.EdgesGeometry(outline), new THREE.LineBasicMaterial({ color: 0x0b0809 })))
  outline.dispose()
  // One dot per taxel cell, at the cell centers on the outer (+Z) face.
  const [core, glow] = [new THREE.CircleGeometry(DOT_RADIUS, 20), new THREE.PlaneGeometry(2 * GLOW_RADIUS, 2 * GLOW_RADIUS)]
  const [coreMaterial, glowMaterial] = [dotMaterial(false), dotMaterial(true)]
  for (let r = 0; r < rows; r++)
    for (let c = 0; c < cols; c++) {
      const [x, y] = [(c + 0.5) * SENSOR_PITCH - w / 2, h / 2 - (r + 0.5) * SENSOR_PITCH]
      for (const [geometry, material, lift] of [[glow, glowMaterial, 0.00005], [core, coreMaterial, 0.0001]] as const) {
        const dot = new THREE.Mesh(geometry, material)
        dot.position.set(x, y, t / 2 + lift)
        dot.renderOrder = 3
        // Picking finds the plate itself (its userData names the sensor), never a dot on it.
        dot.raycast = () => {}
        mesh.add(dot)
      }
    }
  mesh.renderOrder = 2
  setGhost(mesh, ghost)
  return mesh
}

/** Ghost: half transparent (dots included) while it follows the pointer; solid once placed. */
export function setGhost(mesh: THREE.Mesh, ghost: boolean): void {
  mesh.traverse((object) => {
    if (!(object instanceof THREE.Mesh)) return
    const material = object.material as THREE.Material
    const base = (material.userData['opacity'] ??= material.opacity) as number
    material.transparent = ghost || base < 1
    material.opacity = ghost ? base * 0.45 : base
    material.depthWrite = !ghost && base >= 1
    material.needsUpdate = true
  })
}

export function applyMount(object: THREE.Object3D, mount: Pick<Mount, 'position' | 'rotation'>): void {
  const [x, y, z] = mount.position
  const [rx, ry, rz] = mount.rotation.map((deg) => THREE.MathUtils.degToRad(deg))
  object.position.set(x / 1000, y / 1000, z / 1000)
  object.rotation.set(rx, ry, rz, 'XYZ')
}

const tenth = (value: number): number => Math.round(value * 10) / 10

/** Position (mm) and XYZ rotation (°) of an object in its link's frame, to 0.1. */
export function readMount(object: THREE.Object3D): Pick<Mount, 'position' | 'rotation'> {
  const rotation = new THREE.Euler().setFromQuaternion(object.quaternion, 'XYZ')
  return {
    position: [tenth(object.position.x * 1000), tenth(object.position.y * 1000), tenth(object.position.z * 1000)],
    rotation: [tenth(THREE.MathUtils.radToDeg(rotation.x)), tenth(THREE.MathUtils.radToDeg(rotation.y)), tenth(THREE.MathUtils.radToDeg(rotation.z))]
  }
}

/** Put a sensor (a child of `link`) on the surface under a hit, its +Z along the face normal. */
export function placeOnHit(object: THREE.Object3D, link: THREE.Object3D, hit: THREE.Intersection): void {
  if (!hit.face) return
  const normal = hit.face.normal.clone().transformDirection(hit.object.matrixWorld)
  link.updateMatrixWorld(true)
  object.position.copy(link.worldToLocal(hit.point.clone().addScaledVector(normal, SENSOR_THICKNESS / 2)))
  const facing = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 0, 1), normal)
  object.quaternion.copy(link.getWorldQuaternion(new THREE.Quaternion()).invert().multiply(facing))
}

/**
 * Sensor plates saved in a MY 기구 (links of its URDF): an empty one is dimmed to mark the place; one a sensor fills
 * is hidden, as that sensor's own plate (with its pin and values) is drawn there.
 */
export function showSlots(model: RobotModel, slots: MySensorInfo[], groups: SensorGroup[]): void {
  for (const slot of slots) {
    const filled = groups.some((g) => g.slot === slot.link && g.mount)
    for (const mesh of model.linkMeshes.get(slot.link) ?? []) mesh.visible = !filled
    model.dimLink(slot.link, filled ? 1 : 0.35)
  }
}

/** Geometry identity used by both standalone and mounted mechanism views. */
export const mountedSensorsKey = (groups: SensorGroup[]): string => JSON.stringify(groups.map((group) => ({
  id: group.id, mount: group.mount, rows: group.rows, cols: group.cols, slot: group.slot,
  product: group.product && { profile_id: group.product.profile_id, version: group.product.version, sensors: group.product.sensors }
})))

/** Show legacy array plates or a product's individual sensors under its tip installation transform. */
export function showMounted(model: RobotModel, groups: SensorGroup[]): void {
  for (const link of Object.values(model.robot.links))
    for (const child of [...link.children]) if (child.userData['sensor']) disposeFacePreview(child)
  for (const group of groups) {
    const link = group.mount && model.robot.links[group.mount.link]
    if (!group.mount || !link) continue
    const root = group.product ? new THREE.Group() : createSensorMesh(group.rows, group.cols, false)
    root.userData['sensor'] = group.id
    root.userData['sensorAnchor'] = true
    applyMount(root, group.mount)
    if (group.product) {
      for (const sensor of group.product.sensors) {
        const mesh = createSensorMesh(1, 1, false)
        mesh.userData['sensor'] = group.id
        mesh.userData['productSensor'] = sensor.sensor_id
        mesh.userData['channelId'] = sensor.channel_id
        // Both transforms use mm and XYZ Euler degrees. Nesting composes orientation and translation;
        // adding vectors or Euler angles would put rotated tips in the wrong position.
        applyMount(mesh, sensor)
        root.add(mesh)
      }
    }
    link.add(root)
  }
}

/**
 * 센서 부착 면 step: a translucent plane over one face (±X/±Y/±Z) of a link's own bounds, a hair outside it,
 * to preview the face under the pointer. A child of `link`, in its frame.
 */
export function facePreview(link: THREE.Object3D, meshes: THREE.Mesh[], face: string): THREE.Mesh {
  link.updateMatrixWorld(true)
  const toLink = link.matrixWorld.clone().invert()
  const bounds = new THREE.Box3()
  for (const mesh of meshes) {
    if (!mesh.geometry.boundingBox) mesh.geometry.computeBoundingBox()
    bounds.union(mesh.geometry.boundingBox!.clone().applyMatrix4(toLink.clone().multiply(mesh.matrixWorld)))
  }
  const axis = 'XYZ'.indexOf(face[1])
  const sign = face[0] === '-' ? -1 : 1
  const [u, v] = [0, 1, 2].filter((i) => i !== axis)
  const size = bounds.getSize(new THREE.Vector3())
  const geometry = new THREE.PlaneGeometry(size.getComponent(u), size.getComponent(v))
  const plane = new THREE.Mesh(
    geometry,
    new THREE.MeshBasicMaterial({ color: 0xd9663b, transparent: true, opacity: 0.3, side: THREE.DoubleSide, depthWrite: false })
  )
  plane.add(new THREE.LineSegments(new THREE.EdgesGeometry(geometry), new THREE.LineBasicMaterial({ color: 0xd9663b })))
  // The plane lies in its XY facing +Z: X along axis u, Y along axis v (flipped to keep it right-handed), Z the face normal.
  const normal = new THREE.Vector3().setComponent(axis, sign)
  const x = new THREE.Vector3().setComponent(u, 1)
  const y = new THREE.Vector3().setComponent(v, 1)
  if (new THREE.Vector3().crossVectors(x, y).dot(normal) < 0) y.negate()
  plane.quaternion.setFromRotationMatrix(new THREE.Matrix4().makeBasis(x, y, normal))
  plane.position.copy(bounds.getCenter(new THREE.Vector3())).setComponent(axis, (sign > 0 ? bounds.max : bounds.min).getComponent(axis) + sign * 0.0005)
  plane.renderOrder = 3
  return plane
}

/** Takes a face preview off its link and frees its own geometries and materials (removal alone keeps them on the GPU). */
export function disposeFacePreview(plane: THREE.Object3D | undefined): void {
  plane?.removeFromParent()
  plane?.traverse((object) => {
    const { geometry, material } = object as THREE.Mesh
    geometry?.dispose()
    for (const each of [material].flat()) each?.dispose()
  })
}

const AXIS_COLORS = [0xe5484d, 0x30a46c, 0x3e63dd] // x red, y green, z blue

/**
 * Arrow for the mount value under the pointer, in the link's frame at the sensor: a straight arrow along a position
 * axis, or a curved arrow showing the turn a positive rotation value makes (right-hand rule). Rotation is XYZ Euler,
 * so rx turns about the link's X, ry about X-rotated Y, and rz about the sensor's own Z. Shaded, half transparent
 * and drawn over the model.
 */
export function mountHint(mount: Pick<Mount, 'position' | 'rotation'>, part: 'position' | 'rotation', axis: number, size: number): THREE.Object3D {
  const [rx, ry, rz] = mount.rotation.map((deg) => THREE.MathUtils.degToRad(deg))
  const unit = new THREE.Vector3().setComponent(axis, 1)
  const direction =
    part === 'position' || axis === 0 ? unit : unit.applyEuler(axis === 1 ? new THREE.Euler(rx, 0, 0, 'XYZ') : new THREE.Euler(rx, ry, rz, 'XYZ'))
  const color = new THREE.Color(AXIS_COLORS[axis])
  const material = new THREE.MeshStandardMaterial({
    color,
    emissive: color.clone().multiplyScalar(0.35),
    roughness: 0.35,
    metalness: 0.1,
    transparent: true,
    opacity: 0.72,
    depthTest: false,
    depthWrite: false
  })
  const up = new THREE.Vector3(0, 1, 0)
  // Built along +Y (straight) or around +Z (curved), then turned onto the axis.
  const shape = new THREE.Group()
  if (part === 'position') {
    const shaft = new THREE.Mesh(new THREE.CylinderGeometry(size * 0.06, size * 0.06, size * 0.7, 20), material)
    shaft.position.y = size * 0.35
    const head = new THREE.Mesh(new THREE.ConeGeometry(size * 0.15, size * 0.32, 24), material)
    head.position.y = size * 0.86
    shape.add(shaft, head)
    shape.quaternion.setFromUnitVectors(up, direction)
  } else {
    const radius = size * 0.6
    const sweep = Math.PI * 1.5
    const arc = new THREE.Mesh(new THREE.TorusGeometry(radius, size * 0.06, 14, 64, sweep), material)
    const head = new THREE.Mesh(new THREE.ConeGeometry(size * 0.16, size * 0.34, 24), material)
    head.position.set(radius * Math.cos(sweep), radius * Math.sin(sweep), 0)
    head.quaternion.setFromUnitVectors(up, new THREE.Vector3(-Math.sin(sweep), Math.cos(sweep), 0))
    // The axis it turns about.
    const pin = new THREE.Mesh(new THREE.CylinderGeometry(size * 0.025, size * 0.025, size * 1.3, 12), material)
    pin.rotation.x = Math.PI / 2
    shape.add(arc, head, pin)
    shape.quaternion.setFromUnitVectors(new THREE.Vector3(0, 0, 1), direction)
  }
  shape.traverse((object) => (object.renderOrder = 10))
  const group = new THREE.Group()
  group.position.set(...(mount.position.map((v) => v / 1000) as [number, number, number]))
  group.add(shape)
  return group
}