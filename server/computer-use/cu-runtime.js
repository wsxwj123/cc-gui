// r250 T2 —— 每会话 cua-driver 守护进程的运行时管理(INTERFACE §1/§3.2/§5/§6/§7,PLAN §4.2/§4.7)。
//
// 包含四块:
//   1) 单实例目录锁 cu-runtime/lock(O_EXCL 原子创建,0600;锁主存活判断含进程启动时间核对);
//   2) 会话短号(sha256 前 12 位)、端点路径(unix 套接字 / Windows 命名管道)、冲突后缀与长度检查;
//   3) 每会话运行时:派生 serve --embedded、按最新授权生成清单/策略、SIGTERM→3 秒→SIGKILL、清理残留文件;
//   4) 重启队列:每会话串行 + 100ms 去抖合并 + 进行中到达转待办再执行一次;全局队列逐个会话执行;
//      就绪后逐个重连该会话登记的命令行进程。
//
// 所有依赖(目录、平台、驱动、授权读取、重连、日志、超时参数、进程探测/信号)经构造选项注入,
// 单测用临时目录与假驱动脚本,不碰真实 ~/.claude-gui、不启动真实驱动。
import { execFile, execFileSync, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  chmodSync, closeSync, existsSync, fsyncSync, linkSync, openSync, readFileSync, readdirSync,
  readlinkSync, renameSync, statSync, unlinkSync, writeFileSync, writeSync,
} from 'node:fs';
import { connect } from 'node:net';
import { join, resolve as resolvePath, win32 as pathWin32 } from 'node:path';
import { promisify } from 'node:util';
import { emitLog, ensureSafeDir, normalizeAppId } from './cu-common.js';
import { powershellExePath, taskkillExePath } from '../utils/win-cmd.js';
import {
  RUNTIME_DIR, allAppsGranted, disableBrowserToolsGranted, effectiveForeground, effectiveGrants, screenScopeGranted,
} from './cu-grants.js';
import { listInstalledAppsAsync } from './cu-apps.js';
import { generateManifestYaml, generatePolicyYaml } from './cu-manifest.js';
import { buildServeEnv } from './cu-driver.js';
import { MCP_SERVER_NAME } from './cu-tool-policy.js';

export { RUNTIME_DIR, MCP_SERVER_NAME };
export const LOCK_FILE_NAME = 'lock';
export const RUNTIME_SUBDIR = 's';
export const MAX_UNIX_SOCKET_BYTES = 103; // macOS SUN_LEN 104 含结尾 NUL,路径须短于 104 字节
export const PIPE_PREFIX = '\\\\.\\pipe\\ccgui-cu-';
export const DEFAULT_DEBOUNCE_MS = 100;
export const DEFAULT_KILL_TIMEOUT_MS = 3000;
export const DEFAULT_READY_TIMEOUT_MS = 5000;
export const DEFAULT_READY_POLL_MS = 20;
export const DEFAULT_SCAN_APPS_TIMEOUT_MS = 16_000;
export const START_TIME_TOLERANCE_MS = 2000;

export const RESTART_REASONS = Object.freeze(['grant', 'session-grant', 'foreground-on', 'foreground-expire', 'recheck']);

/** 带 code 的运行时错误;HTTP 层按 code 映射状态码与文案。 */
export class CuRuntimeError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.name = 'CuRuntimeError';
    this.code = code;
    Object.assign(this, extra);
  }
}

/** CU_RUNTIME_START_FAILED:文案固定为「电脑操控运行时启动失败：<原因>」。 */
export function runtimeStartError(reason, extra = {}) {
  return new CuRuntimeError('CU_RUNTIME_START_FAILED', `电脑操控运行时启动失败：${reason}`, { reason, ...extra });
}

/** CU_RUNTIME_LOCKED:带锁主 {pid, port, startedAt} 供 status.runtimeLock 与 409 文案使用。 */
export function runtimeLockedError(lock) {
  const pid = lock && lock.pid != null ? lock.pid : null;
  const message = pid !== null
    ? `电脑操控运行时被另一个 CC-GUI 实例（进程 ${pid}）占用。`
    : '电脑操控运行时被另一个 CC-GUI 实例占用（锁文件正在写入或损坏）。';
  return new CuRuntimeError('CU_RUNTIME_LOCKED', message, { lock: lock || null });
}

export function sleep(ms) {
  return new Promise((r) => setTimeout(r, Math.max(0, ms)));
}

/** 会话短号:SHA-256(完整 sessionId) 前 12 位十六进制。 */
export function shortSessionId(sessionId) {
  return createHash('sha256').update(String(sessionId)).digest('hex').slice(0, 12);
}

export function runtimeBaseName(shortId, suffix = null) {
  return suffix ? `${shortId}-${suffix}` : shortId;
}

/** 端点:macOS 为 <runtimeDir>/s/<base>.sock;Windows 为命名管道 \\.\pipe\ccgui-cu-<base>。 */
export function socketPathFor(runtimeDir, base, platform = process.platform) {
  return platform === 'win32' ? `${PIPE_PREFIX}${base}` : join(runtimeDir, RUNTIME_SUBDIR, `${base}.sock`);
}

/** 每个运行时的配套文件路径(Windows 无套接字文件,socketFile 为 null)。 */
export function runtimeFilePaths(runtimeDir, base, platform = process.platform) {
  const dir = join(runtimeDir, RUNTIME_SUBDIR);
  const socket = socketPathFor(runtimeDir, base, platform);
  return {
    base,
    dir,
    socket,
    socketFile: platform === 'win32' ? null : socket,
    pidPath: join(dir, `${base}.pid`),
    manifestPath: join(dir, `${base}.manifest.yaml`),
    policyPath: join(dir, `${base}.policy.yaml`),
  };
}

/** 检查端点路径长度;macOS/Unix 上 UTF-8 字节数须 <= 103(否则 serve 报 SUN_LEN)。 */
export function checkSocketPathLength(socketPath, platform = process.platform) {
  if (platform === 'win32') return { ok: true, bytes: Buffer.byteLength(socketPath, 'utf8'), max: null };
  const bytes = Buffer.byteLength(socketPath, 'utf8');
  return { ok: bytes <= MAX_UNIX_SOCKET_BYTES, bytes, max: MAX_UNIX_SOCKET_BYTES };
}

export function ensureDirMode(dir, mode = 0o700) {
  // r250 安全修复:目录与父目录须是真实目录(非符号链接)、属主本人,权限收紧到 mode(见 cu-common.ensureSafeDir)。
  ensureSafeDir(dir, mode);
}

function removeFileIfExists(file) {
  if (!file) return false;
  try { unlinkSync(file); return true; } catch (e) { if (e && e.code === 'ENOENT') return false; throw e; }
}

/** 写 0600 文件(同目录临时文件 + rename 原子替换);用于 manifest/policy/pid。 */
export function writeModeFile(target, text, mode = 0o600) {
  ensureDirMode(join(target, '..'));
  const tmp = `${target}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`;
  try {
    writeFileSync(tmp, text, { mode });
    try { chmodSync(tmp, mode); } catch { /* 平台不支持 */ }
    renameSync(tmp, target);
  } catch (e) {
    try { unlinkSync(tmp); } catch { /* 未创建 */ }
    throw e;
  }
}

function writeJsonModeFile(target, value, mode = 0o600) {
  writeModeFile(target, `${JSON.stringify(value, null, 2)}\n`, mode);
}

// ── 进程探测默认实现(单测可整体注入) ────────────────────────────────────

const execFileAsync = promisify(execFile);
const MAX_VALID_PID = 0xFFFFFFFF;
const PS_MAX_BUFFER = 1024 * 1024;
const START_TIME_CACHE_TTL_MS = 5000;
const START_TIME_CACHE_MAX = 256;

const startTimeCache = new Map(); // `${platform}:${pid}` → { expiresAt, value }
const startTimeInFlight = new Map(); // `${platform}:${pid}` → Promise<number | null>
let startTimeCacheEpoch = 0;

/** 测试隔离:清空异步进程启动时间缓存与单飞表。 */
export function clearProcessStartTimeCacheForTests() {
  startTimeCacheEpoch += 1;
  startTimeCache.clear();
  startTimeInFlight.clear();
}

function extractExecStdout(res) {
  if (typeof res === 'string') return res;
  if (res && typeof res.stdout === 'string') return res.stdout;
  return '';
}

function buildWinStartTimeScript(n) {
  return `[Console]::OutputEncoding=New-Object System.Text.UTF8Encoding($false); $t=$null; try { $t=(Get-Process -Id ${n} -ErrorAction Stop).StartTime } catch {}; if(-not $t){ try { $p=Get-CimInstance Win32_Process -Filter 'ProcessId=${n}' -ErrorAction Stop; if($p -and $p.CreationDate){ $t=$p.CreationDate } } catch {} }; if($t){ [DateTimeOffset]::new($t).ToUnixTimeMilliseconds() }`;
}

function parseWinStartTimeOutput(raw) {
  const out = String(raw ?? '').replace(/^\uFEFF/, '').trim();
  if (!/^\d+$/.test(out)) return null;
  const ms = Number(out);
  return Number.isSafeInteger(ms) && ms > 0 ? ms : null;
}

/** 严格 PID 解析:仅接受 [1, 0xFFFFFFFF] 安全整数或无前导零纯数字串,拒绝布尔/小数/空白/注入字符。 */
export function parseValidPid(pid) {
  if (typeof pid === 'number') {
    return Number.isSafeInteger(pid) && pid >= 1 && pid <= MAX_VALID_PID ? pid : null;
  }
  if (typeof pid === 'string') {
    if (!/^[1-9]\d*$/.test(pid)) return null;
    const n = Number(pid);
    return Number.isSafeInteger(n) && n >= 1 && n <= MAX_VALID_PID ? n : null;
  }
  return null;
}

export function defaultIsProcessAlive(pid) {
  const n = parseValidPid(pid);
  if (n === null) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (e) {
    return Boolean(e && e.code === 'EPERM');
  }
}

