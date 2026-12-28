// r335-cloudflared-tunnel-and-remote-host 纯黑盒验收公共脚手架（零内部模块导入，不 mock 内部层）。
// 隔离纪律：
// 1. 严格独占 6741–6769 端口段，硬拒 6677 / 6689 / 6710 / 8788 / 8789 / 8790 / 8798 / 8799
// 2. 所有临时 HOME / USERPROFILE、日志、PID、假可执行文件与 Playwright 输出位于 /private/var/tmp/cgui-r335-*
// 3. 全程纯离线：通过隔离 PATH 注入 fake-cloudflared / fake-ssh，绝不触发真实外网隧道或远程 SSH
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const SUITE_DIR = __dirname;
export const WORKTREE = path.resolve(__dirname, '..', '..', '..');
export const SERVER_ENTRY = path.join(WORKTREE, 'server', 'index.js');
export const FAKE_CF_SCRIPT = path.join(SUITE_DIR, 'fake-cloudflared.mjs');
export const FAKE_SSH_SCRIPT = path.join(SUITE_DIR, 'fake-ssh.mjs');

export const PROTECTED_PORTS = new Set([6677, 6689, 6710, 8788, 8789, 8790, 8798, 8799]);
export const PORT_MIN = 6741;
export const PORT_MAX = 6769;

const allocatedPorts = new Set();
const activeChildPids = new Set();

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
export const uniq = (prefix = '') => `${prefix}${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;

// 本机非回环 IPv4（用于测非回环无 Host 403 与局域网兼容回归）
export const LAN_IP = (() => {
  for (const [name, addrs] of Object.entries(os.networkInterfaces())) {
    if (!/^(en|eth|wlan)\d*/i.test(name)) continue;
    for (const a of addrs || []) {
      if (a.family === 'IPv4' && !a.internal) return a.address;
    }
  }
  return null;
})();

process.on('exit', () => {
  for (const pid of activeChildPids) {
    try { process.kill(-pid, 'SIGKILL'); } catch { /* 忽略 */ }
    try { process.kill(pid, 'SIGKILL'); } catch { /* 忽略 */ }
  }
});

export function assertSafePort(port, label = 'port', { requireRange = true } = {}) {
  const n = Number(port);
  assert.ok(Number.isInteger(n) && n > 0 && n < 65536, `${label}: 端口应为合法正整数，实际 ${port}`);
  assert.ok(!PROTECTED_PORTS.has(n), `${label}: 严禁触碰受保护端口 ${n}`);
  if (requireRange) {
    assert.ok(n >= PORT_MIN && n <= PORT_MAX, `${label}: 端口必须在 ${PORT_MIN}–${PORT_MAX} 区间内，实际 ${n}`);
  }
  return n;
}

export async function findFreePort(host = '127.0.0.1') {
  const candidates = [];
  for (let p = PORT_MIN; p <= PORT_MAX; p += 1) {
    if (!PROTECTED_PORTS.has(p) && !allocatedPorts.has(p)) candidates.push(p);
  }
  const offset = candidates.length ? Math.floor(Math.random() * candidates.length) : 0;
  for (let i = 0; i < candidates.length; i += 1) {
    const port = candidates[(offset + i) % candidates.length];
    const ok = await new Promise((resolve) => {
      const s = net.createServer();
      s.once('error', () => resolve(false));
      s.listen(port, host, () => s.close(() => resolve(true)));
    });
    if (ok) {
      allocatedPorts.add(port);
      return port;
    }
  }
  throw new Error(`端口段 ${PORT_MIN}–${PORT_MAX} 内无可用空闲端口`);
}

export function releasePort(port) {
  allocatedPorts.delete(Number(port));
}

function recordPid(name, pid) {
  if (!pid) return;
  activeChildPids.add(pid);
  const pf = process.env.R335_PIDFILE;
  if (pf) {
    try { fs.appendFileSync(pf, `${name} ${pid}\n`); } catch { /* 忽略 */ }
  }
}

function removePid(pid) {
  activeChildPids.delete(pid);
}

export function makeRunDir(tag = 'run') {
  const rootEnv = process.env.R335_RUN_ROOT;
  const base = (rootEnv && fs.existsSync(rootEnv))
    ? rootEnv
    : (fs.existsSync('/private/var/tmp') ? '/private/var/tmp' : fs.realpathSync(os.tmpdir()));
  const dir = fs.mkdtempSync(path.join(base, `cgui-r335-${tag}-`));
  fs.mkdirSync(path.join(dir, 'home', '.claude', 'projects'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'home', '.claude-gui'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'home', '.ssh'), { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.join(dir, 'home', 'work'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'tmp'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'fakebin'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'fake-remote'), { recursive: true });
  return dir;
}

export function rmDirSafe(dir) {
  if (!dir) return;
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  } catch { /* 忽略清理竞态 */ }
}

function escapeSbString(s) {
  return String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function shellSingleQuote(s) {
  return `'${String(s).replace(/'/g, "'\\''")}'`;
}

