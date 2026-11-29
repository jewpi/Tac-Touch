import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { guiMcpSchemas, parseGuiMcpCommand } from '../src/shared/mcpGui.mts'
import { isFeedbackPartId } from '../src/shared/myFeedback.ts'

describe('GUI MCP mount coordinates', () => {
  it('requires explicit targets for window and workspace changes', () => {
    for (const kind of ['close_gui_tab', 'close_gui_panel', 'remove_workspace_mechanism', 'add_preset_mechanism', 'assign_mechanism_feedback']) {
      expect(() => parseGuiMcpCommand({ kind })).toThrow()
    }
    expect(parseGuiMcpCommand({ kind: 'close_gui_tab', tabId: 'sensor:S1' }).tabId).toBe('sensor:S1')
    expect(parseGuiMcpCommand({ kind: 'remove_workspace_mechanism', mechanismId: 'mech1' }).mechanismId).toBe('mech1')
    expect(parseGuiMcpCommand({ kind: 'close_gui_panel', panel: 'all', discardUnsaved: true }))
      .toEqual({ kind: 'close_gui_panel', panel: 'all', discardUnsaved: true })
    expect(() => parseGuiMcpCommand({ kind: 'close_gui_panel', panel: '', discardUnsaved: true })).toThrow()
    expect(() => parseGuiMcpCommand({ kind: 'add_preset_mechanism', modelId: 'other' })).toThrow()
    expect(() => parseGuiMcpCommand({ kind: 'assign_mechanism_feedback', mechanismId: 'mech1', source: 'other' })).toThrow()
  })
  it('allows opening ROS settings without accepting driver launch parameters', () => {
    const command = { kind: 'open_gui_panel', panel: 'ros_settings' }
    expect(parseGuiMcpCommand(command)).toEqual(command)
    expect(() => parseGuiMcpCommand({ ...command, targets: ['arm'], confirm: true })).toThrow()
  })

  it.each(['prepare_my_mechanism', 'update_my_mechanism_draft', 'compose_save_my_mechanism'])(
    'advertises numeric array items for %s',
    (kind) => {
      const schema = z.toJSONSchema(guiMcpSchemas[kind], { io: 'input' })
      for (const field of ['positionMm', 'rotationDeg']) {
        expect(schema.properties[field]).toMatchObject({
          type: 'array', minItems: 3, maxItems: 3, items: { type: 'number' }
        })
        expect(schema.properties[field]).not.toHaveProperty('prefixItems')
      }
    }
  )

  it('requires a named one-call save and preserves exactly three numeric coordinates', () => {
    const command = { kind: 'compose_save_my_mechanism', baseId: 'nova2', attachmentId: 'ag95' }
    const named = { ...command, name: 'Nova2_AG95', positionMm: [0, -1, 2.5], rotationDeg: [0, 0, 15] }
    expect(parseGuiMcpCommand(named)).toEqual(named)
    expect(() => parseGuiMcpCommand(command)).toThrow('name')
    expect(() => parseGuiMcpCommand({ ...named, positionMm: [0, 1] })).toThrow('positionMm')
    expect(() => parseGuiMcpCommand({ ...named, rotationDeg: ['0', '0', '15'] })).toThrow('rotationDeg')
    expect(() => parseGuiMcpCommand({ ...named, overwrite: true })).toThrow('overwrite')
  })

  it('accepts an individual axis patch and rejects a competing full transform', () => {
    const update = { kind: 'update_my_mechanism_draft', draftId: '6c221e80-fbc7-47b2-bd8b-b8bcdadf0aee', rotationPatchDeg: { yaw: 20 } }
    expect(parseGuiMcpCommand(update)).toEqual(update)
    expect(() => parseGuiMcpCommand({ ...update, rotationDeg: [5, 3, 20] })).toThrow('axis patch')
    expect(() => parseGuiMcpCommand({ ...update, rotationPatchDeg: { yaw: '20' } })).toThrow('rotationPatchDeg.yaw')
  })
})

