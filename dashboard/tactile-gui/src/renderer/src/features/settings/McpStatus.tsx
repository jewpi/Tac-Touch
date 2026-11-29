import { useEffect, useId, useRef, useState, type ReactElement } from 'react'
import { McpPlugIcon } from '../../icons'
import { StateChip } from '../../shared/ui/Dialog'
import { ErrorText } from '../../shared/ui/status'
import { GuiPanel } from '../../shared/ui/guiPanels'
import { commandName, type McpFinished } from './mcpActivity'
import { agoText, MCP_STATUS, mcpPresence, publishMcpConnection, sinceText, useMcpPresence } from './useMcpConnection'

export const seconds = (ms: number): string => `${Math.max(0, Math.round(ms / 100) / 10)}초`
export const finishedChip = (item: McpFinished): { tone: 'ok' | 'alert' | 'muted'; text: string } =>
  item.ok ? { tone: 'ok', text: '성공' } : item.code === 'TIMEOUT' ? { tone: 'muted', text: '시간 초과' } : { tone: 'alert', text: '실패' }
/** Hover text of a finished request: when, how long, and the error code. */
export const finishedTitle = (item: McpFinished, now: number): string =>
  `${agoText(now - item.endedAt)} · ${seconds(item.ms)} 걸림${item.code ? ` · ${item.code}` : ''}`

/** The state chip of the popover head and the MCP 연결 dialog: 적용 중 > 요청 수행 중 (spinner) > 요청 대기 중 > server state. */
export function McpStateChip({ presence, status, busy }: {
  presence: ReturnType<typeof mcpPresence>
  status: keyof typeof MCP_STATUS
  busy: boolean
}): ReactElement {
  if (busy) return <StateChip tone="muted" text="적용 중" />
  if (presence.running) return <span className="state-chip ok"><span className="mcp-spinner" aria-hidden="true" />요청 수행 중</span>
  return <StateChip {...(presence.aiConnected ? { tone: 'ok', text: '요청 대기 중' } as const : MCP_STATUS[status])} />
}

/**
 * 상단 바 MCP 상태: a small chip (plug + dot + MCP) while the MCP connection is on, starting or failed, and a status
 * popover under it — state, address, last request, error, 서버 중지/시작 and 설정 열기. Hidden while off: turning it on
 * is in 설정 › MCP 연결, and the bar only shows what is running. It stays while its popover is open, so a stop there
 * can be undone with 서버 시작.
 */
