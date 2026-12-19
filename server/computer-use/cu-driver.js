// r250 T2 —— cua-driver 驱动的发现、版本校验与运行环境变量构造(INTERFACE §6 / §3.1)。
//
// 解析顺序固定:环境变量 CCGUI_CUA_DRIVER(override)→ 包内 <Resources>/_up_/vendor/cua-driver(bundled)
// → 仓库 vendor/cua-driver(repo)。测试可注入 env / platform / resourcesDir / repoRoot / lockFile / exec,
// 不碰真实驱动与真实家目录。
//
// 校验方式与错误契约:
//   - override 非绝对路径 → invalidReason:'not_absolute'(不执行);
//   - 执行 <驱动> --version 超时 2 秒、启动失败或非零退出 → 'exec_failed';
//   - 输出不匹配 ^cua-driver (\S+)$ → 'version_unparsable';
//   - 版本与 vendor/cua-driver.lock.json 的 version 不符只置 versionMismatch:true,仍可用。
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { LOCKED_DRIVER_VERSION } from './cu-tool-policy.js';

export const DRIVER_ENV_OVERRIDE = 'CCGUI_CUA_DRIVER';
export const HOST_BUNDLE_ID_DEFAULT = 'com.claudegui.desktop';
export const VERSION_TIMEOUT_MS = 2000;
export const VERSION_PATTERN = /^cua-driver (\S+)$/;

// serve 与 mcp 共用的三个关闭开关(E3 实测:两个进程都会独立外联/写盘,必须都设)。
export const DRIVER_TELEMETRY_ENV = Object.freeze({
  CUA_TELEMETRY_ENABLED: '0',
  CUA_DRIVER_RS_TELEMETRY_ENABLED: '0',
  CUA_DRIVER_RS_UPDATE_CHECK: '0',
});

/** 解析 --version 输出:整段 trim 后必须完全匹配 ^cua-driver (\S+)$。 */
export function parseDriverVersion(output) {
  if (typeof output !== 'string') return null;
  const m = VERSION_PATTERN.exec(output.trim());
  return m ? m[1] : null;
}

/** 仓库/包内 cua-driver 相对 vendor/cua-driver/ 的可执行文件路径(按平台)。 */
export function driverRelativePath(platformName = process.platform) {
  return platformName === 'win32'
    ? join('cua-driver.exe')
    : join('CuaDriver.app', 'Contents', 'MacOS', 'cua-driver');
}

/** 读锁文件里的预期版本;锁文件缺失或损坏时退回工具表里的锁定版本。 */
export function readExpectedVersion({ lockFile = null, repoRoot = null, readFile = readFileSync } = {}) {
  const file = lockFile || (repoRoot ? join(repoRoot, 'vendor', 'cua-driver.lock.json') : null);
  if (file) {
    try {
      const parsed = JSON.parse(readFile(file, 'utf8'));
      if (parsed && typeof parsed.version === 'string' && parsed.version) return parsed.version;
    } catch { /* 缺文件/坏 JSON:退回常量 */ }
  }
  return LOCKED_DRIVER_VERSION;
}

/** 默认 --version 执行:spawn 直接拉起(不经 shell),超时强杀。返回统一结果对象。 */
export function defaultExecVersion(command, args, { timeoutMs = VERSION_TIMEOUT_MS, env, platform = process.platform } = {}) {
  return new Promise((resolvePromise) => {
    let settled = false;
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let timer = null;
    let child;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolvePromise({ stdout, stderr, timedOut, status: null, signal: null, error: null, ...result });
    };
    try {
      child = spawn(command, args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        env,
        windowsHide: true,
        // Windows 上 .exe 直接执行;macOS 路径含空格也能正确传参。
        shell: false,
      });
    } catch (e) {
      finish({ error: e });
      return;
    }
    const cap = (chunk) => {
      if (stdout.length + stderr.length >= 65536) return;
      return chunk;
    };
    child.stdout.on('data', (d) => { const t = cap(d); if (t && stdout.length < 32768) stdout += String(t); });
    child.stderr.on('data', (d) => { const t = cap(d); if (t && stderr.length < 32768) stderr += String(t); });
    timer = setTimeout(() => {
      timedOut = true;
      try { child.kill('SIGKILL'); } catch { /* 已退出 */ }
      // 不等 exit 事件:直接收尾,避免子进程僵住时无限挂起。
      finish({ timedOut: true });
    }, Math.max(1, timeoutMs));
    if (timer.unref) timer.unref();
    child.on('error', (e) => finish({ error: e }));
    child.on('close', (code, signal) => finish({ status: code, signal }));
  });
}

/** 从给定模块目录推断包内 Resources 根(位于 .../_up_/server/computer-use 时取其前缀)。 */
export function inferResourcesRoot(moduleDir) {
  if (typeof moduleDir !== 'string') return null;
  const m = /^(.*?)[\\/]_up_[\\/]server[\\/]computer-use[\\/]?$/.exec(moduleDir);
  if (!m) return null;
  return m[1] || (moduleDir.startsWith('/') ? '/' : '');
}

