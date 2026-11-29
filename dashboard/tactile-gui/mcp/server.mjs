import { request } from 'node:http'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { CallToolRequestSchema, ErrorCode, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { z } from 'zod'
import { GUI_MCP_CLIENT_HEADER, guiMcpClientName, guiMcpPort, guiMcpSchemas, parseGuiMcpCommand, validGuiMcpToken } from '../src/shared/mcpGui.mts'
import { GuiMcpError, guiMcpErrorInfo } from '../src/shared/mcpGuiError.mts'
import { coreTools, managedDesktop, relayGuiCommand } from './core.mjs'

const guiDescriptions = {
  get_gui_context: 'Read the current tactile-gui screen, selected mechanism, workbench models and sensors, all open GUI panels (topmost first, with close status), any MY draft or preview, and backend mode. observedFeedbackSources lists observed ROS or mock sources by model. Saved MY workspace mechanisms include their current per-part selections in myFeedbackSources. Use this for “the selected mechanism” or “the open draft”.',
  show_gui_tab: 'Activate an already open tab by exact ID from get_gui_context, preserving its current view.',
  show_dashboard_mini_mechanism: 'Open the active dashboard’s 조작창 (the GUI controls of its mechanism; no separate 3D window). Returns the panel ID and its bounds; the panel has a fixed place and cannot be moved with update_floating_widget. No hardware command is sent.',
  create_dashboard_tab: 'Open a new blank custom dashboard, as with the GUI add-tab button. Returns its tab ID and layout.',
  get_dashboard_layout: 'Read the active or exact open tab dashboard layout, including row, split and cell IDs, available sensor groups and graph sources. Mechanism tabs also report the gripper command-target history and seriesFresh, which indicates whether the current connection has received gripper state.',
  update_dashboard_layout: 'Edit one dashboard widget, graph series selection, split or row. Read get_dashboard_layout first for exact IDs. Every chart has the same view toggle: set_grid_mode grid (따로 보기, per channel) or single (한번에 보기, one aggregate; for a graph it switches channel lines and group mean lines and refills the lines). set_channels picks the shown channels of a non-graph chart; set_sources sets the sensor groups (up to 8, first = the cell group) and their channels drawn in one non-graph chart, and 한번에 보기 then shows one aggregate per group. Center moves swap positions; edge moves split the target. Resets restore the GUI default. set_gripper_graph adds or hides a command-target history row on a mechanism dashboard (also in full screen); deviceKey selects an exact gripper or null restores automatic selection. get_dashboard_layout reports its settings and received target history. Changes display layout only.',
  update_floating_widget: 'Move or resize an open 3D sensor window (the dashboard 조작창, dashboard-controls:*, is fixed and cannot be moved). For a multi-channel sensor, set gridMode to show individual channels or the aggregate. Use the exact panel ID from get_gui_context. Bounds are in CSS pixels.',
  list_mechanism_presets: 'List the mechanism models available in the running tactile-gui, including built-in presets and saved MY mechanisms.',
  get_mechanism_model: 'Inspect one mechanism model, including its valid URDF mount links. An explicitly selected MY model also returns saved sensor slots and feedbackParts with exact partId values, compatible models and joint maps. Use the exact model ID from list_mechanism_presets.',
  prepare_my_mechanism: 'Only when the user explicitly requests a new MY mechanism draft, open its editable 3D preview and return its draftId. For a Nova 2 base and AG-160-95 attachment use baseId nova2 and attachmentId ag95. This only prepares a draft.',
  edit_saved_my_mechanism: 'Open a saved MY mechanism for editing its existing mount transform in 3D. Omit name for the currently selected saved mechanism. Returns draftId and the existing XYZ and RPY.',
  edit_save_my_mechanism: 'Change specified mount axes of a saved MY mechanism and save a verified copy under a new name in one call. Omit sourceName to use the current selection or saved preview. Set openInWorkspace for save-and-show.',
  update_my_mechanism_draft: 'Edit an open draft by draftId. Use positionPatchMm or rotationPatchDeg to change individual axes without resetting the others. Use absolute values in mm or URDF roll, pitch, yaw degrees.',
  get_my_mechanism_draft: 'Read the current open draft by draftId, including its current mount values and proposed save name.',
  cancel_my_mechanism_draft: 'Close the MCP draft with the specified ID and discard unsaved changes. This affects only that draft.',
  save_my_mechanism: 'Only on an explicit MY save request, save the open draft under a new MY mechanism name and return the disk-verified result. Set openInWorkspace for save-and-show, or closeDraft to close without opening 3D.',
  replace_saved_my_mechanism: 'Replace the original MY mechanism of a reopened saved draft only when the user explicitly requests replacement. Refuses if the saved version changed after the draft was opened. Set openInWorkspace to show the updated model.',
  save_workspace_mechanism: 'Save the explicitly requested workspace mechanism as a new MY mechanism. Includes its current displayed joint pose, mounted mechanism, attached sensors and portable joint maps for supported ROS feedback parts. Workspace source selections stay in the workspace. Existing names are rejected.',
  compose_save_my_mechanism: 'Only when the user explicitly requests saving a new MY mechanism, mount and save it as a separate model file. For workspace mounting use attach_workspace_mechanism. Use nova2 and ag95 for Nova 2 and AG-160-95. Set openInWorkspace for save-and-show. Returns disk-verified values. Existing names are rejected.',
  get_saved_my_mechanism: 'Read the actual stored name and mount values of a MY mechanism from its saved files. Use the save name to verify an earlier save.',
  show_saved_my_mechanism: 'Open the saved MY mechanism by name in a 3D preview. Returns after the saved model has rendered.',
  open_saved_my_mechanism_in_workspace: 'Open a saved MY mechanism in the main workspace 3D tab. Reuse a matching workspace mechanism or add it if missing. Returns after the model has rendered in the main workspace.',
  show_mock_tip_sensor: 'In the built-in mock GUI, show a live simulated 2×2 sensor on AG-160-95 tip 1 or 2. Set openInWorkspace to open the saved mechanism and show its sensor in one call. Omit name for the selected saved mechanism.',
  get_live_chart_series: 'Read the recent live chart magnitudes and GUI receive rate for an exact channel, group, or board. The display view matches the GUI deadband. Does not open a tab, change settings or request data from a device.',
  rename_sensor_board: 'Change the GUI display name for an exact collector board key. The key and saved configuration are unchanged. The name applies to the current app session.',
  remove_sensor_board: 'Remove an explicitly requested disconnected collector board from the app, with every sensor group on it (and their mechanism attachments). First use disconnect_sensor if needed. Boards with active product-profile groups are rejected. Saved MY plates and product profiles are preserved.',
  show_collector_dashboard: 'Open or focus the live dashboard for an exact collector board key from get_app_state. Uses the board tab and its own layout.',
  show_sensor_view: 'Open the chart for an existing GUI sensor group. Set includeSnapshot to open the chart and read its samples in one call. Samples are raw by default. Set sampleView to display to apply the GUI deadband. Use groupId from get_gui_context, or its exact name (optionally qualified by mechanismId). Omit the target to use the active sensor or a unique group on the selected mechanism.',
  create_sensor_group: 'Create a manual sensor group with its board and cell mapping. Returns its group ID and workspace save status.',
  update_sensor_group: 'Update an existing manual sensor group by ID. Returns the resulting group and workspace save status.',
  assign_sensor_group: 'Assign a manual sensor group to a workspace mechanism without choosing a 3D placement. Assignment to the same mechanism retains its existing placement.',
  open_sensor_placement: 'Open the interactive 3D placement editor for an exact manual group and mechanism. Opening the editor does not change the workspace. For known coordinates, use attach_sensor_group.',
  attach_sensor_group: 'Mount a manual sensor group on a mechanism link with explicit XYZ and roll, pitch, yaw, or with placement default at the next free default spot of an ORCA hand or AG95 gripper, built-in or inside a saved MY 기구 (the result names it in defaultSpot).',
  unassign_sensor_group: 'Detach a manual sensor group from its mechanism without deleting the group.',
  remove_sensor_group: 'Remove a manual sensor group from the workspace by ID.',
  show_sensor_monitor_3d: 'Open the selected live sensor group in the mechanism 3D monitor and return its initial snapshot when available. Samples are raw by default. Set sampleView to display to apply the GUI deadband.',
  get_gui_sensor_snapshot: 'Read samples from the GUI for an existing sensor group, including active replay. Samples are raw by default. Set sampleView to display to apply the GUI deadband. Uses the same selector as show_sensor_view and does not poll a device.',
  get_display_deadband: 'Read the current GUI sensor display deadband in raw sensor counts.',
  set_display_deadband: 'Set the display deadband for sensor cells and charts in raw sensor counts (0–100). Set 0 to reset. This only affects the display during the current app session.',
  open_recording_at: 'Open a recorded event from search_recording_events in the GUI playback view. Pass its recording ID and zero-based event_index. The recording opens paused at that event and shows recorded sensor readings and 3D equipment feedback when available.',
  open_recording: 'Open a completed Core recording in the GUI at its beginning, paused. Plays sensor data and recorded 3D arm and gripper feedback, including recordings with only equipment feedback.',
  play_recording: 'Start playing the recording already loaded in the GUI.',
  pause_recording: 'Pause the recording already loaded in the GUI and return its cursor.',
  seek_recording: 'Seek the loaded recording to an elapsed microsecond position in its current playback window.',
  export_recording_csv: 'Open the desktop save dialog and export the loaded full recording as session.json and sensor CSV files.',
  import_recording_csv: 'Open the desktop file dialog and replay the picked recording on screen. source csv (default) picks a sensor CSV folder; file picks session.json, events.jsonl, sensor_*.csv or an exported .json; folder picks a backend or CSV recording folder. Original records can include 3D feedback. CSV contains sensor data only.',
  return_to_live: 'Leave recording playback and return to the live GUI workspace.',
  open_gui_panel: 'Open a tactile-gui panel and verify it is visible. Reuse the panel ID from get_gui_context. The operations panel uses its current sidebar or dialog placement. The ros_settings panel displays ROS observation and driver-start settings.',
  update_operations_panel: 'Change the operations panel placement, sidebar width in CSS pixels, or tab. Use scenario for execution and recovery, library for registration and editing, or gripper for manual and correction controls. Supply at least one field. Preserves whether the panel is open; use open_gui_panel to open it. Returns visible, placement, width and tab. Placement and width are stored locally. Changing the view sends no equipment commands.',
  close_gui_panel: 'Close the exact panel ID from get_gui_context.openPanels, or use top or all. Confirmations are cancelled. Set discardUnsaved only if the user explicitly requests discarding changes. Reports remaining panels and any blocker.',
  close_gui_tab: 'Close an exact workspace tab by ID from get_gui_context, or use all. Closing tabs preserves their underlying models and sensors.',
  add_preset_mechanism: 'Add one built-in preset as a separate workspace mechanism and open its 3D tab. Returns the new mechanism ID after rendering.',
  show_workspace_mechanism: 'Open or focus the exact existing workspace mechanism in its 3D view or dashboard. Reuses the existing tab and does not add a model.',
  set_workspace_mechanism_orientation: 'Focus an exact workspace mechanism in its own 3D tab and orient its model up, down, or side for this app session. Use update_workspace_mount for mounted angles. This only changes the viewer.',
  rename_workspace_mechanism: 'Rename an existing workspace mechanism by exact ID. Keeps its mount and sensor configuration.',
  assign_mechanism_feedback: 'Assign a compatible observed ROS or mock source from get_gui_context to an exact workspace mechanism, or select manual preview. For a saved MY mechanism, use the exact partId from get_mechanism_model and select a source or manual mode for that part. Standalone presets omit partId and also support auto mode. Changes workspace display feedback only.',
  fill_my_mechanism_sensor_slot: 'Only on an explicit MY mechanism request, fill a saved MY sensor plate from an identified board. Get exact slotLink and channel mapping with get_mechanism_model. Use reuseGroupId only when asked to move or reshape the exact existing group.',
  attach_workspace_mechanism: 'Mount an existing workspace mechanism (e.g. a gripper) to a link of another existing workspace mechanism (e.g. Nova 2 Link6). Use exact IDs from get_gui_context; add a missing built-in preset only as needed. This changes workspace layout only.',
  update_workspace_mount: 'Update XYZ in mm and/or roll, pitch, yaw in degrees of an already mounted workspace mechanism. Omitted transforms retain their current values.',
  detach_workspace_mechanism: 'Detach a mounted workspace mechanism by its exact child ID. Both mechanisms remain in the workspace.',
  remove_workspace_mechanism: 'Remove the exact mechanism ID from the workspace. Sensors become unassigned and child models detach. Refuses an active control connection. Does not delete saved MY files.'
}

async function requestOperatorApproval(operation, signal, timeout) {
  if (!server.getClientCapabilities()?.elicitation?.form) {
    throw new GuiMcpError('APPROVAL_UNAVAILABLE', 'The MCP client does not support confirmation forms')
  }
  const details = JSON.stringify(operation, null, 2)
  if (Buffer.byteLength(details, 'utf8') > 16 * 1024) {
    throw new GuiMcpError('APPROVAL_INVALID', 'The operation details are too large for confirmation')
  }
  let prompt = 'Review this MCP operation. Execute it once?'
  if (operation.kind === 'ros/request' && operation.body?.action === 'start_discovered') {
    prompt = 'Starting the selected ROS driver can move equipment. Is the equipment idle, and do you want to start this driver once?'
  } else if (operation.kind === 'control/recovery' && operation.body?.action === 'start') {
    prompt = 'Are the exact robot and gripper idle and their surroundings clear? Recover them once according to observed state. This never resumes scenarios or correction, opens the gripper, or initializes it.'
  } else if (operation.kind === 'firmware/upload') {
    prompt = 'This upload replaces the firmware and restarts the selected sensor board. Upload this firmware once?'
  } else if (operation.kind === 'diagnostic/request' && operation.body?.action === 'start') {
    prompt = 'A FULL recheck pauses sensor collection. Run one recheck on this exact sensor?'
  } else if (operation.kind === 'diagnostic/request' && operation.body?.action === 'recover') {
    prompt = 'Did you physically power-cycle and reconnect this exact sensor? Confirm releasing protection for this job once.'
  }
  let result
  try {
    result = await server.elicitInput({
      mode: 'form',
      message: prompt + '\n\n' + details,
      requestedSchema: {
        type: 'object',
        properties: { confirm: { type: 'boolean', title: 'Approve this operation once' } },
        required: ['confirm']
      }
    }, { signal, timeout })
  } catch (error) {
    signal.throwIfAborted()
    if (error.code === ErrorCode.RequestTimeout) throw new GuiMcpError('APPROVAL_EXPIRED', 'Operator confirmation expired')
    if (error.code === ErrorCode.InvalidParams) throw new GuiMcpError('APPROVAL_INVALID', 'Invalid operator confirmation')
    throw new GuiMcpError('APPROVAL_UNAVAILABLE', 'The MCP client could not complete the confirmation form')
  }
  if (result.action !== 'accept') throw new GuiMcpError('APPROVAL_DECLINED', 'The operator declined or cancelled the request')
  if (result.content?.confirm !== true) throw new GuiMcpError('APPROVAL_INVALID', 'Explicit operator confirmation is required')
  return true
}

const isGuiRead = (name) => name.startsWith('list_') || name.startsWith('get_')

async function guiCommand(kind, args, env, signal) {
  let command, port
  try {
    command = parseGuiMcpCommand({ ...args, kind })
    if (!managedDesktop(env)) port = guiMcpPort(env.TACTILE_MCP_GUI_PORT)
  } catch (error) {
    throw new GuiMcpError('INVALID_ARGUMENTS', error.message)
  }
  if (managedDesktop(env)) {
    return relayGuiCommand(command, env, { approve: requestOperatorApproval, signal, action: !isGuiRead(kind) })
  }
  const token = env.TACTILE_MCP_GUI_TOKEN
  if (!token || !validGuiMcpToken(token)) throw new GuiMcpError('GUI_AUTH_FAILED', 'Use the connection settings copied from tactile-gui.')
  const body = JSON.stringify(command)
  // The AI's own name (initialize clientInfo), so the GUI can say which AI is connected. Display only.
  const client = guiMcpClientName(server.getClientVersion()?.name)
  const timeout = kind === 'export_recording_csv' || kind === 'import_recording_csv' ? 48_000 : 22_000
  const { status, reply } = await new Promise((resolve, reject) => {
    const req = request({
      hostname: '127.0.0.1', port, path: '/command', method: 'POST', agent: false,
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeout)]) : AbortSignal.timeout(timeout),
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
        ...(client ? { [GUI_MCP_CLIENT_HEADER]: client } : {})
      }
    }, (response) => {
      response.setEncoding('utf8')
      let data = ''
      response.on('data', (chunk) => {
        data += chunk
        if (data.length > 512 * 1024) req.destroy(new Error('GUI reply exceeds the MCP limit'))
      })
      response.on('error', reject)
      response.on('end', () => {
        try {
          resolve({ status: response.statusCode, reply: JSON.parse(data) })
        } catch {
          reject(new Error('Invalid response from the GUI bridge'))
        }
      })
    })
    req.on('error', (error) => {
      if (error.code === 'ECONNREFUSED') reject(new GuiMcpError('GUI_UNREACHABLE', 'Cannot reach the local GUI bridge. In tactile-gui, open Settings > MCP Connection, enable it, and verify the port.'))
      else if (error.code === 'ABORT_ERR' || error.code === 'ECONNRESET') reject(new GuiMcpError('OUTCOME_UNKNOWN', 'The GUI reply was interrupted. Check the result before retrying a write.'))
      else reject(error)
    })
    req.end(body)
  })
  if (status !== 200 || reply?.ok !== true) {
    const code = reply?.code ?? (status === 401 || status === 403 ? 'GUI_AUTH_FAILED' : 'COMMAND_FAILED')
    throw new GuiMcpError(code, typeof reply?.error === 'string' ? reply.error : 'GUI command failed')
  }
  return reply.result
}

