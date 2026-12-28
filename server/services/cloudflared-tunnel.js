// r335: 内置 cloudflared 托管加密公网隧道服务（五态串行状态机 + generation 隔离 + 隔离主目录 + 8KiB 脱敏尾缓冲 + 分段防溢出定时）。
import { execFile, execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { atomicWriteJson } from '../utils/atomic-json.js';
import { parseSafeJsonObject, resolveTool } from '../utils/bundled-tools.js';
import { registerShutdownTask } from '../utils/shutdown.js';
import {
  extractQuickTunnelHostname,
  redactTunnelSecrets,
  validateNamedTunnelHostname,
  validateNamedTunnelToken,
} from '../utils/tunnel-ssh-guard.js';
import { taskkillExePath } from '../utils/win-cmd.js';
import {
  clearActiveManagedTunnel,
  getTunnelStats,
  hasPassword,
  hasStrongTunnelPassword,
  isDefaultPasswordActive,
  recordAuditEvent,
  revokeAllTunnelSessions,
  setActiveManagedTunnel,
  withNetworkConfigLock,
} from './auth.js';

const execFileP = promisify(execFile);

const START_TIMEOUT_MS = 30_000;
const MAX_STEP_TIMER_MS = 86_400_000; // 24h 分段唤醒上限，杜绝 32 位 setTimeout 溢出
const RING_LOG_MAX_BYTES = 8 * 1024;  // 8 KiB 脱敏环形尾缓冲
const STOP_GRACE_MS = 1200;

function tunnelConfigPath() {
  return path.join(os.homedir(), '.claude-gui', 'tunnel-config.json');
}

function isolatedHomeDir() {
  return path.join(os.homedir(), '.claude-gui', 'cloudflared-isolated-home');
}

// ── Named Tunnel 配置持久化（0600 原子写 + 损坏 409 不静默覆写） ──────────────

export function readNamedTunnelConfigSync() {
  const filePath = tunnelConfigPath();
  let st;
  try {
    st = fs.lstatSync(filePath);
  } catch (err) {
    if (err?.code === 'ENOENT') {
      return { configured: false, corrupted: false, hostname: null, hasToken: false, token: null };
    }
    return { configured: false, corrupted: true, hostname: null, hasToken: false, token: null };
  }
  if (st.isSymbolicLink() || !st.isFile() || st.size > 64 * 1024) {
    return { configured: false, corrupted: true, hostname: null, hasToken: false, token: null };
  }
  let raw;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch {
    return { configured: false, corrupted: true, hostname: null, hasToken: false, token: null };
  }
  let obj;
  try {
    obj = parseSafeJsonObject(raw);
  } catch {
    return { configured: false, corrupted: true, hostname: null, hasToken: false, token: null };
  }
  const hChk = validateNamedTunnelHostname(obj.hostname);
  const tChk = validateNamedTunnelToken(obj.token);
  if (!hChk.ok || !tChk.ok) {
    return { configured: false, corrupted: true, hostname: null, hasToken: false, token: null };
  }
  return {
    configured: true,
    corrupted: false,
    hostname: hChk.hostname,
    hasToken: true,
    token: tChk.token,
  };
}

function publicNamedConfigView(cfg) {
  return {
    configured: Boolean(cfg.configured),
    corrupted: Boolean(cfg.corrupted),
    hostname: cfg.configured ? cfg.hostname : null,
    hasToken: Boolean(cfg.configured && cfg.hasToken),
  };
}

export async function saveNamedTunnelConfig({ hostname, token }) {
  const hChk = validateNamedTunnelHostname(hostname);
  if (!hChk.ok) {
    return { ok: false, status: 400, code: hChk.code, error: hChk.error };
  }
  const existing = readNamedTunnelConfigSync();
  let finalToken;
  if (token !== undefined) {
    const tChk = validateNamedTunnelToken(token);
    if (!tChk.ok) {
      return { ok: false, status: 400, code: tChk.code, error: tChk.error };
    }
    finalToken = tChk.token;
  } else {
    if (existing.corrupted) {
      return {
        ok: false,
        status: 409,
        code: 'TUNNEL_CONFIG_CORRUPTED',
        error: '命名隧道配置文件已损坏，请同时提供完整的新域名与令牌以覆盖修复，或先清除配置',
      };
    }
    if (!existing.configured || !existing.token) {
      return {
        ok: false,
        status: 400,
        code: 'TUNNEL_INVALID_INPUT',
        error: '首次保存命名隧道配置时必须提供令牌 token',
      };
    }
    finalToken = existing.token;
  }

  await atomicWriteJson(
    tunnelConfigPath(),
    { hostname: hChk.hostname, token: finalToken },
    { mode: 0o600, dirMode: 0o700 },
  );
  return {
    ok: true,
    namedConfig: {
      configured: true,
      corrupted: false,
      hostname: hChk.hostname,
      hasToken: true,
    },
  };
}

export async function deleteNamedTunnelConfig() {
  if ((tunnelState === 'starting' || tunnelState === 'running') && tunnelMode === 'named') {
    return {
      ok: false,
      status: 409,
      code: 'TUNNEL_ALREADY_RUNNING',
      error: '命名隧道正在运行或启动中，请先停止隧道再删除配置',
    };
  }
  try {
    await fsp.unlink(tunnelConfigPath());
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
  }
  return { ok: true };
}

// ── cloudflared 二进制探测（绝对零路径泄露） ──────────────────────────────────

let cachedSysVersion = { path: null, version: null, checkedAt: 0 };

async function probeSystemCloudflaredVersion(binPath) {
  const now = Date.now();
  if (cachedSysVersion.path === binPath && now - cachedSysVersion.checkedAt < 5 * 60 * 1000) {
    return cachedSysVersion.version;
  }
  let version = null;
  try {
    const { stdout, stderr } = await execFileP(binPath, ['--version'], {
      timeout: 3000,
      windowsHide: true,
      maxBuffer: 64 * 1024,
    });
    const combined = `${stdout || ''}\n${stderr || ''}`;
    const m = combined.match(/version\s+([0-9]+\.[0-9]+\.[0-9]+[^\s]*)/i)
      || combined.match(/([0-9]{4}\.[0-9]+\.[0-9]+)/);
    if (m) version = m[1];
  } catch {}
  cachedSysVersion = { path: binPath, version, checkedAt: now };
  return version;
}

export async function resolveCloudflaredBinary({ withVersion = true } = {}) {
  const res = resolveTool('cloudflared');
  if (!res.installed || !res.path) {
    return {
      internalPath: null,
      publicInfo: { available: false, source: null, version: null, bundled: false },
    };
  }
  let version = res.version || null;
  if (!version && withVersion) {
    version = await probeSystemCloudflaredVersion(res.path);
  }
  return {
    internalPath: res.path,
    publicInfo: {
      available: true,
      source: res.source === 'bundled' ? 'bundled' : 'system',
      version,
      bundled: Boolean(res.bundled),
    },
  };
}

// ── 五态串行状态机 ───────────────────────────────────────────────────────────

let tunnelState = 'stopped'; // 'stopped' | 'starting' | 'running' | 'stopping' | 'error'
let tunnelMode = null;       // 'quick' | 'named' | null
let accessProfile = 'lan-parity';
let publicUrl = null;
let hostname = null;
let startedAt = null;
let expiresAt = null;
let durationMinutes = 240;
let lastError = null;

let generation = 0;
let startingInProgress = false;
let spawnConfirmTimer = null;
let activeChild = null;
let activeSecrets = [];
let startTimeoutTimer = null;
let expiryTimer = null;
let stoppingPromise = null;
let pendingStartRejector = null; // emergency-stop 立即唤醒挂起的 start
let tailLog = '';
let localBroadcaster = null;
let boundLocalPort = 6677;

export function configureTunnelRuntime({ port, broadcastLocal } = {}) {
  if (Number.isInteger(Number(port)) && Number(port) > 0) boundLocalPort = Number(port);
  if (typeof broadcastLocal === 'function') localBroadcaster = broadcastLocal;
}

export function isTunnelActiveOrStarting() {
  return startingInProgress || tunnelState === 'starting' || tunnelState === 'running';
}

function appendTailLog(chunk) {
  const clean = redactTunnelSecrets(String(chunk || ''), activeSecrets);
  if (!clean) return;
  tailLog += clean;
  if (Buffer.byteLength(tailLog, 'utf8') > RING_LOG_MAX_BYTES) {
    tailLog = tailLog.slice(-RING_LOG_MAX_BYTES);
  }
}

function clearTimers() {
  if (spawnConfirmTimer) {
    clearTimeout(spawnConfirmTimer);
    spawnConfirmTimer = null;
  }
  if (startTimeoutTimer) {
    clearTimeout(startTimeoutTimer);
    startTimeoutTimer = null;
  }
  if (expiryTimer) {
    clearTimeout(expiryTimer);
    expiryTimer = null;
  }
}

function buildIsolatedCloudflaredEnv(homeDir, { namedToken = null } = {}) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (typeof v !== 'string') continue;
    const upper = k.toUpperCase();
    // 剥离宿主机全部 TUNNEL_* / CLOUDFLARED_* 环境变量
    if (upper.startsWith('TUNNEL_') || upper.startsWith('CLOUDFLARED_')) continue;
    if (process.platform === 'win32' && (upper === 'USERPROFILE' || upper === 'HOMEDRIVE' || upper === 'HOMEPATH' || upper === 'HOME')) {
      continue;
    }
    env[k] = v;
  }
  env.HOME = homeDir;
  if (process.platform === 'win32') {
    env.USERPROFILE = homeDir;
  }
  if (namedToken) {
    env.TUNNEL_TOKEN = namedToken;
  }
  return env;
}

