// r335b: 双平台系统托盘图标、关闭/退出状态机解耦、隐藏态几何快照回护、
// 零依赖 FIPS 180-4 SHA-256 跨语言同构副本指纹与 Windows 无黑窗进程工具解析。

use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::menu::{MenuBuilder, MenuItemBuilder};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::Manager;
use tauri_plugin_window_state::AppHandleExt;

pub const TRAY_ID: &str = "cgui-main-tray";
pub const MENU_SHOW_ID: &str = "tray-show";
pub const MENU_QUIT_ID: &str = "tray-quit";
pub const TRAY_TOOLTIP: &str = "CC-GUI";

static QUITTING: AtomicBool = AtomicBool::new(false);
static TRAY_AVAILABLE: AtomicBool = AtomicBool::new(false);

/// 最近一次在主窗口「可见、非最小化、非全屏」时落盘成功的 .window-state.json 字节快照。
/// 用于在 RunEvent::Exit 中撤销 tauri-plugin-window-state 2.4.1 对隐藏态/全屏态窗口的自动脏写。
static LAST_VISIBLE_WINDOW_STATE: Mutex<Option<Vec<u8>>> = Mutex::new(None);

pub fn is_quitting() -> bool {
    QUITTING.load(Ordering::Acquire)
}

/// 原子标记退出状态；返回此前是否已处于退出中（true = 重复触发，调用方应幂等忽略）。
pub fn mark_quitting() -> bool {
    QUITTING.swap(true, Ordering::AcqRel)
}

pub fn is_tray_available() -> bool {
    TRAY_AVAILABLE.load(Ordering::Acquire)
}

