import { z } from 'zod'
import type { GuiMcpErrorCode } from './mcpGuiError.mjs'
import type { MyFeedbackPart } from './myFeedback'

export interface McpConnectionStatus {
  enabled: boolean
  status: 'off' | 'starting' | 'listening' | 'error'
  port: number
  transport: 'unix' | 'http'
  error?: string
  hasLocalAdapter: boolean
  lastRequestAt?: string
  /** clientInfo.name of the AI that sent lastRequestAt, display only: never used for authorization. */
  client?: string
}

/** Header carrying the adapter's MCP clientInfo.name to the GUI bridge. */
export const GUI_MCP_CLIENT_HEADER = 'x-tactile-mcp-client'

/** Display-safe MCP client name: letters, digits, space and .-_ only, at most 64 characters; anything else is undefined. */
export function guiMcpClientName(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const name = value.replace(/[^A-Za-z0-9 ._-]/g, '').replace(/\s+/g, ' ').trim().slice(0, 64).trim()
  return name || undefined
}

const mechanismOrientation = z.enum(['up', 'down', 'side'])
export type GuiMcpMechanismOrientation = z.infer<typeof mechanismOrientation>

interface GuiMcpMechanism {
  id: string
  name: string
  modelId?: string
  savedName?: string
  displayOrientation?: GuiMcpMechanismOrientation
  mount?: { parentMechanismId: string; link: string; positionMm: [number, number, number]; rotationDeg: [number, number, number] } | null
  feedbackMode?: 'auto' | 'manual' | 'source'
  feedbackSource?: string
  myFeedbackSources?: Record<string, string>
  feedbackSources: { id: string; origin: string; status: string }[]
}

export interface GuiMcpPanelBounds {
  x: number
  y: number
  width: number
  height: number
}

export interface GuiMcpPanel {
  id: string
  title: string
  kind: 'overlay' | 'view' | 'sidebar' | 'dialog' | 'confirmation' | 'native'
  dismissible: boolean
  bounds?: GuiMcpPanelBounds
  gridMode?: GuiMcpGridMode
  closeReason?: 'unsaved_edits' | 'operation_pending' | 'native_dialog'
}

const operationsTabs = ['scenario', 'library', 'gripper'] as const
export type GuiMcpOperationsTab = typeof operationsTabs[number]

export interface GuiMcpOperationsPanel {
  visible: boolean
  placement: 'sidebar' | 'dialog'
  width: number
  tab: GuiMcpOperationsTab
}

export interface GuiMcpContext {
  activeTab: { id: string; kind: string; name: string; refId?: string; view?: string } | null
  tabs: { id: string; kind: string; name: string }[]
  selectedMechanism: GuiMcpMechanism | null
  mechanisms: GuiMcpMechanism[]
  observedFeedbackSources?: { id: string; model: MyFeedbackPart['model']; origin: 'ros' | 'mock'; status: string }[]
  collectors: { boardKey: string; name: string; link: string | null }[]
  groups: { id: string; name: string; board: string; mechanismId?: string; link?: string; slotLink?: string }[]
  core: { mode: 'mock' | 'backend' | 'unknown'; connection: 'open' | 'ready' | 'closed' }
  modal: string | null
  openPanels: GuiMcpPanel[]
  activePanel: GuiMcpPanel | null
  replaying: boolean
  displayDeadbandCounts: number
  operationsPanel?: GuiMcpOperationsPanel
}

export interface GuiMcpSensorSelector {
  groupId?: string
  name?: string
  mechanismId?: string
}

const sensorSelector = z.strictObject({
  groupId: z.string().min(1).max(160).optional().describe('Exact sensor group ID from get_gui_context.'),
  name: z.string().min(1).max(160).optional().describe('Exact sensor group name. Use mechanismId to distinguish groups with the same name.'),
  mechanismId: z.string().min(1).max(160).optional().describe('Workspace mechanism ID from get_gui_context. Restrict selection to this mechanism.')
})

