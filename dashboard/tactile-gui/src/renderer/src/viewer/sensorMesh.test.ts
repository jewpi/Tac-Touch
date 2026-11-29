import * as THREE from 'three'
import { describe, expect, it } from 'vitest'
import { disposeFacePreview, facePreview } from './sensorMesh'

describe('facePreview', () => {
  // A link with one 0.02 × 0.04 × 0.06 m box, its centre moved to (0.1, 0, 0) in the link frame.
  const link = new THREE.Object3D()
  const box = new THREE.Mesh(new THREE.BoxGeometry(0.02, 0.04, 0.06))
  box.position.set(0.1, 0, 0)
  link.add(box)

  it('covers the chosen face of the link bounds, facing out of it', () => {
    for (const [face, normal, offset, size] of [
      ['+Y', [0, 1, 0], [0.1, 0.0205, 0], [0.02, 0.06]],
      ['-X', [-1, 0, 0], [0.0895, 0, 0], [0.04, 0.06]],
    ] as [string, number[], number[], number[]][]) {
      const plane = facePreview(link, [box], face)
      const out = new THREE.Vector3(0, 0, 1).applyQuaternion(plane.quaternion)
      expect(out.toArray().map((v) => Math.round(v))).toEqual(normal)
      plane.position.toArray().forEach((v, i) => expect(v).toBeCloseTo(offset[i], 6))
      const { width, height } = (plane.geometry as THREE.PlaneGeometry).parameters
      expect([width, height].map((v) => +v.toFixed(3))).toEqual(size)
    }
  })

  it('frees only the preview own geometries and materials when it goes', () => {
    const plane = facePreview(link, [box], '+Z')
    link.add(plane)
    const freed: string[] = []
    plane.traverse((object) => {
      const { geometry, material } = object as THREE.Mesh
      geometry.addEventListener('dispose', () => freed.push('geometry'))
      ;(material as THREE.Material).addEventListener('dispose', () => freed.push('material'))
    })
    box.geometry.addEventListener('dispose', () => freed.push('link mesh'))
    disposeFacePreview(plane)
    expect(freed.sort()).toEqual(['geometry', 'geometry', 'material', 'material'])
    expect(plane.parent).toBeNull()
  })
})

import type { SensorGroup } from '../state/app'
import type { RobotModel } from './robotModel'
import { mountedSensorsKey, SENSOR_PITCH, showMounted } from './sensorMesh'

const productGroup = (id = 'product'): SensorGroup => ({
  id, name: id, board: 'board', channels: [2, 7], kinds: {}, rows: 4, cols: 3, mechanismId: 'gripper', link: 'finger',
  mount: { link: 'finger', face: '+Z', position: [10, 0, 0], rotation: [0, 0, 90] },
  product: { profile_id: 'tip', version: '1', sensors: [
    { sensor_id: 'a', channel_id: 2, group: 'tip', row: 0, col: 0, x_sign: 1, y_sign: 1, position: [0, 20, 0], rotation: [0, 90, 0] },
    { sensor_id: 'b', channel_id: 7, group: 'tip', row: 3, col: 2, x_sign: -1, y_sign: 1, position: [7, 20, 5], rotation: [90, 0, 0] }
  ] }
})
const fixture = () => {
  const link = new THREE.Object3D()
  const robotMesh = new THREE.Mesh(new THREE.BoxGeometry(0.1, 0.1, 0.1))
  link.add(robotMesh)
  return { link, robotMesh, model: { robot: { links: { finger: link } } } as unknown as RobotModel }
}
const near = (actual: number[], expected: number[]): void => actual.forEach((value, i) => expect(value).toBeCloseTo(expected[i], 8))

