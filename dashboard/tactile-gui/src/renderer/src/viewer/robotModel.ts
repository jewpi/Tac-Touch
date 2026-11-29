// Mechanism 3D model from URDF + STL, ported from S15P31C105-36 (Tactile-Touch-GUI src/gripper-model.mjs).
// Display only: joint values are poses within the URDF limits, not device commands or measured positions.

import * as THREE from 'three'
import { STLLoader } from 'three/addons/loaders/STLLoader.js'
import URDFLoader, { type URDFJoint, type URDFRobot } from 'urdf-loader'
import { SENSOR_LINK } from './composeUrdf'
import { openingFrom, type Opening } from './opening'
import { sensorPlateMaterial } from './sensorMesh'
import type { GuiMcpMechanismOrientation as Orientation } from '../../../shared/mcpGui.mjs'
import type { MyFeedbackPart } from '../../../shared/myFeedback'

/** A built-in model, or a MY 기구 saved by URDF로 저장 (`my:<이름>`, read from the app's MY 기구 folder). */
export type ModelKind = 'ag95' | 'orca-left' | 'nova2' | `my:${string}`
export interface ModelAssets {
  urdf: string
  meshes: Record<string, Uint8Array>
  /** A MY 기구's saved joint values (rad): it opens in that pose, which is also its 기본 자세. */
  pose?: Record<string, number>
  /** A MY 기구's sensor plates (they are links of its URDF). */
  sensors?: MySensorInfo[]
  /** Validated or recognized ROS pose targets for a saved MY 기구. */
  feedbackParts?: MyFeedbackPart[]
}
export interface JointGroup {
  name: string
  joints: URDFJoint[]
}
export interface FaceView {
  direction: THREE.Vector3
  target: THREE.Vector3
  face: string
}

export interface RobotModel {
  robot: URDFRobot
  /** Display root: AG95 from gripper_base_link (the simulation stand is dropped), ORCA stood upright, Nova 2 from base_link, then turned to the orientation. */
  root: THREE.Object3D
  groups: JointGroup[]
  links: string[]
  linkMeshes: Map<string, THREE.Mesh[]>
  /** Reference pose per joint name. */
  rest: Record<string, number>
  /** Keep one link opaque and fade the others to 20% (null: all opaque). */
  selectLink(name: string | null): void
  /** Opacity per link (1 = opaque); faded links do not hide what is behind them. */
  fade(opacity: (link: string) => number): void
  /** A standing opacity for one link (an empty MY 기구 sensor slot), kept under every fade; 1 clears it. */
  dimLink(name: string, opacity: number): void
  /** 개폐 in mm for each two-finger gripper driver (AG95, also inside a MY 기구), from this model's geometry. */
  openings: Opening[]
  /** Link name of a hit mesh. */
  linkOf(object: THREE.Object3D): string | undefined
  /** Camera direction facing the clicked face of a link (nearest local ±X/±Y/±Z). */
  faceView(name: string, hit: THREE.Intersection | undefined): FaceView | null
  /** Turn the display root to an orientation in place (pose, sensors and highlight stay). */
  orient(orientation: Orientation): void
}

const MODEL_LABEL: Record<string, string> = {
  ag95: 'DH AG95 공식 모델',
  'orca-left': 'ORCA v2 왼손 공식 모델',
  nova2: 'Dobot Nova 2 공식 모델'
}
export const modelLabel = (kind: ModelKind): string => MODEL_LABEL[kind] ?? `MY 기구 ${kind.slice(3)}`

/**
 * Where the fingers point on screen: up as in the URDF, down as on an arm, or lying horizontal (toward the
 * default camera, jaws still opening sideways). Display only; sensor mounts are in link frames and do not change.
 */
export const ORIENTATIONS: [Orientation, string][] = [
  ['up', '위'],
  ['down', '아래'],
  ['side', '수평']
]
const TURN: Record<Orientation, THREE.Quaternion> = {
  up: new THREE.Quaternion(),
  down: new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), Math.PI),
  side: new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), Math.PI / 2)
}

