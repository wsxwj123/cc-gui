// Native shell for cc-gui.
//
// The web app needs the Express backend (port 6677) alive: it spawns `claude`,
// reads ~/.claude, watches files. So on launch we:
//   1. Create and show the window IMMEDIATELY on a built-in splash page (data:
//      URL, no backend needed) — backend init used to block window creation
//      (up to 20s), which users saw as "double-click, nothing happens".
//   2. On a background thread: check whether 6677 is already up (e.g. `cargo
//      tauri dev` started it via beforeDevCommand, or the user ran `npm start`
//      already) — if so, reuse it. Otherwise spawn `node server/index.js`
//      (system node), resolving the script from bundled resources (packaged
//      .app) or the repo layout (cargo run / dev).
//   3. Wait until the port answers, then navigate the window to it.
//   4. Kill the child we spawned when the window is destroyed.

mod tray;

use std::fs::OpenOptions;
use std::io::{Read, Write};
use std::net::{TcpStream, ToSocketAddrs};
use std::path::PathBuf;
use std::process::{Child, Command};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::{Emitter, Manager, PhysicalSize, WebviewUrl, WebviewWindowBuilder};
use tauri_plugin_window_state::{StateFlags, WindowExt};

const BACKEND_HOST: &str = "127.0.0.1";
const DEFAULT_BACKEND_PORT: u16 = 6677;
const MAX_BACKEND_PORT: u16 = 6687;

// ==== W: 窗口状态恢复的尺寸 / 位置防护 ====
// 统一用物理像素(与 tauri 的 PhysicalSize / PhysicalPosition、monitor.size() 一致)。
pub type PixelRect = (i32, i32, u32, u32);

/// 正在恢复窗口状态(插件恢复期间持有状态缓存锁,自动落盘必须让路,见 autosave)。
static RESTORING_WINDOW_STATE: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(false);

/// window-state 插件只应保存 / 恢复这四类状态。
///
/// 明确不带 VISIBLE / DECORATIONS:带 VISIBLE 会把"上次退出时窗口是否可见"也恢复,
/// 异常退出(可见位为 false)会让下次启动窗口保持隐藏、用户以为没启动;装饰(标题栏)
/// 由本应用固定,不应跟随旧状态文件。
pub fn window_state_flags() -> StateFlags {
    StateFlags::SIZE | StateFlags::POSITION | StateFlags::MAXIMIZED | StateFlags::FULLSCREEN
}

/// 把恢复出来的窗口尺寸夹到 [min, max]。
///
/// 保存的是物理像素:跨 DPI / 换显示器重启时,旧的物理尺寸可能小于 min_inner_size,
/// 也可能大于当前显示器(窗口超出屏幕)。max 为 None 时只保证不小于最小值。
pub fn clamp_window_size(
    size: (u32, u32),
    min: (u32, u32),
    max: Option<(u32, u32)>,
) -> (u32, u32) {
    let w = size.0.max(min.0);
    let h = size.1.max(min.1);
    match max {
        // max 比 min 还小时以 min 为准:窗口不允许小于 min_inner_size。
        Some((mw, mh)) => (w.min(mw.max(min.0)), h.min(mh.max(min.1))),
        None => (w, h),
    }
}

/// 窗口矩形是否与任一显示器有交集(物理像素)。用于判断保存的位置是否落在已拔掉的显示器上。
pub fn rect_intersects_monitors(rect: PixelRect, monitors: &[PixelRect]) -> bool {
    monitors.iter().any(|m| overlap_area(rect, *m) > 0)
}

/// 取与窗口矩形交集面积最大的显示器的尺寸;完全不重叠(屏外)返回 None。
pub fn best_monitor_size(rect: PixelRect, monitors: &[PixelRect]) -> Option<(u32, u32)> {
    monitors
        .iter()
        .map(|m| (overlap_area(rect, *m), (m.2, m.3)))
        .filter(|(area, _)| *area > 0)
        .max_by_key(|(area, _)| *area)
        .map(|(_, size)| size)
}

/// 两个矩形的交集面积(物理像素);不相交为 0。用 i64 防 i32 溢出(最小化哨兵坐标 -32000)。
fn overlap_area(a: PixelRect, b: PixelRect) -> u64 {
    let (ax, ay, aw, ah) = a;
    let (bx, by, bw, bh) = b;
    let left = (ax as i64).max(bx as i64);
    let right = (ax as i64 + aw as i64).min(bx as i64 + bw as i64);
    let top = (ay as i64).max(by as i64);
    let bottom = (ay as i64 + ah as i64).min(by as i64 + bh as i64);
    if right > left && bottom > top {
        ((right - left) as u64) * ((bottom - top) as u64)
    } else {
        0
    }
}

/// 移动 / 缩放自动落盘的尾沿去抖:事件持续到来时不断推迟,最后一次事件之后满
/// `debounce_ms` 才到期;一串事件只该调度一个等待。时钟由调用方以毫秒传入,便于单测。
#[derive(Debug, Default)]
pub struct AutosaveDebounce {
    /// 最后一次收到事件的时刻;None = 当前没有待落盘的改动。
    last_event_ms: Option<u64>,
}

impl AutosaveDebounce {
    pub const fn new() -> Self {
        Self { last_event_ms: None }
    }

    /// 收到一次移动 / 缩放事件。恢复窗口状态期间不调度(返回 false),
    /// 其余情况记录时刻并返回 true(调用方据此保证一串事件只起一个等待线程)。
    pub fn note(&mut self, now_ms: u64, restoring: bool) -> bool {
        if restoring {
            return false;
        }
        self.last_event_ms = Some(now_ms);
        true
    }

    /// 在 `now_ms` 时是否已满去抖间隔、可以落盘。
    pub fn is_due(&self, now_ms: u64, debounce_ms: u64) -> bool {
        match self.last_event_ms {
            Some(t) => now_ms.saturating_sub(t) >= debounce_ms,
            None => false,
        }
    }

    /// 落盘后复位。
    pub fn clear(&mut self) {
        self.last_event_ms = None;
    }

    /// 是否还有未落盘的改动。
    pub fn has_pending(&self) -> bool {
        self.last_event_ms.is_some()
    }
}

// 自动落盘去抖间隔:移动 / 缩放停下约 1.5 秒后落盘一次。
const AUTOSAVE_DEBOUNCE_MS: u64 = 1_500;

/// 全局去抖状态;AUTOSAVE_SCHEDULED 保证一串事件只起一个等待线程。
static AUTOSAVE_DEBOUNCE: Mutex<AutosaveDebounce> = Mutex::new(AutosaveDebounce::new());
static AUTOSAVE_SCHEDULED: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(false);

/// 单调毫秒时钟(整个进程共用同一个起点,只为给去抖提供可注入的数值)。
fn autosave_now_ms() -> u64 {
    use std::sync::OnceLock;
    static START: OnceLock<Instant> = OnceLock::new();
    START.get_or_init(Instant::now).elapsed().as_millis() as u64
}

/// 收到一次移动 / 缩放事件:记录时刻(尾沿去抖判定见 AutosaveDebounce),并保证一串事件
/// 只起一个等待线程。恢复窗口状态期间不调度。
///
/// 这条自动落盘是不经过 RunEvent::Exit 的退出路径的唯一保险:Windows 自动更新安装器起
/// 安装程序后直接 `std::process::exit(0)`;主线程调 `app.restart()` 时 Tauri 也不保证投递
/// Exit 事件。正常退出(关闭 / Cmd+Q)仍以 CloseRequested / Exit 里的精确保存为准。
fn note_autosave_event(app: &tauri::AppHandle) {
    use std::sync::atomic::Ordering;
    let restoring = RESTORING_WINDOW_STATE.load(Ordering::Relaxed);
    {
        let mut debounce = AUTOSAVE_DEBOUNCE.lock().unwrap();
        if !debounce.note(autosave_now_ms(), restoring) {
            return;
        }
    }
    if AUTOSAVE_SCHEDULED.swap(true, Ordering::AcqRel) {
        return; // 本串事件已有等待线程
    }
    let app = app.clone();
    std::thread::spawn(move || autosave_worker(app));
}

/// 等待线程:每 AUTOSAVE_DEBOUNCE_MS 醒一次,事件停下满去抖间隔才落盘;期间来了新事件
/// 就继续等(尾沿),落盘后没有新事件才退出。本线程只负责计时和判定,真正的保存经
/// run_on_main_thread 在主线程执行(原因见下方注释)。
fn autosave_worker(app: tauri::AppHandle) {
    use std::sync::atomic::Ordering;
    loop {
        std::thread::sleep(Duration::from_millis(AUTOSAVE_DEBOUNCE_MS));
        // 恢复期间插件持有状态缓存锁,此时落盘只会白等,让过这一拍。
        if RESTORING_WINDOW_STATE.load(Ordering::Relaxed) {
            continue;
        }
        {
            let mut debounce = AUTOSAVE_DEBOUNCE.lock().unwrap();
            if !debounce.is_due(autosave_now_ms(), AUTOSAVE_DEBOUNCE_MS) {
                continue;
            }
            debounce.clear();
        }
        // 真正的保存必须派回主线程执行,不能在本(后台)线程里直接调:插件的 save_window_state
        // 持着状态缓存锁(tauri-plugin-window-state 2.4.1 lib.rs 127 行)并在锁内调窗口取值函数,
        // 取值函数在非主线程会阻塞等主线程回话;而插件自己的 Moved / Resized / CloseRequested
        // 处理在主线程里阻塞拿同一把锁。后台线程正在保存时主线程恰好收到这类事件 → 两边互等,
        // 界面冻住。run_on_main_thread 从后台线程调用时不等待执行完成。
        let handle = app.clone();
        let _ = app.run_on_main_thread(move || {
            tray::save_window_state_and_snapshot(&handle);
        });
        // 与 note_autosave_event 的约定:持有状态锁时确认没有新事件、再释放“有等待线程”
        // 标志,避免“事件刚记录、标志刚释放”之间漏掉最后一次落盘。
        let debounce = AUTOSAVE_DEBOUNCE.lock().unwrap();
        if debounce.has_pending() {
            continue; // 落盘期间来了新事件,继续等
        }
        AUTOSAVE_SCHEDULED.store(false, Ordering::Release);
        drop(debounce);
        break;
    }
}

/// 恢复后的几何兜底。插件只做"保存的位置是否与某块屏相交"这一项检查,没有尺寸 / 最小值 /
/// DPI 防护,这里补上最小的一套:
///  - 残留的最小化先取消(插件不保存最小化,但状态文件可能被手改 / 旧版本写过);
///  - 最大化 / 全屏时尺寸位置由系统管理,不插手;
///  - 尺寸夹到 [min_inner_size(900×600 逻辑点), 窗口所在显示器的物理尺寸] —— 换 DPI /
///    换显示器后旧物理像素可能过小(小于最小值)或过大(超出屏幕);
///  - 位置不与任何显示器相交(显示器被拔掉)→ 居中。
fn sanitize_restored_window(window: &tauri::WebviewWindow) {
    if window.is_minimized().unwrap_or(false) {
        let _ = window.unminimize();
    }
    if window.is_maximized().unwrap_or(false) || window.is_fullscreen().unwrap_or(false) {
        return;
    }
    let scale = window.scale_factor().unwrap_or(1.0).max(0.5);
    let min = ((900.0 * scale).round() as u32, (600.0 * scale).round() as u32);
    let monitors: Vec<PixelRect> = window
        .available_monitors()
        .unwrap_or_default()
        .iter()
        .map(|m| {
            let p = m.position();
            let s = m.size();
            (p.x, p.y, s.width, s.height)
        })
        .collect();
    let size = match window.inner_size() {
        Ok(s) => (s.width, s.height),
        Err(_) => return,
    };
    let position = window.outer_position().ok();
    let rect = position.map(|p| (p.x, p.y, size.0, size.1));
    // 上限取窗口实际所在显示器;完全屏外时退回主屏(随后会居中)。
    let max = rect
        .and_then(|r| best_monitor_size(r, &monitors))
        .or_else(|| {
            window
                .primary_monitor()
                .ok()
                .flatten()
                .map(|m| (m.size().width, m.size().height))
        });
    let clamped = clamp_window_size(size, min, max);
    if clamped != size {
        let _ = window.set_size(PhysicalSize::new(clamped.0, clamped.1));
    }
    if let Some(r) = rect {
        if !rect_intersects_monitors(r, &monitors) {
            let _ = window.center();
        }
    }
}

// r335b: 单一托管后端归属状态机（替代原 Backend + BackendPort 双锁），
// 严格区分：本壳子进程 / 启动复用且验明正身的本副本托管后端 / 外部无归属后端。
enum BackendOwnership {
    Spawned(Child),
    ReusedOwned { port: u16, fingerprint: String },
    ExternalUnowned,
}

struct ManagedBackend(Mutex<Option<BackendOwnership>>);

fn non_empty_env(key: &str) -> Option<String> {
    std::env::var(key)
        .ok()
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
}

// 统一按平台口径解析当前用户家目录,与 Node 侧 os.userInfo().homedir / os.homedir() 对齐:
// Windows 优先非空 USERPROFILE(再回落 HOMEDRIVE+HOMEPATH,最后 HOME),避免装了 Git Bash/MSYS2
// 配了异值或空串 HOME 时读不到后端写入 %USERPROFILE%\.claude-gui 的凭证与配置。
fn user_home_dir() -> Option<String> {
    #[cfg(target_os = "windows")]
    {
        if let Some(p) = non_empty_env("USERPROFILE") {
            return Some(p);
        }
        if let (Some(d), Some(p)) = (non_empty_env("HOMEDRIVE"), non_empty_env("HOMEPATH")) {
            let needs_sep = !d.ends_with('\\') && !d.ends_with('/') && !p.starts_with('\\') && !p.starts_with('/');
            return Some(if needs_sep { format!("{d}\\{p}") } else { format!("{d}{p}") });
        }
        non_empty_env("HOME")
    }
    #[cfg(not(target_os = "windows"))]
    {
        non_empty_env("HOME").or_else(|| non_empty_env("USERPROFILE"))
    }
}

// P1/r335b: 关闭行为配置。~/.claude-gui/close-behavior.json {"behavior":"ask|minimize|quit"}
// GUI 设置页通过 server 端点写同一文件;Rust 侧每次 CloseRequested 时现读(无缓存,改完即生效)。
fn read_close_behavior() -> tray::CloseBehavior {
    let Some(home) = user_home_dir() else {
        return tray::CloseBehavior::Ask;
    };
    let p = PathBuf::from(home).join(".claude-gui").join("close-behavior.json");
    match std::fs::read_to_string(&p) {
        Ok(s) => tray::parse_close_behavior_json(&s),
        Err(_) => tray::CloseBehavior::Ask,
    }
}

// F1 全局热键截图:读 ~/.claude-gui/hotkey.json {"enabled":bool,"accelerator":"CmdOrCtrl+Shift+2"}。
// GUI 设置页经 server 端点写同一文件;Rust 侧 setup 时读一次注册,设置页改键经
// set_screenshot_hotkey 命令实时重注册(不再需要重启)。缺省=启用 + CmdOrCtrl+Shift+2
// (避开系统 Cmd+Shift+3/4/5 截图键)。纯字符串解析、不引 serde,和 read_close_behavior 同风格。
struct HotkeyConfig {
    enabled: bool,
    accelerator: String,
}
fn read_hotkey_config() -> HotkeyConfig {
    const DEFAULT_ACCEL: &str = "CmdOrCtrl+Shift+2";
    let Some(home) = user_home_dir() else {
        return HotkeyConfig { enabled: true, accelerator: DEFAULT_ACCEL.to_string() };
    };
    let p = PathBuf::from(home).join(".claude-gui").join("hotkey.json");
    let s = match std::fs::read_to_string(&p) {
        Ok(s) => s,
        Err(_) => return HotkeyConfig { enabled: true, accelerator: DEFAULT_ACCEL.to_string() },
    };
    // enabled:显式写 "enabled": false 才禁用,其余(含缺字段)都视为启用。
    let enabled = !(s.contains("\"enabled\": false") || s.contains("\"enabled\":false"));
    // accelerator:取 "accelerator": "..." 双引号内内容;取不到/非法用缺省。
    let accelerator = parse_json_string_field(&s, "accelerator")
        .and_then(|a| sanitize_accel(&a))
        .unwrap_or_else(|| DEFAULT_ACCEL.to_string());
    HotkeyConfig { enabled, accelerator }
}

// accelerator 字符集白名单:字母/数字/'+'/空格,与 server/routes/prefs.js 的 ACCEL_RE
// (/^[A-Za-z0-9+ ]+$/)一致。防把任意字符串塞进 global-shortcut 解析。非法/空 → None。
fn sanitize_accel(a: &str) -> Option<String> {
    let a = a.trim();
    if a.is_empty() {
        return None;
    }
    if a.chars().all(|c| c.is_ascii_alphanumeric() || c == '+' || c == ' ') {
        Some(a.to_string())
    } else {
        None
    }
}

