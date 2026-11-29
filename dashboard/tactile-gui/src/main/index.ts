import { app, BrowserWindow, dialog, ipcMain, Menu, nativeTheme, shell } from 'electron'
import { createHash } from 'node:crypto'
import { copyFile, cp, mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { readSavedFolder, removeFolder, saveFolder } from './saveFolder'
import { coreConnection } from './coreConnection'
import { createGuiMcpBridge } from './mcpGuiBridge'
import { installMcpConnectionSettings } from './mcpConnectionSettings'
import { createManagedCore, desktopHelper } from './managedCore'
import { connectAuthenticatedLocalCore } from './localCore'
import { createManagedGuiRelay } from './managedGuiRelay'
import { createQuitController } from './quitController'
import { createWindowFullscreen } from './windowFullscreen'
import { MAX_CORE_FRAME, type CoreConnection } from '../shared/coreTransport'
import type { GuiMcpPanel } from '../shared/mcpGui.mjs'
import { isMyFeedbackParts, type MyFeedbackPart } from '../shared/myFeedback'

// The app has its own 연결 | 차트 | 설정 menu; drop Electron's default File/Edit/View bar.
Menu.setApplicationMenu(null)

const applicationWindows = new Set<BrowserWindow>()
const fullscreenWindows = new WeakMap<BrowserWindow, ReturnType<typeof createWindowFullscreen>>()
const nativeDialogs = new WeakMap<BrowserWindow, GuiMcpPanel[]>()

async function trackNativeDialog<T>(win: BrowserWindow | undefined, id: string, title: string, show: () => Promise<T>): Promise<T> {
  if (!win) return show()
  const panel = { id, title, kind: 'native', dismissible: false, closeReason: 'native_dialog' } as const
  nativeDialogs.set(win, [panel, ...(nativeDialogs.get(win) ?? [])])
  try {
    return await show()
  } finally {
    nativeDialogs.set(win, (nativeDialogs.get(win) ?? []).filter((item) => item !== panel))
  }
}
const demo = process.argv.includes('--demo')
const external = process.argv.includes('--external-core')
const localMode = app.isPackaged && process.platform === 'linux' && !external
const managed = createManagedCore(desktopHelper(process.resourcesPath, demo))
const sockets = new Map<number, { id: string; connection?: ReturnType<typeof connectAuthenticatedLocalCore> }>()
const trustedWindow = (event: Electron.IpcMainInvokeEvent): BrowserWindow => {
  const win = BrowserWindow.fromWebContents(event.sender)
  if (!win || !applicationWindows.has(win) || event.senderFrame !== event.sender.mainFrame) throw new Error('지원하지 않는 연결 요청')
  return win
}
ipcMain.handle('set-window-fullscreen', (event, active: unknown, expiresAt?: unknown) => {
  const fullscreen = fullscreenWindows.get(trustedWindow(event))
  if (!fullscreen || typeof active !== 'boolean' ||
      (expiresAt !== undefined && (typeof expiresAt !== 'number' || !Number.isSafeInteger(expiresAt)))) {
    return { ok: false, reason: 'unavailable' }
  }
  return fullscreen(active, expiresAt)
})
const ownerWindow = (): BrowserWindow | undefined => [...applicationWindows].find((win) => !win.isDestroyed())
const showQuitMessage = (options: Electron.MessageBoxOptions): Promise<Electron.MessageBoxReturnValue> => {
  const win = ownerWindow()
  return trackNativeDialog(win, 'native_quit', options.title ?? '앱 닫기',
    () => win ? dialog.showMessageBox(win, options) : dialog.showMessageBox(options))
}
const quitting = createQuitController({
  choose: async () => {
    const result = await showQuitMessage({ type: 'question', title: '앱 닫기', message: '수집 작업을 어떻게 할까요?',
      detail: '수집 계속을 선택하면 앱 창을 닫아도 수집·기록·실행 중인 시나리오가 이어집니다. 작업 종료를 선택하면 작업을 정리한 뒤 앱을 닫습니다.',
      buttons: ['수집 계속', '작업 종료', '취소'], defaultId: 2, cancelId: 2, noLink: true })
    return result.response === 0 ? 'continue' : result.response === 1 ? 'stop' : 'cancel'
  },
  stop: () => managed.stop(),
  failed: async () => (await showQuitMessage({ type: 'error', title: '작업 종료 확인 실패',
    message: '백엔드가 종료되었는지 확인하지 못했습니다.', detail: '앱을 열어 둡니다. 다시 시도하거나 취소한 뒤 상태를 확인하세요.',
    buttons: ['다시 시도', '취소'], defaultId: 1, cancelId: 1, noLink: true })).response === 0,
  incomplete: async (error) => (await showQuitMessage({ type: 'warning', title: '작업 정리 확인 필요',
    message: error.message,
    detail: '백엔드 종료는 확인했습니다. 기록 파일의 저장 상태와 ROS 드라이버·장비 상태를 확인하세요. 장비 정지 여부는 현장 절차에 따라 별도로 확인해야 합니다.',
    buttons: ['창 닫기', '창 유지'], defaultId: 1, cancelId: 1, noLink: true })).response === 0,
  quit: () => app.quit()
})
const requestQuit = (): void => { void quitting.request().catch(() => dialog.showErrorBox('앱 종료 실패', '종료 선택창을 열지 못했습니다. 앱을 다시 닫아 시도하세요.')) }

ipcMain.handle('get-core-connection', (event): CoreConnection => {
  trustedWindow(event)
  if (demo && external) throw new Error('--demo와 --external-core는 함께 사용할 수 없습니다.')
  // Old launch wrappers may leave WS credentials in the environment. Packaged defaults ignore them.
  if (localMode) return { transport: 'local' }
  const supplied = coreConnection(process.env)
  if (app.isPackaged && process.platform === 'linux' && external && !supplied.url) throw new Error('외부 코어 연결 주소를 지정하세요.')
  return supplied
})
ipcMain.handle('core-local-open', async (event, id: unknown) => {
  const win = trustedWindow(event)
  if (!localMode || quitting.approved || typeof id !== 'string' || !/^[A-Za-z0-9-]{1,128}$/.test(id)) throw new Error('지원하지 않는 코어 연결 요청')
  const key = event.sender.id
  sockets.get(key)?.connection?.close()
  const entry = { id, connection: undefined as ReturnType<typeof connectAuthenticatedLocalCore> | undefined }
  sockets.set(key, entry)
  try {
    const endpoint = await managed.connection()
    if (sockets.get(key) !== entry || win.isDestroyed() || quitting.approved) return
    entry.connection = connectAuthenticatedLocalCore(endpoint.path, endpoint.token, id, (message) => {
      if (message.type === 'close' && sockets.get(key) === entry) managed.invalidate(endpoint)
      if (sockets.get(key) !== entry || win.isDestroyed() || event.sender.isDestroyed()) return
      try { event.sender.send('core-local-event', message) }
      catch { if (sockets.get(key) === entry) sockets.delete(key); entry.connection?.close() }
    })
  } catch {
    if (sockets.get(key) === entry) sockets.delete(key)
    throw new Error('로컬 백엔드 연결을 시작하지 못했습니다. 백엔드 상태를 확인하세요.')
  }
})
ipcMain.handle('core-local-send', (event, id: unknown, data: unknown) => {
  trustedWindow(event)
  const entry = sockets.get(event.sender.id)
  if (!entry || entry.id !== id || !entry.connection) throw new Error('코어 연결이 준비되지 않았습니다.')
  if (typeof data !== 'string' || Buffer.byteLength(data) > MAX_CORE_FRAME) throw new Error('잘못된 코어 요청입니다.')
  const kind: unknown = JSON.parse(data)?.kind
  if (typeof kind !== 'string' || kind === 'client/hello' || kind === 'desktop/request' ||
      kind.startsWith('gui/relay-') || kind.startsWith('mcp/')) throw new Error('지원하지 않는 코어 요청입니다.')
  entry.connection.send(data)
})
ipcMain.handle('core-local-close', (event, id: unknown) => {
  trustedWindow(event)
  const key = event.sender.id, entry = sockets.get(key)
  if (entry && entry.id === id) { sockets.delete(key); entry.connection?.close() }
})

// Mechanism 3D models (URDF + STL) checked in S15P31C105-36. Only these fixed files are read; the
// renderer names a model, never a path. The originals stay in Tactile-Touch-GUI's assets (with their
// NOTICE/LICENSE and source manifests); packaging copies them to resources/models.
const MODELS = {
  ag95: {
    dir: 'ag95',
    urdf: 'dh_robotics_ag95.urdf',
    meshDir: 'meshes/visual',
    meshes: ['base_link.STL', 'crank_Link.STL', 'rod_Link.STL', 'proximal_phalanx_Link.STL', 'distal_phalanx_Link.STL']
  },
  'orca-left': {
    dir: 'orca-v2-left',
    urdf: 'orcahand_left.urdf',
    meshDir: '',
    meshes: [
      'ForeArmStructure-Model.stl', 'I-AP-L.stl', 'I-FingerTipAssembly.stl', 'I-PP.stl', 'L-Carpals.stl', 'L-T-AP.stl', 'M-AP.stl',
      'M-FingerTipAssembly.stl', 'M-PP.stl', 'P-AP.stl', 'P-FingerTipAssembly.stl', 'P-PP.stl', 'T-DP.stl', 'T-PP.stl', 'T-TP-L.stl',
      'TopTower-Model.stl'
    ]
  },
  // Dobot Nova 2 arm (S15P31C105-221), from Dobot's official ROS 2 package; see its NOTICE.txt.
  nova2: {
    dir: 'nova2',
    urdf: 'nova2_robot.urdf',
    meshDir: 'meshes',
    meshes: ['base_link.STL', 'Link1.STL', 'Link2.STL', 'Link3.STL', 'Link4.STL', 'Link5.STL', 'Link6.STL']
  }
} as const

const modelRoot = (): string =>
  app.isPackaged ? join(process.resourcesPath, 'models') : join(__dirname, '../../../legacy2/Tactile-Touch-GUI/src/assets')

function presetModel(kind: unknown) {
  if (typeof kind !== 'string' || !Object.hasOwn(MODELS, kind)) throw new Error('Unknown model')
  const spec = MODELS[kind as keyof typeof MODELS]
  return { spec, dir: join(modelRoot(), spec.dir) }
}

// MY 기구 (URDF로 저장, S15P31C105-221): <userData>/my-mechanisms/<이름>/ holds robot.urdf, manifest.json and
// meshes/<model>/<file> copied from the built-in models above. Names are plain (letters, digits, -, _, +, Korean).
const MY_NAME = /^[\w+\-가-힣]{1,40}$/
const MY_MOUNT_JOINT = /^\w{1,122}_mount$/
const myRoot = (): string => join(app.getPath('userData'), 'my-mechanisms')
const myDir = (name: string): string => {
  if (!MY_NAME.test(name)) throw new Error('Invalid MY 기구 name')
  return join(myRoot(), name)
}
interface MyManifest {
  name: string
  createdAt: string
  parts: string[]
  meshes: string[]
  /** Name of the fixed joint added when this assembly was saved. The transform lives in the URDF. */
  mountJoint?: string
  /** Joint values (rad) when saved; URDF itself has no place for them. */
  pose?: Record<string, number>
  /** Sensor plates in the URDF, with what URDF cannot hold: array size, 센서 부착 placement, board channels. */
  sensors?: MySensor[]
  /** Portable joint names only. The workspace owns ROS source selection. */
  feedbackParts?: MyFeedbackPart[]
}

function savedFeedbackParts(value: unknown): MyFeedbackPart[] | undefined {
  if (value === undefined) return undefined
  return isMyFeedbackParts(value) ? value : []
}

interface MySensor {
  name: string
  /** Plate link in robot.urdf and the link it is fixed to. */
  link: string
  parent: string
  rows: number
  cols: number
  /** 센서 부착 placement in the parent link's frame: mm and XYZ Euler degrees. */
  position: [number, number, number]
  rotation: [number, number, number]
  /** Face of the parent link (±X/±Y/±Z) it was placed on. */
  face?: string
  /** Board key and channel ids it had when saved (the same board may not be connected later). */
  board: string | null
  channels: number[]
}

const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)
const triple = (v: unknown): v is [number, number, number] => Array.isArray(v) && v.length === 3 && v.every(finite)
/** The sensors of a save request, checked field by field (anything else is refused). */
function mySensors(value: unknown): MySensor[] {
  if (value === undefined) return []
  if (!Array.isArray(value)) throw new Error('Invalid MY 기구 sensors')
  return value.map((item: Partial<Record<keyof MySensor, unknown>>) => {
    const { name, link, parent, rows, cols, position, rotation, face, board, channels } = item ?? {}
    const size = (n: unknown): n is number => Number.isInteger(n) && (n as number) >= 1 && (n as number) <= 16
    if (typeof name !== 'string' || typeof link !== 'string' || typeof parent !== 'string' || !size(rows) || !size(cols) || !triple(position) || !triple(rotation))
      throw new Error('Invalid MY 기구 sensor')
    if (!(board === null || typeof board === 'string') || !Array.isArray(channels) || !channels.every((c) => Number.isInteger(c))) throw new Error('Invalid MY 기구 sensor')
    if (face !== undefined && !(typeof face === 'string' && /^[+-][XYZ]$/.test(face))) throw new Error('Invalid MY 기구 sensor')
    return { name, link, parent, rows, cols, position, rotation, ...(face === undefined ? {} : { face }), board, channels: channels as number[] }
  })
}

