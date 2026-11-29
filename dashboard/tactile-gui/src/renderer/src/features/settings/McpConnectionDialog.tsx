import { useCallback, useEffect, useRef, useState, type ReactElement } from 'react'
import { MCP_CLIENTS, type McpClient } from '../../../../shared/mcpClients'
import { Dialog, Hint, StateChip } from '../../shared/ui/Dialog'
import { ErrorText } from '../../shared/ui/status'
import { commandName } from './mcpActivity'
import { finishedChip, finishedTitle, McpStateChip, seconds } from './McpStatus'
import { publishMcpConnection, sinceText, useMcpPresence } from './useMcpConnection'

type CopyAction = 'copy' | 'copy-profile'
type Action = 'read' | 'enable' | 'disable' | CopyAction

const CLIENT_SETTINGS: Record<McpClient, string> = {
  codex: '~/.codex/config.toml',
  'claude-code': '~/.claude.json',
  'gemini-cli': '~/.gemini/settings.json',
  'antigravity-cli': '~/.gemini/config/mcp_config.json'
}

const ACTION_ERROR: Record<Action, string> = {
  read: 'MCP 연결 상태를 읽지 못했습니다.',
  enable: 'MCP 연결을 켜지 못했습니다.',
  disable: 'MCP 연결을 끄지 못했습니다.',
  copy: 'MCP 설정을 클립보드에 복사하지 못했습니다.',
  'copy-profile': 'Tactile용 Codex 프로필을 복사하지 못했습니다.'
}

