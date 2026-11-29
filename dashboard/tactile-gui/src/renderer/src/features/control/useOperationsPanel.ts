import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { GuiMcpOperationsPanel, GuiMcpOperationsTab } from '../../../../shared/mcpGui.mjs'
import { clampOperationsWidth, OPERATIONS_LAYOUT_KEY, operationsWidthBounds, readOperationsLayout, type OperationsLayout } from './operationsLayout'

function initialLayout(): OperationsLayout {
  try { return readOperationsLayout(localStorage.getItem(OPERATIONS_LAYOUT_KEY)) }
  catch { return readOperationsLayout(null) }
}

/** Window layout is local to the GUI; resizing never requests a device operation. */
export function useOperationsPanel(leftSidebarWidth: number) {
  const [open, setOpen] = useState(false)
  const [layout, setLayout] = useState(initialLayout)
  const [tab, setTab] = useState<GuiMcpOperationsTab>('scenario')
  const bodyRef = useRef<HTMLDivElement>(null)
  const [bodyWidth, setBodyWidth] = useState(() => window.innerWidth)
  useLayoutEffect(() => {
    const body = bodyRef.current
    if (!body) return
    const measure = (): void => setBodyWidth(body.clientWidth)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(body)
    return () => observer.disconnect()
  }, [])
  useEffect(() => {
    try { localStorage.setItem(OPERATIONS_LAYOUT_KEY, JSON.stringify(layout)) }
    catch { /* Layout changes still work when storage is unavailable. */ }
  }, [layout])
  const available = Math.max(0, bodyWidth - leftSidebarWidth)
  const width = clampOperationsWidth(layout.width, available)
  const update = (edit: Partial<OperationsLayout & { tab: GuiMcpOperationsTab }>): GuiMcpOperationsPanel => {
    const next = { placement: edit.placement ?? layout.placement,
      width: edit.width === undefined ? layout.width : clampOperationsWidth(edit.width, available) }
    if (edit.placement !== undefined || edit.width !== undefined) setLayout(next)
    if (edit.tab !== undefined) setTab(edit.tab)
    return { visible: open, placement: next.placement, width: clampOperationsWidth(next.width, available), tab: edit.tab ?? tab }
  }
  return { open, setOpen, layout, tab, setTab, width, bodyRef, bounds: operationsWidthBounds(available), update }
}
