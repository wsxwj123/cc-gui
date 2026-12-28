// r335: 远程开发机 SSH 主机持久化管理、~/.ssh 私钥安全枚举与受控只读探针服务。
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { atomicWriteJson } from '../utils/atomic-json.js';
import { parseSafeJsonObject } from '../utils/bundled-tools.js';
import { registerShutdownTask } from '../utils/shutdown.js';
import {
  buildCleanSshEnv,
  buildSshProbeArgs,
  classifySshProbeError,
  listSafeSshKeys,
  MAX_REMOTE_HOSTS,
  parseSshProbeStdout,
  resolveSshBinary,
  validateIdentityFile,
  validateRemoteHostPayload,
  validateRemoteWorkdir,
  validateSshHost,
  validateSshUsername,
} from '../utils/tunnel-ssh-guard.js';
import { taskkillExePath } from '../utils/win-cmd.js';

const MAX_CONFIG_BYTES = 512 * 1024; // 512 KiB
const MAX_CONCURRENT_PROBES = 3;
const PROBE_TIMEOUT_MS = 12_000;
const MAX_PROBE_STREAM_BYTES = 64 * 1024; // stdout / stderr 各限 64 KiB

function remoteHostsConfigPath() {
  return path.join(os.homedir(), '.claude-gui', 'remote-hosts.json');
}

// 串行写锁
let hostsWriteQueue = Promise.resolve();
function withHostsLock(fn) {
  const run = hostsWriteQueue.then(fn, fn);
  hostsWriteQueue = run.catch(() => {});
  return run;
}

// 进程内状态：探测结果缓存与在飞探针进程跟踪
const lastProbeMap = new Map();       // hostId -> ProbeResult
const activeHostProbes = new Set();   // hostId
const activeProbeProcs = new Set();   // ChildProcess

const STORED_HOST_KEYS = new Set([
  'id', 'alias', 'host', 'port', 'username', 'authMode',
  'identityFile', 'remoteWorkdir', 'hostKeyPolicy', 'createdAt', 'updatedAt',
]);
const STORED_HOST_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const STORED_CTRL_RE = /[\x00-\x1f\x7f]/;

