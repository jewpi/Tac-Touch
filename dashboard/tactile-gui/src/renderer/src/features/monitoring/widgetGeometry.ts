import type { GuiMcpPanelBounds } from '../../../../shared/mcpGui.mjs'

interface Rect { x: number; y: number; w: number; h: number }

export function floatingWidgetBounds(frame: HTMLElement | null | undefined): GuiMcpPanelBounds | undefined {
  if (!frame?.isConnected) return
  return { x: frame.offsetLeft, y: frame.offsetTop, width: frame.offsetWidth, height: frame.offsetHeight }
}

export function fitFloatingWidget<T extends Rect>(
  rect: T, bounds: Partial<GuiMcpPanelBounds>, area: { clientWidth: number; clientHeight: number }, min: { w: number; h: number }
): T {
  const clamp = (value: number, low: number, high: number): number =>
    Math.round(Math.min(Math.max(value, low), Math.max(low, high)))
  const w = bounds.width === undefined ? rect.w : clamp(bounds.width, min.w, area.clientWidth)
  const h = bounds.height === undefined ? rect.h : clamp(bounds.height, min.h, area.clientHeight)
  return {
    ...rect, w, h,
    x: bounds.x === undefined && bounds.width === undefined ? rect.x : clamp(bounds.x ?? rect.x, 0, area.clientWidth - w),
    y: bounds.y === undefined ? rect.y : clamp(bounds.y, 0, area.clientHeight - 40)
  }
}