ipcMain.handle('save-my-mechanism', async (_event, request: unknown) => {
  const { name, urdf, parts, meshes, pose, sensors, mountJoint, feedbackParts, overwrite } = (request ?? {}) as {
    name?: unknown
    urdf?: unknown
    parts?: unknown
    meshes?: unknown
    pose?: unknown
    sensors?: unknown
    mountJoint?: unknown
    feedbackParts?: unknown
    overwrite?: unknown
  }
  if (typeof name !== 'string' || typeof urdf !== 'string' || !Array.isArray(parts) || !Array.isArray(meshes)) throw new Error('Invalid MY 기구')
  if (mountJoint !== undefined && (typeof mountJoint !== 'string' || !MY_MOUNT_JOINT.test(mountJoint))) throw new Error('Invalid MY 기구 mount joint')
  if (feedbackParts !== undefined && !isMyFeedbackParts(feedbackParts)) throw new Error('Invalid MY 기구 ROS feedback parts')
  const dir = myDir(name)
  // Only files of the built-in models are copied, each to meshes/<model>/<file>.
  const copies = meshes.map((m: { path?: unknown; model?: unknown; file?: unknown }) => {
    const spec = typeof m.model === 'string' && Object.hasOwn(MODELS, m.model) ? MODELS[m.model as keyof typeof MODELS] : null
    const file = typeof m.file === 'string' && spec && (spec.meshes as readonly string[]).includes(m.file) ? m.file : null
    if (!spec || !file || m.path !== `meshes/${m.model as string}/${file}`) throw new Error('Invalid MY 기구 mesh')
    return { from: join(modelRoot(), spec.dir, spec.meshDir, file), rel: m.path as string }
  })
  const models = [...new Set(meshes.map((m: { model?: unknown }) => m.model as keyof typeof MODELS))]
  const joints = Object.entries(pose && typeof pose === 'object' ? (pose as Record<string, unknown>) : {}).filter(
    (entry): entry is [string, number] => typeof entry[1] === 'number' && Number.isFinite(entry[1])
  )
  const manifest: MyManifest = {
    name,
    createdAt: new Date().toISOString(),
    parts: parts.map(String),
    meshes: copies.map((c) => c.rel),
    ...(mountJoint !== undefined ? { mountJoint } : {}),
    ...(feedbackParts !== undefined ? { feedbackParts } : {}),
    pose: Object.fromEntries(joints),
    sensors: mySensors(sensors)
  }

  // The whole set (meshes, licenses, URDF, manifest) is built in this save's own staging folder, then swapped in.
  // An existing MY 기구 is replaced only when the user confirmed it (the renderer asks on MY_EXISTS).
  await saveFolder(dir, overwrite === true, async (staging) => {
    for (const c of copies) {
      await mkdir(join(staging, c.rel, '..'), { recursive: true })
      await copyFile(c.from, join(staging, c.rel))
    }
    // Each model's notices (LICENSE, NOTICE, source manifest …: every file of its folder but the URDF) go to
    // licenses/<model>/, so an exported copy keeps them.
    for (const model of models) {
      const spec = MODELS[model]
      const from = join(modelRoot(), spec.dir)
      for (const entry of await readdir(from, { withFileTypes: true })) {
        if (!entry.isFile() || entry.name === spec.urdf || (spec.meshes as readonly string[]).includes(entry.name)) continue
        await mkdir(join(staging, 'licenses', model), { recursive: true })
        await copyFile(join(from, entry.name), join(staging, 'licenses', model, entry.name))
      }
    }
    await writeFile(join(staging, 'robot.urdf'), urdf, 'utf8')
    await writeFile(join(staging, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8')
  })
  return name
})

ipcMain.handle('list-my-mechanisms', async () => {
  const names = await readdir(myRoot()).catch(() => [] as string[])
  const list = await Promise.all(
    names.filter((n) => MY_NAME.test(n)).map(async (n) => JSON.parse(await readFile(join(myDir(n), 'manifest.json'), 'utf8').catch(() => 'null')) as MyManifest | null)
  )
  return list.filter((m): m is MyManifest => Boolean(m)).map(({ name, createdAt, parts }) => ({ name, createdAt, parts }))
})

function checkMyMechanismWindow(event: Electron.IpcMainInvokeEvent): void {
  const win = BrowserWindow.fromWebContents(event.sender)
  if (!win || !applicationWindows.has(win) || event.senderFrame !== event.sender.mainFrame) throw new Error('지원하지 않는 MY 기구 요청')
}

async function readMyMechanism(dir: string, name: string): Promise<{ manifest: MyManifest; urdf: string; revision: string }> {
  const [raw, urdf] = await Promise.all([
    readFile(join(dir, 'manifest.json'), 'utf8'),
    readFile(join(dir, 'robot.urdf'), 'utf8')
  ]).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') throw new Error('MY_NOT_FOUND: 저장된 MY 기구를 찾을 수 없습니다')
    throw new Error('MY 기구 파일을 읽지 못했습니다')
  })
  const manifest = JSON.parse(raw) as MyManifest | null
  if (!manifest || typeof manifest.name !== 'string' || manifest.name.toLowerCase() !== name.toLowerCase() ||
      typeof manifest.createdAt !== 'string' || !Array.isArray(manifest.parts) || !manifest.parts.every((part) => typeof part === 'string') ||
      (manifest.mountJoint !== undefined && (typeof manifest.mountJoint !== 'string' || !MY_MOUNT_JOINT.test(manifest.mountJoint)))) {
    throw new Error('Invalid saved MY 기구 manifest')
  }
  return { manifest, urdf, revision: createHash('sha256').update(raw).update('\0').update(urdf).digest('hex') }
}