const sensorSampleView = z.enum(['raw', 'display'])
export type GuiMcpSensorSampleView = z.infer<typeof sensorSampleView>
export interface GuiMcpSensorSnapshotSelector extends GuiMcpSensorSelector {
  sampleView?: GuiMcpSensorSampleView
}

const sensorSnapshotSelector = sensorSelector.extend({
  sampleView: sensorSampleView.optional().describe('Raw values by default, or values after applying the GUI display deadband.')
})

const draftId = z.string().uuid().describe('Draft ID returned by prepare_my_mechanism')
const mechanismName = z.string().regex(/^[\w+\-가-힣]{1,40}$/)
const selectedName = mechanismName.optional().describe('Saved MY mechanism name. Omit to use the currently selected saved mechanism.')
const openInWorkspace = z.boolean().optional().describe('Open the saved MY mechanism in the main 3D workspace and report the outcome separately from the save.')
const mountJoint = z.string().regex(/^\w{1,122}_mount$/).optional().describe('Exact fixed mount joint name for a legacy saved mechanism without mount metadata.')
const axisPatches = {
  positionPatchMm: z.strictObject({ x: z.number().optional(), y: z.number().optional(), z: z.number().optional() }).optional().describe('Update only these XYZ axes in mm. Omitted axes keep their values.'),
  rotationPatchDeg: z.strictObject({ roll: z.number().optional(), pitch: z.number().optional(), yaw: z.number().optional() }).optional().describe('Update only these RPY axes in degrees. Omitted axes keep their values.')
}
const numericTriple = z.array(z.number()).length(3).transform(([a, b, c]): [number, number, number] => [a, b, c])
const mountFields = {
  mountLink: z.string().min(1).max(128).optional().describe('Exact URDF link from get_mechanism_model. Omit to keep the current link when editing.'),
  positionMm: numericTriple.optional().describe('Three numbers for the XYZ offset in millimeters in the mount link frame'),
  rotationDeg: numericTriple.optional().describe('Three numbers for URDF roll, pitch, yaw in degrees in the mount link frame')
}

const collectorKey = z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/).describe('Exact collector key from get_app_state.')
const workspaceMechanismId = z.string().min(1).max(160).describe('Exact workspace mechanism ID from get_gui_context.')
const workspaceMountTransform = { positionMm: mountFields.positionMm, rotationDeg: mountFields.rotationDeg }

const assemblyFields = {
  baseId: z.string().max(48).regex(/^(?:my:)?[\w+\-가-힣]+$/).describe('Base model ID from the catalog'),
  attachmentId: z.string().max(48).regex(/^(?:my:)?[\w+\-가-힣]+$/).describe('Model ID of the part to mount'),
  ...mountFields,
  mountLink: mountFields.mountLink.describe('Exact URDF link from get_mechanism_model. Omit for a known default.')
}

const manualGroupId = z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/).describe('Exact manual sensor group ID from get_gui_context.')
const manualGroupFields = {
  name: z.string().trim().min(1).max(24).optional(),
  channels: z.array(z.number().int().min(0).max(255)).min(1).max(64).describe('Unique board channels in grid order.'),
  rows: z.number().int().min(1).max(8),
  cols: z.number().int().min(1).max(8),
  sensorKind: z.enum(['shear', 'pressure', 'force', 'vibration', 'temperature']).optional()
}

export function canonicalGuiPanelId(id: string): string {
  if (id === 'device') return 'devices'
  if (id === 'my') return 'my_mechanisms'
  if (id === 'preset') return 'mechanism_presets'
  return id.includes(':') ? id : id.replaceAll('-', '_')
}

const dashboardId = z.string().min(1).max(384)
const dashboardTabId = dashboardId.optional().describe('Exact open tab ID from get_gui_context. Omit for the active tab.')
const dashboardCellId = dashboardId.describe('Exact cell ID from get_dashboard_layout.')
const chartKind = z.enum(['grid', 'graph', 'heatmap', 'bar', 'value'])
  .describe('Chart form: grid = 방향 격자 (shear vectors per cell), graph = |v| over time, heatmap, bar, value (|v| numbers).')