// F1: 注册全局截图热键。先 unregister_all 清旧注册(rebind 幂等、避免重复注册报错),
// 再 on_shortcut 挂新键。回调**不置前主窗口** —— 置前会盖住用户想截的目标窗口,导致每次
// 都截到 GUI 自己(真机反馈)。桌面 WKWebView/WebView2 对非前台窗口的 webview 仍执行
// JS 事件/fetch,后台也能收到该 emit 发起 /api/screenshot;截图完成后前端再经
// focus_main_window 把 GUI 带回前台展示结果。setup 与 set_screenshot_hotkey 命令共用此函数。
fn register_screenshot_hotkey(app: &tauri::AppHandle, accel: &str) -> Result<(), String> {
    use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};
    let accel = sanitize_accel(accel).ok_or_else(|| "快捷键含非法字符".to_string())?;
    let gs = app.global_shortcut();
    let _ = gs.unregister_all();
    gs.on_shortcut(accel.as_str(), move |app, _shortcut, event| {
        // 只在按下沿触发(否则按住会重复 emit)。不置前主窗口(见上)。
        if event.state() != ShortcutState::Pressed {
            return;
        }
        let _ = app.emit("cgui:screenshot-hotkey", ());
    })
    .map_err(|e| e.to_string())
}

// 设置页改键/开关热键:enabled=true 用新 accel 重注册;false 则全部注销。
// 注册失败(键位非法/被系统或其它 app 占用)返回 Err,前端提示并回退旧值。
#[tauri::command]
fn set_screenshot_hotkey(app: tauri::AppHandle, enabled: bool, accel: String) -> Result<(), String> {
    use tauri_plugin_global_shortcut::GlobalShortcutExt;
    if !enabled {
        let _ = app.global_shortcut().unregister_all();
        return Ok(());
    }
    register_screenshot_hotkey(&app, &accel)
}

// 截图完成后由前端调用,把 GUI 主窗带回前台展示已入框的截图(取消/失败不调,不打扰)。
#[tauri::command]
fn focus_main_window(app: tauri::AppHandle) {
    tray::show_main_window(&app);
}

// r335b: 统一显式退出入口（托盘菜单「完全退出 CC-GUI」与设置页 quit_app 命令共用）。
// 绕过 CloseRequested 拦截与 ask 询问框，先回护普通可见态几何快照并立即 drop 托盘图标，再触发退出。
pub(crate) fn request_app_quit(app: &tauri::AppHandle) {
    if tray::mark_quitting() {
        return;
    }
    log_startup("[tauri] explicit quit requested");
    tray::save_window_state_and_snapshot(app);
    tray::remove_tray(app);
    if let Some(w) = app.get_webview_window("main") {
        #[cfg(target_os = "macos")]
        let skip_hide = w.is_fullscreen().unwrap_or(false);
        #[cfg(not(target_os = "macos"))]
        let skip_hide = false;
        if !skip_hide {
            let _ = w.hide();
        }
    }
    app.exit(0);
}

// r335b: 桌面版设置页「完全退出应用」按钮调用的无参原生退出命令（ACL + 入口主窗标签纵深校验）。
#[tauri::command]
fn quit_app(app: tauri::AppHandle, window: tauri::Window) -> Result<(), String> {
    if window.label() != "main" {
        return Err("仅允许主窗口执行退出操作".to_string());
    }
    request_app_quit(&app);
    Ok(())
}

// r250 安全修复:把后端写到 ~/.claude-gui/cu-runtime/panel-token 的电脑操控面板凭证交给原生页面。
// 只有原生 Tauri 外壳的页面能调用本命令;普通浏览器页面(含模型自带浏览器工具)拿不到凭证。
// 校验 trim 后恰为 64 个十六进制字符才返回;错误信息不含文件内容。
#[tauri::command]
fn cu_grant_token() -> Result<String, String> {
    let home = user_home_dir().ok_or_else(|| "读不到面板凭证文件。".to_string())?;
    let p = PathBuf::from(home)
        .join(".claude-gui")
        .join("cu-runtime")
        .join("panel-token");
    let raw = std::fs::read_to_string(&p).map_err(|_| "读不到面板凭证文件。".to_string())?;
    let token = raw.trim();
    if token.len() == 64 && token.chars().all(|c| c.is_ascii_hexdigit()) {
        Ok(token.to_string())
    } else {
        Err("面板凭证文件内容无效。".to_string())
    }
}

// 自动更新装好后重启:先回收常驻 node 后端(否则老 node 变孤儿占端口,新实例健康检查/kill_stale
// 竞态可能顶掉,见 memory stale-backend),再 app.restart() 加载 updater 已替换好的新 .app。
// 挪到 Rust 侧做,绕开 process 插件在 remote 上下文(生产 webview = http://127.0.0.1:<port>)的
// ACL 门控:前端 plugin-process 的 relaunch() 若后端端口 fallback 出 capabilities 白名单
// (6677-6687)会被 ACL 拒,且被 catch{console.warn} 静默吞掉 = 用户"点重启没反应"的根因。
#[tauri::command]
fn restart_app(app: tauri::AppHandle) {
    let _ = tray::mark_quitting();
    // W/r335b: app.restart() 在主线程调用时不保证投递 RunEvent::Exit(自动更新"重启"会绕过
    // 退出钩子),这里先显式落盘并回护合法可见窗口快照、同步移除托盘图标并单点回收本壳托管后端。
    tray::save_window_state_and_snapshot(&app);
    tray::restore_window_state_snapshot_if_hidden_or_fullscreen(&app);
    tray::remove_tray(&app);
    cleanup_backend_on_exit(&app);
    app.restart(); // Tauri: cleanup_before_exit + spawn 新实例 + exit;返回 !
}

// 从 {... "key": "value" ...} 里抠出 value(不引 serde,和本文件既有极简解析同风格)。
// 只处理无转义的简单值(热键串就是 ASCII+ 加号,不含引号/反斜杠),够用。
fn parse_json_string_field(json: &str, key: &str) -> Option<String> {
    let needle = format!("\"{key}\"");
    let after_key = &json[json.find(&needle)? + needle.len()..];
    let after_colon = &after_key[after_key.find(':')? + 1..];
    let start = after_colon.find('"')? + 1;
    let rest = &after_colon[start..];
    let end = rest.find('"')?;
    Some(rest[..end].to_string())
}

// r223(接口 3.5):先发 SIGTERM 后等多久再强制结束后端。后端收到 SIGTERM 先撤回各命令行进程排着的消息
// (最多 1500 毫秒),再结束终端子进程并退出。
#[cfg(not(target_os = "windows"))]
const BACKEND_TERM_GRACE: Duration = Duration::from_millis(2000);

// 非 Windows:向本实例起的后端发 SIGTERM,轮询 try_wait 最多 grace;在时限内退出返回 true。
// 已退出(被回收过)的不再按进程号发信号 —— 进程号可能已被别的进程复用。发信号用系统 kill 命令,不引新依赖。
#[cfg(not(target_os = "windows"))]
fn terminate_and_wait(child: &mut Child, grace: Duration) -> bool {
    match child.try_wait() {
        Ok(Some(_)) => return true,
        Ok(None) => {}
        Err(_) => return false,
    }
    let sent = Command::new("kill")
        .args(["-TERM", &child.id().to_string()])
        .status()
        .map(|s| s.success())
        .unwrap_or(false);
    if !sent {
        return false;
    }
    let start = Instant::now();
    while start.elapsed() < grace {
        match child.try_wait() {
            Ok(Some(_)) => return true,
            Ok(None) => std::thread::sleep(Duration::from_millis(50)),
            Err(_) => return false,
        }
    }
    false
}

// P1: 退出时结束后端。child.kill() 只杀 node 本身,node 再 spawn 的 claude / 终端(Windows cmd)
// 会变孤儿 —— 用户报告"退出 GUI 后 cmd 还开着"。
// Windows 用 taskkill /F /T 结束整棵进程树(命令行一侧排着的消息随之丢失,页面的本地副本按核对放回),不变。
// 非 Windows:node 被强制结束时,它起的 claude 子进程不会因管道断开退出,而是成为孤儿,把手上这一轮
// 和排着的消息跑完才退出(r223 调研 R17、R20)。所以先发 SIGTERM,让后端撤回排着的消息再自行退出
// (r223 接口 3.5),最多等 2000 毫秒,仍未退出再 child.kill() 强制结束。
fn kill_backend_tree(child: &mut Child) {
    #[cfg(not(target_os = "windows"))]
    {
        if terminate_and_wait(child, BACKEND_TERM_GRACE) {
            return;
        }
        log_startup("[tauri] backend still running 2000ms after SIGTERM — force killing");
    }
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        let pid = child.id();
        // CREATE_NO_WINDOW + System32 绝对路径:GUI 进程下不闪黑窗且防工作目录 PATH 劫持
        let _ = Command::new(tray::windows_system32_exe("taskkill.exe"))
            .args(["/F", "/T", "/PID", &pid.to_string()])
            .creation_flags(0x08000000)
            .status();
    }
    let _ = child.kill();
}

fn log_startup(message: &str) {
    let home = user_home_dir().unwrap_or_else(|| ".".to_string());
    let dir = PathBuf::from(home).join(".claude-gui");
    let _ = std::fs::create_dir_all(&dir);
    if let Ok(mut file) = OpenOptions::new()
        .create(true)
        .append(true)
        .open(dir.join("tauri-startup.log"))
    {
        // 带 unix 毫秒时间戳:历史日志无时间戳,无法量化"双击→窗口可见"各阶段耗时。
        let ts = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis())
            .unwrap_or(0);
        let _ = writeln!(file, "[{ts}] {message}");
    }
}

// ── 启动页(splash) ─────────────────────────────────────────────────────
// data: URL 内容里只保留 RFC3986 unreserved 字符,其余按 UTF-8 percent-encode,
// 保证 Url::parse 与各平台 WebView 都能无歧义解析(含中文文案/空格/引号)。
fn percent_encode(s: &str) -> String {
    let mut out = String::with_capacity(s.len() * 3);
    for b in s.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'.' | b'_' | b'~' => {
                out.push(b as char)
            }
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

// r325b: 冷启动初始窗口背景色常量，与默认主题画布（#FFFFFF / #18181A）一致。
const INITIAL_BG_LIGHT: tauri::window::Color = tauri::window::Color(255, 255, 255, 255);
const INITIAL_BG_DARK: tauri::window::Color = tauri::window::Color(24, 24, 26, 255);

#[cfg(target_os = "macos")]
const MACOS_TRAFFIC_LIGHT_X: f64 = 14.0;
#[cfg(target_os = "macos")]
const MACOS_TRAFFIC_LIGHT_Y: f64 = 18.0; // r324 y=22.0 实测偏低 3.5-4.0pt；线性下调 4pt 对齐 44pt 顶栏中线（真机 AXCloseButton 在 [16.0, 19.0] 锁定终值）

/// 根据系统暗色状态返回建窗初始背景色，确保冷启动与 macOS WKWebView `underPageBackgroundColor` 一次到位。
pub fn initial_window_background_color(is_dark: bool) -> tauri::window::Color {
    if is_dark {
        INITIAL_BG_DARK
    } else {
        INITIAL_BG_LIGHT
    }
}

/// 建窗前非阻塞探测系统当前是否处于深色外观（零子进程、零第三方依赖；探测失败安全回落浅色 false）。
#[cfg(target_os = "macos")]
pub fn detect_initial_system_dark() -> bool {
    use std::ffi::c_void;
    type CFTypeRef = *const c_void;
    type CFStringRef = *const c_void;
    const K_CF_STRING_ENCODING_UTF8: u32 = 0x0800_0100;

    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" {
        static kCFPreferencesAnyApplication: CFStringRef;
        fn CFStringCreateWithBytes(
            alloc: CFTypeRef,
            bytes: *const u8,
            num_bytes: isize,
            encoding: u32,
            is_external_representation: u8,
        ) -> CFStringRef;
        fn CFPreferencesCopyAppValue(
            key: CFStringRef,
            application_id: CFStringRef,
        ) -> CFTypeRef;
        fn CFEqual(cf1: CFTypeRef, cf2: CFTypeRef) -> u8;
        fn CFRelease(cf: CFTypeRef);
    }

    unsafe {
        let key_bytes = b"AppleInterfaceStyle";
        let key = CFStringCreateWithBytes(
            std::ptr::null(),
            key_bytes.as_ptr(),
            key_bytes.len() as isize,
            K_CF_STRING_ENCODING_UTF8,
            0,
        );
        if key.is_null() {
            return false;
        }
        let val = CFPreferencesCopyAppValue(key, kCFPreferencesAnyApplication);
        CFRelease(key);
        if val.is_null() {
            return false;
        }
        let dark_bytes = b"Dark";
        let dark_str = CFStringCreateWithBytes(
            std::ptr::null(),
            dark_bytes.as_ptr(),
            dark_bytes.len() as isize,
            K_CF_STRING_ENCODING_UTF8,
            0,
        );
        let is_dark = !dark_str.is_null() && CFEqual(val, dark_str) != 0;
        if !dark_str.is_null() {
            CFRelease(dark_str);
        }
        CFRelease(val);
        is_dark
    }
}

/// 符合 `winreg.h` 定义 `(HKEY)(ULONG_PTR)((LONG)0x80000001)` 的 `HKEY_CURRENT_USER` 句柄值：
/// 经 `u32 -> i32 -> isize` 符号扩展，确保 64 位 Windows 高 32 位为 `0xFFFF_FFFF`、32 位 Windows 为 `0x8000_0001`。
pub const fn hkey_current_user_ptr() -> *mut std::ffi::c_void {
    0x8000_0001_u32 as i32 as isize as *mut std::ffi::c_void
}

