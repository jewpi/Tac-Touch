import { join } from 'node:path'
import { app, BrowserWindow, ipcMain } from 'electron'
import { SerialPort, ReadlineParser } from 'serialport'
import { MOCK_DEVICE_LABEL, parseLine } from '@shared/protocol'
import { FINGERS } from '@shared/sensorLayout'
import type { ConnectRequest, DeviceMessage, PortInfo, SensorId } from '@shared/types'
import { MockDevice } from './mockDevice'

/** 화면으로 묶어 보내는 간격 (약 60 fps) */
const BATCH_MS = 16
/** 화면이 멈춰 있을 때 쌓아둘 최대 메시지 수 */
const MAX_PENDING = 5000

let win: BrowserWindow | null = null

// ---------- 화면으로 보내기 ----------
let pending: DeviceMessage[] = []
setInterval(() => {
  if (!pending.length || !win || win.isDestroyed()) return
  win.webContents.send('device:batch', pending)
  pending = []
}, BATCH_MS)
function push(msg: DeviceMessage): void {
  pending.push(msg)
  if (pending.length > MAX_PENDING) pending.splice(0, pending.length - MAX_PENDING)
}
function onLine(sensor: SensorId, line: string): void {
  const msg = parseLine(sensor, line)
  if (msg) push(msg)
}

// ---------- 장비 연결 ----------
let mock: MockDevice | null = null
const ports = new Map<SensorId, SerialPort>()

async function disconnectAll(): Promise<void> {
  mock?.stop()
  mock = null
  await Promise.all(
    [...ports.entries()].map(
      ([s, p]) =>
        new Promise<void>((res) => {
          if (!p.isOpen) return res()
          p.close(() => {
            push({ type: 'link', sensor: s, connected: false, label: p.path })
            res()
          })
        })
    )
  )
  ports.clear()
}

async function connect(req: ConnectRequest): Promise<{ ok: boolean; error?: string }> {
  await disconnectAll()
  if (req.mode === 'mock') {
    mock = new MockDevice(onLine)
    mock.start()
    for (const f of FINGERS) push({ type: 'link', sensor: f.sensor, connected: true, label: MOCK_DEVICE_LABEL })
    return { ok: true }
  }
  const errors: string[] = []
  for (const s of FINGERS.map((f) => f.sensor)) {
    const path = req.ports[s]
    if (!path) continue
    try {
      const port = new SerialPort({ path, baudRate: req.baudRate, autoOpen: false })
      await new Promise<void>((res, rej) => port.open((e) => (e ? rej(e) : res())))
      const parser = port.pipe(new ReadlineParser({ delimiter: '\n' }))
      parser.on('data', (line: string) => onLine(s, line))
      port.on('close', () => push({ type: 'link', sensor: s, connected: false, label: path }))
      port.on('error', (e) => push({ type: 'info', sensor: s, text: '시리얼 오류: ' + e.message }))
      ports.set(s, port)
      push({ type: 'link', sensor: s, connected: true, label: path })
    } catch (e) {
      errors.push(`${path}: ${(e as Error).message}`)
    }
  }
  return errors.length ? { ok: ports.size > 0, error: errors.join(' / ') } : { ok: true }
}

ipcMain.handle('ports:list', async (): Promise<PortInfo[]> => {
  const list = await SerialPort.list()
  return list.map((p) => ({ path: p.path, manufacturer: p.manufacturer }))
})
ipcMain.handle('device:connect', (_e, req: ConnectRequest) => connect(req))
ipcMain.handle('device:disconnect', () => disconnectAll())
ipcMain.handle('device:send', (_e, line: string) => {
  if (mock) mock.write(line)
  for (const p of ports.values()) if (p.isOpen) p.write(line)
})

// ---------- 창 ----------
function createWindow(): void {
  win = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1100,
    minHeight: 680,
    title: 'Tactile Monitor',
    backgroundColor: '#e9ecf0',
    autoHideMenuBar: true,
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      sandbox: false,
      // 다른 창에 가려져도 판정·이벤트 갱신을 늦추지 않는다
      backgroundThrottling: false
    }
  })
  // 화면 쪽 경고·오류를 터미널에도 출력
  win.webContents.on('console-message', (_e, level, message) => {
    if (level >= 2) console.log('[renderer]', message)
  })
  if (process.env['ELECTRON_RENDERER_URL']) win.loadURL(process.env['ELECTRON_RENDERER_URL'])
  else win.loadFile(join(__dirname, '../renderer/index.html'))
}

app.whenReady().then(createWindow)
app.on('window-all-closed', async () => {
  await disconnectAll()
  app.quit()
})
