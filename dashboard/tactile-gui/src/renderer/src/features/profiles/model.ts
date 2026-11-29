import type { ProductProfile } from '../../contracts/products'
export type { ProductSensor, ProductProfile, Installation } from '../../contracts/products'
export { isProfile, isInstallation } from '../../contracts/products'

/** Explicit editing draft; geometry and signs must be checked before applying to equipment. */
export function draftProfile(channels: number[]): ProductProfile {
  return {
    schema_version: 1, id: 'my-tip', version: '1', name: '새 제품 팁', input_format: 'csv_v2',
    coordinate_frame: 'tip', length_unit: 'mm', rotation_unit: 'deg',
    sensors: channels.map((channel_id, index) => ({
      sensor_id: `sensor${channel_id}`, channel_id, group: 'tip', row: Math.floor(index / 2), col: index % 2,
      x_sign: 1, y_sign: 1, position: [0, 0, 0], rotation: [0, 0, 0]
    }))
  }
}