async function killChildTreeAsync(child) {
  if (!child || !child.pid) return;
  const pid = child.pid;
  if (child.exitCode !== null || child.signalCode !== null) return;

  if (process.platform === 'win32') {
    await new Promise((resolve) => {
      let done = false;
      const fin = () => {
        if (done) return;
        done = true;
        clearTimeout(t);
        resolve();
      };
      const t = setTimeout(fin, 2500);
      t.unref?.();
      try {
        const killer = spawn(taskkillExePath(process.env), ['/F', '/T', '/PID', String(pid)], {
          stdio: 'ignore',
          windowsHide: true,
        });
        killer.once('close', fin);
        killer.once('error', fin);
      } catch {
        try { child.kill(); } catch {}
        fin();
      }
    });
    return;
  }

  // POSIX: detached: true 进程组杀灭
  try { process.kill(-pid, 'SIGTERM'); } catch {
    try { child.kill('SIGTERM'); } catch {}
  }

  await new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) return resolve();
    let done = false;
    const fin = () => {
      if (done) return;
      done = true;
      clearTimeout(grace);
      clearTimeout(hard);
      child.off('exit', fin);
      resolve();
    };
    child.once('exit', fin);
    const grace = setTimeout(() => {
      try { process.kill(-pid, 'SIGKILL'); } catch {
        try { child.kill('SIGKILL'); } catch {}
      }
    }, STOP_GRACE_MS);
    grace.unref?.();
    const hard = setTimeout(fin, STOP_GRACE_MS + 800);
    hard.unref?.();
  });
}