/// 建窗前非阻塞探测 Windows 系统应用深色外观（读 `HKCU\...\Personalize\AppsUseLightTheme == 0`）。
#[cfg(target_os = "windows")]
pub fn detect_initial_system_dark() -> bool {
    use std::ffi::c_void;
    const HKEY_CURRENT_USER: *mut c_void = hkey_current_user_ptr();
    const RRF_RT_REG_DWORD: u32 = 0x0000_0010;

    #[link(name = "advapi32")]
    extern "system" {
        fn RegGetValueW(
            hkey: *mut c_void,
            lp_sub_key: *const u16,
            lp_value: *const u16,
            dw_flags: u32,
            pdw_type: *mut u32,
            pv_data: *mut c_void,
            pcb_data: *mut u32,
        ) -> i32;
    }

    let subkey: Vec<u16> = "Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize\0"
        .encode_utf16()
        .collect();
    let value_name: Vec<u16> = "AppsUseLightTheme\0".encode_utf16().collect();
    let mut data: u32 = 1;
    let mut data_size: u32 = std::mem::size_of::<u32>() as u32;
    let status = unsafe {
        RegGetValueW(
            HKEY_CURRENT_USER,
            subkey.as_ptr(),
            value_name.as_ptr(),
            RRF_RT_REG_DWORD,
            std::ptr::null_mut(),
            (&mut data as *mut u32).cast::<c_void>(),
            &mut data_size,
        )
    };
    status == 0 && data == 0
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
pub fn detect_initial_system_dark() -> bool {
    false
}

// 内置极简启动页:打包进二进制的 data: URL,不依赖后端与磁盘文件。窗口创建即有
// 内容可见;后端就绪后 navigate 到真实 UI 时整页替换。
fn splash_url() -> String {
    let html = r##"<!doctype html><html><head><meta charset="utf-8"><title>Claude 桌面工作台</title><style>
html,body{height:100%;margin:0}
body{display:flex;align-items:center;justify-content:center;background:#FFFFFF;color:#1A1A1A;font:14px -apple-system,"Segoe UI","Microsoft YaHei",sans-serif}
@media (prefers-color-scheme:dark){body{background:#18181A;color:#F4F4F5}.spin{border-top-color:#E58C6B}}
.box{text-align:center}
.spin{width:28px;height:28px;margin:0 auto 14px;border:3px solid rgba(125,125,125,.25);border-top-color:#1A1A1A;border-radius:50%;animation:r .9s linear infinite}
@keyframes r{to{transform:rotate(360deg)}}
</style></head><body><div data-tauri-drag-region style="position:fixed;inset:0 0 auto 0;height:38px"></div><div class="box"><div class="spin"></div><div id="st">正在启动后台服务…</div></div></body></html>"##;
    format!("data:text/html;charset=utf-8,{}", percent_encode(html))
}

// 更新启动页状态文案(WebviewWindow::eval 注入固定常量 JS,非执行外部数据)。
// text 为本文件内的常量中文,不含引号/换行,直接拼接安全。
fn set_splash_status(win: &tauri::WebviewWindow, text: &str) {
    let _ = win.eval(format!(
        "(function(){{var e=document.getElementById('st');if(e)e.textContent='{text}';}})()"
    ));
}

fn backend_addr(port: u16) -> String {
    format!("{BACKEND_HOST}:{port}")
}

fn backend_url(port: u16) -> String {
    format!("http://{BACKEND_HOST}:{port}")
}

fn port_accepts_tcp(port: u16) -> bool {
    if let Ok(mut addrs) = backend_addr(port).to_socket_addrs() {
        if let Some(addr) = addrs.next() {
            return TcpStream::connect_timeout(&addr, Duration::from_millis(120)).is_ok();
        }
    }
    false
}

fn backend_healthy(port: u16) -> bool {
    http_get_contains(port, "/api/health", "\"app\":\"claude-gui\"")
}

fn backend_has_local_routes(port: u16) -> bool {
    http_get_contains(port, "/api/bots/available", "\"available\"")
}

fn http_get_contains(port: u16, path: &str, needle: &str) -> bool {
    if let Ok(mut addrs) = backend_addr(port).to_socket_addrs() {
        if let Some(addr) = addrs.next() {
            if let Ok(mut stream) = TcpStream::connect_timeout(&addr, Duration::from_millis(300)) {
                let _ = stream.set_read_timeout(Some(Duration::from_millis(800)));
                let req = format!(
                    "GET {path} HTTP/1.1\r\nHost: {BACKEND_HOST}:{port}\r\nConnection: close\r\n\r\n"
                );
                if stream.write_all(req.as_bytes()).is_err() {
                    return false;
                }
                let mut buf = [0_u8; 4096];
                if let Ok(n) = stream.read(&mut buf) {
                    let text = String::from_utf8_lossy(&buf[..n]);
                    return text.starts_with("HTTP/1.1 200") && text.contains(needle);
                }
            }
        }
    }
    false
}

// r335b: 退出前与启动复用阶段探测 /api/health，严格核验 managedByShell=true 与副本单向指纹。
// 硬总超时 <= 1000ms（connect 300ms + 单次 read 上限 600ms + 总截止 950ms），防慢后端卡死退出路径。
fn backend_health_matches_shell_instance(port: u16, expected_fp: &str) -> bool {
    let deadline = Instant::now() + Duration::from_millis(950);
    let Ok(mut addrs) = backend_addr(port).to_socket_addrs() else {
        return false;
    };
    let Some(addr) = addrs.next() else {
        return false;
    };
    let Ok(mut stream) = TcpStream::connect_timeout(&addr, Duration::from_millis(300)) else {
        return false;
    };
    let _ = stream.set_write_timeout(Some(Duration::from_millis(200)));
    let req = format!(
        "GET /api/health HTTP/1.1\r\nHost: {BACKEND_HOST}:{port}\r\nConnection: close\r\n\r\n"
    );
    if stream.write_all(req.as_bytes()).is_err() {
        return false;
    }
    let mut raw = Vec::with_capacity(1024);
    let mut chunk = [0u8; 2048];
    while raw.len() < 16_384 {
        let Some(rem) = deadline.checked_duration_since(Instant::now()) else {
            break;
        };
        if rem.is_zero() {
            break;
        }
        let step_timeout = rem.min(Duration::from_millis(600));
        let _ = stream.set_read_timeout(Some(step_timeout));
        match stream.read(&mut chunk) {
            Ok(0) => break,
            Ok(n) => raw.extend_from_slice(&chunk[..n]),
            Err(_) => break,
        }
    }
    let text = String::from_utf8_lossy(&raw);
    tray::parse_health_ownership_match(&text, expected_fp)
}

fn reused_process_owned_on_os(app: &tauri::AppHandle, port: u16) -> bool {
    #[cfg(not(target_os = "windows"))]
    {
        stale_backend_owned_by_us(app, port)
    }
    #[cfg(target_os = "windows")]
    {
        let _ = (app, port);
        true
    }
}

// r335b: 单点幂等退出后端清理（仅从 RunEvent::Exit 与 restart_app 调用，单次 .take() 收口）。
fn cleanup_backend_on_exit(app: &tauri::AppHandle) {
    let owned = app
        .try_state::<ManagedBackend>()
        .and_then(|state| state.0.lock().ok().and_then(|mut guard| guard.take()));
    match owned {
        Some(BackendOwnership::Spawned(mut child)) => {
            let alive = matches!(child.try_wait(), Ok(None));
            if alive
                && tray::decide_backend_cleanup(true, None, false, false)
                    == tray::BackendCleanupPlan::KillSpawnedChild
            {
                kill_backend_tree(&mut child);
                let _ = child.wait();
            } else {
                log_startup("[tauri] spawned backend already exited before shutdown cleanup");
            }
        }
        Some(BackendOwnership::ReusedOwned { port, fingerprint }) => {
            let health_ok = backend_health_matches_shell_instance(port, &fingerprint);
            let os_owned = health_ok && reused_process_owned_on_os(app, port);
            match tray::decide_backend_cleanup(false, Some(port), os_owned, health_ok) {
                tray::BackendCleanupPlan::TerminateOwnedReusedPort(p) => {
                    terminate_port_backend(p);
                }
                _ => {
                    log_startup(&format!(
                        "[tauri] skipping termination on port {port}: backend ownership changed or external"
                    ));
                }
            }
        }
        Some(BackendOwnership::ExternalUnowned) | None => {
            log_startup("[tauri] no owned backend to terminate on exit");
        }
    }
}

// Resolve server/index.js: prefer the bundled resource dir, fall back to the
// repo layout used during `cargo run`/`cargo tauri dev`.
// 参数改为 AppHandle:后端初始化已移到后台线程,&App 不能跨线程,AppHandle 可。
fn resolve_server_entry(app: &tauri::AppHandle) -> Option<PathBuf> {
    if let Ok(res) = app.path().resource_dir() {
        // tauri packs the `../server` resource under an `_up_` subdir; try that
        // first, then the un-prefixed layout as a fallback.
        for prefix in ["_up_", ""] {
            let base = if prefix.is_empty() { res.clone() } else { res.join(prefix) };
            let bundled = base.join("server").join("index.js");
            if bundled.exists() {
                return Some(bundled);
            }
        }
    }
    let repo = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("server")
        .join("index.js");
    if repo.exists() {
        return Some(repo);
    }
    None
}

// Tauri v2 在 Windows 上 resource_dir() 常返回扩展长度路径(verbatim 前缀 `\\?\<盘符>:\…`,
// 网络盘是 `\\?\UNC\server\share\…`)。把这种路径作为入口脚本传给 node,node 解析主模块
// (resolveMainPath)处理不了 `\\?\` 前缀 → 退化成对裸盘符(如 `D:`)做 lstat →
// `EISDIR: illegal operation on a directory, lstat 'D:'` → 后端在进入 server 代码前就崩,
// 逐端口 "did not accept connections"。**装在任意非 C: 盘(D/E/F/G、外接 U 盘/硬盘)都会中招**
// (C: 盘和 dev 模式恰好不复现)。去掉前缀还原成普通 `X:\…` / `\\server\share\…` 即可。
//
// 纯字符串实现、不按平台 cfg:Mac/Linux 的 POSIX 路径(以 `/` 开头)永远不匹配 `\\?\`,
// 原样返回——所以同一份逻辑在 Windows 修 verbatim、在 Mac 是无害直通(外接盘 /Volumes/… 照常)。
// 这样还能在任意平台 `cargo test` 验证(见下方 tests),不必只在 Windows 上才能测。
fn strip_verbatim_prefix(p: PathBuf) -> PathBuf {
    PathBuf::from(strip_verbatim_str(&p.to_string_lossy()))
}

fn strip_verbatim_str(s: &str) -> String {
    if s.as_bytes()
        .get(..8)
        .is_some_and(|b| b.eq_ignore_ascii_case(br"\\?\UNC\"))
    {
        return format!(r"\\{}", &s[8..]);
    }
    if let Some(rest) = s.strip_prefix(r"\\?\") {
        return rest.to_string();
    }
    s.to_string()
}

#[cfg(test)]
mod splash_tests {
    use super::{
        detect_initial_system_dark, hkey_current_user_ptr, initial_window_background_color,
        splash_url,
    };
    // setup 里对 splash_url().parse() 用了 unwrap:若编码不合法是"启动即崩",
    // 这里锁死 data: URL 必须可被 Url 解析(含中文文案的 percent-encode)。
    #[test]
    fn splash_data_url_parses() {
        let u = splash_url();
        assert!(u.starts_with("data:text/html;charset=utf-8,"));
        let parsed: tauri::Url = u.parse().expect("splash data url must parse");
        assert_eq!(parsed.scheme(), "data");
        let lower = u.to_ascii_lowercase();
        assert!(!lower.contains("faf9f5"), "splash_url 不得残留旧暖米底 #faf9f5");
        assert!(lower.contains("ffffff"), "splash_url 浅色底须为 #FFFFFF");
        assert!(lower.contains("18181a"), "splash_url 深色底须为 #18181A");
    }

    #[test]
    fn initial_bg_color_matches_system_theme() {
        assert_eq!(
            initial_window_background_color(false),
            tauri::window::Color(255, 255, 255, 255)
        );
        assert_eq!(
            initial_window_background_color(true),
            tauri::window::Color(24, 24, 26, 255)
        );
        // 探测函数在当前宿主机必须无 panic 返回 bool
        let detected = detect_initial_system_dark();
        let chosen = initial_window_background_color(detected);
        assert_eq!(chosen, if detected {
            tauri::window::Color(24, 24, 26, 255)
        } else {
            tauri::window::Color(255, 255, 255, 255)
        });
    }

    #[test]
    fn hkey_current_user_sign_extends_per_winreg_abi() {
        let ptr = hkey_current_user_ptr();
        #[cfg(target_pointer_width = "64")]
        assert_eq!(ptr as usize, 0xFFFF_FFFF_8000_0001_usize);
        #[cfg(target_pointer_width = "32")]
        assert_eq!(ptr as usize, 0x8000_0001_usize);
    }
}

#[cfg(test)]
mod path_tests {
    use super::strip_verbatim_str;
    #[test]
    fn strips_any_drive_and_unc_keeps_others() {
        // 任意盘符(含外接盘映射成的盘符)都剥成普通绝对路径
        assert_eq!(strip_verbatim_str(r"\\?\C:\a\server\index.js"), r"C:\a\server\index.js");
        assert_eq!(strip_verbatim_str(r"\\?\D:\x"), r"D:\x");
        assert_eq!(strip_verbatim_str(r"\\?\E:\cc-gui\server\index.js"), r"E:\cc-gui\server\index.js");
        assert_eq!(strip_verbatim_str(r"\\?\G:\u\v"), r"G:\u\v");
        // 网络盘(UNC)还原成 \\server\share\…
        assert_eq!(strip_verbatim_str(r"\\?\UNC\srv\share\server\index.js"), r"\\srv\share\server\index.js");
        // 已是普通路径 / Mac POSIX 路径 / 外接盘 /Volumes:原样不动
        assert_eq!(strip_verbatim_str(r"D:\already\clean"), r"D:\already\clean");
        assert_eq!(strip_verbatim_str("/Applications/cc-gui.app/Contents/Resources/_up_/server/index.js"),
                   "/Applications/cc-gui.app/Contents/Resources/_up_/server/index.js");
        assert_eq!(strip_verbatim_str("/Volumes/USB DISK/cc-gui.app/server/index.js"),
                   "/Volumes/USB DISK/cc-gui.app/server/index.js");
    }
}

#[cfg(test)]
mod node_probe_tests {
    use super::{best_nvm_version_dir, nvm_settings_symlink};

    #[test]
    fn picks_highest_nvm_version_numerically() {
        let names: Vec<String> = ["v18.19.1", "v20.9.0", "v20.11.0", "temp", "elevation"]
            .iter().map(|s| s.to_string()).collect();
        // 数字逐段比较:v20.11.0 > v20.9.0(按字符串比较会选错)
        assert_eq!(best_nvm_version_dir(&names).as_deref(), Some("v20.11.0"));
        // 无版本目录 / 空列表 → None
        assert_eq!(best_nvm_version_dir(&["temp".to_string()]), None);
        assert_eq!(best_nvm_version_dir(&[]), None);
        // 非 v 前缀或非数字段不参与
        let mixed: Vec<String> = ["v8", "version-x", "v10.0.0"].iter().map(|s| s.to_string()).collect();
        assert_eq!(best_nvm_version_dir(&mixed).as_deref(), Some("v10.0.0"));
    }

    #[test]
    fn parses_nvm_settings_symlink_path() {
        // nvm-windows settings.txt 实际格式(CRLF,root/path/arch/proxy 各一行)
        let s = "root: C:\\Users\\a\\AppData\\Roaming\\nvm\r\npath: C:\\Program Files\\nodejs\r\narch: 64\r\nproxy: none\r\n";
        assert_eq!(nvm_settings_symlink(s).as_deref(), Some(r"C:\Program Files\nodejs"));
        // 没有 path 行 / path 为空 → None
        assert_eq!(nvm_settings_symlink("root: C:\\x\r\narch: 64\r\n"), None);
        assert_eq!(nvm_settings_symlink("path:\n"), None);
    }
}

#[cfg(test)]
mod hotkey_tests {
    use super::{parse_json_string_field, sanitize_accel};
    #[test]
    fn parses_accelerator_field() {
        let j = r#"{ "enabled": true, "accelerator": "CmdOrCtrl+Shift+2" }"#;
        assert_eq!(parse_json_string_field(j, "accelerator").as_deref(), Some("CmdOrCtrl+Shift+2"));
        // 紧凑写法(无空格)
        assert_eq!(parse_json_string_field(r#"{"accelerator":"Alt+F1"}"#, "accelerator").as_deref(), Some("Alt+F1"));
        // 缺字段 → None
        assert_eq!(parse_json_string_field(r#"{"enabled":false}"#, "accelerator"), None);
        // 空值 → Some("")(调用方再 filter 掉)
        assert_eq!(parse_json_string_field(r#"{"accelerator":""}"#, "accelerator").as_deref(), Some(""));
    }

    #[test]
    fn sanitize_accel_accepts_valid_and_rejects_junk() {
        // 合法键位保留(与前端生成的一致)
        assert_eq!(sanitize_accel("CmdOrCtrl+Shift+2").as_deref(), Some("CmdOrCtrl+Shift+2"));
        assert_eq!(sanitize_accel("Alt+F1").as_deref(), Some("Alt+F1"));
        // 前后空白裁剪
        assert_eq!(sanitize_accel("  CmdOrCtrl+X  ").as_deref(), Some("CmdOrCtrl+X"));
        // 空/纯空白 → None
        assert_eq!(sanitize_accel(""), None);
        assert_eq!(sanitize_accel("   "), None);
        // 非法字符(引号/反斜杠/连字符等)一律拒绝,防注入
        assert_eq!(sanitize_accel("Cmd+\"; rm -rf"), None);
        assert_eq!(sanitize_accel("Ctrl-Alt-Del"), None);
        assert_eq!(sanitize_accel("Cmd+\\"), None);
    }
}

fn bundled_local_routes_present(app: &tauri::AppHandle) -> bool {
    if let Ok(res) = app.path().resource_dir() {
        for prefix in ["_up_", ""] {
            let base = if prefix.is_empty() { res.clone() } else { res.join(prefix) };
            if base.join("server").join("routes").join("bots.local.js").exists() {
                return true;
            }
        }
    }
    false
}

// 找 node 可执行文件。macOS Finder 启动 GUI 程序时 PATH=minimal
// (/usr/bin:/bin:/usr/sbin:/sbin),Homebrew 装的 /opt/homebrew/bin/node 或
// /usr/local/bin/node 不在里面 → Command::new("node") 直接 ENOENT → spawn
// 失败 → port 永不 up → webview 加载 6677 一片空白(用户报告 v0.1.x 在
// Mac 上空白屏的根因)。
// macOS/Linux:用用户的登录 shell 解析 node —— 这等价于"用户在终端里 `which node`
// 看到的那个",一举覆盖 nvm/fnm/asdf/volta/n 等所有把 node 挂进 shell 初始化的版本
// 管理器(Finder 启动的 app 拿不到这些 shim,固定路径列表也覆盖不全)。这是"终端里
// node -v 有版本、app 却扫不到"在 macOS 上的根治。
#[cfg(unix)]
fn node_from_login_shell() -> Option<PathBuf> {
    let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/zsh".to_string());
    let out = std::process::Command::new(&shell)
        .args(["-lic", "command -v node 2>/dev/null"])
        .output()
        .ok()?;
    let line = String::from_utf8_lossy(&out.stdout);
    let p = line.lines().next().map(|s| s.trim()).unwrap_or("");
    if p.is_empty() { return None; }
    let pb = PathBuf::from(p);
    if pb.exists() { Some(pb) } else { None }
}

// nvm-windows 的版本目录名形如 "v20.11.0";按数字逐段比较挑最高版本。
// 纯函数(不碰文件系统),任意平台可单测;字符串比较会把 v20.9.0 排在 v20.11.0 后,必须数字比。
fn best_nvm_version_dir(names: &[String]) -> Option<String> {
    fn ver_key(name: &str) -> Option<Vec<u64>> {
        let parts: Option<Vec<u64>> = name
            .strip_prefix('v')?
            .split('.')
            .map(|p| p.parse::<u64>().ok())
            .collect();
        parts.filter(|v| !v.is_empty())
    }
    names
        .iter()
        .filter_map(|n| ver_key(n).map(|k| (k, n.clone())))
        .max_by(|a, b| a.0.cmp(&b.0))
        .map(|(_, n)| n)
}

// 解析 nvm-windows settings.txt 的 `path:` 行 —— 那是"当前启用版本"的符号链接目录
// (默认 C:\Program Files\nodejs,可自定义),node.exe 就在它下面。纯函数,可单测。
fn nvm_settings_symlink(settings: &str) -> Option<String> {
    for line in settings.lines() {
        if let Some(rest) = line.trim().strip_prefix("path:") {
            let p = rest.trim();
            if !p.is_empty() {
                return Some(p.to_string());
            }
        }
    }
    None
}

// Windows 常见 node 安装位候选(含各包管理器),返回 (路径, 来源说明) 供探测/日志/报错框共用。
// 背景:Explorer 双击启动的 GUI 进程继承的 PATH 是登录时的快照 —— 用户装完 node 没重启
// (或 node 只写进了用户 PATH 而进程读的是旧值)时 PATH 探测必失败,必须按安装位兜底。
// 用 cfg!() 运行时判断而非 #[cfg] 条件编译,让这段 Windows 逻辑在 mac 上也参与编译与单测。
fn windows_node_candidates() -> Vec<(PathBuf, &'static str)> {
    let env_or = |key: &str, default: &str| std::env::var(key).unwrap_or_else(|_| default.to_string());
    // 用环境变量而非硬编码 C:\ —— 系统盘不是 C: 的机器(或重定向的 Program Files)也能中。
    let program_files = env_or("ProgramFiles", r"C:\Program Files");
    let program_files_x86 = env_or("ProgramFiles(x86)", r"C:\Program Files (x86)");
    let localapp = std::env::var("LOCALAPPDATA").unwrap_or_default();
    let appdata = std::env::var("APPDATA").unwrap_or_default();
    let userprofile = std::env::var("USERPROFILE").unwrap_or_default();
    let mut out: Vec<(PathBuf, &'static str)> = vec![
        (PathBuf::from(format!(r"{program_files}\nodejs\node.exe")), "官方安装(所有用户)"),
        (PathBuf::from(format!(r"{program_files_x86}\nodejs\node.exe")), "官方安装(x86)"),
    ];
    if !localapp.is_empty() {
        // 官方安装器选"仅为当前用户安装"时落在 %LOCALAPPDATA%\Programs\nodejs
        out.push((PathBuf::from(format!(r"{localapp}\Programs\nodejs\node.exe")), "官方安装(仅当前用户)"));
        out.push((PathBuf::from(format!(r"{localapp}\Volta\bin\node.exe")), "Volta"));
    }
    // nvm-windows:node.exe 不在 %APPDATA%\nvm 根目录(此前候选写的是根目录,永远探不到)。
    // 先取 settings.txt 里 path: 指向的"当前版本"符号链接,再兜底扫 v* 版本目录取最高版。
    if !appdata.is_empty() {
        let nvm_root = format!(r"{appdata}\nvm");
        if let Ok(settings) = std::fs::read_to_string(format!(r"{nvm_root}\settings.txt")) {
            if let Some(link) = nvm_settings_symlink(&settings) {
                out.push((PathBuf::from(format!(r"{link}\node.exe")), "nvm-windows(当前版本)"));
            }
        }
        if let Ok(entries) = std::fs::read_dir(&nvm_root) {
            let names: Vec<String> = entries
                .filter_map(|e| e.ok())
                .filter(|e| e.path().is_dir())
                .filter_map(|e| e.file_name().into_string().ok())
                .collect();
            if let Some(best) = best_nvm_version_dir(&names) {
                out.push((PathBuf::from(format!(r"{nvm_root}\{best}\node.exe")), "nvm-windows(最高版本)"));
            }
        }
    }
    if !userprofile.is_empty() {
        out.push((PathBuf::from(format!(r"{userprofile}\scoop\shims\node.exe")), "scoop(shim)"));
        // scoop 真身:apps\nodejs*\current\node.exe(nodejs / nodejs-lts 两种包名)
        if let Ok(entries) = std::fs::read_dir(format!(r"{userprofile}\scoop\apps")) {
            for e in entries.filter_map(|e| e.ok()) {
                if let Ok(name) = e.file_name().into_string() {
                    if name.to_ascii_lowercase().starts_with("nodejs") {
                        out.push((PathBuf::from(format!(r"{}\current\node.exe", e.path().display())), "scoop(app)"));
                    }
                }
            }
        }
    }
    out.push((PathBuf::from(r"C:\ProgramData\chocolatey\bin\node.exe"), "chocolatey"));
    out
}

fn find_system_node() -> Option<PathBuf> {
    // 1) 走过滤后的继承 PATH 找（拦截 . / .. / 相对路径 / 非法段，防工作目录劫持）
    if let Ok(path_var) = std::env::var("PATH") {
        let sep = if cfg!(windows) { ';' } else { ':' };
        for dir in filter_path_entries(&path_var, sep, cfg!(windows)) {
            let exe = if cfg!(windows) { "node.exe" } else { "node" };
            let candidate = PathBuf::from(dir).join(exe);
            if candidate.exists() { return Some(candidate); }
        }
    }
    // 1.5) macOS/Linux:登录 shell 解析(覆盖 nvm/fnm/asdf/volta 等版本管理器)
    #[cfg(unix)]
    { if let Some(p) = node_from_login_shell() { return Some(p); } }
    // 2) fallback 已知安装路径(覆盖 Finder 启动的 minimal PATH / Explorer 的旧 PATH 快照)。
    let home = std::env::var("HOME").unwrap_or_default();
    if cfg!(target_os = "windows") {
        for (pb, src) in windows_node_candidates() {
            if pb.exists() {
                // 命中固定安装位=PATH 探测失败的兜底成功,记来源便于诊断
                log_startup(&format!("[tauri] find_node: hit fixed candidate [{src}] {}", pb.display()));
                return Some(pb);
            }
        }
    } else {
        let candidates: Vec<String> = if cfg!(target_os = "macos") {
            vec![
                "/opt/homebrew/bin/node".into(),     // Apple Silicon Homebrew
                "/usr/local/bin/node".into(),        // Intel Homebrew / nvm 默认
                "/usr/bin/node".into(),              // 系统(罕见)
                format!("{home}/.volta/bin/node"),   // Volta
                format!("{home}/.asdf/shims/node"),  // asdf
                format!("{home}/n/bin/node"),        // n
            ]
        } else {
            vec![
                "/usr/bin/node".into(), "/usr/local/bin/node".into(),
                format!("{home}/.volta/bin/node"), format!("{home}/.asdf/shims/node"),
            ]
        };
        for p in &candidates {
            let pb = PathBuf::from(p);
            if pb.exists() { return Some(pb); }
        }
    }
    // 3) Windows 兜底:从 Explorer 双击启动的 app 继承的 PATH 可能是"装 node 之前"的
    // 旧值(PATH 改动要重登/重启 Explorer 才传播到已运行的 shell),且官方 node 未必装在
    // C:\Program Files\nodejs(自定义目录/按用户安装/nvm/scoop 等)。这里读注册表里的
    // **实时** PATH(Machine+User,不受进程旧 PATH 影响)逐目录找,再退而用 `where node`。
    // 这是"shell 里 node -v 有版本、app 却报找不到 node"(用户报告)的根治。
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const NO_WINDOW: u32 = 0x08000000; // CREATE_NO_WINDOW:GUI 进程下不闪黑窗
        if let Ok(out) = std::process::Command::new("powershell")
            .args([
                "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command",
                "[Console]::OutputEncoding=[System.Text.Encoding]::UTF8;[Environment]::GetEnvironmentVariable('Path','Machine')+';'+[Environment]::GetEnvironmentVariable('Path','User')",
            ])
            .creation_flags(NO_WINDOW)
            .output()
        {
            let path_now = String::from_utf8_lossy(&out.stdout);
            for dir in filter_path_entries(&path_now, ';', true) {
                let candidate = PathBuf::from(dir).join("node.exe");
                if candidate.is_file() {
                    log_startup(&format!("[tauri] find_node: hit via registry live PATH {}", candidate.display()));
                    return Some(candidate);
                }
            }
        }
        if let Ok(out) = std::process::Command::new("cmd")
            .args(["/d", "/c", "chcp 65001 >nul 2>&1 & where.exe node"])
            .creation_flags(NO_WINDOW)
            .output()
        {
            let where_out = String::from_utf8_lossy(&out.stdout);
            let mut fallback_hit: Option<PathBuf> = None;
            for raw_line in where_out.lines() {
                let trimmed = raw_line.trim();
                if trimmed.is_empty() {
                    continue;
                }
                let pb = PathBuf::from(trimmed);
                if !pb.is_file() {
                    continue;
                }
                if pb.extension().and_then(|e| e.to_str()).map(|e| e.eq_ignore_ascii_case("exe")).unwrap_or(false) {
                    log_startup(&format!("[tauri] find_node: hit via `where node` {}", pb.display()));
                    return Some(pb);
                }
                if fallback_hit.is_none() {
                    fallback_hit = Some(pb);
                }
            }
            if let Some(pb) = fallback_hit {
                log_startup(&format!("[tauri] find_node: hit via `where node` {}", pb.display()));
                return Some(pb);
            }
        }
    }
    // 全部落空:把实际探测过的固定安装位落盘,用户回传日志即可看出差在哪一环。
    if cfg!(target_os = "windows") {
        let probed: Vec<String> = windows_node_candidates()
            .iter()
            .map(|(p, src)| format!("[{src}] {}", p.display()))
            .collect();
        log_startup(&format!(
            "[tauri] find_node: MISS — inherited PATH / registry PATH / where node all failed; fixed candidates probed: {}",
            probed.join(" ; ")
        ));
    }
    None
}

// ── r326: 内置核心运行环境安全锚定、路径过滤与回退状态机 ────────────────────────

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum NodeSource {
    Bundled,
    System,
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct BundledFailure {
    reason: &'static str, // validation_failed | spawn_error | early_exit | timeout
    detail: String,
}

#[derive(Clone, Debug)]
struct BundledRuntime {
    canonical_anchor: PathBuf,
    rel_prefix: Vec<&'static str>,
    node_path: PathBuf,
}

fn is_unsafe_raw_path(s: &str, is_windows: bool) -> bool {
    if s.is_empty() || s.chars().any(|c| c.is_control()) {
        return true;
    }
    if is_windows {
        let b = s.as_bytes();
        if b.len() >= 2 && (b[0] == b'\\' || b[0] == b'/') && (b[1] == b'\\' || b[1] == b'/') {
            return true;
        }
    }
    false
}

fn is_unsafe_canonical_path(s: &str, is_windows: bool) -> bool {
    if s.is_empty() || s.chars().any(|c| c.is_control()) {
        return true;
    }
    if is_windows {
        if s.starts_with(r"\\?\UNC\") || s.starts_with(r"\\.\") || s.starts_with(r"\\") {
            return true;
        }
    }
    false
}

fn normalize_for_prefix_cmp(p: &std::path::Path, is_windows: bool) -> String {
    let raw = strip_verbatim_str(&p.to_string_lossy());
    if is_windows {
        raw.replace('/', "\\").trim_end_matches('\\').to_ascii_lowercase()
    } else {
        let trimmed = raw.trim_end_matches('/');
        if trimmed.is_empty() { "/".to_string() } else { trimmed.to_string() }
    }
}

fn is_strictly_inside(child: &std::path::Path, anchor: &std::path::Path, is_windows: bool) -> bool {
    let c = normalize_for_prefix_cmp(child, is_windows);
    let a = normalize_for_prefix_cmp(anchor, is_windows);
    if c == a {
        return false;
    }
    let sep = if is_windows { '\\' } else { '/' };
    let prefix = if a.ends_with(sep) { a } else { format!("{a}{sep}") };
    c.starts_with(&prefix)
}

fn is_reparse_or_symlink(meta: &std::fs::Metadata) -> bool {
    if meta.file_type().is_symlink() {
        return true;
    }
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
        if meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return true;
        }
    }
    false
}

fn verify_bundled_path_chain(
    anchor: &std::path::Path,
    rel_segs: &[&str],
    expect_dir: bool,
    expect_exec: bool,
) -> Result<PathBuf, String> {
    let is_windows = cfg!(target_os = "windows");
    let raw_anchor_str = anchor.to_string_lossy();
    if is_windows
        && (raw_anchor_str.starts_with(r"\\.\")
            || raw_anchor_str
                .as_bytes()
                .get(..8)
                .is_some_and(|b| b.eq_ignore_ascii_case(br"\\?\UNC\")))
    {
        return Err("unsafe verbatim device/UNC anchor path".to_string());
    }
    let anchor_clean = strip_verbatim_prefix(anchor.to_path_buf());
    let anchor_str = anchor_clean.to_string_lossy();
    if is_unsafe_raw_path(&anchor_str, is_windows) {
        return Err("unsafe anchor path".to_string());
    }
    let canon_anchor_raw = std::fs::canonicalize(&anchor_clean)
        .map_err(|e| format!("anchor canonicalize failed: {e}"))?;
    let canon_anchor = strip_verbatim_prefix(canon_anchor_raw);
    if is_unsafe_canonical_path(&canon_anchor.to_string_lossy(), is_windows) {
        return Err("unsafe canonical anchor path".to_string());
    }

    let mut cur = anchor_clean;
    for (idx, seg) in rel_segs.iter().enumerate() {
        if seg.is_empty()
            || *seg == "."
            || *seg == ".."
            || seg.contains('/')
            || seg.contains('\\')
            || seg.chars().any(|c| c.is_control())
        {
            return Err(format!("invalid path segment: {seg}"));
        }
        let is_last = idx + 1 == rel_segs.len();
        cur.push(seg);
        let meta = std::fs::symlink_metadata(&cur)
            .map_err(|e| format!("missing segment {}: {e}", cur.display()))?;
        if is_reparse_or_symlink(&meta) {
            return Err(format!("symlink or reparse point rejected: {}", cur.display()));
        }
        if is_last {
            if expect_dir {
                if !meta.is_dir() {
                    return Err(format!("expected directory: {}", cur.display()));
                }
            } else {
                if !meta.is_file() || meta.len() == 0 {
                    return Err(format!("expected non-empty regular file: {}", cur.display()));
                }
                #[cfg(unix)]
                if expect_exec {
                    use std::os::unix::fs::PermissionsExt;
                    if meta.permissions().mode() & 0o111 == 0 {
                        return Err(format!("file not executable: {}", cur.display()));
                    }
                }
                #[cfg(not(unix))]
                let _ = expect_exec;
            }
        } else if !meta.is_dir() {
            return Err(format!("parent segment is not a directory: {}", cur.display()));
        }
    }

    let canon_target_raw = std::fs::canonicalize(&cur)
        .map_err(|e| format!("target canonicalize failed: {e}"))?;
    let canon_target = strip_verbatim_prefix(canon_target_raw);
    if is_unsafe_canonical_path(&canon_target.to_string_lossy(), is_windows) {
        return Err("unsafe canonical target path".to_string());
    }
    if !is_strictly_inside(&canon_target, &canon_anchor, is_windows) {
        return Err(format!(
            "resolved path escapes resource root: {}",
            canon_target.display()
        ));
    }
    Ok(canon_target)
}

fn resolve_bundled_runtime_in(
    anchor: &std::path::Path,
    candidates: &[&'static [&'static str]],
) -> Result<BundledRuntime, Option<BundledFailure>> {
    let node_name = if cfg!(target_os = "windows") { "node.exe" } else { "node" };
    let anchor_clean = strip_verbatim_prefix(anchor.to_path_buf());
    for rel_prefix in candidates {
        let mut dir_path = anchor_clean.clone();
        for s in *rel_prefix {
            dir_path.push(s);
        }
        if std::fs::symlink_metadata(&dir_path).is_err() {
            continue;
        }
        if let Err(detail) = verify_bundled_path_chain(&anchor_clean, rel_prefix, true, false) {
            return Err(Some(BundledFailure {
                reason: "validation_failed",
                detail,
            }));
        }
        let canonical_anchor = match std::fs::canonicalize(&anchor_clean) {
            Ok(p) => strip_verbatim_prefix(p),
            Err(e) => {
                return Err(Some(BundledFailure {
                    reason: "validation_failed",
                    detail: format!("anchor canonicalize failed: {e}"),
                }));
            }
        };
        let mut partial_path = canonical_anchor.clone();
        for s in *rel_prefix {
            partial_path.push(s);
        }
        partial_path.push(".partial");
        if std::fs::symlink_metadata(&partial_path).is_ok() {
            return Err(Some(BundledFailure {
                reason: "validation_failed",
                detail: "bundled runtime contains .partial marker".to_string(),
            }));
        }
        let mut manifest_segs: Vec<&str> = rel_prefix.to_vec();
        manifest_segs.push("manifest.json");
        let manifest_path = match verify_bundled_path_chain(&canonical_anchor, &manifest_segs, false, false) {
            Ok(p) => p,
            Err(detail) => {
                return Err(Some(BundledFailure {
                    reason: "validation_failed",
                    detail: format!("manifest invalid: {detail}"),
                }));
            }
        };
        match std::fs::symlink_metadata(&manifest_path) {
            Ok(meta) if !is_reparse_or_symlink(&meta) && meta.is_file() && meta.len() <= 1024 * 1024 => {}
            Ok(meta) if meta.len() > 1024 * 1024 => {
                return Err(Some(BundledFailure {
                    reason: "validation_failed",
                    detail: "manifest.json exceeds 1 MiB limit".to_string(),
                }));
            }
            _ => {
                return Err(Some(BundledFailure {
                    reason: "validation_failed",
                    detail: "manifest.json metadata invalid or symlink".to_string(),
                }));
            }
        }
        let mut node_segs: Vec<&str> = rel_prefix.to_vec();
        node_segs.push("bin");
        node_segs.push(node_name);
        match verify_bundled_path_chain(&canonical_anchor, &node_segs, false, true) {
            Ok(node_path) => {
                return Ok(BundledRuntime {
                    canonical_anchor,
                    rel_prefix: rel_prefix.to_vec(),
                    node_path,
                });
            }
            Err(detail) => {
                return Err(Some(BundledFailure {
                    reason: "validation_failed",
                    detail,
                }));
            }
        }
    }
    Err(None)
}

fn resolve_bundled_runtime(app: &tauri::AppHandle) -> Result<BundledRuntime, Option<BundledFailure>> {
    // 严禁读取外部环境变量覆写内置目录；唯一锚点为 resource_dir（开发态未打包时回落 CARGO_MANIFEST_DIR/..）。
    if let Ok(res_dir) = app.path().resource_dir() {
        let anchor = strip_verbatim_prefix(res_dir);
        let candidates: &[&'static [&'static str]] = &[
            &["_up_", "vendor", "bundled-runtime"],
            &["vendor", "bundled-runtime"],
        ];
        match resolve_bundled_runtime_in(&anchor, candidates) {
            Ok(rt) => return Ok(rt),
            Err(Some(fail)) => return Err(Some(fail)),
            Err(None) => {}
        }
    }
    #[cfg(debug_assertions)]
    {
        let repo_root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("..");
        let candidates: &[&'static [&'static str]] = &[&["vendor", "bundled-runtime"]];
        return resolve_bundled_runtime_in(&repo_root, candidates);
    }
    #[cfg(not(debug_assertions))]
    {
        Err(None)
    }
}

fn bundled_extra_bin_dirs(rt: &BundledRuntime) -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    let mut bin_segs = rt.rel_prefix.clone();
    bin_segs.push("bin");
    if let Ok(p) = verify_bundled_path_chain(&rt.canonical_anchor, &bin_segs, true, false) {
        dirs.push(p);
    }
    if cfg!(target_os = "windows") {
        let mut git_cmd_segs = rt.rel_prefix.clone();
        git_cmd_segs.push("git");
        git_cmd_segs.push("cmd");
        if let Ok(p) = verify_bundled_path_chain(&rt.canonical_anchor, &git_cmd_segs, true, false) {
            dirs.push(p);
        }
    }
    dirs
}

fn resolve_bundled_git_bash(rt: &BundledRuntime) -> Option<PathBuf> {
    if !cfg!(target_os = "windows") {
        return None;
    }
    let mut segs = rt.rel_prefix.clone();
    segs.extend(["git", "bin", "bash.exe"]);
    verify_bundled_path_chain(&rt.canonical_anchor, &segs, false, true).ok()
}

fn is_node_missing_for_dialog(
    system_node_present: bool,
    bundled_node_missing: bool,
    bundled_failed: bool,
) -> bool {
    !system_node_present && (bundled_node_missing || bundled_failed)
}

fn filter_path_entries(raw: &str, sep: char, is_windows: bool) -> Vec<String> {
    let mut out = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for entry in raw.split(sep) {
        let mut s = entry.trim();
        if s.is_empty() {
            continue;
        }
        if is_windows {
            if s.starts_with('"') && s.ends_with('"') && s.len() >= 2 {
                s = s[1..s.len() - 1].trim();
            }
            if s.contains('"') {
                continue;
            }
        }
        if is_unsafe_raw_path(s, is_windows) {
            continue;
        }
        let is_abs = if is_windows {
            let b = s.as_bytes();
            b.len() >= 3 && b[0].is_ascii_alphabetic() && b[1] == b':' && (b[2] == b'\\' || b[2] == b'/')
                && !s[2..].contains(':')
        } else {
            s.starts_with('/')
        };
        if !is_abs {
            continue;
        }
        let has_dot_seg = s.split(|c| c == '/' || c == '\\').any(|seg| seg == "." || seg == "..");
        if has_dot_seg {
            continue;
        }
        let key = s.to_ascii_lowercase();
        if seen.insert(key) {
            out.push(s.to_string());
        }
    }
    out
}

fn build_backend_path(
    node: &std::path::Path,
    source: NodeSource,
    bundled_bin_dirs: &[PathBuf],
    raw_path: &str,
    is_windows: bool,
) -> String {
    let sep = if is_windows { ';' } else { ':' };
    let mut ordered = Vec::new();
    if source == NodeSource::System {
        if let Some(parent) = node.parent() {
            ordered.push(parent.to_string_lossy().to_string());
        }
    }
    for d in bundled_bin_dirs {
        ordered.push(d.to_string_lossy().to_string());
    }
    if source == NodeSource::Bundled {
        if let Some(parent) = node.parent() {
            ordered.push(parent.to_string_lossy().to_string());
        }
    }
    if !is_windows {
        ordered.push("/opt/homebrew/bin".to_string());
        ordered.push("/usr/local/bin".to_string());
    }
    let joined_prefix = ordered.join(&sep.to_string());
    let combined = if raw_path.is_empty() {
        joined_prefix
    } else {
        format!("{joined_prefix}{sep}{raw_path}")
    };
    filter_path_entries(&combined, sep, is_windows).join(&sep.to_string())
}

fn spawn_backend_with_node(
    app: &tauri::AppHandle,
    port: u16,
    node: &std::path::Path,
    source: NodeSource,
    bundled_rt: Option<&BundledRuntime>,
    fallback_reason: Option<&str>,
) -> Result<Child, BundledFailure> {
    let entry = resolve_server_entry(app).ok_or_else(|| {
        let msg = "server/index.js not found in bundled resources or repo layout".to_string();
        log_startup(&format!("[tauri] {msg}"));
        BundledFailure { reason: "spawn_error", detail: msg }
    })?;
    // 去掉 Windows verbatim 前缀(\\?\),否则 node 解析入口脚本即崩(见 strip_verbatim_prefix)。
    let entry = strip_verbatim_prefix(entry);
    let node_clean = strip_verbatim_prefix(node.to_path_buf());
    log_startup(&format!(
        "[tauri] spawn_backend source={source:?} node={} entry={}",
        node_clean.display(),
        entry.display()
    ));
    // cwd = the directory containing `server/` (so relative paths in the server resolve).
    let cwd = entry.parent().and_then(|p| p.parent()).map(PathBuf::from);
    let mut cmd = Command::new(&node_clean);
    cmd.arg(&entry)
        .env("PORT", port.to_string())
        // 不强制 HOST:让 server 读 ~/.claude-gui/network.json 决定绑定(支持默认局域网
        // 及设置页的局域网开关)。health 探测仍连 127.0.0.1,而 0.0.0.0 含 loopback 故可达。
        .env("CGUI_TAURI", "1")
        .env("CGUI_ENABLE_LOCAL_ROUTES", "1")
        .env("CGUI_DISABLE_FILE_WATCHER", "1");
    if source == NodeSource::System {
        if let Some(reason) = fallback_reason {
            // 只传递只读故障状态枚举，不含任何目录覆写能力
            cmd.env("CGUI_BUNDLED_NODE_FALLBACK", "1")
                .env("CGUI_BUNDLED_NODE_FALLBACK_REASON", reason);
        }
    }
    let bundled_dirs = bundled_rt.map(bundled_extra_bin_dirs).unwrap_or_default();
    let current_path = std::env::var("PATH").unwrap_or_default();
    let merged_path = build_backend_path(&node_clean, source, &bundled_dirs, &current_path, cfg!(target_os = "windows"));
    cmd.env("PATH", merged_path);
    if cfg!(target_os = "windows") {
        if let Some(rt) = bundled_rt {
            if let Some(bash_path) = resolve_bundled_git_bash(rt) {
                cmd.env("CLAUDE_CODE_GIT_BASH_PATH", bash_path);
            }
        }
    }
    if let Some(dir) = cwd {
        cmd.current_dir(dir);
    }
    // P1: Windows 上 node 是 console 程序,不加 CREATE_NO_WINDOW 会弹一个常驻 cmd
    // 窗口(用户报告"退出 GUI 后 cmd 还开着"的来源之一)。
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW
    }
    // 关键(Windows 根因):Tauri 是 GUI 子系统进程、无 console,加上 CREATE_NO_WINDOW,
    // 默认继承给 node 的 stdout/stderr 是无效句柄。把子进程 stdout 丢 null、stderr 重定向到
    // ~/.claude-gui/server.log(超 5MB 滚动)。
    {
        cmd.stdout(std::process::Stdio::null());
        let home = user_home_dir().unwrap_or_else(|| ".".to_string());
        let log_dir = PathBuf::from(home).join(".claude-gui");
        let _ = std::fs::create_dir_all(&log_dir);
        let server_log = log_dir.join("server.log");
        if let Ok(meta) = std::fs::metadata(&server_log) {
            if meta.len() > 5 * 1024 * 1024 {
                let _ = std::fs::rename(&server_log, log_dir.join("server.log.old"));
            }
        }
        match OpenOptions::new().create(true).append(true).open(&server_log) {
            Ok(f) => { cmd.stderr(std::process::Stdio::from(f)); }
            Err(_) => { cmd.stderr(std::process::Stdio::null()); }
        }
    }
    cmd.spawn().map_err(|e| {
        let msg = format!("failed to spawn node backend: {e}");
        log_startup(&format!("[tauri] {msg}"));
        BundledFailure { reason: "spawn_error", detail: msg }
    })
}

fn wait_child_until_accepting(
    child: &mut Child,
    port: u16,
    timeout: Duration,
) -> Result<(), BundledFailure> {
    let start = Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                // 即使退出码为 0，在端口就绪前退出也属于早退故障，必须立刻触发回退
                return Err(BundledFailure {
                    reason: "early_exit",
                    detail: format!("backend exited before listening ({status})"),
                });
            }
            Ok(None) => {}
            Err(e) => {
                return Err(BundledFailure {
                    reason: "early_exit",
                    detail: format!("try_wait failed: {e}"),
                });
            }
        }
        if port_accepts_tcp(port) {
            // 二次确认进程仍然存活，避免端口被第三方抢占造成假就绪
            match child.try_wait() {
                Ok(Some(status)) => {
                    return Err(BundledFailure {
                        reason: "early_exit",
                        detail: format!("backend exited while binding port {port} ({status})"),
                    });
                }
                Ok(None) => return Ok(()),
                Err(e) => {
                    return Err(BundledFailure {
                        reason: "early_exit",
                        detail: format!("try_wait failed: {e}"),
                    });
                }
            }
        }
        if start.elapsed() >= timeout {
            return Err(BundledFailure {
                reason: "timeout",
                detail: format!("did not accept connections on port {port} within {}s", timeout.as_secs()),
            });
        }
        let poll_ms = if start.elapsed() < Duration::from_secs(2) {
            40
        } else {
            120
        };
        std::thread::sleep(Duration::from_millis(poll_ms));
    }
}

fn read_server_log_tail() -> String {
    let home = user_home_dir().unwrap_or_else(|| ".".to_string());
    let server_log = PathBuf::from(home).join(".claude-gui").join("server.log");
    let Ok(text) = std::fs::read_to_string(server_log) else {
        return String::new();
    };
    let lines: Vec<&str> = text.lines().rev().take(6).collect();
    lines.into_iter().rev().collect::<Vec<_>>().join(" | ")
}

// 校验 6677 上跑的 server 版本是否与本 app 一致。根治"升级 app 却复用了旧 server
// 进程"——旧进程跑旧代码(如旧 cli-check 检测不到 claude → 误报未装)。health 现在
// 返回 {"version":"x.y.z"};旧版 server 不返回 version 字段 → 不匹配 → 视为 stale。
fn backend_version_matches(port: u16) -> bool {
    // APP_VERSION 由 build.rs 从 package.json 读取(单一真源),避免 Cargo.toml 漂移导致
    // 版本握手拿错版本、把旧 server 误判匹配而复用(Windows 重装爆红根因)。
    let want = format!("\"version\":\"{}\"", env!("APP_VERSION"));
    http_get_contains(port, "/api/health", &want)
}

// L2:6677 上那个后端是不是"我们自己这个 app 的"。
// 两台/两份不同版本的 claude-gui 同时装(例如正式版 + 另一份并存构建)时,后启动的一方会把
// 6677 上对方的后端当成"旧版本 stale"杀掉 —— 对方界面随即整屏"连接失败"(实报)。
// 判据:该端口 LISTEN 进程的命令行里必须出现本 app 自己的 server 入口路径;别人的就不动,
// 交给下面的 spawn 循环换到 6678…(循环本来就会跳过被占端口)。
#[cfg(not(target_os = "windows"))]
fn stale_backend_owned_by_us(app: &tauri::AppHandle, port: u16) -> bool {
    let Some(entry) = resolve_server_entry(app) else { return false };
    let want = strip_verbatim_prefix(entry).to_string_lossy().to_string();
    let Ok(out) = Command::new("sh")
        .arg("-c")
        .arg(format!("lsof -ti tcp:{port} -sTCP:LISTEN"))
        .output()
    else {
        return false;
    };
    let pids = String::from_utf8_lossy(&out.stdout).to_string();
    for pid in pids.split_whitespace() {
        let Ok(ps) = Command::new("ps").args(["-o", "command=", "-p", pid]).output() else { continue };
        if String::from_utf8_lossy(&ps.stdout).contains(&want) {
            return true;
        }
    }
    false
}
// Windows:netstat 只给 PID,拿命令行要 wmic(新版已移除)/PowerShell,代价大于收益 ——
// 保守保留旧行为(仍按端口杀),两份并存构建在 Windows 上不保证互不干扰。
#[cfg(target_os = "windows")]
fn stale_backend_owned_by_us(_app: &tauri::AppHandle, _port: u16) -> bool {
    true
}

// 杀掉占用指定端口的进程(尽力而为)。只在已确认该端口是 claude-gui server(backend_healthy)
// 但版本不符时调用,所以杀的就是那个 stale server,不会误伤别的程序。失败则降级:下面的
// spawn 循环会跳过仍被占的 6677,改用 6678…(功能正常,只是端口变)。
// r223 第二批第 23 条:非 Windows 发 SIGINT(不是 SIGTERM)。后端收到 SIGINT 先撤回各命令行进程排着的消息,再结束终端等子进程并
// 退出,不摘开发包结束命令行进程的 exit 监听 —— 旧后端起的命令行随它一起结束,不会成为新后端进程表里没有、界面上停不掉的孤儿
// (与改动前相同)。SIGTERM 只留给退出应用(kill_backend_tree / terminate_port_backend)。等待与强制结束的规则不变。
fn kill_stale_backend(port: u16) {
    // C6:加 -sTCP:LISTEN —— 不加会列出所有「连着」该端口的进程(含浏览器/curl 等客户端),
    // stale kill 时可能误杀正连着调试的客户端进程。只杀真正 LISTEN 在该端口的 server。
    #[cfg(not(target_os = "windows"))]
    let result = Command::new("sh")
        .arg("-c")
        .arg(format!("lsof -ti tcp:{port} -sTCP:LISTEN | xargs kill -INT"))
        .status();
    #[cfg(target_os = "windows")]
    let result = {
        use std::os::windows::process::CommandExt;
        let mut c = Command::new("cmd");
        c.args([
            "/C",
            &format!("for /f \"tokens=5\" %a in ('netstat -ano ^| findstr :{port}') do taskkill /F /PID %a"),
        ]);
        c.creation_flags(0x08000000); // CREATE_NO_WINDOW:GUI 进程下替换旧后端时不闪 cmd 窗(同 kill_port_tree)
        c.status()
    };
    if let Err(e) = result {
        log_startup(&format!("[tauri] kill_stale_backend({port}) failed: {e}"));
    }
}

// S1/r335b: 退出时按端口杀后端整棵树。与 kill_stale_backend 的区别:只匹配 LISTENING
// 行(不误伤恰好连着该端口的客户端进程,如浏览器);Windows 零 cmd.exe 纯 Rust 调用 System32
// 绝对路径 netstat.exe + taskkill.exe(/T 杀树 + CREATE_NO_WINDOW 不闪黑窗)。
fn kill_port_tree(port: u16) {
    #[cfg(not(target_os = "windows"))]
    {
        let result = Command::new("sh")
            .arg("-c")
            .arg(format!("lsof -ti tcp:{port} -sTCP:LISTEN | xargs kill -9"))
            .status();
        if let Err(e) = result {
            log_startup(&format!("[tauri] kill_port_tree({port}) failed: {e}"));
        }
    }
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        let netstat_exe = tray::windows_system32_exe("netstat.exe");
        let taskkill_exe = tray::windows_system32_exe("taskkill.exe");
        match Command::new(&netstat_exe)
            .args(["-ano"])
            .creation_flags(0x08000000)
            .output()
        {
            Ok(out) => {
                if !out.status.success() {
                    log_startup(&format!(
                        "[tauri] kill_port_tree({port}) netstat exited with {}",
                        out.status
                    ));
                    return;
                }
                let stdout = String::from_utf8_lossy(&out.stdout);
                for pid in tray::parse_windows_netstat_listening_pids(&stdout, port) {
                    if let Err(e) = Command::new(&taskkill_exe)
                        .args(["/F", "/T", "/PID", &pid.to_string()])
                        .creation_flags(0x08000000)
                        .status()
                    {
                        log_startup(&format!(
                            "[tauri] kill_port_tree({port}) taskkill pid={pid} failed: {e}"
                        ));
                    }
                }
            }
            Err(e) => {
                log_startup(&format!("[tauri] kill_port_tree({port}) netstat failed: {e}"));
            }
        }
    }
}

// r223(接口 3.5):退出时按端口结束复用的后端(S1:不是本实例起的,拿不到 Child)。非 Windows 先向 LISTEN 在该端口的
// 进程发 SIGTERM,等端口释放最多 2000 毫秒,仍占用再走 kill_port_tree(SIGKILL);端口已空闲时什么都不做。
// Windows 不变,直接 kill_port_tree。
fn terminate_port_backend(port: u16) {
    #[cfg(not(target_os = "windows"))]
    {
        let result = Command::new("sh")
            .arg("-c")
            .arg(format!("lsof -ti tcp:{port} -sTCP:LISTEN | xargs kill -TERM"))
            .status();
        if let Err(e) = result {
            log_startup(&format!("[tauri] terminate_port_backend({port}) failed: {e}"));
        }
        if wait_until_free(port, BACKEND_TERM_GRACE) {
            return;
        }
        log_startup(&format!("[tauri] port {port} still occupied 2000ms after SIGTERM — force killing"));
    }
    kill_port_tree(port);
}

// 等端口释放(kill 后 TCP socket 不会立刻关闭)。释放成功返回 true。
fn wait_until_free(port: u16, timeout: Duration) -> bool {
    let start = Instant::now();
    while port_accepts_tcp(port) && start.elapsed() < timeout {
        std::thread::sleep(Duration::from_millis(200));
    }
    !port_accepts_tcp(port)
}

// 报错框用:列出本机实际探测过的 node 位置,用户可逐项核对(装在别处/确实没装一眼可辨)。
// Windows 列具体固定安装位(与 find_node 用同一份 windows_node_candidates,不会漂移);
// mac/Linux 探测方式是 PATH+登录 shell+固定列表,概括一行即可。
fn node_probe_report() -> String {
    if cfg!(target_os = "windows") {
        let mut lines = vec!["· 当前进程 PATH、注册表实时 PATH(系统+用户)、where node".to_string()];
        for (p, src) in windows_node_candidates() {
            lines.push(format!("· {}({src})", p.display()));
        }
        lines.join("\n")
    } else {
        "· PATH、登录 shell(command -v node)、Homebrew/Volta/asdf/n 常见安装位".to_string()
    }
}

// 报错框/日志展示用:启动日志的完整绝对路径(Windows 用户不认识 ~,给全路径可直接粘进资源管理器)。
fn gui_log_path_display(file_name: &str) -> String {
    let home = user_home_dir().unwrap_or_else(|| ".".to_string());
    let sep = if cfg!(windows) { '\\' } else { '/' };
    format!("{home}{sep}.claude-gui{sep}{file_name}")
}

// ── r29 webview 自愈 ──────────────────────────────────────────────────────
// 背景:用户实测 Windows 上 WebView2 渲染进程 OOM 崩溃,形态为整个窗口消失。
// API 查证(本仓锁定 tauri 2.11.2 / wry 0.55.1,逐文件 grep 过源码而非凭记忆):
//   · tauri 2.11.2 Builder 全部 on_* 钩子(app.rs):on_page_load /
//     on_web_content_process_terminate / on_menu_event / on_tray_icon_event /
//     on_window_event / on_webview_event —— 没有跨平台 on_process_failed;
//   · 唯一等价物 on_web_content_process_terminate 文档明示
//     "Linux / Windows / Android: Unsupported",仅 macOS/iOS 生效;
//   · wry 0.55.1 的 WebView2 后端(webview2/mod.rs)完全没接 WebView2 的
//     ProcessFailed 事件(全仓 grep "ProcessFailed" 零命中)——Windows 上要挂
//     只能经 WebviewWindow::with_webview 拿 ICoreWebView2 再 add_ProcessFailed,
//     那需要直接依赖 webview2-com(本轮禁令:不加新 crate)。故 Windows 渲染
//     进程崩溃的"事件→重载"闭环暂无 API 可挂,是已知遗留(见提交说明)。
// 在此约束下分两层做自愈:
//   ① macOS/iOS:on_web_content_process_terminate —— WKWebView WebContent
//      进程被 jetsam/崩溃杀掉时触发。事件详情落 tauri-startup.log(与后端
//      监护线程同文件同格式)+ stderr,然后 reload 拉起新 content 进程
//      恢复页面(content 进程死后 WKWebView 停在空白页,reload 是标准恢复)。
//      10s 节流:持续 OOM 时不陷入"崩溃→重载→再崩溃"死循环,只记录不重载。
//      绝不 panic:全程 let _ = / match,不用 unwrap/expect,主进程不跟着崩。
#[cfg(any(target_os = "macos", target_os = "ios"))]
fn on_webview_process_terminated(webview: &tauri::Webview) {
    use std::sync::atomic::{AtomicI64, Ordering};
    const MIN_RELOAD_INTERVAL_MS: i64 = 10_000;
    static LAST_RELOAD_MS: AtomicI64 = AtomicI64::new(0);
    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);
    let label = webview.label().to_string();
    let msg = format!(
        "[tauri] webview watchdog: '{label}' web content process terminated (renderer crash/OOM)"
    );
    log_startup(&msg);
    eprintln!("{msg}");
    let last = LAST_RELOAD_MS.load(Ordering::Relaxed);
    // 冷启动 now_ms 取不到(0)时 last=0、now-last=0 会误节流;负数同理放行。
    if now_ms > 0 && now_ms - last < MIN_RELOAD_INTERVAL_MS {
        log_startup(&format!(
            "[tauri] webview watchdog: '{label}' not auto-reloading (throttled, last reload {}ms ago)",
            now_ms - last
        ));
        return;
    }
    LAST_RELOAD_MS.store(now_ms, Ordering::Relaxed);
    match webview.reload() {
        Ok(_) => log_startup(&format!(
            "[tauri] webview watchdog: '{label}' reloaded after process termination (self-heal ok)"
        )),
        Err(e) => log_startup(&format!(
            "[tauri] webview watchdog: '{label}' reload after termination failed: {e} (main process stays up)"
        )),
    }
}

// ② Windows:WebView2 浏览器参数,GPU 崩溃形态的自愈。Chromium 默认 GPU 进程
//    崩 ~6 次后永久停用 GPU 合成直到进程重启(页面黑/卡死,用户只能重开 app);
//    --disable-gpu-process-crash-limit 去掉该上限,GPU 进程崩溃后无限自动重启。
//    ⚠ wry 0.55.1(webview2/mod.rs:294)里 additional_browser_args 是整体替换
//    默认参数而非追加,必须原样带上三条默认 --disable-features,否则
//    msSmartScreenProtection 等被改回默认启用(本应用纯本地无遥测,必须保持禁用)。
//    渲染进程崩溃(非 GPU)在 Windows 上无事件可挂,见上方 API 查证注释。
#[cfg(target_os = "windows")]
const WEBVIEW2_BROWSER_ARGS: &str =
    "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection --disable-gpu-process-crash-limit";

// r53: macOS 默认菜单会把 ⌘Z 吃掉。Tauri 2 未设菜单时自动挂 Menu::default(),其
// Edit 子菜单带 Undo(⌘Z)/Redo(⇧⌘Z);macOS 的按键分发里菜单 keyEquivalent 优先于
// webview,⌘Z 走原生 undo:(对 React 受控输入无效),DOM keydown 根本不触发,前端
// 全局输入撤销(client/src/utils/inputUndo.js)全哑。dev 浏览器无原生菜单,所以只在
// 装机版复现。
// 修复=自建菜单,Edit 段刻意不含 undo/redo —— ⌘Z/⇧⌘Z 无人认领即原样落到网页层。
// cut/copy/paste/select_all 必须保留:WKWebView 的 ⌘X/⌘C/⌘V/⌘A 依赖这些菜单项加速键。
// 只在 macOS 挂;Windows/Linux 本无默认菜单栏,设了反而多出一条(视觉回归)。
#[cfg(target_os = "macos")]
fn build_app_menu<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
) -> tauri::Result<tauri::menu::Menu<R>> {
    use tauri::menu::{AboutMetadata, MenuBuilder, SubmenuBuilder, WINDOW_SUBMENU_ID};
    let pkg = app.package_info();
    let about = AboutMetadata {
        name: Some(pkg.name.clone()),
        version: Some(pkg.version.to_string()),
        ..Default::default()
    };
    let app_menu = SubmenuBuilder::new(app, pkg.name.clone())
        .about(Some(about))
        .separator()
        .services()
        .separator()
        .hide()
        .hide_others()
        .show_all()
        .separator()
        .quit()
        .build()?;
    // ⚠ 这里不要加 .undo()/.redo() —— 加回去 = 本修复失效(⌘Z 又被菜单吃掉)。
    let edit_menu = SubmenuBuilder::new(app, "Edit")
        .cut()
        .copy()
        .paste()
        .select_all()
        .build()?;
    // 判官r53:补回默认菜单里的 View→Enter Full Screen(ctrl+⌘F 键盘全屏靠它)。
    let view_menu = SubmenuBuilder::new(app, "View")
        .fullscreen()
        .build()?;
    let window_menu = SubmenuBuilder::with_id(app, WINDOW_SUBMENU_ID, "Window")
        .minimize()
        .maximize()
        .separator()
        .close_window()
        .build()?;
    MenuBuilder::new(app)
        .items(&[&app_menu, &edit_menu, &view_menu, &window_menu])
        .build()
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // 诊断①:进程一进来先落一行日志。此前首条日志在窗口创建之后 —— 若窗口创建前就
    // panic/失败,日志文件里什么都没有,真机取证无从下手。现在只要双击过,日志必有此行。
    log_startup(&format!(
        "[tauri] ===== launch v{} ({} {}) =====",
        env!("APP_VERSION"),
        std::env::consts::OS,
        std::env::consts::ARCH
    ));
    // 诊断②:panic 落盘。GUI 子系统进程的 panic 只写 stderr,双击启动时无人可见
    // (v0.2.98 缺 webview-data-url feature 的启动 panic 就是这样静默闪退、零痕迹)。
    // 钩子写完日志仍调用默认钩子,dev 模式下终端里的 panic 输出不受影响。
    let default_panic_hook = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        log_startup(&format!("[tauri] PANIC: {info}"));
        default_panic_hook(info);
    }));
    let builder = tauri::Builder::default()
        // 官方对话框插件:前端文件夹选择器走进程内原生对话框(秒开、置前)。
        // 权限见 capabilities/dialog.json(生产 remote 上下文须列全端口)。
        .plugin(tauri_plugin_dialog::init())
        // 自动更新:updater(check/downloadAndInstall)+ process(更新完成后 relaunch)。
        // 权限见 capabilities/updater.json(生产 remote 上下文须列全端口)。
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        // L2: 系统通知(窗口不在前台时提示有东西在等你)。权限见 capabilities/notification.json。
        // 桌面端只注册 notify/request_permission/is_permission_granted 三个命令,
        // 通知点击回调(onAction)在桌面端不存在 —— 前端不要接,聚焦靠 Dock 角标 + 应用内。
        .plugin(tauri_plugin_notification::init())
        // W: 窗口状态(大小 / 位置 / 最大化 / 全屏)。还要恢复的状态位见 window_state_flags。
        // main 是 setup 里程序化创建的,这里 skip_initial_state 关掉插件的自动恢复,
        // 改为在 setup 创建窗口后显式 restore + 几何兜底(插件恢复完我们才好校正)。
        .plugin(
            tauri_plugin_window_state::Builder::new()
                .with_state_flags(window_state_flags())
                .skip_initial_state("main")
                .build(),
        )
        // F1: 全局热键截图。插件在此挂载,具体快捷键在 setup 里按 ~/.claude-gui/hotkey.json 注册。
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        // L1: 单例插件 — 双击 app 时不开新进程,经统一入口把隐藏/最小化/后台窗口前置聚焦,
        // 避免每次都开新窗口且不踩坏 6677 上活着的 server(浏览器 session 不掉)。
        .plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            tray::show_main_window(app);
        }))
        .manage(ManagedBackend(Mutex::new(None)));
    // r29 自愈①:挂渲染进程终止钩子(macOS/iOS 生效;Windows 无此 API,见
    // on_webview_process_terminated 注释里的查证)。cfg 门与 tauri 该方法自身的
    // cfg(any(macos, ios)) 一致,其它平台不编译这段。
    #[cfg(any(target_os = "macos", target_os = "ios"))]
    let builder = builder.on_web_content_process_terminate(on_webview_process_terminated);
    // r53: 用自建菜单替换 Tauri 默认菜单,放走 ⌘Z(详见 build_app_menu 注释)。
    #[cfg(target_os = "macos")]
    let builder = builder.menu(build_app_menu);
    builder
        // F1/r335b: 注册 app 自定义命令（ACL 权限配套 build.rs 与 capabilities/app-hotkey.json）。
        .invoke_handler(tauri::generate_handler![
            set_screenshot_hotkey,
            focus_main_window,
            restart_app,
            cu_grant_token,
            quit_app
        ])
        .setup(|app| {
            // ① 启动加速:窗口带内置启动页立即创建并显示。后端初始化(健康检查/杀旧
            // 进程/spawn node + 等端口就绪,常规 1~3s,杀旧/重试路径可达 20s+)以前全部
            // 阻塞在窗口创建之前 —— 用户双击后长时间看不到任何窗口(Mac/Win 同一根因)。
            // 现改为后台线程初始化,就绪后 navigate 到真实 UI;启动语义(复用健康后端、
            // 版本不符先杀旧、逐端口 spawn)不变。
            // 默认尺寸自适应主屏(用户报告:1560 固定宽在大字号 zoom≥1.15 时标题栏必换两行)。
            // 标题栏一行需 ~1210 逻辑宽;1860 = 1210 × 1.25(大字号)+ 余量,覆盖常用档位。
            // 小屏(13" MBP 1440/1512 逻辑点)取屏宽 94%,已是该屏最优;monitor.size 是物理
            // 像素,除 scale_factor 得逻辑点。拿不到 monitor 就回落旧值 1560×960。
            let (win_w, win_h) = match app.primary_monitor() {
                Ok(Some(m)) => {
                    let sf = m.scale_factor().max(0.5);
                    let sw = m.size().width as f64 / sf;
                    let sh = m.size().height as f64 / sf;
                    (1860.0_f64.min(sw * 0.94), 1040.0_f64.min(sh * 0.90))
                }
                _ => (1560.0, 960.0),
            };
            // 诊断③:窗口创建失败不再经 `?` 静默上抛(最终 expect panic,双击的用户什么都
            // 看不到)。先落日志、再弹原生框说清最可能的原因(Windows 上多为 WebView2
            // Runtime 缺失/损坏),setup 在主线程跑,rfd 同步对话框可直接弹。
            // r324/P2-1: 建窗前非阻塞探测系统深浅并直接以匹配色建窗（+ visible(false)），
            // 确保双平台冷启动零闪白、macOS WKWebView underPageBackgroundColor 一次准确到位。
            let initial_dark = detect_initial_system_dark();
            let initial_bg = initial_window_background_color(initial_dark);
            let window_builder = WebviewWindowBuilder::new(
                app,
                "main",
                WebviewUrl::External(splash_url().parse().unwrap()),
            )
            .title("Claude 桌面工作台")
            .inner_size(win_w, win_h)
            .min_inner_size(900.0, 600.0)
            .visible(false)
            // 关闭 Tauri 原生文件拖放:默认启用会在 OS 层吃掉拖放事件,webview 的
            // HTML5 ondrop 永远收不到文件(用户报"输入框拖不进 PDF/图片")。关掉后
            // 交给前端 ChatInput 的 handleDrop(HTML5 drag-drop)处理。
            .disable_drag_drop_handler()
            .background_color(initial_bg)
            .center();
            // r274/r275:macOS 原生窗口采用 Overlay 一体化顶栏 + 隐藏标题文字,
            // 消除独立系统标题栏与居中「cc-gui」字样,仅保留左上红黄绿灯悬浮于应用顶栏。
            // Windows / Linux 与浏览器预览保持不变。
            #[cfg(target_os = "macos")]
            let window_builder = window_builder
                .title_bar_style(tauri::TitleBarStyle::Overlay)
                .hidden_title(true);
            // r325b: 独立语句将 macOS 交通灯垂直居中于 44pt 顶栏（不修改上方 Overlay 链以保持守卫锚点）
            #[cfg(target_os = "macos")]
            let window_builder = window_builder
                .traffic_light_position(tauri::LogicalPosition::new(MACOS_TRAFFIC_LIGHT_X, MACOS_TRAFFIC_LIGHT_Y));
            // r29 自愈②(Windows):GPU 进程崩溃后自动重启(去掉 Chromium 的崩溃次数
            // 上限),见 WEBVIEW2_BROWSER_ARGS 注释。非 Windows 平台该方法是 no-op,
            // 这里用 cfg 只在 Windows 上接线并把所用参数落日志(取证可查)。
            #[cfg(target_os = "windows")]
            let window_builder = {
                log_startup(&format!("[tauri] WebView2 additional browser args: {WEBVIEW2_BROWSER_ARGS}"));
                window_builder.additional_browser_args(WEBVIEW2_BROWSER_ARGS)
            };
            let window = match window_builder
            .build()
            {
                Ok(w) => w,
                Err(e) => {
                    log_startup(&format!("[tauri] FATAL: webview window creation failed: {e}"));
                    rfd::MessageDialog::new()
                        .set_title("桌面客户端无法启动")
                        .set_description(format!(
                            "窗口创建失败:{e}\n\n\
                             Windows 上常见原因是 WebView2 Runtime 缺失或损坏,\
                             可在微软官网搜索「Evergreen WebView2 Runtime」重新安装后再试。\n\n\
                             启动日志(反馈问题请附上):\n{}",
                            gui_log_path_display("tauri-startup.log")
                        ))
                        .show();
                    return Err(e.into());
                }
            };
            // W: 恢复上次退出时的窗口大小 / 位置 / 最大化 / 全屏,再做几何兜底
            // (跨 DPI、屏外、小于最小值都在这时校正)。窗口以 visible(false) 创建,
            // 全部恢复与兜底就绪后再 show(),冷启动零闪白与几何跳变。
            RESTORING_WINDOW_STATE.store(true, std::sync::atomic::Ordering::Relaxed);
            let _ = window.restore_state(window_state_flags());
            sanitize_restored_window(&window);
            RESTORING_WINDOW_STATE.store(false, std::sync::atomic::Ordering::Relaxed);
            // 若启动极短窗口内系统外观变化导致 window.theme() 与初值不同，show() 前补同步一次 NSWindow 底色
            // （注意：此调用仅影响 NSWindow，不改 macOS WKWebView.underPageBackgroundColor，后者已由建窗 .background_color(initial_bg) 一次到位）
            if let Ok(actual_theme) = window.theme() {
                let actual_dark = matches!(actual_theme, tauri::Theme::Dark);
                if actual_dark != initial_dark {
                    let synced_bg = initial_window_background_color(actual_dark);
                    if let Err(e) = window.set_background_color(Some(synced_bg)) {
                        log_startup(&format!("[tauri] set_background_color failed: {e}"));
                    }
                }
            }
            let _ = window.show();
            let _ = window.set_focus();
            log_startup("[tauri] window shown on splash page (state restored)");
            // r335b: 预加载既有合法窗口几何快照（首次冷启动在普通可见态拍初始快照），并立即初始化系统托盘。
            tray::preload_or_capture_initial_window_state_snapshot(app.handle());
            let _ = tray::setup_tray(app.handle());
            // 层级修复①:窗口可能晚于 app 激活。若用户启动瞬间点了别的 app,窗口首次
            // 显示会落在其它窗口后面。延迟 600ms 再 set_focus 一次,赢下启动激活竞态;
            // 间隔足够短,不算抢焦点。r335b: 若已进入退出或已隐藏进托盘则不抢焦点。
            {
                let w2 = window.clone();
                std::thread::spawn(move || {
                    std::thread::sleep(Duration::from_millis(600));
                    if !tray::is_quitting() && w2.is_visible().unwrap_or(false) {
                        let _ = w2.unminimize();
                        let _ = w2.set_focus();
                    }
                });
            }

            // F1: 注册全局截图热键。热键触发 → 仅 emit 事件(不置前主窗口,见
            // register_screenshot_hotkey 注释),前端监听后调 /api/screenshot,完成后回置前。
            // 在后台线程初始化之外单独注册(与端口探测无关,应尽早生效)。注册失败(键位非法/已被
            // 其它 app 占用)只记日志、不阻断启动 —— GUI 其余功能不受影响。
            {
                let cfg = read_hotkey_config();
                if cfg.enabled {
                    match register_screenshot_hotkey(app.handle(), &cfg.accelerator) {
                        Ok(_) => log_startup(&format!("[tauri] registered screenshot hotkey '{}'", cfg.accelerator)),
                        Err(e) => log_startup(&format!("[tauri] failed to register screenshot hotkey '{}': {e}", cfg.accelerator)),
                    }
                } else {
                    log_startup("[tauri] screenshot hotkey disabled by config");
                }
            }

            let handle = app.handle().clone();
            let win = window.clone();
            std::thread::spawn(move || {
            let mut selected_port = None;
            let mut bundled_failure: Option<BundledFailure> = None;
            let mut bundled_node_missing = true;
            let mut system_node: Option<PathBuf> = None;
            let requires_local_routes = bundled_local_routes_present(&handle);

            let healthy = backend_healthy(DEFAULT_BACKEND_PORT);
            let version_ok = healthy && backend_version_matches(DEFAULT_BACKEND_PORT);
            let local_ok = healthy && (!requires_local_routes || backend_has_local_routes(DEFAULT_BACKEND_PORT));

            if healthy && version_ok && local_ok {
                selected_port = Some(DEFAULT_BACKEND_PORT);
                let my_fp = resolve_server_entry(&handle).map(|entry| {
                    tray::compute_instance_fingerprint_from_path(&strip_verbatim_prefix(entry))
                });
                let owned = my_fp.as_deref().is_some_and(|fp| {
                    backend_health_matches_shell_instance(DEFAULT_BACKEND_PORT, fp)
                        && reused_process_owned_on_os(&handle, DEFAULT_BACKEND_PORT)
                });
                if owned {
                    let fp = my_fp.unwrap();
                    *handle.state::<ManagedBackend>().0.lock().unwrap() =
                        Some(BackendOwnership::ReusedOwned {
                            port: DEFAULT_BACKEND_PORT,
                            fingerprint: fp,
                        });
                    log_startup(
                        "[tauri] reused owned shell backend on port 6677 (version + fingerprint matched)",
                    );
                } else {
                    *handle.state::<ManagedBackend>().0.lock().unwrap() =
                        Some(BackendOwnership::ExternalUnowned);
                    log_startup(
                        "[tauri] reused external/unowned backend on port 6677 (will not terminate on exit)",
                    );
                }
            } else {
                // 6677 上是"旧版本(stale)"或"缺 local routes"的 server,不能复用。stale 是
                // cli-check 等旧代码误判(装了 claude 仍提示未装)的根因:杀掉它、等端口释放,
                // 下面的循环重新 spawn 当前版本到 6677。
                if ((healthy && !version_ok) || (healthy && !local_ok))
                    && !stale_backend_owned_by_us(&handle, DEFAULT_BACKEND_PORT)
                {
                    // L2:6677 上那个后端是**另一个 app**(如并存的另一份构建)的 → 不许杀,
                    // 否则对方界面立刻"连接失败"。这里什么都不做,下面的 spawn 循环会发现
                    // 6677 被占、自动改用 6678…;退出时也只按自己选中的端口收尾。
                    log_startup(
                        "[tauri] 6677 backend belongs to another app — leaving it alone; will use the next free port",
                    );
                } else if (healthy && !version_ok) || (healthy && !local_ok) {
                    log_startup(if !version_ok {
                        "[tauri] stale backend on 6677 (version mismatch) — killing it to respawn current version"
                    } else {
                        "[tauri] backend on 6677 lacks local routes — killing it to respawn the full build"
                    });
                    // 杀旧重启耗时可达数秒,启动页上给出可见反馈。
                    set_splash_status(&win, "检测到旧版本后台服务,正在替换…");
                    kill_stale_backend(DEFAULT_BACKEND_PORT);
                    // C6:wait_until_free 返回值要用。若 5s 内没释放,直接换端口会把旧 stale 留在
                    // 6677 当孤儿(BackendPort 记新端口,退出只杀新端口 → 6677 永久残留)。
                    // 没释放就升级到 kill_port_tree(SIGKILL + LISTEN 过滤)再等一次。
                    if !wait_until_free(DEFAULT_BACKEND_PORT, Duration::from_secs(5)) {
                        log_startup("[tauri] 6677 still occupied after SIGINT — escalating to force kill");
                        kill_port_tree(DEFAULT_BACKEND_PORT);
                        wait_until_free(DEFAULT_BACKEND_PORT, Duration::from_secs(3));
                    }
                }
                let bundled_res = resolve_bundled_runtime(&handle);
                bundled_node_missing = bundled_res.is_err();
                let bundled_rt_ref = match &bundled_res {
                    Ok(rt) => Some(rt),
                    Err(fail_opt) => {
                        if let Some(f) = fail_opt {
                            log_startup(&format!(
                                "[tauri] bundled node validation failed [{}]: {}",
                                f.reason, f.detail
                            ));
                            bundled_failure = Some(f.clone());
                        }
                        None
                    }
                };
                let mut tried_system_fallback = false;
                let mut next_candidate: Option<(NodeSource, PathBuf)> = if let Some(rt) = bundled_rt_ref {
                    Some((NodeSource::Bundled, rt.node_path.clone()))
                } else {
                    tried_system_fallback = true;
                    system_node = find_system_node();
                    system_node.clone().map(|sys| (NodeSource::System, sys))
                };

                'outer: while let Some((source, node_path)) = next_candidate.take() {
                    let fb_reason = if source == NodeSource::System {
                        bundled_failure.as_ref().map(|f| f.reason)
                    } else {
                        None
                    };
                    for port in DEFAULT_BACKEND_PORT..=MAX_BACKEND_PORT {
                        if port_accepts_tcp(port) {
                            log_startup(&format!("[tauri] port {port} is occupied but not healthy; trying next port"));
                            continue;
                        }
                        match spawn_backend_with_node(&handle, port, &node_path, source, bundled_rt_ref, fb_reason) {
                            Ok(mut child) => {
                                match wait_child_until_accepting(&mut child, port, Duration::from_secs(20)) {
                                    Ok(()) => {
                                        *handle.state::<ManagedBackend>().0.lock().unwrap() =
                                            Some(BackendOwnership::Spawned(child));
                                        selected_port = Some(port);
                                        log_startup(&format!("[tauri] spawned backend on port {port} (source={source:?})"));
                                        // r29/r335b 取证:5s 间隔 try_wait 监护线程（单锁 ManagedBackend）
                                        {
                                            let h = handle.clone();
                                            std::thread::spawn(move || loop {
                                                std::thread::sleep(Duration::from_secs(5));
                                                let state = h.state::<ManagedBackend>();
                                                let mut guard = state.0.lock().unwrap();
                                                let Some(BackendOwnership::Spawned(child)) = guard.as_mut() else {
                                                    break;
                                                };
                                                match child.try_wait() {
                                                    Ok(Some(status)) => {
                                                        let msg = format!(
                                                            "[tauri] backend watchdog: server child pid={} port={port} exited ({status})",
                                                            child.id()
                                                        );
                                                        log_startup(&msg);
                                                        eprintln!("{msg}");
                                                        let _ = guard.take();
                                                        break;
                                                    }
                                                    Ok(None) => {}
                                                    Err(e) => {
                                                        let msg = format!("[tauri] backend watchdog try_wait failed: {e}");
                                                        log_startup(&msg);
                                                        eprintln!("{msg}");
                                                        break;
                                                    }
                                                }
                                            });
                                        }
                                        break 'outer;
                                    }
                                    Err(mut fail) => {
                                        let _ = child.kill();
                                        let _ = child.wait();
                                        wait_until_free(port, Duration::from_secs(3));
                                        let tail = read_server_log_tail();
                                        if !tail.is_empty() {
                                            fail.detail = format!("{} | server.log tail: {tail}", fail.detail);
                                        }
                                        log_startup(&format!(
                                            "[tauri] backend on port {port} failed (source={source:?}, reason={}): {}",
                                            fail.reason, fail.detail
                                        ));
                                        if source == NodeSource::Bundled {
                                            // 随包内置 Node 故障立即停止在剩余端口重试并惰性回退系统 Node
                                            bundled_failure = Some(fail);
                                            if !tried_system_fallback {
                                                tried_system_fallback = true;
                                                system_node = find_system_node();
                                                if let Some(ref sys) = system_node {
                                                    if sys != &node_path {
                                                        next_candidate = Some((NodeSource::System, sys.clone()));
                                                    }
                                                }
                                            }
                                            continue 'outer;
                                        }
                                        break;
                                    }
                                }
                            }
                            Err(fail) => {
                                if source == NodeSource::Bundled {
                                    bundled_failure = Some(fail);
                                    if !tried_system_fallback {
                                        tried_system_fallback = true;
                                        system_node = find_system_node();
                                        if let Some(ref sys) = system_node {
                                            if sys != &node_path {
                                                next_candidate = Some((NodeSource::System, sys.clone()));
                                            }
                                        }
                                    }
                                    continue 'outer;
                                }
                                break;
                            }
                        }
                    }
                }
            }
            // 后端没起来:弹原生报错框,让失败可见、可定位,再退出。
            let port = match selected_port {
                Some(p) => p,
                None => {
                    let node_missing = is_node_missing_for_dialog(
                        system_node.is_some(),
                        bundled_node_missing,
                        bundled_failure.is_some(),
                    );
                    log_startup(&format!(
                        "[tauri] backend did not become healthy on any port 6677-6687; node_missing={node_missing}; showing error dialog"
                    ));
                    let bundled_note = bundled_failure
                        .as_ref()
                        .map(|f| format!("随包内置 Node.js 故障 [{}]: {}\n\n", f.reason, f.detail))
                        .unwrap_or_default();
                    let h2 = handle.clone();
                    let _ = handle.run_on_main_thread(move || {
                        let desc = if node_missing {
                            format!(
                                "后台服务未能启动:未找到可用 Node.js。\n\n\
                                 {}\
                                 桌面客户端需要 Node.js 20+ 运行。点「确定」打开官方下载页,\
                                 安装后重新打开本应用即可。\n\n\
                                 若已安装 node:请重启系统后再试 —— 安装时写入的 PATH \
                                 不会即时刷新到桌面启动的程序里。\n\n\
                                 已探测过的系统 Node.js 位置(均未找到 node):\n{}\n\n\
                                 启动日志(反馈问题请附上此文件):\n{}",
                                bundled_note,
                                node_probe_report(),
                                gui_log_path_display("tauri-startup.log")
                            )
                        } else {
                            format!(
                                "后台服务(端口 6677)未能启动,窗口无法加载。\n\n\
                                 {}Node.js 已找到,但 server 未能启动(非缺 node,无需重装)。\n\n\
                                 请查看以下日志定位(反馈问题请附上两份文件):\n{}\n{}",
                                bundled_note,
                                gui_log_path_display("tauri-startup.log"),
                                gui_log_path_display("server.log")
                            )
                        };
                        let res = rfd::MessageDialog::new()
                            .set_title("桌面客户端无法启动")
                            .set_description(desc)
                            .set_buttons(if node_missing { rfd::MessageButtons::OkCancel } else { rfd::MessageButtons::Ok })
                            .show();
                        if node_missing && res == rfd::MessageDialogResult::Ok {
                            let url = "https://nodejs.org/en/download";
                            #[cfg(target_os = "macos")]
                            { let _ = std::process::Command::new("open").arg(url).spawn(); }
                            #[cfg(target_os = "windows")]
                            {
                                use std::os::windows::process::CommandExt;
                                let _ = std::process::Command::new("cmd")
                                    .args(["/c", "start", "", url]).creation_flags(0x08000000).spawn();
                            }
                            #[cfg(all(unix, not(target_os = "macos")))]
                            { let _ = std::process::Command::new("xdg-open").arg(url).spawn(); }
                        }
                        h2.exit(1);
                    });
                    return;
                }
            };
            // Q2: 顶层文档 URL 带每次启动不同的 ?b= 时间戳 —— 让 WKWebView/代理等任何
            // 按 URL 作 key 的缓存全部 miss,根治"壳里端出旧 index.html"的整类问题。
            // SPA 不读 query,?b= 无副作用;hash 资源仍按文件名长缓存不受影响。
            let boot_nonce = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_millis())
                .unwrap_or(0);
            let load_url = format!("{}/?b={}", backend_url(port), boot_nonce);
            match load_url.parse() {
                Ok(u) => {
                    let _ = win.navigate(u);
                    log_startup(&format!("[tauri] navigated window to backend on port {port}"));
                }
                Err(e) => log_startup(&format!("[tauri] invalid backend url {load_url}: {e}")),
            }
            });

            Ok(())
        })
        .on_window_event(|window, event| {
            // r335b: 仅处理主窗口事件，防止次级/弹窗窗口触发隐藏托盘、保存几何或退出逻辑。
            if window.label() != "main" {
                return;
            }
            match event {
                // P1/r335b: 点关闭按钮 → 按状态机决策放行退出 / 隐藏到托盘 / 降级最小化 / 询问用户。
                tauri::WindowEvent::CloseRequested { api, .. } => {
                    let app = window.app_handle();
                    let action = tray::decide_close_action(
                        read_close_behavior(),
                        tray::is_quitting(),
                        tray::is_tray_available(),
                    );
                    match action {
                        tray::CloseAction::AllowClose => {
                            if !tray::is_quitting() {
                                tray::save_window_state_and_snapshot(app);
                                let _ = tray::mark_quitting();
                                tray::remove_tray(app);
                            }
                        }
                        tray::CloseAction::HideToTray => {
                            tray::save_window_state_and_snapshot(app);
                            api.prevent_close();
                            tray::hide_main_window_to_tray(window);
                        }
                        tray::CloseAction::MinimizeWindow => {
                            tray::save_window_state_and_snapshot(app);
                            api.prevent_close();
                            let _ = window.minimize();
                        }
                        tray::CloseAction::PromptUser => {
                            // ask(默认): 绑定主窗防落于窗口后方；「是」完全退出、「否」最小化到托盘、「取消」保持打开。
                            let choice = rfd::MessageDialog::new()
                                .set_parent(window)
                                .set_title("关闭桌面客户端")
                                .set_description(
                                    "退出会结束后台服务及其全部子进程。\n\n\
                                     「是」完全退出 · 「否」最小化到托盘 · 「取消」保持打开\n\n\
                                     要固定选择不再询问：设置 → 常规 → 关闭窗口行为",
                                )
                                .set_buttons(rfd::MessageButtons::YesNoCancel)
                                .show();
                            // 弹窗阻塞期间若已由托盘菜单 / Cmd+Q / 设置页并发触发退出，立即放行关闭。
                            if tray::is_quitting() {
                                return;
                            }
                            match choice {
                                rfd::MessageDialogResult::Yes => {
                                    tray::save_window_state_and_snapshot(app);
                                    let _ = tray::mark_quitting();
                                    tray::remove_tray(app);
                                }
                                rfd::MessageDialogResult::No => {
                                    tray::save_window_state_and_snapshot(app);
                                    api.prevent_close();
                                    if tray::is_tray_available() {
                                        tray::hide_main_window_to_tray(window);
                                    } else {
                                        let _ = window.minimize();
                                    }
                                }
                                _ => {
                                    api.prevent_close();
                                }
                            }
                        }
                    }
                }
                // W/r335b: 仅普通可见态下的移动 / 缩放才调度自动落盘，隐藏或全屏期间绝不覆写几何快照。
                tauri::WindowEvent::Moved(_) | tauri::WindowEvent::Resized(_) => {
                    if tray::is_window_normal_visible(window) {
                        note_autosave_event(window.app_handle());
                    }
                }
                _ => {}
            }
        })
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        // S1/r335b: 统一收口所有退出路径（点关闭、托盘退出、Cmd+Q、Dock 退出、设置页 quit_app、系统注销）。
        .run(|app_handle, event| {
            match event {
                tauri::RunEvent::ExitRequested { .. } => {
                    let _ = tray::mark_quitting();
                }
                tauri::RunEvent::Exit => {
                    let _ = tray::mark_quitting();
                    tray::save_window_state_and_snapshot(app_handle);
                    // 用户回调晚于 tauri-plugin-window-state 2.4.1 的 on_event(Exit)：
                    // 若在隐藏态或全屏态退出，回写最近一次合法可见态快照撤销插件脏写。
                    tray::restore_window_state_snapshot_if_hidden_or_fullscreen(app_handle);
                    tray::remove_tray(app_handle);
                    cleanup_backend_on_exit(app_handle);
                }
                // 层级修复②(macOS): 点 Dock 图标统一经 show_main_window 唤醒（含全屏 app.hide() 态恢复与多屏校正）。
                #[cfg(target_os = "macos")]
                tauri::RunEvent::Reopen { .. } => {
                    tray::show_main_window(app_handle);
                }
                _ => {}
            }
        });
}