ipcMain.handle('read-my-mechanism-details', async (event, name: unknown) => {
  checkMyMechanismWindow(event)
  if (typeof name !== 'string') throw new Error('Invalid MY 기구 name')
  const dir = myDir(name)
  return readSavedFolder(dir, async () => {
    const { manifest, urdf, revision } = await readMyMechanism(dir, name)
    const { name: savedName, createdAt, parts, mountJoint, pose, sensors, feedbackParts } = manifest
    return { name: savedName, createdAt, parts, mountJoint, urdf, revision, pose, sensors, feedbackParts: savedFeedbackParts(feedbackParts) }
  })
})

ipcMain.handle('save-edited-my-mechanism', async (event, request: unknown) => {
  checkMyMechanismWindow(event)
  const { sourceName, name, sourceRevision, urdf, mountJoint, replaceOriginal } = (request ?? {}) as Record<string, unknown>
  if (typeof sourceName !== 'string' || typeof name !== 'string' || typeof sourceRevision !== 'string' || !/^[a-f0-9]{64}$/.test(sourceRevision) ||
      typeof urdf !== 'string' || typeof mountJoint !== 'string' || !MY_MOUNT_JOINT.test(mountJoint)) {
    throw new Error('Invalid MY 기구 edit')
  }
  const source = myDir(sourceName)
  const target = myDir(name)
  const replaces = source.toLowerCase() === target.toLowerCase()
  if (replaces !== (replaceOriginal === true) || (replaces && sourceName !== name)) {
    throw new Error('MY_EXISTS: 원본 이름을 그대로 지정하고 원본 교체를 요청해야 합니다')
  }

  await saveFolder(target, replaces, async (staging) => {
    const copy = async (): Promise<void> => {
      const { manifest, revision } = await readMyMechanism(source, sourceName)
      if (revision !== sourceRevision) throw new Error('MY_CHANGED: 원본 MY 기구가 변경되었습니다')
      if (manifest.mountJoint !== undefined && manifest.mountJoint !== mountJoint) throw new Error('Invalid MY 기구 mount joint')
      if (!Array.isArray(manifest.meshes) || !manifest.meshes.every((path) => typeof path === 'string' && /^meshes\/[\w-]+\/[\w.-]+$/.test(path))) {
        throw new Error('Invalid MY 기구 mesh')
      }
      for (const path of manifest.meshes) {
        await mkdir(join(staging, path, '..'), { recursive: true })
        await copyFile(join(source, path), join(staging, path))
      }
      const licenses = await readdir(join(source, 'licenses'), { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return []
        throw error
      })
      for (const model of licenses.filter((entry) => entry.isDirectory())) {
        const from = join(source, 'licenses', model.name)
        const to = join(staging, 'licenses', model.name)
        await mkdir(to, { recursive: true })
        for (const notice of await readdir(from, { withFileTypes: true })) {
          if (notice.isFile()) await copyFile(join(from, notice.name), join(to, notice.name))
        }
      }
      await writeFile(join(staging, 'robot.urdf'), urdf, 'utf8')
      const updated = { ...manifest, name, mountJoint, createdAt: replaces ? manifest.createdAt : new Date().toISOString() }
      await writeFile(join(staging, 'manifest.json'), JSON.stringify(updated, null, 2), 'utf8')
    }
    // The destination lock also protects the source when replacing it in place.
    if (replaces) await copy()
    else await readSavedFolder(source, copy)
  })
  return name
})

