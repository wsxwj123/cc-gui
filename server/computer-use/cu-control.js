// r250 T6 —— 电脑操控的后端控制层:状态、单实例锁、启用/卸载、授权表读写、环境自检、
// 全局重启调度与前台到期定时器(INTERFACE §2.1 / §3 / §5 / §7 / §8;PLAN §4.2 / §4.7)。
// 路由(server/routes/computer-use.js)只做 HTTP 封装;启动接线(server/index.js)调 startComputerUseControl()。
// 所有可注入依赖都能经 createComputerUseControl(options) 替换,便于单测(假 manager / 假探测 / 假时钟与定时器)。
import { execFile, spawn } from 'node:child_process';
import { statSync } from 'node:fs';
import os from 'node:os';
import { promisify } from 'node:util';
import { registerShutdownTask } from '../utils/shutdown.js';
import { powershellExePath } from '../utils/win-cmd.js';
import { resolveDriver, hostBundleId as computeHostBundleId } from './cu-driver.js';
import {
  GRANTS_FILE, RUNTIME_DIR, effectiveAppEntries, effectiveForeground, foregroundRemainingMs,
  readGrants, readState, restoreForegroundOnStartup, updateState, writeGrants,
} from './cu-grants.js';
import { GRANT_FORBIDDEN_MESSAGE, normalizeAppId, normalizeAppIdForGrant, sameAppId, sanitizeDisplayText } from './cu-common.js';
import { forbiddenAppReason, forbiddenGrantMessage } from './forbidden-apps.js';
import { grantTokenMatches } from './grant-token.js';
import { getCuAccessService, shutdownCuAccessSync } from './cu-access.js';
import {
  appFromBundleDir, clearWindowsAppsCache, listInstalledApps, listInstalledAppsAsync, resolveWindowsApp,
} from './cu-apps.js';
import { parseValidPid } from './cu-runtime.js';
import { probePermissions, fallbackHostApp, hostAppFromSource } from './cu-doctor.js';
import { hasLegacyRegistration, migrateLegacyRegistration } from './cu-legacy-migration.js';

const execFileAsync = promisify(execFile);

export const CU_SUPPORTED = process.platform === 'darwin' || process.platform === 'win32';
export const CU_ERROR_TEXT = Object.freeze({
  DRIVER_MISSING: '未找到电脑操控驱动（cua-driver）。',
  WRITE_FAILED: '写状态文件失败。',
  GRANTS_WRITE_FAILED: '写授权文件失败。',
  INVALID_ENABLED: 'enabled 必须是布尔值。',
  INVALID_THIRD_PARTY: 'thirdPartyLoad 必须是布尔值。',
  INVALID_MINUTES: 'minutes 必须是 5 到 240 之间的整数。',
  FOREGROUND_MOVED: '前台操控已改为整体开关，请使用 foreground 字段。',
  NEEDS_FIELD: '至少要给 bundleId 或 screenScope。',
  RUNTIME_FAILED_PREFIX: '电脑操控运行时启动失败：',
});

export class CuControlError extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = 'CuControlError';
    this.status = status;
    this.code = code;
    this.error = message;
  }
}

const errText = (e) => (e && typeof e.message === 'string' ? e.message : String(e ?? ''));
const isoOf = (ms) => new Date(ms).toISOString();

/** 审计日志值(永不抛错;字符串转义+截断,对象只记类型)。 */
export function auditValue(value) {
  if (value === undefined || value === null) return '-';
  if (typeof value === 'string') return JSON.stringify(value.replace(/[\u0000-\u001f\u007f\u2028\u2029]/g, ' ').slice(0, 200)).slice(1, -1);
  if (typeof value === 'boolean' || typeof value === 'number') return String(value);
  if (Array.isArray(value)) return '[array]';
  return `[${typeof value}]`;
}

let _winSessionZero = null;
let _winSessionZeroInFlight = null;
let _winSessionZeroEpoch = 0;

/** 测试隔离:重置 Windows Session 0 缓存与并发单飞状态。 */
export function resetWindowsSessionZeroCacheForTests() {
  _winSessionZeroEpoch += 1;
  _winSessionZero = null;
  _winSessionZeroInFlight = null;
}

/** Windows:后端进程是否位于 Session 0(系统服务会话)。异步单飞缓存;空输出/非数字/异常返回 false 且不写缓存。 */
export async function detectWindowsSessionZero(platform = process.platform, deps = {}) {
  if (platform !== 'win32') return false;
  const opts = deps && typeof deps === 'object' ? deps : {};
  const validPid = parseValidPid(opts.pid !== undefined ? opts.pid : process.pid);
  if (validPid === null) return false;
  if (_winSessionZero !== null) return _winSessionZero;
  if (_winSessionZeroInFlight) return _winSessionZeroInFlight;

  const run = typeof opts.execFile === 'function' ? opts.execFile : execFileAsync;
  const timeout = typeof opts.timeoutMs === 'number' && opts.timeoutMs > 0 ? opts.timeoutMs : 3000;
  const env = opts.env || process.env;
  const startEpoch = _winSessionZeroEpoch;

  const currentPromise = (async () => {
    try {
      const res = await run(
        powershellExePath(env),
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', `(Get-Process -Id ${validPid}).SessionId`],
        { timeout, encoding: 'utf8', windowsHide: true, maxBuffer: 1024 * 1024 },
      );
      const stdout = typeof res === 'string' ? res : (res && typeof res.stdout === 'string' ? res.stdout : '');
      const trimmed = stdout.replace(/^\uFEFF/, '').trim();
      if (!/^\d+$/.test(trimmed)) return false;
      const result = trimmed === '0';
      if (startEpoch === _winSessionZeroEpoch) {
        _winSessionZero = result;
      }
      return result;
    } catch {
      return false;
    }
  })();

  _winSessionZeroInFlight = currentPromise;
  try {
    return await currentPromise;
  } finally {
    if (_winSessionZeroInFlight === currentPromise) {
      _winSessionZeroInFlight = null;
    }
  }
}

/** 只读检查旧用户级 ~/.claude.json 是否仍登记 ccgui-computer-use(不打印内容、不写)。 */
export async function checkLegacyRegistration(home) {
  return hasLegacyRegistration(home);
}

/** 扫描已安装应用(含路径,供 /apps 与 /app-info)。统一委托 cu-apps.js。 */
export function scanInstalledApps({ platform = process.platform, home = null, ...rest } = {}) {
  return listInstalledApps({
    platform,
    homedir: home ? () => home : undefined,
    includePath: true,
    ...rest,
  });
}

function restartFailureMessage(e) {
  const msg = errText(e);
  if (e && e.code === 'CU_RUNTIME_START_FAILED' && msg.startsWith(CU_ERROR_TEXT.RUNTIME_FAILED_PREFIX)) return msg;
  return `${CU_ERROR_TEXT.RUNTIME_FAILED_PREFIX}${msg}`;
}

/** 授权表对外视图(INTERFACE §3.2 GET/POST /grants 共用)。 */
export function grantsView(grants, { sessionGrants = [] } = {}, now = Date.now()) {
  const fg = effectiveForeground(grants, now);
  return {
    allApps: Boolean(grants && grants.allApps && grants.allApps.granted === true),
    screenScope: Boolean(grants && grants.screenScope && grants.screenScope.granted === true),
    clipboard: Boolean(grants && grants.clipboard && grants.clipboard.granted === true),
    browserProfile: Boolean(grants && grants.browserProfile && grants.browserProfile.granted === true),
    disableBrowserTools: Boolean(grants && grants.disableBrowserTools && grants.disableBrowserTools.granted === true),
    foreground: { granted: fg.granted === true, expiresAt: fg.granted === true ? fg.expiresAt : null },
    apps: effectiveAppEntries(grants).map(([bundleId, entry]) => ({
      bundleId,
      name: entry && typeof entry.name === 'string' && entry.name ? entry.name : bundleId,
      granted: true,
      grantedAt: entry && typeof entry.grantedAt === 'string' ? entry.grantedAt : null,
    })),
    sessionGrants: Array.isArray(sessionGrants) ? sessionGrants : [],
    grantsPath: GRANTS_FILE,
  };
}