function collectCloudflaredDenyPaths() {
  const candidates = new Set([
    '/opt/homebrew/bin/cloudflared',
    '/usr/local/bin/cloudflared',
    '/usr/bin/cloudflared',
    '/bin/cloudflared',
    '/opt/local/bin/cloudflared',
  ]);
  for (const dir of String(process.env.PATH || '').split(path.delimiter).filter(Boolean)) {
    candidates.add(path.join(dir, 'cloudflared'));
  }
  const bundledRoot = path.join(WORKTREE, 'vendor', 'bundled-runtime');
  if (fs.existsSync(bundledRoot)) {
    const stack = [bundledRoot];
    while (stack.length) {
      const cur = stack.pop();
      let entries = [];
      try { entries = fs.readdirSync(cur, { withFileTypes: true }); } catch { continue; }
      for (const ent of entries) {
        const full = path.join(cur, ent.name);
        if (ent.isDirectory()) {
          stack.push(full);
        } else if (ent.name === 'cloudflared') {
          candidates.add(full);
        }
      }
    }
  }
  const resolved = new Set();
  for (const p of candidates) {
    if (!p || !path.isAbsolute(p)) continue;
    resolved.add(p);
    try {
      const real = fs.realpathSync(p);
      if (real && path.isAbsolute(real)) resolved.add(real);
    } catch { /* 路径不存在时仍保留原字面路径 */ }
  }
  return [...resolved];
}

function maybeCreateSandboxProfile(runDir, { omitCloudflared = false } = {}) {
  if (process.platform !== 'darwin') return null;
  try {
    execFileSync('/usr/bin/sandbox-exec', ['-p', '(version 1)(allow default)', '/usr/bin/true'], { stdio: 'ignore' });
  } catch {
    return null;
  }
  const lines = ['(version 1)', '(allow default)'];
  for (const p of PROTECTED_PORTS) {
    lines.push(`(deny network-outbound (remote ip "*:${p}"))`);
  }
  if (omitCloudflared) {
    for (const p of collectCloudflaredDenyPaths()) {
      lines.push(`(deny file-read* process-exec (literal "${escapeSbString(p)}"))`);
    }
  }
  const file = path.join(runDir, omitCloudflared ? 'deny-protected-ports-nocf.sb' : 'deny-protected-ports.sb');
  fs.writeFileSync(file, `${lines.join('\n')}\n`);
  return file;
}

function writeExecShim(destPath, scriptPath, shimEnv = {}) {
  const lines = ['#!/bin/sh'];
  for (const [k, v] of Object.entries(shimEnv || {})) {
    if (v === undefined || v === null || v === '') continue;
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) {
      throw new Error(`非法 shim 环境变量名: ${k}`);
    }
    lines.push(`export ${k}=${shellSingleQuote(v)}`);
  }
  lines.push(`exec ${shellSingleQuote(process.execPath)} ${shellSingleQuote(scriptPath)} "$@"`);
  fs.writeFileSync(destPath, `${lines.join('\n')}\n`, { mode: 0o755 });
  fs.chmodSync(destPath, 0o755);
}

/** 构造不含指定二进制的纯净 PATH 目录，用于离线测试 BINARY_MISSING */
function buildFilteredBinDir(runDir, excludedNames = []) {
  const dir = path.join(runDir, `cleanbin-${excludedNames.join('_') || 'base'}`);
  fs.mkdirSync(dir, { recursive: true });
  const exclude = new Set(excludedNames);
  const essential = ['sh', 'bash', 'env', 'ps', 'kill', 'pgrep', 'pkill', 'uname', 'ls', 'cat', 'chmod', 'mkdir', 'rm', 'which', 'dirname', 'basename', 'id', 'sleep', 'true', 'false'];
  const searchDirs = ['/bin', '/usr/bin', '/opt/homebrew/bin', '/usr/local/bin'];
  // 链接当前 node
  try {
    fs.symlinkSync(process.execPath, path.join(dir, 'node'));
  } catch { /* 已存在 */ }
  for (const name of essential) {
    if (exclude.has(name)) continue;
    for (const d of searchDirs) {
      const full = path.join(d, name);
      if (fs.existsSync(full)) {
        try { fs.symlinkSync(full, path.join(dir, name)); } catch { /* 已存在 */ }
        break;
      }
    }
  }
  return dir;
}

/**
 * 启动完全隔离的真实 server/index.js 子进程（端口 6741–6769）。
 * 默认在 PATH 前置离线 fake-cloudflared 与 fake-ssh；
 * 可选 omitCloudflared / omitSsh 用于测试 503 BINARY_MISSING。
 */
