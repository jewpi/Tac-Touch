import { createContext, useContext, useLayoutEffect, useRef } from 'react'
import { flushSync } from 'react-dom'
import type { GuiMcpFloatingWidgetEdit, GuiMcpGridMode, GuiMcpPanel, GuiMcpPanelBounds } from '../../../../shared/mcpGui.mjs'
import { GuiMcpError } from '../../../../shared/mcpGuiError.mjs'

type PanelKind = GuiMcpPanel['kind']
type CloseReason = NonNullable<GuiMcpPanel['closeReason']>
interface PanelRegistration {
  id: string
  title: string
  kind: PanelKind
  close?: (expiresAt?: number) => void | Promise<void>
  closeReason?: () => CloseReason | undefined
  getBounds?: () => GuiMcpPanelBounds | undefined
  setBounds?: (bounds: Partial<GuiMcpPanelBounds>) => void
  getGridMode?: () => GuiMcpGridMode | undefined
  setGridMode?: (mode: GuiMcpGridMode) => void
}

const layers: Record<PanelKind, number> = { sidebar: 0, overlay: 0, view: 1, dialog: 2, confirmation: 2, native: 3 }
export const blocksGuiInteraction = (panel: GuiMcpPanel): boolean => panel.kind !== 'overlay' && panel.kind !== 'sidebar'
const closeReason = (panel: PanelRegistration): CloseReason | undefined =>
  panel.closeReason?.() ?? (panel.close ? undefined : 'native_dialog')
const describe = (panel: PanelRegistration): GuiMcpPanel => {
  const reason = closeReason(panel)
  const bounds = panel.getBounds?.()
  const gridMode = panel.getGridMode?.()
  return {
    id: panel.id, title: panel.title, kind: panel.kind, dismissible: !reason, closeReason: reason,
    ...(bounds && { bounds }), ...(gridMode && { gridMode })
  }
}

export function createGuiPanels(commit: <T>(update: () => T) => T = flushSync) {
  const registrations = new Map<symbol, PanelRegistration>()
  const ordered = (): PanelRegistration[] => [...registrations.values()].reverse().sort((a, b) => layers[b.kind] - layers[a.kind])
  const list = (): GuiMcpPanel[] => ordered().map(describe)
  const close = async (selector: string, discardUnsaved: boolean, check: () => void, expiresAt?: number) => {
    const closedPanels: string[] = []
    const attempted = new Set<PanelRegistration>()
    let blocked: { panel: string; reason: CloseReason | 'covered_by_panel' | 'still_open' } | undefined
    do {
      const panels = ordered()
      const front = panels[0]
      const target = selector === 'top' || selector === 'all' ? front : panels.find(({ id }) => id === selector)
      if (!target) break
      if (front !== target && blocksGuiInteraction(describe(front))) {
        blocked = { panel: front.id, reason: 'covered_by_panel' }
        break
      }
      const reason = closeReason(target)
      if (reason && (reason !== 'unsaved_edits' || !discardUnsaved)) {
        blocked = { panel: target.id, reason }
        break
      }
      if (attempted.has(target) || !target.close) {
        blocked = { panel: target.id, reason: 'still_open' }
        break
      }
      attempted.add(target)
      check()
      const closeTarget = target.close
      const completion = commit(() => closeTarget(expiresAt))
      if (completion) {
        await completion
        check()
      }
      if (ordered().includes(target)) {
        blocked = { panel: target.id, reason: 'still_open' }
        break
      }
      closedPanels.push(target.id)
    } while (selector === 'all')
    return {
      status: blocked ? (closedPanels.length ? 'partially_closed' : 'blocked') : closedPanels.length ? 'closed' : 'already_closed',
      panel: selector, closedPanels, openPanels: list(), ...(blocked && { blocked })
    }
  }
  return {
    updateWidget(id: string, { bounds, gridMode }: GuiMcpFloatingWidgetEdit) {
      const target = ordered().find((panel) => panel.id === id)
      if (!target?.getBounds || (bounds && !target.setBounds)) {
        throw new GuiMcpError('INVALID_ARGUMENTS', '위치와 크기를 편집할 수 있는 열린 위젯 ID를 지정하세요.')
      }
      if (!target.getBounds()) throw new GuiMcpError('GUI_NOT_READY', '위젯이 화면에 표시되지 않습니다.')
      if (gridMode && (!target.getGridMode?.() || !target.setGridMode)) {
        throw new GuiMcpError('INVALID_ARGUMENTS', '여러 채널이 있는 열린 3D 센서 창을 지정하세요.')
      }
      // The view first: one it refuses (한번에 while blocked) throws before the bounds move.
      commit(() => {
        if (gridMode) target.setGridMode?.(gridMode)
        if (bounds) target.setBounds?.(bounds)
      })
      const applied = target.getBounds()
      if (!applied) throw new GuiMcpError('GUI_NOT_READY', '위젯이 화면에 표시되지 않습니다.')
      const mode = target.getGridMode?.()
      return { status: 'updated', panelId: target.id, bounds: applied, ...(mode && { gridMode: mode }) }
    },
    register(panel: PanelRegistration) {
      const key = Symbol(panel.id)
      registrations.set(key, panel)
      return () => { registrations.delete(key) }
    },
    raise(id: string) {
      const match = [...registrations].find(([, panel]) => panel.id === id)
      if (!match) return
      registrations.delete(match[0])
      registrations.set(...match)
    },
    list,
    close
  }
}

export const GuiPanelsContext = createContext<ReturnType<typeof createGuiPanels> | null>(null)

export function useGuiPanel(panel: PanelRegistration | null): void {
  const panels = useContext(GuiPanelsContext)
  const latest = useRef(panel)
  useLayoutEffect(() => { latest.current = panel })
  const id = panel?.id
  const kind = panel?.kind
  useLayoutEffect(() => {
    if (!panels || !id || !kind) return
    return panels.register({
      id, kind,
      get title() { return latest.current?.title ?? id },
      ...(latest.current?.close && { close: (expiresAt?: number) => latest.current?.close?.(expiresAt) }),
      closeReason: () => latest.current?.closeReason?.(),
      ...(latest.current?.getBounds && { getBounds: () => latest.current?.getBounds?.() }),
      ...(latest.current?.setBounds && { setBounds: (bounds: Partial<GuiMcpPanelBounds>) => latest.current?.setBounds?.(bounds) }),
      ...(latest.current?.getGridMode && { getGridMode: () => latest.current?.getGridMode?.() }),
      ...(latest.current?.setGridMode && { setGridMode: (mode: GuiMcpGridMode) => latest.current?.setGridMode?.(mode) })
    })
  }, [id, kind, panels])
}

export function GuiPanel(props: PanelRegistration): null {
  useGuiPanel(props)
  return null
}
