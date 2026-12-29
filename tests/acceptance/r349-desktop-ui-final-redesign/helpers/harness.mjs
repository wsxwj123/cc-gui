// r349-desktop-ui-final-redesign 纯黑盒验收公共脚手架（零内部模块导入，零内部层 Mock）
// 端口硬隔离：独占槽位 1 端口段 6711–6739，硬拒 6677 / 6689 / 6710 / 8788 / 8789 / 8790 / 8798 / 8799 及槽位 2/3 6741–6799
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const SUITE_DIR = path.resolve(__dirname, '..');
export const WORKTREE = path.resolve(SUITE_DIR, '..', '..', '..');
export const SERVER_ENTRY = path.join(WORKTREE, 'server', 'index.js');
export const FAKE_CLAUDE_SCRIPT = path.join(__dirname, 'fake-claude.mjs');
export const FAKE_CF_SCRIPT = path.join(__dirname, 'fake-cloudflared.mjs');

export const PROTECTED_PORTS = new Set([6677, 6689, 6710, 8788, 8789, 8790, 8798, 8799]);
export const SLOT23_MIN = 6741;
export const SLOT23_MAX = 6799;
export const PORT_MIN = 6711;
export const PORT_MAX = 6739;

export const WIN_SDK_FAKE_CLI_SKIP = process.platform === 'win32'
  ? 'Windows SDK spawn 仅接受原生 .exe，跳过 .cmd 假 CLI 实时回调子用例'
  : false;

const allocatedPorts = new Set();
const activeChildPids = new Set();

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const uniq = (prefix = '') => `${prefix}${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
export const newUuid = () => crypto.randomUUID();
export const encodeProjectHash = (dirPath) => {
  let real = dirPath;
  try { real = fs.realpathSync(dirPath); } catch { /* 忽略 */ }
  return real.replace(/[^a-zA-Z0-9-]/g, '-');
};

// 最小 1x1 合法 PNG（红色像素），离线生成内联图片测试素材
export const TINY_PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAFElEQVR42mP8z8BQz0AEYBxVSF+FABJADveWkH6oAAAAAElFTkSuQmCC',
  'base64',
);

export const TINY_SVG_CONTENT = '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 64 64"><rect x="4" y="4" width="56" height="56" rx="8" fill="#4f46e5"/><circle cx="32" cy="32" r="14" fill="#ffffff"/></svg>\n';

process.on('exit', () => {
  for (const pid of activeChildPids) {
    try { process.kill(-pid, 'SIGKILL'); } catch { /* 忽略 */ }
    try { process.kill(pid, 'SIGKILL'); } catch { /* 忽略 */ }
  }
});

export function assertSafePort(port, label = 'port') {
  const n = Number(port);
  assert.ok(Number.isInteger(n) && n > 0 && n < 65536, `${label}: 非法端口 ${port}`);
  assert.ok(!PROTECTED_PORTS.has(n), `${label}: 硬拒绝受保护端口 ${n}`);
  assert.ok(!(n >= SLOT23_MIN && n <= SLOT23_MAX), `${label}: 硬拒绝槽位 2/3 端口 ${n}`);
  assert.ok(n >= PORT_MIN && n <= PORT_MAX, `${label}: 端口必须位于槽位 1 (${PORT_MIN}–${PORT_MAX})，实际 ${n}`);
  return n;
}

export async function findFreePort(host = '127.0.0.1') {
  const candidates = [];
  for (let p = PORT_MIN; p <= PORT_MAX; p += 1) {
    if (!PROTECTED_PORTS.has(p) && !allocatedPorts.has(p)) candidates.push(p);
  }
  const start = candidates.length ? Math.floor(Math.random() * candidates.length) : 0;
  for (let i = 0; i < candidates.length; i += 1) {
    const port = candidates[(start + i) % candidates.length];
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
  throw new Error(`槽位 1 端口段 ${PORT_MIN}–${PORT_MAX} 无可用空闲端口`);
}

export function releasePort(port) {
  allocatedPorts.delete(Number(port));
}

export async function waitFor(fn, timeoutMs = 15_000, stepMs = 80) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await Promise.resolve().then(() => fn()).catch(() => null);
    if (v) return v;
    if (Date.now() >= deadline) return null;
    await sleep(stepMs);
  }
}

export function recordPid(name, pid) {
  if (!pid) return;
  activeChildPids.add(pid);
  const pf = process.env.R349_PIDFILE;
  if (pf) {
    try { fs.appendFileSync(pf, `${name} ${pid}\n`); } catch { /* 忽略 */ }
  }
}

function shellSingleQuote(s) {
  return `'${String(s).replace(/'/g, "'\\''")}'`;
}