const WIN_PICK_INVALID_LNK_MARKER = '__CCGUI_PICK_INVALID_LNK__';

// Windows 原生选择程序对话框脚本(无用户输入拼接、零双引号、无 BOM UTF-8、TopMost 隐藏 owner 防沉底、.lnk 自动解析并释放 COM)。
const WIN_PICK_APP_PS_SCRIPT = [
  '[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false);',
  "$ErrorActionPreference = 'Stop';",
  'Add-Type -AssemblyName System.Windows.Forms;',
  '$owner = New-Object System.Windows.Forms.Form;',
  '$owner.TopMost = $true;',
  '$owner.ShowInTaskbar = $false;',
  '$owner.Opacity = 0;',
  '[void]$owner.Show(); [void]$owner.Activate();',
  '$dlg = New-Object System.Windows.Forms.OpenFileDialog;',
  "$dlg.Title = '选择要授权的桌面应用程序';",
  "$dlg.Filter = '应用程序与快捷方式 (*.exe;*.lnk)|*.exe;*.lnk|所有文件 (*.*)|*.*';",
  '$dlg.DereferenceLinks = $false;',
  '$dlg.CheckFileExists = $true;',
  '$dlg.Multiselect = $false;',
  'try {',
  '  $r = $dlg.ShowDialog($owner);',
  '} finally {',
  '  $owner.Close(); $owner.Dispose();',
  '}',
  "if ($r -ne [System.Windows.Forms.DialogResult]::OK) { exit 0 }",
  '$sel = $dlg.FileName;',
  "if ($sel -match '\\.lnk$') {",
  "  $sh = $null; $sc = $null; $target = '';",
  '  try {',
  '    $sh = New-Object -ComObject WScript.Shell;',
  '    $sc = $sh.CreateShortcut($sel);',
  '    if ($sc -and $sc.TargetPath) { $target = [string]$sc.TargetPath }',
  '  } finally {',
  '    if ($sc) { [void][System.Runtime.InteropServices.Marshal]::ReleaseComObject($sc) }',
  '    if ($sh) { [void][System.Runtime.InteropServices.Marshal]::ReleaseComObject($sh) }',
  '  }',
  "  if ([string]::IsNullOrWhiteSpace($target)) { Write-Output '__CCGUI_PICK_INVALID_LNK__'; exit 0 }",
  '  $sel = $target;',
  '}',
  'Write-Output $sel',
].join(' ');

