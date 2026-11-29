import { useSyncExternalStore } from 'react'
import type { GuiMcpCommand } from '../../../../shared/mcpGui.mjs'
import { guiMcpErrorInfo } from '../../../../shared/mcpGuiError.mjs'

/**
 * MCP 활동: GUI commands the renderer is running now and the last few it finished, for the top bar MCP chip, its
 * popover and the MCP 연결 dialog. Only commands relayed to this window are seen (HTTP bridge and the managed Core Gateway relay both end in
 * onMcpGuiCommand); core tools answered by Core Gateway without the GUI never reach the renderer.
 */

/** 사람이 읽는 명령 이름. Keyed by every GuiMcpCommand kind, so a new kind fails typecheck until it is named here. */
export const MCP_COMMAND_NAMES: Record<GuiMcpCommand['kind'], string> = {
  get_gui_context: '화면 상태 읽기',
  create_dashboard_tab: '대시보드 탭 만들기',
  show_gui_tab: '탭 보기',
  show_dashboard_mini_mechanism: '조작창 열기',
  get_dashboard_layout: '대시보드 배치 읽기',
  update_dashboard_layout: '대시보드 배치 바꾸기',
  update_operations_panel: '시나리오 패널 바꾸기',
  update_floating_widget: '떠 있는 창 바꾸기',
  list_mechanism_presets: '기구 목록 읽기',
  get_mechanism_model: '기구 모델 읽기',
  prepare_my_mechanism: 'MY 기구 준비',
  save_workspace_mechanism: '작업 공간 기구 저장',
  compose_save_my_mechanism: 'MY 기구 조립·저장',
  edit_saved_my_mechanism: 'MY 기구 편집',
  edit_save_my_mechanism: 'MY 기구 편집·저장',
  update_my_mechanism_draft: 'MY 기구 초안 바꾸기',
  get_my_mechanism_draft: 'MY 기구 초안 읽기',
  cancel_my_mechanism_draft: 'MY 기구 초안 취소',
  save_my_mechanism: 'MY 기구 저장',
  replace_saved_my_mechanism: 'MY 기구 덮어쓰기',
  get_saved_my_mechanism: 'MY 기구 읽기',
  show_saved_my_mechanism: 'MY 기구 보기',
  open_saved_my_mechanism_in_workspace: 'MY 기구 작업 공간에 열기',
  show_mock_tip_sensor: '손끝 센서 보기',
  get_live_chart_series: '실시간 차트 읽기',
  show_collector_dashboard: '수집기 대시보드 보기',
  rename_sensor_board: '센서 보드 이름 바꾸기',
  remove_sensor_board: '센서 보드 제거',
  show_sensor_view: '센서 화면 보기',
  get_gui_sensor_snapshot: '센서 값 읽기',
  show_sensor_monitor_3d: '센서 3D 보기',
  get_display_deadband: '표시 임계값 읽기',
  set_display_deadband: '표시 임계값 바꾸기',
  create_sensor_group: '센서 그룹 만들기',
  update_sensor_group: '센서 그룹 바꾸기',
  assign_sensor_group: '센서 그룹 배정',
  open_sensor_placement: '센서 배치 열기',
  attach_sensor_group: '센서 그룹 부착',
  unassign_sensor_group: '센서 그룹 배정 해제',
  remove_sensor_group: '센서 그룹 제거',
  open_recording_at: '기록 열기',
  open_recording: '기록 열기',
  play_recording: '기록 재생',
  pause_recording: '기록 일시정지',
  seek_recording: '기록 이동',
  export_recording_csv: '기록 CSV 내보내기',
  import_recording_csv: '기록 열기',
  return_to_live: '실시간으로 돌아가기',
  open_gui_panel: '화면 열기',
  close_gui_panel: '화면 닫기',
  close_gui_tab: '탭 닫기',
  add_preset_mechanism: '기구 추가',
  show_workspace_mechanism: '작업 공간 기구 보기',
  set_workspace_mechanism_orientation: '기구 방향 바꾸기',
  rename_workspace_mechanism: '기구 이름 바꾸기',
  assign_mechanism_feedback: '기구 피드백 연결',
  fill_my_mechanism_sensor_slot: '센서 자리 채우기',
  attach_workspace_mechanism: '기구 부착',
  update_workspace_mount: '기구 부착 위치 바꾸기',
  detach_workspace_mechanism: '기구 분리',
  remove_workspace_mechanism: '기구 제거'
}

