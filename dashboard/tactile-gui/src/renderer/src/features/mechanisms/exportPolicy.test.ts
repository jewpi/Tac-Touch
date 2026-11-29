import { describe, expect, it } from 'vitest'
import type { SensorGroup } from '../../state/app'
import { productUrdfBlockReason } from './exportPolicy'

describe('MY mechanism product export boundary', () => {
  const legacy: SensorGroup = { id: 'S1', name: 'one', board: 'board', channels: [0], kinds: {}, rows: 1, cols: 1, mechanismId: null, link: null }
  it('allows legacy groups and blocks a product in either the base or attached mechanism sensor list', () => {
    expect(productUrdfBlockReason([legacy])).toBeNull()
    const product = { ...legacy, product: { profile_id: 'tip', version: '1', sensors: [] } }
    expect(productUrdfBlockReason([legacy, product])).toContain('제품 센서별 위치·회전')
    expect(productUrdfBlockReason([product, legacy])).toContain('제품 프로필과 설치 설정')
  })
})
