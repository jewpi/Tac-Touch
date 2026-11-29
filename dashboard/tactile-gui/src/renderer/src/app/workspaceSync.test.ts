import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApplicationClient } from '../api/client'
import type { Incoming, Req, Res } from '../contracts/protocol'
import { createMockCore } from '../core/mockCore'
import { draftProfile } from '../features/profiles/model'
import { appReducer, initialState, PRESETS, type Action } from '../state/app'
import { subscribeApplication } from './applicationEvents'
import { snapshotProblem, workspaceOf } from './snapshot'
import { createWorkspaceSync } from './workspaceSync'

const resources: (() => void)[] = []
afterEach(() => { resources.splice(0).forEach((dispose) => dispose()); vi.useRealTimers() })

/** Use the same subscription and reducer boundary as App, with a real mock CoreClient behind it. */
function setup(options: { delayInitialState?: boolean; initialWorkspace?: ReturnType<typeof workspaceOf> } = {}) {
  vi.useFakeTimers()
  const core = createMockCore({ stepMs: 1, frameMs: 1 })
  if (options.initialWorkspace) core.send({ type: 'req', req_id: 'seed', session: core.session, kind: 'app/workspace', body: { action: 'save', workspace: options.initialWorkspace } })
  const listeners = new Set<(message: Incoming) => void>()
  const held: Incoming[] = []
  let delayState = !!options.delayInitialState
  const deliver = (message: Incoming): void => { listeners.forEach((listener) => listener(message)) }
  const off = core.subscribe((message) => {
    if (delayState && message.type === 'msg' && message.topic === 'app/state') held.push(message)
    else deliver(message)
  })
  const send = vi.fn((req: Req) => core.send(req))
  const client = createApplicationClient({
    mock: true, session: core.session, state: 'ready', send,
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener) } },
    dispose() { off(); core.dispose(); listeners.clear() }
  })
  let state = initialState
  let queued: Action[] | undefined
  const dispatch = (action: Action): void => {
    if (queued) queued.push(action)
    else state = appReducer(state, action)
  }
  const sync = createWorkspaceSync(JSON.stringify(workspaceOf(initialState)))
  const unsubscribe = subscribeApplication(client, () => ({
    onConnectionChange(connection) {
      if (connection !== 'ready') { sync.disconnected(); dispatch({ type: 'runtime/disconnected' }) }
    },
    onSessionChange() { sync.disconnected(); dispatch({ type: 'runtime/disconnected' }) },
    onMessage(message) {
      if (message.topic !== 'app/state' || snapshotProblem(message.payload)) return
      const workspaceBaseline = sync.snapshot(JSON.stringify(message.payload.workspace))
      dispatch({ type: 'runtime/snapshot', payload: message.payload, hydrateWorkspace: workspaceBaseline !== undefined, workspaceBaseline })
    }
  }))
  resources.push(() => { unsubscribe(); client.dispose() })
  const request = (kind: string, body: Record<string, unknown> = {}): Res => {
    let result: Res | undefined
    client.request(kind, body, (response) => { result = response })
    return result!
  }
  return {
    client, core, sync, send, request, dispatch,
    get state() { return state },
    get workspace() { return workspaceOf(state) },
    release() { delayState = false; held.splice(0).forEach(deliver) },
    disconnect() { deliver({ type: 'core', state: 'closed', session: core.session }) },
    reconnect() { deliver({ type: 'core', state: 'ready', session: core.session }) },
    batch(actions: () => void) {
      queued = []; actions(); const actionsToApply = queued; queued = undefined
      actionsToApply.forEach(dispatch)
    },
    save() {
      const workspace = workspaceOf(state)
      const saved = sync.beginSave(JSON.stringify(workspace))
      client.request('app/workspace', { action: 'save', workspace }, (response) => { if (response.status === 'applied') saved() })
    }
  }
}

function addLocalWorkspace(app: ReturnType<typeof setup>): void {
  app.dispatch({ type: 'mechanism/add', preset: PRESETS[0], name: '내 그리퍼' })
  app.dispatch({ type: 'groups/add', groups: [{ board: 'board', channels: [0], rows: 1, cols: 1, mechanismId: 'mech1', link: 'left_finger' }] })
}

