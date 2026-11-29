// Panel rows, each a split tree, with draggable splitters (wireframe 3-3 "splitter ↔ / ↕ (드래그로 크기 조절)").
// Pointer drag or arrow keys on a focused splitter resize; values are absolute from the drag start.

import { Fragment, useState, type DragEvent, type KeyboardEvent, type PointerEvent, type ReactElement } from 'react'
import { isSplit, resizeRow, resizeSplit, zoneOf, type Cell, type Layout, type Node as TreeNode, type Split, type Zone } from '../../state/layout'

const KEY_PX = 16
const KEY_SHARE = 0.05

// Drag and drop (3-6): a sensor, mechanism or board from the sidebar, or a pane by its header, onto a cell.
const DND_MIME = 'application/x-ttg-panel'

/** `groups`: sensors to add (one sensor, or every sensor of a mechanism/board); `cell`: a pane to move. */
export type DragPayload = { type: 'groups'; groupIds: string[] } | { type: 'cell'; cellId: string }

export function writeDrag(event: DragEvent, payload: DragPayload): void {
  event.dataTransfer.setData(DND_MIME, JSON.stringify(payload))
  event.dataTransfer.effectAllowed = payload.type === 'groups' ? 'copy' : 'move'
}

export function readDrag(event: DragEvent): DragPayload | null {
  try {
    return JSON.parse(event.dataTransfer.getData(DND_MIME)) as DragPayload
  } catch {
    return null
  }
}

export const isPanelDrag = (event: DragEvent): boolean => event.dataTransfer.types.includes(DND_MIME)

/** Cell wrapper: pane headers inside start a move; any panel drag over it shows and resolves a drop zone. */
function CellSlot(props: { cell: Cell; children: ReactElement; onDrop: (targetId: string, zone: Zone, payload: DragPayload) => void }): ReactElement {
  const [zone, setZone] = useState<Zone | null>(null)
  const zoneAt = (event: DragEvent<HTMLDivElement>): Zone => {
    const box = event.currentTarget.getBoundingClientRect()
    return zoneOf((event.clientX - box.left) / box.width, (event.clientY - box.top) / box.height)
  }
  return (
    <div
      className="cell-slot"
      onDragStart={(event) => {
        if ((event.target as HTMLElement).closest('.pane-header')) writeDrag(event, { type: 'cell', cellId: props.cell.id })
      }}
      onDragOver={(event) => {
        if (!isPanelDrag(event)) return
        event.preventDefault()
        event.dataTransfer.dropEffect = event.dataTransfer.effectAllowed === 'copy' ? 'copy' : 'move'
        const next = zoneAt(event)
        if (next !== zone) setZone(next)
      }}
      onDragLeave={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node)) setZone(null)
      }}
      onDrop={(event) => {
        const payload = readDrag(event)
        const at = zoneAt(event)
        setZone(null)
        if (!payload) return
        event.preventDefault()
        props.onDrop(props.cell.id, at, payload)
      }}
    >
      {props.children}
      {zone && <span className={`drop-zone ${zone}`} aria-hidden="true" />}
    </div>
  )
}

/** Track a pointer drag from pointerdown; onMove receives the offset since the start. */
function startDrag(event: PointerEvent<HTMLElement>, onMove: (dx: number, dy: number) => void): void {
  if (event.button !== 0) return
  event.preventDefault()
  const target = event.currentTarget
  const x0 = event.clientX
  const y0 = event.clientY
  target.setPointerCapture(event.pointerId)
  target.classList.add('dragging')
  const move = (e: globalThis.PointerEvent): void => onMove(e.clientX - x0, e.clientY - y0)
  const end = (): void => {
    target.classList.remove('dragging')
    target.removeEventListener('pointermove', move)
    target.removeEventListener('pointerup', end)
    target.removeEventListener('pointercancel', end)
  }
  target.addEventListener('pointermove', move)
  target.addEventListener('pointerup', end)
  target.addEventListener('pointercancel', end)
}

/** Empty space below the last row: dropping here adds a new bottom row. */
function TailDrop(props: { onDrop: (payload: DragPayload) => void }): ReactElement {
  const [over, setOver] = useState(false)
  return (
    <div
      className={`layout-tail ${over ? 'over' : ''}`}
      onDragOver={(event) => {
        if (!isPanelDrag(event)) return
        event.preventDefault()
        event.dataTransfer.dropEffect = event.dataTransfer.effectAllowed === 'copy' ? 'copy' : 'move'
        if (!over) setOver(true)
      }}
      onDragLeave={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node)) setOver(false)
      }}
      onDrop={(event) => {
        const payload = readDrag(event)
        setOver(false)
        if (!payload) return
        event.preventDefault()
        props.onDrop(payload)
      }}
    />
  )
}