export async function startIsolatedServer({
  tag = 'srv',
  host = '127.0.0.1',
  existingRunDir = null,
  enableFakeCloudflared = true,
  enableFakeSsh = true,
  omitCloudflared = false,
  omitSsh = false,
  extraEnv = {},
} = {}) {
  const ownsDir = !existingRunDir;
  const runDir = existingRunDir || makeRunDir(tag);
  const home = path.join(runDir, 'home');
  const tmpDir = path.join(runDir, 'tmp');
  const fakebin = path.join(runDir, 'fakebin');
  const fakeRemoteRoot = path.join(runDir, 'fake-remote');

  const cfStatePath = path.join(runDir, 'fake-cf-state.json');
  const cfCallsPath = path.join(runDir, 'fake-cf-calls.log');
  const cfPidsPath = path.join(runDir, 'fake-cf-pids.log');
  const sshStatePath = path.join(runDir, 'fake-ssh-state.json');
  const sshCallsPath = path.join(runDir, 'fake-ssh-calls.log');
  const sshPidsPath = path.join(runDir, 'fake-ssh-pids.log');

  if (!fs.existsSync(cfStatePath)) fs.writeFileSync(cfStatePath, JSON.stringify({ mode: 'quick-ok' }));
  if (!fs.existsSync(cfCallsPath)) fs.writeFileSync(cfCallsPath, '');
  if (!fs.existsSync(cfPidsPath)) fs.writeFileSync(cfPidsPath, '');
  if (!fs.existsSync(sshStatePath)) fs.writeFileSync(sshStatePath, JSON.stringify({ default: { os: 'Linux', claudeVersion: '2.1.358' }, hosts: {} }));
  if (!fs.existsSync(sshCallsPath)) fs.writeFileSync(sshCallsPath, '');
  if (!fs.existsSync(sshPidsPath)) fs.writeFileSync(sshPidsPath, '');

  // 预写当前版本号避免更新说明弹窗干扰 UI
  const prefsPath = path.join(home, '.claude-gui', 'prefs.json');
  if (!fs.existsSync(prefsPath)) {
    let ver = '0.0.0';
    try { ver = JSON.parse(fs.readFileSync(path.join(WORKTREE, 'package.json'), 'utf8')).version || ver; } catch { /* 忽略 */ }
    fs.writeFileSync(prefsPath, `${JSON.stringify({ releaseNotesSeen: ver })}\n`);
  }
  const permFlag = path.join(home, '.claude-gui', 'permission-guide-shown.flag');
  if (!fs.existsSync(permFlag)) {
    fs.writeFileSync(permFlag, `${new Date().toISOString()}\n`);
  }
  // 本机主仓含 gitignored 的 *.local.js 时不会自动生默认密码，HOST=0.0.0.0 会按安全红线回落 127.0.0.1；
  // 显式请求绑定 0.0.0.0 的隔离测试实例预先写入临时测试密码哈希，保证公开/本机双环境一致可绑 LAN。
  const netCfgPath = path.join(home, '.claude-gui', 'network.json');
  if (host === '0.0.0.0' && !fs.existsSync(netCfgPath)) {
    const salt = crypto.randomBytes(16).toString('hex');
    const hash = crypto.scryptSync('r335-lan-init-pass', salt, 64).toString('hex');
    fs.writeFileSync(netCfgPath, `${JSON.stringify({
      host: '0.0.0.0',
      passwordHash: { salt, hash },
      defaultPassword: true,
      passwordStrong: false,
    }, null, 2)}\n`, { mode: 0o600 });
  }

  // 在 shim 脚本内部自导出控制文件路径，完全不依赖被测服务向子进程透传自定义环境变量
  const cfShimEnv = {
    R335_FAKE_CF_STATE: cfStatePath,
    R335_FAKE_CF_CALLS: cfCallsPath,
    R335_FAKE_CF_PIDS: cfPidsPath,
    ...(process.env.R335_PIDFILE ? { R335_PIDFILE: process.env.R335_PIDFILE } : {}),
  };
  const sshShimEnv = {
    R335_FAKE_SSH_STATE: sshStatePath,
    R335_FAKE_SSH_CALLS: sshCallsPath,
    R335_FAKE_SSH_PIDS: sshPidsPath,
    R335_FAKE_REMOTE_ROOT: fakeRemoteRoot,
    ...(process.env.R335_PIDFILE ? { R335_PIDFILE: process.env.R335_PIDFILE } : {}),
  };

  if (enableFakeCloudflared && !omitCloudflared) {
    writeExecShim(path.join(fakebin, 'cloudflared'), FAKE_CF_SCRIPT, cfShimEnv);
  }
  if (enableFakeSsh && !omitSsh) {
    writeExecShim(path.join(fakebin, 'ssh'), FAKE_SSH_SCRIPT, sshShimEnv);
  }

  const port = await findFreePort(host === '0.0.0.0' ? '0.0.0.0' : '127.0.0.1');
  const oaProxyPort = await findFreePort();
  const anProxyPort = await findFreePort();
  const gmProxyPort = await findFreePort();
  const logPath = path.join(runDir, `server-${port}.log`);
  const logFd = fs.openSync(logPath, 'a');

  const env = { ...process.env };
  for (const k of Object.keys(env)) {
    if (/^(anthropic_|claude_code_|claude_config_dir|http_proxy|https_proxy|all_proxy|no_proxy|node_use_env_proxy|node_extra_ca_certs|cgui_|ccgui_|openai_api_key|openai_proxy_port|anthropic_proxy_port|gemini_proxy_port|host|port|tunnel_hostname|tunnel_token)/i.test(k)) {
      delete env[k];
    }
  }

  let effectivePath = `${fakebin}:${env.PATH || '/usr/bin:/bin'}`;
  if (omitCloudflared || omitSsh) {
    const cleanDir = buildFilteredBinDir(runDir, [
      ...(omitCloudflared ? ['cloudflared'] : []),
      ...(omitSsh ? ['ssh'] : []),
    ]);
    // 仍把未被 omit 的假二进制放进来
    if (!omitCloudflared && enableFakeCloudflared) {
      writeExecShim(path.join(cleanDir, 'cloudflared'), FAKE_CF_SCRIPT, cfShimEnv);
    }
    if (!omitSsh && enableFakeSsh) {
      writeExecShim(path.join(cleanDir, 'ssh'), FAKE_SSH_SCRIPT, sshShimEnv);
    }
    effectivePath = cleanDir;
  }

  Object.assign(env, {
    HOME: home,
    USERPROFILE: home,
    CU_TEST_HOME: home,
    APPDATA: path.join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    TMPDIR: tmpDir,
    TEMP: tmpDir,
    TMP: tmpDir,
    PATH: effectivePath,
    PORT: String(port),
    HOST: host,
    OPENAI_PROXY_PORT: String(oaProxyPort),
    ANTHROPIC_PROXY_PORT: String(anProxyPort),
    CGUI_GEMINI_PROXY_PORT: String(gmProxyPort),
    CGUI_DISABLE_FILE_WATCHER: '1',
    CGUI_OPEN_BROWSER: '0',
    DISABLE_AUTOUPDATER: '1',
    NO_PROXY: '127.0.0.1,localhost,::1',
    no_proxy: '127.0.0.1,localhost,::1',
    ...extraEnv,
  });

  const sbProfile = maybeCreateSandboxProfile(runDir, { omitCloudflared });
  const cmd = sbProfile ? '/usr/bin/sandbox-exec' : process.execPath;
  const args = sbProfile ? ['-f', sbProfile, process.execPath, SERVER_ENTRY] : [SERVER_ENTRY];

  const child = spawn(cmd, args, {
    cwd: WORKTREE,
    env,
    stdio: ['ignore', logFd, logFd],
  });
  recordPid(`server-${port}`, child.pid);

  const baseURL = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 25_000;
  let ready = false;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) break;
    try {
      const res = await httpRaw(port, { method: 'GET', path: '/api/health', timeoutMs: 1200 });
      if (res.status === 200) { ready = true; break; }
    } catch { /* 等待启动 */ }
    await sleep(150);
  }
  if (!ready) {
    let tail = '';
    try { tail = fs.readFileSync(logPath, 'utf8').slice(-1800); } catch { /* 忽略 */ }
    try { child.kill('SIGKILL'); } catch { /* 忽略 */ }
    removePid(child.pid);
    try { fs.closeSync(logFd); } catch { /* 忽略 */ }
    releasePort(port);
    releasePort(oaProxyPort);
    releasePort(anProxyPort);
    releasePort(gmProxyPort);
    if (ownsDir) rmDirSafe(runDir);
    throw new Error(`隔离后端启动失败 (:${port})：${tail}`);
  }

  function parsePidLog(p) {
    try {
      return fs.readFileSync(p, 'utf8')
        .split('\n')
        .map((line) => Number(line.trim().split(/\s+/).pop()))
        .filter((n) => Number.isInteger(n) && n > 1);
    } catch {
      return [];
    }
  }

  function parseJsonLines(p) {
    try {
      return fs.readFileSync(p, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((l) => { try { return JSON.parse(l); } catch { return null; } })
        .filter(Boolean);
    } catch {
      return [];
    }
  }

  return {
    runDir,
    home,
    tmpDir,
    workDir: path.join(home, 'work'),
    sshDir: path.join(home, '.ssh'),
    guiDir: path.join(home, '.claude-gui'),
    fakeRemoteRoot,
    port,
    host,
    baseURL,
    logPath,
    pid: child.pid,
    sandboxActive: Boolean(sbProfile),
    tunnelConfigPath: path.join(home, '.claude-gui', 'tunnel-config.json'),
    remoteHostsPath: path.join(home, '.claude-gui', 'remote-hosts.json'),
    networkConfigPath: path.join(home, '.claude-gui', 'network.json'),
    api(method, reqPath, body, headers = {}) {
      return httpRaw(port, {
        method,
        path: reqPath,
        body,
        headers: {
          ...(body !== undefined && !Object.keys(headers).some((k) => k.toLowerCase() === 'content-type')
            ? { 'Content-Type': 'application/json' }
            : {}),
          ...headers,
        },
      });
    },
    setFakeCfState(next) {
      fs.writeFileSync(cfStatePath, JSON.stringify(next || {}, null, 2));
    },
    readFakeCfCalls() { return parseJsonLines(cfCallsPath); },
    clearFakeCfCalls() { fs.writeFileSync(cfCallsPath, ''); },
    readFakeCfPids() { return parsePidLog(cfPidsPath); },
    clearFakeCfPids() { fs.writeFileSync(cfPidsPath, ''); },
    setFakeSshState(next) {
      fs.writeFileSync(sshStatePath, JSON.stringify(next || {}, null, 2));
    },
    readFakeSshCalls() { return parseJsonLines(sshCallsPath); },
    clearFakeSshCalls() { fs.writeFileSync(sshCallsPath, ''); },
    readFakeSshPids() { return parsePidLog(sshPidsPath); },
    clearFakeSshPids() { fs.writeFileSync(sshPidsPath, ''); },
    readLogs() {
      try { return fs.readFileSync(logPath, 'utf8'); } catch { return ''; }
    },
    async stop({ cleanupDir = ownsDir } = {}) {
      if (child.exitCode === null) {
        const kids = spawnSync('pgrep', ['-P', String(child.pid)], { encoding: 'utf8' });
        for (const c of String(kids.stdout || '').split('\n').filter(Boolean)) {
          try { process.kill(Number(c), 'SIGTERM'); } catch { /* 忽略 */ }
        }
        try { child.kill('SIGTERM'); } catch { /* 忽略 */ }
        const end = Date.now() + 4500;
        while (child.exitCode === null && Date.now() < end) await sleep(80);
        if (child.exitCode === null) {
          for (const c of String(kids.stdout || '').split('\n').filter(Boolean)) {
            try { process.kill(Number(c), 'SIGKILL'); } catch { /* 忽略 */ }
          }
          try { child.kill('SIGKILL'); } catch { /* 忽略 */ }
        }
      }
      // 兜底回收假桩可能遗留的任何测试子进程（断言进程树已在测试用例内完成）
      for (const p of [...parsePidLog(cfPidsPath), ...parsePidLog(sshPidsPath)]) {
        try { process.kill(p, 'SIGKILL'); } catch { /* 已退出 */ }
      }
      removePid(child.pid);
      try { fs.closeSync(logFd); } catch { /* 忽略 */ }
      releasePort(port);
      releasePort(oaProxyPort);
      releasePort(anProxyPort);
      releasePort(gmProxyPort);
      if (cleanupDir) rmDirSafe(runDir);
    },
  };
}

