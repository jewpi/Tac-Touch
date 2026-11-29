// URDF로 저장 (S15P31C105-221): a mechanism, with a mechanism mounted on one of its links (a gripper on an arm's
// flange) or not, becomes one URDF — the base model's links and joints, the mounted model's under a name prefix and
// a fixed joint from the base link to the mounted model's root with the adapter offset, and each attached sensor as a
// plate link on a fixed joint at its 센서 부착 placement. Mesh paths point into the saved folder
// (meshes/<model>/<file>); the original model files are only read. Pure text in and out (the browser's XML parser).

import * as THREE from 'three'
import type { Mount, MountOn } from '../state/app'
import { SENSOR_PITCH, SENSOR_THICKNESS } from './sensorMesh'

export interface ComposePart {
  /** Built-in model folder name (ag95, nova2, …) or a saved MY 기구 ('my:<이름>'). */
  model: string
  urdf: string
  /** Display root link (the AG95 drops its simulation stand); its subtree is what is kept. Empty: the URDF's own root. */
  root: string
}

/** A sensor plate to add: on `link` (named as in the composed URDF) at its 센서 부착 placement. */
export interface ComposeSensor {
  name: string
  link: string
  rows: number
  cols: number
  mount: Pick<Mount, 'position' | 'rotation'>
}

export interface Composed {
  urdf: string
  /** Each mesh the URDF uses: its path in the saved folder and the original model file it is copied from. */
  meshes: { path: string; model: string; file: string }[]
  /** Link name of each added sensor plate, in the order of `sensors`. */
  sensorLinks: string[]
}

/** The display root link of a built-in model, as the 3D view uses it. */
export const DISPLAY_ROOT: Record<string, string> = { ag95: 'gripper_base_link', nova2: 'base_link' }

/** Sensor plate links are named tactile_sensor_<name>, also under a mounted model's prefix. */
export const SENSOR_LINK = /(^|_)tactile_sensor_[\w-]+$/

function modelTree(part: ComposePart): { root: string; links: Element[]; joints: Element[] } {
  const doc = new DOMParser().parseFromString(part.urdf, 'text/xml')
  if (doc.documentElement.tagName !== 'robot' || doc.querySelector('parsererror')) throw new Error(`Invalid URDF: ${part.model}`)
  const elements = [...doc.documentElement.children]
  const links = elements.filter((element) => element.tagName === 'link')
  const joints = elements.filter((element) => element.tagName === 'joint')
  const parentOf = (joint: Element): string => joint.querySelector('parent')?.getAttribute('link') ?? ''
  const childOf = (joint: Element): string => joint.querySelector('child')?.getAttribute('link') ?? ''
  const children = new Set(joints.map(childOf))
  const root = part.root || (links.map((link) => link.getAttribute('name') ?? '').find((name) => name && !children.has(name)) ?? '')
  if (!links.some((link) => link.getAttribute('name') === root)) throw new Error(`Missing root link ${root} in ${part.model}`)

  // The displayed subtree can start below the original URDF root, e.g. AG95's simulation stand is omitted.
  const reachable = new Set([root])
  for (const parent of reachable) {
    for (const joint of joints) if (parentOf(joint) === parent) reachable.add(childOf(joint))
  }
  return {
    root,
    links: links.filter((link) => reachable.has(link.getAttribute('name') ?? '')),
    joints: joints.filter((joint) => reachable.has(parentOf(joint)))
  }
}

export function urdfMountLinks(part: ComposePart): string[] {
  return modelTree(part).links.map((link) => link.getAttribute('name') ?? '').filter((name) => name && !SENSOR_LINK.test(name))
}

/** Link and joint names of a URDF (its top-level <link> and <joint> elements). */
export function urdfNames(urdf: string): string[] {
  const doc = new DOMParser().parseFromString(urdf, 'text/xml')
  return [...doc.documentElement.children].filter((e) => e.tagName === 'link' || e.tagName === 'joint').map((e) => e.getAttribute('name') ?? '')
}