// ORCA parts by the first link of each chain in the pinned URDF (middle and ring share the M prefix).
const ORCA_GROUPS: [string, string, number][] = [
  ['손목', 'L-Carpals_719fff8c', 1],
  ['엄지', 'T-TP-L_92b8100b', 4],
  ['검지', 'I-AP-L_57ce92f7', 3],
  ['중지', 'M-AP_e04a96f2', 3],
  ['약지', 'M-AP_6ec59111', 3],
  ['소지', 'P-AP_f5e42b61', 3]
]
// Thumb reference pose from -36 (screen reference only).
const ORCA_THUMB_REST = [-0.7854, 0.9598, 0.3087, 0.1268]

/**
 * The ORCA hand's joint groups (손목, 엄지 … 소지) with its link names under `prefix` ('' for the built-in hand, the
 * mount prefix such as orca_left_ inside a MY 기구); null when a chain is not all there.
 */
export function orcaGroups(robot: URDFRobot, prefix = ''): JointGroup[] | null {
  const joints = Object.values(robot.joints).filter((j) => j.jointType === 'revolute' && j.type !== 'URDFMimicJoint')
  const groups: JointGroup[] = []
  for (const [name, childName, count] of ORCA_GROUPS) {
    const first = joints.find((j) => j.children.some((child) => child.name === prefix + childName))
    const members: URDFJoint[] = []
    first?.traverse((candidate) => {
      const joint = joints.find((j) => j === candidate)
      if (joint && (count !== 1 || joint === first)) members.push(joint)
    })
    if (members.length !== count) return null
    groups.push({ name, joints: members })
  }
  return groups
}

/** Link name prefixes of the ORCA hands in a model ('' for the built-in hand): each wrist link's name before L-Carpals. */
export const orcaPrefixes = (robot: URDFRobot): string[] =>
  Object.keys(robot.links).flatMap((name) => {
    const prefix = /^(.*)L-Carpals_719fff8c$/.exec(name)?.[1]
    return prefix === undefined ? [] : [prefix]
  })

// STL parsing is the slow part; views of the same model share geometries.
const geometries = new Map<string, THREE.BufferGeometry>()

function loadRobot(kind: ModelKind, assets: ModelAssets, visual: boolean): {
  robot: URDFRobot
  root: THREE.Object3D
  groups: JointGroup[]
} {
  const xml = new DOMParser().parseFromString(assets.urdf, 'text/xml')
  if (xml.querySelector('parsererror')) throw new Error('Invalid URDF')
  const loader = new URDFLoader()
  loader.parseVisual = visual
  loader.packages = { dh_robotics_ag95_description: '', orcahand_description: '', dobot_rviz: '' }
  loader.loadMeshCb = (path, _manager, material, done) => {
    // Built-in models name meshes by file name; a saved MY 기구 by its path in the saved folder (meshes/<model>/<file>),
    // since two models can both have a base_link.STL.
    const name = path in assets.meshes ? path : (path.split('/').pop() ?? '')
    const bytes = assets.meshes[name]
    if (!bytes) throw new Error(`Missing model mesh: ${name}`)
    const key = `${kind}/${name}`
    let geometry = geometries.get(key)
    if (!geometry) {
      geometry = new STLLoader().parse(new Uint8Array(bytes).buffer)
      geometries.set(key, geometry)
    }
    done(new THREE.Mesh(geometry, material))
  }
  const robot = loader.parse(xml)
  const isHand = kind === 'orca-left'
  const isArm = kind === 'nova2'
  // A saved MY 기구 is shown whole from its URDF root, its joints in file order.
  const isMy = kind.startsWith('my:')
  const root: THREE.Object3D | undefined = isHand || isMy ? robot : robot.links[isArm ? 'base_link' : 'gripper_base_link']
  // Mimic joints follow their driver (urdf-loader marks them with type 'URDFMimicJoint').
  const joints = Object.values(robot.joints).filter((j) => j.jointType === 'revolute' && j.type !== 'URDFMimicJoint')
  const driver = robot.joints['gripper_finger1_joint']
  if (!root || (isMy ? !joints.length : isHand ? robot.robotName !== 'orcahand_left' : isArm ? joints.length !== 6 : !driver))
    throw new Error('Unexpected model links or joints')
  const hand = isHand ? orcaGroups(robot) : null
  if (isHand && !hand) throw new Error('Unexpected ORCA joint chains')
  const groups: JointGroup[] = hand
    ? hand
    : isMy
      ? [{ name: '관절', joints }]
      : isArm
      ? [{ name: '팔', joints: [...joints].sort((a, b) => a.name.localeCompare(b.name)) }] // joint1 … joint6
      : [{ name: '그리퍼', joints: [driver] }]
  if (isHand && new Set(groups.flatMap((g) => g.joints)).size !== joints.length) throw new Error('Incomplete ORCA joint groups')
  return { robot, root, groups }
}