/** 通过 node:http 发原始请求（完整保留自定义 Host / Origin / Cookie / CF-* 头） */
export function httpRaw(port, {
  target = '127.0.0.1',
  method = 'GET',
  path: reqPath = '/',
  body,
  headers = {},
  timeoutMs = 20_000,
} = {}) {
  assertSafePort(port, 'httpRaw 目标端口', { requireRange: true });
  const payload = body === undefined
    ? null
    : (Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8'));
  return new Promise((resolve, reject) => {
    let settled = false;
    const reqHeaders = { Connection: 'close', ...headers };
    if (payload !== null && !Object.keys(reqHeaders).some((k) => k.toLowerCase() === 'content-length')) {
      reqHeaders['Content-Length'] = String(payload.length);
    }
    const req = http.request({
      host: target,
      port,
      agent: false,
      method,
      path: reqPath,
      headers: reqHeaders,
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const buf = Buffer.concat(chunks);
        const text = buf.toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { /* 非 JSON */ }
        resolve({ status: res.statusCode, headers: res.headers, buf, text, json });
      });
      res.on('error', (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      });
    });
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      req.destroy(new Error(`HTTP 请求 ${target}:${port}${reqPath} 超时 (${timeoutMs}ms)`));
      reject(new Error(`HTTP 请求 ${target}:${port}${reqPath} 超时 (${timeoutMs}ms)`));
    }, timeoutMs);
    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    if (payload !== null) req.end(payload);
    else req.end();
  });
}