/** Splitter between children `index` and `index + 1` of a split: only those two change size. */
function SplitSplitter(props: { layout: Layout; split: Split; index: number; onChange: (layout: Layout) => void }): ReactElement {
  const { layout, split, index, onChange } = props
  const across = split.dir === 'row'
  const [a, b] = [split.children[index], split.children[index + 1]]
  const share = a.weight / (a.weight + b.weight)
  return (
    <span
      className={`splitter ${across ? 'col' : 'row'}`}
      role="separator"
      aria-orientation={across ? 'vertical' : 'horizontal'}
      aria-label={across ? '패널 너비 조절' : '패널 높이 조절'}
      aria-valuenow={Math.round(share * 100)}
      aria-valuemin={0}
      aria-valuemax={100}
      tabIndex={0}
      onPointerDown={(event) => {
        const el = event.currentTarget
        const size = (node: Element | null): number => {
          const box = (node as HTMLElement).getBoundingClientRect()
          return across ? box.width : box.height
        }
        const s1 = size(el.previousElementSibling)
        const s2 = size(el.nextElementSibling)
        startDrag(event, (dx, dy) => onChange(resizeSplit(layout, split.id, index, (s1 + (across ? dx : dy)) / (s1 + s2))))
      }}
      onKeyDown={(event: KeyboardEvent<HTMLSpanElement>) => {
        const [less, more] = across ? ['ArrowLeft', 'ArrowRight'] : ['ArrowUp', 'ArrowDown']
        const step = event.key === less ? -KEY_SHARE : event.key === more ? KEY_SHARE : 0
        if (!step) return
        event.preventDefault()
        onChange(resizeSplit(layout, split.id, index, share + step))
      }}
    />
  )
}

type BoardProps = {
  layout: Layout
  onChange: (layout: Layout) => void
  onDrop: (targetId: string, zone: Zone, payload: DragPayload) => void
  renderCell: (cell: Cell) => ReactElement
}

/** A split tree: a pane, or children side by side / top to bottom with splitters between them. */
function NodeView(props: BoardProps & { node: TreeNode }): ReactElement {
  const { node } = props
  if (!isSplit(node))
    return (
      <CellSlot cell={node} onDrop={props.onDrop}>
        {props.renderCell(node)}
      </CellSlot>
    )
  // Normalise: fr factors summing below 1 would leave the split partly empty.
  const total = node.children.reduce((sum, child) => sum + child.weight, 0) || 1
  const tracks = node.children.map((child) => `minmax(0, ${child.weight / total}fr)`).join(' 8px ')
  return (
    <div className={`layout-split ${node.dir}`} style={node.dir === 'row' ? { gridTemplateColumns: tracks } : { gridTemplateRows: tracks }}>
      {node.children.map((child, i) => (
        <Fragment key={child.id}>
          {i > 0 && <SplitSplitter layout={props.layout} split={node} index={i - 1} onChange={props.onChange} />}
          <NodeView {...props} node={child} />
        </Fragment>
      ))}
    </div>
  )
}

function RowSplitter(props: { layout: Layout; rowId: string; height: number; onChange: (layout: Layout) => void }): ReactElement {
  const { layout, rowId, height, onChange } = props
  return (
    <div
      className="splitter row"
      role="separator"
      aria-orientation="horizontal"
      aria-label="패널 높이 조절"
      aria-valuenow={height}
      tabIndex={0}
      onPointerDown={(event) => startDrag(event, (_, dy) => onChange(resizeRow(layout, rowId, height + dy)))}
      onKeyDown={(event) => {
        const step = event.key === 'ArrowUp' ? -KEY_PX : event.key === 'ArrowDown' ? KEY_PX : 0
        if (!step) return
        event.preventDefault()
        onChange(resizeRow(layout, rowId, height + step))
      }}
    />
  )
}

/**
 * The dashboard layout. With `fit` (전체 화면) the rows share the board's height in the same proportions as their
 * heights instead of scrolling, and the row splitters and the end drop zone are left out.
 */
export function LayoutBoard(props: {
  layout: Layout
  onChange: (layout: Layout) => void
  onDrop: (targetId: string, zone: Zone, payload: DragPayload) => void
  onDropEnd: (payload: DragPayload) => void
  renderCell: (cell: Cell) => ReactElement
  afterFirstRow?: ReactElement
  fit?: boolean
}): ReactElement {
  const { layout, onChange, fit } = props
  return (
    <div className={`layout-board ${fit ? 'fit' : ''}`}>
      {layout.map((row, index) => (
        <Fragment key={row.id}>
          <div className="layout-row" style={fit ? { flex: `${row.height} 1 0` } : { height: row.height }}>
            <NodeView layout={layout} onChange={onChange} onDrop={props.onDrop} renderCell={props.renderCell} node={row.node} />
          </div>
          {index === 0 && props.afterFirstRow && <div className="layout-supplement" style={fit ? { flex: '210 1 0' } : { height: 210 }}>{props.afterFirstRow}</div>}
          {!fit && <RowSplitter layout={layout} rowId={row.id} height={row.height} onChange={onChange} />}
        </Fragment>
      ))}
      {!fit && <TailDrop onDrop={props.onDropEnd} />}
    </div>
  )
}