const gridMode = z.enum(['single', 'grid'])
  .describe('View: grid = 따로 보기 (each channel, or one graph line per channel), single = 한번에 보기 (one aggregate: 방향 격자 Σ vector, mean |v|, or graph group/board mean lines).')
export type GuiMcpGridMode = z.infer<typeof gridMode>
const dashboardEdit = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('set_gripper_graph'), visible: z.boolean(), deviceKey: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/).nullable().optional()
    .describe('Exact control device key from get_gripper_status; null selects automatically when unambiguous. Mechanism tabs only.') }),
  z.strictObject({ action: z.literal('add'), kind: chartKind, groupId: dashboardId, cellId: dashboardCellId.optional() }),
  z.strictObject({ action: z.literal('move'), cellId: dashboardCellId, targetId: dashboardCellId, zone: z.enum(['center', 'left', 'right', 'top', 'bottom']) }),
  z.strictObject({ action: z.literal('move_to_end'), cellId: dashboardCellId }),
  z.strictObject({ action: z.literal('split'), cellId: dashboardCellId, direction: z.enum(['right', 'down']) }),
  z.strictObject({ action: z.literal('resize_row'), rowId: dashboardId, height: z.number().positive().describe('Row height in CSS pixels.') }),
  z.strictObject({ action: z.literal('resize_split'), splitId: dashboardId, index: z.number().int().nonnegative().describe('Zero-based index of the first child adjacent to the divider.'), share: z.number().min(0).max(1) }),
  z.strictObject({ action: z.literal('set_kind'), cellId: dashboardCellId, kind: chartKind }),
  z.strictObject({ action: z.literal('set_grid_mode'), cellId: dashboardCellId, mode: gridMode }),
  z.strictObject({
    action: z.literal('set_channels'), cellId: dashboardCellId,
    channels: z.array(z.number().int().min(0).max(255)).min(1).max(64).nullable()
      .describe('Channels of the cell sensor group to show (groups[].channels of get_dashboard_layout); null = all. Not for graph cells (use set_graph).')
  }),
  z.strictObject({
    action: z.literal('set_sources'), cellId: dashboardCellId,
    sources: z.array(z.strictObject({
      groupId: dashboardId,
      channels: z.array(z.number().int().min(0).max(255)).min(1).max(64).nullable()
    })).min(1).max(8)
      .describe('Sensor groups shown in one non-graph chart, first = the cell group (groups[] of get_dashboard_layout); channels null = all. Replaces the list. Not for graph cells (use set_graph).')
  }),
  z.strictObject({ action: z.literal('remove'), cellId: dashboardCellId }),
  z.strictObject({
    action: z.literal('set_graph'), cellId: dashboardCellId,
    by: z.enum(['channel', 'group', 'board']),
    kind: z.enum(['shear', 'pressure', 'force', 'vibration', 'temperature']),
    items: z.array(dashboardId.nullable()).max(8).describe('Exact graph source IDs from get_dashboard_layout. A null keeps its color slot empty.')
  }),
  z.strictObject({ action: z.literal('reset') })
])
const floatingBounds = z.strictObject({
  x: z.number().min(0).optional(),
  y: z.number().min(0).optional(),
  width: z.number().positive().optional(),
  height: z.number().positive().optional()
}).refine((bounds) => Object.keys(bounds).length > 0, 'Provide at least one coordinate or dimension.')

