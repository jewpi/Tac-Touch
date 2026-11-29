import { useEffect, useState } from 'react'
import type { ApplicationClient } from '../../api/client'
import { emptyGripperHistory, receiveGripperControl, setGripperHistoryTransport } from './gripperCorrection'

export function useGripperHistory(client: ApplicationClient | null) {
  const [history, setHistory] = useState(emptyGripperHistory)
  useEffect(() => {
    const snapshot = client?.getState()
    const receivedAtMs = performance.now()
    setHistory((current) => {
      let history = setGripperHistoryTransport(current, snapshot?.connection ?? 'closed', snapshot?.session ?? '', receivedAtMs)
      if (snapshot?.connection === 'ready') {
        for (const message of snapshot.messages.values()) history = receiveGripperControl(history, message, receivedAtMs)
      }
      return history
    })
    return client?.subscribe((message) => {
      if (message.type === 'core') {
        const { connection, session } = client.getState()
        const receivedAtMs = performance.now()
        setHistory((current) => setGripperHistoryTransport(current, connection, session, receivedAtMs))
      } else if (message.type === 'msg' && message.topic === 'control/state') {
        const receivedAtMs = performance.now()
        setHistory((current) => receiveGripperControl(current, message, receivedAtMs))
      }
    })
  }, [client])
  return history
}
