import type { CSSProperties } from 'react'
import { cellSpans, type SensorGroup } from '../../state/app'

/** Product cells use their declared row/column; legacy arrays retain their merged trailing cells. */
export function sensorCellStyles(group: SensorGroup): CSSProperties[] {
  if (group.product) {
    const sensors = new Map(group.product.sensors.map((sensor) => [sensor.channel_id, sensor]))
    return group.channels.map((id) => {
      const sensor = sensors.get(id)
      return sensor ? { gridRow: `${sensor.row + 1}`, gridColumn: `${sensor.col + 1}` } : { display: 'none' }
    })
  }
  return cellSpans(group.channels.length, group.rows, group.cols).map((span) => ({
    gridColumn: `span ${span.col}`, gridRow: `span ${span.row}`
  }))
}
