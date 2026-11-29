import { useCallback, useEffect, useRef, useState } from 'react'
import { createApplicationClient, type ApplicationCall, type ApplicationClient, type ApplicationState } from '../api/client'
import { subscribeApplication, type ApplicationHandlers } from './applicationEvents'
export type { ApplicationHandlers } from './applicationEvents'
import { createMockCore } from '../core/mockCore'
import { createWsCore } from '../core/wsCore'
import { createLocalCore } from '../core/localCore'

const EMPTY_STATE: ApplicationState = { connection: 'closed', session: '', messages: new Map(), pending: 0, lastRequest: null }

/** App composition hook; views receive feature state and typed commands rather than a socket. */
export function useApplication(handlers: ApplicationHandlers = {}): {
  client: ApplicationClient | null
  call: ApplicationCall
  state: ApplicationState
} {
  const handlersRef = useRef(handlers)
  handlersRef.current = handlers
  const clientRef = useRef<ApplicationClient | null>(null)
  const [client, setClient] = useState<ApplicationClient | null>(null)
  const [state, setState] = useState<ApplicationState>(EMPTY_STATE)

  useEffect(() => {
    let cancelled = false
    let application: ApplicationClient | undefined
    let cleanup = (): void => {}
    const connect = async (): Promise<void> => {
      const runtime = await window.desktop?.getCoreConnection?.() ?? {}
      if (cancelled) return
      const url = runtime.url ?? import.meta.env.RENDERER_VITE_CORE_URL
      if (runtime.transport === 'local' && !window.desktop?.localCore) throw new Error('로컬 코어 연결 기능을 사용할 수 없습니다')
      application = createApplicationClient(runtime.transport === 'local' ? createLocalCore(window.desktop!.localCore!)
        : url ? createWsCore(url, WebSocket, { token: runtime.token }) : createMockCore({ stepMs: 0 }))
      const active = application
      clientRef.current = active
      setClient(active)
      const offMessages = subscribeApplication(active, () => handlersRef.current)
      const offState = active.subscribeState(() => setState(active.getState()))
      setState(active.getState())
      cleanup = () => { offMessages(); offState(); active.dispose() }
    }
    void connect().catch(() => {
      if (!cancelled) setState({ ...EMPTY_STATE, connectionDetail: '코어 연결 설정을 읽지 못했습니다' })
    })
    return () => {
      cancelled = true
      cleanup()
      if (clientRef.current === application) clientRef.current = null
    }
  }, [])

  const call = useCallback<ApplicationCall>((kind, body, onResult) => {
    const application = clientRef.current
    if (application) application.request(kind, body, onResult)
    else onResult?.({ type: 'res', req_id: crypto.randomUUID(), session: '', status: 'rejected', detail: '앱 연결 준비 중' })
  }, [])

  return { client, call, state }
}