function applyDefaultPose(kind: ModelKind, assets: ModelAssets, robot: URDFRobot, groups: JointGroup[]): Record<string, number> {
  if (kind === 'orca-left')
    groups[1].joints.forEach((joint, i) => robot.setJointValue(joint.name, THREE.MathUtils.clamp(ORCA_THUMB_REST[i], joint.limit.lower, joint.limit.upper)))
  for (const [name, value] of Object.entries(assets.pose ?? {})) if (robot.joints[name]) robot.setJointValue(name, value)
  return Object.fromEntries(groups.flatMap((group) => group.joints).map((joint) => [joint.name, joint.jointValue[0]]))
}

/** Same initial joint values as the viewer, using only the URDF joints and saved pose. */
export function defaultRobotPose(kind: ModelKind, assets: ModelAssets): Record<string, number> {
  const { robot, groups } = loadRobot(kind, assets, false)
  return applyDefaultPose(kind, assets, robot, groups)
}

export function createRobotModel(kind: ModelKind, assets: ModelAssets, orientation: Orientation = 'up'): RobotModel {
  const { robot, root, groups } = loadRobot(kind, assets, true)
  const isHand = kind === 'orca-left'
  const isArm = kind === 'nova2'
  const isMy = kind.startsWith('my:')
  root.removeFromParent()
  root.position.set(0, 0, 0)
  root.quaternion.identity()
  if (isHand) root.rotation.x = Math.PI / 2
  const upright = root.quaternion.clone()
  const orient = (next: Orientation): void => {
    root.quaternion.copy(upright).premultiply(TURN[next])
    root.updateMatrixWorld(true)
  }
  orient(orientation)

  const body = new THREE.MeshStandardMaterial({ color: 0x424a55, metalness: 0.45, roughness: 0.4 })
  const finger = new THREE.MeshStandardMaterial({ color: 0xaeb8c3, metalness: 0.65, roughness: 0.35 })
  const linkage = new THREE.MeshStandardMaterial({ color: 0x667b8e, metalness: 0.5, roughness: 0.4 })
  // Nova 2 is a white arm; one light material for all its links.
  const arm = new THREE.MeshStandardMaterial({ color: 0xd4d8de, metalness: 0.2, roughness: 0.5 })
  // Sensor plates saved into a MY 기구 (URDF로 저장) look like the plates the app draws.
  const plate = sensorPlateMaterial()
  const linkMeshes = new Map<string, THREE.Mesh[]>()
  root.traverse((link) => {
    if (!('isURDFLink' in link)) return
    const material = (
      SENSOR_LINK.test(link.name) ? plate : isArm || (isMy && /^(base_link|Link\d)$/.test(link.name)) ? arm : /gripper_base_link$/.test(link.name) || /ForeArm|Tower/.test(link.name) ? body : /finger_tip_link$|FingerTip|T-DP/.test(link.name) ? finger : linkage
    ).clone()
    const meshes: THREE.Mesh[] = []
    link.children
      .filter((child) => 'isURDFVisual' in child)
      .forEach((visual) =>
        visual.traverse((object) => {
          if (object instanceof THREE.Mesh) {
            object.material = material
            meshes.push(object)
          }
        })
      )
    if (meshes.length) linkMeshes.set(link.name, meshes)
  })

  const rest = applyDefaultPose(kind, assets, robot, groups)

  // 개폐 mm: the AG95 driver (gripper_finger1_joint, under any prefix) moved over its limits in 40 steps; at each,
  // the gap between the two fingertip meshes along the line joining the tips (the pad faces turned to each other),
  // then the joint put back. The URDF limit lets the pads pass into each other by about 2 mm; 0 mm is where they touch.
  const openings = Object.values(robot.joints).flatMap((joint) => {
    const prefix = /^(.*)gripper_finger1_joint$/.exec(joint.name)?.[1]
    const a = prefix !== undefined ? `${prefix}gripper_finger1_finger_tip_link` : ''
    const b = prefix !== undefined ? `${prefix}gripper_finger2_finger_tip_link` : ''
    if (!linkMeshes.get(a)?.length || !linkMeshes.get(b)?.length || joint.jointType !== 'revolute' || joint.type === 'URDFMimicJoint') return []
    const corners = (link: string): { mesh: THREE.Mesh; local: THREE.Vector3[] }[] =>
      (linkMeshes.get(link) ?? []).map((mesh) => {
        const position = mesh.geometry.getAttribute('position')
        return { mesh, local: Array.from({ length: position.count }, (_, i) => new THREE.Vector3().fromBufferAttribute(position, i)) }
      })
    const tipA = corners(a)
    const tipB = corners(b)
    const point = new THREE.Vector3()
    const reach = (tip: typeof tipA, along: THREE.Vector3, pick: (x: number, y: number) => number, start: number): number => {
      let best = start
      for (const { mesh, local } of tip) for (const v of local) best = pick(best, point.copy(v).applyMatrix4(mesh.matrixWorld).dot(along))
      return best
    }
    const before = joint.jointValue[0]
    const samples = Array.from({ length: 41 }, (_, i) => {
      const rad = joint.limit.lower + ((joint.limit.upper - joint.limit.lower) * i) / 40
      robot.setJointValue(joint.name, rad)
      // The display root may be detached from the URDF robot object (AG95 from gripper_base_link): update from it.
      root.updateMatrixWorld(true)
      const along = robot.links[b].getWorldPosition(new THREE.Vector3()).sub(robot.links[a].getWorldPosition(new THREE.Vector3())).normalize()
      return { rad, gap: reach(tipB, along, Math.min, Infinity) - reach(tipA, along, Math.max, -Infinity) }
    })
    robot.setJointValue(joint.name, before)
    root.updateMatrixWorld(true)
    const opening = openingFrom(joint.name, samples)
    return opening ? [opening] : []
  })

  const dim = new Map<string, number>()
  let current: (link: string) => number = () => 1
  const fade = (opacity: (link: string) => number): void => {
    current = opacity
    for (const [linkName, meshes] of linkMeshes) {
      const value = opacity(linkName) * (dim.get(linkName) ?? 1)
      for (const mesh of meshes) {
        const material = mesh.material as THREE.MeshStandardMaterial
        material.transparent = value < 1
        material.opacity = value
        material.depthWrite = value >= 1
        material.needsUpdate = true
      }
    }
  }
  const selectLink = (name: string | null): void => fade((link) => (name === null || link === name ? 1 : 0.2))
  const dimLink = (name: string, opacity: number): void => {
    if (opacity >= 1) dim.delete(name)
    else dim.set(name, opacity)
    fade(current)
  }
  const owner = new Map<THREE.Object3D, string>()
  for (const [linkName, meshes] of linkMeshes) for (const mesh of meshes) owner.set(mesh, linkName)
  const linkOf = (object: THREE.Object3D): string | undefined => owner.get(object)

  const faceView = (name: string, hit: THREE.Intersection | undefined): FaceView | null => {
    const meshes = linkMeshes.get(name)
    if (!hit?.face || !meshes?.includes(hit.object as THREE.Mesh)) return null
    root.updateMatrixWorld(true)
    const link = robot.links[name]
    const relative = new THREE.Matrix4().copy(link.matrixWorld).invert().multiply(hit.object.matrixWorld)
    const normal = hit.face.normal.clone().applyNormalMatrix(new THREE.Matrix3().getNormalMatrix(relative)).toArray()
    const axis = normal.reduce((best, value, i) => (Math.abs(value) > Math.abs(normal[best]) ? i : best), 0)
    const sign = normal[axis] < 0 ? -1 : 1
    const direction = new THREE.Vector3().setComponent(axis, sign).transformDirection(link.matrixWorld)
    const bounds = new THREE.Box3()
    for (const mesh of meshes) bounds.expandByObject(mesh)
    return { direction, target: bounds.getCenter(new THREE.Vector3()), face: `${sign > 0 ? '+' : '-'}${'XYZ'[axis]}` }
  }

  return { robot, root, groups, links: [...linkMeshes.keys()], linkMeshes, rest, selectLink, fade, dimLink, openings, linkOf, faceView, orient }
}