/** 取进程启动时刻(毫秒时间戳);取不到返回 null(此时只靠存活判断)。同步返回。 */
export function defaultGetProcessStartTime(
  pid,
  { platform = process.platform, execFileSync: run = execFileSync, timeoutMs, env = process.env } = {},
) {
  const n = parseValidPid(pid);
  if (n === null) return null;
  const timeout = typeof timeoutMs === 'number' && timeoutMs > 0
    ? timeoutMs
    : (platform === 'win32' ? 3000 : 1500);
  if (platform === 'win32') {
    try {
      const raw = run(
        powershellExePath(env),
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', buildWinStartTimeScript(n)],
        {
          encoding: 'utf8',
          timeout,
          stdio: ['ignore', 'pipe', 'ignore'],
          windowsHide: true,
          maxBuffer: PS_MAX_BUFFER,
        },
      );
      return parseWinStartTimeOutput(raw);
    } catch {
      return null;
    }
  }
  try {
    const out = String(run('ps', ['-o', 'lstart=', '-p', String(n)], {
      encoding: 'utf8', timeout, stdio: ['ignore', 'pipe', 'ignore'],
    }) ?? '').trim();
    if (!out) return null;
    const ms = Date.parse(out);
    return Number.isFinite(ms) ? ms : null;
  } catch {
    return null;
  }
}

/** 异步取进程启动时刻(毫秒时间戳,5s TTL + 单飞缓存,避免 HTTP 热路径同步阻塞事件循环)。 */
export async function defaultGetProcessStartTimeAsync(
  pid,
  {
    platform = process.platform,
    execFile: run = execFileAsync,
    timeoutMs,
    env = process.env,
    noCache = false,
    now = () => Date.now(),
  } = {},
) {
  const n = parseValidPid(pid);
  if (n === null) return null;
  const timeout = typeof timeoutMs === 'number' && timeoutMs > 0
    ? timeoutMs
    : (platform === 'win32' ? 3000 : 1500);

  const fetchOnce = async () => {
    if (platform === 'win32') {
      try {
        const res = await run(
          powershellExePath(env),
          ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', buildWinStartTimeScript(n)],
          {
            encoding: 'utf8',
            timeout,
            windowsHide: true,
            maxBuffer: PS_MAX_BUFFER,
          },
        );
        return parseWinStartTimeOutput(extractExecStdout(res));
      } catch {
        return null;
      }
    }
    try {
      const res = await run('ps', ['-o', 'lstart=', '-p', String(n)], {
        encoding: 'utf8',
        timeout,
        maxBuffer: PS_MAX_BUFFER,
      });
      const out = extractExecStdout(res).trim();
      if (!out) return null;
      const ms = Date.parse(out);
      return Number.isFinite(ms) ? ms : null;
    } catch {
      return null;
    }
  };

  if (noCache) return fetchOnce();

  const key = `${platform}:${n}`;
  const nowMs = now();
  const cached = startTimeCache.get(key);
  if (cached && cached.expiresAt > nowMs) return cached.value;

  const inflight = startTimeInFlight.get(key);
  if (inflight) return inflight;

  const startEpoch = startTimeCacheEpoch;
  const currentPromise = (async () => {
    const val = await fetchOnce();
    if (val !== null && startEpoch === startTimeCacheEpoch) {
      if (startTimeCache.size >= START_TIME_CACHE_MAX) {
        const oldest = startTimeCache.keys().next().value;
        if (oldest !== undefined) startTimeCache.delete(oldest);
      }
      startTimeCache.set(key, { expiresAt: now() + START_TIME_CACHE_TTL_MS, value: val });
    }
    return val;
  })();

  startTimeInFlight.set(key, currentPromise);
  try {
    return await currentPromise;
  } finally {
    if (startTimeInFlight.get(key) === currentPromise) {
      startTimeInFlight.delete(key);
    }
  }
}

/** 取进程可执行文件路径(异步);取不到返回 null(cleanupStale 此时不杀,宁可不杀)。 */
export async function defaultGetProcessExe(
  pid,
  { platform = process.platform, execFile: run = execFileAsync, readlink = readlinkSync, timeoutMs, env = process.env } = {},
) {
  const n = parseValidPid(pid);
  if (n === null) return null;
  const timeout = typeof timeoutMs === 'number' && timeoutMs > 0
    ? timeoutMs
    : (platform === 'win32' ? 3000 : 1500);
  if (platform === 'linux') {
    try {
      return readlink(`/proc/${n}/exe`);
    } catch {
      return null;
    }
  }
  if (platform === 'darwin') {
    try {
      const res = await run('ps', ['-ww', '-o', 'comm=', '-p', String(n)], {
        encoding: 'utf8', timeout, maxBuffer: PS_MAX_BUFFER,
      });
      const out = extractExecStdout(res).trim();
      return out || null;
    } catch {
      return null;
    }
  }
  if (platform === 'win32') {
    const script = `[Console]::OutputEncoding=New-Object System.Text.UTF8Encoding($false); $e=$null; try { $e=(Get-Process -Id ${n} -ErrorAction Stop).Path } catch {}; if(-not $e){ try { $p=Get-CimInstance Win32_Process -Filter 'ProcessId=${n}' -ErrorAction Stop; if($p -and $p.ExecutablePath){ $e=$p.ExecutablePath } } catch {} }; if($e){ [Console]::Write($e) }`;
    try {
      const res = await run(
        powershellExePath(env),
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
        {
          encoding: 'utf8',
          timeout,
          windowsHide: true,
          maxBuffer: PS_MAX_BUFFER,
        },
      );
      let out = extractExecStdout(res).replace(/^\uFEFF/, '').trim();
      if (!out || /[\r\n\0\p{Cc}]/u.test(out)) return null;
      if (/^\\\\\?\\[A-Za-z]:[\\/]/.test(out)) out = out.slice(4);
      if (!/^[A-Za-z]:[\\/]/.test(out)) return null;
      return out;
    } catch {
      return null;
    }
  }
  return null;
}

export function defaultKillProcess(
  pid,
  signal,
  {
    platform = process.platform,
    execFileSync: run = execFileSync,
    kill = (p, s) => process.kill(p, s),
    timeoutMs = 3000,
    env = process.env,
    selfPid = process.pid,
    logger = console.warn,
  } = {},
) {
  const n = parseValidPid(pid);
  if (n === null) {
    throw Object.assign(new Error(`Invalid pid: ${String(pid)}`), { code: 'EINVAL' });
  }
  if (signal !== 0 && n === selfPid) {
    throw Object.assign(new Error(`Refusing to kill self pid: ${n}`), { code: 'EINVAL' });
  }
  if (platform !== 'win32') {
    kill(n, signal);
    return;
  }
  if (signal === 0) {
    kill(n, 0);
    return;
  }
  const timeout = typeof timeoutMs === 'number' && timeoutMs > 0 ? timeoutMs : 3000;
  try {
    run(taskkillExePath(env), ['/PID', String(n), '/T', '/F'], {
      stdio: 'ignore',
      windowsHide: true,
      timeout,
    });
    return;
  } catch (tkErr) {
    // 不依赖本地化文本:通过 kill(n, 0) 的 errno 区分进程已退出 / 无权限 / 仍存活(异常原样上抛)。
    kill(n, 0);
    emitLog(
      logger,
      'warn',
      `[cu-runtime] taskkill failed pid=${n}, fallback to process.kill: ${tkErr && tkErr.message ? tkErr.message : tkErr}`,
    );
    kill(n, signal || 'SIGKILL');
  }
}

/** 连通性探测:unix 套接字与 Windows 命名管道都用 net.connect(path)。 */
export function defaultProbeReady(socketPath, { platform = process.platform, timeoutMs = 300 } = {}) {
  return new Promise((resolvePromise) => {
    let settled = false;
    const sock = platform === 'win32' ? connect(socketPath) : connect({ path: socketPath });
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { sock.destroy(); } catch { /* 已关闭 */ }
      resolvePromise(ok);
    };
    const timer = setTimeout(() => finish(false), Math.max(1, timeoutMs));
    if (timer.unref) timer.unref();
    sock.once('connect', () => finish(true));
    sock.once('error', () => finish(false));
  });
}

function sameExecutable(a, b, platformName) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  if (platformName === 'win32') {
    const na = normalizeAppId(a, 'win32');
    const nb = normalizeAppId(b, 'win32');
    if (!/^[a-z]:\\/.test(na) || !/^[a-z]:\\/.test(nb)) return false;
    if (na === nb) return true;
    return normalizeAppId(pathWin32.normalize(na), 'win32') === normalizeAppId(pathWin32.normalize(nb), 'win32');
  }
  const norm = (p) => p.trim();
  if (norm(a) === norm(b)) return true;
  try { return norm(resolvePath(a)) === norm(resolvePath(b)); } catch { return false; }
}

// ── 单实例目录锁(cu-runtime/lock) ────────────────────────────────────────

// 本进程内已持有的锁(路径 → {lock})。用 Map 区分「本进程持有」与「pid 被复用成自己」。
const heldLocks = new Map();
let exitHookInstalled = false;

function installExitHook() {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.once('exit', () => {
    for (const [lockPath, entry] of heldLocks) {
      try {
        const raw = JSON.parse(readFileSync(lockPath, 'utf8'));
        if (raw && raw.pid === entry.lock.pid && raw.startedAt === entry.lock.startedAt) unlinkSync(lockPath);
      } catch { /* 已不存在或不可读 */ }
    }
    heldLocks.clear();
  });
}

export function lockPathFor(runtimeDir) {
  return join(runtimeDir, LOCK_FILE_NAME);
}

