import type { GuiMcpMechanismOrientation } from '../../../shared/mcpGui.mjs'

type Listener = () => void

const orientations = new Map<string, GuiMcpMechanismOrientation>()
const listeners = new Map<string, Set<Listener>>()

export function getMechanismOrientation(id: string): GuiMcpMechanismOrientation {
  return orientations.get(id) ?? 'up'
}

export function setMechanismOrientation(id: string, orientation: GuiMcpMechanismOrientation): void {
  if (getMechanismOrientation(id) === orientation) return
  if (orientation === 'up') orientations.delete(id)
  else orientations.set(id, orientation)
  listeners.get(id)?.forEach((notify) => notify())
}

export function subscribeMechanismOrientation(id: string, notify: Listener): () => void {
  const subscriptions = listeners.get(id) ?? new Set<Listener>()
  subscriptions.add(notify)
  listeners.set(id, subscriptions)
  return () => {
    subscriptions.delete(notify)
    if (subscriptions.size === 0) listeners.delete(id)
  }
}