async function validateCandidate(path, source, { expectedVersion, exec, timeoutMs, platform }) {
  const base = {
    path,
    source,
    version: null,
    expectedVersion: expectedVersion ?? null,
    versionMismatch: false,
    invalidReason: null,
  };
  let res;
  try {
    res = await exec(path, ['--version'], { timeoutMs, env: buildDriverBaseEnv(), platform });
  } catch (e) {
    return { ...base, invalidReason: 'exec_failed' };
  }
  if (!res || res.error || res.timedOut) return { ...base, invalidReason: 'exec_failed' };
  const code = typeof res.status === 'number' ? res.status : (typeof res.code === 'number' ? res.code : null);
  if (code !== 0) return { ...base, invalidReason: 'exec_failed' };
  const version = parseDriverVersion(typeof res.stdout === 'string' ? res.stdout : '');
  if (!version) return { ...base, invalidReason: 'version_unparsable' };
  return {
    ...base,
    version,
    versionMismatch: Boolean(expectedVersion) && version !== expectedVersion,
  };
}

/**
 * 解析并校验驱动。
 * options:
 *   env=process.env, platform=process.platform, moduleDir(默认本文件目录),
 *   resourcesDir(包内 Resources 根;默认由 process.resourcesPath 或 moduleDir 推断),
 *   repoRoot(默认 moduleDir/../..), lockFile(默认 repoRoot/vendor/cua-driver.lock.json),
 *   exec(默认 defaultExecVersion), timeoutMs=2000, exists=existsSync
 * 返回 null(找不到),或 {path, source, version, expectedVersion, versionMismatch, invalidReason}。
 */
export async function resolveDriver(options = {}) {
  const platform = options.platform || process.platform;
  const env = options.env || process.env;
  const moduleDir = options.moduleDir || dirname(fileURLToPath(import.meta.url));
  const repoRoot = options.repoRoot || join(moduleDir, '..', '..');
  const expectedVersion = readExpectedVersion({
    lockFile: options.lockFile || null,
    repoRoot,
    readFile: options.readFile || readFileSync,
  });
  const exists = options.exists || existsSync;
  const exec = options.exec || defaultExecVersion;
  const timeoutMs = options.timeoutMs ?? VERSION_TIMEOUT_MS;
  const ctx = { expectedVersion, exec, timeoutMs, platform };

  const override = env[DRIVER_ENV_OVERRIDE];
  if (typeof override === 'string' && override.length > 0) {
    if (!isAbsolute(override)) {
      return {
        path: override,
        source: 'override',
        version: null,
        expectedVersion,
        versionMismatch: false,
        invalidReason: 'not_absolute',
      };
    }
    // 绝对路径但文件不存在 = 没找到驱动(INTERFACE §3.1/§6:CU_DRIVER_MISSING、driver:null);
    // 存在但执行失败/超时/输出不可解析才算无效驱动。
    if (!exists(override)) return null;
    return validateCandidate(override, 'override', ctx);
  }

  const rel = driverRelativePath(platform);
  const resourcesRoot = options.resourcesDir !== undefined
    ? options.resourcesDir
    : (process.resourcesPath || inferResourcesRoot(moduleDir));
  const candidates = [];
  if (resourcesRoot) {
    candidates.push({ path: join(resourcesRoot, '_up_', 'vendor', 'cua-driver', rel), source: 'bundled' });
  }
  candidates.push({ path: join(repoRoot, 'vendor', 'cua-driver', rel), source: 'repo' });
  for (const cand of candidates) {
    if (!exists(cand.path)) continue;
    return validateCandidate(cand.path, cand.source, ctx);
  }
  return null;
}

// 驱动子进程只继承运行所需的最小环境(白名单,大小写不敏感):除基础系统键外只透传 CUA_FAKE_ 前缀的
// 夹具命名空间(锁定验收的假驱动读 CUA_FAKE_DRIVER_LOG / CUA_FAKE_DRIVER_SCENARIO 等)。其它 CUA_ 键一律
// 不继承:驱动自身会读 CUA_DRIVER_*(策略/清单/绕行开关)、CUA_HOME、CUA_LOG、CUA_TELEMETRY*、CUA_VNC_*、
// CUA_HYPRLAND_*、CUA_E2E_* 等,启动环境里的这些键不得改变驱动行为;serve/mcp 需要的 CUA_DRIVER_* 键
// 由 buildServeEnv 显式追加。其它变量(ANTHROPIC_*、SSH_AUTH_SOCK、云凭证、代理凭据、CCGUI_* 等)同样
// 一律不传给第三方驱动。三个遥测/更新开关始终强制关闭。
const DRIVER_BASE_ENV_KEYS = [
  'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'TMPDIR', 'TMP', 'TEMP',
  'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ',
  'DISPLAY', 'WAYLAND_DISPLAY', 'XDG_RUNTIME_DIR', 'XDG_SESSION_TYPE', 'DBUS_SESSION_BUS_ADDRESS',
  'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'USERNAME',
  'SystemRoot', 'windir', 'SystemDrive', 'ComSpec', 'PATHEXT',
  'APPDATA', 'LOCALAPPDATA', 'ProgramData', 'ProgramFiles', 'ProgramFiles(x86)',
  'CommonProgramFiles', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'OS',
];
const DRIVER_BASE_ENV_LOWER = new Set(DRIVER_BASE_ENV_KEYS.map((k) => k.toLowerCase()));
const DRIVER_FIXTURE_ENV_PREFIX = 'cua_fake_';