const allowGuiMock = !managedDesktop(process.env) && process.env.TACTILE_MCP_DEMO === '1' &&
  process.env.TACTILE_MCP_ALLOW_MOCK_ACTIONS === '1'

const guiTools = Object.entries(guiMcpSchemas)
  .filter(([name]) => name !== 'show_mock_tip_sensor' || allowGuiMock)
  .map(([name, schema]) => ({
    name,
    description: guiDescriptions[name],
    inputSchema: z.toJSONSchema(schema, { io: 'input' }),
    readOnly: isGuiRead(name),
    run: (args, { signal } = {}) => guiCommand(name, args, process.env, signal)
  }))
const tools = new Map([...guiTools, ...coreTools(process.env, requestOperatorApproval)].map((tool) => [tool.name, tool]))
const consequential = new Set(['connect_sensor', 'disconnect_sensor', 'remove_sensor_board', 'remove_sensor_group', 'replace_saved_my_mechanism', 'remove_workspace_mechanism', 'claim_gripper_control', 'move_gripper',
  'release_gripper_control', 'start_scenario', 'stop_scenario', 'delete_scenario', 'save_ros_settings', 'connect_ros', 'start_ros_drivers', 'disconnect_ros', 'upload_sensor_firmware', 'recover_robot_and_gripper'])