pub fn set_tray_available(available: bool) {
    TRAY_AVAILABLE.store(available, Ordering::Release);
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CloseBehavior {
    Ask,
    Minimize,
    Quit,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CloseAction {
    AllowClose,
    HideToTray,
    MinimizeWindow,
    PromptUser,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TrayClickAction {
    ShowWindow,
    Noop,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum BackendCleanupPlan {
    KillSpawnedChild,
    TerminateOwnedReusedPort(u16),
    SkipExternalPort,
}

/// 解析 ~/.claude-gui/close-behavior.json：兼容 UTF-8 BOM 与合法空白，
/// 仅接受纯 JSON 对象且 behavior 在合法枚举集合内，其余安全回退 Ask。
pub fn parse_close_behavior_json(raw: &str) -> CloseBehavior {
    let trimmed = raw.trim_start_matches('\u{feff}').trim();
    let Ok(serde_json::Value::Object(map)) = serde_json::from_str::<serde_json::Value>(trimmed) else {
        return CloseBehavior::Ask;
    };
    match map.get("behavior").and_then(|v| v.as_str()) {
        Some("minimize") => CloseBehavior::Minimize,
        Some("quit") => CloseBehavior::Quit,
        Some("ask") => CloseBehavior::Ask,
        _ => CloseBehavior::Ask,
    }
}

/// 窗口 CloseRequested 核心纯决策函数（12 态穷举）。
pub fn decide_close_action(
    behavior: CloseBehavior,
    quitting: bool,
    tray_available: bool,
) -> CloseAction {
    if quitting {
        return CloseAction::AllowClose;
    }
    match behavior {
        CloseBehavior::Quit => CloseAction::AllowClose,
        CloseBehavior::Minimize => {
            if tray_available {
                CloseAction::HideToTray
            } else {
                CloseAction::MinimizeWindow
            }
        }
        CloseBehavior::Ask => CloseAction::PromptUser,
    }
}

/// 仅 Windows 支持左键单击托盘图标直接唤醒窗口；macOS 与 Linux 左键统一弹出托盘菜单。
pub fn tray_show_menu_on_left_click(target_os: &str) -> bool {
    target_os != "windows"
}

pub fn decide_tray_click_action(
    is_left_button: bool,
    is_button_up: bool,
    show_menu_on_left: bool,
    quitting: bool,
) -> TrayClickAction {
    if quitting || show_menu_on_left || !is_left_button || !is_button_up {
        return TrayClickAction::Noop;
    }
    TrayClickAction::ShowWindow
}

/// 退出清理归属决策（防 TOCTOU 误杀外部进程或另一副本）。
pub fn decide_backend_cleanup(
    has_spawned_child: bool,
    reused_owned_port: Option<u16>,
    still_owned_by_us: bool,
    port_still_healthy: bool,
) -> BackendCleanupPlan {
    if has_spawned_child {
        return BackendCleanupPlan::KillSpawnedChild;
    }
    match (reused_owned_port, still_owned_by_us, port_still_healthy) {
        (Some(p), true, true) => BackendCleanupPlan::TerminateOwnedReusedPort(p),
        _ => BackendCleanupPlan::SkipExternalPort,
    }
}

// ==== 零外部依赖标准 FIPS 180-4 SHA-256（与 Node crypto.createHash('sha256') 逐字节同构） ====

const SHA256_K: [u32; 64] = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

const SHA256_H0: [u32; 8] = [
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
    0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
];

pub fn sha256_bytes(input: &[u8]) -> [u8; 32] {
    let mut h = SHA256_H0;
    let bit_len = (input.len() as u64).wrapping_mul(8);
    let mut padded = Vec::with_capacity(((input.len() + 9 + 63) / 64) * 64);
    padded.extend_from_slice(input);
    padded.push(0x80);
    while (padded.len() % 64) != 56 {
        padded.push(0);
    }
    padded.extend_from_slice(&bit_len.to_be_bytes());

    for chunk in padded.chunks_exact(64) {
        let mut w = [0u32; 64];
        for i in 0..16 {
            w[i] = u32::from_be_bytes([
                chunk[i * 4],
                chunk[i * 4 + 1],
                chunk[i * 4 + 2],
                chunk[i * 4 + 3],
            ]);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16]
                .wrapping_add(s0)
                .wrapping_add(w[i - 7])
                .wrapping_add(s1);
        }

        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut hh] = h;
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let temp1 = hh
                .wrapping_add(s1)
                .wrapping_add(ch)
                .wrapping_add(SHA256_K[i])
                .wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let temp2 = s0.wrapping_add(maj);

            hh = g;
            g = f;
            f = e;
            e = d.wrapping_add(temp1);
            d = c;
            c = b;
            b = a;
            a = temp1.wrapping_add(temp2);
        }

        h[0] = h[0].wrapping_add(a);
        h[1] = h[1].wrapping_add(b);
        h[2] = h[2].wrapping_add(c);
        h[3] = h[3].wrapping_add(d);
        h[4] = h[4].wrapping_add(e);
        h[5] = h[5].wrapping_add(f);
        h[6] = h[6].wrapping_add(g);
        h[7] = h[7].wrapping_add(hh);
    }

    let mut out = [0u8; 32];
    for (i, word) in h.iter().enumerate() {
        out[i * 4..i * 4 + 4].copy_from_slice(&word.to_be_bytes());
    }
    out
}

pub fn sha256_hex16(input: &[u8]) -> String {
    let digest = sha256_bytes(input);
    let mut s = String::with_capacity(16);
    for b in &digest[..8] {
        use std::fmt::Write as _;
        let _ = write!(&mut s, "{b:02x}");
    }
    s
}

/// 跨语言(Rust ↔ Node)严格比特级同构的路径规范化：
/// Windows：① `\\?\UNC\` → `\\`；② 剥 `\\?\`；③ `/` → `\`；④ 去非根尾 `\`；⑤ 纯 ASCII 小写。
/// POSIX：去非根尾 `/`（保持大小写敏感）。
pub fn normalize_fingerprint_path(raw: &str, is_windows: bool) -> String {
    if is_windows {
        let mut s = if raw
            .as_bytes()
            .get(..8)
            .is_some_and(|b| b.eq_ignore_ascii_case(br"\\?\UNC\"))
        {
            format!(r"\\{}", &raw[8..])
        } else if let Some(rest) = raw.strip_prefix(r"\\?\") {
            rest.to_string()
        } else {
            raw.to_string()
        };
        s = s.replace('/', "\\");
        while s.ends_with('\\') {
            let b = s.as_bytes();
            if b.len() <= 2
                || (b.len() == 3
                    && b[0].is_ascii_alphabetic()
                    && b[1] == b':'
                    && b[2] == b'\\')
            {
                break;
            }
            s.pop();
        }
        return s.to_ascii_lowercase();
    }
    let mut s = raw.to_string();
    while s.len() > 1 && s.ends_with('/') {
        s.pop();
    }
    s
}

pub fn compute_instance_fingerprint_for_str(raw: &str, is_windows: bool) -> String {
    let norm = normalize_fingerprint_path(raw, is_windows);
    sha256_hex16(format!("cgui-shell-v1:{norm}").as_bytes())
}

pub fn compute_instance_fingerprint_from_path(path: &Path) -> String {
    let real = fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    compute_instance_fingerprint_for_str(&real.to_string_lossy(), cfg!(target_os = "windows"))
}

/// 解析 `/api/health` 完整 HTTP 响应，校验状态码 200、app=="claude-gui"、
/// managedByShell==true 与 16 位小写十六进制 instanceFingerprint 精确匹配。
pub fn parse_health_ownership_match(http_response: &str, expected_fp: &str) -> bool {
    if expected_fp.len() != 16
        || !expected_fp
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
    {
        return false;
    }
    let (headers, body) = if let Some((h, b)) = http_response.split_once("\r\n\r\n") {
        (h, b)
    } else if let Some((h, b)) = http_response.split_once("\n\n") {
        (h, b)
    } else {
        return false;
    };
    let status_line = headers.lines().next().unwrap_or("");
    if !(status_line.starts_with("HTTP/1.1 200") || status_line.starts_with("HTTP/1.0 200")) {
        return false;
    }
    let Ok(serde_json::Value::Object(map)) = serde_json::from_str::<serde_json::Value>(body.trim()) else {
        return false;
    };
    map.get("app").and_then(|v| v.as_str()) == Some("claude-gui")
        && map.get("managedByShell").and_then(|v| v.as_bool()) == Some(true)
        && map.get("instanceFingerprint").and_then(|v| v.as_str()) == Some(expected_fp)
}

// ==== Windows 系统工具绝对路径与 netstat.exe 纯 Rust 解析（零 cmd.exe / 零 PATH 劫持） ====

#[cfg(any(target_os = "windows", test))]
pub fn windows_system32_exe_from(system_root: Option<&str>, exe_name: &str) -> PathBuf {
    let valid_root = system_root.and_then(|raw| {
        let trimmed = raw.trim();
        let b = trimmed.as_bytes();
        let has_drive = b.len() >= 3
            && b[0].is_ascii_alphabetic()
            && b[1] == b':'
            && (b[2] == b'\\' || b[2] == b'/');
        if !has_drive {
            return None;
        }
        if trimmed[2..].contains(':') {
            return None;
        }
        if trimmed
            .bytes()
            .any(|c| c < 0x20 || c == 0x7f || c == b'"' || c == b'\'' || c == b'&' || c == b'|')
        {
            return None;
        }
        if trimmed
            .split(|c| c == '\\' || c == '/')
            .any(|seg| seg == "..")
        {
            return None;
        }
        let mut normalized = trimmed.replace('/', "\\");
        while normalized.len() > 3 && normalized.ends_with('\\') {
            normalized.pop();
        }
        Some(normalized)
    });
    let root = valid_root.unwrap_or_else(|| r"C:\Windows".to_string());
    let root_trimmed = root.trim_end_matches('\\');
    PathBuf::from(format!(r"{root_trimmed}\System32\{exe_name}"))
}

#[cfg(target_os = "windows")]
pub fn windows_system32_exe(exe_name: &str) -> PathBuf {
    let env_root = std::env::var("SystemRoot").ok();
    windows_system32_exe_from(env_root.as_deref(), exe_name)
}

/// 解析 `netstat.exe -ano` 输出，精准提取处于 LISTENING 态且本地地址精确绑定在本机回环或通配地址 `port` 的 PID（去重保序），
/// 严格过滤绑定在特定网卡/虚拟网卡 IP 上的无关进程。
#[cfg(any(target_os = "windows", test))]
pub fn parse_windows_netstat_listening_pids(stdout: &str, port: u16) -> Vec<u32> {
    let port_str = port.to_string();
    let mut pids = Vec::new();
    for line in stdout.lines() {
        let cols: Vec<&str> = line.split_whitespace().collect();
        if cols.len() < 5 {
            continue;
        }
        if !cols[0].eq_ignore_ascii_case("TCP") {
            continue;
        }
        if !cols[3].eq_ignore_ascii_case("LISTENING") {
            continue;
        }
        let local_addr = cols[1];
        let Some((host, parsed_port)) = local_addr.rsplit_once(':') else {
            continue;
        };
        if !matches!(host, "127.0.0.1" | "0.0.0.0" | "[::1]" | "[::]") {
            continue;
        }
        if parsed_port != port_str {
            continue;
        }
        if let Ok(pid) = cols[4].parse::<u32>() {
            if pid > 0 && !pids.contains(&pid) {
                pids.push(pid);
            }
        }
    }
    pids
}

// ==== 窗口可见普通态判定、几何快照回护、托盘构建销毁与 5 入口统一唤醒 ====

pub fn is_main_window_normal_visible(w: &tauri::WebviewWindow) -> bool {
    w.is_visible().unwrap_or(false)
        && !w.is_minimized().unwrap_or(false)
        && !w.is_fullscreen().unwrap_or(false)
}

pub fn is_window_normal_visible(w: &tauri::Window) -> bool {
    w.is_visible().unwrap_or(false)
        && !w.is_minimized().unwrap_or(false)
        && !w.is_fullscreen().unwrap_or(false)
}

fn window_state_file_path(app: &tauri::AppHandle) -> Option<PathBuf> {
    app.path()
        .app_config_dir()
        .ok()
        .map(|dir| dir.join(app.filename()))
}

fn is_valid_json_object_bytes(bytes: &[u8]) -> bool {
    let Ok(text) = std::str::from_utf8(bytes) else {
        return false;
    };
    let trimmed = text.trim_start_matches('\u{feff}').trim();
    matches!(
        serde_json::from_str::<serde_json::Value>(trimmed),
        Ok(serde_json::Value::Object(_))
    )
}

/// 启动阶段初始几何快照：主窗若处于普通可见态，直接走 `save_window_state_and_snapshot`
/// 捕获经 `sanitize_restored_window` 校正后的合法几何；仅非普通可见态（如恢复进入全屏/最小化/隐藏）时
/// 回退预加载盘上既有合法旧字节。
pub fn preload_or_capture_initial_window_state_snapshot(app: &tauri::AppHandle) {
    if app
        .get_webview_window("main")
        .is_some_and(|w| is_main_window_normal_visible(&w))
    {
        save_window_state_and_snapshot(app);
        return;
    }
    if let Some(path) = window_state_file_path(app) {
        if let Ok(bytes) = fs::read(&path) {
            if is_valid_json_object_bytes(&bytes) {
                if let Ok(mut guard) = LAST_VISIBLE_WINDOW_STATE.lock() {
                    *guard = Some(bytes);
                }
            }
        }
    }
}

/// 仅当主窗口处于「可见、非最小化、非全屏」时调用插件落盘并更新内存快照。
pub fn save_window_state_and_snapshot(app: &tauri::AppHandle) {
    let Some(w) = app.get_webview_window("main") else {
        return;
    };
    if !is_main_window_normal_visible(&w) {
        return;
    }
    let _ = app.save_window_state(crate::window_state_flags());
    if let Some(path) = window_state_file_path(app) {
        if let Ok(bytes) = fs::read(&path) {
            if is_valid_json_object_bytes(&bytes) {
                if let Ok(mut guard) = LAST_VISIBLE_WINDOW_STATE.lock() {
                    *guard = Some(bytes);
                }
            }
        }
    }
}

fn write_bytes_atomic_with_retry(target: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let parent = target.parent().ok_or_else(|| {
        std::io::Error::new(std::io::ErrorKind::InvalidInput, "missing parent dir")
    })?;
    fs::create_dir_all(parent)?;
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let tmp = parent.join(format!(
        ".window-state.cgui-{}-{nanos}.tmp",
        std::process::id()
    ));
    let write_res = (|| -> std::io::Result<()> {
        let mut f = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp)?;
        f.write_all(bytes)?;
        f.sync_all()?;
        Ok(())
    })();
    if let Err(e) = write_res {
        let _ = fs::remove_file(&tmp);
        return Err(e);
    }

    let max_attempts = if cfg!(target_os = "windows") { 3 } else { 1 };
    let mut last_err = None;
    for attempt in 0..max_attempts {
        match fs::rename(&tmp, target) {
            Ok(()) => return Ok(()),
            Err(e) => {
                last_err = Some(e);
                if attempt + 1 < max_attempts {
                    std::thread::sleep(Duration::from_millis(30));
                }
            }
        }
    }
    let _ = fs::remove_file(&tmp);
    Err(last_err.unwrap_or_else(|| std::io::Error::other("rename failed")))
}

/// 在 RunEvent::Exit 用户回调（晚于 tauri-plugin-window-state 2.4.1 自身的 on_event(Exit)）中调用：
/// 若主窗当前已隐藏、最小化或处于全屏态（或已销毁），用最后一次合法普通可见态快照原子回写
/// .window-state.json，彻底撤销插件对隐藏态/全屏态几何的脏写。
pub fn restore_window_state_snapshot_if_hidden_or_fullscreen(app: &tauri::AppHandle) {
    let normal_visible = app
        .get_webview_window("main")
        .is_some_and(|w| is_main_window_normal_visible(&w));
    if normal_visible {
        return;
    }
    let snapshot = LAST_VISIBLE_WINDOW_STATE
        .lock()
        .ok()
        .and_then(|guard| guard.clone());
    let Some(bytes) = snapshot else {
        return;
    };
    let Some(target) = window_state_file_path(app) else {
        return;
    };
    if let Err(e) = write_bytes_atomic_with_retry(&target, &bytes) {
        crate::log_startup(&format!(
            "[tauri] failed to restore last visible window-state snapshot: {e}"
        ));
    }
}

/// 隐藏主窗口至系统托盘：macOS 原生全屏态改走 app.hide() 自动切回普通桌面 Space，
/// 避免直接 window.hide() 遗留黑屏 Space；其他场景统一走 window.hide()。
pub fn hide_main_window_to_tray(window: &tauri::Window) {
    #[cfg(target_os = "macos")]
    {
        if window.is_fullscreen().unwrap_or(false) {
            let _ = window.app_handle().hide();
            return;
        }
    }
    let _ = window.hide();
}

/// 5 入口统一唤醒主窗口（Windows 托盘左键、托盘菜单「打开 CC-GUI」、单实例二次拉起、
/// macOS Dock Reopen、focus_main_window 命令），自动解除 macOS 应用级隐藏并校正拔副屏越界几何。
pub fn show_main_window(app: &tauri::AppHandle) {
    if is_quitting() {
        return;
    }
    #[cfg(target_os = "macos")]
    let _ = app.show();
    if let Some(w) = app.get_webview_window("main") {
        let is_fs = w.is_fullscreen().unwrap_or(false);
        if !is_fs {
            if w.is_minimized().unwrap_or(false) {
                let _ = w.unminimize();
            }
            let _ = w.show();
            // 副屏隐藏后拔掉显示器时，唤醒瞬间自动拉回可用主屏并夹紧尺寸
            crate::sanitize_restored_window(&w);
        }
        let _ = w.set_focus();
    }
}

/// 创建并常驻双平台系统托盘图标与原生菜单。
/// 严禁在 state/全局变量/闭包中克隆持有 TrayIcon，确保退出时 remove_tray_by_id + drop 立即触发 Windows NIM_DELETE。
pub fn setup_tray(app: &tauri::AppHandle) -> bool {
    let show_item = match MenuItemBuilder::with_id(MENU_SHOW_ID, "打开 CC-GUI").build(app) {
        Ok(item) => item,
        Err(e) => {
            crate::log_startup(&format!("[tauri] tray show menu item build failed: {e}"));
            set_tray_available(false);
            return false;
        }
    };
    let quit_item = match MenuItemBuilder::with_id(MENU_QUIT_ID, "完全退出 CC-GUI").build(app) {
        Ok(item) => item,
        Err(e) => {
            crate::log_startup(&format!("[tauri] tray quit menu item build failed: {e}"));
            set_tray_available(false);
            return false;
        }
    };
    let menu = match MenuBuilder::new(app)
        .item(&show_item)
        .separator()
        .item(&quit_item)
        .build()
    {
        Ok(m) => m,
        Err(e) => {
            crate::log_startup(&format!("[tauri] tray menu build failed: {e}"));
            set_tray_available(false);
            return false;
        }
    };

    let show_menu_left = tray_show_menu_on_left_click(std::env::consts::OS);
    let mut builder = TrayIconBuilder::with_id(TRAY_ID)
        .menu(&menu)
        .tooltip(TRAY_TOOLTIP)
        .show_menu_on_left_click(show_menu_left)
        // 复用编译期内嵌的彩色圆角底猫头鹰应用图标；设 true 会被 macOS AppKit 染成实心黑/白方块。
        .icon_as_template(false)
        .on_menu_event(|app, event| match event.id().as_ref() {
            MENU_SHOW_ID => show_main_window(app),
            MENU_QUIT_ID => crate::request_app_quit(app),
            _ => {}
        })
        .on_tray_icon_event(move |tray, event| {
            if let TrayIconEvent::Click {
                button,
                button_state,
                ..
            } = event
            {
                let action = decide_tray_click_action(
                    matches!(button, MouseButton::Left),
                    matches!(button_state, MouseButtonState::Up),
                    show_menu_left,
                    is_quitting(),
                );
                if action == TrayClickAction::ShowWindow {
                    show_main_window(tray.app_handle());
                }
            }
        });

    if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone());
    }

    match builder.build(app) {
        Ok(_tray) => {
            set_tray_available(true);
            crate::log_startup("[tauri] system tray initialized");
            true
        }
        Err(e) => {
            set_tray_available(false);
            crate::log_startup(&format!(
                "[tauri] system tray initialization failed (minimize will fall back to normal minimize): {e}"
            ));
            false
        }
    }
}