// 내보내기: the saved folder (URDF, manifest, meshes and licenses) copied into a folder the user picks.
ipcMain.handle('export-my-mechanism', async (event, name: unknown) => {
  if (typeof name !== 'string') throw new Error('Invalid MY 기구 name')
  const from = myDir(name)
  const win = BrowserWindow.fromWebContents(event.sender)
  const options = { title: 'MY 기구 내보내기', defaultPath: join(app.getPath('documents'), name), buttonLabel: '내보내기' }
  const { canceled, filePath } = await trackNativeDialog(win ?? undefined, 'native_export_my_mechanism', options.title,
    () => win ? dialog.showSaveDialog(win, options) : dialog.showSaveDialog(options))
  if (canceled || !filePath) return null
  await cp(from, filePath, { recursive: true })
  return filePath
})

// 삭제: the saved folder removed for good. The renderer asks first and offers it only while no mechanism uses it;
// while the same name is being saved it is refused (MY_BUSY), as saves are.
ipcMain.handle('delete-my-mechanism', async (_event, name: unknown) => {
  if (typeof name !== 'string') throw new Error('Invalid MY 기구 name')
  await removeFolder(myDir(name))
  return name
})

ipcMain.handle('read-preset-urdf', (_event, kind: unknown) => {
  const { spec, dir } = presetModel(kind)
  return readFile(join(dir, spec.urdf), 'utf8')
})