#[cfg(test)]
mod window_state_tests {
    use super::{
        best_monitor_size, clamp_window_size, rect_intersects_monitors, window_state_flags,
    };

    #[test]
    fn state_flags_exclude_visible_and_decorations() {
        let f = window_state_flags();
        assert!(f.contains(super::StateFlags::SIZE), "must save size");
        assert!(f.contains(super::StateFlags::POSITION), "must save position");
        assert!(f.contains(super::StateFlags::MAXIMIZED), "must save maximized");
        assert!(f.contains(super::StateFlags::FULLSCREEN), "must save fullscreen");
        // 核心防护:不带这两个位(带 VISIBLE 可能让下次启动窗口保持隐藏)
        assert!(
            !f.contains(super::StateFlags::VISIBLE),
            "VISIBLE must NOT be restored (window could stay hidden)"
        );
        assert!(
            !f.contains(super::StateFlags::DECORATIONS),
            "DECORATIONS must NOT be restored (decorations are fixed by the app)"
        );
    }

    #[test]
    fn clamps_below_minimum_up_to_minimum() {
        // 跨 DPI(2x→1x)后旧物理尺寸可能小于 min_inner_size(900×600 逻辑点)
        assert_eq!(
            clamp_window_size((800, 500), (900, 600), None),
            (900, 600)
        );
        assert_eq!(
            clamp_window_size((0, 0), (900, 600), None),
            (900, 600)
        );
    }