/** 直接走原始 TCP socket 发送未标准化请求行（测绝对 URI、# 片段、反斜杠、HTTP/1.0 缺 Host） */
export function rawTcpRequest(port, rawRequest, { target = '127.0.0.1', timeoutMs = 6000 } = {}) {
  assertSafePort(port, 'rawTcpRequest 目标端口', { requireRange: true });
  return new Promise((resolve, reject) => {
    let settled = false;
    const sock = net.connect(port, target, () => {
      sock.write(rawRequest);
    });
    const chunks = [];
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      sock.destroy();
      reject(new Error(`原始 TCP 请求 ${target}:${port} 超时`));
    }, timeoutMs);
    sock.on('data', (c) => chunks.push(c));
    sock.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    sock.on('end', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const raw = Buffer.concat(chunks).toString('utf8');
      const sepIdx = raw.indexOf('\r\n\r\n');
      const head = sepIdx >= 0 ? raw.slice(0, sepIdx) : raw;
      const bodyText = sepIdx >= 0 ? raw.slice(sepIdx + 4) : '';
      const statusLine = head.split('\r\n')[0] || '';
      const m = statusLine.match(/^HTTP\/\d\.\d\s+(\d+)/);
      const headers = {};
      for (const line of head.split('\r\n').slice(1)) {
        const idx = line.indexOf(':');
        if (idx > 0) {
          headers[line.slice(0, idx).trim().toLowerCase()] = line.slice(idx + 1).trim();
        }
      }
      // 兼容 chunked 解码便于提取 JSON
      let decodedBody = bodyText;
      if ((headers['transfer-encoding'] || '').toLowerCase().includes('chunked')) {
        decodedBody = decodeChunked(bodyText);
      }
      let json = null;
      try { json = JSON.parse(decodedBody); } catch { /* 非 JSON */ }
      resolve({ status: m ? Number(m[1]) : null, headers, text: decodedBody, json, raw });
    });
  });
}

