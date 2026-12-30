// r377-control-push-updates 纯黑盒验收公共脚手架（零内部模块导入，零内部层 mock）
// 端口硬隔离：独占端口段 6800–6809，硬拒受保护端口 6677 / 6689 / 6710 / 8788 / 8789 / 8798 / 8799
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const SUITE_DIR = path.resolve(__dirname, '..');
export const WORKTREE = path.resolve(SUITE_DIR, '..', '..', '..');
export const SERVER_ENTRY = path.join(WORKTREE, 'server', 'index.js');
export const CU_PRELOAD_PATH = path.join(WORKTREE, 'tests', 'unit', 'q8-helpers', 'cu-preload.mjs');
export const FAKE_CF_SCRIPT = path.resolve(SUITE_DIR, '..', 'r349-desktop-ui-final-redesign', 'helpers', 'fake-cloudflared.mjs');

export const PROTECTED_PORTS = new Set([6677, 6689, 6710, 8788, 8789, 8798, 8799]);
export const PORT_MIN = 6800;
export const PORT_MAX = 6809;

export const ALLOWED_ERROR_CODES = new Set([
  'FEED_PENDING',
  'FEED_TIMEOUT',
  'FEED_NETWORK_ERROR',
  'FEED_REDIRECT_BLOCKED',
  'FEED_HTTP_ERROR',
  'FEED_TOO_LARGE',
  'FEED_INVALID_JSON',
  'FEED_MODE_MISMATCH',
  'FEED_BAD_SIGNATURE',
  'FEED_REPLAY_DETECTED',
  'FEED_EXPIRED',
  'FEED_INVALID_SCHEMA',
  'FEED_BLOCKED_ADDRESS',
]);

export const ALLOWED_SOURCE_KINDS = new Set(['none', 'default', 'custom']);
export const ALLOWED_STATUSES = new Set(['disabled', 'unconfigured', 'ok', 'stale', 'error']);

const allocatedPorts = new Set();
const activeChildPids = new Set();

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

process.on('exit', () => {
  for (const pid of activeChildPids) {
    try { process.kill(-pid, 'SIGKILL'); } catch { /* 忽略 */ }
    try { process.kill(pid, 'SIGKILL'); } catch { /* 忽略 */ }
  }
});

export function readAppVersion() {
  const pkg = JSON.parse(fs.readFileSync(path.join(WORKTREE, 'package.json'), 'utf8'));
  return String(pkg.version || '0.0.0');
}

export function generateEd25519SpkiBase64() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const spkiBase64 = publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
  const pemPublicKey = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  return { publicKey, privateKey, spkiBase64, pemPublicKey };
}

export function generateRsaSpkiBase64() {
  const { publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  return publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
}

export function assertSafePort(port, label = 'port') {
  const n = Number(port);
  assert.ok(Number.isInteger(n) && n > 0 && n < 65536, `${label}: 非法端口 ${port}`);
  assert.ok(!PROTECTED_PORTS.has(n), `${label}: 硬拒绝受保护端口 ${n}`);
  assert.ok(n >= PORT_MIN && n <= PORT_MAX, `${label}: 端口必须位于 ${PORT_MIN}–${PORT_MAX}，实际 ${n}`);
  return n;
}

export async function findFreePort(host = '127.0.0.1') {
  const candidates = [];
  for (let p = PORT_MIN; p <= PORT_MAX; p += 1) {
    if (!PROTECTED_PORTS.has(p) && !allocatedPorts.has(p)) candidates.push(p);
  }
  for (const port of candidates) {
    const ok = await new Promise((resolve) => {
      const s = net.createServer();
      s.unref();
      s.once('error', () => resolve(false));
      s.listen(port, host, () => s.close(() => resolve(true)));
    });
    if (ok) {
      allocatedPorts.add(port);
      return port;
    }
  }
  throw new Error(`端口段 ${PORT_MIN}–${PORT_MAX} 无可用空闲端口（已占用: ${[...allocatedPorts].join(', ')}）`);
}

export function releasePort(port) {
  if (port) allocatedPorts.delete(Number(port));
}

export async function waitFor(fn, timeoutMs = 15_000, stepMs = 60) {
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
  const pf = process.env.R377_PIDFILE;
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
  const rootEnv = process.env.R377_RUN_ROOT;
  const base = (rootEnv && fs.existsSync(rootEnv))
    ? rootEnv
    : (fs.existsSync('/private/var/tmp') ? '/private/var/tmp' : fs.realpathSync(os.tmpdir()));
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(base, `cgui-r377-${tag}-`)));
  fs.mkdirSync(path.join(dir, 'home', '.claude', 'projects'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'home', '.claude-gui'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'tmp'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'ctl'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'fakebin'), { recursive: true });
  return dir;
}

export function rmDirSafe(dir) {
  if (!dir) return;
  try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 }); } catch { /* 忽略 */ }
}