function readHostsFileSync() {
  const filePath = remoteHostsConfigPath();
  let st;
  try {
    st = fs.lstatSync(filePath);
  } catch (err) {
    if (err?.code === 'ENOENT') return { ok: true, hosts: [] };
    return { ok: false, status: 409, code: 'SSH_CONFIG_CORRUPTED', error: '远程主机配置文件无法读取或已损坏' };
  }
  if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_CONFIG_BYTES) {
    return { ok: false, status: 409, code: 'SSH_CONFIG_CORRUPTED', error: '远程主机配置文件损坏或结构异常' };
  }
  let raw;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch {
    return { ok: false, status: 409, code: 'SSH_CONFIG_CORRUPTED', error: '无法读取远程主机配置文件' };
  }
  let parsed;
  try {
    parsed = parseSafeJsonObject(raw);
  } catch {
    return { ok: false, status: 409, code: 'SSH_CONFIG_CORRUPTED', error: '远程主机配置文件 JSON 已损坏，请手动修复或清理' };
  }
  if (!Array.isArray(parsed.hosts) || parsed.hosts.length > MAX_REMOTE_HOSTS) {
    return { ok: false, status: 409, code: 'SSH_CONFIG_CORRUPTED', error: '远程主机配置文件格式损坏（hosts 数组非法或超限）' };
  }
  const hosts = [];
  const seenIds = new Set();
  for (const item of parsed.hosts) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return { ok: false, status: 409, code: 'SSH_CONFIG_CORRUPTED', error: '远程主机配置文件条目损坏' };
    }
    for (const k of Object.keys(item)) {
      if (!STORED_HOST_KEYS.has(k)) {
        return { ok: false, status: 409, code: 'SSH_CONFIG_CORRUPTED', error: '远程主机配置文件包含非法未知字段' };
      }
    }
    if (typeof item.id !== 'string' || !STORED_HOST_ID_RE.test(item.id) || seenIds.has(item.id)) {
      return { ok: false, status: 409, code: 'SSH_CONFIG_CORRUPTED', error: '远程主机配置文件条目 id 非法或重复' };
    }
    seenIds.add(item.id);
    if (typeof item.alias !== 'string' || !item.alias.trim() || item.alias.trim().length > 40 || STORED_CTRL_RE.test(item.alias)) {
      return { ok: false, status: 409, code: 'SSH_CONFIG_CORRUPTED', error: '远程主机配置文件条目别名非法' };
    }
    const hostChk = validateSshHost(item.host);
    if (!hostChk.ok) {
      return { ok: false, status: 409, code: 'SSH_CONFIG_CORRUPTED', error: '远程主机配置文件条目主机地址非法' };
    }
    const userChk = validateSshUsername(item.username);
    if (!userChk.ok) {
      return { ok: false, status: 409, code: 'SSH_CONFIG_CORRUPTED', error: '远程主机配置文件条目用户名非法' };
    }
    if (typeof item.port !== 'number' || !Number.isInteger(item.port) || item.port < 1 || item.port > 65535) {
      return { ok: false, status: 409, code: 'SSH_CONFIG_CORRUPTED', error: '远程主机配置文件条目端口非法' };
    }
    if (item.authMode !== 'agent' && item.authMode !== 'key') {
      return { ok: false, status: 409, code: 'SSH_CONFIG_CORRUPTED', error: '远程主机配置文件包含非法认证模式' };
    }
    if (item.hostKeyPolicy !== undefined && item.hostKeyPolicy !== 'strict' && item.hostKeyPolicy !== 'accept-new') {
      return { ok: false, status: 409, code: 'SSH_CONFIG_CORRUPTED', error: '远程主机配置文件包含非法主机指纹策略' };
    }
    if (item.authMode === 'agent') {
      if (item.identityFile !== null && item.identityFile !== undefined && item.identityFile !== '') {
        return { ok: false, status: 409, code: 'SSH_CONFIG_CORRUPTED', error: '远程主机配置文件中 agent 模式不得包含私钥路径' };
      }
    } else {
      if (
        typeof item.identityFile !== 'string'
        || !item.identityFile
        || item.identityFile.length > 512
        || STORED_CTRL_RE.test(item.identityFile)
        || /^\s/.test(item.identityFile)
        || /[ .]$/.test(item.identityFile)
      ) {
        return { ok: false, status: 409, code: 'SSH_CONFIG_CORRUPTED', error: '远程主机配置文件条目私钥路径非法' };
      }
    }
    let normWorkdir = null;
    if (item.remoteWorkdir !== null && item.remoteWorkdir !== undefined && item.remoteWorkdir !== '') {
      const wdChk = validateRemoteWorkdir(item.remoteWorkdir);
      if (!wdChk.ok) {
        return { ok: false, status: 409, code: 'SSH_CONFIG_CORRUPTED', error: '远程主机配置文件条目远端工作目录非法' };
      }
      normWorkdir = wdChk.workdir;
    }
    if (item.createdAt !== undefined && (typeof item.createdAt !== 'number' || !Number.isFinite(item.createdAt))) {
      return { ok: false, status: 409, code: 'SSH_CONFIG_CORRUPTED', error: '远程主机配置文件时间戳字段非法' };
    }
    if (item.updatedAt !== undefined && (typeof item.updatedAt !== 'number' || !Number.isFinite(item.updatedAt))) {
      return { ok: false, status: 409, code: 'SSH_CONFIG_CORRUPTED', error: '远程主机配置文件时间戳字段非法' };
    }
    hosts.push({
      id: item.id,
      alias: item.alias.trim(),
      host: hostChk.host,
      port: item.port,
      username: userChk.username,
      authMode: item.authMode,
      identityFile: item.authMode === 'key' ? item.identityFile : null,
      remoteWorkdir: normWorkdir,
      hostKeyPolicy: item.hostKeyPolicy === 'strict' ? 'strict' : 'accept-new',
      createdAt: typeof item.createdAt === 'number' ? item.createdAt : Date.now(),
      updatedAt: typeof item.updatedAt === 'number' ? item.updatedAt : Date.now(),
    });
  }
  return { ok: true, hosts };
}

async function persistHosts(hosts) {
  await atomicWriteJson(
    remoteHostsConfigPath(),
    { version: 1, hosts },
    { mode: 0o600, dirMode: 0o700 },
  );
}

function toHostView(rec) {
  return {
    id: rec.id,
    alias: rec.alias,
    host: rec.host,
    port: rec.port,
    username: rec.username,
    authMode: rec.authMode,
    identityFile: rec.identityFile,
    remoteWorkdir: rec.remoteWorkdir,
    hostKeyPolicy: rec.hostKeyPolicy,
    createdAt: rec.createdAt,
    updatedAt: rec.updatedAt,
    lastProbe: lastProbeMap.get(rec.id) || null,
  };
}

export function getPublicSshBinaryInfo() {
  const bin = resolveSshBinary();
  return {
    available: Boolean(bin.available),
    source: bin.source,
    agentSupported: Boolean(bin.agentSupported),
  };
}

