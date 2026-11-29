import { useRef, useState, type ReactElement } from 'react'
import { OPERATIONS_DEFAULT_WIDTH } from './operationsLayout'

/** Pointer capture keeps resizing active over the 3D canvas and releases it on cancellation. */
export function OperationsDivider(props: { width: number; min: number; max: number; onWidth: (width: number) => void }): ReactElement {
  const drag = useRef<{ x: number; width: number } | null>(null)
  const [dragging, setDragging] = useState(false)
  const end = (): void => { drag.current = null; setDragging(false) }
  return <div className={`operations-resizer ${dragging ? 'dragging' : ''}`}
    role="separator" aria-orientation="vertical" aria-label="시나리오 패널 너비 조절" aria-controls="panel-operations"
    aria-valuenow={props.width} aria-valuemin={props.min} aria-valuemax={props.max} tabIndex={0}
    title="드래그하여 너비 조절 · 두 번 클릭하여 기본 너비"
    onDoubleClick={() => props.onWidth(OPERATIONS_DEFAULT_WIDTH)}
    onPointerDown={(event) => {
      if (event.button !== 0) return
      event.preventDefault()
      event.currentTarget.setPointerCapture(event.pointerId)
      drag.current = { x: event.clientX, width: props.width }; setDragging(true)
    }}
    onPointerMove={(event) => {
      if (drag.current) props.onWidth(drag.current.width + drag.current.x - event.clientX)
    }}
    onPointerUp={(event) => {
      if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId)
      end()
    }}
    onPointerCancel={end} onLostPointerCapture={end}
    onKeyDown={(event) => {
      const step = event.shiftKey ? 48 : 16
      const next = event.key === 'ArrowLeft' ? props.width + step : event.key === 'ArrowRight' ? props.width - step
        : event.key === 'Home' ? props.min : event.key === 'End' ? props.max : null
      if (next === null) return
      event.preventDefault(); props.onWidth(next)
    }} />
}