function decodeChunked(s) {
  let out = '';
  let i = 0;
  while (i < s.length) {
    const crlf = s.indexOf('\r\n', i);
    if (crlf < 0) break;
    const size = parseInt(s.slice(i, crlf).trim().split(';')[0], 16);
    if (!Number.isFinite(size) || size <= 0) break;
    const start = crlf + 2;
    out += s.slice(start, start + size);
    i = start + size + 2;
  }
  return out || s;
}

/** 构造模拟 Cloudflare 边缘隧道请求头 */
export function tunnelHeaders(hostname, {
  cfIp = '203.0.113.19',
  visitorScheme = 'https',
  origin = `https://${hostname}`,
  ua = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1',
  cookie = null,
  extra = {},
} = {}) {
  const h = {
    Host: hostname,
    'CF-Ray': `r335-${crypto.randomBytes(4).toString('hex')}-HKG`,
    'CF-Connecting-IP': cfIp,
    'User-Agent': ua,
  };
  if (visitorScheme !== null) {
    h['CF-Visitor'] = JSON.stringify({ scheme: visitorScheme });
  }
  if (origin !== null) {
    h.Origin = origin;
  }
  if (cookie) {
    h.Cookie = cookie;
  }
  return { ...h, ...extra };
}

/** 解析 Set-Cookie 中的登录会话 Cookie 属性 */
export function parseAuthSetCookie(headers) {
  const raw = headers?.['set-cookie'];
  const list = Array.isArray(raw) ? raw : (raw ? [raw] : []);
  // 匹配包含 cgui/session/token 等名称或任意第一条非空登录 Set-Cookie
  const line = list.find((c) => /cgui_token=|cgui_session=|session=/i.test(c)) || list[0] || '';
  if (!line) return { raw: '', pair: null, name: null, value: null, maxAge: null, httpOnly: false, secure: false, sameSite: null, path: null };
  const parts = line.split(';').map((s) => s.trim());
  const first = parts[0] || '';
  const eq = first.indexOf('=');
  const name = eq > 0 ? first.slice(0, eq) : null;
  const value = eq > 0 ? first.slice(eq + 1) : null;
  let maxAge = null;
  let httpOnly = false;
  let secure = false;
  let sameSite = null;
  let cookiePath = null;
  for (const attr of parts.slice(1)) {
    const low = attr.toLowerCase();
    if (low === 'httponly') httpOnly = true;
    else if (low === 'secure') secure = true;
    else if (low.startsWith('max-age=')) maxAge = Number(attr.slice(8));
    else if (low.startsWith('samesite=')) sameSite = attr.slice(9);
    else if (low.startsWith('path=')) cookiePath = attr.slice(5);
  }
  return {
    raw: line,
    pair: name && value !== null ? `${name}=${value}` : null,
    name,
    value,
    maxAge,
    httpOnly,
    secure,
    sameSite,
    path: cookiePath,
  };
}

/** 经隧道域名执行 POST /api/login */
export async function tunnelLogin(port, hostname, password, opts = {}) {
  const headers = {
    'Content-Type': 'application/json',
    ...tunnelHeaders(hostname, opts),
  };
  const res = await httpRaw(port, {
    method: 'POST',
    path: '/api/login',
    body: { password },
    headers,
  });
  const cookie = parseAuthSetCookie(res.headers);
  return { ...res, cookie };
}

/** 测试 WebSocket 握手是否能升级成功（用于验证握手拒绝） */
export function wsHandshakeAttempt(port, { target = '127.0.0.1', path: wsPath = '/ws', headers = {}, timeoutMs = 4500 } = {}) {
  assertSafePort(port, 'wsHandshakeAttempt 目标端口', { requireRange: true });
  return new Promise((resolve) => {
    let settled = false;
    const done = (v) => {
      if (settled) return;
      settled = true;
      try { ws.terminate(); } catch { /* 忽略 */ }
      resolve(v);
    };
    const ws = new WebSocket(`ws://${target}:${port}${wsPath}`, {
      headers,
      handshakeTimeout: timeoutMs,
    });
    ws.once('open', () => done({ upgraded: true, statusCode: 101 }));
    ws.once('unexpected-response', (_req, res) => done({ upgraded: false, statusCode: res.statusCode }));
    ws.once('error', (err) => done({ upgraded: false, error: String(err?.message || err) }));
  });
}

