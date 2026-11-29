// 센서 부착 기본 위치 (S15P31C105-216): where 기본 위치 puts the next sensor on a hand or gripper, in order — built-in,
// or inside a MY 기구 (an AG95 or ORCA hand mounted on an arm, its links under a name prefix). ORCA hand: 엄지·검지·중지·약지·소지 끝, then 손바닥. AG95 gripper: the inner face of the left tip, then of the right tip.
// Each spot is found on the model's own geometry: a ray from outside, through the part's center, toward the part,
// and the sensor laid on the first surface it meets as a click there would lay it. A display placement, not a
// measured mounting position.

import * as THREE from 'three'
import type { URDFJoint } from 'urdf-loader'
import type { Mount } from '../state/app'
import { SENSOR_LINK } from './composeUrdf'
import { orcaGroups, orcaPrefixes, type ModelKind, type RobotModel } from './robotModel'
import { placeOnHit, readMount } from './sensorMesh'

export interface DefaultSpot {
  label: string
  link: string
  /** World direction from the part's center toward the side the sensor goes on. */
  outward: THREE.Vector3
  /** World point the ray passes through (default: the part's center). */
  aim?: THREE.Vector3
  /** World direction the sensor's rows run along (its +Y), turned into the surface: along the finger. */
  up: THREE.Vector3
}

/**
 * Whether a model can have default spots before it is loaded: the built-in hand and gripper do; a MY 기구 does when it
 * carries an AG95 gripper or ORCA hand (defaultSpots tells once its model is loaded).
 */
export const mayHaveDefaultSpots = (kind: ModelKind | undefined): boolean =>
  kind === 'ag95' || kind === 'orca-left' || Boolean(kind?.startsWith('my:'))

const centerOf = (model: RobotModel, link: string): THREE.Vector3 => {
  const box = new THREE.Box3()
  for (const mesh of model.linkMeshes.get(link) ?? []) box.expandByObject(mesh)
  return box.getCenter(new THREE.Vector3())
}

const childLink = (joint: URDFJoint | undefined): string | undefined =>
  joint?.children.find((child) => 'isURDFLink' in child)?.name

// The AG95 default view looks from this azimuth (stage.ts); left and right are as it shows them.
const GRIPPER_VIEW_RIGHT = new THREE.Vector3(Math.cos(0.45), Math.sin(0.45), 0)
const FINGERS = ['엄지', '검지', '중지', '약지', '소지']

/** Link name prefixes of the AG95 grippers in a model ('' for the built-in gripper, ag95_ … inside a MY 기구). */
const gripperPrefixes = (model: RobotModel): string[] =>
  [...model.linkMeshes.keys()].flatMap((link) => {
    const prefix = /^(.*)gripper_finger1_finger_tip_link$/.exec(link)?.[1]
    return prefix === undefined ? [] : [prefix]
  })

/**
 * The default spots of a model, in the order sensors take them ([] for a model without defaults): each AG95 gripper's
 * two tips, then each ORCA hand's fingertips and palm, found by their link names, also under a MY 기구's mount prefix.
 * With more than one gripper or hand, a spot's label starts with its prefix (ag95_2 · 왼쪽 팁 안쪽면).
 */
export function defaultSpots(model: RobotModel): DefaultSpot[] {
  model.root.updateMatrixWorld(true)
  const grippers = gripperPrefixes(model)
  const hands = orcaPrefixes(model.robot)
  const named = grippers.length + hands.length > 1
  const label = (prefix: string, spot: DefaultSpot): DefaultSpot =>
    named && prefix ? { ...spot, label: `${prefix.replace(/_$/, '')} · ${spot.label}` } : spot
  return [
    ...grippers.flatMap((prefix) => gripperSpots(model, prefix).map((spot) => label(prefix, spot))),
    ...hands.flatMap((prefix) => handSpots(model, prefix).map((spot) => label(prefix, spot)))
  ]
}