const server = new Server({ name: 'tactile-gui', version: '0.1.0' }, {
  capabilities: { tools: {} },
  instructions: 'For ordinary robot arm, gripper, and workspace mount requests, use get_gui_context, add missing requested presets if needed, and attach_workspace_mechanism. Use update_workspace_mount or detach_workspace_mechanism for existing mounts. Ask which workspace item if ambiguous. Only use MY mechanism tools when the user explicitly asks about a MY model, its draft, or saving a MY model. Never use a MY tool as a fallback for workspace operations. To save an existing workspace assembly as a new MY model, use save_workspace_mechanism with its workspace ID. Use get_gui_context to inspect the current selection or draft. After an interrupted save, check get_saved_my_mechanism before retrying. A failed workspace step does not undo a save. For recorded events, use search_recording_events then open_recording_at. For managed ROS, call discover_ros_drivers first. Use observe_discovered_ros_driver with the returned revision for an external or app role. Report unknown or disabled states without connecting or starting. For a missing role, report that its endpoint was not seen. Use start_discovered_ros_driver for one missing role only when the user explicitly requests startup; wait for operator approval. For manual startup, open ros_settings using open_gui_panel.' +
    ' For managed firmware uploads, use list_firmware_upload_options first. Only on explicit request, submit one candidate’s exact port and target_id to upload_sensor_firmware and wait for operator approval. Check get_firmware_upload_status with the returned id before reporting completion. After an interrupted request, read the latest job status before retrying.'
})