describe('GUI MCP sensor groups', () => {
  it('preserves ordered channels and exports the typed creation inputs', () => {
    const create = { kind: 'create_sensor_group', boardKey: 'mcu0', channels: [0, 2, 1, 3], rows: 2, cols: 2 }
    expect(parseGuiMcpCommand(create)).toEqual(create)
    const schema = z.toJSONSchema(guiMcpSchemas.create_sensor_group, { io: 'input' })
    expect(schema.required).toEqual(['boardKey', 'channels', 'rows', 'cols'])
    expect(() => parseGuiMcpCommand({ ...create, rows: 9 })).toThrow('rows')
    expect(() => parseGuiMcpCommand({ ...create, devicePort: 'COM5' })).toThrow('devicePort')
  })

  it('requires exact mutation targets, a nonempty patch, and numeric mount vectors', () => {
    for (const kind of ['update_sensor_group', 'attach_sensor_group', 'unassign_sensor_group', 'remove_sensor_group']) {
      expect(() => parseGuiMcpCommand({ kind })).toThrow('groupId')
    }
    expect(() => parseGuiMcpCommand({ kind: 'update_sensor_group', groupId: 'S1' })).toThrow('field to update')
    expect(() => parseGuiMcpCommand({ kind: 'remove_sensor_group', groupId: 'profile:mcu0:tip' })).toThrow('groupId')
    const attach = { kind: 'attach_sensor_group', groupId: 'S1', mechanismId: 'mech1', link: 'Link6', face: '+Z',
      positionMm: [1, 2, 3], rotationDeg: [0, 1, 2] }
    expect(parseGuiMcpCommand(attach)).toEqual(attach)
    expect(() => parseGuiMcpCommand({ ...attach, positionMm: [0, 1] })).toThrow('positionMm')
    expect(() => parseGuiMcpCommand({ ...attach, face: 'upper' })).toThrow('face')
    // 기본 위치: no coordinates with it, all four without it.
    const byDefault = { kind: 'attach_sensor_group', groupId: 'S1', mechanismId: 'mech1', placement: 'default' }
    expect(parseGuiMcpCommand(byDefault)).toEqual(byDefault)
    expect(() => parseGuiMcpCommand({ ...byDefault, link: 'Link6' })).toThrow('Omit link')
    expect(() => parseGuiMcpCommand({ kind: 'attach_sensor_group', groupId: 'S1', mechanismId: 'mech1', link: 'Link6' })).toThrow('placement default')
    expect(() => parseGuiMcpCommand({ ...byDefault, placement: 'auto' })).toThrow('placement')
  })

  it('keeps chart/snapshot selectors separate from the optional 3D selector', () => {
    const groupId = 'profile:mcu0:tip'
    expect(parseGuiMcpCommand({ kind: 'show_sensor_monitor_3d', groupId }).groupId).toBe(groupId)
    expect(parseGuiMcpCommand({ kind: 'show_sensor_view', groupId, includeSnapshot: true }).includeSnapshot).toBe(true)
    expect(() => parseGuiMcpCommand({ kind: 'get_gui_sensor_snapshot', groupId, includeSnapshot: true })).toThrow('includeSnapshot')
    expect(() => parseGuiMcpCommand({ kind: 'show_sensor_monitor_3d', groupId, includeSnapshot: true })).toThrow('includeSnapshot')
  })
})

describe('GUI MCP display controls', () => {
  it('accepts operations placement, positive sidebar width or tab without changing visibility', () => {
    for (const fields of [{ placement: 'sidebar' }, { placement: 'dialog' }, { width: 620.5 }, { placement: 'sidebar', width: 720 },
      { tab: 'scenario' }, { tab: 'library' }, { placement: 'dialog', tab: 'gripper' }]) {
      const command = { kind: 'update_operations_panel', ...fields }
      expect(parseGuiMcpCommand(command)).toEqual(command)
    }
    expect(() => parseGuiMcpCommand({ kind: 'update_operations_panel' })).toThrow('Provide placement, width or tab')
    for (const fields of [{ placement: 'left' }, { width: 0 }, { width: -1 }, { width: NaN }, { width: Infinity }, { width: '600' }, { width: 600, visible: true }, { tab: 'recovery' }])
      expect(() => parseGuiMcpCommand({ kind: 'update_operations_panel', ...fields })).toThrow()
    const schema = z.toJSONSchema(guiMcpSchemas.update_operations_panel, { io: 'input' })
    expect(schema.anyOf).toEqual([{ required: ['placement'] }, { required: ['width'] }, { required: ['tab'] }])
    expect(schema.properties.width).toMatchObject({ type: 'number', exclusiveMinimum: 0 })
    expect(schema.additionalProperties).toBe(false)
  })
  it('accepts the full integer deadband range with explicit snapshot sampling', () => {
    expect(parseGuiMcpCommand({ kind: 'get_display_deadband' })).toEqual({ kind: 'get_display_deadband' })
    for (const counts of [0, 45, 100]) {
      expect(parseGuiMcpCommand({ kind: 'set_display_deadband', counts }).counts).toBe(counts)
    }
    for (const counts of [-1, 101, 0.5, '5']) {
      expect(() => parseGuiMcpCommand({ kind: 'set_display_deadband', counts })).toThrow('counts')
    }
    for (const kind of ['show_sensor_view', 'get_gui_sensor_snapshot', 'show_sensor_monitor_3d']) {
      expect(parseGuiMcpCommand({ kind, sampleView: 'display' })).toEqual({ kind, sampleView: 'display' })
      expect(() => parseGuiMcpCommand({ kind, sampleView: 'filtered' })).toThrow('sampleView')
    }
  })

  it('requires an exact workspace ID and a supported viewer orientation', () => {
    const command = { kind: 'set_workspace_mechanism_orientation', mechanismId: 'mech2' }
    for (const orientation of ['up', 'down', 'side']) {
      expect(parseGuiMcpCommand({ ...command, orientation })).toEqual({ ...command, orientation })
    }
    expect(() => parseGuiMcpCommand({ ...command, orientation: 'right' })).toThrow('orientation')
    expect(() => parseGuiMcpCommand({ kind: command.kind, orientation: 'down' })).toThrow('mechanismId')
    expect(() => parseGuiMcpCommand({ ...command, orientation: 'down', rotationDeg: [0, 0, 90] })).toThrow('rotationDeg')
  })
})

