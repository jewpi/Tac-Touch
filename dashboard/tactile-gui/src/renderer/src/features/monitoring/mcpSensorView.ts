import type { GuiMcpCommand, GuiMcpSensorSampleView, GuiMcpSensorSelector } from '../../../../shared/mcpGui.mjs'
import { GuiMcpError } from '../../../../shared/mcpGuiError.mjs'
import { rawVector } from '../../core/sensorMessage'
import { describeSensor, isLive } from '../../model/status'
import { receiveRate, toView, TRACE_LEN, type AppState, type SensorGroup } from '../../state/app'
import { graphItems, seriesOf } from './SensorPane'
import { displaySensorSample } from './deadband'

export function resolveMcpSensorGroup(
  groups: SensorGroup[], selector: GuiMcpSensorSelector, selection: { activeSensorId?: string | null; mechanismId?: string }
): SensorGroup {
  const { groupId, name, mechanismId } = selector
  if (groupId !== undefined) {
    const exact = groups.find((group) => group.id === groupId)
    if (!exact || (name !== undefined && exact.name !== name) || (mechanismId !== undefined && exact.mechanismId !== mechanismId)) {
      throw new GuiMcpError('INVALID_ARGUMENTS', `지정한 조건의 센서 그룹을 찾을 수 없습니다: ${groupId}`)
    }
    return exact
  }

  const explicit = name !== undefined || mechanismId !== undefined
  if (!explicit) {
    const active = groups.find((group) => group.id === selection.activeSensorId)
    if (active) return active
    if (!selection.mechanismId) throw new GuiMcpError('TARGET_REQUIRED', '센서 그룹을 지정하거나 센서 탭을 선택하세요.')
  }
  const scope = explicit ? mechanismId : selection.mechanismId
  const matches = groups.filter((group) => (name === undefined || group.name === name) && (scope === undefined || group.mechanismId === scope))
  if (matches.length === 1) return matches[0]
  if (matches.length > 1) {
    const candidates = matches.slice(0, 8).map((group) => `${group.name} (${group.id})`).join(', ')
    throw new GuiMcpError('TARGET_AMBIGUOUS', `센서 그룹 ID를 지정하세요: ${candidates}`)
  }
  if (explicit) throw new GuiMcpError('INVALID_ARGUMENTS', '지정한 조건의 센서 그룹을 찾을 수 없습니다.')
  throw new GuiMcpError('TARGET_REQUIRED', '선택한 기구의 센서 그룹이 없습니다. 센서 그룹을 지정하세요.')
}

export function describeMcpSensorGroup(group: SensorGroup) {
  return { id: group.id, name: group.name, board: group.board, mechanismId: group.mechanismId,
    link: group.mount?.link ?? group.link, channels: group.channels }
}

export function snapshotMcpSensor(
  state: AppState, group: SensorGroup, options: {
    connected: boolean
    mock: boolean
    replayCursorUs?: number
    sampleView?: GuiMcpSensorSampleView
    displayDeadbandCounts?: number
  }
) {
  const { sampleView = 'raw', displayDeadbandCounts = 0 } = options
  const replaying = options.replayCursorUs !== undefined
  const collector = state.collectors.find((item) => item.key === group.board)
  const view = toView(state, replaying || options.connected, group.mechanismId, group.board)
  const available = isLive(view)
  const values = available ? state.values[group.board] : undefined
  const samples = group.channels.map((channelId) => {
    const rawSample = values?.[channelId]
    const sample = rawSample && sampleView === 'display' ? displaySensorSample(rawSample, displayDeadbandCounts) : rawSample
    return { channelId, sample: sample ?? null, usable: rawVector(rawSample) !== null }
  })
  const hasSample = samples.some(({ sample }) => sample !== null)
  const frame = available && !replaying ? collector?.frame : undefined
  return {
    status: hasSample ? 'sensor_snapshot' : 'no_data',
    sampleView,
    ...(sampleView === 'display' ? { displayDeadbandCounts } : {}),
    group: describeMcpSensorGroup(group),
    source: {
      mode: replaying ? 'replay' : 'live', deviceKey: group.board, sensorSource: `sensor:${group.board}`,
      inputContext: replaying ? undefined : frame?.context ?? (options.mock ? 'mock' : undefined),
      profile: frame?.payload.source_profile
    },
    data: view.data,
    link: view.link,
    samples,
    timestamps: {
      hostUs: frame?.t_host_us, deviceMs: frame?.t_device_ms,
      receivedLocalTime: replaying ? undefined : view.lastReceived,
      cursorUs: options.replayCursorUs
    },
    detail: hasSample ? undefined : available ? '선택한 센서 그룹의 채널 값이 아직 없습니다.' : describeSensor(view).text
  }
}

export function readLiveChartSeries(
  state: AppState, command: Extract<GuiMcpCommand, { kind: 'get_live_chart_series' }>, connected: boolean, deadband: number
) {
  const { by, sourceId, sensorKind = 'shear', limit = TRACE_LEN, sampleView = 'display' } = command
  const source = graphItems(state, by, sensorKind).find(({ key }) => key === sourceId)
  if (!source) throw new GuiMcpError('TARGET_REQUIRED', '센서 종류와 일치하는 채널·그룹·보드 ID를 지정하세요.')
  const view = toView(state, connected, null, source.board)
  const live = isLive(view)
  // Keep a numeric MCP payload while preserving the graph’s recent frame window.
  const samples = live ? seriesOf(state, { by, kind: sensorKind }, sourceId).values
    .slice(-limit).filter((value) => value !== undefined) : []
  const collector = state.collectors.find(({ key }) => key === source.board)
  return {
    status: samples.length ? 'live_chart_series' : 'no_data',
    by, sourceId, label: source.label, boardKey: source.board, sensorKind, sampleView, unit: 'counts',
    ...(sampleView === 'display' ? { displayDeadbandCounts: deadband } : {}),
    samples, receiveRateHz: live ? receiveRate(collector?.frameTimes) : null,
    ...(samples.length ? {} : { detail: live ? '선택한 계열의 샘플이 아직 없습니다.' : describeSensor(view).text })
  }
}