function forceKillSyncOnExit() {
  clearTimers();
  clearActiveManagedTunnel();
  const child = activeChild;
  activeChild = null;
  if (!child || !child.pid) return;
  if (child.exitCode !== null || child.signalCode !== null) return;
  const pid = child.pid;
  if (process.platform === 'win32') {
    try {
      execFileSync(taskkillExePath(process.env), ['/F', '/T', '/PID', String(pid)], {
        stdio: 'ignore',
        windowsHide: true,
        timeout: 1500,
      });
    } catch {
      try { child.kill(); } catch {}
    }
    return;
  }
  try { process.kill(-pid, 'SIGKILL'); } catch {
    try { child.kill('SIGKILL'); } catch {}
  }
}

function notifyLocalStatus() {
  if (typeof localBroadcaster !== 'function') return;
  getTunnelStatusSnapshot({ withVersion: false })
    .then((status) => {
      try { localBroadcaster({ type: 'tunnel:status', status }); } catch {}
    })
    .catch(() => {});
}

export async function getTunnelStatusSnapshot({ withVersion = true } = {}) {
  const bin = await resolveCloudflaredBinary({ withVersion });
  const namedCfg = readNamedTunnelConfigSync();
  const pwdSet = hasPassword();
  const isDef = isDefaultPasswordActive();
  const strong = hasStrongTunnelPassword();
  const now = Date.now();
  const remainingSec = tunnelState === 'running' && typeof expiresAt === 'number'
    ? Math.max(0, Math.ceil((expiresAt - now) / 1000))
    : null;
  return {
    ok: true,
    binary: bin.publicInfo,
    state: tunnelState,
    mode: tunnelState === 'stopped' ? null : tunnelMode,
    accessProfile,
    publicUrl: tunnelState === 'running' ? publicUrl : null,
    hostname: tunnelState === 'running' ? hostname : null,
    startedAt: tunnelState === 'running' ? startedAt : null,
    expiresAt: tunnelState === 'running' ? expiresAt : null,
    remainingSec,
    durationMinutes,
    lastError,
    authGate: {
      hasPassword: pwdSet,
      isDefaultPassword: isDef,
      hasStrongPassword: strong,
      readyForTunnel: strong,
    },
    namedConfig: publicNamedConfigView(namedCfg),
    stats: getTunnelStats(),
  };
}

