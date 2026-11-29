import { describe, expect, it } from 'vitest'
import { isMcpClient, mcpClientLabel } from '../shared/mcpClients'
import { guiMcpClientName } from '../shared/mcpGui.mjs'
import { formatMcpClientConfig } from './mcpClientConfig'

const PLACEHOLDER = 'test-token-placeholder'
const SOURCE_ENTRY = 'C:\\Work\\Tactile 앱\\mcp\\server.mjs'
const INSTALLED_LAUNCH = {
  command: 'C:\\Program Files\\Tactile 앱\\resources\\mcp\\node.exe',
  args: ['C:\\Program Files\\Tactile 앱\\resources\\mcp\\server.mjs']
}

describe('MCP client setup export', () => {
  it('includes the managed desktop backend and its mode for each supported client', () => {
    for (const client of ['codex', 'claude-code', 'gemini-cli', 'antigravity-cli'] as const) {
      const text = formatMcpClientConfig(client, INSTALLED_LAUNCH, 8766, PLACEHOLDER, { pc: '/opt/tactile/pc', demo: true })
      expect(text).toContain('TACTILE_MCP_DESKTOP_PC')
      expect(text).toContain('/opt/tactile/pc')
      expect(text).toContain('TACTILE_MCP_DESKTOP_MODE')
      expect(text).toContain('demo')
      expect(text).not.toContain('TACTILE_MCP_GUI_PORT')
      expect(text).not.toContain(PLACEHOLDER)
    }
  })
  it('keeps the original Codex settings and escapes the source adapter path', () => {
    expect(formatMcpClientConfig('codex', { command: 'node', args: [SOURCE_ENTRY] }, 8766, PLACEHOLDER)).toBe([
      '[mcp_servers.tactile-gui]',
      'command = "node"',
      'args = ["C:\\\\Work\\\\Tactile 앱\\\\mcp\\\\server.mjs"]',
      'env_vars = ["TACTILE_CORE_URL", "TACTILE_MCP_CORE_TOKEN", "TACTILE_MCP_DEMO", "TACTILE_MCP_ALLOW_MOCK_ACTIONS", "TACTILE_MCP_ALLOW_LIVE_CONTROL", "TACTILE_MCP_ALLOW_ROS"]',
      'env = { TACTILE_MCP_GUI_PORT = "8766", TACTILE_MCP_GUI_TOKEN = "test-token-placeholder" }',
      ''
    ].join('\n'))
  })

  it('exports the installed Node and entry paths in Codex settings', () => {
    const config = formatMcpClientConfig('codex', INSTALLED_LAUNCH, 49152, PLACEHOLDER)
    expect(config).toContain('command = "C:\\\\Program Files\\\\Tactile 앱\\\\resources\\\\mcp\\\\node.exe"')
    expect(config).toContain('args = ["C:\\\\Program Files\\\\Tactile 앱\\\\resources\\\\mcp\\\\server.mjs"]')
    expect(config).toContain('env = { TACTILE_MCP_GUI_PORT = "49152", TACTILE_MCP_GUI_TOKEN = "test-token-placeholder" }')
  })

  it.each(['claude-code', 'gemini-cli', 'antigravity-cli'] as const)('exports standard stdio JSON for %s', (client) => {
    const config = JSON.parse(formatMcpClientConfig(client, INSTALLED_LAUNCH, 49152, PLACEHOLDER))
    expect(config).toEqual({
      mcpServers: {
        'tactile-gui': {
          ...INSTALLED_LAUNCH,
          env: { TACTILE_MCP_GUI_PORT: '49152', TACTILE_MCP_GUI_TOKEN: PLACEHOLDER }
        }
      }
    })
  })

  it('rejects unsupported and inherited property names from IPC callers', () => {
    expect(isMcpClient('codex')).toBe(true)
    expect(isMcpClient('unsupported')).toBe(false)
    expect(isMcpClient('__proto__')).toBe(false)
    expect(isMcpClient(undefined)).toBe(false)
  })
})

describe('connected MCP client name', () => {
  it('keeps only a short display-safe clientInfo name', () => {
    expect(guiMcpClientName(' codex-mcp-client ')).toBe('codex-mcp-client')
    expect(guiMcpClientName('Claude\r\nX-Evil: 1')).toBe('ClaudeX-Evil 1')
    expect(guiMcpClientName('a'.repeat(100))).toHaveLength(64)
    for (const empty of ['', '<>', undefined, ['codex'], 7]) expect(guiMcpClientName(empty)).toBeUndefined()
  })

  it('labels known AI clients and falls back to the name or AI', () => {
    expect(mcpClientLabel('codex-mcp-client')).toBe('Codex')
    expect(mcpClientLabel('claude-code')).toBe('Claude Code')
    expect(mcpClientLabel('claude-ai')).toBe('Claude')
    expect(mcpClientLabel('gemini-cli-mcp-client')).toBe('Gemini CLI')
    expect(mcpClientLabel('antigravity')).toBe('Antigravity')
    expect(mcpClientLabel('cursor-vscode')).toBe('Cursor')
    expect(mcpClientLabel('Visual Studio Code')).toBe('VS Code')
    expect(mcpClientLabel('my-agent')).toBe('my-agent')
    expect(mcpClientLabel('x'.repeat(40))).toHaveLength(24)
    expect(mcpClientLabel(undefined)).toBe('AI')
  })
})