export function McpConnectionDialog({ onClose }: { onClose: () => void }): ReactElement {
  const desktop = window.desktop
  // Same state words as the top bar popover; the clock keeps 「n초 전」 and the AI 연결 expiry current while open.
  const { connection, activity, now, presence } = useMcpPresence(true)
  const [portText, setPortText] = useState(connection ? String(connection.port) : '')
  const [action, setAction] = useState<Action | null>(desktop ? 'read' : null)
  const [problem, setProblem] = useState('')
  const [client, setClient] = useState<McpClient>('codex')
  const [copied, setCopied] = useState<CopyAction | null>(null)
  const inFlight = useRef(false)
  const mounted = useRef(false)
  const run = useCallback(async (next: Action, options: { port?: number; client?: McpClient } = {}): Promise<void> => {
    if (!desktop || inFlight.current) return
    inFlight.current = true
    setAction(next)
    setProblem('')
    setCopied(null)
    try {
      if (next === 'copy' || next === 'copy-profile') {
        if (next === 'copy') await desktop.copyMcpConnectionSettings(options.client ?? 'codex')
        else await desktop.copyTactileCodexProfile()
        if (mounted.current) setCopied(next)
      } else {
        const result = await (next === 'read' ? desktop.getMcpConnection() : desktop.setMcpConnectionEnabled(next === 'enable', options.port))
        publishMcpConnection(result)
        if (mounted.current) setPortText(String(result.port))
      }
    } catch {
      if (mounted.current) setProblem(ACTION_ERROR[next])
    } finally {
      inFlight.current = false
      if (mounted.current) setAction(null)
    }
  }, [desktop])
  useEffect(() => {
    mounted.current = true
    void run('read')
    return () => { mounted.current = false }
  }, [run])

  const starting = connection?.status === 'starting'
  const busy = action !== null || starting
  const listening = connection?.status === 'listening'
  // The shared store polls while the connection is on; a port settled while starting is shown as it lands.
  const wasStarting = useRef(starting)
  useEffect(() => {
    if (connection && (starting || wasStarting.current)) setPortText(String(connection.port))
    wasStarting.current = starting
  }, [connection, starting])

  const unix = connection?.transport === 'unix'
  const port = Number(portText)
  const validPort = /^\d+$/.test(portText) && port >= 1024 && port <= 65535
  return (
    <Dialog
      panelId="mcp_settings"
      closeReason={() => action && action !== 'read' ? 'operation_pending' :
        connection && portText !== String(connection.port) ? 'unsaved_edits' : undefined}
      title="MCP 연결"
      className="mcp-connection-dialog"
      subtitle="같은 컴퓨터에서 실행되는 MCP 클라이언트의 요청을 받습니다."
      onClose={onClose}
      footer={
        connection && (
        <>
          {listening && (
            <button type="button" className="btn push-left-btn" disabled={busy} aria-busy={action === 'copy'} onClick={() => void run('copy', { client })}>
              {action === 'copy' ? '복사하는 중…' : 'MCP 설정 복사'}
            </button>
          )}
          {listening ? (
            <button type="button" className="btn" disabled={busy} onClick={() => void run('disable')}>{unix ? 'GUI 연결 끄기' : '서버 중지'}</button>
          ) : (
            <>
              {connection.enabled && <button type="button" className="btn" disabled={busy} onClick={() => void run('disable')}>연결 허용 끄기</button>}
              <button type="button" className="btn primary" disabled={busy || (!unix && !validPort)} onClick={() => void run('enable', unix ? {} : { port })}>
                {connection.status === 'error' ? '다시 연결' : unix ? 'GUI 연결 켜기' : '서버 시작'}
              </button>
            </>
          )}
        </>
        )
      }
    >
      {!desktop && <p className="muted">데스크톱 앱에서 MCP 연결을 설정할 수 있습니다.</p>}
      {desktop && (
        <>
          <div className="inline" role="status">
            <span className="field-label">{unix ? 'GUI 연결 상태' : '로컬 서버 상태'}</span>
            {unix && <Hint text="Core Gateway의 Unix 소켓을 사용합니다. GUI 요청 수신을 여기서 켜거나 끌 수 있습니다." />}
            {action === 'read' ? <StateChip tone="muted" text="확인 중" /> :
              action === 'enable' || action === 'disable' ? <StateChip tone="muted" text="적용 중" /> :
              connection && presence ? <McpStateChip presence={presence} status={connection.status} busy={false} /> :
              <StateChip tone="warn" text="확인 필요" />}
            {presence?.connected && <span className="muted mcp-status-text" title={`${presence.clientLabel} 연결됨`}>{presence.clientLabel} 연결됨</span>}
          </div>
          {connection && (
            <>
              {!unix && (
                <>
                  <label className="field">
                    <span className="field-label">포트</span>
                    <input
                      type="number"
                      className="text-input mono"
                      min={1024}
                      max={65535}
                      step={1}
                      value={portText}
                      disabled={busy || listening}
                      aria-invalid={!validPort}
                      onChange={(event) => setPortText(event.target.value)}
                    />
                  </label>
                  {!validPort && <ErrorText>포트에는 1024~65535 사이의 정수를 입력하세요.</ErrorText>}
                  <div className="inline">
                    <span className="field-label">로컬 주소</span>
                    <code className="mono">127.0.0.1:{listening || !validPort ? connection.port : port}</code>
                  </div>
                </>
              )}
              <div className="field">
                <span className="field-label" id="mcp-recent-label">최근 수행 작업</span>
                {/* Up to 10, newest first, running ones on top; when and how long only on hover. */}
                {activity.running.length || activity.recent.length ? (
                  <ul className="mcp-recent-list" aria-labelledby="mcp-recent-label">
                    {activity.running.map((item) => (
                      <li key={`run-${item.id}`} title={`처리 중 · ${seconds(now - item.startedAt)}째`}>
                        <span className="mcp-spinner" role="img" aria-label="처리 중" />
                        <span className="mcp-activity-name">{commandName(item.kind)}{item.target && <span className="muted"> · {item.target}</span>}</span>
                      </li>
                    ))}
                    {activity.recent.map((item) => (
                      <li key={item.id} title={finishedTitle(item, now)}>
                        <StateChip {...finishedChip(item)} />
                        <span className="mcp-activity-name">{commandName(item.kind)}{item.target && <span className="muted"> · {item.target}</span>}</span>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <span className="muted" title={connection.lastRequestAt ? sinceText(connection.lastRequestAt, now) : undefined}>
                    {connection.lastRequestAt ? '요청 있음' : '요청 없음'}
                  </span>
                )}
              </div>
            </>
          )}
          {connection?.status === 'error' && connection.error && <ErrorText>{connection.error}</ErrorText>}
          {problem && (
            <div className="field">
              <ErrorText>{problem}</ErrorText>
              <div className="inline">
                <button type="button" className="btn small" disabled={busy} onClick={() => void run('read')}>상태 다시 확인</button>
              </div>
            </div>
          )}
          {listening && (
            <>
              <label className="field">
                <span className="field-label">MCP 클라이언트</span>
                <select className="text-input" value={client} disabled={busy} onChange={(event) => {
                  setClient(event.target.value as McpClient)
                  setCopied(null)
                }}>
                  {Object.entries(MCP_CLIENTS).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
                </select>
              </label>
              <p className="muted">
                <code>{CLIENT_SETTINGS[client]}</code>에 복사한 설정을 추가하고 클라이언트를 다시 시작하세요.
                {!unix && ' 복사한 토큰은 개인 설정에 보관하세요.'}
                {client !== 'codex' && <>{' '}<Hint text="복사한 mcpServers의 tactile-gui 항목을 개인 설정 파일에 추가합니다." /></>}
              </p>
            </>
          )}
          {listening && !connection.hasLocalAdapter && (
            <p className="muted">
              실행 경로가 바뀌는 앱이면 복사한 설정이 동작하지 않을 수 있습니다.{' '}
              <Hint text="휴대용 앱처럼 MCP 실행 경로가 바뀌는 경우 설치형 앱을 사용하거나, 복사한 설정의 args에 별도 MCP 어댑터의 고정 경로를 지정하세요." />
            </p>
          )}
          {copied === 'copy' && <p role="status">{MCP_CLIENTS[client]} 설정을 복사했습니다.</p>}
          {unix && client === 'codex' && (
            <section className="field" aria-labelledby="tactile-codex-profile">
              <div className="inline">
                <h3 id="tactile-codex-profile" className="field-label">Tactile용 Codex 프로필</h3>
                <button type="button" className="btn small" disabled={busy} aria-busy={action === 'copy-profile'} onClick={() => void run('copy-profile')}>
                  {action === 'copy-profile' ? '복사하는 중…' : '프로필 설정 복사'}
                </button>
              </div>
              <p className="muted">파일·네트워크에 Full Access를 사용하면서 MCP 일회성 확인 폼을 Codex에 표시합니다.</p>
              <details className="more-info">
                <summary>자세히</summary>
                <p className="muted">
                  <strong>Codex Desktop</strong>에서는 신뢰한 프로젝트의 <code>.codex/config.toml</code> 최상위에 복사한 설정을 직접 반영하세요.
                  해당 프로젝트에서 새 채팅을 열고 권한 메뉴에 <strong>Custom (config.toml)</strong>이 표시되면 선택하세요.
                </p>
                <p className="muted">
                  <strong>Codex CLI</strong>에서는 <code>~/.codex/tactile.config.toml</code>에 저장하고 <code>codex --profile tactile</code>로 실행하세요.
                </p>
              </details>
              {copied === 'copy-profile' && <p role="status">프로필을 복사했습니다. 사용할 설정 파일에 직접 저장하세요.</p>}
            </section>
          )}
        </>
      )}
    </Dialog>
  )
}