/** 建立真实 WebSocket 连接并提供消息队列/关闭监听助手 */
export function openWs(port, { target = '127.0.0.1', path: wsPath = '/ws', headers = {}, timeoutMs = 6000 } = {}) {
  assertSafePort(port, 'openWs 目标端口', { requireRange: true });
  return new Promise((resolve, reject) => {
    const messages = [];
    const waiters = [];
    let closed = false;
    let closeInfo = null;
    const closeWaiters = [];

    const ws = new WebSocket(`ws://${target}:${port}${wsPath}`, {
      headers,
      handshakeTimeout: timeoutMs,
    });

    const onOpen = () => {
      ws.off('error', onInitErr);
      ws.off('unexpected-response', onUnexpected);
      resolve({
        ws,
        messages,
        isClosed: () => closed,
        closeInfo: () => closeInfo,
        send(obj) {
          ws.send(typeof obj === 'string' ? obj : JSON.stringify(obj));
        },
        next(predicate, waitMs = 6000) {
          const idx = messages.findIndex(predicate);
          if (idx >= 0) {
            const [item] = messages.splice(idx, 1);
            return Promise.resolve(item);
          }
          return new Promise((res, rej) => {
            const timer = setTimeout(() => {
              const wi = waiters.indexOf(entry);
              if (wi >= 0) waiters.splice(wi, 1);
              rej(new Error(`等待 WS 消息超时 (${waitMs}ms)，已收到 ${messages.length} 条: ${JSON.stringify(messages.slice(-5))}`));
            }, waitMs);
            const entry = { predicate, resolve: res, timer };
            waiters.push(entry);
          });
        },
        waitClose(waitMs = 5000) {
          if (closed) return Promise.resolve(closeInfo);
          return new Promise((res, rej) => {
            const timer = setTimeout(() => {
              const wi = closeWaiters.indexOf(entry);
              if (wi >= 0) closeWaiters.splice(wi, 1);
              rej(new Error(`等待 WS 关闭超时 (${waitMs}ms)`));
            }, waitMs);
            const entry = { resolve: res, timer };
            closeWaiters.push(entry);
          });
        },
        close() {
          try { ws.close(); } catch { /* 忽略 */ }
          try { ws.terminate(); } catch { /* 忽略 */ }
        },
      });
    };

    const onInitErr = (err) => reject(new Error(`WS 建连失败: ${err?.message || err}`));
    const onUnexpected = (_req, res) => reject(new Error(`WS 握手被拒绝: HTTP ${res.statusCode}`));

    ws.once('open', onOpen);
    ws.once('error', onInitErr);
    ws.once('unexpected-response', onUnexpected);

    ws.on('message', (data) => {
      let msg;
      try { msg = JSON.parse(data.toString('utf8')); } catch { msg = { raw: data.toString('utf8') }; }
      const wi = waiters.findIndex((w) => {
        try { return Boolean(w.predicate(msg)); } catch { return false; }
      });
      if (wi >= 0) {
        const [w] = waiters.splice(wi, 1);
        clearTimeout(w.timer);
        w.resolve(msg);
      } else {
        messages.push(msg);
      }
    });

    ws.on('close', (code, reasonBuf) => {
      closed = true;
      closeInfo = { code, reason: reasonBuf ? reasonBuf.toString('utf8') : '' };
      while (closeWaiters.length) {
        const w = closeWaiters.shift();
        clearTimeout(w.timer);
        w.resolve(closeInfo);
      }
    });
  });
}

/**
 * 本地透明边缘转发器（仅用于 Playwright 真实浏览器模拟手机经公网隧道访问）：
 * 把 127.0.0.1:<proxyPort> 的 HTTP 与 WS 流量原样转发至隔离后端 127.0.0.1:<srvPort>，
 * 注入 Cloudflare 边缘头并在 Set-Cookie 上剥离 Secure 标志以兼容本地明文测试回环。
 */
