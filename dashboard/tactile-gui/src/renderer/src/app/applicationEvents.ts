import type { ApplicationClient } from '../api/client'
import { isSensorMessage, type ApplicationMessage, type ConnectionState, type CoreMsg } from '../contracts/protocol'

export interface ApplicationHandlers {
  onSensorMessage?: (message: CoreMsg, mock: boolean) => void
  onMessage?: (message: ApplicationMessage) => void
  onConnectionChange?: (connection: ConnectionState, session?: string) => void
  onSessionChange?: (session: string) => void
}

/** Subscribe before querying: an in-process CoreClient may publish its snapshot synchronously. */
export function subscribeApplication(application: ApplicationClient, handlers: () => ApplicationHandlers): () => void {
  let previousSession = ''
  let previousConnection: ConnectionState = 'closed'
  return application.subscribe((message) => {
    if (message.type === 'core') {
      const sessionChanged = message.state === 'ready' && !!message.session && message.session !== previousSession
      const becameReady = message.state === 'ready' && (previousConnection !== 'ready' || sessionChanged)
      previousConnection = message.state
      handlers().onConnectionChange?.(message.state, message.session)
      if (sessionChanged) {
        previousSession = message.session!
        handlers().onSessionChange?.(previousSession)
      }
      // The mock has no gateway subscription handshake; this request starts the same state flow
      // used after reconnect, before device/profile/recording commands can publish their first state.
      if (becameReady) application.request('app/state', {})
    } else if (message.type === 'msg') {
      if (isSensorMessage(message)) handlers().onSensorMessage?.(message, application.mock)
      handlers().onMessage?.(message)
    }
  }, true)
}
