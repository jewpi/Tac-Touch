/** Product coordinates are mm / XYZ Euler degrees in the tip frame, independent of its installation. */
export interface ProductSensor {
  sensor_id: string
  channel_id: number
  group: string
  row: number
  col: number
  x_sign: 1 | -1
  y_sign: 1 | -1
  position: [number, number, number]
  rotation: [number, number, number]
}

export interface ProductProfile {
  schema_version: 1
  id: string
  version: string
  name: string
  input_format: 'csv' | 'csv_v2' | 'motion'
  coordinate_frame: 'tip'
  length_unit: 'mm'
  rotation_unit: 'deg'
  sensors: ProductSensor[]
}

export interface Installation {
  profile_id: string
  version: string
  device_key: string
  mechanism_id: string | null
  gripper_id: string | null
  mount: { link: string; position: [number, number, number]; rotation: [number, number, number] }
}

const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
const vector = (v: unknown): v is [number, number, number] => Array.isArray(v) && v.length === 3 && v.every((n) => typeof n === 'number' && Number.isFinite(n))

const key = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value)
const version = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(value) && value !== '.' && value !== '..'

export function isProfile(value: unknown): value is ProductProfile {
  if (!object(value) || value.schema_version !== 1 || !key(value.id) || !version(value.version) ||
    typeof value.name !== 'string' || !value.name.trim() || value.name.length > 120 || value.coordinate_frame !== 'tip' || value.length_unit !== 'mm' || value.rotation_unit !== 'deg' ||
    !['csv', 'csv_v2', 'motion'].includes(value.input_format as string) || !Array.isArray(value.sensors) || !value.sensors.length || value.sensors.length > 256) return false
  const ids = new Set<string>(), channels = new Set<number>(), cells = new Set<string>()
  for (const sensor of value.sensors) {
    if (!object(sensor) || !key(sensor.sensor_id) || !key(sensor.group) ||
      ![sensor.channel_id, sensor.row, sensor.col].every((n) => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 && n <= 255) ||
      ![sensor.x_sign, sensor.y_sign].every((n) => n === 1 || n === -1) || !vector(sensor.position) || !vector(sensor.rotation)) return false
    const channel = sensor.channel_id as number, cell = JSON.stringify([sensor.group, sensor.row, sensor.col])
    if (ids.has(sensor.sensor_id) || channels.has(channel) || cells.has(cell)) return false
    ids.add(sensor.sensor_id); channels.add(channel); cells.add(cell)
  }
  return true
}

export function isInstallation(value: unknown): value is Installation {
  return object(value) && key(value.profile_id) && version(value.version) && key(value.device_key) &&
    (value.mechanism_id === null || key(value.mechanism_id)) && (value.gripper_id === null || key(value.gripper_id)) &&
    object(value.mount) && typeof value.mount.link === 'string' && !!value.mount.link.trim() && value.mount.link.length <= 128 &&
    vector(value.mount.position) && vector(value.mount.rotation)
}