function scheduleExpiryCheck(gen, targetExpiresAt) {
  if (gen !== generation || tunnelState !== 'running' || typeof targetExpiresAt !== 'number') return;
  const rem = targetExpiresAt - Date.now();
  if (rem <= 0) {
    void expireRunningTunnel(gen);
    return;
  }
  const step = Math.min(rem, MAX_STEP_TIMER_MS);
  expiryTimer = setTimeout(() => {
    expiryTimer = null;
    scheduleExpiryCheck(gen, targetExpiresAt);
  }, step);
  expiryTimer.unref?.();
}

async function expireRunningTunnel(gen) {
  if (gen !== generation || tunnelState !== 'running') return;
  await stopManagedTunnelInternal({
    auditEvent: 'tunnel_expired',
    auditDetail: '公网隧道到达预定自动关闭时间，已自动停服并吊销会话',
  });
}

async function stopManagedTunnelInternal({
  emergency = false,
  auditEvent = 'tunnel_stopped',
  auditDetail = '公网隧道已停止',
} = {}) {
  if (stoppingPromise) {
    const res = await stoppingPromise;
    return res;
  }

  const prevState = tunnelState;
  const wasRunningOrStarting = startingInProgress || prevState === 'running' || prevState === 'starting';

  // 若处于 starting（含刚拉起尚未输出首字节窗口）且为紧急关停：立即唤醒挂起的 start 返 502 TUNNEL_START_FAILED
  if (emergency && (startingInProgress || prevState === 'starting') && typeof pendingStartRejector === 'function') {
    const rejector = pendingStartRejector;
    pendingStartRejector = null;
    rejector({ status: 502, code: 'TUNNEL_START_FAILED', error: '公网隧道在启动过程中已被紧急关停中止' });
  }

  const doStop = async () => {
    generation += 1;
    startingInProgress = false;
    clearTimers();
    clearActiveManagedTunnel();
    const { revokedCount, disconnectedWs } = revokeAllTunnelSessions({
      recordAudit: false,
      detail: auditDetail,
    });

    const child = activeChild;
    activeChild = null;
    activeSecrets = [];

    if (wasRunningOrStarting) {
      tunnelState = 'stopping';
      notifyLocalStatus();
    }

    if (child) {
      await killChildTreeAsync(child);
    }

    tunnelState = 'stopped';
    tunnelMode = null;
    publicUrl = null;
    hostname = null;
    startedAt = null;
    expiresAt = null;
    lastError = null;
    tailLog = '';

    if (wasRunningOrStarting || emergency) {
      recordAuditEvent({
        event: auditEvent,
        source: 'system',
        maskedIp: null,
        uaSummary: null,
        detail: auditDetail,
      });
    }
    notifyLocalStatus();
    const status = await getTunnelStatusSnapshot({ withVersion: false });
    return {
      ok: true,
      stopped: prevState === 'running',
      revokedCount,
      disconnectedWs,
      status,
    };
  };

  stoppingPromise = doStop().finally(() => {
    stoppingPromise = null;
  });
  return stoppingPromise;
}