    #[test]
    fn clamps_above_monitor_down_to_monitor() {
        // 旧显示器更大 / DPI 变小:物理尺寸超过当前显示器就夹回屏内
        assert_eq!(
            clamp_window_size((2500, 1800), (900, 600), Some((1920, 1080))),
            (1920, 1080)
        );
    }

    #[test]
    fn keeps_size_inside_bounds_unchanged() {
        assert_eq!(
            clamp_window_size((1200, 800), (900, 600), Some((1920, 1080))),
            (1200, 800)
        );
    }

    #[test]
    fn minimum_wins_when_monitor_smaller_than_minimum() {
        // 极小屏:min_inner_size 优先,不能出现比最小值还小的窗口
        assert_eq!(
            clamp_window_size((2000, 2000), (900, 600), Some((800, 500))),
            (900, 600)
        );
    }

    #[test]
    fn detects_window_inside_or_partially_off_screen() {
        let monitors = [(0, 0, 1920, 1080)];
        // 完整在屏内
        assert!(rect_intersects_monitors((100, 100, 800, 600), &monitors));
        // 只有一部分在屏内也算可见
        assert!(rect_intersects_monitors((-500, 100, 800, 600), &monitors));
        // 完全在屏幕右侧外
        assert!(!rect_intersects_monitors((2000, 100, 800, 600), &monitors));
        // Windows 最小化时的 -32000 哨兵坐标(不该被恢复)
        assert!(!rect_intersects_monitors((-32000, -32000, 800, 600), &monitors));
        // 没有显示器信息时视为屏外(交给居中兜底)
        assert!(!rect_intersects_monitors((100, 100, 800, 600), &[]));
    }

