import type { GuiMcpCommand, GuiMcpSensorGroupCommand } from '../../../../shared/mcpGui.mjs'
import { GuiMcpError } from '../../../../shared/mcpGuiError.mjs'
import { lastSensorNumber, nameProblem, slotSource, visualOf, type Action, type AppState, type Mount, type SensorGroup } from '../../state/app'

interface GroupChange {
  groupId: string
  actions: Action[]
  expected: SensorGroup | null
}

function manualGroups(state: AppState): SensorGroup[] {
  return state.manualGroups ?? state.groups.filter((group) => !group.product)
}

export function sensorGroupMechanismModel(state: AppState, mechanismId: string) {
  const mechanism = state.mechanisms.find((item) => item.id === mechanismId)
  const model = mechanism && visualOf(mechanism)
  if (!model) throw new GuiMcpError('MODEL_NOT_FOUND', '작업 공간에서 표시할 수 있는 기구를 지정하세요.')
  return model
}

function checkBoard(state: AppState, installedBoards: ReadonlySet<string>, board: string): void {
  if (installedBoards.has(board) || state.groups.some((group) => group.board === board && group.product)) {
    throw new GuiMcpError('INVALID_ARGUMENTS', '제품 프로필이 적용된 보드는 제품 설치 설정에서 변경하세요.')
  }
}

export function planMySensorSlotFill(
  state: AppState, installedBoards: ReadonlySet<string>,
  command: Extract<GuiMcpCommand, { kind: 'fill_my_mechanism_sensor_slot' }>,
  modelId: string, sensor: MySensorInfo
) {
  const { mechanismId, boardKey: board, reuseGroupId, slotLink } = command
  if (!modelId.startsWith('my:') || sensorGroupMechanismModel(state, mechanismId) !== modelId || sensor.link !== slotLink) {
    throw new GuiMcpError('MODEL_NOT_FOUND', '작업 공간의 MY 기구와 저장된 센서 자리를 확인하세요.')
  }
  checkBoard(state, installedBoards, board)
  const existing = state.groups.find((group) => group.mechanismId === mechanismId && group.slot === slotLink)
  if (existing?.board === board && (reuseGroupId === undefined || existing.id === reuseGroupId) &&
      existing.rows === sensor.rows && existing.cols === sensor.cols && existing.channels.length === sensor.channels.length &&
      existing.channels.every((channel, index) => channel === sensor.channels[index])) return null
  const collector = state.collectors.find(({ key }) => key === board)
  if (collector?.link !== 'connected' && collector?.link !== 'no_data') {
    throw new GuiMcpError('INVALID_ARGUMENTS', '채널이 확인된 수집 보드를 먼저 연결하세요.')
  }
  const source = slotSource(state, mechanismId, sensor, board)
  if (source.kind === 'blocked') throw new GuiMcpError('INVALID_ARGUMENTS', source.reason)
  if (reuseGroupId !== undefined && (source.kind !== 'take' || source.group.id !== reuseGroupId)) {
    throw new GuiMcpError('INVALID_ARGUMENTS', '센서 자리와 채널이 일치하는 그룹을 지정하세요.')
  }
  if (source.kind === 'take' && (source.moves || source.reshape) && reuseGroupId === undefined) {
    throw new GuiMcpError('TARGET_REQUIRED', '이동하거나 재배치할 센서 그룹 ID를 지정하세요: ' + source.group.id)
  }
  return { type: 'slots/fill', mechanismId, fills: [{ sensor, board }] } satisfies Action
}

function checkConfiguration(state: AppState, groups: SensorGroup[], group: SensorGroup, previous?: SensorGroup): void {
  const others = [...groups, ...state.groups.filter((item) => item.product)].filter(({ id }) => id !== group.id)
  const problem = nameProblem(group.name, others.map(({ name }) => name))
  if (problem) throw new GuiMcpError('INVALID_ARGUMENTS', problem)
  const { channels, rows, cols, board } = group
  if (!channels.length || new Set(channels).size !== channels.length || channels.length > rows * cols) {
    throw new GuiMcpError('INVALID_ARGUMENTS', '격자 칸 수 이내에서 중복 없는 채널을 지정하세요.')
  }
  if (!previous && channels.length !== rows * cols) {
    throw new GuiMcpError('INVALID_ARGUMENTS', '새 센서의 격자 칸을 모두 채우세요.')
  }
  const collector = state.collectors.find(({ key }) => key === board)
  if (!previous && collector?.link !== 'connected' && collector?.link !== 'no_data') {
    throw new GuiMcpError('INVALID_ARGUMENTS', '채널이 확인된 수집 보드를 먼저 연결하세요.')
  }
  if (channels.some((channel) => !collector?.channels.includes(channel) && !previous?.channels.includes(channel))) {
    throw new GuiMcpError('INVALID_ARGUMENTS', '수집 보드에서 확인되지 않은 채널이 있습니다.')
  }
  const occupied = new Set(groups.filter(({ board: key, id }) => key === board && id !== group.id).flatMap(({ channels }) => channels))
  if (channels.some((channel) => occupied.has(channel))) {
    throw new GuiMcpError('INVALID_ARGUMENTS', '같은 보드의 다른 센서가 사용하는 채널이 있습니다.')
  }
}

