export const SENSOR_INPUT_FORMATS = ['csv', 'csv_v2', 'motion'] as const
export type SensorInputFormat = typeof SENSOR_INPUT_FORMATS[number]
export const DEFAULT_SENSOR_INPUT_FORMAT: SensorInputFormat = 'motion'

export function isSensorInputFormat(value: unknown): value is SensorInputFormat {
  return SENSOR_INPUT_FORMATS.some((format) => format === value)
}

export function installedSensorInputFormat(
  boardKey: string,
  profiles: readonly { id: string; version: string; input_format: unknown }[] = [],
  installations: readonly { device_key: string; profile_id: string; version: string }[] = []
): SensorInputFormat | undefined {
  const installation = installations.find((item) => item.device_key === boardKey)
  const format = installation && profiles.find((item) => item.id === installation.profile_id && item.version === installation.version)?.input_format
  return isSensorInputFormat(format) ? format : undefined
}