/**
 * The name prefix for a model joined onto a parent: `wanted` (ag95_), or with a number (ag95_2_, ag95_3_ …) when a
 * name it would make is already among `taken` (the parent's link and joint names) — e.g. a saved MY 기구 that has an
 * ag95_ gripper getting a second AG95. `names`: the joined model's link and joint names; its mount joint
 * (<prefix>mount) is checked too.
 */
export function freePrefix(taken: ReadonlySet<string>, names: string[], wanted: string): string {
  const stem = wanted.replace(/_$/, '')
  for (let n = 1; ; n++) {
    const prefix = n === 1 ? wanted : `${stem}_${n}_`
    if (![...names, 'mount'].some((name) => taken.has(`${prefix}${name}`))) return prefix
  }
}

const deg = (d: number): number => (d * Math.PI) / 180

/**
 * The fixed joint origin of a sensor plate: 센서 부착 keeps position in mm and an XYZ Euler rotation in degrees
 * (three.js, rotating about the link's X, then the turned Y, then Z); URDF wants metres and rpy, i.e. fixed-axis
 * X·Y·Z = three.js 'ZYX' Euler. Converted through the rotation itself, so both name the same placement.
 */
export function sensorOrigin(mount: Pick<Mount, 'position' | 'rotation'>): { xyz: [number, number, number]; rpy: [number, number, number] } {
  const [x, y, z] = mount.position
  const [rx, ry, rz] = mount.rotation.map(deg)
  const turn = new THREE.Euler().setFromQuaternion(new THREE.Quaternion().setFromEuler(new THREE.Euler(rx, ry, rz, 'XYZ')), 'ZYX')
  return { xyz: [x / 1000, y / 1000, z / 1000], rpy: [turn.x, turn.y, turn.z] }
}

/**
 * Join `child` onto `parent` at `child.mount.link` (or keep `parent` alone), then add `sensors`. Child link and
 * joint names get `child.prefix` (from freePrefix, so they do not clash with the parent's; a clash left anyway is an
 * error, not a URDF that joins two links of the same name); the mount's xyz (mm) and rpy (degrees) become the fixed
 * joint's origin (m, rad). A saved MY 기구 keeps its mesh paths (meshes/<model>/<file>).
 */