server.setRequestHandler(ListToolsRequestSchema, () => ({
  tools: [...tools.values()].map(({ name, description, inputSchema, readOnly }) => ({
    name, description, inputSchema,
    annotations: { readOnlyHint: readOnly, openWorldHint: false, ...(readOnly ? {} : { destructiveHint: consequential.has(name) }) }
  }))
}))

server.setRequestHandler(CallToolRequestSchema, async ({ params }, { signal }) => {
  try {
    const tool = tools.get(params.name)
    if (!tool) throw new GuiMcpError('INVALID_ARGUMENTS', 'Unknown tactile-gui tool')
    const result = await tool.run(params.arguments ?? {}, { signal })
    const encoded = JSON.stringify(result)
    if (!encoded || Buffer.byteLength(encoded) > 512 * 1024) throw new Error('Tool result is too large. Request a smaller page or a narrower selection.')
    const structuredContent = result && typeof result === 'object' && !Array.isArray(result) ? result : { result }
    return { content: [{ type: 'text', text: encoded }], structuredContent }
  } catch (error) {
    const { code, message } = guiMcpErrorInfo(error)
    const boundedMessage = message.slice(0, 800)
    return {
      isError: true,
      content: [{ type: 'text', text: boundedMessage }],
      structuredContent: { error: { code, message: boundedMessage } }
    }
  }
})

await server.connect(new StdioServerTransport())