/// 退出前显式移除并 drop 唯一 TrayIcon 所有权，防止 Windows 通知区遗留幽灵图标。
pub fn remove_tray(app: &tauri::AppHandle) {
    if let Some(tray) = app.remove_tray_by_id(TRAY_ID) {
        drop(tray);
    }
    set_tray_available(false);
}

#[cfg(test)]
mod tray_tests {
    use super::*;

    #[test]
    fn parse_close_behavior_handles_bom_whitespace_and_invalid_inputs() {
        assert_eq!(
            parse_close_behavior_json(r#"{"behavior":"minimize"}"#),
            CloseBehavior::Minimize
        );
        assert_eq!(
            parse_close_behavior_json("  {\n  \"behavior\" : \"quit\"\n}  "),
            CloseBehavior::Quit
        );
        assert_eq!(
            parse_close_behavior_json("\u{feff}{\"behavior\":\"minimize\"}"),
            CloseBehavior::Minimize
        );
        assert_eq!(
            parse_close_behavior_json(r#"{"behavior":"ask"}"#),
            CloseBehavior::Ask
        );
        // 异常/非对象/未知值全部安全回退 Ask
        for bad in [
            "",
            "   ",
            "[]",
            "\"minimize\"",
            "123",
            "null",
            "{bad json",
            r#"{"behavior":"hide"}"#,
            r#"{"behavior":"QUIT"}"#,
            r#"{"behavior":true}"#,
            r#"{}"#,
        ] {
            assert_eq!(
                parse_close_behavior_json(bad),
                CloseBehavior::Ask,
                "invalid input should fall back to Ask: {bad}"
            );
        }
    }

    #[test]
    fn decide_close_action_covers_full_12_state_matrix() {
        let behaviors = [CloseBehavior::Ask, CloseBehavior::Minimize, CloseBehavior::Quit];
        for b in behaviors {
            for tray_ok in [false, true] {
                assert_eq!(
                    decide_close_action(b, true, tray_ok),
                    CloseAction::AllowClose,
                    "quitting=true must always AllowClose ({b:?}, tray={tray_ok})"
                );
            }
        }
        assert_eq!(
            decide_close_action(CloseBehavior::Quit, false, true),
            CloseAction::AllowClose
        );
        assert_eq!(
            decide_close_action(CloseBehavior::Quit, false, false),
            CloseAction::AllowClose
        );
        assert_eq!(
            decide_close_action(CloseBehavior::Minimize, false, true),
            CloseAction::HideToTray
        );
        assert_eq!(
            decide_close_action(CloseBehavior::Minimize, false, false),
            CloseAction::MinimizeWindow
        );
        assert_eq!(
            decide_close_action(CloseBehavior::Ask, false, true),
            CloseAction::PromptUser
        );
        assert_eq!(
            decide_close_action(CloseBehavior::Ask, false, false),
            CloseAction::PromptUser
        );
    }

    #[test]
    fn tray_left_click_policy_and_click_decision() {
        assert!(!tray_show_menu_on_left_click("windows"));
        assert!(tray_show_menu_on_left_click("macos"));
        assert!(tray_show_menu_on_left_click("linux"));

        // Windows 左键松开且非退出态 → 唤醒窗口
        assert_eq!(
            decide_tray_click_action(true, true, false, false),
            TrayClickAction::ShowWindow
        );
        // 其余全部 Noop：按下沿、右键、macOS/Linux 菜单模式、退出中
        assert_eq!(
            decide_tray_click_action(true, false, false, false),
            TrayClickAction::Noop
        );
        assert_eq!(
            decide_tray_click_action(false, true, false, false),
            TrayClickAction::Noop
        );
        assert_eq!(
            decide_tray_click_action(true, true, true, false),
            TrayClickAction::Noop
        );
        assert_eq!(
            decide_tray_click_action(true, true, false, true),
            TrayClickAction::Noop
        );
    }

    #[test]
    fn sha256_matches_nist_vectors() {
        assert_eq!(sha256_hex16(b""), "e3b0c44298fc1c14");
        assert_eq!(sha256_hex16(b"abc"), "ba7816bf8f01cfea");
        assert_eq!(
            sha256_hex16(b"abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq"),
            "248d6a61d20638b8"
        );
    }

    #[test]
    fn fingerprint_path_normalization_and_health_ownership_match() {
        // Windows: \\?\UNC\ → \\、\\?\ 剥离、斜杠统一、去尾分隔符、纯 ASCII 小写（保留非 ASCII 大写 ÄÖÜ）
        assert_eq!(
            normalize_fingerprint_path(r"\\?\UNC\Server\Share\App\Server\Index.js\", true),
            r"\\server\share\app\server\index.js"
        );
        assert_eq!(
            normalize_fingerprint_path(r"\\?\unc\Server\Share\Dir/", true),
            r"\\server\share\dir"
        );
        assert_eq!(
            normalize_fingerprint_path(r"\\?\D:\项目\ÄÖÜ\Server\Index.js", true),
            r"d:\项目\ÄÖÜ\server\index.js"
        );
        assert_eq!(normalize_fingerprint_path(r"C:\", true), r"c:\");
        assert_eq!(normalize_fingerprint_path(r"C:\\\", true), r"c:\");
        assert_eq!(normalize_fingerprint_path(r"\\?\UNC\", true), r"\\");

        // POSIX: 去非根尾斜杠、保持大小写敏感
        assert_eq!(
            normalize_fingerprint_path("/Applications/CC-GUI.app/Contents/server/index.js/", false),
            "/Applications/CC-GUI.app/Contents/server/index.js"
        );
        assert_eq!(normalize_fingerprint_path("/", false), "/");

        let fp = compute_instance_fingerprint_for_str(r"\\?\D:\项目\ÄÖÜ\Server\Index.js", true);
        assert_eq!(fp.len(), 16);
        assert!(fp.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')));

        let ok_resp = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n{{\"ok\":true,\"app\":\"claude-gui\",\"managedByShell\":true,\"instanceFingerprint\":\"{fp}\"}}"
        );
        assert!(parse_health_ownership_match(&ok_resp, &fp));

        // 外部进程 managedByShell=false 必拒
        let ext_resp = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n{{\"ok\":true,\"app\":\"claude-gui\",\"managedByShell\":false,\"instanceFingerprint\":\"{fp}\"}}"
        );
        assert!(!parse_health_ownership_match(&ext_resp, &fp));

        // 另一副本指纹失配必拒
        assert!(!parse_health_ownership_match(&ok_resp, "0123456789abcdef"));

        // 非 200 或非法 expected_fp 必拒
        let err_resp = format!(
            "HTTP/1.1 500 Internal Server Error\r\n\r\n{{\"app\":\"claude-gui\",\"managedByShell\":true,\"instanceFingerprint\":\"{fp}\"}}"
        );
        assert!(!parse_health_ownership_match(&err_resp, &fp));
        assert!(!parse_health_ownership_match(&ok_resp, "short"));
    }

    #[test]
    fn decide_backend_cleanup_prevents_external_and_toctou_kills() {
        assert_eq!(
            decide_backend_cleanup(true, None, false, false),
            BackendCleanupPlan::KillSpawnedChild
        );
        assert_eq!(
            decide_backend_cleanup(false, Some(6677), true, true),
            BackendCleanupPlan::TerminateOwnedReusedPort(6677)
        );
        // TOCTOU: 退出前二次校验发现归属已变 → 绝不误杀
        assert_eq!(
            decide_backend_cleanup(false, Some(6677), false, true),
            BackendCleanupPlan::SkipExternalPort
        );
        assert_eq!(
            decide_backend_cleanup(false, Some(6677), true, false),
            BackendCleanupPlan::SkipExternalPort
        );
        assert_eq!(
            decide_backend_cleanup(false, None, true, true),
            BackendCleanupPlan::SkipExternalPort
        );
    }

    #[test]
    fn windows_system32_exe_validates_system_root() {
        assert_eq!(
            windows_system32_exe_from(Some(r"C:\Windows"), "taskkill.exe"),
            PathBuf::from(r"C:\Windows\System32\taskkill.exe")
        );
        assert_eq!(
            windows_system32_exe_from(Some("D:/WINNT/"), "netstat.exe"),
            PathBuf::from(r"D:\WINNT\System32\netstat.exe")
        );
        // 非法值安全回退 C:\Windows
        for bad in [
            None,
            Some(""),
            Some("relative\\win"),
            Some(r"C:\Windows\..\Evil"),
            Some("C:\\Windows\" & calc"),
            Some("C:\\Win\x01dows"),
            Some(r"\\evil\share"),
        ] {
            assert_eq!(
                windows_system32_exe_from(bad, "taskkill.exe"),
                PathBuf::from(r"C:\Windows\System32\taskkill.exe"),
                "bad SystemRoot should fall back: {bad:?}"
            );
        }
    }

    #[test]
    fn parse_windows_netstat_extracts_exact_listening_pids() {
        let sample = "\
Active Connections

  Proto  Local Address          Foreign Address        State           PID
  TCP    0.0.0.0:6677           0.0.0.0:0              LISTENING       1234
  TCP    192.168.1.50:6677      0.0.0.0:0              LISTENING       6543
  TCP    10.0.0.2:6677          0.0.0.0:0              LISTENING       6544
  TCP    [fe80::1]:6677         [::]:0                 LISTENING       6545
  TCP    127.0.0.1:6677         127.0.0.1:54321        ESTABLISHED     9999
  TCP    0.0.0.0:66770          0.0.0.0:0              LISTENING       8888
  TCP    0.0.0.0:667            0.0.0.0:0              LISTENING       3333
  TCP    [::]:6677              [::]:0                 LISTENING       5678
  TCP    [::1]:6677             [::]:0                 LISTENING       1234
  UDP    0.0.0.0:6677           *:*                                    7777
  TCP    127.0.0.1:6677         0.0.0.0:0              TIME_WAIT       4444
";
        assert_eq!(
            parse_windows_netstat_listening_pids(sample, 6677),
            vec![1234, 5678],
            "特定网卡/虚拟网卡 IP (192.168.1.50 / 10.0.0.2 / [fe80::1]) 不得被提取"
        );
        assert_eq!(
            parse_windows_netstat_listening_pids(sample, 667),
            vec![3333]
        );
        assert_eq!(
            parse_windows_netstat_listening_pids(sample, 6678),
            Vec::<u32>::new()
        );
    }
}