    #[test]
    fn picks_monitor_with_largest_overlap() {
        let monitors = [(0, 0, 1920, 1080), (1920, 0, 2560, 1440)];
        // 完全落在第二块屏
        assert_eq!(
            best_monitor_size((2000, 100, 800, 600), &monitors),
            Some((2560, 1440))
        );
        // 完全落在第一块屏
        assert_eq!(
            best_monitor_size((100, 100, 800, 600), &monitors),
            Some((1920, 1080))
        );
        // 屏外 / 无显示器 → None
        assert_eq!(best_monitor_size((9000, 100, 800, 600), &monitors), None);
        assert_eq!(best_monitor_size((100, 100, 800, 600), &[]), None);
    }
}

#[cfg(test)]
mod autosave_debounce_tests {
    use super::AutosaveDebounce;

    const DEBOUNCE_MS: u64 = 1_500;

    // 一串移动 / 缩放事件期间不落盘:距最后一次事件不足 1.5 秒都不该到期。
    #[test]
    fn does_not_fire_during_burst() {
        let mut d = AutosaveDebounce::new();
        assert!(d.note(0, false));
        assert!(!d.is_due(1_000, DEBOUNCE_MS), "拖动中(未满 1.5 秒)不应落盘");
        assert!(d.note(1_200, false));
        assert!(!d.is_due(2_000, DEBOUNCE_MS), "新事件应把到期时间推迟");
    }