export function listRemoteHosts() {
  const loaded = readHostsFileSync();
  if (!loaded.ok) return loaded;
  return {
    ok: true,
    sshBinary: getPublicSshBinaryInfo(),
    maxHosts: MAX_REMOTE_HOSTS,
    hosts: loaded.hosts.map(toHostView),
  };
}

export function listAvailableSshKeys() {
  return {
    ok: true,
    keys: listSafeSshKeys(),
  };
}

export async function createRemoteHost(payload) {
  return withHostsLock(async () => {
    const loaded = readHostsFileSync();
    if (!loaded.ok) return loaded;

    const validated = validateRemoteHostPayload(payload, { isUpdate: false });
    if (!validated.ok) {
      return { ok: false, status: 400, code: validated.code, error: validated.error };
    }

    if (loaded.hosts.length >= MAX_REMOTE_HOSTS) {
      return {
        ok: false,
        status: 409,
        code: 'SSH_HOST_LIMIT_REACHED',
        error: `远程主机数量已达上限（${MAX_REMOTE_HOSTS} 台）`,
      };
    }

    const aliasKey = validated.value.alias.toLowerCase();
    if (loaded.hosts.some((h) => h.alias.toLowerCase() === aliasKey)) {
      return { ok: false, status: 409, code: 'SSH_ALIAS_DUPLICATE', error: '主机别名已存在，请更换其他别名' };
    }

    const now = Date.now();
    const record = {
      id: `ssh-${crypto.randomBytes(8).toString('hex')}`,
      ...validated.value,
      createdAt: now,
      updatedAt: now,
    };
    const nextHosts = [...loaded.hosts, record];
    await persistHosts(nextHosts);
    return { ok: true, status: 201, host: toHostView(record) };
  });
}

export async function updateRemoteHost(id, payload) {
  return withHostsLock(async () => {
    const loaded = readHostsFileSync();
    if (!loaded.ok) return loaded;

    const idx = loaded.hosts.findIndex((h) => h.id === id);
    if (idx < 0) {
      return { ok: false, status: 404, code: 'SSH_HOST_NOT_FOUND', error: '指定的远程主机不存在' };
    }
    const existing = loaded.hosts[idx];

    const validated = validateRemoteHostPayload(payload, { isUpdate: true, existing });
    if (!validated.ok) {
      return { ok: false, status: 400, code: validated.code, error: validated.error };
    }

    const aliasKey = validated.value.alias.toLowerCase();
    if (loaded.hosts.some((h, i) => i !== idx && h.alias.toLowerCase() === aliasKey)) {
      return { ok: false, status: 409, code: 'SSH_ALIAS_DUPLICATE', error: '主机别名已存在，请更换其他别名' };
    }

    const updated = {
      ...existing,
      ...validated.value,
      id: existing.id,
      createdAt: existing.createdAt,
      updatedAt: Date.now(),
    };
    const nextHosts = [...loaded.hosts];
    nextHosts[idx] = updated;
    await persistHosts(nextHosts);
    return { ok: true, status: 200, host: toHostView(updated) };
  });
}

export async function deleteRemoteHost(id) {
  return withHostsLock(async () => {
    const loaded = readHostsFileSync();
    if (!loaded.ok) return loaded;

    const idx = loaded.hosts.findIndex((h) => h.id === id);
    if (idx < 0) {
      return { ok: false, status: 404, code: 'SSH_HOST_NOT_FOUND', error: '指定的远程主机不存在' };
    }
    const nextHosts = loaded.hosts.filter((h) => h.id !== id);
    await persistHosts(nextHosts);
    lastProbeMap.delete(id);
    return { ok: true, id };
  });
}

