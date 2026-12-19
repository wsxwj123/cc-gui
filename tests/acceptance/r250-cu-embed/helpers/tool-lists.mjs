// r250 接口文件 §4 的工具名单(开放 41 + 不开放 22 = 63)。
export const OPEN_TOOLS = [
  'list_apps', 'list_windows', 'get_window_state', 'verify_state', 'launch_app', 'kill_app',
  'bring_to_front', 'set_window_frame', 'invoke_menu', 'click', 'double_click', 'right_click',
  'drag', 'type_text', 'press_key', 'hotkey', 'set_value', 'scroll', 'clipboard_read',
  'clipboard_write', 'get_screen_size', 'get_desktop_state', 'get_cursor_position', 'move_cursor',
  'check_permissions', 'get_accessibility_tree', 'zoom', 'page', 'get_browser_state',
  'browser_prepare', 'browser_navigate', 'browser_click', 'browser_type', 'browser_select',
  'browser_dialog', 'browser_pointer', 'start_session', 'get_session', 'end_session',
  'get_guide', 'run_steps',
];
export const DISALLOWED_TOOLS = [
  'agent_display', 'set_agent_cursor_enabled', 'set_agent_cursor_motion', 'set_agent_cursor_theme',
  'set_agent_cursor_badge', 'get_agent_cursor_state', 'health_report', 'get_config', 'set_config',
  'browser_motion_policy', 'browser_set_input_files', 'browser_download', 'start_recording',
  'stop_recording', 'get_recording_state', 'replay_trajectory', 'install_ffmpeg', 'list_sessions',
  'run_script', 'check_for_update', 'install_extension', 'parse_visual_regions',
];
// 输入类工具(假驱动的 tools/list 会给出带 delivery_mode 的 inputSchema)。
export const INPUT_TOOLS = [
  'click', 'double_click', 'right_click', 'drag', 'type_text', 'press_key', 'hotkey',
  'set_value', 'scroll', 'move_cursor', 'browser_click', 'browser_type', 'browser_close_placeholder',
].filter((n) => n !== 'browser_close_placeholder');
export const ALL_TOOLS = [...OPEN_TOOLS, ...DISALLOWED_TOOLS];
