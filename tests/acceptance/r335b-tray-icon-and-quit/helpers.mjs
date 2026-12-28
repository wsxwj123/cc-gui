// r335b-tray-icon-and-quit 纯黑盒验收公共脚手架（零内部模块导入，不 mock 内部层）
// 隔离红线：
// 1. 严格独占 6741–6769 端口段，硬拒 6677 / 6689 / 6710 / 8788 / 8789 / 8790 / 8798 / 8799
// 2. 所有临时 HOME / USERPROFILE、日志、PID 位于 /private/var/tmp/cgui-r335b-runtime-*
// 3. 预置隔离 HOME/.claude-gui/prefs.json 中 onboardingCompleted: true 跳过首启向导
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import WebSocket from 'ws';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const SUITE_DIR = __dirname;
export const WORKTREE = path.resolve(__dirname, '..', '..', '..');
export const SERVER_ENTRY = path.join(WORKTREE, 'server', 'index.js');
export const CU_PRELOAD = path.join(WORKTREE, 'tests', 'unit', 'q8-helpers', 'cu-preload.mjs');
export const CU_PRELOAD_URL = pathToFileURL(CU_PRELOAD).href;
export const FAKE_CF_SCRIPT = path.join(SUITE_DIR, 'fake-cloudflared.mjs');

export const PROTECTED_PORTS = new Set([6677, 6689, 6710, 8788, 8789, 8790, 8798, 8799]);
export const PORT_MIN = 6741;
export const PORT_MAX = 6769;

const allocatedPorts = new Set();
const activeChildPids = new Set();
const createdRootDirs = new Set();

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
export const uniq = (prefix = '') => `${prefix}${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;

process.on('exit', () => {
  for (const pid of activeChildPids) {
    try { process.kill(-pid, 'SIGKILL'); } catch { /* 忽略 */ }
    try { process.kill(pid, 'SIGKILL'); } catch { /* 忽略 */ }
  }
  for (const dir of createdRootDirs) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 忽略 */ }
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

export function recordPid(name, pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 1) return;
  activeChildPids.add(n);
  const pf = process.env.R335B_PIDFILE;
  if (pf) {
    try { fs.appendFileSync(pf, `${name} ${n}\n`); } catch { /* 忽略 */ }
  }
}

export function removePid(pid) {
  activeChildPids.delete(Number(pid));
}

export function makeRunDir(tag = 'run') {
  const rootEnv = process.env.R335B_RUN_ROOT;
  let dir;
  if (rootEnv && fs.existsSync(rootEnv)) {
    dir = fs.mkdtempSync(path.join(rootEnv, `${tag}-`));
  } else {
    const base = fs.existsSync('/private/var/tmp') ? '/private/var/tmp' : fs.realpathSync(os.tmpdir());
    dir = fs.mkdtempSync(path.join(base, `cgui-r335b-runtime-${process.pid}-${tag}-`));
    createdRootDirs.add(dir);
  }
  fs.mkdirSync(path.join(dir, 'home', '.claude', 'projects'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'home', '.claude-gui'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'home', 'work'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'tmp'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'fakebin'), { recursive: true });
  return dir;
}

export function rmDirSafe(dir) {
  if (!dir) return;
  createdRootDirs.delete(dir);
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  } catch { /* 忽略清理竞态 */ }
}

function shellSingleQuote(s) {
  return `'${String(s).replace(/'/g, "'\\''")}'`;
}

function writeExecShim(destPath, scriptPath, shimEnv = {}) {
  const lines = ['#!/bin/sh'];
  for (const [k, v] of Object.entries(shimEnv || {})) {
    if (v === undefined || v === null || v === '') continue;
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) throw new Error(`非法环境变量名: ${k}`);
    lines.push(`export ${k}=${shellSingleQuote(v)}`);
  }
  lines.push(`exec ${shellSingleQuote(process.execPath)} ${shellSingleQuote(scriptPath)} "$@"`);
  fs.writeFileSync(destPath, `${lines.join('\n')}\n`, { mode: 0o755 });
  fs.chmodSync(destPath, 0o755);
}

function maybeCreateSandboxProfile(runDir) {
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
  const file = path.join(runDir, 'deny-protected-ports.sb');
  fs.writeFileSync(file, `${lines.join('\n')}\n`);
  return file;
}