export function assertNoStore(res, label = '') {
  assert.match(String(res?.headers?.['cache-control'] || ''), /no-store/i, `${label}: 响应须带 Cache-Control: no-store`);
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

export function assertControlFeedSnapshotShape(json, label = '') {
  assert.equal(json?.ok, true, `${label}: ok 须为 true`);
  assert.equal(typeof json?.enabled, 'boolean', `${label}: enabled 须为 boolean`);
  assert.equal(typeof json?.configured, 'boolean', `${label}: configured 须为 boolean`);
  assert.ok(ALLOWED_SOURCE_KINDS.has(json?.sourceKind), `${label}: sourceKind 非法: ${json?.sourceKind}`);
  assert.ok(ALLOWED_STATUSES.has(json?.status), `${label}: status 非法: ${json?.status}`);
  assert.ok(json?.lastFetchedAt === null || typeof json?.lastFetchedAt === 'number', `${label}: lastFetchedAt 须为 number|null`);
  assert.ok(json?.errorCode === null || ALLOWED_ERROR_CODES.has(json?.errorCode), `${label}: errorCode 不在封闭枚举内: ${json?.errorCode}`);
  assert.ok(json?.motd === null || typeof json?.motd === 'object', `${label}: motd 须为 object|null`);
  assert.ok(json?.announcement === null || typeof json?.announcement === 'object', `${label}: announcement 须为 object|null`);
  assert.ok(json?.release === null || typeof json?.release === 'object', `${label}: release 须为 object|null`);
  assert.equal(typeof json?.dismissed, 'object', `${label}: dismissed 须为对象`);
  assert.ok(Array.isArray(json?.dismissed?.motd), `${label}: dismissed.motd 须为数组`);
  assert.ok(Array.isArray(json?.dismissed?.announcement), `${label}: dismissed.announcement 须为数组`);
  assert.ok(Array.isArray(json?.dismissed?.release), `${label}: dismissed.release 须为数组`);
  assert.ok(!('customUrl' in json), `${label}: /api/control-feed 响应不得包含 customUrl 字段`);
}

export function tunnelHeaders(hostname, {
  cfIp = '203.0.113.77',
  visitorScheme = 'https',
  origin = `https://${hostname}`,
  cookie = null,
  extra = {},
} = {}) {
  const h = {
    Host: hostname,
    'CF-Ray': `r377-${crypto.randomBytes(4).toString('hex')}-HKG`,
    'CF-Connecting-IP': cfIp,
    'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15',
  };
  if (visitorScheme !== null) h['CF-Visitor'] = JSON.stringify({ scheme: visitorScheme });
  if (origin !== null) h.Origin = origin;
  if (cookie) h.Cookie = cookie;
  return { ...h, ...extra };
}

export function parseAuthCookie(headers) {
  const raw = headers?.['set-cookie'];
  const list = Array.isArray(raw) ? raw : (raw ? [raw] : []);
  const line = list.find((c) => /cgui_token=|cgui_session=|session=/i.test(c)) || list[0] || '';
  if (!line) return null;
  const first = line.split(';')[0] || '';
  return first.includes('=') ? first.trim() : null;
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
    const hasCL = Object.keys(reqHeaders).some((k) => k.toLowerCase() === 'content-length');
    const hasTE = Object.keys(reqHeaders).some((k) => k.toLowerCase() === 'transfer-encoding');
    if (payload !== null && !hasCL && !hasTE) {
      reqHeaders['Content-Length'] = String(payload.length);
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
        const err = new Error(`HTTP ${method} ${reqPath} 超时 (${timeoutMs}ms)`);
        req.destroy(err);
        reject(err);
      }
    }, timeoutMs);
    req.on('error', (err) => { if (!settled) { settled = true; clearTimeout(timer); reject(err); } });
    if (payload !== null) req.end(payload);
    else req.end();
  });
}

/** 启动本机透明边缘反向代理，将浏览器流量伪装为已认证的 Cloudflare 托管隧道流量。 */
export async function startTunnelEdgeProxy(serverPort, tunnelHost, { cfIp = '203.0.113.77', cookie } = {}) {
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
    fwdHeaders['cf-ray'] = `r377-edge-${crypto.randomBytes(3).toString('hex')}-HKG`;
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
    if (closing) { sock.destroy(); return; }
    trackSocket(sock);
  });

  server.on('upgrade', (req, clientSocket, head) => {
    if (closing) { clientSocket.destroy(); return; }
    trackSocket(clientSocket);
    const upSocket = net.connect(serverPort, '127.0.0.1', () => {
      if (closing) { upSocket.destroy(); clientSocket.destroy(); return; }
      const lines = [`${req.method} ${req.url} HTTP/${req.httpVersion}`];
      const hdrs = { ...req.headers };
      hdrs.host = tunnelHost;
      hdrs.origin = `https://${tunnelHost}`;
      hdrs['cf-ray'] = `r377-ws-${crypto.randomBytes(3).toString('hex')}-HKG`;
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
        const timer = setTimeout(resolve, 2500);
        timer.unref?.();
        try { server.close(() => { clearTimeout(timer); resolve(); }); } catch { clearTimeout(timer); resolve(); }
      });
      releasePort(proxyPort);
    },
  };
}