/** 读并规范化锁文件:缺失 none;损坏 corrupt;有效返回 {pid, port, startedAt}。 */
export function readLockFile(runtimeDir) {
  let text;
  try {
    text = readFileSync(lockPathFor(runtimeDir), 'utf8');
  } catch (e) {
    if (e && e.code === 'ENOENT') return { exists: false, valid: false, lock: null };
    return { exists: true, valid: false, lock: null, unreadable: true };
  }
  let parsed;
  try { parsed = JSON.parse(text); } catch { return { exists: true, valid: false, lock: null }; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { exists: true, valid: false, lock: null };
  const pid = Number(parsed.pid);
  if (!Number.isInteger(pid) || pid <= 0) return { exists: true, valid: false, lock: null };
  if (typeof parsed.startedAt !== 'string' || !parsed.startedAt) return { exists: true, valid: false, lock: null };
  const port = parsed.port === null || parsed.port === undefined ? null : Number(parsed.port);
  return {
    exists: true,
    valid: true,
    lock: { pid, port: Number.isFinite(port) ? port : null, startedAt: parsed.startedAt },
  };
}

/**
 * 判断锁主是否存活。
 * 判据:
 *   - 本模块记录为当前进程持有 → 'own';
 *   - lock.pid === 当前进程但不在持有表 → pid 被复用成自己(旧锁)→ 'stale';
 *   - 进程不存在 → 'stale';
 *   - 进程启动时间晚于锁创建时间 + 容差 → pid 复用 → 'stale';
 *   - 其余 → 'alive'。
 */
export function evaluateLockOwner(lock, {
  selfPid = process.pid,
  ownPid = undefined,
  lockPath = null,
  isAlive = defaultIsProcessAlive,
  getStartTime = defaultGetProcessStartTime,
  startTimeToleranceMs = START_TIME_TOLERANCE_MS,
} = {}) {
  if (!lock) return 'stale';
  const own = ownPid === undefined ? selfPid : Number(ownPid);
  if (lockPath && heldLocks.has(lockPath) && lock.pid === own) {
    const held = heldLocks.get(lockPath);
    if (held.lock.pid === lock.pid && held.lock.startedAt === lock.startedAt) return 'own';
  }
  if (lock.pid === selfPid) return 'stale';
  if (!isAlive(lock.pid)) return 'stale';
  let startTime = null;
  try { startTime = getStartTime(lock.pid); } catch { startTime = null; }
  const startedMs = Date.parse(lock.startedAt);
  if (Number.isFinite(startTime) && Number.isFinite(startedMs)
    && startTime > startedMs + Math.max(0, startTimeToleranceMs)) {
    return 'stale'; // 进程在锁文件写出之后才启动:原锁主已死,pid 被复用
  }
  return 'alive';
}

/** 只读查看锁状态:{status:'none'|'own'|'other-alive'|'stale'|'corrupt', lock, lockPath}。 */
export function inspectDirLock(runtimeDir, options = {}) {
  const lockPath = lockPathFor(runtimeDir);
  const read = readLockFile(runtimeDir);
  if (!read.exists) return { status: 'none', lock: null, lockPath };
  if (!read.valid) return { status: 'corrupt', lock: null, lockPath };
  const owner = evaluateLockOwner(read.lock, { ...options, lockPath });
  if (owner === 'own') return { status: 'own', lock: read.lock, lockPath };
  if (owner === 'alive') return { status: 'other-alive', lock: read.lock, lockPath };
  return { status: 'stale', lock: read.lock, lockPath };
}

/** 异步判定锁主存活状态(避免 Windows 热路径同步 PowerShell 阻塞事件循环)。 */
export async function evaluateLockOwnerAsync(lock, {
  selfPid = process.pid,
  ownPid = undefined,
  lockPath = null,
  isAlive = defaultIsProcessAlive,
  getStartTime = defaultGetProcessStartTimeAsync,
  startTimeToleranceMs = START_TIME_TOLERANCE_MS,
} = {}) {
  if (!lock) return 'stale';
  const own = ownPid === undefined ? selfPid : Number(ownPid);
  if (lockPath && heldLocks.has(lockPath) && lock.pid === own) {
    const held = heldLocks.get(lockPath);
    if (held.lock.pid === lock.pid && held.lock.startedAt === lock.startedAt) return 'own';
  }
  if (lock.pid === selfPid) return 'stale';
  if (!isAlive(lock.pid)) return 'stale';
  let startTime = null;
  try { startTime = await getStartTime(lock.pid); } catch { startTime = null; }
  const startedMs = Date.parse(lock.startedAt);
  if (Number.isFinite(startTime) && Number.isFinite(startedMs)
    && startTime > startedMs + Math.max(0, startTimeToleranceMs)) {
    return 'stale';
  }
  return 'alive';
}

/** 异步只读查看锁状态:{status:'none'|'own'|'other-alive'|'stale'|'corrupt', lock, lockPath}。 */
export async function inspectDirLockAsync(runtimeDir, options = {}) {
  const lockPath = lockPathFor(runtimeDir);
  const read = readLockFile(runtimeDir);
  if (!read.exists) return { status: 'none', lock: null, lockPath };
  if (!read.valid) return { status: 'corrupt', lock: null, lockPath };
  const owner = await evaluateLockOwnerAsync(read.lock, { ...options, lockPath });
  if (owner === 'own') return { status: 'own', lock: read.lock, lockPath };
  if (owner === 'alive') return { status: 'other-alive', lock: read.lock, lockPath };
  return { status: 'stale', lock: read.lock, lockPath };
}

/**
 * 获取单实例目录锁(O_EXCL 原子创建,目录 0700,文件 0600)。
 * 返回 {acquired:true, alreadyHeld, lock, release} 或 {acquired:false, locked:true, lock}。
 * 陈旧锁(锁主已死/pid 复用/损坏)会被清理后重试;被存活后端占有时不接管。
 */
// 损坏锁(无法解析)的延迟删除参数:只有 mtime 年龄达到阈值才删除;年龄不足时以 CORRUPT_LOCK_WAIT_MS
// 为步长等待重读,总等待不超过阈值,仍不足且未变成有效锁则按被占用返回(不删除)。
export const CORRUPT_LOCK_MIN_AGE_MS = 2000;
const CORRUPT_LOCK_WAIT_MS = 50;
const LINK_UNSUPPORTED_CODES = new Set(['EPERM', 'ENOSYS', 'EXDEV', 'ENOTSUP', 'EOPNOTSUPP']);

function defaultLockSleep(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch { /* 不支持同步等待时跳过(极端环境) */ }
}

/**
 * 获取单实例目录锁(目录 0700,文件 0600)。
 * 原子发布:先在同目录写临时文件(JSON+换行、fsync、chmod 0600),再 linkSync 到 lock;
 * linkSync 不可用的文件系统回退为 openSync('wx') 直接写。EEXIST 时读完整锁判断 own/alive/stale;
 * 无法解析的损坏锁不立即删除:年龄不足先等重读(总等待不超过约 2000ms),仍不足且未有效按占用返回。
 * 返回 {acquired:true, alreadyHeld, lock, release} 或 {acquired:false, locked:true, lock}。
 */
export function acquireDirLock({
  runtimeDir = RUNTIME_DIR,
  pid = process.pid,
  port = null,
  startedAt = new Date().toISOString(),
  isAlive = defaultIsProcessAlive,
  getStartTime = defaultGetProcessStartTime,
  selfPid = process.pid,
  startTimeToleranceMs = START_TIME_TOLERANCE_MS,
  now = () => Date.now(),
  sleep = defaultLockSleep,
} = {}) {
  ensureDirMode(runtimeDir, 0o700);
  const lockPath = lockPathFor(runtimeDir);
  const lock = { pid: Number(pid), port: port === undefined || port === null ? null : Number(port), startedAt };
  const text = `${JSON.stringify(lock)}\n`;
  const evalOpts = { selfPid, ownPid: lock.pid, isAlive, getStartTime, startTimeToleranceMs, lockPath };
  let lastLock = null;

  const publishAtomic = () => {
    const tmp = `${lockPath}.${pid}.${randomBytes(6).toString('hex')}.tmp`;
    let linked = false;
    let linkError = null;
    try {
      const fd = openSync(tmp, 'wx', 0o600);
      try {
        writeSync(fd, text);
        try { fsyncSync(fd); } catch { /* 不支持 fsync 的文件系统 */ }
      } finally {
        try { closeSync(fd); } catch { /* ignore */ }
      }
      try { chmodSync(tmp, 0o600); } catch { /* Windows */ }
      try {
        linkSync(tmp, lockPath);
        linked = true;
      } catch (e) {
        if (e && LINK_UNSUPPORTED_CODES.has(e.code)) {
          // 不支持硬链接的文件系统:回退旧的 O_EXCL 直接创建(旧路径竞态仅存于此类文件系统)。
          let fd2 = null;
          try {
            fd2 = openSync(lockPath, 'wx', 0o600);
            try {
              writeSync(fd2, text);
              try { fsyncSync(fd2); } catch { /* 同前 */ }
            } catch (e2) {
              try { closeSync(fd2); } catch { /* ignore */ }
              try { unlinkSync(lockPath); } catch { /* ignore */ }
              throw new CuRuntimeError('CU_WRITE_FAILED', `写运行时锁失败：${e2 && e2.message ? e2.message : e2}`, { cause: e2 });
            }
            try { closeSync(fd2); } catch { /* ignore */ }
            try { chmodSync(lockPath, 0o600); } catch { /* Windows */ }
            linked = true;
          } catch (e2) {
            if (e2 instanceof CuRuntimeError) throw e2;
            if (e2 && e2.code === 'EEXIST') linkError = e2;
            else throw new CuRuntimeError('CU_WRITE_FAILED', `写运行时锁失败：${e2 && e2.message ? e2.message : e2}`, { cause: e2 });
          }
        } else {
          linkError = e;
        }
      }
    } catch (e) {
      if (e instanceof CuRuntimeError) throw e;
      throw new CuRuntimeError('CU_WRITE_FAILED', `写运行时锁失败：${e && e.message ? e.message : e}`, { cause: e });
    } finally {
      try { unlinkSync(tmp); } catch { /* 已清理或未创建 */ }
    }
    return { linked, linkError };
  };

  for (let attempt = 0; attempt < 5; attempt += 1) {
    const { linked, linkError } = publishAtomic();
    if (linked) {
      heldLocks.set(lockPath, { lock, runtimeDir });
      installExitHook();
      const release = () => releaseDirLock(runtimeDir, lock);
      return { acquired: true, alreadyHeld: false, lock, release };
    }
    if (!linkError || linkError.code !== 'EEXIST') {
      const e = linkError;
      throw new CuRuntimeError('CU_WRITE_FAILED', `写运行时锁失败：${e && e.message ? e.message : e}`, { cause: e });
    }
    const current = readLockFile(runtimeDir);
    if (!current.exists) continue; // 刚好被删,重试
    if (!current.valid) {
      // 损坏锁(无法解析):只有 mtime 年龄 ≥ CORRUPT_LOCK_MIN_AGE_MS 才可删除;年龄不足时等待后重读,
      // 总等待不超过约 CORRUPT_LOCK_MIN_AGE_MS,仍不足且未变成有效锁 → 按被占用返回,绝不无条件删除
      // (否则可能删掉另一个后端刚创建、正在写入的锁)。注入的 now/sleep 语义保持不变。
      let cleared = false;
      let becameValid = false;
      let waited = 0;
      for (;;) {
        let mtimeMs = null;
        try {
          mtimeMs = statSync(lockPath).mtimeMs;
        } catch (e) {
          if (e && e.code === 'ENOENT') { cleared = true; break; }
          mtimeMs = null;
        }
        if (mtimeMs === null) break; // 查不到 mtime:无法证明年龄足够,按占用处理
        const age = now() - mtimeMs;
        if (age >= CORRUPT_LOCK_MIN_AGE_MS) {
          try { unlinkSync(lockPath); } catch (e) { if (!e || e.code !== 'ENOENT') throw e; }
          cleared = true;
          break;
        }
        const remaining = CORRUPT_LOCK_MIN_AGE_MS - waited;
        if (remaining <= 0) break;
        const step = Math.min(CORRUPT_LOCK_WAIT_MS, remaining);
        sleep(step);
        waited += step;
        const reread = readLockFile(runtimeDir);
        if (!reread.exists) { cleared = true; break; }
        if (reread.valid) { becameValid = true; break; } // 已写成有效锁:下一轮按有效锁处理
      }
      if (cleared || becameValid) continue;
      return { acquired: false, locked: true, lock: null };
    }
    const owner = evaluateLockOwner(current.lock, evalOpts);
    if (owner === 'own') {
      const held = heldLocks.get(lockPath);
      const owned = held ? held.lock : current.lock;
      return {
        acquired: true,
        alreadyHeld: true,
        lock: owned,
        release: () => releaseDirLock(runtimeDir, owned),
      };
    }
    if (owner === 'alive') {
      lastLock = current.lock;
      return { acquired: false, locked: true, lock: current.lock };
    }
    // 陈旧锁:删除后重试
    try { unlinkSync(lockPath); } catch (e2) { if (!e2 || e2.code !== 'ENOENT') throw e2; }
    continue;
  }
  if (lastLock) return { acquired: false, locked: true, lock: lastLock };
  throw new CuRuntimeError('CU_WRITE_FAILED', '写运行时锁失败：多次重试仍被占用。');
}

/** 释放锁:仅当锁文件仍是本次持有的 pid+startedAt 时删除;重复调用安全。 */
export function releaseDirLock(runtimeDir, lock = null) {
  const lockPath = lockPathFor(runtimeDir);
  const held = heldLocks.get(lockPath);
  const target = lock || (held ? held.lock : null);
  heldLocks.delete(lockPath);
  if (!target) return false;
  const current = readLockFile(runtimeDir);
  if (!current.exists || !current.valid) return false;
  if (current.lock.pid !== target.pid || current.lock.startedAt !== target.startedAt) return false;
  try { unlinkSync(lockPath); return true; } catch { return false; }
}

// ── 运行时管理器 ─────────────────────────────────────────────────────────

function normalizeDriver(driver) {
  if (!driver) return null;
  if (typeof driver === 'string') return { path: driver, source: 'override', invalidReason: null };
  if (typeof driver === 'object') return { ...driver };
  return null;
}

function defaultReconnect() { return Promise.resolve(); }

export class CuRuntimeManager {
  /**
   * options:
   *   runtimeDir                   默认 cu-grants 的 RUNTIME_DIR(~/.claude-gui/cu-runtime)
   *   platform                     默认 process.platform
   *   driver                       驱动对象(见 cu-driver.resolveDriver)或路径字符串;也可后调 setDriver
   *   getGrantsForSession(id)      返回 {grants, sessionApps?, sessionClipboard?, sessionBrowserProfile?}
   *                                或直接返回 grants 对象
   *   logger                       日志钩子(行字符串),默认 console.log
   *   port                         写进 lock 的后端端口;backendPid/backendStartedAt 写入 .pid
   *   debounceMs=100 killTimeoutMs=3000 readyTimeoutMs=5000 readyPollMs=20 exitPollMs=15
   *   spawnProcess / probeReady / isProcessAlive / getProcessStartTime / getProcessExe / killProcess
   *   hostBundleId / infoPlistPath / execPath(传给 buildServeEnv)
   *   comparePermissions(prev,next) 默认比较 accessibility 与 screenRecording
   *   recheckChanged()             可选;restartAll({reason:'recheck'}) 时由调用方给结论
   *   randomHex(n) / now()
   */
  constructor(options = {}) {
    this.runtimeDir = options.runtimeDir || RUNTIME_DIR;
    this.platform = options.platform || process.platform;
    this.driver = normalizeDriver(options.driver);
    this.getGrantsForSession = typeof options.getGrantsForSession === 'function'
      ? options.getGrantsForSession : (() => ({ grants: null }));
    this.listInstalledApps = typeof options.listInstalledApps === 'function'
      ? options.listInstalledApps : (() => listInstalledAppsAsync({ platform: this.platform }));
    this.logger = typeof options.logger === 'function' ? options.logger : (line) => console.log(line);
    this.debounceMs = options.debounceMs ?? DEFAULT_DEBOUNCE_MS;
    this.killTimeoutMs = options.killTimeoutMs ?? DEFAULT_KILL_TIMEOUT_MS;
    this.readyTimeoutMs = options.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS;
    this.readyPollMs = options.readyPollMs ?? DEFAULT_READY_POLL_MS;
    this.scanAppsTimeoutMs = options.scanAppsTimeoutMs ?? DEFAULT_SCAN_APPS_TIMEOUT_MS;
    this.exitPollMs = options.exitPollMs ?? 15;
    this.probeTimeoutMs = options.probeTimeoutMs ?? 300;
    this.backendPid = options.backendPid ?? process.pid;
    this.backendStartedAt = options.backendStartedAt || new Date(options.now ? options.now() : Date.now()).toISOString();
    this.port = options.port ?? null;
    this.hostBundleId = options.hostBundleId || null;
    this.infoPlistPath = options.infoPlistPath || null;
    this.execPath = options.execPath || process.execPath;
    this.spawnProcess = options.spawnProcess || spawn;
    this.probeReady = options.probeReady
      || ((socketPath) => defaultProbeReady(socketPath, { platform: this.platform, timeoutMs: this.probeTimeoutMs }));
    this.killProcess = options.killProcess || ((pid, signal) => defaultKillProcess(pid, signal, { platform: this.platform, logger: this.logger }));
    this.isAlive = options.isProcessAlive || (typeof options.killProcess === 'function'
      ? ((pid) => {
        const n = parseValidPid(pid);
        if (n === null) return false;
        try {
          this.killProcess(n, 0);
          return true;
        } catch (e) {
          return Boolean(e && e.code === 'EPERM');
        }
      })
      : defaultIsProcessAlive);
    this.getStartTime = options.getProcessStartTime || ((pid) => defaultGetProcessStartTime(pid, { platform: this.platform }));
    this.getStartTimeAsync = typeof options.getProcessStartTimeAsync === 'function'
      ? options.getProcessStartTimeAsync
      : (typeof options.getProcessStartTime === 'function'
        ? (async (pid) => options.getProcessStartTime(pid))
        : ((pid) => defaultGetProcessStartTimeAsync(pid, { platform: this.platform })));
    this.getProcessExe = options.getProcessExe || ((pid) => defaultGetProcessExe(pid, { platform: this.platform }));
    this.comparePermissions = typeof options.comparePermissions === 'function'
      ? options.comparePermissions
      : (a, b) => a.accessibility !== b.accessibility || a.screenRecording !== b.screenRecording;
    this.recheckChanged = typeof options.recheckChanged === 'function' ? options.recheckChanged : null;
    this.randomHex = typeof options.randomHex === 'function'
      ? options.randomHex : (n) => randomBytes(Math.ceil(n / 2)).toString('hex').slice(0, n);
    this.now = typeof options.now === 'function' ? options.now : () => Date.now();
    this.startTimeToleranceMs = options.startTimeToleranceMs ?? START_TIME_TOLERANCE_MS;

    this.sessions = new Map(); // sessionId → state
    this.lock = null;          // 本管理器持有的锁 {pid,port,startedAt}
    this._releaseLockFn = null;
    this.lockedByOther = null; // 被其他存活后端占用时的锁主信息
    this._globalTail = Promise.resolve();
    this._globalActive = false;
    this._unloading = false;
    this._lastPermissions = null;
    this._recheckChangedFlag = false;
  }

  setDriver(driver) {
    this.driver = normalizeDriver(driver);
  }

  _driverPath() {
    const d = this.driver;
    if (!d || !d.path) {
      throw new CuRuntimeError('CU_DRIVER_MISSING', '未找到电脑操控驱动（cua-driver）。');
    }
    if (d.invalidReason) {
      throw new CuRuntimeError('CU_DRIVER_INVALID', `电脑操控驱动无法使用：${d.invalidReason}`);
    }
    return d.path;
  }

  // ── 单实例锁 ──────────────────────────────────────────────────────────
  lockOptions() {
    return {
      runtimeDir: this.runtimeDir,
      pid: this.backendPid,
      port: this.port,
      startedAt: new Date(this.now()).toISOString(),
      isAlive: this.isAlive,
      getStartTime: this.getStartTime,
      selfPid: this.backendPid,
      startTimeToleranceMs: this.startTimeToleranceMs,
    };
  }

  inspectLock() {
    return inspectDirLock(this.runtimeDir, {
      isAlive: this.isAlive,
      getStartTime: this.getStartTime,
      selfPid: this.backendPid,
      startTimeToleranceMs: this.startTimeToleranceMs,
    });
  }

  async inspectLockAsync() {
    return inspectDirLockAsync(this.runtimeDir, {
      isAlive: this.isAlive,
      getStartTime: this.getStartTimeAsync,
      selfPid: this.backendPid,
      startTimeToleranceMs: this.startTimeToleranceMs,
    });
  }

  /**
   * 供状态接口:返回 {held, lockedByOther, lock}。
   * lockedByOther 仅在锁主是另一个存活后端时有值(与 status.runtimeLock 对应)。
   */
  lockStatus() {
    if (this.lock) return { held: true, lockedByOther: null, lock: this.lock };
    const info = this.inspectLock();
    if (info.status === 'other-alive') {
      this.lockedByOther = info.lock;
      return { held: false, lockedByOther: info.lock, lock: null };
    }
    if (info.status === 'own') {
      // 同进程内另一模块实例持有:视为已有锁(不接管也不释放)
      this.lockedByOther = null;
      return { held: true, lockedByOther: null, lock: info.lock, foreignOwn: true };
    }
    this.lockedByOther = null;
    return { held: false, lockedByOther: null, lock: null };
  }

  /** 异步状态接口(HTTP 热路径与 cleanupStale 首选,避免同步阻塞事件循环)。 */
  async lockStatusAsync() {
    if (this.lock) return { held: true, lockedByOther: null, lock: this.lock };
    const info = await this.inspectLockAsync();
    if (info.status === 'other-alive') {
      this.lockedByOther = info.lock;
      return { held: false, lockedByOther: info.lock, lock: null };
    }
    if (info.status === 'own') {
      this.lockedByOther = null;
      return { held: true, lockedByOther: null, lock: info.lock, foreignOwn: true };
    }
    this.lockedByOther = null;
    return { held: false, lockedByOther: null, lock: null };
  }

  /** 已被其他存活后端占用的锁主信息;未被占用返回 null。 */
  getLockOwner() {
    const st = this.lockStatus();
    return st.lockedByOther || null;
  }

  /** 取锁;被其他存活后端占用抛 CU_RUNTIME_LOCKED(带 lock)。 */
  async acquireLock() {
    if (this.lock) return this.lock;
    const res = acquireDirLock({ ...this.lockOptions(), startedAt: new Date(this.now()).toISOString() });
    if (!res.acquired) {
      this.lockedByOther = res.lock || null;
      throw runtimeLockedError(res.lock);
    }
    this.lock = res.lock;
    this._releaseLockFn = res.release;
    this.lockedByOther = null;
    return this.lock;
  }

  async ensureLock() {
    if (this.lock) return this.lock;
    return this.acquireLock();
  }

  /** 释放本后端持有的锁(后端退出时由调用方或 process exit 钩子触发)。 */
  releaseLock() {
    if (this._releaseLockFn) {
      try { this._releaseLockFn(); } catch { /* ignore */ }
    }
    this.lock = null;
    this._releaseLockFn = null;
  }

  // ── 会话状态与端点分配 ────────────────────────────────────────────────
  _createState(sessionId) {
    return {
      sessionId,
      shortId: shortSessionId(sessionId),
      base: null,
      socket: null,
      socketFile: null,
      pidPath: null,
      manifestPath: null,
      policyPath: null,
      child: null,
      pid: null,
      exited: false,
      startedAt: null,
      hasRuntime: false,
      restarts: 0,
      lastRestartReason: null,
      clients: new Set(),
      opChain: Promise.resolve(),
      timer: null,
      pending: null,
      active: null,
      activePromise: null,
      deferred: null,
      stopping: false,
    };
  }

  _readPidRecord(pidPath) {
    try {
      const parsed = JSON.parse(readFileSync(pidPath, 'utf8'));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
      return parsed;
    } catch {
      return null;
    }
  }

  _baseOccupiedByOther(base, sessionId) {
    for (const [id, st] of this.sessions) {
      if (id === sessionId || st.stopping) continue;
      if (st.base === base) return true;
    }
    const paths = runtimeFilePaths(this.runtimeDir, base, this.platform);
    const rec = this._readPidRecord(paths.pidPath);
    if (rec && typeof rec.sessionId === 'string' && rec.sessionId !== sessionId
      && Number.isInteger(Number(rec.pid)) && this.isAlive(Number(rec.pid))) {
      return true;
    }
    return false;
  }

  /** 分配运行时端点:短号被另一会话的存活运行时占用时追加 -<4 位随机十六进制>。 */
  _ensureEndpoint(state) {
    if (state.base) return;
    let base = state.shortId;
    if (this._baseOccupiedByOther(base, state.sessionId)) {
      let found = null;
      for (let i = 0; i < 8; i += 1) {
        const cand = runtimeBaseName(state.shortId, this.randomHex(4));
        if (!this._baseOccupiedByOther(cand, state.sessionId)) { found = cand; break; }
      }
      if (!found) {
        throw runtimeStartError(`无法分配运行时端点：短号 ${state.shortId} 的候选后缀均被占用`);
      }
      base = found;
    }
    const paths = runtimeFilePaths(this.runtimeDir, base, this.platform);
    const len = checkSocketPathLength(paths.socket, this.platform);
    if (!len.ok) {
      throw runtimeStartError(
        `套接字路径过长（${len.bytes} 字节，上限 ${len.max} 字节）：${paths.socket}`,
        { socketPath: paths.socket, bytes: len.bytes, maxBytes: len.max },
      );
    }
    Object.assign(state, paths);
  }

  _computePlan(sessionId, { allInstalledApps: injectedInstalled = null } = {}) {
    let raw;
    try {
      raw = this.getGrantsForSession(sessionId);
    } catch (e) {
      throw runtimeStartError(`读取授权失败：${e && e.message ? e.message : e}`, { cause: e });
    }
    let grantsInput = null;
    let sessionApps = [];
    let sessionClipboard = false;
    let sessionBrowserProfile = false;
    let allInstalledApps = Array.isArray(injectedInstalled) ? injectedInstalled : null;
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      const isWrapper = (raw.grants !== undefined && (raw.grants === null || typeof raw.grants === 'object'))
        || 'sessionApps' in raw || 'sessionClipboard' in raw || 'sessionBrowserProfile' in raw || 'allInstalledApps' in raw;
      if (isWrapper) {
        grantsInput = raw.grants && typeof raw.grants === 'object' ? raw.grants : null;
        sessionApps = Array.isArray(raw.sessionApps) ? raw.sessionApps : [];
        sessionClipboard = raw.sessionClipboard === true;
        sessionBrowserProfile = raw.sessionBrowserProfile === true;
        if (allInstalledApps === null && Array.isArray(raw.allInstalledApps)) allInstalledApps = raw.allInstalledApps;
      } else {
        grantsInput = raw;
      }
    }
    const eff = effectiveGrants(grantsInput, this.platform);
    const screenScope = screenScopeGranted(eff);
    const disableBrowserTools = disableBrowserToolsGranted(eff);
    const browserProfile = disableBrowserTools
      ? false
      : ((eff.browserProfile && eff.browserProfile.granted === true) || sessionBrowserProfile);
    const foreground = effectiveForeground(eff, this.now()).granted;
    const needsInstalledApps = allAppsGranted(eff) && allInstalledApps === null;
    const manifestYaml = generateManifestYaml({
      grants: eff,
      sessionApps,
      allInstalledApps: allInstalledApps || [],
      sessionClipboard,
      sessionBrowserProfile: disableBrowserTools ? false : sessionBrowserProfile,
      screenScope,
      disableBrowserTools,
      platformName: this.platform,
    });
    const policyYaml = generatePolicyYaml({ foreground, disableBrowserTools });
    return { manifestYaml, policyYaml, browserProfile, disableBrowserTools, foreground, screenScope, needsInstalledApps };
  }

  _removeRuntimeFiles(state) {
    for (const file of [state.socketFile, state.pidPath, state.manifestPath, state.policyPath]) {
      if (!file) continue;
      try { removeFileIfExists(file); } catch { /* 清理失败不掩盖原错误 */ }
    }
  }

  _withProcessLock(state, fn) {
    const run = state.opChain.then(fn, fn);
    state.opChain = run.then(() => {}, () => {});
    return run;
  }

  async _waitReady(state, getSpawnError, getExitInfo) {
    const deadline = Date.now() + this.readyTimeoutMs;
    let lastErr = null;
    for (;;) {
      const se = getSpawnError();
      if (se) return { ok: false, reason: `无法启动驱动进程：${se && se.message ? se.message : se}` };
      const ex = getExitInfo();
      if (ex) {
        return {
          ok: false,
          reason: `守护进程提前退出（退出码 ${ex.code == null ? 'null' : ex.code}${ex.signal ? `，信号 ${ex.signal}` : ''}）`,
        };
      }
      try {
        if (await this.probeReady(state.socket)) return { ok: true };
      } catch (e) {
        lastErr = e;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      await sleep(Math.min(this.readyPollMs, remaining));
    }
    const se = getSpawnError();
    if (se) return { ok: false, reason: `无法启动驱动进程：${se && se.message ? se.message : se}` };
    const ex = getExitInfo();
    if (ex) {
      return {
        ok: false,
        reason: `守护进程提前退出（退出码 ${ex.code == null ? 'null' : ex.code}${ex.signal ? `，信号 ${ex.signal}` : ''}）`,
      };
    }
    const suffix = lastErr && lastErr.message ? `（${lastErr.message}）` : '';
    return { ok: false, reason: `等待运行时套接字就绪超时（${this.readyTimeoutMs}ms）：${state.socket}${suffix}` };
  }

  _signal(pid, signal) {
    if (!pid) return;
    try {
      this.killProcess(Number(pid), signal);
    } catch (e) {
      if (!e || e.code !== 'ESRCH') {
        this.logger(`[cu-runtime] kill pid=${pid} signal=${signal} failed: ${e && e.message ? e.message : e}`);
      }
    }
  }

  _waitChildExit(child, pid, timeoutMs, state = null) {
    return new Promise((resolvePromise) => {
      let done = false;
      let timer = null;
      let poll = null;
      const finish = (ok) => {
        if (done) return;
        done = true;
        if (timer) clearTimeout(timer);
        if (poll) clearInterval(poll);
        try { child.removeListener('exit', onExit); } catch { /* ignore */ }
        resolvePromise(ok);
      };
      const onExit = () => finish(true);
      child.once('exit', onExit);
      if (state && state.exited) { finish(true); return; }
      // r394 审查修正：此处的 timer/poll 是下面 await Promise 的唯一解决来源，必须保持 ref；
      // unref 会让事件循环在等待期间提前耗尽，触发 Node 的 unsettled top-level await（exit 13）/ 永不 settle。
      timer = setTimeout(() => finish(false), Math.max(1, timeoutMs));
      poll = setInterval(() => {
        if (state && state.exited) finish(true);
        else if (pid && !this.isAlive(pid)) finish(true);
      }, Math.max(1, this.exitPollMs));
    });
  }

  async _killChild(child, state, { immediate = false } = {}) {
    const pid = child && child.pid;
    if (!child || !pid) return;
    if (!immediate) {
      this._signal(pid, 'SIGTERM');
      const exited = await this._waitChildExit(child, pid, this.killTimeoutMs, state);
      if (exited) return;
    }
    this._signal(pid, 'SIGKILL');
    await this._waitChildExit(child, pid, Math.min(500, Math.max(50, this.killTimeoutMs)), state);
    state.exited = true;
  }

  /** 停止进程(SIGTERM → killTimeoutMs → SIGKILL)并删除套接字/pid/清单/策略。 */
  async _stopProcessLocked(state) {
    const child = state.child;
    const pid = state.pid || (child && child.pid) || null;
    if (child && pid && !state.exited) {
      this._signal(pid, 'SIGTERM');
      const exited = await this._waitChildExit(child, pid, this.killTimeoutMs, state);
      if (!exited && this.isAlive(pid)) {
        this._signal(pid, 'SIGKILL');
        await this._waitChildExit(child, pid, Math.min(1000, Math.max(50, this.killTimeoutMs)), state);
      }
    } else if (!child && pid && this.isAlive(pid)) {
      // 只记录了 pid(如来自旧记录):同样先 SIGTERM 再 SIGKILL
      this._signal(pid, 'SIGTERM');
      const deadline = Date.now() + this.killTimeoutMs;
      while (Date.now() < deadline && this.isAlive(pid)) await sleep(this.exitPollMs);
      if (this.isAlive(pid)) this._signal(pid, 'SIGKILL');
    }
    this._removeRuntimeFiles(state);
    state.child = null;
    state.pid = null;
    state.exited = false;
    state.hasRuntime = false;
    state.startedAt = null;
  }

  /** 带超时兜底与告警日志的已安装应用异步扫描(allApps 开启时使用,绝不静默吞错或无限挂起)。 */
  async _scanInstalledAppsSafe() {
    const timeoutMs = Number.isFinite(this.scanAppsTimeoutMs) && this.scanAppsTimeoutMs > 0
      ? this.scanAppsTimeoutMs : DEFAULT_SCAN_APPS_TIMEOUT_MS;
    let timer = null;
    try {
      const scanPromise = Promise.resolve().then(() => this.listInstalledApps());
      const timeoutPromise = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`扫描已安装应用超时（${timeoutMs}ms）`)), timeoutMs);
        if (typeof timer.unref === 'function') timer.unref();
      });
      const res = await Promise.race([scanPromise, timeoutPromise]);
      return Array.isArray(res) ? res : [];
    } catch (e) {
      this.logger(`[cu-runtime] allApps listInstalledApps failed, degrading to []: ${e && e.message ? e.message : e}`);
      return [];
    } finally {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    }
  }

  /** 按最新授权生成清单/策略并派生守护进程(调用方须持有进程锁与目录锁)。 */
  async _startProcessLocked(state, { preScannedInstalledApps = null } = {}) {
    if (state.stopping || this._unloading) {
      throw runtimeStartError('会话运行时已停止。');
    }
    const driverPath = this._driverPath();
    await this.ensureLock();
    if (state.stopping || this._unloading) {
      throw runtimeStartError('会话运行时已停止。');
    }
    if (!state.base) this._ensureEndpoint(state);
    // 残留套接字与旧记录先删(E2/E4/E9:残留套接字会使 serve 拒绝启动)
    this._removeRuntimeFiles(state);
    let plan = this._computePlan(state.sessionId, { allInstalledApps: preScannedInstalledApps });
    if (plan.needsInstalledApps) {
      const scanned = await this._scanInstalledAppsSafe();
      if (state.stopping || this._unloading) {
        throw runtimeStartError('会话运行时已停止。');
      }
      plan = this._computePlan(state.sessionId, { allInstalledApps: scanned });
    }
    try {
      ensureDirMode(this.runtimeDir, 0o700);
      ensureDirMode(join(this.runtimeDir, RUNTIME_SUBDIR), 0o700);
      writeModeFile(state.manifestPath, plan.manifestYaml, 0o600);
      writeModeFile(state.policyPath, plan.policyYaml, 0o600);
    } catch (e) {
      this._removeRuntimeFiles(state);
      throw runtimeStartError(`写清单/策略文件失败：${e && e.message ? e.message : e}`, { cause: e });
    }
    const args = [
      'serve', '--embedded', '--socket', state.socket,
      '--no-permissions-gate', '--permission-mode', 'standard',
      '--capability-manifest', state.manifestPath, '--approve-capability-manifest',
    ];
    if (plan.browserProfile === true) args.push('--grant', 'existing-profile');
    const env = buildServeEnv({
      policyFile: state.policyPath,
      hostBundleId: this.hostBundleId,
      infoPlistPath: this.infoPlistPath,
      base: process.env,
      platform: this.platform,
      execPath: this.execPath,
    });
    let child;
    try {
      child = this.spawnProcess(driverPath, args, { detached: true, stdio: 'ignore', env, windowsHide: true });
    } catch (e) {
      this._removeRuntimeFiles(state);
      throw runtimeStartError(`无法启动驱动进程：${e && e.message ? e.message : e}`, { cause: e });
    }
    let spawnError = null;
    let exitInfo = null;
    child.on('error', (e) => { spawnError = e; });
    child.once('exit', (code, signal) => {
      exitInfo = { code, signal };
      state.exited = true;
    });
    if (typeof child.unref === 'function') child.unref();
    const ready = await this._waitReady(state, () => spawnError, () => exitInfo);
    if (!ready.ok || !child.pid) {
      await this._killChild(child, state, { immediate: true });
      this._removeRuntimeFiles(state);
      state.child = null;
      state.pid = null;
      state.exited = false;
      state.hasRuntime = false;
      state.startedAt = null;
      throw runtimeStartError(ready.ok ? '驱动进程没有进程号' : ready.reason);
    }
    state.child = child;
    state.pid = child.pid;
    state.exited = false;
    state.hasRuntime = true;
    state.startedAt = new Date(this.now()).toISOString();
    const record = {
      pid: child.pid,
      exe: driverPath,
      startedAt: state.startedAt,
      sessionId: state.sessionId,
      backendPid: this.backendPid,
      backendStartedAt: this.backendStartedAt,
    };
    try {
      writeJsonModeFile(state.pidPath, record, 0o600);
    } catch (e) {
      await this._killChild(child, state, { immediate: true });
      this._removeRuntimeFiles(state);
      state.child = null;
      state.pid = null;
      state.exited = false;
      state.hasRuntime = false;
      state.startedAt = null;
      throw runtimeStartError(`写 pid 文件失败：${e && e.message ? e.message : e}`, { cause: e });
    }
    return this._describe(state);
  }

  _describe(state) {
    return {
      sessionId: state.sessionId,
      pid: state.pid,
      socket: state.socket,
      manifestPath: state.manifestPath,
      policyPath: state.policyPath,
      startedAt: state.startedAt,
      restarts: state.restarts,
      lastRestartReason: state.lastRestartReason,
      shortId: state.shortId,
      pidPath: state.pidPath,
    };
  }

  /**
   * 为会话起运行时(幂等;同一会话多个命令行进程共用一个运行时)。
   * 被其他后端占用锁时抛 CU_RUNTIME_LOCKED;启动失败抛 CU_RUNTIME_START_FAILED 并清理半成品。
   */
  async ensureRuntime(sessionId) {
    if (this._unloading) throw runtimeStartError('电脑操控正在卸载。');
    await this.ensureLock();
    let state = this.sessions.get(sessionId);
    if (!state) {
      state = this._createState(sessionId);
      this.sessions.set(sessionId, state);
    }
    if (state.hasRuntime && state.pid && !state.exited) return this._describe(state);
    try {
      return await this._withProcessLock(state, async () => {
        if (state.stopping) throw runtimeStartError('会话运行时已停止。');
        if (state.hasRuntime && state.pid && !state.exited) return this._describe(state);
        return this._startProcessLocked(state);
      });
    } catch (e) {
      this._discardSessionState(state);
      throw e;
    }
  }

  /**
   * r250:草稿首进程拿到正式会话编号后改键。把会话状态从 oldKey 移到 newKey:
   *   · sessionId/shortId 改为正式编号;已登记的客户端、重启计数、待办/进行中周期原样保留;
   *   · 已有套接字/管道与配套文件名(`base` 及其路径)保持不变,不打断进行中的回合(草稿首进程的例外:
   *     文件名沿用草稿期短号;之后的重启仍用现有套接字);
   *   · `.pid` 文件里的 sessionId 改写为正式编号;
   *   · 之后 triggerRestart(newKey)/stopSession(newKey)/客户端注销都按新键工作。
   * 旧键不存在、新旧相同或目标键已有会话状态时安全 no-op(不覆盖),返回 {rekeyed, reason}。
   */
  rekeySession(oldKey, newKey) {
    if (typeof oldKey !== 'string' || !oldKey || typeof newKey !== 'string' || !newKey) {
      return { rekeyed: false, reason: 'invalid' };
    }
    if (oldKey === newKey) return { rekeyed: false, reason: 'same' };
    const state = this.sessions.get(oldKey);
    if (!state) return { rekeyed: false, reason: 'not_found' };
    if (this.sessions.has(newKey)) {
      this.logger(`[cu-runtime] rekey session=${state.shortId} target exists, skipped`);
      return { rekeyed: false, reason: 'target_exists' };
    }
    this.sessions.delete(oldKey);
    state.sessionId = newKey;
    state.shortId = shortSessionId(newKey);
    this.sessions.set(newKey, state);
    for (const client of state.clients) client.sessionId = newKey;
    if (state.pidPath) {
      const rec = this._readPidRecord(state.pidPath);
      if (rec && typeof rec === 'object' && !Array.isArray(rec)) {
        try {
          writeJsonModeFile(state.pidPath, { ...rec, sessionId: newKey }, 0o600);
        } catch (e) {
          this.logger(`[cu-runtime] rekey pid update failed session=${state.shortId}: ${e && e.message ? e.message : e}`);
        }
      }
    }
    return { rekeyed: true, oldKey, newKey, sessionId: newKey };
  }

  _discardSessionState(state) {
    if (state.timer) { clearTimeout(state.timer); state.timer = null; }
    this._settleCycle(state.pending, null, { restarted: false, stopped: true });
    if (state.pending) { state.pending.settled = true; state.pending = null; }
    this._settleCycle(state.deferred, null, { restarted: false, stopped: true });
    if (state.deferred) { state.deferred.settled = true; state.deferred = null; }
    if (!state.hasRuntime && state.clients.size === 0) {
      state.stopping = true;
      this._removeRuntimeFiles(state);
      if (this.sessions.get(state.sessionId) === state) this.sessions.delete(state.sessionId);
    }
  }

  _newCycle(reason) { return { reason, waiters: [], settled: false }; }

  _addWaiter(cycle) {
    return new Promise((resolvePromise, rejectPromise) => {
      if (cycle.settled) { resolvePromise({ restarted: false, stopped: true }); return; }
      cycle.waiters.push({ resolve: resolvePromise, reject: rejectPromise });
    });
  }

  _settleCycle(cycle, err, value) {
    if (!cycle || cycle.settled) return;
    cycle.settled = true;
    const waiters = cycle.waiters;
    cycle.waiters = [];
    for (const w of waiters) {
      if (err) w.reject(err);
      else w.resolve(value);
    }
  }

  /** 把 source 的触发并入 target(reason 取后到者;等待者挂到 target)。 */
  _mergeCycleInto(target, source) {
    if (!source) return target;
    if (source.reason !== undefined && source.reason !== null) target.reason = source.reason;
    if (!source.settled) {
      target.waiters.push(...source.waiters);
      source.waiters = [];
      source.settled = true;
    }
    return target;
  }

  _deferCycle(state, reason) {
    if (!state.deferred) state.deferred = this._newCycle(reason);
    else if (reason !== undefined && reason !== null) state.deferred.reason = reason;
    return state.deferred;
  }

  async _reconnectClients(state) {
    const clients = [...state.clients];
    for (const client of clients) {
      if (state.stopping) break;
      try {
        await client.reconnect(MCP_SERVER_NAME);
      } catch (e) {
        this.logger(`[cu-runtime] reconnect failed session=${state.shortId}: ${e && e.message ? e.message : e}`);
      }
    }
  }

  /** 完整重启序列: SIGTERM→等退出(3s)→SIGKILL→删残留→按最新授权重写清单/策略→派生→等就绪→逐个重连。 */
  async _restartProcess(state, reason, { preScannedInstalledApps = null } = {}) {
    return this._withProcessLock(state, async () => {
      await this.ensureLock();
      await this._stopProcessLocked(state);
      if (state.stopping || this._unloading) {
        throw runtimeStartError('会话运行时已停止。');
      }
      await this._startProcessLocked(state, { preScannedInstalledApps });
      await this._reconnectClients(state);
      return this._describe(state);
    });
  }

  /**
   * 为会话登记一个命令行进程(重连回调)。返回句柄;unregister() 后若该会话已无命令行进程,
   * 自动结束守护进程并删除套接字/pid/清单/策略(保留 grants.json)。
   */
  registerClient(sessionId, client = {}) {
    let state = this.sessions.get(sessionId);
    if (!state) {
      state = this._createState(sessionId);
      this.sessions.set(sessionId, state);
    }
    const entry = {
      sessionId,
      reconnect: client && typeof client.reconnect === 'function' ? client.reconnect : defaultReconnect,
      label: client && client.label ? String(client.label) : null,
    };
    state.clients.add(entry);
    let active = true;
    const manager = this;
    return {
      client: entry,
      get active() { return active; },
      async unregister() {
        if (!active) return;
        active = false;
        state.clients.delete(entry);
        if (state.clients.size === 0) {
          try {
            // 用 state 当前的键(草稿首进程改键后已变成正式会话编号)
            await manager.stopSession(state.sessionId);
          } catch (e) {
            manager.logger(`[cu-runtime] stop session=${state.shortId} failed: ${e && e.message ? e.message : e}`);
          }
        }
      },
    };
  }

  // ── 每会话重启队列(去抖合并 + 进行中到达再执行一次) ──────────────────
  /**
   * 触发某会话重启。返回 Promise:在本次触发所归入的实际重启完成时 resolve({restarted:true,...});
   * 会话没有运行时则立即 resolve({restarted:false})。失败时 reject(CuRuntimeError)。
   * 空闲时 100ms 窗口内多次触发合并且 reason 取最后到达者;重启进行中到达只置待办,结束后立即再执行一次。
   */
  triggerRestart(sessionId, { reason = 'grant', immediate = false } = {}) {
    if (this._unloading) return Promise.reject(runtimeStartError('电脑操控正在卸载。'));
    const state = this.sessions.get(sessionId);
    if (!state || state.stopping) return Promise.resolve({ restarted: false });
    if (this._globalActive || state.active) {
      const cycle = this._deferCycle(state, reason);
      return this._addWaiter(cycle);
    }
    if (!state.hasRuntime) return Promise.resolve({ restarted: false });
    if (state.pending) {
      state.pending.reason = reason;
      return this._addWaiter(state.pending);
    }
    const cycle = this._newCycle(reason);
    state.pending = cycle;
    state.timer = setTimeout(() => {
      state.timer = null;
      this._runPendingCycle(state);
    }, immediate ? 0 : this.debounceMs);
    return this._addWaiter(cycle);
  }

  _runPendingCycle(state) {
    if (state.stopping || this._unloading) {
      const c = state.pending;
      state.pending = null;
      this._settleCycle(c, null, { restarted: false, stopped: true });
      return Promise.resolve();
    }
    if (!state.pending) return Promise.resolve();
    if (this._globalActive || state.active) {
      const p = state.pending;
      state.pending = null;
      const def = this._deferCycle(state, p.reason);
      this._mergeCycleInto(def, p);
      if (p.reason !== undefined) def.reason = p.reason;
      return Promise.resolve();
    }
    const cycle = state.pending;
    state.pending = null;
    if (!state.hasRuntime) {
      this._settleCycle(cycle, null, { restarted: false });
      return Promise.resolve();
    }
    state.active = cycle;
    state.restarts += 1;
    state.lastRestartReason = cycle.reason;
    this.logger(`[cu-runtime] restart session=${state.shortId} reason=${cycle.reason}`);
    const run = (async () => {
      try {
        const desc = await this._restartProcess(state, cycle.reason);
        this._settleCycle(cycle, null, { restarted: true, ...desc });
      } catch (e) {
        this._settleCycle(cycle, e);
      } finally {
        if (state.active === cycle) state.active = null;
        state.activePromise = null;
        if (!state.stopping && !this._unloading && !this._globalActive && state.deferred) {
          const def = state.deferred;
          state.deferred = null;
          state.pending = def;
          await this._runPendingCycle(state);
        }
      }
    })();
    state.activePromise = run;
    return run;
  }

  // ── 全局重启队列(逐个会话执行,不并发 SIGTERM/删套接字) ──────────────
  async _globalCycle(state, cycle, { preScannedInstalledApps = null } = {}) {
    if (!state.hasRuntime) {
      this._settleCycle(cycle, null, { restarted: false });
      return false;
    }
    state.active = cycle;
    state.restarts += 1;
    state.lastRestartReason = cycle.reason;
    this.logger(`[cu-runtime] restart session=${state.shortId} reason=${cycle.reason}`);
    const run = (async () => {
      try {
        const desc = await this._restartProcess(state, cycle.reason, { preScannedInstalledApps });
        this._settleCycle(cycle, null, { restarted: true, ...desc });
        return true;
      } catch (e) {
        this._settleCycle(cycle, e);
        throw e;
      } finally {
        if (state.active === cycle) state.active = null;
        state.activePromise = null;
      }
    })();
    state.activePromise = run;
    return run;
  }

  async _restartInGlobal(state, reason, { preScannedInstalledApps = null } = {}) {
    if (state.timer) { clearTimeout(state.timer); state.timer = null; }
    const pending = state.pending;
    state.pending = null;
    if (state.active && state.activePromise) {
      try { await state.activePromise; } catch { /* 前一次失败不影响本次全局重启 */ }
    }
    const cycle = this._newCycle(reason);
    if (pending && !pending.settled) {
      cycle.waiters.push(...pending.waiters);
      pending.waiters = [];
      pending.settled = true;
    }
    return this._globalCycle(state, cycle, { preScannedInstalledApps });
  }

  async _runGlobalRestart(reason) {
    this._globalActive = true;
    let restarted = 0;
    let firstError = null;
    try {
      const states = [...this.sessions.values()];
      // allApps 开启时,在停掉任何旧进程之前统一预扫一次已安装应用并批内复用,
      // 避免多会话串行重启触发 N 次扫描或拉长服务中断窗口。
      let preScannedInstalledApps = null;
      if (!this._unloading) {
        const needsScan = states.some((st) => {
          if (!st || st.stopping || !st.hasRuntime) return false;
          try { return this._computePlan(st.sessionId).needsInstalledApps === true; } catch { return false; }
        });
        if (needsScan) {
          preScannedInstalledApps = await this._scanInstalledAppsSafe();
        }
      }
      for (const state of states) {
        if (this._unloading) break;
        if (!state || state.stopping) continue;
        try {
          const did = await this._restartInGlobal(state, reason, { preScannedInstalledApps });
          if (did) restarted += 1;
        } catch (e) {
          if (!firstError) firstError = e;
        }
      }
      // 全局重启期间到达的新触发:主循环后逐个会话执行一次(仍串行,期间再到的继续并入待办)
      const deferredStates = [...this.sessions.values()].filter((s) => s.deferred && !s.stopping);
      for (const state of deferredStates) {
        if (this._unloading) break;
        const def = state.deferred;
        state.deferred = null;
        try {
          await this._globalCycle(state, def, { preScannedInstalledApps });
        } catch (e) {
          if (!firstError) firstError = e;
        }
      }
    } finally {
      this._globalActive = false;
      for (const state of this.sessions.values()) {
        if (state.deferred && !state.active && !state.stopping && !this._unloading) {
          const def = state.deferred;
          state.deferred = null;
          if (state.pending && !state.pending.settled) this._mergeCycleInto(state.pending, def);
          else state.pending = def;
          if (!state.timer) {
            state.timer = setTimeout(() => {
              state.timer = null;
              this._runPendingCycle(state);
            }, 0);
          }
        }
      }
    }
    if (firstError) throw firstError;
    return { ok: true, restarted };
  }

  /** 记录一次成功的环境自检结果(辅助功能、屏幕录制);返回相对上次是否变化并供 recheck 用。 */
  notePermissionCheck(result) {
    const normalized = {
      accessibility: Boolean(result && result.accessibility === true),
      screenRecording: Boolean(result && result.screenRecording === true),
    };
    const prev = this._lastPermissions;
    const changed = prev === null ? false : Boolean(this.comparePermissions(prev, normalized));
    this._lastPermissions = normalized;
    this._recheckChangedFlag = changed;
    return changed;
  }

  async _recheckChanged(previous, next) {
    if (previous !== undefined && next !== undefined) {
      return Boolean(this.comparePermissions(previous, next));
    }
    if (this.recheckChanged) return Boolean(await this.recheckChanged(this._lastPermissions));
    return this._recheckChangedFlag === true;
  }

  /**
   * 重启全部会话运行时(串行)。
   *   reason='recheck' 且 force!==true:仅在辅助功能/屏幕录制相对上次成功检测有变化时重启,
   *     否则返回 {ok:true, restarted:0, skipped:true};可用 previous/next 直接比较。
   *   force:true(如 POST /computer-use/runtime/restart-all):总是重启,不再比对。
   * 返回 {ok:true, restarted:<成功重启的会话数>}。
   */
  restartAll({ reason = 'grant', force = false, previous = undefined, next = undefined } = {}) {
    if (this._unloading) return Promise.reject(runtimeStartError('电脑操控正在卸载。'));
    const job = async () => {
      if (reason === 'recheck' && !force) {
        const changed = await this._recheckChanged(previous, next);
        this._recheckChangedFlag = false;
        if (!changed) return { ok: true, restarted: 0, skipped: true };
      }
      return this._runGlobalRestart(reason);
    };
    const run = this._globalTail.then(job);
    this._globalTail = run.then(() => {}, () => {});
    return run;
  }

  // ── 结束、卸载与启动清理 ──────────────────────────────────────────────
  async _stopSessionState(state) {
    state.stopping = true;
    if (state.timer) { clearTimeout(state.timer); state.timer = null; }
    this._settleCycle(state.pending, null, { restarted: false, stopped: true });
    if (state.pending) { state.pending.settled = true; state.pending = null; }
    if (state.activePromise) {
      try { await state.activePromise; } catch { /* 进行中的重启失败不影响停止 */ }
    }
    try { await state.opChain; } catch { /* 同上 */ }
    await this._withProcessLock(state, async () => {
      await this._stopProcessLocked(state);
    });
    this._settleCycle(state.deferred, null, { restarted: false, stopped: true });
    if (state.deferred) { state.deferred.settled = true; state.deferred = null; }
    state.base = null;
    if (this.sessions.get(state.sessionId) === state) this.sessions.delete(state.sessionId);
  }

  /** 结束某会话运行时并删除套接字/pid/清单/策略(保留 grants.json)。 */
  async stopSession(sessionId) {
    const state = this.sessions.get(sessionId);
    if (!state) return { stopped: false, sessionId };
    await this._stopSessionState(state);
    return { stopped: true, sessionId };
  }

  /**
   * 卸载:结束全部运行时(SIGTERM,3 秒后 SIGKILL),删除套接字/pid/清单/策略(policy/manifest)。
   * 保留 grants.json 与目录锁。返回 {ok:true, stopped:<个数>}。
   */
  async stopAll() {
    this._unloading = true;
    const states = [...this.sessions.values()];
    let stopped = 0;
    try {
      await Promise.all(states.map(async (state) => {
        try {
          await this._stopSessionState(state);
          stopped += 1;
        } catch (e) {
          this.logger(`[cu-runtime] stopAll session=${state.shortId} failed: ${e && e.message ? e.message : e}`);
        }
      }));
      try { await this._globalTail; } catch { /* ignore */ }
    } finally {
      this._unloading = false;
    }
    return { ok: true, stopped };
  }

  _removePaths(paths) {
    for (const f of [paths.socketFile, paths.pidPath, paths.manifestPath, paths.policyPath]) {
      if (!f) continue;
      try { removeFileIfExists(f); } catch { /* ignore */ }
    }
  }

  /**
   * 启动清理:扫描 s/*.pid。
   *   - 记录的父后端仍存活(含启动时间核对)→ 跳过,不碰;
   *   - 父后端已死 → 只结束 exe 与记录一致的进程(SIGTERM,3 秒后 SIGKILL),再删遗留文件;
   *   - 损坏记录 → 直接删遗留文件。
   * 锁被其他存活后端占有时整体跳过。返回 {skipped, reason?, checked, killed, removed, skippedAlive}。
   */
  async cleanupStale() {
    const ls = await this.lockStatusAsync();
    if (ls.lockedByOther) {
      return { skipped: true, reason: 'CU_RUNTIME_LOCKED', lock: ls.lockedByOther, checked: 0, killed: 0, removed: 0, skippedAlive: 0 };
    }
    await this.ensureLock();
    const sDir = join(this.runtimeDir, RUNTIME_SUBDIR);
    let names;
    try {
      names = readdirSync(sDir);
    } catch (e) {
      if (e && e.code === 'ENOENT') return { skipped: false, checked: 0, killed: 0, removed: 0, skippedAlive: 0 };
      throw new CuRuntimeError('CU_RUNTIME_START_FAILED', `电脑操控运行时启动失败：读取运行时目录失败：${e && e.message ? e.message : e}`, { reason: '读取运行时目录失败', cause: e });
    }
    const pidNames = names.filter((n) => n.endsWith('.pid')).sort();
    let checked = 0;
    let killed = 0;
    let removed = 0;
    let skippedAlive = 0;
    const parentStartCache = new Map();
    for (const name of pidNames) {
      checked += 1;
      const base = name.slice(0, -4);
      const paths = runtimeFilePaths(this.runtimeDir, base, this.platform);
      let rec = null;
      try { rec = JSON.parse(readFileSync(paths.pidPath, 'utf8')); } catch { rec = null; }
      const targetPid = rec && typeof rec === 'object' && !Array.isArray(rec) ? parseValidPid(rec.pid) : null;
      const parentPid = rec && typeof rec === 'object' && !Array.isArray(rec) ? parseValidPid(rec.backendPid) : null;
      if (targetPid === null || parentPid === null) {
        this._removePaths(paths);
        removed += 1;
        continue;
      }
      let parentAlive = this.isAlive(parentPid);
      if (parentAlive && typeof rec.backendStartedAt === 'string') {
        let st = null;
        if (parentStartCache.has(parentPid)) {
          st = parentStartCache.get(parentPid);
        } else {
          try { st = await this.getStartTimeAsync(parentPid); } catch { st = null; }
          parentStartCache.set(parentPid, st);
        }
        const startedMs = Date.parse(rec.backendStartedAt);
        if (Number.isFinite(st) && Number.isFinite(startedMs) && st > startedMs + this.startTimeToleranceMs) {
          parentAlive = false; // 进程在记录时间之后才启动:pid 被复用,原父后端已死
        }
      }
      if (parentAlive) {
        skippedAlive += 1;
        continue;
      }
      if (this.isAlive(targetPid) && typeof rec.exe === 'string' && rec.exe) {
        let actualExe = null;
        try { actualExe = await this.getProcessExe(targetPid); } catch { actualExe = null; }
        if (sameExecutable(actualExe, rec.exe, this.platform)) {
          this._signal(targetPid, 'SIGTERM');
          const deadline = Date.now() + this.killTimeoutMs;
          while (Date.now() < deadline && this.isAlive(targetPid)) await sleep(this.exitPollMs);
          if (this.isAlive(targetPid)) this._signal(targetPid, 'SIGKILL');
          killed += 1;
        }
      }
      this._removePaths(paths);
      removed += 1;
    }
    return { skipped: false, checked, killed, removed, skippedAlive };
  }

  // ── 状态快照 ──────────────────────────────────────────────────────────
  /** §3.1 status.runtimes:[{sessionId, pid, socket, startedAt, restarts}]。 */
  getRuntimes() {
    return [...this.sessions.values()]
      .filter((s) => s.hasRuntime && s.pid)
      .map((s) => ({ sessionId: s.sessionId, pid: s.pid, socket: s.socket, startedAt: s.startedAt, restarts: s.restarts }));
  }

  /** §3.2 GET /computer-use/runtime.runtimes(含 manifestPath/policyPath/lastRestartReason)。 */
  listForStatus() {
    return [...this.sessions.values()]
      .filter((s) => s.hasRuntime && s.pid)
      .map((s) => ({
        sessionId: s.sessionId,
        pid: s.pid,
        socket: s.socket,
        manifestPath: s.manifestPath,
        policyPath: s.policyPath,
        startedAt: s.startedAt,
        restarts: s.restarts,
        lastRestartReason: s.lastRestartReason,
      }));
  }

  getRuntime(sessionId) {
    const s = this.sessions.get(sessionId);
    return s && s.hasRuntime && s.pid ? this._describe(s) : null;
  }

  /** 实际套接字路径/管道名;会话未建运行时返回 null(供 T4 注入 mcp 参数)。 */
  getSocket(sessionId) {
    const s = this.sessions.get(sessionId);
    return s ? s.socket : null;
  }

  /** 已登记客户端数(仅调试/单测)。 */
  clientCount(sessionId) {
    const s = this.sessions.get(sessionId);
    return s ? s.clients.size : 0;
  }
}

/** 工厂函数(与 new CuRuntimeManager 等价)。 */
export function createRuntimeManager(options = {}) {
  return new CuRuntimeManager(options);
}
