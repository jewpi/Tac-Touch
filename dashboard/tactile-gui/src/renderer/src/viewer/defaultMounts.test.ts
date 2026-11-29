import * as THREE from 'three'
import { describe, expect, it } from 'vitest'
import { defaultSpots, mayHaveDefaultSpots, nextDefaultMount } from './defaultMounts'
import type { RobotModel } from './robotModel'

// A stand-in model: an arm link with AG95 grippers on it (their links under a MY 기구's mount prefix, as composeUrdf
// names them), each tip a 10 × 20 × 40 mm box 30 mm to either side of its base, the jaws facing each other along X.
function model(prefixes: string[], plateOn?: string): RobotModel {
  const root = new THREE.Group()
  const links: Record<string, THREE.Object3D> = {}
  const linkMeshes = new Map<string, THREE.Mesh[]>()
  const link = (name: string, parent: THREE.Object3D, at: [number, number, number], box?: [number, number, number]): THREE.Object3D => {
    const object = new THREE.Group()
    object.name = name
    object.position.set(...at)
    parent.add(object)
    links[name] = object
    if (box) {
      const mesh = new THREE.Mesh(new THREE.BoxGeometry(...box))
      object.add(mesh)
      linkMeshes.set(name, [mesh])
    }
    return object
  }
  const arm = link('Link6', root, [0, 0, 0.5], [0.05, 0.05, 0.05])
  prefixes.forEach((prefix, i) => {
    const base = link(`${prefix}gripper_base_link`, arm, [i * 0.3, 0, 0.05], [0.08, 0.04, 0.04])
    link(`${prefix}gripper_finger1_finger_tip_link`, base, [-0.03, 0, 0.1], [0.01, 0.02, 0.04])
    link(`${prefix}gripper_finger2_finger_tip_link`, base, [0.03, 0, 0.1], [0.01, 0.02, 0.04])
  })
  if (plateOn) {
    // A plate saved into the MY 기구: a link on a fixed joint under the tip, as urdf-loader nests them.
    const joint = new THREE.Group()
    links[plateOn].add(joint)
    link('ag95_tactile_sensor_S1', joint, [0.006, 0, 0], [0.001, 0.01, 0.01])
  }
  root.updateMatrixWorld(true)
  return {
    root,
    robot: { links, joints: {} },
    linkMeshes,
    faceView: () => ({ face: '+X', direction: new THREE.Vector3(1, 0, 0), target: new THREE.Vector3() })
  } as unknown as RobotModel
}

const LEFT = 'ag95_gripper_finger1_finger_tip_link'
const RIGHT = 'ag95_gripper_finger2_finger_tip_link'

describe('센서 부착 기본 위치 in a MY 기구', () => {
  it('may have default spots: the built-in hand and gripper, and any MY 기구 until its model shows', () => {
    expect(['ag95', 'orca-left', 'my:arm0_gripper0'].map((kind) => mayHaveDefaultSpots(kind as never))).toEqual([true, true, true])
    expect(mayHaveDefaultSpots('nova2')).toBe(false)
  })

  it('finds the inner faces of a gripper mounted under a prefix, left tip first', () => {
    const spots = defaultSpots(model(['ag95_']))
    expect(spots.map(({ label, link }) => [label, link])).toEqual([['왼쪽 팁 안쪽면', LEFT], ['오른쪽 팁 안쪽면', RIGHT]])
    // The left tip's inner face looks toward the right tip.
    expect(spots[0].outward.toArray().map(Math.round)).toEqual([1, 0, 0])
  })

  it('has none for a MY 기구 without a gripper or hand', () => {
    expect(defaultSpots(model([]))).toEqual([])
    expect(nextDefaultMount(model([]), [])).toBeNull()
  })

  it('takes the next free tip, skipping tips other sensors or saved plates sit on', () => {
    const next = (m: RobotModel, taken: string[]) => nextDefaultMount(m, taken)?.mount.link ?? null
    expect(next(model(['ag95_']), [])).toBe(LEFT)
    expect(next(model(['ag95_']), [LEFT])).toBe(RIGHT)
    expect(next(model(['ag95_'], LEFT), [])).toBe(RIGHT)
    expect(next(model(['ag95_'], LEFT), [RIGHT])).toBeNull()
  })

  it('names each gripper in the labels when a MY 기구 has more than one', () => {
    expect(defaultSpots(model(['ag95_', 'ag95_2_'])).map((spot) => spot.label)).toEqual([
      'ag95 · 왼쪽 팁 안쪽면', 'ag95 · 오른쪽 팁 안쪽면', 'ag95_2 · 왼쪽 팁 안쪽면', 'ag95_2 · 오른쪽 팁 안쪽면'
    ])
  })
})