ipcMain.handle('read-model', async (_event, kind: unknown) => {
  if (typeof kind === 'string' && kind.startsWith('my:')) {
    const dir = myDir(kind.slice(3))
    return readSavedFolder(dir, async () => {
      const manifest = JSON.parse(await readFile(join(dir, 'manifest.json'), 'utf8')) as MyManifest
      const [urdf, ...buffers] = await Promise.all([
        readFile(join(dir, 'robot.urdf'), 'utf8'),
        ...manifest.meshes.map((path) => {
          if (!/^meshes\/[\w-]+\/[\w.-]+$/.test(path)) throw new Error('Invalid MY 기구 mesh')
          return readFile(join(dir, path))
        })
      ])
      return {
        urdf, meshes: Object.fromEntries(manifest.meshes.map((path, i) => [path, buffers[i]])),
        pose: manifest.pose ?? {}, sensors: manifest.sensors ?? [], feedbackParts: savedFeedbackParts(manifest.feedbackParts)
      }
    })
  }
  const { spec, dir } = presetModel(kind)
  const [urdf, ...buffers] = await Promise.all([
    readFile(join(dir, spec.urdf), 'utf8'),
    ...spec.meshes.map((name) => readFile(join(dir, spec.meshDir, name)))
  ])
  return { urdf, meshes: Object.fromEntries(spec.meshes.map((name, i) => [name, buffers[i]])) }
})