export function composeUrdf(
  robotName: string,
  parent: ComposePart,
  child: { part: ComposePart; prefix: string; mount: MountOn } | null,
  sensors: ComposeSensor[] = []
): Composed {
  const out = document.implementation.createDocument(null, 'robot', null)
  const robot = out.documentElement
  robot.setAttribute('name', robotName)
  const meshes = new Map<string, Composed['meshes'][number]>()
  const linkNames = new Set<string>()
  const jointNames = new Set<string>()
  const claim = (kind: string, name: string, from: string): void => {
    const names = kind === 'link' ? linkNames : jointNames
    if (names.has(name)) throw new Error(`Duplicate ${kind} ${name} (${from})`)
    names.add(name)
  }

  const copy = (part: ComposePart, rename: (name: string) => string): string => {
    const { root, links, joints } = modelTree(part)
    for (const el of [...links, ...joints]) {
      const node = out.importNode(el, true) as Element
      node.setAttribute('name', rename(node.getAttribute('name') ?? ''))
      claim(node.tagName, node.getAttribute('name') ?? '', part.model)
      for (const ref of node.querySelectorAll('parent, child')) ref.setAttribute('link', rename(ref.getAttribute('link') ?? ''))
      for (const mimic of node.querySelectorAll('mimic')) mimic.setAttribute('joint', rename(mimic.getAttribute('joint') ?? ''))
      for (const mesh of node.querySelectorAll('mesh')) {
        const source = mesh.getAttribute('filename') ?? ''
        // A MY 기구 already points at meshes/<model>/<file> of a built-in model; a built-in model at its own file.
        const saved = part.model.startsWith('my:') ? /^meshes\/([\w-]+)\/([^/]+)$/.exec(source) : null
        if (part.model.startsWith('my:') && !saved) throw new Error(`Unexpected mesh path ${source} in ${part.model}`)
        const model = saved ? saved[1] : part.model
        const file = saved ? saved[2] : (source.split('/').pop() ?? '')
        const path = `meshes/${model}/${file}`
        mesh.setAttribute('filename', path)
        meshes.set(path, { path, model, file })
      }
      robot.appendChild(node)
    }
    return rename(root)
  }

  const fixedJoint = (name: string, parentLink: string, childLink: string, xyz: number[], rpy: number[]): void => {
    claim('joint', name, 'fixed joint')
    const joint = out.createElement('joint')
    joint.setAttribute('name', name)
    joint.setAttribute('type', 'fixed')
    const origin = out.createElement('origin')
    origin.setAttribute('xyz', xyz.map(String).join(' '))
    origin.setAttribute('rpy', rpy.map(String).join(' '))
    const parentRef = out.createElement('parent')
    parentRef.setAttribute('link', parentLink)
    const childRef = out.createElement('child')
    childRef.setAttribute('link', childLink)
    joint.append(origin, parentRef, childRef)
    // One element per line, as in the source URDFs.
    robot.append(out.createTextNode('\n  '), joint)
  }

  copy(parent, (name) => name)
  if (child) {
    if (!linkNames.has(child.mount.link)) throw new Error(`No mount link ${child.mount.link} in ${parent.model}`)
    const childRoot = copy(child.part, (name) => `${child.prefix}${name}`)
    const [x, y, z] = child.mount.xyz ?? [0, 0, 0]
    const [r, p, w] = child.mount.rpy ?? [0, 0, 0]
    fixedJoint(`${child.prefix}mount`, child.mount.link, childRoot, [x / 1000, y / 1000, z / 1000], [deg(r), deg(p), deg(w)])
  }

  // Each sensor: a plate link (box of its array size, as drawn in the app) on a fixed joint at its placement.
  const sensorLinks: string[] = []
  for (const sensor of sensors) {
    if (!linkNames.has(sensor.link)) throw new Error(`Sensor ${sensor.name}: no link ${sensor.link}`)
    const base = `tactile_sensor_${sensor.name.replace(/[^\w-]/g, '_')}`
    let name = base
    for (let n = 2; linkNames.has(name) || jointNames.has(`${name}_mount`); n++) name = `${base}_${n}`
    claim('link', name, `sensor ${sensor.name}`)
    sensorLinks.push(name)
    const link = out.createElement('link')
    link.setAttribute('name', name)
    const visual = out.createElement('visual')
    const box = out.createElement('box')
    box.setAttribute('size', [sensor.cols * SENSOR_PITCH, sensor.rows * SENSOR_PITCH, SENSOR_THICKNESS].map(String).join(' '))
    const geometry = out.createElement('geometry')
    geometry.appendChild(box)
    const material = out.createElement('material')
    material.setAttribute('name', 'tactile_sensor')
    const color = out.createElement('color')
    color.setAttribute('rgba', '0.851 0.4 0.231 1')
    material.appendChild(color)
    visual.append(geometry, material)
    link.appendChild(visual)
    robot.append(out.createTextNode('\n  '), link)
    const origin = sensorOrigin(sensor.mount)
    fixedJoint(`${name}_mount`, sensor.link, name, origin.xyz, origin.rpy)
  }

  robot.appendChild(out.createTextNode('\n'))
  const text = new XMLSerializer().serializeToString(out)
  const from = child ? `${parent.model} + ${child.part.model} (mounted at ${child.mount.link})` : parent.model
  const note = sensors.length ? `, sensors ${sensors.map((s) => s.name).join(', ')}` : ''
  return { urdf: `<?xml version="1.0"?>\n<!-- Composed by tactile-gui URDF로 저장 from ${from}${note}. -->\n${text}\n`, meshes: [...meshes.values()], sensorLinks }
}