export function McpStatus({ onOpenSettings }: { onOpenSettings: () => void }): ReactElement | null {
  const [open, setOpen] = useState(false)
  // The clock runs while the chip or popover changes with time (elapsed seconds, 「n초 전」, AI 연결 expiry).
  const { connection, activity, now, presence } = useMcpPresence(open)
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState('')
  const wrap = useRef<HTMLDivElement>(null)
  const titleId = useId()
  const close = useRef(() => setOpen(false))

  useEffect(() => {
    if (!open) return
    const outside = (event: MouseEvent): void => {
      if (!wrap.current?.contains(event.target as Node)) close.current()
    }
    const escape = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      close.current()
      wrap.current?.querySelector<HTMLButtonElement>('.mcp-status')?.focus()
    }
    document.addEventListener('mousedown', outside)
    document.addEventListener('keydown', escape)
    wrap.current?.querySelector<HTMLButtonElement>('.mcp-popover button:not(:disabled)')?.focus()
    return () => {
      document.removeEventListener('mousedown', outside)
      document.removeEventListener('keydown', escape)
    }
  }, [open])

  const active = connection !== null && (connection.enabled || connection.status !== 'off')
  if (!connection || !presence || (!active && !open)) return null

  const status = MCP_STATUS[connection.status]
  const unix = connection.transport === 'unix'
  const listening = connection.status === 'listening'
  const starting = connection.status === 'starting'
  const running = activity.running
  // The chip reads 「MCP」, 「Codex 연결됨」 (the AI's clientInfo name, 「AI」 when unknown) once an AI is talking to it, and
  // swaps its dot for a spinner while a request runs; what runs is in the title and the screen reader word, not on the bar.
  const { word, chip } = presence
  const latest = activity.recent[0]
  const toggle = async (enable: boolean): Promise<void> => {
    const desktop = window.desktop
    if (!desktop || busy) return
    setBusy(true)
    setProblem('')
    try {
      publishMcpConnection(await desktop.setMcpConnectionEnabled(enable, enable && !unix ? connection.port : undefined))
    } catch {
      setProblem(enable ? 'MCP 연결을 켜지 못했습니다.' : 'MCP 연결을 끄지 못했습니다.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div ref={wrap} className="mcp-status-wrap">
      <button
        type="button"
        className={`state-chip ${chip.tone} mcp-status`}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={word === status.text ? `MCP 연결 · ${word}` : `MCP 연결 · ${status.text} · ${word}`}
        title={running.length ? `요청 수행 중: ${running.map((item) => commandName(item.kind)).join(', ')}` : `MCP 연결 · ${status.text}`}
        onClick={() => setOpen(!open)}
      >
        <McpPlugIcon />
        {running.length ? <span className="mcp-spinner" aria-hidden="true" /> : <span className="state-dot" aria-hidden="true" />}
        {/* Not by the dot's color alone: 처리 중 and AI 연결 say so in words, as does anything but 수신 대기. */}
        <span className="mcp-status-text">{chip.text}</span>
      </button>
      <span className="mcp-live" aria-live="polite">{word}</span>
      {open && (
        <div className="mcp-popover" role="dialog" aria-labelledby={titleId}>
          <GuiPanel id="mcp_status" title="MCP 상태" kind="overlay" close={() => setOpen(false)} />
          <div className="mcp-popover-head">
            <McpPlugIcon />
            <h2 id={titleId}>MCP 연결</h2>
            <McpStateChip presence={presence} status={connection.status} busy={busy} />
          </div>
          <dl className="mcp-popover-facts">
            <dt>{unix ? '연결' : '주소'}</dt>
            <dd className={unix ? undefined : 'mono'}>{unix ? 'Core Gateway 소켓' : `127.0.0.1:${connection.port}`}</dd>
            <dt>최근 요청</dt>
            {/* One line: the running request (spinner) or the latest one (its result chip); when it happened only on hover. */}
            <dd className="mcp-latest">
              {running.length ? (
                <span className="mcp-latest-row" title={`처리 중 · ${seconds(now - running[0].startedAt)}째`}>
                  <span className="mcp-spinner" role="img" aria-label="처리 중" />
                  <span className="mcp-activity-name">{commandName(running[0].kind)}{running.length > 1 && ` 외 ${running.length - 1}건`}</span>
                </span>
              ) : latest ? (
                <span className="mcp-latest-row" title={finishedTitle(latest, now)}>
                  <StateChip {...finishedChip(latest)} />
                  <span className="mcp-activity-name">{commandName(latest.kind)}</span>
                </span>
              ) : (
                <span title={connection.lastRequestAt ? sinceText(connection.lastRequestAt, now) : undefined}>
                  {connection.lastRequestAt ? '요청 있음' : '요청 없음'}
                </span>
              )}
            </dd>
          </dl>
          {connection.status === 'error' && connection.error && <ErrorText>{connection.error}</ErrorText>}
          {problem && <ErrorText>{problem}</ErrorText>}
          <div className="mcp-popover-actions">
            <button type="button" className="btn small" onClick={() => { setOpen(false); onOpenSettings() }}>설정 열기</button>
            {listening ? (
              <button type="button" className="btn small" disabled={busy} onClick={() => void toggle(false)}>{unix ? 'GUI 연결 끄기' : '서버 중지'}</button>
            ) : (
              <>
                {connection.enabled && (
                  <button type="button" className="btn small" disabled={busy || starting} onClick={() => void toggle(false)}>연결 허용 끄기</button>
                )}
                <button type="button" className="btn small primary" disabled={busy || starting} onClick={() => void toggle(true)}>
                  {connection.status === 'error' ? '다시 연결' : unix ? 'GUI 연결 켜기' : '서버 시작'}
                </button>
              </>
            )}
          </div>
        </div>
      )}
    </div>
  )
}