/**
 * serve 与 mcp 共用的白名单环境变量:只保留基础系统键与 CUA_FAKE_ 夹具命名空间,其它 CUA_ 键(含驱动配置)
 * 一律不继承;三个遥测/更新开关强制关闭。extraEnv 仅供调用方显式追加所需键,生产不传;
 * 三个遥测开关在最后写入,extraEnv 覆盖不了。
 */
export function buildDriverBaseEnv(base = process.env, extraEnv = null) {
  const out = {};
  if (base && typeof base === 'object') {
    for (const [k, v] of Object.entries(base)) {
      if (typeof v !== 'string') continue;
      const lower = k.toLowerCase();
      if (DRIVER_BASE_ENV_LOWER.has(lower)) out[k] = v;
      else if (lower.startsWith(DRIVER_FIXTURE_ENV_PREFIX)) out[k] = v;
    }
  }
  if (extraEnv && typeof extraEnv === 'object') {
    for (const [k, v] of Object.entries(extraEnv)) {
      if (typeof v === 'string') out[k] = v;
    }
  }
  return { ...out, ...DRIVER_TELEMETRY_ENV };
}

/** mcp 服务器配置的 env(INTERFACE §4:三个开关必须同时设置)。 */
export function buildMcpEnv({ base = process.env, extraEnv = null } = {}) {
  return buildDriverBaseEnv(base, extraEnv);
}

/** 从 Info.plist 文本提取 CFBundleIdentifier;取不到或不合法返回 null。 */
export function parseBundleIdFromPlist(text) {
  if (typeof text !== 'string') return null;
  const m = /<key>\s*CFBundleIdentifier\s*<\/key>\s*<string>\s*([^<\s]+)\s*<\/string>/.exec(text);
  if (!m) return null;
  const id = m[1].trim();
  return /^[A-Za-z0-9][A-Za-z0-9.-]*$/.test(id) ? id : null;
}

/**
 * 宿主 App 的 CFBundleIdentifier:从运行中可执行文件路径向上找 *.app/Contents/Info.plist;
 * 取不到(纯 Node 开发、Windows 等)或解析失败时用 com.claudegui.desktop。
 * 可注入 execPath / platform / infoPlistPath / readFile 便于单测。
 */
export function hostBundleId({
  execPath = process.execPath,
  platform = process.platform,
  infoPlistPath = null,
  readFile = readFileSync,
} = {}) {
  if (platform !== 'darwin' && !infoPlistPath) return HOST_BUNDLE_ID_DEFAULT;
  try {
    let plist = infoPlistPath;
    if (!plist && typeof execPath === 'string') {
      // /Applications/CC-GUI.app/Contents/MacOS/cc-gui → ../../Info.plist
      const parts = execPath.split('/');
      const idx = parts.lastIndexOf('Contents');
      if (idx > 0 && idx + 1 < parts.length) {
        const appDir = parts[idx - 1] || '';
        if (appDir.endsWith('.app')) plist = `/${parts.slice(1, idx + 1).join('/')}/Info.plist`;
      }
    }
    if (!plist) return HOST_BUNDLE_ID_DEFAULT;
    const id = parseBundleIdFromPlist(readFile(plist, 'utf8'));
    return id || HOST_BUNDLE_ID_DEFAULT;
  } catch {
    return HOST_BUNDLE_ID_DEFAULT;
  }
}

/**
 * serve 守护进程的环境变量(INTERFACE §6):
 * 三个遥测/更新开关 + EMBEDDED + HOST_BUNDLE_ID + DISABLE_RUN_SCRIPT + POLICY_FILE。
 */
export function buildServeEnv({
  policyFile = null,
  hostBundleId: hostId = null,
  base = process.env,
  infoPlistPath = null,
  execPath = process.execPath,
  platform = process.platform,
  extraEnv = null,
} = {}) {
  const out = buildDriverBaseEnv(base, extraEnv);
  out.CUA_DRIVER_EMBEDDED = '1';
  out.CUA_DRIVER_HOST_BUNDLE_ID = hostId || hostBundleId({ execPath, platform, infoPlistPath });
  out.CUA_DRIVER_DISABLE_RUN_SCRIPT = '1';
  if (typeof policyFile === 'string' && policyFile.length > 0) out.CUA_DRIVER_POLICY_FILE = policyFile;
  return out;
}