// 기록 저장·불러오기 (데이터 형식 5절 folder): the user picks the folder in a dialog; only session.json and
// sensor_<장치 키>.csv are written or read there.
const RECORD_FILE = /^(session\.json|events\.jsonl|sensor_[A-Za-z0-9_-]{1,64}\.csv)$/
const RECORD_LIMIT = 256 * 1024 * 1024 // bytes read for one on-screen replay

function checkRecordingDeadline(expiresAt: unknown): void {
  if (expiresAt === undefined) return
  if (typeof expiresAt !== 'number' || !Number.isSafeInteger(expiresAt) || expiresAt <= Date.now()) {
    throw new Error('MCP 기록 요청 시간이 초과되었습니다. 다시 요청하세요.')
  }
}

ipcMain.handle('save-recording', async (event, name: unknown, files: unknown, expiresAt: unknown) => {
  const win = trustedWindow(event)
  checkRecordingDeadline(expiresAt)
  if (typeof name !== 'string' || !/^[\w-]+$/.test(name) || !files || typeof files !== 'object') throw new Error('Invalid recording')
  const entries = Object.entries(files as Record<string, unknown>)
  if (!entries.every(([file, text]) => RECORD_FILE.test(file) && typeof text === 'string')) throw new Error('Invalid recording file')
  // Windows folders ignore case, so sensor_A.csv and sensor_a.csv would overwrite each other.
  if (new Set(entries.map(([file]) => file.toLowerCase())).size !== entries.length) throw new Error('장치 키가 대소문자만 달라 같은 CSV 파일 이름이 됩니다')
  const options = { title: 'CSV 기록 저장', defaultPath: join(app.getPath('documents'), name), buttonLabel: '저장' }
  const { canceled, filePath } = await trackNativeDialog(win, 'native_save_recording', options.title, () => dialog.showSaveDialog(win, options))
  if (canceled || !filePath) return null
  checkRecordingDeadline(expiresAt)
  await mkdir(filePath, { recursive: true })
  await Promise.all(entries.map(([file, text]) => writeFile(join(filePath, file), text as string, 'utf8')))
  return filePath
})