/** 启动托管公网隧道（遵循契约 §2.3 确定性校验顺序与 withNetworkConfigLock 防降密竞态）。 */
export async function startManagedTunnel({
  mode = 'quick',
  durationMinutes: reqDuration = 240,
  accessProfile: reqProfile = 'lan-parity',
} = {}) {
  // 在互斥锁内原子完成：状态机检查 → 强口令 Fail-Closed → named 配置检查 → 二进制检查 → 置 starting
  const prep = await withNetworkConfigLock(async () => {
    if (startingInProgress || tunnelState === 'starting' || tunnelState === 'stopping') {
      return { ok: false, status: 409, code: 'TUNNEL_BUSY', error: '隧道正在启动或关闭中，请稍候' };
    }
    if (tunnelState === 'running') {
      return { ok: false, status: 409, code: 'TUNNEL_ALREADY_RUNNING', error: '公网隧道已在运行中' };
    }
    if (!hasStrongTunnelPassword()) {
      return {
        ok: false,
        status: 409,
        code: 'TUNNEL_STRONG_PASSWORD_REQUIRED',
        error: '开启公网隧道前必须先设置 10 位以上的非默认强口令',
      };
    }

    let namedCfg = null;
    if (mode === 'named') {
      namedCfg = readNamedTunnelConfigSync();
      if (namedCfg.corrupted) {
        return {
          ok: false,
          status: 409,
          code: 'TUNNEL_CONFIG_CORRUPTED',
          error: '命名隧道配置文件已损坏，请重新保存或清除后再启动',
        };
      }
      if (!namedCfg.configured || !namedCfg.hostname || !namedCfg.token) {
        return {
          ok: false,
          status: 409,
          code: 'TUNNEL_NAMED_CONFIG_MISSING',
          error: '尚未完成命名隧道配置（缺少域名或令牌）',
        };
      }
    }

    const bin = await resolveCloudflaredBinary({ withVersion: false });
    if (!bin.internalPath) {
      return {
        ok: false,
        status: 503,
        code: 'TUNNEL_BINARY_MISSING',
        error: '未找到可用的 cloudflared 客户端，请检查内置运行环境或系统 PATH',
      };
    }

    const isoHome = isolatedHomeDir();
    try {
      fs.mkdirSync(isoHome, { recursive: true, mode: 0o700 });
    } catch {
      tunnelState = 'error';
      lastError = '无法创建 cloudflared 隔离工作目录';
      notifyLocalStatus();
      return { ok: false, status: 502, code: 'TUNNEL_START_FAILED', error: '无法创建 cloudflared 隔离工作目录' };
    }

    generation += 1;
    const gen = generation;
    startingInProgress = true;
    tunnelMode = mode;
    accessProfile = reqProfile;
    durationMinutes = reqDuration;
    publicUrl = null;
    hostname = null;
    startedAt = null;
    expiresAt = null;
    lastError = null;
    tailLog = '';
    activeSecrets = namedCfg?.token ? [namedCfg.token] : [];

    const args = mode === 'named'
      ? ['tunnel', '--no-autoupdate', 'run']
      : ['tunnel', '--no-autoupdate', '--url', `http://127.0.0.1:${boundLocalPort}`];
    const env = buildIsolatedCloudflaredEnv(isoHome, { namedToken: namedCfg?.token || null });

    let child;
    try {
      child = spawn(bin.internalPath, args, {
        cwd: isoHome,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        detached: process.platform !== 'win32',
      });
    } catch (err) {
      startingInProgress = false;
      tunnelState = 'error';
      lastError = redactTunnelSecrets(err?.message || '启动 cloudflared 进程失败', activeSecrets);
      notifyLocalStatus();
      return { ok: false, status: 502, code: 'TUNNEL_START_FAILED', error: '启动 cloudflared 进程失败' };
    }

    activeChild = child;
    return { ok: true, gen, child, namedCfg };
  });

  if (!prep.ok) return prep;

  const { gen, child, namedCfg } = prep;

  return new Promise((resolve) => {
    let settled = false;
    const markVisibleStarting = () => {
      if (gen !== generation || settled || !startingInProgress) return;
      if (spawnConfirmTimer) {
        clearTimeout(spawnConfirmTimer);
        spawnConfirmTimer = null;
      }
      if (tunnelState !== 'starting' && tunnelState !== 'running') {
        tunnelState = 'starting';
        notifyLocalStatus();
      }
    };
    // 子进程发出首个日志输出时即对外进入 starting（保障底层进程已完成初始化）；若长时间静默则 150ms 后亦进入 starting
    spawnConfirmTimer = setTimeout(markVisibleStarting, 150);
    spawnConfirmTimer.unref?.();

    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (gen === generation) startingInProgress = false;
      if (pendingStartRejector === abortFromEmergency) pendingStartRejector = null;
      if (spawnConfirmTimer) {
        clearTimeout(spawnConfirmTimer);
        spawnConfirmTimer = null;
      }
      if (startTimeoutTimer) {
        clearTimeout(startTimeoutTimer);
        startTimeoutTimer = null;
      }
      resolve(result);
    };

    const abortFromEmergency = (errPayload) => {
      finish({ ok: false, ...errPayload });
    };
    pendingStartRejector = abortFromEmergency;

    const failStart = async (status, code, msg) => {
      if (gen !== generation) {
        finish({ ok: false, status, code, error: msg });
        return;
      }
      startingInProgress = false;
      clearTimers();
      clearActiveManagedTunnel();
      tunnelState = 'stopping';
      notifyLocalStatus();
      const toKill = activeChild;
      activeChild = null;
      if (toKill) await killChildTreeAsync(toKill);
      if (gen === generation) {
        tunnelState = 'error';
        lastError = redactTunnelSecrets(msg, activeSecrets);
        activeSecrets = [];
        notifyLocalStatus();
      }
      finish({ ok: false, status, code, error: redactTunnelSecrets(msg, activeSecrets) });
    };

    const promoteToRunning = async (resolvedHost) => {
      if (gen !== generation || settled) return;
      startingInProgress = false;
      if (spawnConfirmTimer) {
        clearTimeout(spawnConfirmTimer);
        spawnConfirmTimer = null;
      }
      if (startTimeoutTimer) {
        clearTimeout(startTimeoutTimer);
        startTimeoutTimer = null;
      }
      const now = Date.now();
      const exp = durationMinutes === null ? null : now + durationMinutes * 60 * 1000;
      const epoch = crypto.randomBytes(12).toString('base64url');
      tunnelState = 'running';
      hostname = resolvedHost;
      publicUrl = `https://${resolvedHost}/`;
      startedAt = now;
      expiresAt = exp;
      lastError = null;
      setActiveManagedTunnel({
        hostname: resolvedHost,
        mode,
        accessProfile,
        startedAt: now,
        expiresAt: exp,
        durationMinutes,
        epoch,
      });
      if (exp !== null) {
        scheduleExpiryCheck(gen, exp);
      }
      recordAuditEvent({
        event: 'tunnel_started',
        source: 'system',
        maskedIp: null,
        uaSummary: null,
        detail: `已启动 ${mode} 隧道（策略 ${accessProfile}，${durationMinutes === null ? '不限时长' : `${durationMinutes} 分钟`}）`,
      });
      notifyLocalStatus();
      const status = await getTunnelStatusSnapshot({ withVersion: true });
      finish({ ok: true, status });
    };

    let lineBuf = '';
    const onStreamData = (chunk) => {
      const text = chunk.toString('utf8');
      appendTailLog(text);
      if (gen !== generation || settled) return;
      markVisibleStarting();
      if (tunnelState !== 'starting') return;
      lineBuf += text;
      if (lineBuf.length > 16 * 1024) lineBuf = lineBuf.slice(-8 * 1024);
      if (mode === 'quick') {
        const extracted = extractQuickTunnelHostname(lineBuf);
        if (extracted) {
          void promoteToRunning(extracted);
        }
      } else if (mode === 'named') {
        if (/Registered tunnel connection|Connection\s+[A-Za-z0-9-]+\s+registered/i.test(lineBuf)) {
          void promoteToRunning(namedCfg.hostname);
        }
      }
    };

    child.stdout?.on('data', onStreamData);
    child.stderr?.on('data', onStreamData);

    child.once('error', (err) => {
      if (gen !== generation) return;
      if (!settled) {
        void failStart(502, 'TUNNEL_START_FAILED', `cloudflared 启动错误：${err?.message || 'spawn error'}`);
      }
    });

    child.once('exit', (code, signal) => {
      if (gen !== generation) return;
      if (!settled) {
        const detail = tailLog.trim().split(/\r?\n/).slice(-2).join(' | ');
        const reason = detail
          ? `cloudflared 启动异常退出（code=${code ?? 'null'}）：${detail.slice(0, 160)}`
          : `cloudflared 启动异常退出（code=${code ?? 'null'}, signal=${signal ?? 'null'}）`;
        void failStart(502, 'TUNNEL_START_FAILED', reason);
        return;
      }
      // 运行态意外退出：0ms 清白名单 + 强制吊销会话 + 断 WS + 写审计
      if (tunnelState === 'running') {
        clearTimers();
        clearActiveManagedTunnel();
        activeChild = null;
        revokeAllTunnelSessions({ recordAudit: false, detail: '隧道进程意外退出，已吊销全部会话' });
        tunnelState = 'error';
        publicUrl = null;
        hostname = null;
        startedAt = null;
        expiresAt = null;
        lastError = redactTunnelSecrets(
          `cloudflared 进程意外退出（code=${code ?? 'null'}, signal=${signal ?? 'null'}）`,
          activeSecrets,
        );
        activeSecrets = [];
        recordAuditEvent({
          event: 'tunnel_exited',
          source: 'system',
          maskedIp: null,
          uaSummary: null,
          detail: lastError,
        });
        notifyLocalStatus();
      }
    });

    startTimeoutTimer = setTimeout(() => {
      if (gen !== generation || settled) return;
      void failStart(504, 'TUNNEL_START_TIMEOUT', '等待公网隧道就绪超时（30 秒），已终止底层进程');
    }, START_TIMEOUT_MS);
    startTimeoutTimer.unref?.();
  });
}

