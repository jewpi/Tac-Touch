import * as THREE from 'three'
import { describe, expect, it } from 'vitest'
import { freePrefix, SENSOR_LINK, sensorOrigin } from './composeUrdf'

const rad = THREE.MathUtils.degToRad
// The URDF rpy of a fixed joint turns about the fixed X, then Y, then Z axes: three.js 'ZYX' Euler.
const fromRpy = ([r, p, y]: number[]): THREE.Quaternion => new THREE.Quaternion().setFromEuler(new THREE.Euler(r, p, y, 'ZYX'))
const fromMount = ([rx, ry, rz]: number[]): THREE.Quaternion => new THREE.Quaternion().setFromEuler(new THREE.Euler(rad(rx), rad(ry), rad(rz), 'XYZ'))

describe('sensorOrigin', () => {
  it('keeps a 센서 부착 placement as URDF metres and rpy of the same turn', () => {
    // Inner face of the AG95 finger tip, as placed in the app (ry = -90° is the gimbal-lock case).
    for (const rotation of [
      [-89.9, -90, 0],
      [0, 0, 0],
      [30, 45, -60],
      [90, 0, 90]
    ] as [number, number, number][]) {
      const origin = sensorOrigin({ position: [-7, 0, 28.2], rotation })
      expect(origin.xyz[0]).toBeCloseTo(-0.007)
      expect(origin.xyz[1]).toBeCloseTo(0)
      expect(origin.xyz[2]).toBeCloseTo(0.0282)
      // Same orientation (q and -q are the same turn).
      expect(Math.abs(fromRpy(origin.rpy).dot(fromMount(rotation)))).toBeCloseTo(1, 6)
    }
  })

  it('names sensor plate links so they are found under a mounted model prefix too', () => {
    expect(SENSOR_LINK.test('tactile_sensor_S1')).toBe(true)
    expect(SENSOR_LINK.test('my_ag95_S_tactile_sensor_S1')).toBe(true)
    expect(SENSOR_LINK.test('gripper_finger1_finger_tip_link')).toBe(false)
  })
})

describe('freePrefix', () => {
  // AG95 link and joint names (part), as joined onto Nova 2 under ag95_ in a saved MY 기구 (arm0_gripper0).
  const ag95 = ['gripper_base_link', 'gripper_finger1_knuckle_link', 'gripper_finger1_joint', 'gripper_finger2_joint']
  const nova = ['base_link', 'Link6', 'joint6']
  const saved = new Set([...nova, ...ag95.map((n) => `ag95_${n}`), 'ag95_mount'])

  it('keeps the wanted prefix when nothing it makes is taken', () => {
    expect(freePrefix(new Set(nova), ag95, 'ag95_')).toBe('ag95_')
  })

  it('numbers the prefix when a MY 기구 already has a model under it (a second AG95), so no name repeats', () => {
    const prefix = freePrefix(saved, ag95, 'ag95_')
    expect(prefix).toBe('ag95_2_')
    const joined = [...saved, ...ag95.map((n) => `${prefix}${n}`), `${prefix}mount`]
    expect(new Set(joined).size).toBe(joined.length)
    // A third one goes on as ag95_3_.
    expect(freePrefix(new Set(joined), ag95, 'ag95_')).toBe('ag95_3_')
  })

  it('counts the mount joint too', () => {
    expect(freePrefix(new Set([...nova, 'ag95_mount']), ag95, 'ag95_')).toBe('ag95_2_')
  })
})