// 기록 열기, in a dialog that starts in the backend's recording folder (or 문서, where 저장 writes CSV folders). 'file'
// (하단 기록 바): a file of a recording folder (session.json · events.jsonl, or a CSV folder's sensor_<키>.csv) brings that
// folder's record files; any other .json is returned as export.json (a recording saved with 저장). 'folder' (기록 창): a
// recording folder itself. 'csv' (MCP CSV 가져오기): like 'file' but only sensor CSVs are offered. The renderer checks the
// contents. expiresAt bounds an MCP request.
ipcMain.handle('load-recording', async (event, defaultPath: unknown, pick: unknown, expiresAt: unknown) => {
  const win = trustedWindow(event)
  checkRecordingDeadline(expiresAt)
  const folder = pick === 'folder'
  const csv = pick === 'csv'
  const options = {
    title: folder ? '기록 폴더 불러오기' : csv ? 'CSV 기록 가져오기' : '기록 파일 열기',
    // Folder pickers grey the files out, which reads as "cannot select"; only 기록 창 asks for a folder.
    properties: [folder ? ('openDirectory' as const) : ('openFile' as const)],
    ...(folder ? {} : {
      filters: [csv
        ? { name: 'CSV 기록 (sensor_*.csv)', extensions: ['csv'] }
        : { name: '기록 (session.json · events.jsonl · sensor_*.csv · 내보낸 .json)', extensions: ['json', 'jsonl', 'csv'] }]
    }),
    // Start in a known folder instead of GTK's 'Recent'.
    defaultPath: typeof defaultPath === 'string' && isAbsolute(defaultPath) ? defaultPath : app.getPath('documents')
  }
  const { canceled, filePaths } = await trackNativeDialog(win, 'native_load_recording', options.title, () => dialog.showOpenDialog(win, options))
  const file = filePaths[0]
  if (canceled || !file) return null
  checkRecordingDeadline(expiresAt)
  const dir = folder ? file : dirname(file)
  const names = folder || RECORD_FILE.test(basename(file)) ? (await readdir(dir)).filter((name) => RECORD_FILE.test(name)) : []
  const picked = names.includes('session.json') ? names : []
  if ((folder || csv) && !picked.length) throw new Error('기록 폴더가 아닙니다. session.json이 있는 폴더를 고르세요')
  const sizes = await Promise.all((picked.length ? picked.map((name) => join(dir, name)) : [file]).map(async (path) => (await stat(path)).size))
  if (sizes.reduce((sum, size) => sum + size, 0) > RECORD_LIMIT) throw new Error('기록 파일이 너무 커서 화면에서 재생할 수 없습니다')
  if (!picked.length) return { 'export.json': await readFile(file, 'utf8') }
  return Object.fromEntries(await Promise.all(picked.map(async (name) => [name, await readFile(join(dir, name), 'utf8')])))
})