export async function stopManagedTunnel() {
  if (startingInProgress || tunnelState === 'starting') {
    return {
      ok: false,
      status: 409,
      code: 'TUNNEL_BUSY',
      error: '隧道正在启动中，如需立即中断请使用紧急关停',
    };
  }
  return stopManagedTunnelInternal({
    emergency: false,
    auditEvent: 'tunnel_stopped',
    auditDetail: '手动停止公网隧道并吊销全部活跃会话',
  });
}

export async function emergencyStopManagedTunnel() {
  return stopManagedTunnelInternal({
    emergency: true,
    auditEvent: 'tunnel_emergency_stopped',
    auditDetail: '执行紧急熔断关停，已强杀隧道进程并踢出全部公网设备',
  });
}

// ── 退出钩子注册（release 异步释放 + kill/exit 同步兜底） ─────────────────────
registerShutdownTask(
  'cloudflared-tunnel-release',
  async () => {
    if (activeChild || tunnelState === 'running' || tunnelState === 'starting') {
      await stopManagedTunnelInternal({
        emergency: true,
        auditEvent: 'tunnel_stopped',
        auditDetail: '服务退出自动关闭公网隧道',
      });
    }
  },
  { phase: 'release' },
);
registerShutdownTask('cloudflared-tunnel-kill', forceKillSyncOnExit, { phase: 'kill' });
process.once('exit', forceKillSyncOnExit);