describe('application workspace synchronization through CoreClient', () => {
  it('requests initial state before commands, preserving local mechanisms and manual sensors through connect, record and profile updates', () => {
    const app = setup()
    expect(app.send.mock.calls[0][0].kind).toBe('app/state')
    expect(app.sync.hydrated).toBe(true)
    addLocalWorkspace(app)
    const local = app.workspace
    app.request('device/connect', { role: 'collector', device_key: 'board', port: 'COM5' })
    vi.advanceTimersByTime(4)
    expect(app.workspace).toEqual(local)
    expect(app.request('record/request', { action: 'start' }).status).toBe('applied')
    expect(app.workspace).toEqual(local)
    expect(app.request('profile/request', { action: 'save', profile: draftProfile([0]) }).status).toBe('applied')
    expect(app.workspace).toEqual(local)
    expect(app.sync.needsSave(JSON.stringify(app.workspace))).toBe(true)
    app.save()
    expect(app.request('app/workspace', { action: 'get' }).result).toEqual(local)
    expect(app.sync.needsSave(JSON.stringify(app.workspace))).toBe(false)
  })

  it('preserves edits queued before a delayed initial snapshot is reduced and then saves them', () => {
    const app = setup({ delayInitialState: true })
    expect(app.sync.hydrated).toBe(false)
    app.batch(() => { addLocalWorkspace(app); app.release() })
    expect(app.workspace.mechanisms[0].name).toBe('내 그리퍼')
    expect(app.workspace.groups[0]).toMatchObject({ board: 'board', mechanismId: 'mech1' })
    expect(app.sync.hydrated).toBe(true)
    expect(app.sync.needsSave(JSON.stringify(app.workspace))).toBe(true)
    app.save()
    expect(app.request('app/workspace', { action: 'get' }).result).toEqual(app.workspace)
  })

  it('keeps saved manual sensors through profile application, autosave and unapply', () => {
    const app = setup()
    app.request('device/connect', { role: 'collector', device_key: 'board', port: 'COM5' })
    vi.advanceTimersByTime(4)
    addLocalWorkspace(app); app.save()
    const manual = app.workspace
    const profile = draftProfile([0])
    expect(app.request('profile/request', { action: 'save', profile }).status).toBe('applied')
    expect(app.request('profile/request', { action: 'apply', profile_id: profile.id, version: profile.version, device_key: 'board', mechanism_id: 'mech1', gripper_id: null,
      mount: { link: 'left_finger', position: [0, 0, 0], rotation: [0, 0, 0] } }).status).toBe('applied')
    expect(app.state.groups.every((group) => group.product)).toBe(true)
    expect(app.workspace).toEqual(manual)
    app.save()
    expect(app.request('app/workspace', { action: 'get' }).result).toEqual(manual)
    expect(app.request('profile/request', { action: 'unapply', device_key: 'board' }).status).toBe('applied')
    expect(app.state.groups).toEqual(manual.groups)
  })

  it('hydrates a fresh GUI from an existing server workspace', () => {
    const configured = appReducer(initialState, { type: 'mechanism/add', preset: PRESETS[2], name: '저장한 로봇팔' })
    const workspace = workspaceOf(configured)
    const app = setup({ initialWorkspace: workspace })
    expect(app.workspace).toEqual(workspace)
    expect(app.sync.needsSave(JSON.stringify(app.workspace))).toBe(false)
  })

  it('keeps unsaved changes through a same-session reconnect and re-queries state once', () => {
    const app = setup()
    addLocalWorkspace(app); app.save()
    app.dispatch({ type: 'mechanism/rename', id: 'mech1', name: '저장 전 이름' })
    app.disconnect()
    app.dispatch({ type: 'groups/remove', id: 'S1' })
    const draft = app.workspace
    expect(app.sync.needsSave(JSON.stringify(draft))).toBe(false)
    app.reconnect()
    expect(app.workspace).toEqual(draft)
    expect(app.sync.needsSave(JSON.stringify(draft))).toBe(true)
    app.reconnect()
    expect(app.send.mock.calls.filter(([req]) => req.kind === 'app/state')).toHaveLength(2)
    app.save()
    expect(app.request('app/workspace', { action: 'get' }).result).toEqual(draft)
  })

  it('refreshes an unchanged workspace on reconnect rather than always keeping a stale GUI copy', () => {
    const app = setup()
    addLocalWorkspace(app); app.save(); app.disconnect()
    const remote = structuredClone(app.workspace)
    remote.mechanisms[0].name = '다른 창의 저장'
    app.core.send({ type: 'req', req_id: 'remote', session: app.core.session, kind: 'app/workspace', body: { action: 'save', workspace: remote } })
    app.reconnect()
    expect(app.workspace).toEqual(remote)
    expect(app.sync.needsSave(JSON.stringify(app.workspace))).toBe(false)
  })

  it('does not let older save completions replace the latest or reconnected baseline', () => {
    const sync = createWorkspaceSync('initial')
    sync.snapshot('initial')
    const first = sync.beginSave('first')
    const second = sync.beginSave('second')
    expect(sync.hasSaved('second')).toBe(false)
    expect(second()).toBe(true)
    expect(first()).toBe(false)
    expect(sync.needsSave('second')).toBe(false)
    expect(sync.hasSaved('second')).toBe(true)
    const disconnectedSave = sync.beginSave('before-disconnect')
    sync.disconnected()
    expect(sync.hasSaved('second')).toBe(false)
    sync.snapshot('remote')
    expect(disconnectedSave()).toBe(false)
    expect(sync.needsSave('remote')).toBe(false)
    expect(sync.hasSaved('remote')).toBe(true)
  })
})