function gripperSpots(model: RobotModel, prefix: string): DefaultSpot[] {
  const tips = [`${prefix}gripper_finger1_finger_tip_link`, `${prefix}gripper_finger2_finger_tip_link`]
  // The gripper's own frame: the built-in model's display root, or its base link inside a MY 기구.
  const base = model.robot.links[`${prefix}gripper_base_link`]
  if (!base || !tips.every((link) => model.linkMeshes.get(link)?.length)) return []
  const centers = tips.map((link) => centerOf(model, link))
  // Sideways in the gripper's own frame, so a turned display orientation or an arm's pose does not swap left and right.
  const side = (point: THREE.Vector3): number => base.worldToLocal(point.clone()).dot(GRIPPER_VIEW_RIGHT)
  const order = side(centers[0]) <= side(centers[1]) ? [0, 1] : [1, 0]
  // The fingers point along the gripper's own Z.
  const up = new THREE.Vector3(0, 0, 1).transformDirection(base.matrixWorld)
  return order.map((i, n) => {
    // The inner face looks at the other tip; the sensor goes in the middle of its flat pad.
    const outward = centers[1 - i].clone().sub(centers[i]).normalize()
    return { label: n === 0 ? '왼쪽 팁 안쪽면' : '오른쪽 팁 안쪽면', link: tips[i], outward, aim: padCenter(model, tips[i], outward), up }
  })
}

function handSpots(model: RobotModel, prefix: string): DefaultSpot[] {
  const groups = orcaGroups(model.robot, prefix)
  if (!groups) return []
  const spots: DefaultSpot[] = []
  for (const finger of FINGERS) {
    const last = groups.find((group) => group.name === finger)?.joints.at(-1)
    const tip = childLink(last)
    // 끝: the fingertip's pad (the side it bends toward), toward the far end from the middle of the tip.
    const joint = last?.getWorldPosition(new THREE.Vector3())
    const outward = last && tip && joint && bendSide(model, last, tip, joint)
    if (!tip || !joint || !outward) return []
    const center = centerOf(model, tip)
    const along = center.clone().sub(joint)
    spots.push({ label: `${finger} 끝`, link: tip, outward, aim: center.clone().addScaledVector(along, 0.35), up: along.normalize() })
  }
  // 손바닥: the side the fingers bend toward (the index finger's knuckle joint), at the middle of the palm.
  const palm = childLink(groups.find((group) => group.name === '손목')?.joints[0])
  const index = groups.find((group) => group.name === '검지')?.joints
  const indexTip = childLink(index?.at(-1))
  const palmCenter = palm && centerOf(model, palm)
  const outward = palmCenter && index?.[1] && indexTip && bendSide(model, index[1], indexTip, palmCenter)
  if (!palm || !palmCenter || !indexTip || !outward) return []
  spots.push({ label: '손바닥', link: palm, outward, up: centerOf(model, indexTip).sub(palmCenter).normalize() })
  return spots
}

/**
 * The middle of a part's flat pad facing `outward`: a 15×15 grid of rays sent in along it, the hits on surfaces facing
 * that way (within about 25°) at the front-most depth (within 1 mm), averaged. The part's center when nothing is found.
 */
function padCenter(model: RobotModel, link: string, outward: THREE.Vector3): THREE.Vector3 {
  const meshes = model.linkMeshes.get(link) ?? []
  const box = new THREE.Box3()
  for (const mesh of meshes) box.expandByObject(mesh)
  const center = box.getCenter(new THREE.Vector3())
  const reach = box.getSize(new THREE.Vector3()).length()
  const u = new THREE.Vector3().crossVectors(outward, Math.abs(outward.z) < 0.9 ? new THREE.Vector3(0, 0, 1) : new THREE.Vector3(1, 0, 0)).normalize()
  const v = new THREE.Vector3().crossVectors(outward, u)
  const ray = new THREE.Raycaster()
  const hits: THREE.Vector3[] = []
  for (let i = 0; i < 15; i++)
    for (let j = 0; j < 15; j++) {
      const origin = center.clone().addScaledVector(u, reach * (i / 14 - 0.5)).addScaledVector(v, reach * (j / 14 - 0.5)).addScaledVector(outward, reach)
      ray.set(origin, outward.clone().negate())
      const hit = ray.intersectObjects(meshes, false)[0]
      const normal = hit?.face?.normal.clone().transformDirection(hit.object.matrixWorld)
      if (hit && normal && normal.dot(outward) > 0.9) hits.push(hit.point)
    }
  const front = Math.max(...hits.map((p) => p.dot(outward)))
  const pad = hits.filter((p) => p.dot(outward) > front - 0.001)
  return pad.length ? pad.reduce((sum, p) => sum.add(p), new THREE.Vector3()).divideScalar(pad.length) : center
}

