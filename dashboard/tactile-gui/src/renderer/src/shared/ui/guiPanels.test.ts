import { describe, expect, it, vi } from 'vitest'
import { blocksGuiInteraction, createGuiPanels } from './guiPanels'

const commit = <T>(update: () => T): T => update()
const check = (): void => {}

describe('MCP GUI panel lifecycle', () => {
  it('keeps a docked operations panel nonblocking while another visible overlay is closed', async () => {
    const panels = createGuiPanels(commit)
    const removeMonitor = panels.register({ id: 'sensor-monitor', title: 'Sensor', kind: 'overlay', close: () => removeMonitor() })
    const closeOperations = vi.fn(() => removeOperations())
    const removeOperations = panels.register({ id: 'operations', title: 'Operations', kind: 'sidebar', close: closeOperations })
    expect(panels.list().map(({ id }) => id)).toEqual(['operations', 'sensor-monitor'])
    expect(panels.list().some(blocksGuiInteraction)).toBe(false)
    expect(await panels.close('sensor-monitor', false, check)).toMatchObject({
      status: 'closed', closedPanels: ['sensor-monitor'], openPanels: [{ id: 'operations', kind: 'sidebar' }]
    })
    expect(closeOperations).not.toHaveBeenCalled()
  })

  it('keeps settings and their confirmation above a sidebar even when the sidebar is raised', async () => {
    const panels = createGuiPanels(commit)
    const closeSettings = vi.fn(() => removeSettings())
    const removeSettings = panels.register({ id: 'ros_settings', title: 'Settings', kind: 'dialog', close: closeSettings })
    const cancel = vi.fn(() => removePrompt())
    const removePrompt = panels.register({ id: 'confirm_ros_start', title: 'Start', kind: 'confirmation', close: cancel })
    const closeOperations = vi.fn(() => removeOperations())
    const removeOperations = panels.register({ id: 'operations', title: 'Operations', kind: 'sidebar', close: closeOperations })
    panels.raise('operations')
    expect(panels.list().map(({ id }) => id)).toEqual(['confirm_ros_start', 'ros_settings', 'operations'])
    expect(await panels.close('operations', false, check)).toMatchObject({
      status: 'blocked', blocked: { panel: 'confirm_ros_start', reason: 'covered_by_panel' }
    })
    expect(await panels.close('top', false, check)).toMatchObject({ status: 'closed', closedPanels: ['confirm_ros_start'] })
    expect(cancel).toHaveBeenCalledOnce()
    expect(closeSettings).not.toHaveBeenCalled()
    expect(closeOperations).not.toHaveBeenCalled()
    expect(await panels.close('top', false, check)).toMatchObject({ status: 'closed', closedPanels: ['ros_settings'] })
    expect(panels.list().map(({ id }) => id)).toEqual(['operations'])
    expect(await panels.close('top', false, check)).toMatchObject({ status: 'closed', closedPanels: ['operations'], openPanels: [] })
    expect(closeOperations).toHaveBeenCalledOnce()
  })

  it('closes other dialogs before a dirty sidebar and keeps its edits until discard is explicit', async () => {
    const panels = createGuiPanels(commit)
    const removeMonitor = panels.register({ id: 'sensor-monitor', title: 'Sensor', kind: 'overlay', close: () => removeMonitor() })
    const closeOperations = vi.fn(() => removeOperations())
    const removeOperations = panels.register({ id: 'operations', title: 'Operations', kind: 'sidebar',
      closeReason: () => 'unsaved_edits', close: closeOperations })
    expect(blocksGuiInteraction(panels.list()[0])).toBe(false)
    const removeSettings = panels.register({ id: 'device_settings', title: 'Settings', kind: 'dialog', close: () => removeSettings() })
    const removePrompt = panels.register({ id: 'confirm', title: 'Confirm', kind: 'confirmation', close: () => removePrompt() })
    expect(await panels.close('all', false, check)).toMatchObject({
      status: 'partially_closed', closedPanels: ['confirm', 'device_settings'],
      blocked: { panel: 'operations', reason: 'unsaved_edits' },
      openPanels: [{ id: 'operations', kind: 'sidebar', dismissible: false }, { id: 'sensor-monitor' }]
    })
    expect(closeOperations).not.toHaveBeenCalled()
    expect(await panels.close('all', true, check)).toMatchObject({
      status: 'closed', closedPanels: ['operations', 'sensor-monitor'], openPanels: []
    })
    expect(closeOperations).toHaveBeenCalledOnce()
  })

  it('keeps an operation pending sidebar open even when unsaved edits may be discarded', async () => {
    const panels = createGuiPanels(commit)
    let busy = true
    const closeOperations = vi.fn(() => removeOperations())
    const removeOperations = panels.register({ id: 'operations', title: 'Operations', kind: 'sidebar',
      closeReason: () => busy ? 'operation_pending' : undefined, close: closeOperations })
    expect(panels.list().some(blocksGuiInteraction)).toBe(false)
    expect(await panels.close('all', true, check)).toMatchObject({
      status: 'blocked', closedPanels: [], blocked: { panel: 'operations', reason: 'operation_pending' }
    })
    expect(closeOperations).not.toHaveBeenCalled()
    busy = false
    expect(await panels.close('all', false, check)).toMatchObject({ status: 'closed', closedPanels: ['operations'], openPanels: [] })
    expect(closeOperations).toHaveBeenCalledOnce()
  })

  it('lists the latest confirmation above its settings panel and cancels through its own callback', async () => {
    const panels = createGuiPanels(commit)
    const cancel = vi.fn(() => removePrompt())
    const removeSettings = panels.register({ id: 'ros_settings', title: 'Settings', kind: 'dialog', close: () => removeSettings() })
    const removePrompt = panels.register({ id: 'confirm_ros_start', title: 'Start', kind: 'confirmation', close: cancel })
    expect(panels.list().map(({ id }) => id)).toEqual(['confirm_ros_start', 'ros_settings'])
    expect(await panels.close('ros_settings', false, check)).toMatchObject({
      status: 'blocked', blocked: { panel: 'confirm_ros_start', reason: 'covered_by_panel' }
    })
    expect(await panels.close('top', false, check)).toMatchObject({ status: 'closed', closedPanels: ['confirm_ros_start'] })
    expect(cancel).toHaveBeenCalledOnce()
    expect(panels.list().map(({ id }) => id)).toEqual(['ros_settings'])
  })

  it('closes from the front, leaving unsaved edits until explicitly discarded', async () => {
    const panels = createGuiPanels(commit)
    const removeOverlay = panels.register({ id: 'sensor-monitor:mech1:S1', title: 'Sensor', kind: 'overlay', close: () => removeOverlay() })
    const removeSettings = panels.register({
      id: 'sensor_settings', title: 'Settings', kind: 'dialog',
      closeReason: () => 'unsaved_edits', close: () => removeSettings()
    })
    const removePrompt = panels.register({ id: 'prompt', title: 'Confirm', kind: 'confirmation', close: () => removePrompt() })
    expect(await panels.close('all', false, check)).toMatchObject({
      status: 'partially_closed', closedPanels: ['prompt'], blocked: { panel: 'sensor_settings', reason: 'unsaved_edits' }
    })
    expect(await panels.close('all', true, check)).toMatchObject({
      status: 'closed', closedPanels: ['sensor_settings', 'sensor-monitor:mech1:S1'], openPanels: []
    })
    expect(await panels.close('all', false, check)).toMatchObject({ status: 'already_closed', closedPanels: [] })
  })

  it('waits for the window to leave full screen before reporting the exhibit closed', async () => {
    const panels = createGuiPanels(commit)
    const removeOverlay = panels.register({ id: 'sensor-monitor', title: 'Sensor', kind: 'overlay', close: () => removeOverlay() })
    let complete: (() => void) | undefined
    const exit = vi.fn(() => new Promise<void>((resolve) => {
      complete = () => { removeExhibit(); resolve() }
    }))
    const removeExhibit = panels.register({ id: 'exhibit', title: 'Exhibit', kind: 'view', close: exit })

    const closing = panels.close('all', false, check, 12345)
    expect(exit).toHaveBeenCalledWith(12345)
    expect(panels.list().map(({ id }) => id)).toEqual(['exhibit', 'sensor-monitor'])
    complete?.()
    await expect(closing).resolves.toMatchObject({
      status: 'closed', closedPanels: ['exhibit', 'sensor-monitor'], openPanels: []
    })
  })

  it('reports a native picker or a callback that failed to close its panel', async () => {
    const panels = createGuiPanels(commit)
    const removeNative = panels.register({ id: 'native_picker', title: 'Pick a file', kind: 'native' })
    expect(await panels.close('all', true, check)).toMatchObject({ status: 'blocked', blocked: { reason: 'native_dialog' } })
    removeNative()
    panels.register({ id: 'recordings', title: 'Recordings', kind: 'dialog', close: vi.fn() })
    expect(await panels.close('all', true, check)).toMatchObject({ status: 'blocked', blocked: { reason: 'still_open' } })
  })
})