function writeShim(dir, baseName, targetScript, shimEnv = {}) {
  fs.mkdirSync(dir, { recursive: true });
  if (process.platform === 'win32') {
    const cmdPath = path.join(dir, `${baseName}.cmd`);
    const envLines = Object.entries(shimEnv)
      .filter(([, v]) => v !== undefined && v !== null && v !== '')
      .map(([k, v]) => `set "${k}=${String(v)}"`);
    fs.writeFileSync(cmdPath, `@echo off\r\n${envLines.join('\r\n')}\r\n"${process.execPath}" "${targetScript}" %*\r\n`, 'utf8');
    return cmdPath;
  }
  const dest = path.join(dir, baseName);
  const lines = ['#!/bin/sh'];
  for (const [k, v] of Object.entries(shimEnv)) {
    if (v === undefined || v === null || v === '') continue;
    lines.push(`export ${k}=${shellSingleQuote(v)}`);
  }
  lines.push(`exec ${shellSingleQuote(process.execPath)} ${shellSingleQuote(targetScript)} "$@"`);
  fs.writeFileSync(dest, `${lines.join('\n')}\n`, { mode: 0o755 });
  fs.chmodSync(dest, 0o755);
  return dest;
}

export function makeRunDir(tag = 'run') {
  const rootEnv = process.env.R349_RUN_ROOT;
  const base = (rootEnv && fs.existsSync(rootEnv))
    ? rootEnv
    : (fs.existsSync('/private/var/tmp') ? '/private/var/tmp' : fs.realpathSync(os.tmpdir()));
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(base, `cgui-r349-${tag}-`)));
  fs.mkdirSync(path.join(dir, 'home', '.claude', 'projects'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'home', '.claude-gui'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'tmp'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'ctl'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'fakebin'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'workspaces'), { recursive: true });
  return dir;
}

export function rmDirSafe(dir) {
  if (!dir) return;
  try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 }); } catch { /* 忽略 */ }
}

export function assertSanitizedError(res, homeDir, label = '') {
  const text = String(res?.text || '');
  const user = os.userInfo().username;
  assert.ok(!text.includes(homeDir), `${label}: 错误响应不得泄露隔离 HOME 路径`);
  if (user && user.length >= 3) {
    assert.ok(!text.includes(`/Users/${user}`), `${label}: 错误响应不得泄露宿主机用户路径`);
  }
  assert.ok(!/\bat\s+\S+\s+\(\//.test(text), `${label}: 错误响应不得泄露内部调用堆栈`);
}

export function assertNoSecrets(text, secretValues, label = 'output') {
  const raw = String(text || '');
  for (const s of secretValues) {
    if (!s) continue;
    assert.equal(raw.includes(s), false, `${label}: 严禁泄露敏感值片段「${s.slice(0, 12)}...」`);
  }
}

export function tunnelHeaders(hostname, {
  cfIp = '203.0.113.49',
  visitorScheme = 'https',
  origin = `https://${hostname}`,
  cookie = null,
  extra = {},
} = {}) {
  const h = {
    Host: hostname,
    'CF-Ray': `r349-${crypto.randomBytes(4).toString('hex')}-HKG`,
    'CF-Connecting-IP': cfIp,
    'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15',
  };
  if (visitorScheme !== null) h['CF-Visitor'] = JSON.stringify({ scheme: visitorScheme });
  if (origin !== null) h.Origin = origin;
  if (cookie) h.Cookie = cookie;
  return { ...h, ...extra };
}

export function httpRaw(port, {
  target = '127.0.0.1',
  method = 'GET',
  path: reqPath = '/',
  body,
  headers = {},
  timeoutMs = 20_000,
} = {}) {
  assertSafePort(port, 'httpRaw 目标端口');
  const payload = body === undefined
    ? null
    : (Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8'));
  return new Promise((resolve, reject) => {
    let settled = false;
    const reqHeaders = { Connection: 'close', ...headers };
    if (payload !== null && !Object.keys(reqHeaders).some((k) => k.toLowerCase() === 'content-length')) {
      reqHeaders['Content-Length'] = String(payload.length);
    }
    if (payload !== null && !Object.keys(reqHeaders).some((k) => k.toLowerCase() === 'content-type')) {
      reqHeaders['Content-Type'] = 'application/json';
    }
    const req = http.request({ host: target, port, agent: false, method, path: reqPath, headers: reqHeaders }, (res) => {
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
      res.on('error', (err) => { if (!settled) { settled = true; clearTimeout(timer); reject(err); } });
    });
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        req.destroy(new Error(`HTTP ${method} ${reqPath} 超时`));
        reject(new Error(`HTTP ${method} ${reqPath} 超时`));
      }
    }, timeoutMs);
    req.on('error', (err) => { if (!settled) { settled = true; clearTimeout(timer); reject(err); } });
    if (payload !== null) req.end(payload);
    else req.end();
  });
}