// 설정 › 기록 › 폴더 열기: the core's recording folder in the file manager. Only an existing directory is opened, as
// shell.openPath would run a file. Resolves to '' on success or a reason to show.
ipcMain.handle('open-folder', async (event, path: unknown) => {
  trustedWindow(event)
  if (typeof path !== 'string' || !isAbsolute(path)) throw new Error('Invalid folder')
  const info = await stat(path).catch(() => null)
  if (!info) return '아직 기록이 없어 폴더가 만들어지지 않았습니다'
  if (!info.isDirectory()) return '폴더가 아닙니다'
  return shell.openPath(path)
})

// 라이트·다크 모드 from the renderer: only the two known values reach nativeTheme (title bar, window chrome).
ipcMain.on('set-theme', (_event, theme: unknown) => {
  if (theme === 'light' || theme === 'dark') nativeTheme.themeSource = theme
})

// Window size follows the wireframe canvas (1560×940).
ipcMain.handle('choose-ros-workspace', async (event) => {
  const win = BrowserWindow.fromWebContents(event.sender)
  if (!win || !applicationWindows.has(win) || event.senderFrame !== event.sender.mainFrame) throw new Error('지원하지 않는 폴더 선택 요청')
  const title = 'ROS 작업공간 선택'
  const result = await trackNativeDialog(win, 'native_ros_workspace', title, () => dialog.showOpenDialog(win, { title, properties: ['openDirectory'] }))
  return result.canceled ? null : (result.filePaths[0] ?? null)
})

function createWindow(mcpBridge: ReturnType<typeof createGuiMcpBridge>): void {
  const win = new BrowserWindow({
    width: 1560,
    height: 940,
    // Any size from here up: a narrow window folds the ribbon's groups (◀ ▶ past that), a short one scrolls (.app min-height).
    minWidth: 420,
    minHeight: 480,
    title: 'Tactile-Touch-GUI',
    // Before the renderer applies its saved theme, paint the OS theme's frame color (light --bg / dark --chrome).
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#171717' : '#ffffff',
    // TR logo for the taskbar/title bar (legacy app icon); packaged builds carry it in app.asar via build.files.
    webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false, preload: join(__dirname, '../preload/index.js') }
  })

  mcpBridge.registerWindow(win)
  applicationWindows.add(win)
  fullscreenWindows.set(win, createWindowFullscreen(win, (state) => {
    if (!win.isDestroyed() && !win.webContents.isDestroyed()) win.webContents.send('window-fullscreen-changed', state)
  }))
  const contentsId = win.webContents.id
  win.on('close', (event) => { if (localMode && !quitting.approved) { event.preventDefault(); requestQuit() } })
  win.on('closed', () => {
    applicationWindows.delete(win)
    sockets.get(contentsId)?.connection?.close()
    sockets.delete(contentsId)
  })
  win.webContents.on('did-start-navigation', (_event, _url, _inPlace, isMainFrame) => {
    if (isMainFrame) { sockets.get(contentsId)?.connection?.close(); sockets.delete(contentsId) }
  })
  win.webContents.on('will-navigate', (event) => event.preventDefault())
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  const devUrl = process.env['ELECTRON_RENDERER_URL']
  if (!app.isPackaged && devUrl) void win.loadURL(devUrl)
  else void win.loadFile(join(__dirname, '../renderer/index.html'))
}

void app.whenReady().then(() => {
  const mcpBridge = createGuiMcpBridge(applicationWindows, (win) => nativeDialogs.get(win) ?? [])
  const relay = localMode ? createManagedGuiRelay(managed.connection, mcpBridge.dispatchLocal, managed.invalidate) : undefined
  const mcpSettings = installMcpConnectionSettings(applicationWindows, mcpBridge, relay)
  app.once('before-quit', () => { void mcpSettings.shutdown() })
  createWindow(mcpBridge)
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow(mcpBridge)
  })
  void mcpSettings.initialize()
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})
app.on('before-quit', (event) => {
  if (localMode && !quitting.approved) { event.preventDefault(); requestQuit() }
})