export const guiMcpSchemas = {
  get_gui_context: z.strictObject({}),
  create_dashboard_tab: z.strictObject({}),
  show_gui_tab: z.strictObject({ tabId: dashboardId.describe('Exact open tab ID from get_gui_context.') }),
  show_dashboard_mini_mechanism: z.strictObject({}),
  get_dashboard_layout: z.strictObject({ tabId: dashboardTabId }),
  update_dashboard_layout: z.strictObject({ tabId: dashboardTabId, edit: dashboardEdit }),
  update_floating_widget: z.strictObject({
    panelId: dashboardId.describe('Exact floating widget ID with bounds in get_gui_context.openPanels.'),
    bounds: floatingBounds.optional().describe('Position relative to the widget area and dimensions, in CSS pixels.'),
    gridMode: gridMode.optional().describe('Display mode of a multi-channel sensor window.')
  }).refine(({ bounds, gridMode }) => Boolean(bounds || gridMode), 'Provide bounds or a sensor grid mode.'),
  list_mechanism_presets: z.strictObject({}),
  get_mechanism_model: z.strictObject({
    modelId: z.string().max(48).regex(/^(?:my:)?[\w+\-가-힣]+$/).describe('ID returned by list_mechanism_presets')
  }),
  prepare_my_mechanism: z.strictObject({
    ...assemblyFields,
    name: mechanismName.optional().describe('Suggested MY mechanism name for the save form')
  }),
  save_workspace_mechanism: z.strictObject({
    mechanismId: workspaceMechanismId,
    name: mechanismName.describe('New MY mechanism name. An existing name is rejected.')
  }),
  compose_save_my_mechanism: z.strictObject({
    ...assemblyFields,
    name: mechanismName.describe('Required name for the new MY mechanism'),
    openInWorkspace
  }),
  edit_saved_my_mechanism: z.strictObject({
    name: selectedName,
    mountJoint
  }),
  edit_save_my_mechanism: z.strictObject({
    sourceName: selectedName,
    name: mechanismName.describe('New name for the edited copy.'),
    mountJoint,
    ...axisPatches,
    openInWorkspace
  }),
  update_my_mechanism_draft: z.strictObject({
    draftId,
    ...mountFields,
    ...axisPatches,
    name: mechanismName.optional().describe('Change the name on the current draft')
  }),
  get_my_mechanism_draft: z.strictObject({ draftId }),
  cancel_my_mechanism_draft: z.strictObject({ draftId }),
  save_my_mechanism: z.strictObject({
    draftId,
    name: mechanismName.optional().describe('Save under this name. Omit to use the draft name.'),
    closeDraft: z.boolean().optional().describe('Close this draft after saving it.'),
    openInWorkspace
  }),
  replace_saved_my_mechanism: z.strictObject({
    draftId,
    closeDraft: z.boolean().optional().describe('Close this draft after saving it.'),
    openInWorkspace
  }),
  get_saved_my_mechanism: z.strictObject({ name: mechanismName.describe('Name of an existing MY mechanism') }),
  show_saved_my_mechanism: z.strictObject({ name: mechanismName.describe('Name of the saved MY mechanism to show in 3D') }),
  open_saved_my_mechanism_in_workspace: z.strictObject({ name: mechanismName.describe('Name of the saved MY mechanism to open in the main workspace 3D tab') }),
  show_mock_tip_sensor: z.strictObject({
    name: selectedName,
    tip: z.union([z.literal(1), z.literal(2)]).describe('AG-160-95 URDF fingertip number'),
    openInWorkspace: z.boolean().optional().describe('Open this saved MY mechanism in the workspace first, then show its mock fingertip monitor.')
  }),
  get_live_chart_series: z.strictObject({
    by: z.enum(['channel', 'group', 'board']),
    sourceId: z.string().min(1).max(384).describe('Exact boardKey:channel, sensor group ID, or board key, according to by.'),
    sensorKind: z.enum(['shear', 'pressure', 'force', 'vibration', 'temperature']).optional(),
    limit: z.number().int().min(1).max(150).optional().describe('Number of most recent buffered samples, default 150.'),
    sampleView: z.enum(['raw', 'display']).optional().describe('Defaults to display, matching the chart deadband.')
  }),
  show_collector_dashboard: z.strictObject({ boardKey: collectorKey }),
  rename_sensor_board: z.strictObject({ boardKey: collectorKey, name: z.string().trim().min(1).max(24) }),
  remove_sensor_board: z.strictObject({ boardKey: collectorKey }),
  show_sensor_view: sensorSnapshotSelector.extend({
    includeSnapshot: z.boolean().optional().describe('Return the current GUI samples with the opened tab.')
  }),
  get_gui_sensor_snapshot: sensorSnapshotSelector,
  show_sensor_monitor_3d: sensorSnapshotSelector,
  get_display_deadband: z.strictObject({}),
  set_display_deadband: z.strictObject({
    counts: z.number().int().min(0).max(100).describe('Display threshold in raw sensor counts. Set 0 to reset to the default.')
  }),
  create_sensor_group: z.strictObject({
    boardKey: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/).describe('Exact key of a connected collector with available channels.'),
    ...manualGroupFields
  }),
  update_sensor_group: z.strictObject({
    groupId: manualGroupId,
    ...z.strictObject(manualGroupFields).partial().shape
  }),
  assign_sensor_group: z.strictObject({ groupId: manualGroupId, mechanismId: workspaceMechanismId }),
  open_sensor_placement: z.strictObject({ groupId: manualGroupId, mechanismId: workspaceMechanismId }),
  attach_sensor_group: z.strictObject({
    groupId: manualGroupId,
    mechanismId: z.string().min(1).max(160),
    placement: z.literal('default').optional().describe(
      'Attach at the next free default spot of an ORCA hand (thumb, index, middle, ring, pinky fingertip pads, then palm) ' +
      'or AG95 gripper (left tip inner face center, then right), built-in or inside a saved MY 기구 (e.g. a gripper on an arm); ' +
      'spots other sensors or saved sensor plates sit on are skipped. Omit link, face, positionMm and rotationDeg with it.'
    ),
    link: z.string().min(1).max(128).optional().describe('Exact URDF link from get_mechanism_model. Required without placement.'),
    face: z.enum(['+X', '-X', '+Y', '-Y', '+Z', '-Z']).optional().describe('Required without placement.'),
    positionMm: numericTriple.optional().describe('XYZ position in millimeters in the selected link frame. Required without placement.'),
    rotationDeg: numericTriple.optional().describe('XYZ Euler rotation in degrees in the selected link frame. Required without placement.')
  }),
  unassign_sensor_group: z.strictObject({ groupId: manualGroupId }),
  remove_sensor_group: z.strictObject({ groupId: manualGroupId }),
  open_recording_at: z.strictObject({
    recordingId: z.string().regex(/^[\w-]{1,128}$/).describe('Backend recording ID from search_recording_events.'),
    eventIndex: z.number().int().nonnegative().describe('Zero-based event_index from search_recording_events. This is the original recording offset.')
  }),
  open_recording: z.strictObject({
    recordingId: z.string().regex(/^[\w-]{1,128}$/).describe('Exact ID of a completed backend recording.')
  }),
  play_recording: z.strictObject({}),
  pause_recording: z.strictObject({}),
  seek_recording: z.strictObject({
    atUs: z.number().int().nonnegative().describe('Elapsed microseconds in the loaded recording or event window.')
  }),
  export_recording_csv: z.strictObject({}),
  import_recording_csv: z.strictObject({
    source: z.enum(['csv', 'file', 'folder']).optional()
      .describe('csv (default): a saved sensor CSV folder. file: session.json, events.jsonl, sensor_*.csv or an exported .json. folder: a recording folder.')
  }),
  return_to_live: z.strictObject({}),
  open_gui_panel: z.strictObject({
    panel: z.enum(['my_mechanisms', 'mechanism_presets', 'devices', 'profiles', 'recordings', 'operations', 'ros_settings',
      'app_settings', 'mcp_settings', 'device_settings', 'mechanism_settings', 'sensor_settings', 'sensor_wizard', 'exhibit', 'mechanism_menu'])
  }),
  update_operations_panel: z.strictObject({
    placement: z.enum(['sidebar', 'dialog']).optional().describe('Dock operations on the right beside the 3D workspace, or display it as a dialog.'),
    width: z.number().positive().optional().describe('Desired sidebar width in CSS pixels. The GUI returns the width applied within the current window limits.'),
    tab: z.enum(operationsTabs).optional().describe('Show scenario execution and recovery, scenario registration and editing, or gripper and correction controls.')
  }).refine(({ placement, width, tab }) => placement !== undefined || width !== undefined || tab !== undefined, 'Provide placement, width or tab.')
    .meta({ anyOf: [{ required: ['placement'] }, { required: ['width'] }, { required: ['tab'] }] }),
  close_gui_panel: z.strictObject({
    panel: z.string().min(1).max(384).describe('Exact ID from get_gui_context.openPanels, top, or all.'),
    discardUnsaved: z.boolean().optional().describe('Discard unsaved GUI edits only when the user explicitly requests it.')
  }),
  close_gui_tab: z.strictObject({
    tabId: z.string().min(1).max(160).describe('Exact open tab ID from get_gui_context, or all.')
  }),
  add_preset_mechanism: z.strictObject({
    modelId: z.enum(['nova2', 'ag95', 'orca-left']).describe('Built-in preset ID from list_mechanism_presets.')
  }),
  show_workspace_mechanism: z.strictObject({
    mechanismId: workspaceMechanismId,
    view: z.enum(['mechanism', 'dashboard']).optional().describe('3D mechanism view by default, or its dashboard.')
  }),
  set_workspace_mechanism_orientation: z.strictObject({
    mechanismId: workspaceMechanismId,
    orientation: mechanismOrientation.describe('Orientation of the standalone 3D model in its viewer.')
  }),
  rename_workspace_mechanism: z.strictObject({ mechanismId: workspaceMechanismId, name: z.string().trim().min(1).max(24) }),
  assign_mechanism_feedback: z.strictObject({
    mechanismId: workspaceMechanismId,
    partId: z.string().regex(/^[A-Za-z0-9_]{1,256}$/).optional().describe('Required for a saved MY mechanism. Exact partId from get_mechanism_model.feedbackParts. Omit for a standalone preset.'),
    source: z.string().regex(/^(robot|gripper):[A-Za-z0-9_-]{1,64}$/).optional().describe('Compatible observed feedback source from get_gui_context. Provide this or mode.'),
    mode: z.enum(['auto', 'manual']).optional().describe('Manual preview or automatic feedback for a standalone preset. Provide this or source.')
  }).meta({
    oneOf: [{ required: ['source'] }, { required: ['mode'] }],
    not: { required: ['partId', 'mode'], properties: { mode: { const: 'auto' } } }
  }),
  fill_my_mechanism_sensor_slot: z.strictObject({
    mechanismId: workspaceMechanismId,
    slotLink: z.string().min(1).max(128).describe('Exact saved MY sensor plate link from get_mechanism_model.sensorSlots.'),
    boardKey: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/).describe('Connected board key that has the plate channels.'),
    reuseGroupId: manualGroupId.optional().describe('Exact existing group to explicitly move or reshape if it already owns all plate channels.')
  }),
  attach_workspace_mechanism: z.strictObject({
    parentMechanismId: workspaceMechanismId,
    childMechanismId: workspaceMechanismId,
    link: z.string().min(1).max(128).describe('Exact parent URDF link from get_mechanism_model.'),
    ...workspaceMountTransform
  }),
  update_workspace_mount: z.strictObject({
    childMechanismId: workspaceMechanismId,
    ...workspaceMountTransform
  }),
  detach_workspace_mechanism: z.strictObject({ childMechanismId: workspaceMechanismId }),
  remove_workspace_mechanism: z.strictObject({
    mechanismId: z.string().min(1).max(160).describe('Exact workspace mechanism ID from get_gui_context.')
  })
}