export function parseAuthCookie(headers) {
  const raw = headers?.['set-cookie'];
  const list = Array.isArray(raw) ? raw : (raw ? [raw] : []);
  const line = list.find((c) => /cgui_token=|cgui_session=|session=/i.test(c)) || list[0] || '';
  if (!line) return null;
  const first = line.split(';')[0] || '';
  return first.includes('=') ? first.trim() : null;
}

/** 启动本机透明边缘反向代理（槽位 1 端口），将浏览器请求伪装为已认证的 Cloudflare 托管隧道流量。 */
export async function startTunnelEdgeProxy(serverPort, tunnelHost, { cfIp = '203.0.113.88', cookie } = {}) {
  assertSafePort(serverPort, 'edge proxy upstream');
  const proxyPort = await findFreePort('127.0.0.1');
  const activeSockets = new Set();
  let closing = false;
  const trackSocket = (sock) => {
    if (!sock) return;
    activeSockets.add(sock);
    const cleanup = () => activeSockets.delete(sock);
    sock.once('close', cleanup);
    sock.once('error', cleanup);
  };

  const server = http.createServer((req, res) => {
    if (closing) {
      if (!res.headersSent) res.writeHead(503);
      res.end('edge proxy closing');
      return;
    }
    const fwdHeaders = { ...req.headers };
    fwdHeaders.host = tunnelHost;
    fwdHeaders['cf-ray'] = `r349-edge-${crypto.randomBytes(3).toString('hex')}-HKG`;
    fwdHeaders['cf-connecting-ip'] = cfIp;
    fwdHeaders['cf-visitor'] = JSON.stringify({ scheme: 'https' });
    if (fwdHeaders.origin) fwdHeaders.origin = `https://${tunnelHost}`;
    if (fwdHeaders.referer) fwdHeaders.referer = `https://${tunnelHost}/`;
    if (cookie) {
      fwdHeaders.cookie = fwdHeaders.cookie ? `${cookie}; ${fwdHeaders.cookie}` : cookie;
    }
    const up = http.request({
      host: '127.0.0.1',
      port: serverPort,
      method: req.method,
      path: req.url,
      headers: fwdHeaders,
    }, (upRes) => {
      const respHeaders = { ...upRes.headers };
      delete respHeaders['content-security-policy'];
      res.writeHead(upRes.statusCode || 502, respHeaders);
      upRes.pipe(res);
    });
    up.on('error', () => {
      if (!res.headersSent) res.writeHead(502);
      res.end('edge proxy upstream error');
    });
    req.on('aborted', () => up.destroy());
    req.pipe(up);
  });

  server.on('connection', (sock) => {
    if (closing) {
      sock.destroy();
      return;
    }
    trackSocket(sock);
  });

  server.on('upgrade', (req, clientSocket, head) => {
    if (closing) {
      clientSocket.destroy();
      return;
    }
    trackSocket(clientSocket);
    const upSocket = net.connect(serverPort, '127.0.0.1', () => {
      if (closing) {
        upSocket.destroy();
        clientSocket.destroy();
        return;
      }
      const lines = [`${req.method} ${req.url} HTTP/${req.httpVersion}`];
      const hdrs = { ...req.headers };
      hdrs.host = tunnelHost;
      hdrs.origin = `https://${tunnelHost}`;
      hdrs['cf-ray'] = `r349-ws-${crypto.randomBytes(3).toString('hex')}-HKG`;
      hdrs['cf-connecting-ip'] = cfIp;
      hdrs['cf-visitor'] = JSON.stringify({ scheme: 'https' });
      if (cookie) hdrs.cookie = hdrs.cookie ? `${cookie}; ${hdrs.cookie}` : cookie;
      for (const [k, v] of Object.entries(hdrs)) {
        if (v !== undefined) lines.push(`${k}: ${Array.isArray(v) ? v.join(', ') : v}`);
      }
      upSocket.write(`${lines.join('\r\n')}\r\n\r\n`);
      if (head && head.length) upSocket.write(head);
      upSocket.pipe(clientSocket);
      clientSocket.pipe(upSocket);
    });
    trackSocket(upSocket);
    upSocket.on('error', () => clientSocket.destroy());
    clientSocket.on('error', () => upSocket.destroy());
    upSocket.on('close', () => { if (!clientSocket.destroyed) clientSocket.destroy(); });
    clientSocket.on('close', () => { if (!upSocket.destroyed) upSocket.destroy(); });
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(proxyPort, '127.0.0.1', resolve);
  });

  return {
    port: proxyPort,
    base: `http://127.0.0.1:${proxyPort}`,
    async close() {
      closing = true;
      for (const sock of [...activeSockets]) {
        try { sock.destroy(); } catch { /* 忽略 */ }
      }
      activeSockets.clear();
      server.closeIdleConnections?.();
      server.closeAllConnections?.();
      await new Promise((resolve) => {
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(finish, 3000);
        timer.unref?.();
        try {
          server.close(() => finish());
        } catch {
          finish();
        }
      });
      releasePort(proxyPort);
    },
  };
}