    // 最后一个事件之后满 1.5 秒才该落盘(尾沿)。
    #[test]
    fn fires_after_last_event_plus_debounce() {
        let mut d = AutosaveDebounce::new();
        d.note(0, false);
        assert!(!d.is_due(1_499, DEBOUNCE_MS), "差 1 毫秒不该落盘");
        assert!(d.is_due(1_500, DEBOUNCE_MS), "最后一个事件满 1.5 秒应落盘");
    }

    // 新事件会推迟落盘(不是节流:不会因为“距上次落盘够久”就提前写)。
    #[test]
    fn new_event_postpones_deadline() {
        let mut d = AutosaveDebounce::new();
        d.note(0, false);
        d.note(1_000, false);
        assert!(!d.is_due(2_000, DEBOUNCE_MS));
        assert!(d.is_due(2_500, DEBOUNCE_MS));
    }

    // 恢复窗口状态期间不调度(调用方也就不起等待线程)。
    #[test]
    fn skips_scheduling_while_restoring() {
        let mut d = AutosaveDebounce::new();
        assert!(!d.note(0, true), "恢复期间不调度");
        assert!(!d.is_due(10_000, DEBOUNCE_MS), "未调度就不该到期");
        assert!(!d.has_pending());
    }

    // 落盘后复位:没有新事件就不该再次到期。
    #[test]
    fn clear_resets_after_save() {
        let mut d = AutosaveDebounce::new();
        d.note(0, false);
        assert!(d.is_due(1_500, DEBOUNCE_MS));
        d.clear();
        assert!(!d.is_due(10_000, DEBOUNCE_MS));
        assert!(!d.has_pending());
    }
}

