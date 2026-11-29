/** Runtime credentials are read by Electron, never substituted into the renderer bundle. */
export function coreConnection(environment: Record<string, string | undefined>): { url?: string; token?: string } {
  const token = environment.TACTILE_GUI_TOKEN
  const address = environment.TACTILE_CORE_URL || (token ? 'ws://127.0.0.1:8765' : undefined)
  if (!address) return {}
  const url = new URL(address)
  if (url.protocol !== 'ws:' || !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) || url.username || url.password || url.search || url.hash)
    throw new Error('코어 연결은 자격정보가 포함되지 않은 로컬 WebSocket 주소여야 합니다')
  return { url: url.href, ...(token ? { token } : {}) }
}