describe('GUI MCP recording controls', () => {
  it('uses an exact completed-recording ID and elapsed microseconds', () => {
    expect(parseGuiMcpCommand({ kind: 'open_recording', recordingId: 'session-1' }).recordingId).toBe('session-1')
    expect(() => parseGuiMcpCommand({ kind: 'open_recording', recordingId: '../session' })).toThrow('recordingId')
    expect(parseGuiMcpCommand({ kind: 'seek_recording', atUs: 12345 }).atUs).toBe(12345)
    for (const atUs of [-1, 3.2, '23', Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => parseGuiMcpCommand({ kind: 'seek_recording', atUs })).toThrow('atUs')
    }
  })

  it('uses the current GUI recording and accepts no MCP-supplied path', () => {
    for (const kind of ['play_recording', 'pause_recording', 'export_recording_csv', 'import_recording_csv']) {
      expect(parseGuiMcpCommand({ kind })).toEqual({ kind })
      expect(() => parseGuiMcpCommand({ kind, path: '/tmp/record' })).toThrow('path')
    }
  })

  it('opens a recording file or folder through import_recording_csv and app settings through open_gui_panel', () => {
    for (const source of ['csv', 'file', 'folder']) {
      expect(parseGuiMcpCommand({ kind: 'import_recording_csv', source })).toEqual({ kind: 'import_recording_csv', source })
    }
    expect(() => parseGuiMcpCommand({ kind: 'import_recording_csv', source: 'path' })).toThrow('source')
    expect(parseGuiMcpCommand({ kind: 'open_gui_panel', panel: 'app_settings' }).panel).toBe('app_settings')
  })
})

describe('GUI MCP feedback modes', () => {
  it('accepts existing explicit sources and the new auto/manual modes exclusively', () => {
    const base = { kind: 'assign_mechanism_feedback', mechanismId: 'mech1' }
    for (const fields of [{ source: 'robot:nova2' }, { mode: 'auto' }, { mode: 'manual' }]) {
      const command = { ...base, ...fields }
      expect(parseGuiMcpCommand(command)).toEqual(command)
    }
    expect(() => parseGuiMcpCommand(base)).toThrow('exactly one')
    expect(() => parseGuiMcpCommand({ ...base, source: 'robot:nova2', mode: 'auto' })).toThrow('exactly one')
    const schema = z.toJSONSchema(guiMcpSchemas.assign_mechanism_feedback, { io: 'input' })
    expect(schema.type).toBe('object')
    expect(schema.oneOf).toEqual([{ required: ['source'] }, { required: ['mode'] }])
  })

  it('advertises exact MY part IDs and allows a compatible source or manual mode', () => {
    const base = { kind: 'assign_mechanism_feedback', mechanismId: 'mech1' }
    const partId = 'my_AG_160_95_2x2_gripper_finger1_joint'
    for (const fields of [{ source: 'gripper:ag95' }, { mode: 'manual' }]) {
      const command = { ...base, partId, ...fields }
      expect(parseGuiMcpCommand(command)).toEqual(command)
    }
    expect(() => parseGuiMcpCommand({ ...base, partId })).toThrow('exactly one')
    expect(() => parseGuiMcpCommand({ ...base, partId, source: 'gripper:ag95', mode: 'manual' })).toThrow('exactly one')
    expect(() => parseGuiMcpCommand({ ...base, partId, mode: 'auto' })).toThrow('only available for standalone presets')
    const schema = z.toJSONSchema(guiMcpSchemas.assign_mechanism_feedback, { io: 'input' })
    expect(schema.not).toEqual({ required: ['partId', 'mode'], properties: { mode: { const: 'auto' } } })
    expect(schema.properties.partId.type).toBe('string')
    const advertisedPattern = new RegExp(schema.properties.partId.pattern)
    for (const id of [partId, 'joint1', '', 'joint1 ', 'joint1\n', 'part:joint1', 'a'.repeat(256), 'a'.repeat(257)]) {
      const command = { ...base, partId: id, mode: 'manual' }
      expect(advertisedPattern.test(id)).toBe(isFeedbackPartId(id))
      if (isFeedbackPartId(id)) expect(parseGuiMcpCommand(command)).toEqual(command)
      else expect(() => parseGuiMcpCommand(command)).toThrow('partId')
    }
  })
})