/**
 * View cube (-36): a rounded box of 6 faces, 12 edges and 8 corners drawn as SVG polygons that turn with the
 * camera. Edges and corners are curved (quarter-circle strips, sphere-octant patches) built from small pieces with
 * their own normals, so shading reads round. No outlines: the darker bevels set the light faces apart.
 * Picking a part asks for a camera move toward that direction. Returns the per-frame update.
 */
export function mountViewCube(
  svg: SVGSVGElement,
  front: 1 | -1,
  onPick: (direction: THREE.Vector3, label: string, part: SVGGElement) => void
): (camera: THREE.Camera) => void {
  svg.replaceChildren()
  const faces: [string, number[]][] = [
    ['정면', [0, front, 0]],
    ['후면', [0, -front, 0]],
    ['좌측', [front, 0, 0]],
    ['우측', [-front, 0, 0]],
    ['상단', [0, 0, 1]],
    ['하단', [0, 0, -1]]
  ]
  const ns = 'http://www.w3.org/2000/svg'
  // Face labels sit in their own layer above every face, edge and corner, so an edge drawn later never covers a label
  // (S15P31C105-385). The layer is appended last, after all parts.
  const labels = document.createElementNS(ns, 'g')
  labels.setAttribute('class', 'cube-labels')
  labels.setAttribute('aria-hidden', 'true')
  // All parts sit in one body group so its opacity (styles.css) makes the cube translucent as a whole, without
  // seams where the pieces meet.
  const body = document.createElementNS(ns, 'g')
  body.setAttribute('class', 'cube-body')
  type Piece = { polygon: SVGPolygonElement; normal: THREE.Vector3; vertices: THREE.Vector3[] }
  // A face label is printed on its face: `right`/`down` span the face plane so the label turns and foreshortens with it.
  type Frame = { center: THREE.Vector3; right: THREE.Vector3; down: THREE.Vector3 }
  // A light panel with rounded corners laid on a face (square) or a corner (triangle); the curved pieces under it form
  // the darker groove. It shows while its part faces the viewer.
  type Panel = { path: SVGPathElement; normal: THREE.Vector3; vertices: THREE.Vector3[]; round: number }
  const parts: { group: SVGGElement; pieces: Piece[]; panel?: Panel; text?: SVGTextElement; frame?: Frame }[] = []
  const add = (
    kind: 'face' | 'edge' | 'corner',
    vector: number[],
    shapes: { normal: THREE.Vector3; vertices: THREE.Vector3[] }[],
    name: string,
    panelVertices?: THREE.Vector3[]
  ): void => {
    const group = document.createElementNS(ns, 'g')
    group.setAttribute('class', `cube-${kind}`)
    group.setAttribute('role', 'button')
    group.setAttribute('aria-label', `${name} 뷰`)
    group.setAttribute('aria-pressed', 'false')
    const pieces = shapes.map(({ normal, vertices }) => {
      const polygon = document.createElementNS(ns, 'polygon')
      polygon.setAttribute('class', 'cube-skin')
      group.append(polygon)
      return { polygon, normal: normal.clone().normalize(), vertices }
    })
    let panel: Panel | undefined
    if (panelVertices) {
      const path = document.createElementNS(ns, 'path')
      path.setAttribute('class', 'cube-panel')
      group.append(path)
      panel = { path, normal: new THREE.Vector3(...vector).normalize(), vertices: panelVertices, round: kind === 'face' ? 0.22 : 0.3 }
    }
    const title = document.createElementNS(ns, 'title')
    title.textContent = `${name} 뷰`
    group.append(title)
    const direction = new THREE.Vector3(...vector).normalize()
    const pick = (): void => onPick(direction, `${name} 뷰`, group)
    group.addEventListener('click', pick)
    group.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault()
        pick()
      }
    })
    let text: SVGTextElement | undefined
    let frame: Frame | undefined
    if (kind === 'face') {
      const label = document.createElementNS(ns, 'text')
      label.textContent = name
      labels.append(label)
      // The label is outside its button group, so hover is mirrored onto it (pressed is synced on each update).
      group.addEventListener('pointerenter', () => label.classList.add('active'))
      group.addEventListener('pointerleave', () => label.classList.toggle('active', group.getAttribute('aria-pressed') === 'true'))
      text = label
      // Side faces read upright (world up); top and bottom read from the front, their top edge toward the back.
      const up = vector[2] !== 0 ? new THREE.Vector3(0, -front * vector[2], 0) : new THREE.Vector3(0, 0, 1)
      frame = { center: direction.clone(), right: up.clone().cross(direction), down: up.clone().negate() }
    }
    body.append(group)
    parts.push({ group, pieces, panel, text, frame })
  }
  // Rounded box: flat faces out to ±INNER, then a radius of 1 - INNER bends into the next face in STEPS pieces.
  // Edge and corner steps share the same normalized directions so their seams line up exactly.
  // A larger radius (smaller INNER) gives the edges and corners bigger, easier targets.
  const INNER = 0.55
  const STEPS = 4
  const bend = (k: number): [number, number] => {
    const length = Math.hypot(STEPS - k, k)
    return [(STEPS - k) / length, k / length]
  }
  for (const [name, vector] of faces) {
    const axis = vector.findIndex((v) => v !== 0)
    const other = [0, 1, 2].filter((i) => i !== axis)
    const corners = [
      [-1, -1],
      [1, -1],
      [1, 1],
      [-1, 1]
    ].map((signs) => {
      const point = [...vector]
      other.forEach((index, i) => (point[index] = signs[i] * INNER))
      return new THREE.Vector3(...point)
    })
    // The panel sits a little inside the flat face so a thin groove rings it.
    const inset = corners.map((corner) => corner.clone().multiplyScalar(0.93).setComponent(axis, vector[axis]))
    add('face', vector, [{ normal: new THREE.Vector3(...vector), vertices: corners }], name, inset)
  }
  for (let a = 0; a < faces.length; a++)
    for (let b = a + 1; b < faces.length; b++) {
      if (Math.floor(a / 2) === Math.floor(b / 2)) continue
      const vector = faces[a][1].map((v, axis) => v + faces[b][1][axis])
      const axisA = faces[a][1].findIndex((v) => v !== 0)
      const axisB = faces[b][1].findIndex((v) => v !== 0)
      const axisC = [0, 1, 2].find((axis) => axis !== axisA && axis !== axisB)!
      const [sa, sb] = [vector[axisA], vector[axisB]]
      const point = ([c, s]: [number, number], end: number): THREE.Vector3 =>
        new THREE.Vector3()
          .setComponent(axisA, sa * (INNER + (1 - INNER) * c))
          .setComponent(axisB, sb * (INNER + (1 - INNER) * s))
          .setComponent(axisC, end)
      const strips = Array.from({ length: STEPS }, (_, k) => {
        const [from, to] = [bend(k), bend(k + 1)]
        return {
          normal: new THREE.Vector3().setComponent(axisA, sa * (from[0] + to[0])).setComponent(axisB, sb * (from[1] + to[1])),
          vertices: [point(from, -INNER), point(from, INNER), point(to, INNER), point(to, -INNER)]
        }
      })
      add('edge', vector, strips, `${faces[a][0]}·${faces[b][0]}`)
    }
  for (const x of [-1, 1])
    for (const y of [-1, 1])
      for (const z of [-1, 1]) {
        const name = faces
          .filter(([, v]) => v.some((value, axis) => value !== 0 && value === [x, y, z][axis]))
          .map(([label]) => label)
          .join('·')
        // Sphere octant patch on a triangular grid (i + j + k = STEPS): direction = normalized (i, j, k).
        const direction = (i: number, j: number): THREE.Vector3 => new THREE.Vector3(i * x, j * y, (STEPS - i - j) * z).normalize()
        const at = (d: THREE.Vector3): THREE.Vector3 => new THREE.Vector3(x * INNER, y * INNER, z * INNER).addScaledVector(d, 1 - INNER)
        const triangles: THREE.Vector3[][] = []
        for (let i = 0; i < STEPS; i++)
          for (let j = 0; i + j < STEPS; j++) {
            triangles.push([direction(i, j), direction(i + 1, j), direction(i, j + 1)])
            if (i + j < STEPS - 1) triangles.push([direction(i + 1, j), direction(i + 1, j + 1), direction(i, j + 1)])
          }
        // The corner panel: a triangle whose tips lean toward the three faces, short of the edges' groove.
        const tip = (i: number): THREE.Vector3 =>
          at(new THREE.Vector3(...[x, y, z].map((sign, axis) => sign * (axis === i ? 1 : 0.06))).normalize())
        add(
          'corner',
          [x, y, z],
          triangles.map((dirs) => ({ normal: dirs[0].clone().add(dirs[1]).add(dirs[2]), vertices: dirs.map(at) })),
          name,
          [tip(0), tip(1), tip(2)]
        )
      }
  svg.append(body, labels)
  // A polygon with each corner cut by a quadratic curve, `round` of the side from the corner.
  const rounded = (points: number[][], round: number): string =>
    points
      .map((p, i) => {
        const toward = (q: number[]): number[] => [p[0] + (q[0] - p[0]) * round, p[1] + (q[1] - p[1]) * round]
        const [a, b] = [toward(points[(i + points.length - 1) % points.length]), toward(points[(i + 1) % points.length])]
        return `${i === 0 ? 'M' : 'L'}${a.join(',')} Q${p.join(',')} ${b.join(',')}`
      })
      .join(' ') + ' Z'
  return (camera) => {
    const inverse = camera.quaternion.clone().invert()
    for (const part of parts) {
      let visible = false
      for (const piece of part.pieces) {
        const normal = piece.normal.clone().applyQuaternion(inverse)
        const shown = normal.z > 0.001
        visible ||= shown
        piece.polygon.style.display = shown ? '' : 'none'
        if (!shown) continue
        const points = piece.vertices.map((v) => v.clone().applyQuaternion(inverse)).map((p) => [64 + p.x * 34, 64 - p.y * 34])
        piece.polygon.setAttribute('points', points.map((p) => p.join(',')).join(' '))
        // Lighter when facing the viewer: 0 (edge-on) .. 1 (facing); styles.css mixes the theme's --cube-face-dim/-lit.
        piece.polygon.style.setProperty('--cube-lit', normal.z.toFixed(3))
        if (part.text && part.frame) {
          // Map label space (1 unit = 1 viewBox unit on a face seen head-on) onto the turned face, so the label stays
          // inside its face, squashes as the face turns away and fades out before it is edge-on.
          const [c, r0, d0] = [part.frame.center, part.frame.right, part.frame.down].map((v) => v.clone().applyQuaternion(inverse))
          // Of the four quarter turns on the face, use the one that reads most upright on screen (never upside down).
          const [r, d] = [
            [r0, d0],
            [d0, r0.clone().negate()],
            [r0.clone().negate(), d0.clone().negate()],
            [d0.clone().negate(), r0]
          ].reduce((best, turn) => (turn[1].y < best[1].y ? turn : best))
          part.text.setAttribute('transform', `matrix(${r.x} ${-r.y} ${d.x} ${-d.y} ${64 + c.x * 34} ${64 - c.y * 34})`)
          part.text.style.opacity = String(Math.min(1, Math.max(0, (normal.z - 0.25) / 0.35)))
        }
      }
      if (part.panel) {
        const { path, normal, vertices, round } = part.panel
        const facing = normal.clone().applyQuaternion(inverse).z
        path.style.display = facing > 0.05 ? '' : 'none'
        if (facing > 0.05) {
          path.setAttribute('d', rounded(vertices.map((v) => v.clone().applyQuaternion(inverse)).map((p) => [64 + p.x * 34, 64 - p.y * 34]), round))
          path.style.setProperty('--cube-lit', facing.toFixed(3))
        }
      }
      part.group.style.display = visible ? '' : 'none'
      part.group.setAttribute('tabindex', visible ? '0' : '-1')
      if (part.text) {
        part.text.style.display = visible ? '' : 'none'
        part.text.classList.toggle('active', part.group.matches(':hover') || part.group.getAttribute('aria-pressed') === 'true')
      }
    }
  }
}