export async function startTunnelEdgeProxy(srvPort, getMeta) {
  assertSafePort(srvPort, 'edgeProxy 目标后端端口', { requireRange: true });
  const port = await findFreePort('127.0.0.1');
  const sockets = new Set();

  const server = http.createServer((req, res) => {
    const meta = typeof getMeta === 'function' ? getMeta() : getMeta;
    const hostname = meta.hostname;
    const fwdHeaders = { ...req.headers };
    fwdHeaders.host = hostname;
    fwdHeaders['cf-ray'] = `r335-edge-${crypto.randomBytes(3).toString('hex')}-HKG`;
    fwdHeaders['cf-connecting-ip'] = meta.cfIp || '203.0.113.88';
    fwdHeaders['cf-visitor'] = JSON.stringify({ scheme: meta.scheme || 'https' });
    if (fwdHeaders.origin) {
      fwdHeaders.origin = `https://${hostname}`;
    }
    if (fwdHeaders.referer) {
      fwdHeaders.referer = fwdHeaders.referer.replace(/^https?:\/\/[^/]+/, `https://${hostname}`);
    }
    delete fwdHeaders['accept-encoding'];

    const up = http.request({
      host: '127.0.0.1',
      port: srvPort,
      method: req.method,
      path: req.url,
      headers: fwdHeaders,
    }, (upRes) => {
      const outHeaders = { ...upRes.headers };
      if (outHeaders['set-cookie']) {
        const list = Array.isArray(outHeaders['set-cookie']) ? outHeaders['set-cookie'] : [outHeaders['set-cookie']];
        outHeaders['set-cookie'] = list.map((c) => c.replace(/;\s*Secure\b/gi, ''));
      }
      res.writeHead(upRes.statusCode || 502, outHeaders);
      upRes.pipe(res);
    });
    up.on('error', () => {
      try { res.writeHead(502); res.end('edge proxy error'); } catch { /* 忽略 */ }
    });
    req.pipe(up);
  });

  server.on('upgrade', (req, clientSocket, head) => {
    const meta = typeof getMeta === 'function' ? getMeta() : getMeta;
    const hostname = meta.hostname;
    const upstream = net.connect(srvPort, '127.0.0.1', () => {
      const lines = [`${req.method} ${req.url} HTTP/${req.httpVersion}`];
      const hdrs = { ...req.headers };
      hdrs.host = hostname;
      hdrs['cf-ray'] = `r335-edge-ws-${crypto.randomBytes(3).toString('hex')}-HKG`;
      hdrs['cf-connecting-ip'] = meta.cfIp || '203.0.113.88';
      hdrs['cf-visitor'] = JSON.stringify({ scheme: meta.scheme || 'https' });
      hdrs.origin = `https://${hostname}`;
      for (const [k, v] of Object.entries(hdrs)) {
        if (v !== undefined) lines.push(`${k}: ${v}`);
      }
      upstream.write(`${lines.join('\r\n')}\r\n\r\n`);
      if (head && head.length) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    sockets.add(clientSocket);
    sockets.add(upstream);
    const drop = () => {
      sockets.delete(clientSocket);
      sockets.delete(upstream);
      try { upstream.destroy(); } catch { /* 忽略 */ }
      try { clientSocket.destroy(); } catch { /* 忽略 */ }
    };
    upstream.on('error', drop);
    clientSocket.on('error', drop);
    upstream.on('close', drop);
    clientSocket.on('close', drop);
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });

  return {
    port,
    baseURL: `http://127.0.0.1:${port}`,
    async close() {
      for (const s of sockets) {
        try { s.destroy(); } catch { /* 忽略 */ }
      }
      sockets.clear();
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(() => resolve()));
      releasePort(port);
    },
  };
}

/** 在隔离 HOME/.ssh/ 下创建模拟私钥文件（占位内容，非真实密钥） */
export function createSshKeyFile(home, name, { mode = 0o600, content = null } = {}) {
  const sshDir = path.join(home, '.ssh');
  fs.mkdirSync(sshDir, { recursive: true, mode: 0o700 });
  const full = path.join(sshDir, name);
  const body = content ?? `-----BEGIN OPENSSH PRIVATE KEY-----\nR335_PLACEHOLDER_KEY_${name}_DO_NOT_USE_IN_PROD\n-----END OPENSSH PRIVATE KEY-----\n`;
  fs.writeFileSync(full, body, { mode });
  fs.chmodSync(full, mode);
  return { full, tildePath: `~/.ssh/${name}` };
}

/** 校验 Cache-Control: no-store 与 JSON Content-Type */
export function assertNoStoreJson(res, label = '') {
  const cc = String(res.headers?.['cache-control'] || '');
  const ct = String(res.headers?.['content-type'] || '');
  assert.match(cc, /no-store/i, `${label}: 响应头必须包含 Cache-Control: no-store，实际 ${cc}`);
  assert.match(ct, /application\/json/i, `${label}: 响应头必须为 application/json，实际 ${ct}`);
}

/** 8 字符滑动窗口零敏感凭据片段泄露校验 */
export function assertNoSecretWindows(text, secret, label = '', windowLen = 8) {
  if (!secret || !text) return;
  const s = String(secret);
  const w = Math.min(windowLen, s.length);
  for (let i = 0; i + w <= s.length; i += 1) {
    const piece = s.slice(i, i + w);
    assert.ok(!text.includes(piece), `${label}: 严禁泄露敏感凭据片段 ${JSON.stringify(piece)}`);
  }
}

export function isPidAlive(pid) {
  if (!pid || !Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e?.code === 'EPERM';
  }
}

export async function waitFor(fn, timeoutMs = 8000, intervalMs = 100) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const v = await fn();
    if (v) return v;
    await sleep(intervalMs);
  }
  return null;
}

export async function assertPidsExited(pids, label = '', timeoutMs = 4500) {
  const uniquePids = [...new Set(pids.filter((n) => Number.isInteger(n) && n > 1))];
  assert.ok(uniquePids.length > 0, `${label}: 至少应记录 1 个假桩进程 PID 以验证进程树回收`);
  const ok = await waitFor(() => uniquePids.every((p) => !isPidAlive(p)), timeoutMs, 100);
  const survivors = uniquePids.filter((p) => isPidAlive(p));
  assert.ok(ok && survivors.length === 0, `${label}: 进程树未完全回收，残留 PID=${survivors.join(',')}`);
}

/** 通过公开接口设置强口令（兼容私用模式空 HOME） */
export async function setStrongTunnelPassword(srv, password = 'R335!StrongPass#2026') {
  const r = await srv.api('POST', '/api/tunnel/password', { password, revokeExistingSessions: true });
  assert.equal(r.status, 200, `设置强口令应返 200，实际 ${r.status}: ${r.text}`);
  assert.equal(r.json?.ok, true);
  assert.equal(r.json?.hasStrongPassword, true);
  return password;
}
