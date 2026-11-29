import { useSyncExternalStore } from 'react'
import { mcpClientLabel } from '../../../../shared/mcpClients'
import type { McpConnectionStatus } from '../../../../shared/mcpGui.mjs'
import { AI_ACTIVE_MS, lastMcpActivityAt, pruneMcpActivity, useMcpActivity, type McpActivity } from './mcpActivity'

/** Chip tone and word for each MCP connection status (MCP 연결 대화상자와 상단 바 MCP 상태). */
export const MCP_STATUS = {
  off: { tone: 'muted', text: '꺼짐' },
  starting: { tone: 'muted', text: '시작 중' },
  listening: { tone: 'ok', text: '로컬 수신 대기' },
  error: { tone: 'alert', text: '시작 실패' }
} as const

// One store for the whole renderer: the top bar status and the MCP 연결 dialog read the same value, and only one
// 2 s poll runs while anything is subscribed and the connection is on or starting.
let current: McpConnectionStatus | null = null
let version = 0
let reading = false
let timer: ReturnType<typeof setInterval> | undefined
const listeners = new Set<() => void>()

/** Store a status read from or returned by the main process. A poll that started earlier is then dropped. */
export function publishMcpConnection(next: McpConnectionStatus): void {
  current = next
  version++
  for (const listener of listeners) listener()
}

function read(): void {
  const desktop = window.desktop
  if (!desktop || reading) return
  reading = true
  const at = version
  void desktop.getMcpConnection()
    .then((result) => { if (at === version) publishMcpConnection(result) })
    .catch(() => {})
    .finally(() => { reading = false })
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  if (!timer) {
    read()
    timer = setInterval(() => { if (current?.enabled || current?.status === 'starting') read() }, 2000)
  }
  return () => {
    listeners.delete(listener)
    if (!listeners.size) {
      clearInterval(timer)
      timer = undefined
    }
  }
}

export const useMcpConnection = (): McpConnectionStatus | null => useSyncExternalStore(subscribe, () => current)

/** Elapsed time as 초 → 분 (from 60 s) → 시간 (from 60 min) → 일 (from 24 h) 전. */
export function agoText(ms: number): string {
  const s = Math.floor(Math.max(0, ms) / 1000)
  if (s < 60) return `${s}초 전`
  if (s < 3600) return `${Math.floor(s / 60)}분 전`
  if (s < 86400) return `${Math.floor(s / 3600)}시간 전`
  return `${Math.floor(s / 86400)}일 전`
}

/** 「n초 전」·「n분 전」 from an ISO time; 「요청 없음」 when there is none. */
export function sinceText(iso: string | undefined, now = Date.now()): string {
  const at = iso ? Date.parse(iso) : NaN
  return Number.isFinite(at) ? agoText(now - at) : '요청 없음'
}

type Tone = 'ok' | 'muted' | 'alert'

/**
 * What the top bar chip, its popover and the MCP 연결 dialog say about MCP, from one place. MCP keeps no open session
 * (each tool call is one HTTP request), so 「AI 연결됨」 means a request within AI_ACTIVE_MS. `word` is the state
 * word (요청 수행 중 > 요청 대기 중 > the server state); `chip` is the top bar chip (「MCP」 / 「Codex 연결됨」).
 */
export function mcpPresence(connection: McpConnectionStatus, activity: McpActivity, now: number): {
  aiConnected: boolean
  connected: boolean
  running: boolean
  clientLabel: string
  word: string
  chip: { tone: Tone; text: string }
} {
  const status = MCP_STATUS[connection.status]
  const listening = connection.status === 'listening'
  const running = activity.running.length > 0
  const aiConnected = listening && now - lastMcpActivityAt(connection.lastRequestAt, activity) < AI_ACTIVE_MS
  const connected = aiConnected || running
  const clientLabel = mcpClientLabel(connection.client)
  return {
    aiConnected,
    connected,
    running,
    clientLabel,
    word: running ? '요청 수행 중' : aiConnected ? '요청 대기 중' : status.text,
    chip: connected ? { tone: 'ok', text: `${clientLabel} 연결됨` } : { tone: status.tone, text: listening ? 'MCP' : `MCP ${status.text}` }
  }
}

// One 1 s clock for the renderer (AI 연결 expiry, 「n초 전」, timed-out commands), shared by the chip and the dialog.
let clock = Date.now()
let clockTimer: ReturnType<typeof setInterval> | undefined
const clockListeners = new Set<() => void>()
const clockNow = (): number => clock
const idle = (): (() => void) => () => {}

function subscribeClock(listener: () => void): () => void {
  clockListeners.add(listener)
  if (!clockTimer) {
    clock = Date.now()
    clockTimer = setInterval(() => {
      pruneMcpActivity()
      clock = Date.now()
      for (const each of clockListeners) each()
    }, 1000)
  }
  return () => {
    clockListeners.delete(listener)
    if (!clockListeners.size) {
      clearInterval(clockTimer)
      clockTimer = undefined
    }
  }
}

/** Connection, activity and presence with a clock that runs only while something changes with time or `keepTicking`. */
export function useMcpPresence(keepTicking = false): {
  connection: McpConnectionStatus | null
  activity: McpActivity
  now: number
  presence: ReturnType<typeof mcpPresence> | null
} {
  const connection = useMcpConnection()
  const activity = useMcpActivity()
  const ticking = keepTicking || activity.running.length > 0 || clock - lastMcpActivityAt(connection?.lastRequestAt, activity) < AI_ACTIVE_MS
  const now = useSyncExternalStore(ticking ? subscribeClock : idle, clockNow)
  return { connection, activity, now, presence: connection ? mcpPresence(connection, activity, now) : null }
}
