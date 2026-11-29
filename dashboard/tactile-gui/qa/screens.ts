// GUI 화면 QA 계획(docs/validation/GUI-화면-QA-계획.md) 4장의 화면 ID와 코드 항목 대응표.
// 키 형식: panel:<guiPanels id>, open:<App.tsx Open 값>, mcp:<open_gui_panel 대상>, native:<trackNativeDialog id>.
// 템플릿 id(`prefix:${...}`)는 panel:prefix:* 로 적는다. src/renderer/src/guiQa.test.ts가 코드와 대조한다.
export interface QaScreen { id: string; covers: string[] }
export interface QaExclusion { item: string; reason: string }

export const screens: QaScreen[] = [
  { id: 'S05', covers: ['open:mechanism-menu', 'panel:mechanism_menu', 'mcp:mechanism_menu'] },
  { id: 'S06', covers: ['open:preset', 'panel:mechanism_presets', 'mcp:mechanism_presets'] },
  { id: 'S07', covers: ['open:my', 'panel:my_mechanisms', 'mcp:my_mechanisms'] },
  { id: 'S08', covers: ['open:mechanism-settings', 'panel:mechanism_settings', 'mcp:mechanism_settings'] },
  { id: 'S09', covers: ['panel:sensor_wizard', 'mcp:sensor_wizard'] },
  { id: 'S10', covers: ['open:sensor-settings', 'panel:sensor_settings', 'mcp:sensor_settings'] },
  { id: 'S11', covers: ['open:device', 'panel:devices', 'mcp:devices'] },
  { id: 'S12', covers: ['open:device-settings', 'panel:device_settings', 'mcp:device_settings'] },
  { id: 'S13', covers: ['open:channel-build', 'panel:channel_build'] },
  { id: 'S14', covers: ['panel:sensor_placement'] },
  { id: 'S15', covers: ['open:profiles', 'panel:profiles', 'mcp:profiles'] },
  { id: 'S16', covers: ['panel:operations', 'mcp:operations'] },
  { id: 'S18', covers: ['panel:recordings', 'mcp:recordings'] },
  { id: 'S19', covers: ['open:app-settings', 'panel:app_settings', 'mcp:app_settings'] },
  { id: 'S20', covers: ['open:ros-settings', 'panel:ros_settings', 'mcp:ros_settings', 'panel:confirm_ros_start'] },
  { id: 'S21', covers: ['open:mcp-settings', 'panel:mcp_settings', 'mcp:mcp_settings', 'panel:mcp_status'] },
  { id: 'S22', covers: ['panel:my_mechanism_draft', 'panel:saved_my_mechanism_preview'] },
  { id: 'S24', covers: ['panel:chart-targets:*'] },
  { id: 'S25', covers: ['panel:mechanism-controls:*'] },
  { id: 'S26', covers: ['panel:exhibit', 'mcp:exhibit'] },
  { id: 'S32', covers: ['panel:chart_target'] },
  {
    id: 'S33',
    covers: ['panel:confirm_device_disconnect', 'panel:confirm_remove_collector', 'panel:confirm_delete_my_mechanism',
      'panel:confirm_overwrite_my_mechanism', 'panel:confirm_ros_disconnect', 'panel:confirm_recover_scenario', 'panel:confirm_equipment_recovery',
      'panel:confirm_delete_mechanism', 'panel:confirm_remove_sensor', 'panel:confirm_motion_full_recovery', 'panel:confirm_delete_scenario']
  },
  { id: 'S38', covers: ['panel:mechanism-link-menu:*'] },
  { id: 'S39', covers: ['panel:sensor-monitor:*'] },
  { id: 'S40', covers: ['panel:dashboard-controls:*'] },
  { id: 'S41', covers: ['native:native_quit'] },
  { id: 'S42', covers: ['native:native_export_my_mechanism', 'native:native_save_recording', 'native:native_load_recording', 'native:native_ros_workspace'] }
]

export const excluded: QaExclusion[] = [
  { item: 'open:firmware-upload', reason: 'S15P31C105-316 병합으로 생긴 펌웨어 업로드 대화상자. 화면 QA 계획 4장에 아직 S ID가 없다. 4장에 추가하면 screens로 옮긴다' },
  { item: 'panel:firmware_upload', reason: '위와 같음(펌웨어 업로드 대화상자)' },
  { item: 'panel:confirm_firmware_upload', reason: '위와 같음(펌웨어 업로드 확인 창). S33 확인 창 목록에도 없다' }
]