describe('mounted product geometry', () => {
  it('composes tip installation and individual sensor poses, retaining channel picking and one overlay anchor', () => {
    const { model, link } = fixture()
    const group = productGroup()
    showMounted(model, [group])
    link.updateMatrixWorld(true)
    const root = link.children.find((child) => child.userData.sensor === group.id)!
    const sensors = root.children as THREE.Mesh[]
    expect(root.userData.sensorAnchor).toBe(true)
    expect(sensors).toHaveLength(2)
    expect(sensors.every((sensor) => !sensor.userData.sensorAnchor)).toBe(true)
    near(sensors[0].getWorldPosition(new THREE.Vector3()).toArray(), [-0.01, 0, 0])
    near(new THREE.Vector3(0, 0, 1).applyQuaternion(sensors[0].getWorldQuaternion(new THREE.Quaternion())).toArray(), [0, 1, 0])
    expect((sensors[0].geometry as THREE.BoxGeometry).parameters.width).toBe(SENSOR_PITCH)
    expect((sensors[0].geometry as THREE.BoxGeometry).parameters.height).toBe(SENSOR_PITCH)
    const normal = new THREE.Vector3(0, 1, 0)
    const centre = sensors[0].getWorldPosition(new THREE.Vector3())
    const ray = new THREE.Raycaster(centre.clone().add(normal), normal.negate())
    const picked = ray.intersectObjects(sensors, false)[0]
    expect(picked.object.userData).toMatchObject({ sensor: group.id, productSensor: 'a', channelId: 2 })
  })

  it('keeps product-relative poses identical when the same profile is mounted on another tip pose', () => {
    const first = productGroup('one'), second = productGroup('two')
    second.mount = { ...second.mount!, position: [100, 0, 0], rotation: [0, 0, -90] }
    const { model, link } = fixture()
    showMounted(model, [first, second])
    link.updateMatrixWorld(true)
    const roots = link.children.filter((child) => child.userData.sensor)
    const a = roots[0].children[0], b = roots[1].children[0]
    near(a.position.toArray(), b.position.toArray())
    near(a.quaternion.toArray(), b.quaternion.toArray())
    near(b.getWorldPosition(new THREE.Vector3()).toArray(), [0.12, 0, 0])
  })

  it('rebuilds a changed product pose and frees replaced resources without disposing the robot mesh', () => {
    const { model, link, robotMesh } = fixture()
    const group = productGroup()
    showMounted(model, [group])
    const root = link.children.find((child) => child.userData.sensor)!
    // Every geometry and material under the replaced sensor (dots share theirs within a plate) is freed.
    const resources = new Set<THREE.BufferGeometry | THREE.Material>()
    const freed = new Set<unknown>()
    root.traverse((object) => {
      const mesh = object as THREE.Mesh
      for (const resource of [mesh.geometry, ...[mesh.material].flat()]) {
        if (!resource || resources.has(resource)) continue
        resources.add(resource)
        resource.addEventListener('dispose', () => freed.add(resource))
      }
    })
    robotMesh.geometry.addEventListener('dispose', () => freed.add('robot'))
    const updated = productGroup()
    updated.product!.sensors[0].position[0] = 30
    expect(mountedSensorsKey([updated])).not.toBe(mountedSensorsKey([group]))
    showMounted(model, [updated])
    expect(root.parent).toBeNull()
    expect(resources.size).toBeGreaterThan(0)
    expect([...resources].every((resource) => freed.has(resource))).toBe(true)
    expect(freed.has('robot')).toBe(false)
    expect(link.children.filter((child) => child.userData.sensor)).toHaveLength(1)
  })

  it('retains the single array plate for manually placed legacy sensor groups', () => {
    const { model, link } = fixture()
    const { product: _product, ...legacy } = productGroup()
    showMounted(model, [legacy])
    const plate = link.children.find((child) => child.userData.sensor) as THREE.Mesh
    expect(plate.isMesh).toBe(true)
    expect((plate.geometry as THREE.BoxGeometry).parameters.width).toBe(3 * SENSOR_PITCH)
    expect((plate.geometry as THREE.BoxGeometry).parameters.height).toBe(4 * SENSOR_PITCH)
  })
})