/** 启动完全隔离的真实 server/index.js 实例（端口段 6800–6809，启用 cu-preload.mjs 劫持 os.homedir/userInfo） */
export async function startIsolatedServer({
  tag = 'srv',
  existingRunDir = null,
  enableFakeCloudflared = false,
  initialPrefs = {},
  extraEnv = {},
} = {}) {
  const ownsDir = !existingRunDir;
  const runDir = existingRunDir || makeRunDir(tag);
  const home = path.join(runDir, 'home');
  const tmpDir = path.join(runDir, 'tmp');
  const ctl = path.join(runDir, 'ctl');
  const fakebin = path.join(runDir, 'fakebin');
  const cfStatePath = path.join(ctl, 'fake-cf-state.json');

  const prefsPath = path.join(home, '.claude-gui', 'prefs.json');
  if (!fs.existsSync(prefsPath)) {
    const ver = readAppVersion();
    const seeded = {
      onboarding: { dismissed: true, completed: true },
      releaseNotesSeen: ver,
      ...initialPrefs,
    };
    fs.writeFileSync(prefsPath, `${JSON.stringify(seeded, null, 2)}\n`);
  }
  const permFlag = path.join(home, '.claude-gui', 'permission-guide-shown.flag');
  if (!fs.existsSync(permFlag)) fs.writeFileSync(permFlag, `${new Date().toISOString()}\n`);

  const settingsFile = path.join(home, '.claude', 'settings.json');
  if (!fs.existsSync(settingsFile)) {
    fs.writeFileSync(settingsFile, `${JSON.stringify({ model: 'claude-sonnet-4-6', env: {} }, null, 2)}\n`);
  }
  const claudeJsonFile = path.join(home, '.claude.json');
  if (!fs.existsSync(claudeJsonFile)) {
    fs.writeFileSync(claudeJsonFile, `${JSON.stringify({
      hasCompletedOnboarding: true,
      mcpServers: {},
      projects: {},
    }, null, 2)}\n`);
  }

  if (enableFakeCloudflared) {
    if (!fs.existsSync(cfStatePath)) fs.writeFileSync(cfStatePath, JSON.stringify({ mode: 'quick-ok' }));
    writeShim(fakebin, 'cloudflared', FAKE_CF_SCRIPT, {
      R349_FAKE_CF_STATE: cfStatePath,
      ...(process.env.R377_PIDFILE ? { R349_PIDFILE: process.env.R377_PIDFILE } : {}),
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
      if (/^(anthropic_|claude_code_|claude_config_dir|http_proxy|https_proxy|all_proxy|no_proxy|node_use_env_proxy|cgui_|ccgui_|openai_api_key|openai_proxy_port|anthropic_proxy_port|gemini_proxy_port|host|port|tunnel_hostname|tunnel_token|cu_allow_)/i.test(k)) {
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
      ...extraEnv,
    });

    child = spawn(process.execPath, ['--import', pathToFileURL(CU_PRELOAD_PATH).href, SERVER_ENTRY], {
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
    for (const p of [port, oaPort, anPort, gmPort]) releasePort(p);
    port = oaPort = anPort = gmPort = null;
    child = null;
  };

  await launch();

  const inst = {
    runDir,
    home,
    ctl,
    get port() { return port; },
    get base() { return base; },
    get proxyPorts() { return { oaPort, anPort, gmPort }; },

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
      return {
        status: res.status,
        headers: Object.fromEntries(res.headers.entries()),
        buf,
        json,
        text,
      };
    },

    async setFakeCfState(state) {
      fs.writeFileSync(cfStatePath, JSON.stringify(state, null, 2));
    },

    async startTunnelAndLogin(accessProfile = 'standard', slug = 'r377-tun', password = 'R377!TunnelGate#2026', cfIp = '203.0.113.77') {
      await inst.api('POST', '/api/tunnel/password', { password, revokeExistingSessions: true });
      await inst.api('POST', '/api/tunnel/emergency-stop').catch(() => {});
      await inst.setFakeCfState({ mode: 'quick-ok', slug });
      const st = await inst.api('POST', '/api/tunnel/start', { mode: 'quick', accessProfile });
      assert.equal(st.status, 200, `启动 ${accessProfile} 隧道应返 200: ${st.text}`);
      const hostname = st.json?.status?.hostname;
      assert.ok(hostname, `隧道启动须返回 hostname: ${st.text}`);
      const lg = await httpRaw(port, {
        method: 'POST',
        path: '/api/login',
        headers: tunnelHeaders(hostname, { cfIp, extra: { 'Content-Type': 'application/json' } }),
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

    readLogs() {
      try { return fs.readFileSync(logPath, 'utf8'); } catch { return ''; }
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