/** 供内置终端托管 SSH 会话读取并实时复检主机、私钥与二进制可用性。 */
export function resolveRemoteHostForTerminal(id) {
  const loaded = readHostsFileSync();
  if (!loaded.ok) {
    return { ok: false, code: 'TERM_UNAVAILABLE', error: loaded.error };
  }
  const host = loaded.hosts.find((h) => h.id === id);
  if (!host) {
    return { ok: false, code: 'TERM_NOT_FOUND', error: '指定的远程主机不存在' };
  }
  const sshBin = resolveSshBinary();
  if (!sshBin.available || !sshBin.path) {
    return { ok: false, code: 'TERM_UNAVAILABLE', error: '本机未检测到可用的 OpenSSH 客户端' };
  }
  if (process.platform === 'win32' && sshBin.source === 'bundled-git' && host.authMode === 'agent') {
    return {
      ok: false,
      code: 'TERM_UNAVAILABLE',
      error: 'Windows 当前仅检测到内置 Git SSH，不支持对接系统 ssh-agent；请改用本机 ~/.ssh 私钥认证或启用系统原生 OpenSSH',
    };
  }
  let resolvedIdentityFile = null;
  if (host.authMode === 'key') {
    const idChk = validateIdentityFile(host.identityFile);
    if (!idChk.ok) {
      return { ok: false, code: 'TERM_INVALID_INPUT', error: idChk.error };
    }
    resolvedIdentityFile = idChk.resolvedPath;
  }
  const lastProbe = lastProbeMap.get(id) || null;
  const remoteIsNonPosix = Boolean(
    lastProbe
    && lastProbe.reachable === true
    && (lastProbe.os === null || /windows|mingw|msys|cygwin/i.test(String(lastProbe.os))),
  );
  return {
    ok: true,
    host,
    sshBin,
    resolvedIdentityFile,
    remoteIsNonPosix,
  };
}

// ── 探测子进程杀树与退出兜底 ─────────────────────────────────────────────────

function killProbeChildAsync(child) {
  if (!child || !child.pid) return;
  if (child.exitCode !== null || child.signalCode !== null) return;
  const pid = child.pid;
  if (process.platform === 'win32') {
    try {
      const killer = spawn(taskkillExePath(process.env), ['/F', '/T', '/PID', String(pid)], {
        stdio: 'ignore',
        windowsHide: true,
      });
      killer.once('error', () => {
        try { child.kill(); } catch {}
      });
      killer.unref?.();
    } catch {
      try { child.kill(); } catch {}
    }
    return;
  }
  try { process.kill(-pid, 'SIGTERM'); } catch {
    try { child.kill('SIGTERM'); } catch {}
  }
  const esc = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) {
      try { process.kill(-pid, 'SIGKILL'); } catch {
        try { child.kill('SIGKILL'); } catch {}
      }
    }
  }, 500);
  esc.unref?.();
}

function killAllActiveProbesSync() {
  for (const child of [...activeProbeProcs]) {
    if (!child || !child.pid || child.exitCode !== null || child.signalCode !== null) continue;
    const pid = child.pid;
    if (process.platform === 'win32') {
      try {
        execFileSync(taskkillExePath(process.env), ['/F', '/T', '/PID', String(pid)], {
          stdio: 'ignore',
          windowsHide: true,
          timeout: 1000,
        });
      } catch {
        try { child.kill(); } catch {}
      }
    } else {
      try { process.kill(-pid, 'SIGKILL'); } catch {
        try { child.kill('SIGKILL'); } catch {}
      }
    }
  }
  activeProbeProcs.clear();
}

registerShutdownTask('remote-hosts-probes', killAllActiveProbesSync, { phase: 'kill' });
process.once('exit', killAllActiveProbesSync);