export const commandName = (kind: string): string => (MCP_COMMAND_NAMES as Record<string, string>)[kind] ?? kind

/** One short target word when the command names one (panel, name, tab …), else ''. */
export function commandTarget(command: GuiMcpCommand): string {
  const args = command as unknown as Record<string, unknown>
  for (const key of ['panel', 'name', 'tabId', 'groupId', 'mechanismId', 'childMechanismId', 'boardKey', 'panelId']) {
    if (typeof args[key] === 'string' && args[key]) return args[key]
  }
  return ''
}

export type McpRunning = { id: number; kind: string; target: string; startedAt: number; expiresAt: number }
export type McpFinished = { id: number; kind: string; target: string; ok: boolean; code?: string; ms: number; endedAt: number }
export type McpActivity = { running: McpRunning[]; recent: McpFinished[] }

/** 「AI 연결됨」: MCP has no lasting session, so a request (seen here or by the bridge) within this window counts. */
export const AI_ACTIVE_MS = 60_000
const RECENT = 10 // the popover shows the latest one, 설정 › MCP 연결 lists all of them
// The main process gives up at expiresAt and answers OUTCOME_UNKNOWN; a handler still running a little past it is
// shown as timed out instead of spinning forever.
const TIMEOUT_GRACE_MS = 1_000

let activity: McpActivity = { running: [], recent: [] }
let nextId = 1
const listeners = new Set<() => void>()

function set(next: McpActivity): void {
  activity = next
  for (const listener of listeners) listener()
}

function finish(id: number, ok: boolean, code: string | undefined, now: number): void {
  const run = activity.running.find((item) => item.id === id)
  if (!run) return
  set({
    running: activity.running.filter((item) => item !== run),
    recent: [{ id, kind: run.kind, target: run.target, ok, code, ms: now - run.startedAt, endedAt: now }, ...activity.recent].slice(0, RECENT)
  })
}

/** Moves commands past their deadline to 최근 요청 as TIMEOUT. Called by the chip's clock. */
export function pruneMcpActivity(now = Date.now()): void {
  for (const run of activity.running) {
    if (now > run.expiresAt + TIMEOUT_GRACE_MS) finish(run.id, false, 'TIMEOUT', now)
  }
}

/** Wraps an onMcpGuiCommand listener so each command shows as running, then as finished. */
export function trackMcpCommands<A extends unknown[]>(
  listener: (command: GuiMcpCommand, expiresAt: number, ...rest: A) => Promise<unknown>,
  clock: () => number = Date.now
): (command: GuiMcpCommand, expiresAt: number, ...rest: A) => Promise<unknown> {
  return async (command, expiresAt, ...rest) => {
    const id = nextId++
    const startedAt = clock()
    set({ ...activity, running: [...activity.running, { id, kind: command.kind, target: commandTarget(command), startedAt, expiresAt }] })
    try {
      const result = await listener(command, expiresAt, ...rest)
      finish(id, true, undefined, clock())
      return result
    } catch (error) {
      finish(id, false, guiMcpErrorInfo(error).code, clock())
      throw error
    }
  }
}

/** Latest sign of an AI client: the bridge's lastRequestAt or a command start/end seen here. */
export function lastMcpActivityAt(lastRequestAt: string | undefined, state: McpActivity = activity): number {
  const bridge = lastRequestAt ? Date.parse(lastRequestAt) : NaN
  return Math.max(Number.isFinite(bridge) ? bridge : 0, ...state.running.map((item) => item.startedAt), ...state.recent.map((item) => item.endedAt))
}

export function resetMcpActivity(): void {
  set({ running: [], recent: [] })
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export const mcpActivitySnapshot = (): McpActivity => activity
export const useMcpActivity = (): McpActivity => useSyncExternalStore(subscribe, mcpActivitySnapshot)
