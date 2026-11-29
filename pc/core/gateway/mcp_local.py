"""Managed desktop MCP operations that may cross the local trust boundary."""

GUI_TOOLS = frozenset({
    "get_gui_context", "list_mechanism_presets", "get_mechanism_model",
    "create_dashboard_tab", "get_dashboard_layout", "update_dashboard_layout", "update_floating_widget",
    "show_gui_tab", "show_dashboard_mini_mechanism",
    "prepare_my_mechanism", "edit_saved_my_mechanism", "edit_save_my_mechanism",
    "update_my_mechanism_draft", "get_my_mechanism_draft", "cancel_my_mechanism_draft",
    "save_my_mechanism", "replace_saved_my_mechanism", "compose_save_my_mechanism", "save_workspace_mechanism",
    "get_saved_my_mechanism", "show_saved_my_mechanism", "open_saved_my_mechanism_in_workspace",
    "rename_sensor_board", "remove_sensor_board",
    "get_live_chart_series", "show_collector_dashboard", "show_sensor_view", "get_gui_sensor_snapshot", "open_recording_at",
    "get_display_deadband", "set_display_deadband",
    "return_to_live", "open_gui_panel", "update_operations_panel", "close_gui_panel", "close_gui_tab", "add_preset_mechanism",
    "attach_workspace_mechanism", "update_workspace_mount", "detach_workspace_mechanism",
    "show_workspace_mechanism", "set_workspace_mechanism_orientation",
    "rename_workspace_mechanism", "fill_my_mechanism_sensor_slot",
    "assign_mechanism_feedback", "remove_workspace_mechanism", "create_sensor_group",
    "update_sensor_group", "assign_sensor_group", "open_sensor_placement", "attach_sensor_group", "unassign_sensor_group", "remove_sensor_group",
    "show_sensor_monitor_3d", "open_recording", "play_recording", "pause_recording", "seek_recording",
    "export_recording_csv", "import_recording_csv",
})
GUI_APPROVAL_ACTIONS = frozenset({"replace_saved_my_mechanism"})
GUI_NATIVE_DIALOGS = frozenset({"export_recording_csv", "import_recording_csv"})

CORE_READS = frozenset({
    ("control/recovery", "status"),
    ("app/state", None), ("app/workspace", "get"), ("device/ports", None),
    ("profile/request", "list"), ("profile/request", "get"), ("control/request", "status"),
    ("record/request", "status"), ("record/request", "list"), ("record/request", "get"), ("record/request", "search"),
    ("scenario/request", "list"), ("scenario/request", "status"),
    ("scenario/library", "list"),
})
LOCAL_READS = frozenset({("profile/request", "validate"), ("ros/request", "status"), ("ros/request", "discover"),
                         ("scenario/library", "inspect")})
LOCAL_WRITES = frozenset({
    ("device/connect", "collector"), ("device/disconnect", "collector"),
    ("record/request", "start"), ("record/request", "stop"),
    ("profile/request", "save"), ("profile/request", "apply"), ("profile/request", "unapply"),
    ("ros/request", "disconnect_observer"),
    ("ros/request", "observe_discovered"), ("ros/request", "start_discovered"),
    ("scenario/library", "save"), ("scenario/library", "delete"),
})
ROS_MANAGEMENT = frozenset({"options", "save", "check", "connect", "start", "disconnect"})
DRIVE_ACTIONS = frozenset({
    ("control/recovery", "start"),
    ("control/request", "claim"), ("control/request", "move"), ("control/request", "release"),
    ("control/correction", "start"), ("control/correction", "stop"),
    ("scenario/request", "start"), ("scenario/request", "stop"),
})
LIVE_APPROVAL_ACTIONS = frozenset({
    ("device/connect", "collector"), ("device/disconnect", "collector"),
    ("profile/request", "apply"), ("profile/request", "unapply"),
    ("ros/request", "start_discovered"),
})
FIRMWARE_READS = frozenset({("firmware/options", None), ("firmware/status", None)})
FIRMWARE_UPLOAD = ("firmware/upload", None)
DIAGNOSTIC_READS = frozenset({("diagnostic/request", "inspect"), ("diagnostic/request", "status")})
DIAGNOSTIC_WRITES = frozenset({("diagnostic/request", "start"), ("diagnostic/request", "recover")})


def action_key(kind, body):
    action = body.get("role") if kind.startswith("device/") else body.get("action")
    return kind, action if isinstance(action, str) else None


def gui_command(body):
    command = body.get("command")
    if set(body) != {"command"} or not isinstance(command, dict):
        raise ValueError("Expected a single GUI command object")
    name = command.get("kind")
    if not isinstance(name, str) or name not in GUI_TOOLS:
        raise ValueError("GUI command is not available to managed MCP")
    return command
