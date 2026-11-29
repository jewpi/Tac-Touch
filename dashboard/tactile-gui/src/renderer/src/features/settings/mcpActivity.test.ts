import { afterEach, expect, it } from 'vitest'
import { guiMcpSchemas, type GuiMcpCommand } from '../../../../shared/mcpGui.mjs'
import { GuiMcpError } from '../../../../shared/mcpGuiError.mjs'
import { commandName, lastMcpActivityAt, MCP_COMMAND_NAMES, mcpActivitySnapshot, pruneMcpActivity, resetMcpActivity, trackMcpCommands } from './mcpActivity'

const snapshot = mcpActivitySnapshot

afterEach(() => resetMcpActivity())

it('모든 GUI 명령 kind에 한국어 이름이 있다', () => {
  expect(Object.keys(MCP_COMMAND_NAMES).sort()).toEqual(Object.keys(guiMcpSchemas).sort())
  expect(commandName('open_gui_panel')).toBe('화면 열기')
  expect(commandName('unknown_kind')).toBe('unknown_kind')
})

it('명령 시작·성공·실패·시간 초과를 기록한다', async () => {
  let t = 1000
  const clock = (): number => t
  let release!: () => void
  const run = trackMcpCommands((command) => command.kind === 'remove_sensor_group'
    ? Promise.reject(new GuiMcpError('GUI_BUSY', 'busy'))
    : new Promise((resolve) => { release = () => resolve('ok') }), clock)

  const open = run({ kind: 'open_gui_panel', panel: 'devices' } as GuiMcpCommand, 5000)
  expect(snapshot().running).toMatchObject([{ kind: 'open_gui_panel', target: 'devices', startedAt: 1000 }])
  t = 1400
  release()
  await expect(open).resolves.toBe('ok')
  expect(snapshot().running).toEqual([])
  expect(snapshot().recent[0]).toMatchObject({ kind: 'open_gui_panel', ok: true, ms: 400, endedAt: 1400 })

  await expect(run({ kind: 'remove_sensor_group', groupId: 'g1' } as GuiMcpCommand, 5000)).rejects.toThrow()
  expect(snapshot().recent[0]).toMatchObject({ kind: 'remove_sensor_group', ok: false, code: 'GUI_BUSY' })

  const stuck = run({ kind: 'get_gui_context' } as GuiMcpCommand, 2000)
  pruneMcpActivity(2500)
  expect(snapshot().running).toHaveLength(1)
  pruneMcpActivity(3100)
  expect(snapshot().running).toEqual([])
  expect(snapshot().recent[0]).toMatchObject({ kind: 'get_gui_context', ok: false, code: 'TIMEOUT' })
  release()
  await stuck
  expect(snapshot().recent.map((item) => item.kind)).toEqual(['get_gui_context', 'remove_sensor_group', 'open_gui_panel'])
  expect(lastMcpActivityAt('1970-01-01T00:00:10Z', snapshot())).toBe(10_000)
  expect(lastMcpActivityAt(undefined, snapshot())).toBe(3100)
})

it('동시 명령 12개를 따로 추적하고 결과·오류를 그대로 넘기며 최근 기록은 10개까지 남긴다', async () => {
  const releases: Array<() => void> = []
  const error = new GuiMcpError('GUI_BUSY', 'busy')
  const run = trackMcpCommands((command) => command.kind === 'close_gui_tab'
    ? Promise.reject(error)
    : new Promise((resolve) => { releases.push(() => resolve(command)) }))
  const commands = Array.from({ length: 12 }, (_, i) => ({ kind: 'show_gui_tab', tabId: `t${i}` }) as GuiMcpCommand)
  const pending = commands.map((command) => run(command, Date.now() + 60_000))
  expect(snapshot().running.map((item) => item.target)).toEqual(commands.map((_, i) => `t${i}`))
  await expect(run({ kind: 'close_gui_tab' } as GuiMcpCommand, Date.now() + 60_000)).rejects.toBe(error)
  releases.forEach((release) => release())
  expect(await Promise.all(pending)).toEqual(commands)
  expect(snapshot().running).toEqual([])
  expect(snapshot().recent).toHaveLength(10)
  expect(snapshot().recent[0].target).toBe('t11')
})
