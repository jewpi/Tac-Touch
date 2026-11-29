import { expect, it } from 'vitest'
import type { McpConnectionStatus } from '../../../../shared/mcpGui.mjs'
import type { McpActivity } from './mcpActivity'
import { mcpPresence, sinceText } from './useMcpConnection'

it('마지막 요청 시각을 상대 시간으로 보인다', () => {
  const now = Date.parse('2026-11-12T10:00:00Z')
  expect(sinceText(undefined, now)).toBe('요청 없음')
  expect(sinceText('not-a-date', now)).toBe('요청 없음')
  expect(sinceText('2026-11-12T09:59:30Z', now)).toBe('30초 전')
  expect(sinceText('2026-11-12T09:57:00Z', now)).toBe('3분 전')
  expect(sinceText('2026-11-12T07:00:00Z', now)).toBe('3시간 전')
  expect(sinceText('2026-11-10T10:00:00Z', now)).toBe('2일 전')
})

it('MCP 상태 단어·상단 칩을 한 규칙으로 정한다', () => {
  const now = Date.parse('2026-11-12T10:00:00Z')
  const connection = { status: 'listening', client: 'codex-mcp-client' } as McpConnectionStatus
  const idle: McpActivity = { running: [], recent: [] }
  expect(mcpPresence(connection, idle, now)).toMatchObject({ connected: false, word: '로컬 수신 대기', chip: { tone: 'ok', text: 'MCP' } })

  const waiting = mcpPresence({ ...connection, lastRequestAt: '2026-11-12T09:59:30Z' }, idle, now)
  expect(waiting).toMatchObject({ aiConnected: true, running: false, word: '요청 대기 중' })
  expect(waiting.chip.text).toMatch(/ 연결됨$/)
  expect(mcpPresence({ ...connection, lastRequestAt: '2026-11-12T09:58:59Z' }, idle, now).aiConnected).toBe(false)

  const busy: McpActivity = { running: [{ id: 1, kind: 'get_gui_context', target: '', startedAt: now - 120_000, expiresAt: now + 1000 }], recent: [] }
  expect(mcpPresence({ ...connection, client: undefined }, busy, now)).toMatchObject({ connected: true, word: '요청 수행 중', chip: { tone: 'ok', text: 'AI 연결됨' } })
  expect(mcpPresence({ status: 'error' } as McpConnectionStatus, idle, now)).toMatchObject({ word: '시작 실패', chip: { tone: 'alert', text: 'MCP 시작 실패' } })
})