export function writeDefaultPrefs(homeDir) {
  const guiDir = path.join(homeDir, '.claude-gui');
  fs.mkdirSync(guiDir, { recursive: true });
  const prefsPath = path.join(guiDir, 'prefs.json');
  if (!fs.existsSync(prefsPath)) {
    let ver = '0.0.0';
    try { ver = JSON.parse(fs.readFileSync(path.join(WORKTREE, 'package.json'), 'utf8')).version || ver; } catch { /* 忽略 */ }
    fs.writeFileSync(prefsPath, `${JSON.stringify({ onboardingCompleted: true, releaseNotesSeen: ver })}\n`);
  }
  const permFlag = path.join(guiDir, 'permission-guide-shown.flag');
  if (!fs.existsSync(permFlag)) {
    fs.writeFileSync(permFlag, `${new Date().toISOString()}\n`);
  }
}

export async function startIsolatedServer({
  tag = 'srv',
  existingRunDir = null,
  managedByShell = false,
  enableFakeCloudflared = false,
  extraEnv = {},
} = {}) {
  const ownsDir = !existingRunDir;
  const runDir = existingRunDir || makeRunDir(tag);
  const home = path.join(runDir, 'home');
  const tmpDir = path.join(runDir, 'tmp');
  const fakebin = path.join(runDir, 'fakebin');
  const guiDir = path.join(home, '.claude-gui');

  writeDefaultPrefs(home);

  const cfStatePath = path.join(runDir, 'fake-cf-state.json');
  const cfPidsPath = path.join(runDir, 'fake-cf-pids.log');
  if (enableFakeCloudflared) {
    if (!fs.existsSync(cfStatePath)) fs.writeFileSync(cfStatePath, JSON.stringify({ slug: `r335b-${uniq()}` }));
    if (!fs.existsSync(cfPidsPath)) fs.writeFileSync(cfPidsPath, '');
    writeExecShim(path.join(fakebin, 'cloudflared'), FAKE_CF_SCRIPT, {
      R335B_FAKE_CF_STATE: cfStatePath,
      R335B_FAKE_CF_PIDS: cfPidsPath,
      ...(process.env.R335B_PIDFILE ? { R335B_PIDFILE: process.env.R335B_PIDFILE } : {}),
    });
  }

  const port = await findFreePort('127.0.0.1');
  const oaProxyPort = await findFreePort('127.0.0.1');
  const anProxyPort = await findFreePort('127.0.0.1');
  const gmProxyPort = await findFreePort('127.0.0.1');
  const logPath = path.join(runDir, `server-${port}.log`);
  const logFd = fs.openSync(logPath, 'a');

  const env = { ...process.env };
  for (const k of Object.keys(env)) {
    if (/^(anthropic_|claude_code_|claude_config_dir|http_proxy|https_proxy|all_proxy|no_proxy|node_use_env_proxy|node_extra_ca_certs|cgui_|ccgui_|openai_api_key|openai_proxy_port|anthropic_proxy_port|gemini_proxy_port|host|port|tunnel_hostname|tunnel_token)/i.test(k)) {
      delete env[k];
    }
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
    PATH: enableFakeCloudflared ? `${fakebin}:${env.PATH || '/usr/bin:/bin'}` : (env.PATH || '/usr/bin:/bin'),
    PORT: String(port),
    HOST: '127.0.0.1',
    OPENAI_PROXY_PORT: String(oaProxyPort),
    ANTHROPIC_PROXY_PORT: String(anProxyPort),
    CGUI_GEMINI_PROXY_PORT: String(gmProxyPort),
    CGUI_DISABLE_FILE_WATCHER: '1',
    CGUI_OPEN_BROWSER: '0',
    DISABLE_AUTOUPDATER: '1',
    NO_PROXY: '127.0.0.1,localhost,::1',
    no_proxy: '127.0.0.1,localhost,::1',
    ...(managedByShell ? { CGUI_TAURI: '1' } : {}),
    ...extraEnv,
  });

  const sbProfile = maybeCreateSandboxProfile(runDir);
  const cmd = sbProfile ? '/usr/bin/sandbox-exec' : process.execPath;
  const nodeArgs = ['--import', CU_PRELOAD_URL, SERVER_ENTRY];
  const args = sbProfile ? ['-f', sbProfile, process.execPath, ...nodeArgs] : nodeArgs;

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
    } catch { /* 等待就绪 */ }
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

  function readCfPids() {
    if (!fs.existsSync(cfPidsPath)) return [];
    try {
      return fs.readFileSync(cfPidsPath, 'utf8')
        .split('\n')
        .map((line) => Number(line.trim().split(/\s+/).pop()))
        .filter((n) => Number.isInteger(n) && n > 1);
    } catch {
      return [];
    }
  }

  return {
    runDir,
    home,
    tmpDir,
    guiDir,
    closeBehaviorPath: path.join(guiDir, 'close-behavior.json'),
    panelTokenPath: path.join(guiDir, 'cu-runtime', 'panel-token'),
    port,
    baseURL,
    pid: child.pid,
    logPath,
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
      for (const p of readCfPids()) {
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

export function httpRaw(port, {
  target = '127.0.0.1',
  method = 'GET',
  path: reqPath = '/',
  body,
  headers = {},
  timeoutMs = 15_000,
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

export function tunnelHeaders(hostname, {
  cfIp = '203.0.113.55',
  visitorScheme = 'https',
  origin = `https://${hostname}`,
  cookie = null,
  extra = {},
} = {}) {
  const h = {
    Host: hostname,
    'CF-Ray': `r335b-${crypto.randomBytes(4).toString('hex')}-HKG`,
    'CF-Connecting-IP': cfIp,
    'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1',
  };
  if (visitorScheme !== null) h['CF-Visitor'] = JSON.stringify({ scheme: visitorScheme });
  if (origin !== null) h.Origin = origin;
  if (cookie) h.Cookie = cookie;
  return { ...h, ...extra };
}

export function parseAuthSetCookie(headers) {
  const raw = headers?.['set-cookie'];
  const list = Array.isArray(raw) ? raw : (raw ? [raw] : []);
  const line = list.find((c) => /cgui_token=|cgui_session=|session=/i.test(c)) || list[0] || '';
  if (!line) return { pair: null };
  const first = line.split(';')[0].trim();
  const eq = first.indexOf('=');
  if (eq <= 0) return { pair: null };
  return { pair: `${first.slice(0, eq)}=${first.slice(eq + 1)}` };
}

export async function tunnelLogin(port, hostname, password, opts = {}) {
  const res = await httpRaw(port, {
    method: 'POST',
    path: '/api/login',
    body: { password },
    headers: { 'Content-Type': 'application/json', ...tunnelHeaders(hostname, opts) },
  });
  return { ...res, cookie: parseAuthSetCookie(res.headers) };
}

export async function setStrongTunnelPassword(srv, password = 'R335b!StrongPass#2026') {
  const r = await srv.api('POST', '/api/tunnel/password', { password, revokeExistingSessions: true });
  assert.equal(r.status, 200, `设置强口令应返 200，实际 ${r.status}: ${r.text}`);
  assert.equal(r.json?.ok, true);
  return password;
}

export function openWs(port, { target = '127.0.0.1', path: wsPath = '/ws', headers = {}, timeoutMs = 6000 } = {}) {
  assertSafePort(port, 'openWs 目标端口', { requireRange: true });
  return new Promise((resolve, reject) => {
    const messages = [];
    const waiters = [];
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
        send(obj) {
          ws.send(typeof obj === 'string' ? obj : JSON.stringify(obj));
        },
        next(predicate, waitMs = 8000) {
          const idx = messages.findIndex(predicate);
          if (idx >= 0) return Promise.resolve(messages.splice(idx, 1)[0]);
          return new Promise((res, rej) => {
            const timer = setTimeout(() => {
              const wi = waiters.indexOf(entry);
              if (wi >= 0) waiters.splice(wi, 1);
              rej(new Error(`等待 WS 消息超时 (${waitMs}ms)，已收到 ${messages.length} 条`));
            }, waitMs);
            const entry = { predicate, resolve: res, timer };
            waiters.push(entry);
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
  });
}

export async function waitFor(fn, timeoutMs = 10_000, intervalMs = 120) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const v = await fn();
    if (v) return v;
    await sleep(intervalMs);
  }
  return null;
}

export function assertNoCacheHeaders(res, label = '') {
  const cc = String(res.headers?.['cache-control'] || '');
  const pragma = String(res.headers?.['pragma'] || '');
  const ct = String(res.headers?.['content-type'] || '');
  assert.match(cc, /no-store/i, `${label}: Cache-Control 须包含 no-store，实际 ${cc}`);
  assert.match(cc, /no-cache/i, `${label}: Cache-Control 须包含 no-cache，实际 ${cc}`);
  assert.match(cc, /must-revalidate/i, `${label}: Cache-Control 须包含 must-revalidate，实际 ${cc}`);
  assert.match(pragma, /no-cache/i, `${label}: Pragma 须为 no-cache，实际 ${pragma}`);
  assert.match(ct, /application\/json/i, `${label}: Content-Type 须为 application/json，实际 ${ct}`);
}