/**
 * The bending side: the way `tip` moves as `joint` bends toward its wider limit (the ORCA flexion side, -0.44 to
 * 1.75 rad at the knuckles), without its part along the line from `from` to the tip. The joint is put back after.
 */
function bendSide(model: RobotModel, joint: URDFJoint, tip: string, from: THREE.Vector3): THREE.Vector3 | null {
  const before = Number(joint.jointValue[0])
  const [lower, upper] = [Number(joint.limit.lower), Number(joint.limit.upper)]
  const far = Math.abs(upper) >= Math.abs(lower) ? upper : lower
  const start = centerOf(model, tip)
  model.robot.setJointValue(joint.name, before + (far - before) * 0.5)
  model.root.updateMatrixWorld(true)
  const moved = centerOf(model, tip).sub(start)
  model.robot.setJointValue(joint.name, before)
  model.root.updateMatrixWorld(true)
  const along = start.sub(from).normalize()
  const side = moved.addScaledVector(along, -moved.dot(along))
  return side.lengthSq() > 0 ? side.normalize() : null
}

/** The mount a sensor gets at a spot: on the surface a ray meets coming in from outside along `outward`. */
export function mountAtSpot(model: RobotModel, spot: DefaultSpot): Mount | null {
  const link = model.robot.links[spot.link]
  const meshes = model.linkMeshes.get(spot.link)
  if (!link || !meshes?.length) return null
  model.root.updateMatrixWorld(true)
  const box = new THREE.Box3()
  for (const mesh of meshes) box.expandByObject(mesh)
  const center = spot.aim ?? box.getCenter(new THREE.Vector3())
  const from = center.clone().addScaledVector(spot.outward, box.getSize(new THREE.Vector3()).length())
  const hit = new THREE.Raycaster(from, spot.outward.clone().negate()).intersectObjects(meshes, false)[0]
  const view = model.faceView(spot.link, hit)
  if (!hit || !view) return null
  const marker = new THREE.Object3D()
  placeOnHit(marker, link, hit)
  // Spin it about the surface normal so its +Y runs along `up` laid into the surface.
  const normal = new THREE.Vector3(0, 0, 1).applyQuaternion(link.getWorldQuaternion(new THREE.Quaternion()).multiply(marker.quaternion))
  const y = spot.up.clone().addScaledVector(normal, -spot.up.dot(normal))
  if (y.lengthSq() > 1e-6) {
    y.normalize()
    const world = new THREE.Quaternion().setFromRotationMatrix(new THREE.Matrix4().makeBasis(new THREE.Vector3().crossVectors(y, normal), y, normal))
    marker.quaternion.copy(link.getWorldQuaternion(new THREE.Quaternion()).invert().multiply(world))
  }
  return { link: spot.link, face: view.face, ...readMount(marker) }
}

/**
 * The next free default spot and its mount: the first spot whose link no other sensor on this mechanism is mounted
 * on (`taken`: their mount links, see takenLinks in state/app) and no sensor plate saved in a MY 기구 sits on. null
 * when the model has no defaults or every spot is taken.
 */
export function nextDefaultMount(model: RobotModel, taken: string[], spots = defaultSpots(model)): { label: string; mount: Mount } | null {
  // A saved plate is a link on a fixed joint under the part it was placed on.
  const plated = Object.values(model.robot.links).flatMap((link) => (SENSOR_LINK.test(link.name) && link.parent?.parent ? [link.parent.parent.name] : []))
  for (const spot of spots) {
    if (taken.includes(spot.link) || plated.includes(spot.link)) continue
    const mount = mountAtSpot(model, spot)
    if (mount) return { label: spot.label, mount }
  }
  return null
}