/** 控制层工厂。options 均可省略;单测可注入 manager/probe/时钟/定时器/会话授权等。 */
export function createComputerUseControl(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const platform = opts.platform || process.platform;
  const supported = typeof opts.supported === 'boolean' ? opts.supported : (platform === 'darwin' || platform === 'win32');
  const now = typeof opts.now === 'function' ? opts.now : () => Date.now();
  const setTimer = typeof opts.setTimer === 'function'
    ? opts.setTimer
    : ((fn, ms) => { const t = setTimeout(fn, ms); if (typeof t.unref === 'function') t.unref(); return t; });
  const clearTimer = typeof opts.clearTimer === 'function'
    ? opts.clearTimer
    : ((t) => { try { clearTimeout(t); } catch { /* ignore */ } });
  const getHome = () => {
    try { return typeof opts.getHomedir === 'function' ? opts.getHomedir() : os.homedir(); } catch { return os.homedir(); }
  };
  const resolveDriverFn = typeof opts.resolveDriver === 'function' ? opts.resolveDriver : (() => resolveDriver());
  const probeFn = typeof opts.probePermissions === 'function' ? opts.probePermissions : probePermissions;
  const detectSessionZeroFn = typeof opts.detectSessionZero === 'function'
    ? opts.detectSessionZero
    : detectWindowsSessionZero;
  const probeTimeoutMs = opts.probeTimeoutMs ?? 4500;
  const debounceMs = opts.restartDebounceMs ?? 100;
  const access = opts.access || {
    listAllSessionGrants: () => { try { return getCuAccessService().listAllSessionGrants(); } catch { return []; } },
    onComputerUseDisabled: () => { try { getCuAccessService().onComputerUseDisabled(); } catch { /* ignore */ } },
  };
  const syncSession = typeof opts.syncSession === 'function'
    ? opts.syncSession
    : async (o) => {
      try {
        const mod = await import('./cu-session.js');
        if (typeof mod.syncComputerUseSession === 'function') return await mod.syncComputerUseSession(o);
      } catch { /* 未装配会话钩子时按无操作处理 */ }
      return { ok: true, enabled: false, stopped: 0 };
    };
  const shutdownRegister = opts.registerShutdownTask === undefined ? registerShutdownTask : opts.registerShutdownTask;
  const logErr = (line) => { try { console.error(line); } catch { /* ignore */ } };

  let managerInstance = opts.manager || null;
  async function getManager() {
    if (managerInstance) return managerInstance;
    if (typeof opts.getManager === 'function') {
      managerInstance = await opts.getManager();
      return managerInstance;
    }
    const mod = await import('./cu-session.js');
    managerInstance = mod.getRuntimeManager();
    return managerInstance;
  }

  // ── 驱动解析缓存 ─────────────────────────────────────────────────────────
  let driverPromise = null;
  function ensureDriver() {
    if (!driverPromise) {
      driverPromise = Promise.resolve()
        .then(() => resolveDriverFn())
        .catch((e) => { logErr(`[cu-driver] 解析驱动失败: ${errText(e)}`); return null; });
    }
    return driverPromise;
  }

  // ── 系统授权探测(单飞 + 上次成功值缓存)───────────────────────────────────
  const hostAppFallback = () => fallbackHostApp({
    platform,
    execPath: typeof opts.execPath === 'string' ? opts.execPath : process.execPath,
    hostBundleId: typeof opts.hostBundleId === 'string' ? opts.hostBundleId : null,
  });
  let permCurrent = null;
  let permPromise = null;
  const ensurePermCurrent = () => {
    if (!permCurrent) permCurrent = { accessibility: false, screenRecording: false, hostApp: hostAppFallback() };
    return permCurrent;
  };

  async function runProbe() {
    if (platform !== 'darwin') return { ok: false, skipped: true, error: '仅 macOS 需要系统授权探测' };
    const driver = await ensureDriver();
    if (!driver || typeof driver.path !== 'string' || !driver.path || driver.invalidReason) {
      return { ok: false, error: '驱动不可用' };
    }
    let res;
    try {
      res = await probeFn({ driverPath: driver.path, platform, timeoutMs: probeTimeoutMs, env: opts.probeEnv || process.env });
    } catch (e) { res = { ok: false, error: errText(e) }; }
    if (!res || res.ok !== true) return { ok: false, error: (res && res.error) || '探测失败' };
    const hostApp = hostAppFromSource(res.source || null, hostAppFallback());
    return { ok: true, accessibility: res.accessibility === true, screenRecording: res.screenRecording === true, hostApp };
  }

  /** 发起一次探测(单飞):成功更新当前值与上次成功基线;失败保留上次成功值/保守默认。 */
  function refreshPermissions({ note = false } = {}) {
    if (permPromise) return permPromise;
    const p = (async () => {
      const res = await runProbe();
      if (res.ok) {
        permCurrent = { accessibility: res.accessibility, screenRecording: res.screenRecording, hostApp: res.hostApp };
        if (note) {
          const m = await getManager().catch(() => null);
          if (m && typeof m.notePermissionCheck === 'function') {
            try { m.notePermissionCheck({ accessibility: res.accessibility, screenRecording: res.screenRecording }); } catch { /* ignore */ }
          }
        }
      }
      return res;
    })();
    permPromise = p;
    p.then(() => { if (permPromise === p) permPromise = null; }, () => { if (permPromise === p) permPromise = null; });
    return p;
  }

  async function lockInfo() {
    const m = await getManager().catch(() => null);
    if (!m || (typeof m.lockStatusAsync !== 'function' && typeof m.lockStatus !== 'function')) {
      return { manager: m, held: false, lockedByOther: null };
    }
    let ls;
    try {
      ls = typeof m.lockStatusAsync === 'function'
        ? ((await m.lockStatusAsync()) || {})
        : (m.lockStatus() || {});
    } catch { ls = {}; }
    return { manager: m, held: ls.held === true, lockedByOther: ls.lockedByOther || null };
  }

  function lockedError(lock) {
    const pid = lock && lock.pid != null ? lock.pid : '?';
    return new CuControlError(409, 'CU_RUNTIME_LOCKED', `电脑操控运行时被另一个 CC-GUI 实例（进程 ${pid}）占用。`);
  }

  async function permissionSnapshot() {
    if (platform !== 'darwin') return null;
    // 首次启动真驱动冷启动可能较慢(实测数秒):status 最多等 2.5 秒,过后用当前缓存(探测在后台继续,
    // 完成后下次 status 读到真实值),避免面板首次打开长时间空着。
    if (permPromise) {
      await Promise.race([
        Promise.resolve(permPromise).catch(() => {}),
        new Promise((resolve) => { const t = setTimeout(resolve, 2500); if (typeof t.unref === 'function') t.unref(); }),
      ]);
    }
    const cur = ensurePermCurrent();
    return {
      accessibility: cur.accessibility === true,
      screenRecording: cur.screenRecording === true,
      hostApp: {
        bundleId: String(cur.hostApp && cur.hostApp.bundleId || ''),
        executable: String(cur.hostApp && cur.hostApp.executable || ''),
        name: String(cur.hostApp && cur.hostApp.name || ''),
      },
    };
  }

  /** GET /computer-use/status 的字段与 reason 优先级(INTERFACE §3.1)。 */
  async function status() {
    const driver = await ensureDriver();
    const { manager: m, lockedByOther } = await lockInfo();
    const st = readState();
    const sessionZero = Boolean(await detectSessionZeroFn(platform));
    const reason = !driver ? 'CU_DRIVER_MISSING'
      : driver.invalidReason ? 'CU_DRIVER_INVALID'
        : lockedByOther ? 'CU_RUNTIME_LOCKED'
          : sessionZero ? 'CU_SESSION_ZERO' : null;
    const permissions = await permissionSnapshot();
    let runtimes = [];
    if (!lockedByOther && m && typeof m.getRuntimes === 'function') {
      try { runtimes = Array.isArray(m.getRuntimes()) ? m.getRuntimes() : []; } catch { runtimes = []; }
    }
    return {
      platform,
      supported,
      reason,
      runtimeLock: lockedByOther
        ? { pid: lockedByOther.pid, port: lockedByOther.port ?? null, startedAt: lockedByOther.startedAt }
        : null,
      enabled: st.enabled === true,
      appIdKind: platform === 'win32' ? 'exePath' : 'bundleId',
      runtimeDir: RUNTIME_DIR,
      grantsPath: GRANTS_FILE,
      legacyRegistration: await checkLegacyRegistration(getHome()),
      driver: driver ? {
        path: driver.path,
        source: driver.source,
        version: driver.version ?? null,
        expectedVersion: driver.expectedVersion ?? null,
        versionMismatch: driver.versionMismatch === true,
        invalidReason: driver.invalidReason || null,
      } : null,
      permissions,
      sessionZero,
      runtimes,
    };
  }

  // ── 启用 / 卸载(INTERFACE §3.2;PLAN §4.7 顺序)─────────────────────────
  // backendStartedAt 与锁记录的 startedAt 对齐:运行时 pid 文件里的 backendStartedAt 必须等于 lock.startedAt。
  function syncBackendStartedAt(m) {
    try { if (m && m.lock && typeof m.lock.startedAt === 'string') m.backendStartedAt = m.lock.startedAt; } catch { /* ignore */ }
  }

  async function acquireLockForEnable() {
    const m = await getManager();
    if (m && typeof m.acquireLock === 'function') {
      try { await m.acquireLock(); } catch (e) {
        if (e && e.code === 'CU_RUNTIME_LOCKED') {
          throw new CuControlError(409, 'CU_RUNTIME_LOCKED', errText(e));
        }
        throw new CuControlError(500, 'CU_WRITE_FAILED', CU_ERROR_TEXT.WRITE_FAILED);
      }
      syncBackendStartedAt(m);
    }
    const { lockedByOther } = await lockInfo();
    if (lockedByOther) throw lockedError(lockedByOther);
  }

  async function enable(body) {
    const b = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
    const hasEnabled = b.enabled !== undefined;
    const hasThird = b.thirdPartyLoad !== undefined;
    if (hasEnabled && typeof b.enabled !== 'boolean') {
      throw new CuControlError(400, 'CU_INVALID_ARGUMENT', CU_ERROR_TEXT.INVALID_ENABLED);
    }
    if (hasThird && typeof b.thirdPartyLoad !== 'boolean') {
      throw new CuControlError(400, 'CU_INVALID_ARGUMENT', CU_ERROR_TEXT.INVALID_THIRD_PARTY);
    }
    if (!hasEnabled && !hasThird) {
      throw new CuControlError(400, 'CU_INVALID_ARGUMENT', CU_ERROR_TEXT.INVALID_ENABLED);
    }
    if (!hasEnabled) {
      // 只改第三方会话开关:不触碰运行时与锁
      try { updateState({ thirdPartyLoad: b.thirdPartyLoad }); } catch (e) {
        logErr(`[cu-control] 写状态文件失败: ${errText(e)}`);
        throw new CuControlError(500, 'CU_WRITE_FAILED', CU_ERROR_TEXT.WRITE_FAILED);
      }
      const st = readState();
      return { ok: true, enabled: st.enabled === true, thirdPartyLoad: st.thirdPartyLoad === true };
    }
    if (b.enabled === true) {
      await acquireLockForEnable();
      const driver = await ensureDriver();
      if (!driver) throw new CuControlError(409, 'CU_DRIVER_MISSING', CU_ERROR_TEXT.DRIVER_MISSING);
      if (driver.invalidReason) throw new CuControlError(409, 'CU_DRIVER_INVALID', `电脑操控驱动无法使用：${driver.invalidReason}`);
      try {
        updateState({ enabled: true, ...(hasThird ? { thirdPartyLoad: b.thirdPartyLoad } : {}) });
      } catch (e) {
        logErr(`[cu-control] 写状态文件失败: ${errText(e)}`);
        throw new CuControlError(500, 'CU_WRITE_FAILED', CU_ERROR_TEXT.WRITE_FAILED);
      }
      scheduleForegroundTimerFromDisk();
      return { ok: true, enabled: true };
    }
    // 卸载:① state.json ② 未决申请按 cancelled 并清会话级授权 ③ 停运行时/吊销令牌 ④ 清前台定时器
    try {
      updateState({ enabled: false, ...(hasThird ? { thirdPartyLoad: b.thirdPartyLoad } : {}) });
    } catch (e) {
      logErr(`[cu-control] 写状态文件失败: ${errText(e)}`);
      throw new CuControlError(500, 'CU_WRITE_FAILED', CU_ERROR_TEXT.WRITE_FAILED);
    }
    try { access.onComputerUseDisabled(); } catch (e) { logErr(`[cu-control] 清理未决申请失败: ${errText(e)}`); }
    try { await syncSession({ enabled: false }); } catch (e) { logErr(`[cu-control] 停止运行时失败: ${errText(e)}`); }
    clearForegroundTimer();
    return { ok: true, enabled: false };
  }

  // ── 环境自检与重启全部(INTERFACE §3.2)──────────────────────────────────
  async function doctor() {
    const driver = await ensureDriver();
    const { manager: m, lockedByOther } = await lockInfo();
    const sessionZero = Boolean(await detectSessionZeroFn(platform));
    const checks = {};
    let driverOk = false;
    if (!driver) {
      checks.driver = { ok: false, detail: CU_ERROR_TEXT.DRIVER_MISSING };
    } else if (driver.invalidReason) {
      checks.driver = { ok: false, detail: driver.invalidReason };
    } else {
      driverOk = true;
      checks.driver = { ok: true, detail: `${driver.version || '未知版本'}（${driver.path}）` };
    }
    if (!supported) {
      checks.runtime = { ok: false, detail: '当前平台不支持电脑操控。' };
    } else if (lockedByOther) {
      checks.runtime = { ok: false, detail: `被另一个 CC-GUI 实例（进程 ${lockedByOther.pid}）占用。` };
    } else {
      checks.runtime = { ok: true, detail: '单实例锁与运行时目录可用' };
    }

    let permissionMissing = false;
    let hostApp = (permCurrent && permCurrent.hostApp) || hostAppFallback();
    if (platform === 'darwin') {
      const pr = await refreshPermissions({ note: false });
      if (pr && pr.ok) {
        hostApp = pr.hostApp;
        checks.accessibility = { ok: pr.accessibility === true, detail: pr.accessibility === true ? '已授权' : '未授权' };
        checks.screenRecording = { ok: pr.screenRecording === true, detail: pr.screenRecording === true ? '已授权' : '未授权' };
        permissionMissing = checks.accessibility.ok === false || checks.screenRecording.ok === false;
        let changed = false;
        if (m && typeof m.notePermissionCheck === 'function') {
          try {
            changed = m.notePermissionCheck({ accessibility: pr.accessibility === true, screenRecording: pr.screenRecording === true }) === true;
          } catch { changed = false; }
        }
        if (changed && m && typeof m.restartAll === 'function') {
          try { await m.restartAll({ reason: 'recheck' }); } catch (e) {
            logErr(`[cu-runtime] recheck 重启失败: ${errText(e)}`);
          }
        }
      } else {
        const detail = `无法取得系统授权状态${pr && pr.error ? `：${pr.error}` : ''}`;
        checks.accessibility = { ok: null, detail };
        checks.screenRecording = { ok: null, detail };
      }
    } else {
      checks.accessibility = { ok: null, detail: platform === 'win32' ? '不适用（Windows 没有系统授权模型）' : '不适用' };
      checks.screenRecording = { ok: null, detail: platform === 'win32' ? '不适用（Windows 没有系统授权模型）' : '不适用' };
    }
    if (platform === 'win32') {
      checks.interactiveSession = sessionZero
        ? { ok: false, detail: '后端运行在系统服务会话（Session 0），不是交互式桌面会话。' }
        : { ok: true, detail: '交互式桌面会话' };
    } else {
      checks.interactiveSession = { ok: null, detail: '不适用' };
    }
    const ok = driverOk && checks.runtime.ok === true
      && checks.accessibility.ok !== false && checks.screenRecording.ok !== false
      && checks.interactiveSession.ok !== false;
    return {
      ok,
      ...(permissionMissing ? { code: 'CU_PERMISSION_REQUIRED' } : {}),
      checks: {
        driver: checks.driver,
        runtime: checks.runtime,
        accessibility: checks.accessibility,
        screenRecording: checks.screenRecording,
        interactiveSession: checks.interactiveSession,
      },
      hostApp: {
        bundleId: String(hostApp.bundleId || ''),
        executable: String(hostApp.executable || ''),
        name: String(hostApp.name || ''),
      },
    };
  }

  async function restartAll() {
    const { manager: m, lockedByOther } = await lockInfo();
    if (lockedByOther) throw lockedError(lockedByOther);
    if (!m || typeof m.restartAll !== 'function') {
      throw new CuControlError(500, 'CU_RUNTIME_START_FAILED', `${CU_ERROR_TEXT.RUNTIME_FAILED_PREFIX}运行时管理器不可用`);
    }
    try {
      const r = await m.restartAll({ reason: 'recheck', force: true });
      return { ok: true, restarted: typeof r?.restarted === 'number' ? r.restarted : 0 };
    } catch (e) {
      if (e && e.code === 'CU_RUNTIME_LOCKED') {
        const { lockedByOther: lock } = await lockInfo();
        throw lockedError(e.lock || lock);
      }
      throw new CuControlError(500, 'CU_RUNTIME_START_FAILED', restartFailureMessage(e));
    }
  }

  async function runtime() {
    const { manager: m, lockedByOther } = await lockInfo();
    let runtimes = [];
    if (!lockedByOther && m && typeof m.listForStatus === 'function') {
      try { runtimes = Array.isArray(m.listForStatus()) ? m.listForStatus() : []; } catch { runtimes = []; }
    }
    return { runtimes };
  }

  // ── 授权表(op /grants)与前台的到期定时器 ─────────────────────────────────
  function sessionGrantsSafe() {
    try { const list = access.listAllSessionGrants(); return Array.isArray(list) ? list : []; } catch { return []; }
  }
  function viewNow() {
    const t = now();
    let g;
    try { g = readGrants({ now: t, platformName: platform }); } catch { g = null; }
    return grantsView(g || {}, { sessionGrants: sessionGrantsSafe() }, t);
  }
  function getGrants() { return viewNow(); }

  /** 只读当前启用与第三方会话开关(GET /computer-use/state;补 status 字段集合之外的读取入口)。 */
  function getState() {
    const st = readState();
    return { ok: true, enabled: st.enabled === true, thirdPartyLoad: st.thirdPartyLoad === true };
  }

  let fgTimer = null;
  let fgToken = 0;
  function clearForegroundTimer() {
    if (fgTimer !== null) { try { clearTimer(fgTimer); } catch { /* ignore */ } fgTimer = null; }
    fgToken += 1;
  }
  function armForegroundTimer(ms) {
    clearForegroundTimer();
    const token = fgToken;
    const delay = Math.max(0, Math.min(Number.isFinite(ms) ? ms : 0, 2147483647));
    fgTimer = setTimer(() => {
      if (token !== fgToken) return;
      fgTimer = null;
      onForegroundTimer();
    }, delay);
  }
  function scheduleForegroundTimerFromDisk() {
    try {
      const t = now();
      const g = readGrants({ now: t, platformName: platform });
      const eff = effectiveForeground(g, t);
      if (!eff.granted) { clearForegroundTimer(); return; }
      const remain = foregroundRemainingMs(g, t);
      armForegroundTimer(remain <= 0 ? 0 : remain);
    } catch { clearForegroundTimer(); }
  }
  function onForegroundTimer() {
    let res;
    try { res = restoreForegroundOnStartup({ now: now(), platformName: platform }); } catch (e) {
      logErr(`[cu-grants] 前台到期复核失败: ${errText(e)}`);
      return;
    }
    if (res && res.cleared) {
      clearForegroundTimer();
      scheduleRestart('foreground-expire').catch((e) => logErr(`[cu-runtime] foreground-expire 重启失败: ${errText(e)}`));
      return;
    }
    if (res && res.active && res.remainingMs > 0) { armForegroundTimer(res.remainingMs); return; }
    clearForegroundTimer();
  }

  // 重启合并窗口(§3.2:100ms 内多次触发合并一次,原因取最后到达者)
  let pendingRestart = null;
  function settleRestart(batch, err, value) {
    const waiters = batch.waiters;
    batch.waiters = [];
    for (const w of waiters) { if (err) w.reject(err); else w.resolve(value); }
  }
  function scheduleRestart(reason) {
    return new Promise((resolvePromise, rejectPromise) => {
      if (!pendingRestart) {
        const batch = { reason, waiters: [], timer: null };
        pendingRestart = batch;
        batch.timer = setTimeout(() => {
          if (pendingRestart === batch) pendingRestart = null;
          (async () => {
            try {
              if (typeof opts.onRestart === 'function') {
                await opts.onRestart({ reason: batch.reason });
                settleRestart(batch, null, { ok: true, restarted: 1 });
                return;
              }
              const { manager: m, lockedByOther } = await lockInfo();
              if (lockedByOther) { settleRestart(batch, lockedError(lockedByOther)); return; }
              if (!m || typeof m.restartAll !== 'function') { settleRestart(batch, null, { ok: true, restarted: 0 }); return; }
              const r = await m.restartAll({ reason: batch.reason });
              settleRestart(batch, null, { ok: true, restarted: typeof r?.restarted === 'number' ? r.restarted : 0 });
            } catch (e) {
              if (e && e.code === 'CU_RUNTIME_LOCKED') {
                const { lockedByOther: lock } = await lockInfo().catch(() => ({ lockedByOther: null }));
                settleRestart(batch, lockedError(e.lock || lock));
              } else {
                settleRestart(batch, new CuControlError(500, 'CU_RUNTIME_START_FAILED', restartFailureMessage(e)));
              }
            }
          })();
        }, debounceMs);
      }
      pendingRestart.reason = reason;
      pendingRestart.waiters.push({ resolve: resolvePromise, reject: rejectPromise });
    });
  }

  let mutationTail = Promise.resolve();
  function enqueueMutation(fn) {
    const run = mutationTail.then(fn, fn);
    mutationTail = run.then(() => {}, () => {});
    return run;
  }

  function parseForegroundField(raw) {
    if (raw === undefined) return null;
    const obj = typeof raw === 'boolean' ? { granted: raw } : raw;
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
      throw new CuControlError(400, 'CU_INVALID_ARGUMENT', 'foreground 必须是对象。');
    }
    if (typeof obj.granted !== 'boolean') {
      throw new CuControlError(400, 'CU_INVALID_ARGUMENT', 'foreground.granted 必须是布尔值。');
    }
    if (obj.granted === true) {
      const minutes = obj.minutes === undefined ? 60 : obj.minutes;
      if (typeof minutes !== 'number' || !Number.isInteger(minutes) || minutes < 5 || minutes > 240) {
        throw new CuControlError(400, 'CU_INVALID_ARGUMENT', CU_ERROR_TEXT.INVALID_MINUTES);
      }
      return { granted: true, minutes };
    }
    return { granted: false };
  }

  function validateAppForGrant(rawId) {
    const checked = normalizeAppIdForGrant(rawId, platform);
    if (!checked.ok) throw new CuControlError(400, 'CU_INVALID_ARGUMENT', checked.error);
    let finalId = checked.id;
    let winResolvedName = '';
    // r250 安全修复(第 2 轮):Windows 应用授权(新增或更新)与申请链路同一解析:只接受存在且可解析的
    // 盘符绝对路径,UNC/设备路径、`..`、控制符、不存在一律按参数错误拒绝;解析结果用于授权 id 与显示名。
    if (platform === 'win32') {
      const r = resolveWindowsApp(finalId, { fileExists: opts.fileExists, realpath: opts.realpath });
      if (!r.ok) {
        throw new CuControlError(400, 'CU_INVALID_ARGUMENT', 'Windows 应用只接受存在且可解析的盘符绝对路径。');
      }
      const postChecked = normalizeAppIdForGrant(r.app.id, 'win32');
      if (!postChecked.ok) {
        throw new CuControlError(400, 'CU_INVALID_ARGUMENT', postChecked.error);
      }
      finalId = postChecked.id;
      winResolvedName = r.app.name;
    }
    return { id: finalId, winResolvedName };
  }

  /** POST /computer-use/grants:参数校验(400)→ 凭证(403)→ 禁止名单(403)→ 串行写入 → 等重启完成。 */
  async function updateGrants(body, { credential = '' } = {}) {
    const b = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
    const hasApp = b.bundleId !== undefined;
    let appId = null;
    let winResolvedName = '';
    if (hasApp) {
      if (b.granted === false) {
        const checked = normalizeAppIdForGrant(b.bundleId, platform);
        if (!checked.ok) throw new CuControlError(400, 'CU_INVALID_ARGUMENT', checked.error);
        appId = checked.id;
      } else {
        const validated = validateAppForGrant(b.bundleId);
        appId = validated.id;
        winResolvedName = validated.winResolvedName;
      }
    }
    const hasAppsBatch = b.apps !== undefined;
    const batchApps = [];
    if (hasAppsBatch) {
      if (!Array.isArray(b.apps) || b.apps.length < 1 || b.apps.length > 200) {
        throw new CuControlError(400, 'CU_INVALID_ARGUMENT', 'apps 必须是 1 到 200 项的数组。');
      }
      for (const item of b.apps) {
        let rawId;
        let rawName = '';
        if (typeof item === 'string') {
          rawId = item;
        } else if (item && typeof item === 'object' && !Array.isArray(item)) {
          rawId = item.bundleId !== undefined ? item.bundleId : item.id;
          if (typeof item.name === 'string') rawName = item.name;
        } else {
          throw new CuControlError(400, 'CU_INVALID_ARGUMENT', 'apps 中的每一项都必须是字符串或包含 bundleId 的对象。');
        }
        if (typeof rawId !== 'string') {
          throw new CuControlError(400, 'CU_INVALID_ARGUMENT', 'apps 中的每一项都必须包含有效的 bundleId。');
        }
        const validated = validateAppForGrant(rawId);
        batchApps.push({ id: validated.id, rawName, winResolvedName: validated.winResolvedName });
      }
    }
    if (hasApp && b.foreground !== undefined) {
      throw new CuControlError(400, 'CU_INVALID_ARGUMENT', CU_ERROR_TEXT.FOREGROUND_MOVED);
    }
    if (b.granted !== undefined && typeof b.granted !== 'boolean') {
      throw new CuControlError(400, 'CU_INVALID_ARGUMENT', 'granted 必须是布尔值。');
    }
    for (const k of ['allApps', 'screenScope', 'clipboard', 'browserProfile', 'disableBrowserTools']) {
      if (b[k] !== undefined && typeof b[k] !== 'boolean') {
        throw new CuControlError(400, 'CU_INVALID_ARGUMENT', `${k} 必须是布尔值。`);
      }
    }
    const fg = parseForegroundField(b.foreground);
    const appGrant = hasApp && b.granted !== false;
    const appRevoke = hasApp && b.granted === false;
    const hasAny = hasApp || hasAppsBatch || b.allApps !== undefined || b.screenScope !== undefined
      || b.clipboard !== undefined || b.browserProfile !== undefined
      || b.disableBrowserTools !== undefined || fg !== null;
    if (!hasAny) throw new CuControlError(400, 'CU_INVALID_ARGUMENT', CU_ERROR_TEXT.NEEDS_FIELD);

    const positive = appGrant || hasAppsBatch || b.allApps === true || b.screenScope === true
      || b.clipboard === true || b.browserProfile === true || (fg !== null && fg.granted === true);
    const fgText = fg ? (fg.granted ? `yes:${fg.minutes}` : 'no') : '-';
    const audit = (outcome, cred, isPositive = positive) => {
      try {
        console.warn(
          '[cu-grants] %s %s credential=%s bundleId=%s allApps=%s appsCount=%s screenScope=%s clipboard=%s browserProfile=%s foreground=%s disableBrowserTools=%s',
          isPositive ? 'grant' : 'revoke', outcome, cred ? 'yes' : 'no',
          auditValue(b.bundleId), auditValue(b.allApps), auditValue(hasAppsBatch ? batchApps.length : 0),
          auditValue(b.screenScope), auditValue(b.clipboard), auditValue(b.browserProfile), fgText,
          auditValue(b.disableBrowserTools),
        );
      } catch { /* 记日志失败不影响请求 */ }
    };
    let credOk = false;
    if (typeof credential === 'string' && credential) {
      try { credOk = grantTokenMatches(credential) === true; } catch { credOk = false; }
    }
    if (positive && !credOk) {
      audit('rejected:CU_GRANT_FORBIDDEN', false);
      throw new CuControlError(403, 'CU_GRANT_FORBIDDEN', GRANT_FORBIDDEN_MESSAGE);
    }
    if (appGrant) {
      const reason = forbiddenAppReason(appId, platform);
      if (reason) {
        audit('rejected:CU_APP_FORBIDDEN', credOk);
        throw new CuControlError(403, 'CU_APP_FORBIDDEN', forbiddenGrantMessage(reason));
      }
    }
    if (batchApps.length > 0) {
      for (const item of batchApps) {
        const reason = forbiddenAppReason(item.id, platform);
        if (reason) {
          audit('rejected:CU_APP_FORBIDDEN', credOk);
          throw new CuControlError(403, 'CU_APP_FORBIDDEN', forbiddenGrantMessage(reason));
        }
      }
    }

    const outcome = await enqueueMutation(async () => {
      const nowMs = now();
      const before = readGrants({ now: nowMs, platformName: platform });
      // 安全凭证门对称规则:disableBrowserTools 从 true 改为 false 属于重新放开 8 个浏览器工具(放宽权限),必须校验面板凭证。
      const reopeningBrowserTools = b.disableBrowserTools === false
        && Boolean(before.disableBrowserTools && before.disableBrowserTools.granted === true);
      const effectivePositive = positive || reopeningBrowserTools;
      if (reopeningBrowserTools && !credOk) {
        audit('rejected:CU_GRANT_FORBIDDEN', false, true);
        throw new CuControlError(403, 'CU_GRANT_FORBIDDEN', GRANT_FORBIDDEN_MESSAGE);
      }
      const next = {
        version: 2,
        allApps: {
          granted: before.allApps && before.allApps.granted === true,
          grantedAt: before.allApps && before.allApps.granted === true ? (before.allApps.grantedAt ?? null) : null,
        },
        screenScope: {
          granted: before.screenScope && before.screenScope.granted === true,
          grantedAt: before.screenScope && before.screenScope.granted === true ? (before.screenScope.grantedAt ?? null) : null,
        },
        clipboard: {
          granted: before.clipboard && before.clipboard.granted === true,
          grantedAt: before.clipboard && before.clipboard.granted === true ? (before.clipboard.grantedAt ?? null) : null,
        },
        browserProfile: {
          granted: before.browserProfile && before.browserProfile.granted === true,
          grantedAt: before.browserProfile && before.browserProfile.granted === true ? (before.browserProfile.grantedAt ?? null) : null,
        },
        disableBrowserTools: {
          granted: before.disableBrowserTools && before.disableBrowserTools.granted === true,
          grantedAt: before.disableBrowserTools && before.disableBrowserTools.granted === true ? (before.disableBrowserTools.grantedAt ?? null) : null,
        },
        // 默认保留仍在有效期内的前台授权,避免改剪贴板/应用时静默关闭前台;已过期按关闭归一,不复活。
        foreground: (() => {
          const eff = effectiveForeground(before, nowMs);
          if (eff.granted !== true) return { granted: false, grantedAt: null, expiresAt: null };
          return {
            granted: true,
            grantedAt: before.foreground && typeof before.foreground.grantedAt === 'string'
              ? before.foreground.grantedAt : null,
            expiresAt: eff.expiresAt,
          };
        })(),
        apps: {},
      };
      for (const [id, entry] of effectiveAppEntries(before, platform)) {
        next.apps[id] = { name: entry && entry.name ? entry.name : id, grantedAt: entry && entry.grantedAt ? entry.grantedAt : null };
      }
      const upsertGrantedApp = (id, rawNameInput, resolvedWinName) => {
        let existingKey = Object.prototype.hasOwnProperty.call(next.apps, id) ? id : null;
        if (!existingKey) {
          const want = normalizeAppId(id, platform);
          for (const [k] of effectiveAppEntries(next, platform)) {
            if (normalizeAppId(k, platform) === want) { existingKey = k; break; }
          }
        }
        const prevName = existingKey && next.apps[existingKey] ? next.apps[existingKey].name : '';
        const rawName = typeof rawNameInput === 'string' && rawNameInput.trim()
          ? rawNameInput.trim()
          : (prevName || resolvedWinName || id);
        // r250 安全修复(第 3 轮复审建议):写入前与读取归一同一口径清洗(去控制/格式字符、折叠空白、200 字截断)。
        const nameIn = sanitizeDisplayText(rawName) || id;
        if (existingKey && existingKey !== id) delete next.apps[existingKey];
        next.apps[id] = { name: nameIn, grantedAt: isoOf(nowMs) };
      };
      if (appGrant) {
        upsertGrantedApp(appId, b.name, winResolvedName);
      } else if (appRevoke) {
        let hit = Object.prototype.hasOwnProperty.call(next.apps, appId) ? appId : null;
        if (!hit) {
          const want = normalizeAppId(appId, platform);
          for (const [k] of effectiveAppEntries(next, platform)) {
            if (normalizeAppId(k, platform) === want) { hit = k; break; }
          }
        }
        if (hit) delete next.apps[hit];
      }
      for (const item of batchApps) {
        upsertGrantedApp(item.id, item.rawName, item.winResolvedName);
      }
      const applyToggle = (key, val) => {
        if (val === undefined) return;
        const cur = next[key];
        if ((cur.granted === true) === (val === true)) return;
        next[key] = val === true ? { granted: true, grantedAt: isoOf(nowMs) } : { granted: false, grantedAt: null };
      };
      applyToggle('allApps', b.allApps);
      applyToggle('screenScope', b.screenScope);
      applyToggle('clipboard', b.clipboard);
      applyToggle('browserProfile', b.browserProfile);
      applyToggle('disableBrowserTools', b.disableBrowserTools);
      if (fg) {
        next.foreground = fg.granted
          ? { granted: true, grantedAt: isoOf(nowMs), expiresAt: isoOf(nowMs + fg.minutes * 60000) }
          : { granted: false, grantedAt: null, expiresAt: null };
      }
      const fingerprint = (g) => JSON.stringify({
        all: g.allApps && g.allApps.granted === true,
        s: g.screenScope && g.screenScope.granted === true,
        c: g.clipboard && g.clipboard.granted === true,
        b: g.browserProfile && g.browserProfile.granted === true,
        dbt: g.disableBrowserTools && g.disableBrowserTools.granted === true,
        f: effectiveForeground(g, nowMs),
        a: effectiveAppEntries(g, platform).map(([id, e]) => [id, e && e.name ? e.name : id, e && e.grantedAt ? e.grantedAt : null]),
      });
      if (fingerprint(before) === fingerprint(next)) {
        audit('ok', credOk, effectivePositive);
        return { changed: false, reason: null };
      }
      try {
        writeGrants(next, { platformName: platform, now: nowMs });
      } catch (e) {
        logErr(`[cu-grants] 写授权文件失败: ${errText(e)}`);
        audit('rejected:CU_WRITE_FAILED', credOk, effectivePositive);
        throw new CuControlError(500, 'CU_WRITE_FAILED', CU_ERROR_TEXT.GRANTS_WRITE_FAILED);
      }
      audit('ok', credOk, effectivePositive);
      scheduleForegroundTimerFromDisk();
      return { changed: true, reason: fg && fg.granted === true ? 'foreground-on' : 'grant' };
    });
    // 重启调度放在串行写盘队列之外:并发到达的多次授权变化才能归入同一个 100ms 合并窗口。
    if (outcome && outcome.changed) {
      try { await scheduleRestart(outcome.reason); } catch (e) {
        if (e instanceof CuControlError) throw e;
        throw new CuControlError(500, 'CU_RUNTIME_START_FAILED', restartFailureMessage(e));
      }
    }
    return { ok: true, ...viewNow() };
  }

  // ── 应用枚举、原生选程序、app-info、打开系统设置────────────────────────
  async function installedApps({ refresh = false } = {}) {
    try {
      if (refresh === true && platform === 'win32') clearWindowsAppsCache();
      if (typeof opts.listApps === 'function') return await opts.listApps({ refresh });
      return await listInstalledAppsAsync({
        platform,
        homedir: getHome,
        includePath: true,
        noCache: refresh === true,
        fileExists: opts.fileExists,
        realpath: opts.realpath,
        execFile: opts.execFile,
      });
    } catch { return []; }
  }
  async function listApps({ refresh = false } = {}) {
    const grants = readGrants({ now: now(), platformName: platform });
    const grantedIds = new Set(effectiveAppEntries(grants, platform).map(([id]) => normalizeAppId(id, platform)));
    const installed = await installedApps({ refresh });
    const byId = new Map();
    for (const entry of Array.isArray(installed) ? installed : []) {
      const id = entry && typeof entry.id === 'string' ? entry.id
        : (entry && typeof entry.bundleId === 'string' ? entry.bundleId : '');
      if (!id) continue;
      const key = normalizeAppId(id, platform);
      if (byId.has(key)) continue;
      byId.set(key, {
        bundleId: id,
        name: typeof entry.name === 'string' && entry.name ? entry.name : id,
        granted: grantedIds.has(key),
      });
    }
    const apps = [...byId.values()].sort((a, b) => (a.bundleId < b.bundleId ? -1 : a.bundleId > b.bundleId ? 1 : 0));
    return { ok: true, apps };
  }

  let pickInFlight = false;

  /** 原生选择程序对话框(Windows OpenFileDialog / macOS osascript),单飞互斥、解析身份并经禁止名单校验。 */
  async function pickApp() {
    if (pickInFlight) {
      throw new CuControlError(409, 'CU_PICKER_BUSY', '已有选择程序对话框正在打开，请先完成或取消。');
    }
    pickInFlight = true;
    try {
      const runExec = typeof opts.execFile === 'function' ? opts.execFile : execFileAsync;
      if (platform === 'win32') {
        let rawOut = '';
        try {
          const res = await runExec(
            powershellExePath(opts.env || process.env),
            ['-NoProfile', '-Sta', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', WIN_PICK_APP_PS_SCRIPT],
            { timeout: 120_000, encoding: 'utf8', windowsHide: true, maxBuffer: 1024 * 1024 },
          );
          rawOut = typeof res === 'string' ? res : (res && typeof res.stdout === 'string' ? res.stdout : '');
        } catch (e) {
          throw new CuControlError(500, 'CU_PICK_FAILED', `打开程序选择器失败：${errText(e)}`);
        }
        const selected = rawOut.replace(/^\uFEFF/, '').trim();
        if (!selected) return { ok: true, cancelled: true };
        if (selected === WIN_PICK_INVALID_LNK_MARKER) {
          throw new CuControlError(400, 'CU_INVALID_ARGUMENT', '请选择 .exe 程序或指向 .exe 的快捷方式。');
        }
        const resolved = resolveWindowsApp(selected, { fileExists: opts.fileExists, realpath: opts.realpath });
        if (!resolved.ok) {
          throw new CuControlError(400, 'CU_INVALID_ARGUMENT', '请选择 .exe 程序或指向 .exe 的快捷方式。');
        }
        const checked = normalizeAppIdForGrant(resolved.app.id, 'win32');
        if (!checked.ok) throw new CuControlError(400, 'CU_INVALID_ARGUMENT', checked.error);
        if (!/\.exe$/i.test(checked.id)) {
          throw new CuControlError(400, 'CU_INVALID_ARGUMENT', '请选择 .exe 程序或指向 .exe 的快捷方式。');
        }
        const statFn = typeof opts.statSync === 'function'
          ? opts.statSync
          : ((typeof opts.fileExists === 'function' || typeof opts.realpath === 'function') ? null : statSync);
        if (statFn) {
          let isRegFile = false;
          try {
            const st = statFn(checked.id);
            isRegFile = Boolean(st && typeof st.isFile === 'function' && st.isFile() === true);
          } catch {
            isRegFile = false;
          }
          if (!isRegFile) {
            throw new CuControlError(400, 'CU_INVALID_ARGUMENT', '请选择 .exe 程序或指向 .exe 的快捷方式。');
          }
        }
        const reason = forbiddenAppReason(checked.id, 'win32');
        if (reason) throw new CuControlError(403, 'CU_APP_FORBIDDEN', forbiddenGrantMessage(reason));
        const cleanName = sanitizeDisplayText(resolved.app.name) || checked.id;
        return { ok: true, cancelled: false, bundleId: checked.id, name: cleanName, path: checked.id };
      }
      if (platform === 'darwin') {
        let rawOut = '';
        try {
          const res = await runExec(
            'osascript',
            [
              '-e', 'tell me to activate',
              '-e', 'POSIX path of (choose file of type {"com.apple.application-bundle"} with prompt "选择要授权的应用程序" default location POSIX file "/Applications")',
            ],
            { timeout: 120_000, encoding: 'utf8', maxBuffer: 1024 * 1024 },
          );
          rawOut = typeof res === 'string' ? res : (res && typeof res.stdout === 'string' ? res.stdout : '');
        } catch (e) {
          const msg = String((e && e.stderr) || (e && e.message) || e || '');
          if (/(?:User canceled|cancelled|user gave up|-128)/i.test(msg)) {
            return { ok: true, cancelled: true };
          }
          throw new CuControlError(500, 'CU_PICK_FAILED', `打开程序选择器失败：${msg}`);
        }
        const appPath = rawOut.trim().replace(/\/+$/, '');
        if (!appPath) return { ok: true, cancelled: true };
        const parsed = appFromBundleDir(appPath, { platform: 'darwin' });
        if (!parsed || !parsed.id) {
          throw new CuControlError(400, 'CU_INVALID_ARGUMENT', '无法从所选应用中读取应用标识（Info.plist）。');
        }
        const checked = normalizeAppIdForGrant(parsed.id, 'darwin');
        if (!checked.ok) throw new CuControlError(400, 'CU_INVALID_ARGUMENT', checked.error);
        const reason = forbiddenAppReason(checked.id, 'darwin');
        if (reason) throw new CuControlError(403, 'CU_APP_FORBIDDEN', forbiddenGrantMessage(reason));
        const cleanName = sanitizeDisplayText(parsed.name) || checked.id;
        return { ok: true, cancelled: false, bundleId: checked.id, name: cleanName, path: appPath };
      }
      throw new CuControlError(501, 'CU_UNSUPPORTED_PLATFORM', '当前系统不支持原生程序选择器，请手动填写应用标识。');
    } finally {
      pickInFlight = false;
    }
  }
  async function appInfo(bundleId) {
    // r250 安全修复(第 2 轮):Windows 分支先经 resolveWindowsApp 校验与解析(拒绝 UNC/设备/相对/`..`/控制符/不存在),
    // 解析失败直接返回「未安装」形状,解析前不做任何文件系统访问(防 UNC 触发 SMB 与任意路径存在性探测)。
    if (platform === 'win32') {
      const resolved = resolveWindowsApp(bundleId, { fileExists: opts.fileExists, realpath: opts.realpath });
      if (!resolved.ok) return { ok: true, bundleId, installed: false, name: null, path: null };
      const app = resolved.app;
      const installed = await installedApps();
      const list = Array.isArray(installed) ? installed : [];
      const hit = list.find((a) => a && sameAppId(a.id || a.bundleId, app.id, 'win32'))
        || { id: app.id, name: app.name, path: app.id };
      return {
        ok: true,
        bundleId,
        installed: true,
        name: typeof hit.name === 'string' && hit.name ? hit.name : app.name,
        path: (typeof hit.path === 'string' && hit.path)
          ? hit.path
          : ((typeof hit.id === 'string' && hit.id) ? hit.id : app.id),
      };
    }
    const installed = await installedApps();
    const list = Array.isArray(installed) ? installed : [];
    const hit = list.find((a) => a && (a.id === bundleId || a.bundleId === bundleId)) || null;
    if (!hit) return { ok: true, bundleId, installed: false, name: null, path: null };
    return {
      ok: true,
      bundleId,
      installed: true,
      name: typeof hit.name === 'string' && hit.name ? hit.name : bundleId,
      path: typeof hit.path === 'string' && hit.path ? hit.path : null,
    };
  }
  async function openSettings({ pane = 'accessibility' } = {}) {
    if (platform !== 'darwin') return { ok: false, error: '仅 macOS 支持打开系统设置。' };
    const url = pane === 'screenRecording'
      ? 'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture'
      : 'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility';
    try {
      const child = spawn('open', [url], { detached: true, stdio: 'ignore' });
      child.on('error', () => { /* 打开失败不抛 */ });
      if (typeof child.unref === 'function') child.unref();
      return { ok: true };
    } catch (e) { return { ok: false, error: errText(e) }; }
  }

  // ── 启动引导(单实例锁 / 陈旧清理 / 前台到期恢复 / 权限基线 / 退出任务)────
  let started = false;
  let shutdownRegistered = false;
  let legacyMigrationStarted = false;
  async function start() {
    if (started) return { started: true };
    started = true;
    const m = await getManager().catch((e) => { logErr(`[cu-control] 运行时管理器不可用: ${errText(e)}`); return null; });
    let lockHeld = false;
    if (m && typeof m.acquireLock === 'function') {
      try { await m.acquireLock(); lockHeld = true; } catch (e) {
        if (e && e.code === 'CU_RUNTIME_LOCKED') { /* 被另一个存活后端占用:保持锁定态,不接管 */ }
        else logErr(`[cu-control] 获取单实例锁失败: ${errText(e)}`);
      }
      syncBackendStartedAt(m);
    }
    const { lockedByOther } = await lockInfo();
    // r250 第 2 轮:未取得单实例锁(含新近损坏锁等待后仍被占用)时不做残留清理,避免无锁状态清理其他实例的文件。
    if (m && lockHeld && !lockedByOther && typeof m.cleanupStale === 'function') {
      try { await m.cleanupStale(); } catch (e) { logErr(`[cu-control] 启动清理残留运行时失败: ${errText(e)}`); }
    }
    try {
      const res = restoreForegroundOnStartup({ now: now(), platformName: platform });
      if (res && res.active && res.remainingMs > 0) armForegroundTimer(res.remainingMs);
    } catch (e) { logErr(`[cu-grants] 前台到期恢复失败: ${errText(e)}`); }
    if (platform === 'darwin') {
      refreshPermissions({ note: true }).catch(() => { /* 探测失败回退默认 */ });
    } else if (platform === 'win32') {
      Promise.resolve().then(() => detectSessionZeroFn(platform)).catch(() => {});
    }
    // 旧用户级 ~/.claude.json 登记迁移:启动时后台尝试一次,不阻塞启动;失败不抛错,下次启动重试。
    if (!legacyMigrationStarted && opts.legacyMigration !== false) {
      legacyMigrationStarted = true;
      const runMigration = typeof opts.runLegacyMigration === 'function' ? opts.runLegacyMigration : migrateLegacyRegistration;
      const migrationOpts = {
        ...(opts.legacyMigrationOptions && typeof opts.legacyMigrationOptions === 'object' ? opts.legacyMigrationOptions : {}),
        home: getHome(), log: logErr,
      };
      Promise.resolve().then(() => runMigration(migrationOpts))
        .catch((e) => logErr(`[cu-legacy] 迁移调用失败: ${errText(e)}`));
    }
    if (shutdownRegister && !shutdownRegistered) {
      shutdownRegistered = true;
      try {
        const shutdownAccess = () => {
          try {
            if (typeof opts.access?.shutdownCuAccessSync === 'function') opts.access.shutdownCuAccessSync();
            else shutdownCuAccessSync();
          } catch { /* ignore */ }
        };
        shutdownRegister('computer-use', async () => {
          shutdownAccess();
          clearForegroundTimer();
          try {
            const cur = await getManager().catch(() => null);
            if (cur && typeof cur.stopAll === 'function') await cur.stopAll();
          } catch (e) { logErr(`[cu-control] 退出停止运行时失败: ${errText(e)}`); }
          try {
            const cur = await getManager().catch(() => null);
            if (cur && typeof cur.releaseLock === 'function') cur.releaseLock();
          } catch { /* ignore */ }
        }, { phase: 'release' });
        shutdownRegister('computer-use-lock', () => {
          shutdownAccess();
          try { if (managerInstance && typeof managerInstance.releaseLock === 'function') managerInstance.releaseLock(); } catch { /* ignore */ }
        }, { phase: 'kill' });
      } catch (e) { logErr(`[cu-control] 注册退出任务失败: ${errText(e)}`); }
    }
    return { started: true, lockedByOther: Boolean(lockedByOther) };
  }

  return {
    start, status, enable, doctor, restartAll, runtime,
    getGrants, getState, updateGrants, listApps, pickApp, appInfo, openSettings,
    refreshPermissions, scheduleForegroundTimerFromDisk, onForegroundTimer, clearForegroundTimer,
    getManager, ensureDriver,
  };
}

let singleton = null;
/** 路由与启动接线共用的默认控制层单例。 */
export function getComputerUseControl() {
  if (!singleton) singleton = createComputerUseControl({});
  return singleton;
}
/** 仅供单测替换默认单例。 */
export function setComputerUseControlForTests(control) { singleton = control || null; }
/** 启动接线:按需以 options 创建默认单例并执行启动引导。 */
export async function startComputerUseControl(options = {}) {
  if (options && typeof options === 'object' && Object.keys(options).length > 0) {
    singleton = createComputerUseControl(options);
  }
  return getComputerUseControl().start();
}