/** 执行受控只读连通性与远端环境探测（同主机 409 / 全局 3 路 429 / 12s 硬超时）。 */
export async function probeRemoteHost(id) {
  const loaded = readHostsFileSync();
  if (!loaded.ok) return loaded;

  const host = loaded.hosts.find((h) => h.id === id);
  if (!host) {
    return { ok: false, status: 404, code: 'SSH_HOST_NOT_FOUND', error: '指定的远程主机不存在' };
  }
  if (activeHostProbes.has(id)) {
    return { ok: false, status: 409, code: 'SSH_PROBE_IN_PROGRESS', error: '该主机正在探测中，请稍候' };
  }
  if (activeHostProbes.size >= MAX_CONCURRENT_PROBES) {
    return { ok: false, status: 429, code: 'SSH_PROBE_BUSY', error: '同时进行的 SSH 探测已达上限（3 路），请稍后重试' };
  }

  const sshBin = resolveSshBinary();
  if (!sshBin.available || !sshBin.path) {
    return { ok: false, status: 503, code: 'SSH_BINARY_MISSING', error: '本机未检测到可用的 OpenSSH 客户端' };
  }

  let resolvedIdentityFile = null;
  let keyPermWarning = false;
  if (host.authMode === 'key') {
    const idChk = validateIdentityFile(host.identityFile);
    if (!idChk.ok) {
      return { ok: false, status: 400, code: 'SSH_UNSAFE_IDENTITY_PATH', error: idChk.error };
    }
    resolvedIdentityFile = idChk.resolvedPath;
    keyPermWarning = Boolean(idChk.permWarning);
  }

  // Windows 仅检测到内置 Git SSH 且选 agent：立即结构化返回不支持代理
  if (process.platform === 'win32' && sshBin.source === 'bundled-git' && host.authMode === 'agent') {
    const res = {
      at: Date.now(),
      reachable: false,
      latencyMs: 0,
      os: null,
      claude: { installed: null, version: null },
      workdir: { configured: host.remoteWorkdir || null, status: 'unknown' },
      keyPermWarning: false,
      errorCode: 'SSH_AGENT_UNSUPPORTED_ON_GIT_SSH',
      error: 'Windows 当前仅检测到内置 Git SSH，不支持对接系统 ssh-agent；请改用本机 ~/.ssh 私钥认证或启用 Windows 原生 OpenSSH 客户端',
    };
    lastProbeMap.set(id, res);
    return { ok: true, id, ...res };
  }

  activeHostProbes.add(id);
  const startedAt = Date.now();

  try {
    const args = buildSshProbeArgs(host, { resolvedIdentityFile });
    const env = buildCleanSshEnv(process.env, { authMode: host.authMode, isTerminal: false });

    const runResult = await new Promise((resolve) => {
      let stdoutChunks = [];
      let stderrChunks = [];
      let stdoutBytes = 0;
      let stderrBytes = 0;
      let timedOut = false;
      let settled = false;

      let child;
      try {
        child = spawn(sshBin.path, args, {
          cwd: os.homedir(),
          env,
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
          detached: process.platform !== 'win32',
        });
      } catch (err) {
        return resolve({
          timedOut: false,
          exitCode: -1,
          stdout: '',
          stderr: err?.message || 'spawn failed',
        });
      }

      activeProbeProcs.add(child);
      const finish = (exitCode) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        activeProbeProcs.delete(child);
        resolve({
          timedOut,
          exitCode,
          stdout: Buffer.concat(stdoutChunks).toString('utf8'),
          stderr: Buffer.concat(stderrChunks).toString('utf8'),
        });
      };

      const appendCapped = (chunks, currentBytes, chunk) => {
        if (currentBytes >= MAX_PROBE_STREAM_BYTES) return currentBytes;
        const remain = MAX_PROBE_STREAM_BYTES - currentBytes;
        const slice = chunk.length > remain ? chunk.subarray(0, remain) : chunk;
        chunks.push(slice);
        return currentBytes + slice.length;
      };

      child.stdout?.on('data', (chunk) => {
        stdoutBytes = appendCapped(stdoutChunks, stdoutBytes, chunk);
      });
      child.stderr?.on('data', (chunk) => {
        stderrBytes = appendCapped(stderrChunks, stderrBytes, chunk);
      });

      child.once('error', (err) => {
        stderrBytes = appendCapped(stderrChunks, stderrBytes, Buffer.from(String(err?.message || 'ssh spawn error')));
        finish(-1);
      });
      child.once('close', (code) => {
        finish(typeof code === 'number' ? code : -1);
      });

      const timer = setTimeout(() => {
        timedOut = true;
        killProbeChildAsync(child);
        // 兜底防子进程句柄迟迟不关闭
        const fallback = setTimeout(() => finish(-1), 800);
        fallback.unref?.();
      }, PROBE_TIMEOUT_MS);
      timer.unref?.();
    });

    const latencyMs = Math.max(0, Date.now() - startedAt);
    const parsedOut = parseSshProbeStdout(runResult.stdout, {
      configuredWorkdir: host.remoteWorkdir || null,
    });

    let probeResult;
    if (!runResult.timedOut && parsedOut.anchored) {
      probeResult = {
        at: Date.now(),
        reachable: true,
        latencyMs,
        os: parsedOut.os,
        claude: parsedOut.claude,
        workdir: parsedOut.workdir,
        keyPermWarning,
        errorCode: null,
        error: null,
      };
    } else {
      const classified = classifySshProbeError(runResult.stderr, {
        timedOut: runResult.timedOut,
        hostKeyPolicy: host.hostKeyPolicy,
      });
      probeResult = {
        at: Date.now(),
        reachable: false,
        latencyMs,
        os: null,
        claude: { installed: null, version: null },
        workdir: {
          configured: host.remoteWorkdir || null,
          status: host.remoteWorkdir ? 'unknown' : 'not_configured',
        },
        keyPermWarning: keyPermWarning || classified.errorCode === 'SSH_KEY_PERMISSIONS',
        errorCode: classified.errorCode,
        error: classified.error,
      };
    }

    lastProbeMap.set(id, probeResult);
    return { ok: true, id, ...probeResult };
  } finally {
    activeHostProbes.delete(id);
  }
}
