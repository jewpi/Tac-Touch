import { execFile } from 'node:child_process'
import { isAbsolute, join } from 'node:path'

export type DesktopHelper = (stop: boolean) => Promise<string>
export interface ManagedEndpoint { path: string; token: string }

/** The launcher has exited, but its correlated cleanup result reported a failure. */
export class CleanupIncompleteError extends Error {
  constructor() {
    super('종료됐지만 기록 저장이나 장비 정리에 문제가 있었습니다')
    this.name = 'CleanupIncompleteError'
  }
}

export function desktopHelper(resourcesPath: string, demo: boolean): DesktopHelper {
  return (stop) => new Promise((resolve, reject) => {
    const env = { ...process.env }
    for (const key of ['PYTHONHOME', 'PYTHONPATH', 'TACTILE_CORE_URL', 'TACTILE_GUI_TOKEN']) delete env[key]
    execFile('/usr/bin/python3', ['-m', 'core.application.desktop', ...(stop ? ['--stop'] : []), ...(demo ? ['--demo'] : [])], {
      cwd: join(resourcesPath, 'pc'), env, encoding: 'utf8', timeout: stop ? 60000 : 20000, maxBuffer: 8192
    }, (error, stdout) => {
      if (stop && error?.code === 2 && !error.killed && !error.signal) reject(new CleanupIncompleteError())
      else if (error) reject(new Error(stop ? '작업 종료를 확인하지 못했습니다. 다시 시도하거나 취소하세요.' : '앱 백엔드를 시작하지 못했습니다. 로컬 실행 로그를 확인하세요.'))
      else resolve(stdout)
    })
  })
}

/** One controller per app: concurrent windows share startup, and shutdown fences late reconnects. */
export function createManagedCore(helper: DesktopHelper) {
  let bootstrap: Promise<ManagedEndpoint> | undefined
  let stopping: Promise<void> | undefined
  let stopped = false
  let cleanupError: CleanupIncompleteError | undefined
  const connection = (): Promise<ManagedEndpoint> => {
    if (stopping || stopped) return Promise.reject(new Error('작업을 종료하는 중입니다.'))
    bootstrap ??= helper(false).then((stdout) => {
      const endpoint = JSON.parse(stdout) as { path?: unknown; socket?: unknown; token?: unknown }
      const path = endpoint.socket ?? endpoint.path
      if (typeof path !== 'string' || !isAbsolute(path) || path.includes('\0') || Buffer.byteLength(path) > 107 ||
          typeof endpoint.token !== 'string' || !/^[A-Za-z0-9_-]{32,128}$/.test(endpoint.token)) {
        throw new Error('앱 백엔드 연결 정보를 확인할 수 없습니다. 실행 중인 이전 버전의 백엔드를 다시 시작하세요.')
      }
      return { path, token: endpoint.token }
    }).catch((error: unknown) => { bootstrap = undefined; throw error })
    return bootstrap
  }
  const stop = (): Promise<void> => {
    // Repeating stop cannot turn a known cleanup failure into a clean result.
    if (cleanupError) return Promise.reject(cleanupError)
    if (stopped) return Promise.resolve()
    stopping ??= (async () => {
      // An in-flight helper may still create the launcher. Stop only after it settles.
      await bootstrap?.catch(() => undefined)
      try {
        await helper(true) // 0: clean; 2: exited with incomplete cleanup; other failures: unconfirmed.
      } catch (error) {
        if (error instanceof CleanupIncompleteError) {
          cleanupError = error
          stopped = true
          bootstrap = undefined
        }
        throw error
      }
      stopped = true
      bootstrap = undefined
    })().finally(() => { stopping = undefined })
    return stopping
  }
  return { connection, stop, invalidate(endpoint: ManagedEndpoint) {
    const previous = bootstrap
    void previous?.then((cached) => { if (previous === bootstrap && cached === endpoint) bootstrap = undefined }).catch(() => {})
  }, get stopping() { return !!stopping || stopped } }
}
