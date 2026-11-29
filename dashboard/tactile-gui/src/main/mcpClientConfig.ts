import type { McpClient } from '../shared/mcpClients'
import type { McpAdapterLaunch } from './mcpAdapterLaunch'

const CORE_ENV_VARS = ['TACTILE_CORE_URL', 'TACTILE_MCP_CORE_TOKEN', 'TACTILE_MCP_DEMO', 'TACTILE_MCP_ALLOW_MOCK_ACTIONS', 'TACTILE_MCP_ALLOW_LIVE_CONTROL', 'TACTILE_MCP_ALLOW_ROS']

const MANAGED_ENV_VARS = ['TACTILE_MCP_MANAGED_ALLOW_MOCK_ACTIONS', 'TACTILE_MCP_MANAGED_ALLOW_LIVE_CONTROL', 'TACTILE_MCP_MANAGED_ALLOW_ROS']

export const TACTILE_CODEX_PROFILE = [
  'sandbox_mode = "danger-full-access"',
  'approvals_reviewer = "user"',
  'approval_policy = { granular = { sandbox_approval = false, rules = false, mcp_elicitations = true, request_permissions = false, skill_approval = false } }',
  ''
].join('\n')

export function formatMcpClientConfig(client: McpClient, launch: McpAdapterLaunch, port: number, token: string | undefined, desktop?: { pc?: string; demo: boolean; runtime?: string; state?: string }): string {
  const { command, args } = launch
  const env: Record<string, string> = { ...launch.env }
  if (desktop) {
    if (desktop.pc !== undefined) env.TACTILE_MCP_DESKTOP_PC = desktop.pc
    env.TACTILE_MCP_DESKTOP_MODE = desktop.demo ? 'demo' : 'live'
    env.TACTILE_MCP_DESKTOP_RUNTIME = desktop.runtime ?? ''
    env.TACTILE_MCP_DESKTOP_STATE = desktop.state ?? ''
  } else {
    if (token === undefined) throw new Error('MCP GUI credential is required')
    env.TACTILE_MCP_GUI_PORT = String(port)
    env.TACTILE_MCP_GUI_TOKEN = token
  }

  if (client === 'codex') {
    return [
      '[mcp_servers.tactile-gui]',
      `command = ${JSON.stringify(command)}`,
      `args = [${args.map((arg) => JSON.stringify(arg)).join(', ')}]`,
      `env_vars = [${(desktop ? MANAGED_ENV_VARS : CORE_ENV_VARS).map((name) => JSON.stringify(name)).join(', ')}]`,
      `env = { ${Object.entries(env).map(([key, value]) => `${key} = ${JSON.stringify(value)}`).join(', ')} }`,
      ''
    ].join('\n')
  }

  return JSON.stringify({ mcpServers: { 'tactile-gui': { command, args, env } } }, null, 2) + '\n'
}