#[cfg(test)]
mod bundled_runtime_tests {
    use super::{
        build_backend_path, bundled_extra_bin_dirs, filter_path_entries, is_node_missing_for_dialog,
        is_unsafe_raw_path, resolve_bundled_runtime_in, verify_bundled_path_chain,
        wait_child_until_accepting, NodeSource,
    };
    use std::fs;
    use std::net::TcpListener;
    use std::path::PathBuf;
    use std::process::Command;
    use std::time::{Duration, SystemTime, UNIX_EPOCH};

    fn make_tmp(tag: &str) -> PathBuf {
        let nanos = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
        let dir = std::env::temp_dir().join(format!("cgui-r326-rs-{tag}-{}-{nanos}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        fs::canonicalize(&dir).unwrap()
    }

    #[test]
    fn rejects_unsafe_raw_paths() {
        assert!(is_unsafe_raw_path("", false));
        assert!(is_unsafe_raw_path("/tmp/a\x01b", false));
        assert!(is_unsafe_raw_path(r"\\?\UNC\server\share", true));
        assert!(is_unsafe_raw_path(r"\\.\pipe\foo", true));
        assert!(is_unsafe_raw_path(r"\\host\share\bin", true));
        assert!(!is_unsafe_raw_path(r"C:\Program Files\nodejs", true));
        assert!(!is_unsafe_raw_path("/usr/local/bin", false));
    }

    #[test]
    fn rejects_symlink_escape_at_intermediate_segment() {
        let root = make_tmp("sym");
        let outside = make_tmp("out");
        let anchor = root.join("Resources");
        fs::create_dir_all(&anchor).unwrap();

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let bin_dir = outside.join("bundled-runtime").join("bin");
            fs::create_dir_all(&bin_dir).unwrap();
            let fake_node = bin_dir.join("node");
            fs::write(&fake_node, "#!/bin/sh\necho ok\n").unwrap();
            fs::set_permissions(&fake_node, fs::Permissions::from_mode(0o755)).unwrap();

            let up = anchor.join("_up_");
            fs::create_dir_all(&up).unwrap();
            std::os::unix::fs::symlink(&outside, up.join("vendor")).unwrap();

            let err = verify_bundled_path_chain(&anchor, &["_up_", "vendor", "bundled-runtime", "bin", "node"], false, true)
                .expect_err("中间路径段符号链逃逸必须拒绝");
            assert!(err.contains("symlink"), "unexpected error: {err}");

            let res = resolve_bundled_runtime_in(&anchor, &[&["_up_", "vendor", "bundled-runtime"]]);
            assert!(matches!(res, Err(Some(f)) if f.reason == "validation_failed"));
        }

        let _ = fs::remove_dir_all(&root);
        let _ = fs::remove_dir_all(&outside);
    }

    #[test]
    fn accepts_valid_bundled_node_inside_anchor() {
        let root = make_tmp("ok");
        let anchor = root.join("Resources");
        let bin_dir = anchor.join("_up_").join("vendor").join("bundled-runtime").join("bin");
        fs::create_dir_all(&bin_dir).unwrap();
        let node_name = if cfg!(target_os = "windows") { "node.exe" } else { "node" };
        let fake_node = bin_dir.join(node_name);
        fs::write(&fake_node, "#!/bin/sh\necho ok\n").unwrap();
        fs::write(anchor.join("_up_").join("vendor").join("bundled-runtime").join("manifest.json"), "{}").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&fake_node, fs::Permissions::from_mode(0o755)).unwrap();
        }
        let rt = resolve_bundled_runtime_in(&anchor, &[&["_up_", "vendor", "bundled-runtime"]])
            .expect("合法锚定目录内的可执行 node 必须通过校验");
        assert!(rt.node_path.ends_with(node_name));
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn path_filter_and_fallback_priority() {
        let filtered = filter_path_entries(":.:..:rel/dir:/usr/bin:/usr/bin:/opt/homebrew/bin", ':', false);
        assert_eq!(filtered, vec!["/usr/bin", "/opt/homebrew/bin"]);

        let win_filtered = filter_path_entries(
            r#";.;..;rel\dir;"C:\Program Files\nodejs";"bad"quote";\\srv\share;C:\Windows\System32"#,
            ';',
            true,
        );
        assert_eq!(win_filtered, vec![r"C:\Program Files\nodejs", r"C:\Windows\System32"]);

        let bundled_dirs = vec![PathBuf::from("/app/bundled/bin")];
        let sys_merged = build_backend_path(
            &PathBuf::from("/opt/sys/bin/node"),
            NodeSource::System,
            &bundled_dirs,
            "/usr/bin",
            false,
        );
        let parts: Vec<&str> = sys_merged.split(':').collect();
        assert_eq!(parts[0], "/opt/sys/bin", "回退系统 Node 时系统 Node 目录必须排在内置目录之前");
        assert_eq!(parts[1], "/app/bundled/bin");

        let bund_merged = build_backend_path(
            &PathBuf::from("/app/bundled/bin/node"),
            NodeSource::Bundled,
            &bundled_dirs,
            "/usr/bin",
            false,
        );
        assert!(bund_merged.starts_with("/app/bundled/bin:"));
    }

    #[cfg(unix)]
    #[test]
    fn early_exit_zero_before_listening_triggers_fallback_reason() {
        // 找一个空闲临时端口
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        drop(listener);

        let mut child = Command::new("/bin/sh")
            .args(["-c", "exit 0"])
            .spawn()
            .unwrap();
        let err = wait_child_until_accepting(&mut child, port, Duration::from_secs(3))
            .expect_err("端口就绪前即使 exit 0 也必须判早退");
        assert_eq!(err.reason, "early_exit");
    }

    #[test]
    fn extra_bin_dirs_survive_dotdot_and_symlink_anchor() {
        let root = make_tmp("dotdot");
        let real_anchor = root.join("real-resources");
        let bin_dir = real_anchor.join("_up_").join("vendor").join("bundled-runtime").join("bin");
        fs::create_dir_all(&bin_dir).unwrap();
        let node_name = if cfg!(target_os = "windows") { "node.exe" } else { "node" };
        let fake_node = bin_dir.join(node_name);
        fs::write(&fake_node, "#!/bin/sh\necho ok\n").unwrap();
        fs::write(real_anchor.join("_up_").join("vendor").join("bundled-runtime").join("manifest.json"), "{}").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&fake_node, fs::Permissions::from_mode(0o755)).unwrap();
            let sub = root.join("sub");
            fs::create_dir_all(&sub).unwrap();
            let link_anchor = root.join("link-resources");
            std::os::unix::fs::symlink(&real_anchor, &link_anchor).unwrap();
            let dotdot_anchor = sub.join("..").join("link-resources");
            let rt = resolve_bundled_runtime_in(&dotdot_anchor, &[&["_up_", "vendor", "bundled-runtime"]])
                .expect("含 .. 与软链父目录的锚点应能规范化并解析内置运行时");
            let extra = bundled_extra_bin_dirs(&rt);
            assert_eq!(extra.len(), 1, "bundled_extra_bin_dirs 不得因 anchor 未规范化而丢失");
            assert!(extra[0].ends_with("bin"));
        }
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn dialog_node_missing_covers_bundled_early_exit() {
        // 内置 Node 存在但运行早退失败且无系统 Node -> 走缺 Node 引导弹窗
        assert!(is_node_missing_for_dialog(false, false, true));
        // 两者均缺失 -> 走缺 Node 引导弹窗
        assert!(is_node_missing_for_dialog(false, true, false));
        // 存在系统 Node -> 不弹缺 Node
        assert!(!is_node_missing_for_dialog(true, false, true));
        // 两者均在但服务未监听 -> 非缺 Node
        assert!(!is_node_missing_for_dialog(true, false, false));
    }

    #[test]
    fn utf8_paths_and_lowercase_unc_do_not_panic() {
        assert_eq!(super::strip_verbatim_str("/Users/张伟/app"), "/Users/张伟/app");
        assert_eq!(super::strip_verbatim_str(r"D:\软件\CC-GUI"), r"D:\软件\CC-GUI");
        assert_eq!(
            super::strip_verbatim_str(r"\\?\unc\server\share\dir"),
            r"\\server\share\dir"
        );
        // 不存在的中文路径锚点应返回 Err 而非 UTF-8 切片 panic
        let err = verify_bundled_path_chain(
            std::path::Path::new("/Users/张伟/不存在的目录"),
            &["bin", "node"],
            false,
            true,
        );
        assert!(err.is_err());
    }

    #[test]
    fn rejects_partial_marker_missing_and_oversized_manifest() {
        let root = make_tmp("manifest-guard");
        let rt_dir = root.join("_up_").join("vendor").join("bundled-runtime");
        let bin_dir = rt_dir.join("bin");
        fs::create_dir_all(&bin_dir).unwrap();
        let node_name = if cfg!(target_os = "windows") { "node.exe" } else { "node" };
        let fake_node = bin_dir.join(node_name);
        fs::write(&fake_node, "#!/bin/sh\necho ok\n").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&fake_node, fs::Permissions::from_mode(0o755)).unwrap();
        }

        // a) 缺失 manifest.json
        let res_missing = resolve_bundled_runtime_in(&root, &[&["_up_", "vendor", "bundled-runtime"]]);
        assert!(matches!(res_missing, Err(Some(f)) if f.reason == "validation_failed"));

        // b) manifest.json 超过 1 MiB
        fs::write(rt_dir.join("manifest.json"), vec![b'x'; 1024 * 1024 + 1]).unwrap();
        let res_huge = resolve_bundled_runtime_in(&root, &[&["_up_", "vendor", "bundled-runtime"]]);
        assert!(matches!(res_huge, Err(Some(f)) if f.reason == "validation_failed" && f.detail.contains("1 MiB")));

        // c) 合法 manifest.json 但存在 .partial 标记
        fs::write(rt_dir.join("manifest.json"), "{}").unwrap();
        fs::write(rt_dir.join(".partial"), "{}").unwrap();
        let res_partial = resolve_bundled_runtime_in(&root, &[&["_up_", "vendor", "bundled-runtime"]]);
        assert!(matches!(res_partial, Err(Some(f)) if f.reason == "validation_failed" && f.detail.contains(".partial")));

        let _ = fs::remove_dir_all(&root);
    }
}
