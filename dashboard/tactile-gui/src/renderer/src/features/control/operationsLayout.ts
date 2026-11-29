export type OperationsPlacement = 'sidebar' | 'dialog'
export interface OperationsLayout { placement: OperationsPlacement; width: number }
export const OPERATIONS_LAYOUT_KEY = 'tactile-gui.operations-panel'
export const OPERATIONS_DEFAULT_WIDTH = 440
export const OPERATIONS_MIN_WIDTH = 320
export const OPERATIONS_MAX_WIDTH = 960
const WORKSPACE_MIN_WIDTH = 320
const DIVIDER_WIDTH = 8

/** Reserve room for the 3D view, including when the app or left sidebar is resized. */
export function operationsWidthBounds(availableWidth: number): { min: number; max: number } {
  const available = Number.isFinite(availableWidth) ? Math.max(0, availableWidth) : OPERATIONS_MAX_WIDTH + WORKSPACE_MIN_WIDTH + DIVIDER_WIDTH
  const workspace = Math.min(WORKSPACE_MIN_WIDTH, Math.max(0, (available - DIVIDER_WIDTH) / 2))
  const max = Math.floor(Math.min(OPERATIONS_MAX_WIDTH, Math.max(0, available - workspace - DIVIDER_WIDTH)))
  return { min: Math.min(OPERATIONS_MIN_WIDTH, max), max }
}

export function clampOperationsWidth(width: number, availableWidth = Infinity): number {
  const { min, max } = operationsWidthBounds(availableWidth)
  return Math.round(Math.max(min, Math.min(max, Number.isFinite(width) ? width : OPERATIONS_DEFAULT_WIDTH)))
}

export function readOperationsLayout(value: string | null): OperationsLayout {
  try {
    const parsed: unknown = value ? JSON.parse(value) : null
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const item = parsed as Record<string, unknown>
      return { placement: item.placement === 'dialog' ? 'dialog' : 'sidebar',
        width: clampOperationsWidth(typeof item.width === 'number' ? item.width : OPERATIONS_DEFAULT_WIDTH) }
    }
  } catch { /* Use the default layout if browser storage is unavailable or invalid. */ }
  return { placement: 'sidebar', width: OPERATIONS_DEFAULT_WIDTH }
}
