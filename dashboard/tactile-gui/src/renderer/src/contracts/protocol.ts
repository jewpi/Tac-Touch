// Minimal event shape for the standalone monitoring example.
export type ConnectionState = 'open' | 'ready' | 'closed'
export interface ApplicationMessage {
  type: 'msg'
  topic: 'control/state'
  source: string
  session: string
  seq: number
  t_host_us: number
  payload: Record<string, unknown>
}