/** 启动本地隔离 Mock HTTP 服务（槽位 1 端口），用于诊断追踪压测或可控本地端点。 */
export async function startLocalMockHttp(handler) {
  const port = await findFreePort('127.0.0.1');
  const requests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let body = null;
      try { body = JSON.parse(raw); } catch { /* 非 JSON */ }
      const rec = { method: req.method, url: req.url, headers: { ...req.headers }, raw, body };
      requests.push(rec);
      handler(req, res, rec);
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  return {
    port,
    base: `http://127.0.0.1:${port}`,
    requests,
    async close() {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(() => resolve()));
      releasePort(port);
    },
  };
}

/** 启动完全隔离的真实 server/index.js 实例（槽位 1 端口段 6711–6739）。 */
export async function startIsolatedServer({
  tag = 'srv',
  existingRunDir = null,
  enableFakeCloudflared = false,
  initialSettings = null,
  initialMcpServers = null,
  initialPrefs = null,
  extraEnv = {},
} = {}) {
  const ownsDir = !existingRunDir;
  const runDir = existingRunDir || makeRunDir(tag);
  const home = path.join(runDir, 'home');
  const tmpDir = path.join(runDir, 'tmp');
  const ctl = path.join(runDir, 'ctl');
  const fakebin = path.join(runDir, 'fakebin');
  const wsRoot = path.join(runDir, 'workspaces');
  const cfStatePath = path.join(ctl, 'fake-cf-state.json');

  const prefsPath = path.join(home, '.claude-gui', 'prefs.json');
  if (!fs.existsSync(prefsPath)) {
    let ver = '0.0.0';
    try { ver = JSON.parse(fs.readFileSync(path.join(WORKTREE, 'package.json'), 'utf8')).version || ver; } catch { /* 忽略 */ }
    fs.writeFileSync(prefsPath, `${JSON.stringify({ releaseNotesSeen: ver, ...(initialPrefs || {}) }, null, 2)}\n`);
  }
  const permFlag = path.join(home, '.claude-gui', 'permission-guide-shown.flag');
  if (!fs.existsSync(permFlag)) fs.writeFileSync(permFlag, `${new Date().toISOString()}\n`);

  const settingsFile = path.join(home, '.claude', 'settings.json');
  if (!fs.existsSync(settingsFile)) {
    fs.writeFileSync(settingsFile, `${JSON.stringify(initialSettings || { model: 'claude-sonnet-4-6', env: {} }, null, 2)}\n`);
  }
  const claudeJsonFile = path.join(home, '.claude.json');
  if (!fs.existsSync(claudeJsonFile)) {
    fs.writeFileSync(claudeJsonFile, `${JSON.stringify({
      hasCompletedOnboarding: true,
      mcpServers: initialMcpServers || {},
      projects: {},
    }, null, 2)}\n`);
  }

  const cliShim = writeShim(fakebin, 'claude', FAKE_CLAUDE_SCRIPT, {
    R349_CTL_DIR: ctl,
    ...(process.env.R349_PIDFILE ? { R349_PIDFILE: process.env.R349_PIDFILE } : {}),
  });
  fs.writeFileSync(path.join(home, '.claude-gui', 'claude-bin.json'), `${JSON.stringify({ path: cliShim }, null, 2)}\n`);

  if (enableFakeCloudflared) {
    if (!fs.existsSync(cfStatePath)) fs.writeFileSync(cfStatePath, JSON.stringify({ mode: 'quick-ok' }));
    writeShim(fakebin, 'cloudflared', FAKE_CF_SCRIPT, {
      R349_FAKE_CF_STATE: cfStatePath,
      ...(process.env.R349_PIDFILE ? { R349_PIDFILE: process.env.R349_PIDFILE } : {}),
    });
  }

  let port = null;
  let oaPort = null;
  let anPort = null;
  let gmPort = null;
  let child = null;
  let logPath = '';
  let logFd = null;
  let base = '';

  const launch = async () => {
    port = await findFreePort();
    oaPort = await findFreePort();
    anPort = await findFreePort();
    gmPort = await findFreePort();
    logPath = path.join(runDir, `server-${port}.log`);
    logFd = fs.openSync(logPath, 'a');

    const env = { ...process.env };
    for (const k of Object.keys(env)) {
      if (/^(anthropic_|claude_code_|claude_config_dir|http_proxy|https_proxy|all_proxy|no_proxy|node_use_env_proxy|cgui_|ccgui_|openai_api_key|openai_proxy_port|anthropic_proxy_port|gemini_proxy_port|host|port|tunnel_hostname|tunnel_token)/i.test(k)) {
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
      PATH: `${fakebin}${path.delimiter}${env.PATH || '/usr/bin:/bin'}`,
      PORT: String(port),
      HOST: '127.0.0.1',
      OPENAI_PROXY_PORT: String(oaPort),
      ANTHROPIC_PROXY_PORT: String(anPort),
      CGUI_GEMINI_PROXY_PORT: String(gmPort),
      CGUI_DISABLE_FILE_WATCHER: '1',
      CGUI_OPEN_BROWSER: '0',
      CGUI_NO_OPEN: '1',
      DISABLE_AUTOUPDATER: '1',
      NO_PROXY: '127.0.0.1,localhost,::1',
      no_proxy: '127.0.0.1,localhost,::1',
      R349_CTL_DIR: ctl,
      ...extraEnv,
    });

    child = spawn(process.execPath, [SERVER_ENTRY], {
      cwd: WORKTREE,
      env,
      stdio: ['ignore', logFd, logFd],
      detached: process.platform !== 'win32',
    });
    recordPid(`server-${tag}`, child.pid);
    base = `http://127.0.0.1:${port}`;

    const ready = await waitFor(async () => {
      if (child.exitCode !== null) return null;
      const r = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(1500) });
      return r.ok ? true : null;
    }, 25_000, 120);

    if (!ready) {
      let logTail = '';
      try { logTail = fs.readFileSync(logPath, 'utf8').slice(-1500); } catch { /* 忽略 */ }
      throw new Error(`隔离后端启动失败 (port=${port}, exit=${child?.exitCode}):\n${logTail}`);
    }

    await fetch(`${base}/api/onboarding/dismiss`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'dismiss' }),
      signal: AbortSignal.timeout(3000),
    }).catch(() => {});
  };

  const stopChildOnly = async () => {
    if (child && child.exitCode === null) {
      const pid = child.pid;
      if (process.platform !== 'win32') {
        try { process.kill(-pid, 'SIGTERM'); } catch { /* 忽略 */ }
      }
      try { child.kill('SIGTERM'); } catch { /* 忽略 */ }
      const end = Date.now() + 4500;
      while (child.exitCode === null && Date.now() < end) await sleep(60);
      if (child.exitCode === null) {
        if (process.platform !== 'win32') {
          try { process.kill(-pid, 'SIGKILL'); } catch { /* 忽略 */ }
        }
        try { child.kill('SIGKILL'); } catch { /* 忽略 */ }
      }
      activeChildPids.delete(pid);
    }
    if (logFd !== null) {
      try { fs.closeSync(logFd); } catch { /* 忽略 */ }
      logFd = null;
    }
    const cliPidFile = path.join(ctl, 'cli-pids.log');
    if (fs.existsSync(cliPidFile)) {
      const lines = fs.readFileSync(cliPidFile, 'utf8').split('\n').filter(Boolean);
      for (const l of lines) {
        const p = Number(l.trim().split(/\s+/).at(-1));
        if (Number.isInteger(p) && p > 1) {
          try { process.kill(p, 'SIGKILL'); } catch { /* 已退出 */ }
        }
      }
      try { fs.writeFileSync(cliPidFile, ''); } catch { /* 忽略 */ }
    }
    for (const p of [port, oaPort, anPort, gmPort]) {
      if (p) releasePort(p);
    }
    port = oaPort = anPort = gmPort = null;
    child = null;
  };

  await launch();

  const inst = {
    runDir,
    home,
    ctl,
    wsRoot,
    prefsPath,
    settingsFile,
    claudeJsonFile,
    get port() { return port; },
    get oaPort() { return oaPort; },
    get anPort() { return anPort; },
    get base() { return base; },

    createWorkspace(name = 'ws', { initGit = false, inHome = false, trusted = true } = {}) {
      const parentBase = inHome ? path.join(home, 'projects-in-home') : wsRoot;
      fs.mkdirSync(parentBase, { recursive: true });
      const dir = fs.realpathSync(fs.mkdtempSync(path.join(parentBase, `${name}-`)));
      const hash = encodeProjectHash(dir);
      const pDir = path.join(home, '.claude', 'projects', hash);
      fs.mkdirSync(pDir, { recursive: true });
      fs.writeFileSync(path.join(pDir, '.cgui-meta.json'), `${JSON.stringify({ cwd: dir, addedAt: Date.now() })}\n`);
      if (initGit) {
        fs.writeFileSync(path.join(dir, 'README.md'), `# ${name}\n\nInitial workspace readme.\n`);
        fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
        fs.writeFileSync(path.join(dir, 'src', 'app.js'), 'export function greet(name) {\n  return `hello ${name}`;\n}\n');
        const gitEnv = {
          ...process.env,
          GIT_AUTHOR_NAME: 'r349',
          GIT_AUTHOR_EMAIL: 'r349@local.test',
          GIT_COMMITTER_NAME: 'r349',
          GIT_COMMITTER_EMAIL: 'r349@local.test',
        };
        try {
          execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir, env: gitEnv, stdio: 'ignore' });
          execFileSync('git', ['add', '.'], { cwd: dir, env: gitEnv, stdio: 'ignore' });
          execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: dir, env: gitEnv, stdio: 'ignore' });
        } catch { /* 忽略无 git 环境 */ }
      }
      if (trusted) {
        const cj = JSON.parse(fs.readFileSync(claudeJsonFile, 'utf8'));
        cj.projects = cj.projects || {};
        cj.projects[dir] = { ...(cj.projects[dir] || {}), hasTrustDialogAccepted: true };
        fs.writeFileSync(claudeJsonFile, `${JSON.stringify(cj, null, 2)}\n`);
        const trustFile = path.join(home, '.claude-gui', 'workspace-trust.json');
        let tObj = {};
        try { tObj = JSON.parse(fs.readFileSync(trustFile, 'utf8')) || {}; } catch { /* 忽略 */ }
        if (!Array.isArray(tObj.ccGui)) tObj.ccGui = [];
        if (!tObj.ccGui.includes(dir)) tObj.ccGui.push(dir);
        fs.writeFileSync(trustFile, `${JSON.stringify(tObj, null, 2)}\n`);
      }
      return { cwd: dir, hash, pDir, name: path.basename(dir) };
    },

    /** 写入自定义 JSONL 行的通用会话夹具 */
    writeRawSession(proj, { sid = newUuid(), title = '测试会话', lines = [], archived = false } = {}) {
      const all = [...lines];
      if (title && !all.some((l) => l.type === 'custom-title')) {
        all.push({ type: 'custom-title', customTitle: title, sessionId: sid });
      }
      const file = path.join(proj.pDir, `${sid}.jsonl`);
      fs.writeFileSync(file, `${all.map((l) => JSON.stringify(l)).join('\n')}\n`);
      if (archived) {
        fs.writeFileSync(path.join(proj.pDir, `${sid}.jsonl.archived`), '');
      }
      return { sid, file, title, cwd: proj.cwd, hash: proj.hash };
    },

    /** 标准多轮会话夹具（支持思考块、工具调用、产物写入、文件修改、中断回合与内联图片/SVG） */
    seedSession(proj, {
      sid = newUuid(),
      title = 'R349默认会话',
      turns = null,
      model = 'claude-sonnet-4-6',
      effort = 'high',
      archived = false,
      ageMs = 120_000,
    } = {}) {
      const t0 = Date.now() - ageMs;
      const base = { sessionId: sid, cwd: proj.cwd, version: '2.1.358', userType: 'external', isSidechain: false, gitBranch: 'main' };
      const pairs = turns || [
        { q: `${title}：第一轮问题`, a: `${title}_REPLY_1` },
        { q: `${title}：第二轮追问`, a: `${title}_REPLY_2` },
      ];
      const lines = [];
      let parentUuid = null;
      pairs.forEach((pair, idx) => {
        const uId = pair.uUuid || newUuid();
        lines.push({
          ...base,
          parentUuid,
          type: 'user',
          uuid: uId,
          timestamp: new Date(t0 + idx * 8000).toISOString(),
          message: { role: 'user', content: pair.q },
        });
        parentUuid = uId;

        if (pair.thinking || (Array.isArray(pair.tools) && pair.tools.length > 0)) {
          const aToolId = newUuid();
          const content = [];
          if (pair.thinking) content.push({ type: 'thinking', thinking: pair.thinking });
          if (pair.preText) content.push({ type: 'text', text: pair.preText });
          for (const t of (pair.tools || [])) {
            content.push({ type: 'tool_use', id: t.id, name: t.name, input: t.input });
          }
          lines.push({
            ...base,
            parentUuid,
            type: 'assistant',
            uuid: aToolId,
            effort,
            timestamp: new Date(t0 + idx * 8000 + 1500).toISOString(),
            message: {
              id: `msg_${aToolId.slice(0, 8)}`,
              type: 'message',
              role: 'assistant',
              model,
              stop_reason: 'tool_use',
              content,
              usage: { input_tokens: 420, output_tokens: 110, cache_read_input_tokens: 1600 },
            },
          });
          parentUuid = aToolId;

          if (Array.isArray(pair.tools) && pair.tools.length > 0) {
            const trId = newUuid();
            lines.push({
              ...base,
              parentUuid,
              type: 'user',
              uuid: trId,
              timestamp: new Date(t0 + idx * 8000 + 3000).toISOString(),
              message: {
                role: 'user',
                content: pair.tools.map((t) => ({
                  type: 'tool_result',
                  tool_use_id: t.id,
                  is_error: Boolean(t.isError),
                  content: t.result ?? 'OK',
                })),
              },
              ...(pair.toolUseResult ? { toolUseResult: pair.toolUseResult } : {}),
            });
            parentUuid = trId;
          }
        }

        if (!pair.omitFinalAssistant) {
          const aId = pair.aUuid || newUuid();
          const finalBlocks = [];
          if (pair.finalThinking) finalBlocks.push({ type: 'thinking', thinking: pair.finalThinking });
          finalBlocks.push({ type: 'text', text: pair.a || `${title}_REPLY_${idx + 1}` });
          lines.push({
            ...base,
            parentUuid,
            type: 'assistant',
            uuid: aId,
            effort,
            durationMs: pair.durationMs || 1850,
            timestamp: new Date(t0 + idx * 8000 + 5000).toISOString(),
            message: {
              id: `msg_${aId.slice(0, 8)}`,
              type: 'message',
              role: 'assistant',
              model,
              stop_reason: pair.stopReason || 'end_turn',
              content: finalBlocks,
              usage: pair.usage || { input_tokens: 1200 + idx * 200, output_tokens: 260, cache_read_input_tokens: 2400, cache_creation_input_tokens: 120 },
            },
          });
          parentUuid = aId;
        }
      });
      return inst.writeRawSession(proj, { sid, title, lines, archived });
    },

    seedSubagents(proj, parentSid, specs = null) {
      const subDir = path.join(proj.pDir, parentSid, 'subagents');
      fs.mkdirSync(subDir, { recursive: true });
      const t0 = Date.now() - 80_000;
      const list = specs || [
        { agentId: 'ag_r349_1', toolUseId: 'toolu_sub_r349_1', agentType: 'code-reviewer', desc: 'R349代码安全复核', prompt: '复核安全边界', reply: 'R349_SUB1_DONE' },
        { agentId: 'ag_r349_2', toolUseId: 'toolu_sub_r349_2', agentType: 'perf-auditor', desc: 'R349渲染性能巡检', prompt: '巡检帧率', reply: 'R349_SUB2_DONE' },
      ];
      for (const s of list) {
        const b = { isSidechain: true, agentId: s.agentId, sessionId: parentSid, cwd: proj.cwd, userType: 'external', entrypoint: 'sdk-ts', version: '2.1.358', gitBranch: 'main' };
        fs.writeFileSync(path.join(subDir, `agent-${s.agentId}.jsonl`), [
          { ...b, type: 'user', uuid: newUuid(), parentUuid: null, timestamp: new Date(t0).toISOString(), message: { role: 'user', content: s.prompt } },
          { ...b, type: 'assistant', uuid: newUuid(), parentUuid: null, timestamp: new Date(t0 + 4000).toISOString(), message: { id: `msg_${s.agentId}`, type: 'message', role: 'assistant', model: 'claude-sonnet-4-6', content: [{ type: 'text', text: s.reply }], stop_reason: 'end_turn', usage: { input_tokens: 60, output_tokens: 30 } } },
        ].map((l) => JSON.stringify(l)).join('\n') + '\n');
        fs.writeFileSync(path.join(subDir, `agent-${s.agentId}.meta.json`), JSON.stringify({ agentType: s.agentType, description: s.desc, toolUseId: s.toolUseId }));
      }
      const file = path.join(proj.pDir, `${parentSid}.jsonl`);
      const existing = fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
      const lastUuid = [...existing].reverse().find((l) => typeof l?.uuid === 'string' && l.uuid)?.uuid || null;
      const bMain = { sessionId: parentSid, cwd: proj.cwd, version: '2.1.358', userType: 'external', isSidechain: false, gitBranch: 'main' };
      const uAsk = newUuid();
      const aTool = newUuid();
      const uRes = newUuid();
      const aEnd = newUuid();
      const extra = [
        { ...bMain, parentUuid: lastUuid, type: 'user', uuid: uAsk, timestamp: new Date(t0 - 2000).toISOString(), message: { role: 'user', content: '启动子智能体复查' } },
        {
          ...bMain, parentUuid: uAsk, type: 'assistant', uuid: aTool, timestamp: new Date(t0 - 1000).toISOString(),
          message: {
            id: `msg_${aTool.slice(0, 8)}`, type: 'message', role: 'assistant', model: 'claude-sonnet-4-6', stop_reason: 'tool_use',
            content: list.map((s) => ({ type: 'tool_use', id: s.toolUseId, name: 'Agent', input: { description: s.desc, prompt: s.prompt, subagent_type: s.agentType } })),
            usage: { input_tokens: 100, output_tokens: 60 },
          },
        },
        {
          ...bMain, parentUuid: aTool, type: 'user', uuid: uRes, timestamp: new Date(t0 + 5000).toISOString(),
          message: { role: 'user', content: list.map((s) => ({ type: 'tool_result', tool_use_id: s.toolUseId, content: [{ type: 'text', text: s.reply }] })) },
        },
        {
          ...bMain, parentUuid: uRes, type: 'assistant', uuid: aEnd, timestamp: new Date(t0 + 6000).toISOString(),
          message: { id: `msg_${aEnd.slice(0, 8)}`, type: 'message', role: 'assistant', model: 'claude-sonnet-4-6', stop_reason: 'end_turn', content: [{ type: 'text', text: '全部子智能体已完成复核。' }], usage: { input_tokens: 110, output_tokens: 40 } },
        },
      ];
      fs.appendFileSync(file, `${extra.map((l) => JSON.stringify(l)).join('\n')}\n`);
      return list;
    },

    writeScript(name, def) {
      const dir = path.join(ctl, 'scripts');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, `${name}.json`), JSON.stringify(def, null, 2));
    },

    setCliConfig(patch) {
      const f = path.join(ctl, 'config.json');
      let cur = {};
      try { cur = JSON.parse(fs.readFileSync(f, 'utf8')); } catch { /* 忽略 */ }
      fs.writeFileSync(f, JSON.stringify({ ...cur, ...patch }, null, 2));
    },

    setFakeCfState(state) {
      fs.writeFileSync(cfStatePath, JSON.stringify(state, null, 2));
    },

    touchCtl(rel) {
      const full = path.join(ctl, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, String(Date.now()));
    },

    async api(method, urlPath, body, { headers = {}, timeoutMs = 25_000 } = {}) {
      const reqHeaders = { ...headers };
      if (body !== undefined && !Object.keys(reqHeaders).some((k) => k.toLowerCase() === 'content-type')) {
        reqHeaders['content-type'] = 'application/json';
      }
      const res = await fetch(`${base}${urlPath}`, {
        method,
        headers: reqHeaders,
        body: body !== undefined ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined,
        signal: AbortSignal.timeout(timeoutMs),
      });
      const buf = Buffer.from(await res.arrayBuffer());
      const text = buf.toString('utf8');
      let json = null;
      try { json = JSON.parse(text); } catch { /* 非 JSON */ }
      return { status: res.status, headers: res.headers, buf, json, text };
    },

    async startTunnelAndLogin(accessProfile, slug, password = 'R349!TunnelGate#2026', cfIp = '203.0.113.49') {
      await inst.api('POST', '/api/tunnel/password', { password, revokeExistingSessions: true });
      await inst.api('POST', '/api/tunnel/emergency-stop').catch(() => {});
      inst.setFakeCfState({ mode: 'quick-ok', slug });
      const st = await inst.api('POST', '/api/tunnel/start', { mode: 'quick', accessProfile });
      assert.equal(st.status, 200, `启动 ${accessProfile} 隧道应返 200: ${st.text}`);
      const hostname = st.json?.status?.hostname;
      assert.ok(hostname, `隧道启动须返回 hostname: ${st.text}`);
      const lg = await httpRaw(port, {
        method: 'POST',
        path: '/api/login',
        headers: tunnelHeaders(hostname, { cfIp }),
        body: { password },
      });
      assert.equal(lg.status, 200, `隧道登录应返 200: ${lg.text}`);
      const cookie = parseAuthCookie(lg.headers);
      assert.ok(cookie, '隧道登录须返回会话 Cookie');
      return {
        hostname,
        cookie,
        cfIp,
        headers: (extra = {}) => tunnelHeaders(hostname, { cfIp, cookie, extra }),
      };
    },

    async restart() {
      await stopChildOnly();
      await launch();
    },

    async stop({ cleanupDir = ownsDir } = {}) {
      await stopChildOnly();
      if (cleanupDir) rmDirSafe(runDir);
    },
  };

  return inst;
}