function samePlacement(group: SensorGroup, mechanismId: string, mount: Mount): boolean {
  const current = group.mount
  return group.mechanismId === mechanismId && current?.link === mount.link && current.face === mount.face &&
    current.position.every((value, index) => value === mount.position[index]) &&
    current.rotation.every((value, index) => value === mount.rotation[index])
}

export function planSensorGroupChange(
  state: AppState,
  installedBoards: ReadonlySet<string>,
  command: GuiMcpSensorGroupCommand,
  verifiedModel?: string
): GroupChange {
  const groups = manualGroups(state)
  if (command.kind === 'create_sensor_group') {
    const { boardKey: board, channels, rows, cols, sensorKind } = command
    checkBoard(state, installedBoards, board)
    const groupId = `S${lastSensorNumber(state) + 1}`
    const name = command.name ?? groupId
    const kinds = sensorKind ? Object.fromEntries(channels.map((channel) => [channel, sensorKind])) : {}
    const fields = { board, channels, rows, cols, kinds, mechanismId: null, link: null }
    const expected = { ...fields, id: groupId, name }
    checkConfiguration(state, groups, expected)
    const actions: Action[] = [{ type: 'groups/add', groups: [fields] }]
    if (name !== groupId) actions.push({ type: 'groups/update', id: groupId, patch: { name } })
    return { groupId, actions, expected }
  }

  const { groupId } = command
  const group = groups.find(({ id }) => id === groupId)
  if (!group) throw new GuiMcpError('INVALID_ARGUMENTS', '작업 공간에서 수동 센서 그룹을 찾을 수 없습니다.')
  checkBoard(state, installedBoards, group.board)
  if (command.kind === 'remove_sensor_group') {
    return { groupId, actions: [{ type: 'groups/remove', id: groupId }], expected: null }
  }

  let patch: Partial<SensorGroup>
  if (command.kind === 'update_sensor_group') {
    const channels = command.channels ?? group.channels
    const rows = command.rows ?? group.rows
    const cols = command.cols ?? group.cols
    if (group.slot && (rows !== group.rows || cols !== group.cols)) {
      throw new GuiMcpError('INVALID_ARGUMENTS', 'MY 기구에 저장된 센서판의 격자 크기는 배정을 해제한 뒤 변경하세요.')
    }
    const kinds = { ...group.kinds }
    for (const channel of group.channels) if (!channels.includes(channel)) delete kinds[channel]
    const { sensorKind } = command
    if (sensorKind) for (const channel of channels) kinds[channel] = sensorKind
    patch = { name: command.name ?? group.name, channels, rows, cols, kinds }
    checkConfiguration(state, groups, { ...group, ...patch }, group)
  } else if (command.kind === 'assign_sensor_group') {
    const { mechanismId } = command
    sensorGroupMechanismModel(state, mechanismId)
    patch = mechanismId === group.mechanismId ? {} : { mechanismId, link: null, mount: null, slot: null }
  } else if (command.kind === 'attach_sensor_group') {
    const { mechanismId, link, face, positionMm, rotationDeg } = command
    // placement default is resolved to an explicit mount (McpGui) before it gets here.
    if (!link || !face || !positionMm || !rotationDeg) throw new GuiMcpError('INVALID_ARGUMENTS', '부착 링크·면·위치·회전을 지정하세요.')
    if (sensorGroupMechanismModel(state, mechanismId) !== verifiedModel) {
      throw new GuiMcpError('OUTCOME_UNKNOWN', '기구의 모델이 변경되었습니다. 다시 확인하세요.')
    }
    const mount = { link, face, position: positionMm, rotation: rotationDeg }
    patch = { mechanismId, link, mount, slot: samePlacement(group, mechanismId, mount) ? group.slot : null }
  } else {
    patch = { mechanismId: null, link: null, mount: null, slot: null }
  }
  return { groupId, actions: [{ type: 'groups/update', id: groupId, patch }], expected: { ...group, ...patch } }
}

export function readSensorGroupChange(state: AppState, change: GroupChange): SensorGroup | null {
  const group = manualGroups(state).find(({ id }) => id === change.groupId) ?? null
  const { expected } = change
  if (!group && !expected) return null
  if (!group || !expected || Object.entries(expected).some(([key, value]) => JSON.stringify(group[key as keyof SensorGroup]) !== JSON.stringify(value))) {
    throw new GuiMcpError('OUTCOME_UNKNOWN', '작업 공간에서 센서 그룹 변경 결과를 확인하지 못했습니다.')
  }
  return group
}
