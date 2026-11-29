export const MCP_CLIENTS = {
  codex: 'Codex',
  'claude-code': 'Claude Code',
  'gemini-cli': 'Gemini CLI',
  'antigravity-cli': 'Antigravity CLI'
} as const

export type McpClient = keyof typeof MCP_CLIENTS

export function isMcpClient(value: unknown): value is McpClient {
  return typeof value === 'string' && Object.hasOwn(MCP_CLIENTS, value)
}

// clientInfo.name → label, first match wins (cursor-vscode before vscode, claude-code before claude). Observed names:
// codex-mcp-client, claude-code, claude-ai (Claude Desktop/claude.ai, also some Claude Code builds), gemini-cli-mcp-client,
// cursor-vscode, Visual Studio Code; Antigravity and Windsurf by substring.
const CLIENT_LABELS: [RegExp, string][] = [
  [/codex/i, MCP_CLIENTS.codex],
  [/claude[ _-]?code/i, MCP_CLIENTS['claude-code']],
  [/claude/i, 'Claude'],
  [/gemini/i, MCP_CLIENTS['gemini-cli']],
  [/antigravity/i, 'Antigravity'],
  [/cursor/i, 'Cursor'],
  [/windsurf/i, 'Windsurf'],
  [/visual studio code|vscode/i, 'VS Code']
]

/** Short label for an MCP clientInfo.name: a known AI's name, else the name itself (cut to 24), else 「AI」. */
export function mcpClientLabel(name: string | undefined): string {
  if (!name) return 'AI'
  return CLIENT_LABELS.find(([pattern]) => pattern.test(name))?.[1] ?? (name.length > 24 ? `${name.slice(0, 23)}…` : name)
}