export type GuiMcpCommand = {
  [K in keyof typeof guiMcpSchemas]: { kind: K } & z.infer<(typeof guiMcpSchemas)[K]>
}[keyof typeof guiMcpSchemas]

export type GuiMcpSensorGroupCommand = Extract<GuiMcpCommand, { kind:
  'create_sensor_group' | 'update_sensor_group' | 'assign_sensor_group' | 'attach_sensor_group' | 'unassign_sensor_group' | 'remove_sensor_group'
}>

export type GuiMcpWorkspaceMountCommand = Extract<GuiMcpCommand, { kind:
  'attach_workspace_mechanism' | 'update_workspace_mount' | 'detach_workspace_mechanism'
}>

export type GuiMcpDashboardEdit = z.infer<typeof dashboardEdit>
export type GuiMcpFloatingWidgetEdit = Omit<Extract<GuiMcpCommand, { kind: 'update_floating_widget' }>, 'kind' | 'panelId'>

export type GuiMcpPlaybackCommand = { kind: 'play_recording' } | { kind: 'pause_recording' }
  | Extract<GuiMcpCommand, { kind: 'seek_recording' }>

export type GuiMcpReply = { ok: true; result: unknown } | { ok: false; error: string; code?: GuiMcpErrorCode }

export function parseGuiMcpCommand(value: unknown): GuiMcpCommand {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid GUI command')
  const { kind, ...args } = value as Record<string, unknown>
  if (typeof kind !== 'string' || !Object.hasOwn(guiMcpSchemas, kind)) throw new Error('Unknown GUI command')
  const schema = guiMcpSchemas[kind as keyof typeof guiMcpSchemas]
  const parsed = schema.safeParse(args)
  if (!parsed.success) {
    const issues = parsed.error.issues.map((issue) => `${issue.path.join('.') || 'arguments'}: ${issue.message}`)
    throw new Error(issues.join(', '))
  }
  if (kind === 'update_my_mechanism_draft' && ((args.positionMm !== undefined && args.positionPatchMm !== undefined) ||
    (args.rotationDeg !== undefined && args.rotationPatchDeg !== undefined))) {
    throw new Error('Use either a full coordinate array or an axis patch for each transform.')
  }
  if (kind === 'edit_save_my_mechanism' && ![args.positionPatchMm, args.rotationPatchDeg].some((patch) => patch && Object.keys(patch).length)) {
    throw new Error('Provide at least one position or rotation axis to edit.')
  }
  if (kind === 'update_sensor_group' && Object.keys(parsed.data).every((key) => key === 'groupId')) {
    throw new Error('Provide at least one sensor group field to update.')
  }
  if (kind === 'attach_sensor_group') {
    const given = [args.link, args.face, args.positionMm, args.rotationDeg].filter((value) => value !== undefined).length
    if (args.placement === 'default' && given) throw new Error('Omit link, face, positionMm and rotationDeg with placement default.')
    if (args.placement === undefined && given < 4) throw new Error('Provide link, face, positionMm and rotationDeg, or placement default.')
  }
  if (kind === 'update_workspace_mount' && args.positionMm === undefined && args.rotationDeg === undefined) {
    throw new Error('Provide a position or rotation to update.')
  }
  if (kind === 'assign_mechanism_feedback') {
    if ((args.mode === undefined) === (args.source === undefined)) throw new Error('Provide exactly one feedback mode or source.')
    if (args.partId !== undefined && args.mode === 'auto') throw new Error('Auto mode is only available for standalone presets.')
  }
  return { kind, ...parsed.data } as GuiMcpCommand
}

export function guiMcpPort(value: string | undefined): number {
  const port = value === undefined ? 8766 : Number(value)
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('TACTILE_MCP_GUI_PORT must be between 1024 and 65535')
  return port
}

export function validGuiMcpToken(value: string): boolean {
  return /^[A-Za-z0-9_-]{32,256}$/.test(value)
}
