// r364-session-lru-and-full-scrubber 纯黑盒验收公共脚手架（零内部源码导入、零内部层 Mock）
// 端口硬隔离：独占动态端口区间 6861–6899，硬拒 6677 / 6689 / 6710 / 8788 / 8789 / 8790 / 8798 / 8799
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const SUITE_DIR = path.resolve(__dirname, '..');
export const WORKTREE = path.resolve(SUITE_DIR, '..', '..', '..');
export const SERVER_ENTRY = path.join(WORKTREE, 'server', 'index.js');
export const FAKE_CLAUDE_SCRIPT = path.join(__dirname, 'fake-claude.mjs');
export const FAKE_CF_SCRIPT = path.join(__dirname, 'fake-cloudflared.mjs');

export const PROTECTED_PORTS = new Set([6677, 6689, 6710, 8788, 8789, 8790, 8798, 8799]);
export const PORT_MIN = Number(process.env.R364_PORT_MIN || 6861);
export const PORT_MAX = Number(process.env.R364_PORT_MAX || 6899);

export const WIN_SDK_FAKE_CLI_SKIP = process.platform === 'win32'
  ? 'Windows SDK spawn 仅接受原生 .exe，跳过 .cmd 假 CLI 流式子用例'
  : false;

const allocatedPorts = new Set();
const activeChildPids = new Set();

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const uniq = (prefix = '') => `${prefix}${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
export const newUuid = () => crypto.randomUUID();
export const encodeProjectHash = (dirPath) => {
  let real = dirPath;
  try { real = fs.realpathSync(dirPath); } catch { /* ignore */ }
  return real.replace(/[^a-zA-Z0-9-]/g, '-');
};

process.on('exit', () => {
  for (const pid of activeChildPids) {
    try { process.kill(-pid, 'SIGKILL'); } catch { /* ignore */ }
    try { process.kill(pid, 'SIGKILL'); } catch { /* ignore */ }
  }
});

// 合法 RGB PNG 构造器（带标准 IHDR/IDAT/IEND 与 CRC32，不引入任何伪 PNG）
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[i] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body) >>> 0, 0);
  return Buffer.concat([len, body, crc]);
}

/** 构造合法 PNG 字节流；当 noisy=true 时写入高熵像素以生成可控大体积真 PNG（用于大图行/体积阈值测试）。 */
export function makeSizedPng(width = 16, height = 16, { rgb = [0x25, 0x63, 0xeb], noisy = false } = {}) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const rowLen = 1 + width * 3;
  const raw = Buffer.alloc(rowLen * height);
  if (noisy) {
    let seed = 0x12345678;
    for (let y = 0; y < height; y += 1) {
      const off = y * rowLen;
      raw[off] = 0;
      for (let x = 0; x < width * 3; x += 1) {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        raw[off + 1 + x] = (seed >>> 24) & 0xff;
      }
    }
  } else {
    const singleRow = Buffer.alloc(rowLen);
    singleRow[0] = 0;
    for (let x = 0; x < width; x += 1) {
      singleRow[1 + x * 3] = rgb[0] & 0xff;
      singleRow[2 + x * 3] = rgb[1] & 0xff;
      singleRow[3 + x * 3] = rgb[2] & 0xff;
    }
    for (let y = 0; y < height; y += 1) singleRow.copy(raw, y * rowLen);
  }
  const idat = zlib.deflateSync(raw, { level: noisy ? 0 : 1 });
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

export function writeFileEnsure(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
  return filePath;
}

export function setFileMtime(filePath, mtimeMs) {
  const sec = mtimeMs / 1000;
  fs.utimesSync(filePath, sec, sec);
}

export function assertSafePort(port, label = 'port') {
  const n = Number(port);
  assert.ok(Number.isInteger(n) && n > 0 && n < 65536, `${label}: 非法端口 ${port}`);
  assert.ok(!PROTECTED_PORTS.has(n), `${label}: 硬拒绝受保护端口 ${n}`);
  assert.ok(n >= 6861 && n <= 6899, `${label}: 端口必须位于独占测试区间 6861–6899，实际 ${n}`);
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
  throw new Error(`独占端口段 ${PORT_MIN}–${PORT_MAX} 无可用空闲端口`);
}

export function releasePort(port) {
  allocatedPorts.delete(Number(port));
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
  const pf = process.env.R364_PIDFILE;
  if (pf) {
    try { fs.appendFileSync(pf, `${name} ${pid}\n`); } catch { /* ignore */ }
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
  const rootEnv = process.env.R364_RUN_ROOT;
  const base = (rootEnv && fs.existsSync(rootEnv))
    ? rootEnv
    : fs.realpathSync(os.tmpdir());
  fs.mkdirSync(base, { recursive: true });
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(base, `cgui-r364-${tag}-`)));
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
  try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 }); } catch { /* ignore */ }
}

export function httpRaw(port, {
  target = '127.0.0.1',
  method = 'GET',
  path: reqPath = '/',
  body,
  headers = {},
  timeoutMs = 25_000,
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
        try { json = JSON.parse(text); } catch { /* non-JSON */ }
        resolve({ status: res.statusCode ?? 0, headers: res.headers, body: buf, text, json });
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

export function tunnelHeaders(hostname, {
  cfIp = '203.0.113.64',
  visitorScheme = 'https',
  origin = `https://${hostname}`,
  cookie = null,
  extra = {},
} = {}) {
  const h = {
    Host: hostname,
    'CF-Ray': `r364-${crypto.randomBytes(4).toString('hex')}-HKG`,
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

/** 本机透明边缘反向代理，将浏览器请求伪装为公网托管隧道流量（支持随时切回/停用）。 */
export async function startTunnelEdgeProxy(serverPort, tunnelHost, { cfIp = '203.0.113.64', cookie } = {}) {
  assertSafePort(serverPort, 'edge proxy upstream');
  const proxyPort = await findFreePort('127.0.0.1');
  const activeSockets = new Set();
  let closing = false;
  const trackSocket = (sock) => {
    if (!sock) return;
    activeSockets.add(sock);
    const done = () => activeSockets.delete(sock);
    sock.once('close', done);
    sock.once('error', done);
  };

  const server = http.createServer((req, res) => {
    if (closing) {
      if (!res.headersSent) res.writeHead(503);
      res.end('closing');
      return;
    }
    const fwdHeaders = { ...req.headers };
    fwdHeaders.host = tunnelHost;
    fwdHeaders['cf-ray'] = `r364-edge-${crypto.randomBytes(3).toString('hex')}-HKG`;
    fwdHeaders['cf-connecting-ip'] = cfIp;
    fwdHeaders['cf-visitor'] = JSON.stringify({ scheme: 'https' });
    if (fwdHeaders.origin) fwdHeaders.origin = `https://${tunnelHost}`;
    if (fwdHeaders.referer) fwdHeaders.referer = `https://${tunnelHost}/`;
    if (cookie) fwdHeaders.cookie = fwdHeaders.cookie ? `${cookie}; ${fwdHeaders.cookie}` : cookie;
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
      res.end('upstream error');
    });
    req.on('aborted', () => up.destroy());
    req.pipe(up);
  });

  server.on('connection', (sock) => { if (closing) sock.destroy(); else trackSocket(sock); });
  server.on('upgrade', (req, clientSocket, head) => {
    if (closing) { clientSocket.destroy(); return; }
    trackSocket(clientSocket);
    const upSocket = net.connect(serverPort, '127.0.0.1', () => {
      if (closing) { upSocket.destroy(); clientSocket.destroy(); return; }
      const lines = [`${req.method} ${req.url} HTTP/${req.httpVersion}`];
      const hdrs = { ...req.headers };
      hdrs.host = tunnelHost;
      hdrs.origin = `https://${tunnelHost}`;
      hdrs['cf-ray'] = `r364-ws-${crypto.randomBytes(3).toString('hex')}-HKG`;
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
      for (const s of [...activeSockets]) { try { s.destroy(); } catch { /* ignore */ } }
      activeSockets.clear();
      server.closeIdleConnections?.();
      server.closeAllConnections?.();
      await new Promise((resolve) => {
        let done = false;
        const fin = () => { if (!done) { done = true; clearTimeout(t); resolve(); } };
        const t = setTimeout(fin, 3000);
        t.unref?.();
        try { server.close(() => fin()); } catch { fin(); }
      });
      releasePort(proxyPort);
    },
  };
}

/** 构造仅包含 node（不含 rg/ripgrep/grep）的极简 PATH 目录，模拟最小精简运行环境。 */
export function makeMinimalPathDir(runDir) {
  const minBin = path.join(runDir, 'minbin');
  fs.mkdirSync(minBin, { recursive: true });
  const linkName = process.platform === 'win32' ? 'node.exe' : 'node';
  const linkPath = path.join(minBin, linkName);
  try { fs.unlinkSync(linkPath); } catch { /* ignore */ }
  try {
    fs.symlinkSync(process.execPath, linkPath);
  } catch {
    fs.copyFileSync(process.execPath, linkPath);
  }
  return minBin;
}

/** 启动完全隔离的真实 server/index.js 实例（独占端口段 6861–6899）。 */
export async function startIsolatedServer({
  tag = 'srv',
  skipCreateProjectsDir = false,
  minimalPathNoRg = false,
  enableFakeCloudflared = false,
  initialPrefs = null,
  extraEnv = {},
} = {}) {
  const runDir = makeRunDir(tag);
  const home = path.join(runDir, 'home');
  const tmpDir = path.join(runDir, 'tmp');
  const ctl = path.join(runDir, 'ctl');
  const fakebin = path.join(runDir, 'fakebin');
  const wsRoot = path.join(runDir, 'workspaces');
  const cfStatePath = path.join(ctl, 'fake-cf-state.json');

  if (skipCreateProjectsDir) {
    rmDirSafe(path.join(home, '.claude', 'projects'));
  }

  let pkgVer = '0.0.0';
  try { pkgVer = JSON.parse(fs.readFileSync(path.join(WORKTREE, 'package.json'), 'utf8')).version || pkgVer; } catch { /* ignore */ }
  const prefsObj = initialPrefs !== null ? initialPrefs : { releaseNotesSeen: pkgVer };
  if (prefsObj !== undefined) {
    writeFileEnsure(path.join(home, '.claude-gui', 'prefs.json'), `${JSON.stringify(prefsObj, null, 2)}\n`);
  }
  writeFileEnsure(path.join(home, '.claude-gui', 'permission-guide-shown.flag'), `${new Date().toISOString()}\n`);
  writeFileEnsure(path.join(home, '.claude', 'settings.json'), `${JSON.stringify({ model: 'claude-sonnet-4-6', env: {} }, null, 2)}\n`);
  writeFileEnsure(path.join(home, '.claude.json'), `${JSON.stringify({ hasCompletedOnboarding: true, mcpServers: {}, projects: {} }, null, 2)}\n`);

  const cliShim = writeShim(fakebin, 'claude', FAKE_CLAUDE_SCRIPT, {
    R364_CTL_DIR: ctl,
    ...(process.env.R364_PIDFILE ? { R364_PIDFILE: process.env.R364_PIDFILE } : {}),
  });
  writeFileEnsure(path.join(home, '.claude-gui', 'claude-bin.json'), `${JSON.stringify({ path: cliShim }, null, 2)}\n`);

  if (enableFakeCloudflared) {
    writeFileEnsure(cfStatePath, JSON.stringify({ mode: 'quick-ok' }));
    writeShim(fakebin, 'cloudflared', FAKE_CF_SCRIPT, {
      R364_FAKE_CF_STATE: cfStatePath,
      ...(process.env.R364_PIDFILE ? { R364_PIDFILE: process.env.R364_PIDFILE } : {}),
    });
  }

  const port = await findFreePort();
  const oaPort = await findFreePort();
  const anPort = await findFreePort();
  const gmPort = await findFreePort();
  const logPath = path.join(runDir, `server-${port}.log`);
  const logFd = fs.openSync(logPath, 'a');

  const env = { ...process.env };
  for (const k of Object.keys(env)) {
    if (/^(anthropic_|claude_code_|claude_config_dir|http_proxy|https_proxy|all_proxy|no_proxy|node_use_env_proxy|cgui_|ccgui_|openai_api_key|openai_proxy_port|anthropic_proxy_port|gemini_proxy_port|host|port|tunnel_hostname|tunnel_token)/i.test(k)) {
      delete env[k];
    }
  }
  const effectivePath = minimalPathNoRg
    ? makeMinimalPathDir(runDir)
    : `${fakebin}${path.delimiter}${env.PATH || '/usr/bin:/bin'}`;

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
    R364_CTL_DIR: ctl,
    ...extraEnv,
  });

  const child = spawn(process.execPath, [SERVER_ENTRY], {
    cwd: WORKTREE,
    env,
    stdio: ['ignore', logFd, logFd],
    detached: process.platform !== 'win32',
  });
  recordPid(`server-${tag}`, child.pid);
  const base = `http://127.0.0.1:${port}`;

  const ready = await waitFor(async () => {
    if (child.exitCode !== null) return null;
    const r = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(1500) });
    return r.ok ? true : null;
  }, 25_000, 100);

  if (!ready) {
    let tail = '';
    try { tail = fs.readFileSync(logPath, 'utf8').slice(-1800); } catch { /* ignore */ }
    throw new Error(`隔离后端启动失败 (port=${port}, exit=${child.exitCode}):\n${tail}`);
  }

  await fetch(`${base}/api/onboarding/dismiss`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ mode: 'dismiss' }),
    signal: AbortSignal.timeout(3000),
  }).catch(() => {});

  const claudeJsonFile = path.join(home, '.claude.json');
  const prefsFile = path.join(home, '.claude-gui', 'prefs.json');

  const inst = {
    runDir,
    home,
    tmpDir,
    ctl,
    wsRoot,
    port,
    base,
    prefsFile,
    projectsDir: path.join(home, '.claude', 'projects'),

    registerExistingDir(dir, { trusted = true } = {}) {
      let real = dir;
      try { real = fs.realpathSync(dir); } catch { /* ignore */ }
      const hash = encodeProjectHash(real);
      const pDir = path.join(home, '.claude', 'projects', hash);
      fs.mkdirSync(pDir, { recursive: true });
      writeFileEnsure(path.join(pDir, '.cgui-meta.json'), `${JSON.stringify({ cwd: real, addedAt: Date.now() })}\n`);
      if (trusted) {
        const cj = JSON.parse(fs.readFileSync(claudeJsonFile, 'utf8'));
        cj.projects = cj.projects || {};
        cj.projects[real] = { ...(cj.projects[real] || {}), hasTrustDialogAccepted: true };
        fs.writeFileSync(claudeJsonFile, `${JSON.stringify(cj, null, 2)}\n`);
        const trustFile = path.join(home, '.claude-gui', 'workspace-trust.json');
        let tObj = {};
        try { tObj = JSON.parse(fs.readFileSync(trustFile, 'utf8')) || {}; } catch { /* ignore */ }
        if (!Array.isArray(tObj.ccGui)) tObj.ccGui = [];
        if (!tObj.ccGui.includes(real)) tObj.ccGui.push(real);
        fs.writeFileSync(trustFile, `${JSON.stringify(tObj, null, 2)}\n`);
      }
      return { cwd: real, hash, pDir, name: path.basename(real) };
    },

    createWorkspace(name = 'ws', { exactName = false } = {}) {
      fs.mkdirSync(wsRoot, { recursive: true });
      let dir;
      if (exactName) {
        dir = path.join(wsRoot, name);
        fs.mkdirSync(dir, { recursive: true });
        dir = fs.realpathSync(dir);
      } else {
        dir = fs.realpathSync(fs.mkdtempSync(path.join(wsRoot, `${name}-`)));
      }
      writeFileEnsure(path.join(dir, 'README.md'), `# ${name}\n`);
      return inst.registerExistingDir(dir, { trusted: true });
    },

    writeRawSession(proj, { sid = newUuid(), title = null, lines = [], mtimeMs = null } = {}) {
      const all = [...lines];
      if (title && !all.some((l) => l.type === 'custom-title')) {
        all.push({ type: 'custom-title', customTitle: title, sessionId: sid });
      }
      const file = path.join(proj.pDir, `${sid}.jsonl`);
      writeFileEnsure(file, `${all.map((l) => JSON.stringify(l)).join('\n')}\n`);
      if (typeof mtimeMs === 'number') setFileMtime(file, mtimeMs);
      return { sid, file, title, cwd: proj.cwd, hash: proj.hash };
    },

    /** 构造标准多轮会话；支持纯文字、纯图/块数组、工具调用（每轮 4 条消息）、额外噪声记录与精确 mtime。 */
    seedSession(proj, {
      sid = newUuid(),
      title = null,
      turns = [],
      extraTailLines = [],
      model = 'claude-sonnet-4-6',
      baseTsMs = Date.now() - 3_600_000,
      stepMs = 5_000,
      mtimeMs = null,
    } = {}) {
      const baseFields = { sessionId: sid, cwd: proj.cwd, version: '2.1.358', userType: 'external', isSidechain: false, gitBranch: '' };
      const lines = [];
      let parentUuid = null;
      const turnMeta = [];

      turns.forEach((turn, idx) => {
        const turnTs = turn.tsMs || (baseTsMs + idx * stepMs);
        if (turn.rawLine) {
          const rUuid = turn.rawLine.uuid || newUuid();
          const line = { ...baseFields, parentUuid, timestamp: new Date(turnTs).toISOString(), ...turn.rawLine, uuid: rUuid };
          lines.push(line);
          if (!turn.rawLine.isSidechain && !turn.rawLine.noChain) parentUuid = rUuid;
          return;
        }

        const uId = turn.uUuid || newUuid();
        const userEntry = {
          ...baseFields,
          parentUuid,
          type: 'user',
          isMeta: Boolean(turn.isMeta),
          uuid: uId,
          timestamp: new Date(turnTs).toISOString(),
          message: { role: 'user', content: turn.userContent !== undefined ? turn.userContent : (turn.q ?? `提问第${idx + 1}轮`) },
          ...(turn.extraUserFields || {}),
        };
        lines.push(userEntry);
        parentUuid = uId;

        if (Array.isArray(turn.tools) && turn.tools.length > 0) {
          const aToolId = newUuid();
          lines.push({
            ...baseFields,
            parentUuid,
            type: 'assistant',
            uuid: aToolId,
            timestamp: new Date(turnTs + 1000).toISOString(),
            message: {
              id: `msg_${aToolId.slice(0, 8)}`,
              type: 'message',
              role: 'assistant',
              model,
              stop_reason: 'tool_use',
              content: turn.tools.map((t, ti) => ({
                type: 'tool_use',
                id: t.id || `toolu_${idx}_${ti}`,
                name: t.name || 'Read',
                input: t.input || { file_path: 'README.md' },
              })),
              usage: { input_tokens: 120, output_tokens: 40 },
            },
          });
          parentUuid = aToolId;

          const trId = newUuid();
          lines.push({
            ...baseFields,
            parentUuid,
            type: 'user',
            isMeta: false,
            uuid: trId,
            timestamp: new Date(turnTs + 1800).toISOString(),
            message: {
              role: 'user',
              content: turn.tools.map((t, ti) => ({
                type: 'tool_result',
                tool_use_id: t.id || `toolu_${idx}_${ti}`,
                is_error: Boolean(t.isError),
                content: t.result ?? 'OK',
              })),
            },
          });
          parentUuid = trId;
        }

        let aId = null;
        if (!turn.omitAssistant) {
          aId = turn.aUuid || newUuid();
          const aContent = turn.assistantContent !== undefined
            ? turn.assistantContent
            : [{ type: 'text', text: turn.a ?? `助手第${idx + 1}轮回复内容` }];
          lines.push({
            ...baseFields,
            parentUuid,
            type: 'assistant',
            uuid: aId,
            timestamp: new Date(turnTs + 2500).toISOString(),
            message: {
              id: `msg_${aId.slice(0, 8)}`,
              type: 'message',
              role: 'assistant',
              model,
              stop_reason: 'end_turn',
              content: aContent,
              usage: turn.usage || { input_tokens: 200, output_tokens: 60 },
            },
          });
          parentUuid = aId;
        }
        turnMeta.push({ idx, uUuid: uId, aUuid: aId, q: turn.q, a: turn.a });
      });

      for (const extra of extraTailLines) lines.push(extra);
      const res = inst.writeRawSession(proj, { sid, title, lines, mtimeMs });
      return { ...res, lastUuid: parentUuid, turns: turnMeta };
    },

    /** 快速生成 N 轮标准长会话（支持每轮附带工具调用，或对全量/指定轮次区间追加固定大小载荷以逼近体积上限）。 */
    seedLongSession(proj, {
      sid = newUuid(),
      title = 'R364长会话',
      turnCount = 150,
      prefix = 'R364LONG',
      withToolPerTurn = false,
      padReplyBytes = 0,
      padTurnRange = null,
      baseTsMs = Date.now() - 7_200_000,
      stepMs = 15_000,
      mtimeMs = null,
    } = {}) {
      const baseFields = { sessionId: sid, cwd: proj.cwd, version: '2.1.358', userType: 'external', isSidechain: false, gitBranch: '' };
      const pad = padReplyBytes > 0 ? ` ${'P'.repeat(padReplyBytes)}` : '';
      const hasPadRange = Array.isArray(padTurnRange) && padTurnRange.length === 2;
      const padStart = hasPadRange ? Number(padTurnRange[0]) : 1;
      const padEnd = hasPadRange ? Number(padTurnRange[1]) : turnCount;
      const outLines = [];
      const uUuids = [];
      const aUuids = [];
      let parentUuid = null;

      for (let i = 1; i <= turnCount; i += 1) {
        const ts = baseTsMs + i * stepMs;
        const uId = `u-${prefix}-${i}`;
        uUuids.push(uId);
        outLines.push(JSON.stringify({
          ...baseFields,
          parentUuid,
          type: 'user',
          isMeta: false,
          uuid: uId,
          timestamp: new Date(ts).toISOString(),
          message: { role: 'user', content: `${prefix}提问第${i}轮：核查回合编号 ${i} 锚点正文` },
        }));
        parentUuid = uId;

        if (withToolPerTurn) {
          const tuId = `tu-${prefix}-${i}`;
          const trId = `tr-${prefix}-${i}`;
          const toolUseId = `toolu_${prefix}_${i}`;
          outLines.push(JSON.stringify({
            ...baseFields,
            parentUuid,
            type: 'assistant',
            uuid: tuId,
            timestamp: new Date(ts + 500).toISOString(),
            message: {
              id: `msg_tu_${prefix}_${i}`,
              type: 'message',
              role: 'assistant',
              model: 'claude-sonnet-4-6',
              stop_reason: 'tool_use',
              content: [{ type: 'tool_use', id: toolUseId, name: 'Read', input: { file_path: `step_${i}.txt` } }],
              usage: { input_tokens: 50, output_tokens: 20 },
            },
          }));
          parentUuid = tuId;
          outLines.push(JSON.stringify({
            ...baseFields,
            parentUuid,
            type: 'user',
            isMeta: false,
            uuid: trId,
            timestamp: new Date(ts + 1000).toISOString(),
            message: {
              role: 'user',
              content: [{ type: 'tool_result', tool_use_id: toolUseId, is_error: false, content: `step ${i} ok` }],
            },
          }));
          parentUuid = trId;
        }

        const aId = `a-${prefix}-${i}`;
        aUuids.push(aId);
        const turnPad = pad && i >= padStart && i <= padEnd ? pad : '';
        outLines.push(JSON.stringify({
          ...baseFields,
          parentUuid,
          type: 'assistant',
          uuid: aId,
          timestamp: new Date(ts + 2000).toISOString(),
          message: {
            id: `msg_${prefix}_${i}`,
            type: 'message',
            role: 'assistant',
            model: 'claude-sonnet-4-6',
            stop_reason: 'end_turn',
            content: [{ type: 'text', text: `${prefix}助手第${i}轮回复摘要：已完成第 ${i} 项核对。${turnPad}` }],
            usage: { input_tokens: 100, output_tokens: 40 },
          },
        }));
        parentUuid = aId;
      }
      if (title) {
        outLines.push(JSON.stringify({ type: 'custom-title', customTitle: title, sessionId: sid }));
      }
      const file = path.join(proj.pDir, `${sid}.jsonl`);
      writeFileEnsure(file, `${outLines.join('\n')}\n`);
      if (typeof mtimeMs === 'number') setFileMtime(file, mtimeMs);
      return { sid, file, title, cwd: proj.cwd, hash: proj.hash, uUuids, aUuids, lastUuid: parentUuid, turnCount };
    },

    /** 向既有 JSONL 末尾连续追加一轮（链式挂在最后一条带 uuid 的主线记录后）。 */
    appendTurnToSession(sess, { q, a, uUuid = newUuid(), aUuid = newUuid(), usage = { input_tokens: 180, output_tokens: 75 } }) {
      const raw = fs.readFileSync(sess.file, 'utf8').split('\n').filter(Boolean);
      let parentUuid = null;
      for (let i = raw.length - 1; i >= 0; i -= 1) {
        try {
          const obj = JSON.parse(raw[i]);
          if (obj && typeof obj.uuid === 'string' && !obj.isSidechain) {
            parentUuid = obj.uuid;
            break;
          }
        } catch { /* ignore */ }
      }
      const now = Date.now();
      const baseFields = { sessionId: sess.sid, cwd: sess.cwd, version: '2.1.358', userType: 'external', isSidechain: false, gitBranch: '' };
      const added = [
        {
          ...baseFields,
          parentUuid,
          type: 'user',
          isMeta: false,
          uuid: uUuid,
          timestamp: new Date(now).toISOString(),
          message: { role: 'user', content: q },
        },
        {
          ...baseFields,
          parentUuid: uUuid,
          type: 'assistant',
          uuid: aUuid,
          timestamp: new Date(now + 1000).toISOString(),
          message: {
            id: `msg_${aUuid.slice(0, 8)}`,
            type: 'message',
            role: 'assistant',
            model: 'claude-sonnet-4-6',
            stop_reason: 'end_turn',
            content: [{ type: 'text', text: a }],
            usage,
          },
        },
      ];
      fs.appendFileSync(sess.file, `${added.map((l) => JSON.stringify(l)).join('\n')}\n`);
      return { uUuid, aUuid };
    },

    writeSubagent(proj, parentSid, agentId, { finalText = 'SUBAGENT_DONE', usage = { input_tokens: 333, output_tokens: 111 } } = {}) {
      const subDir = path.join(proj.pDir, parentSid, 'subagents');
      fs.mkdirSync(subDir, { recursive: true });
      const ts = Date.now() - 5_000;
      const baseFields = { sessionId: agentId, cwd: proj.cwd, version: '2.1.358', userType: 'external', isSidechain: true };
      const u1 = newUuid();
      const a1 = newUuid();
      const lines = [
        { ...baseFields, parentUuid: null, type: 'user', uuid: u1, timestamp: new Date(ts).toISOString(), message: { role: 'user', content: 'subagent task' } },
        {
          ...baseFields,
          parentUuid: u1,
          type: 'assistant',
          uuid: a1,
          timestamp: new Date(ts + 1000).toISOString(),
          message: {
            id: `msg_sub_${a1.slice(0, 6)}`,
            type: 'message',
            role: 'assistant',
            model: 'claude-sonnet-4-6',
            stop_reason: 'end_turn',
            content: [{ type: 'text', text: finalText }],
            usage,
          },
        },
      ];
      const file = path.join(subDir, `${agentId}.jsonl`);
      writeFileEnsure(file, `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`);
      writeFileEnsure(path.join(subDir, `${agentId}.meta.json`), JSON.stringify({ toolUseId: `toolu_${agentId}`, agentType: 'general', description: agentId }));
      return { agentId, file };
    },

    writeScript(name, steps) {
      writeFileEnsure(path.join(ctl, 'scripts', `${name}.json`), JSON.stringify(steps, null, 2));
    },

    touchCtl(rel) {
      writeFileEnsure(path.join(ctl, rel), String(Date.now()));
    },

    hasCtl(rel) {
      return fs.existsSync(path.join(ctl, rel));
    },

    setFakeCfState(state) {
      writeFileEnsure(cfStatePath, JSON.stringify(state, null, 2));
    },

    async api(method, urlPath, body, { headers = {}, timeoutMs = 25_000, signal = undefined } = {}) {
      const reqHeaders = { ...headers };
      if (body !== undefined && !Object.keys(reqHeaders).some((k) => k.toLowerCase() === 'content-type')) {
        reqHeaders['content-type'] = 'application/json';
      }
      const res = await fetch(`${base}${urlPath}`, {
        method,
        headers: reqHeaders,
        body: body !== undefined ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined,
        signal: signal || AbortSignal.timeout(timeoutMs),
      });
      const buf = Buffer.from(await res.arrayBuffer());
      const text = buf.toString('utf8');
      let json = null;
      try { json = JSON.parse(text); } catch { /* ignore */ }
      return { status: res.status, headers: res.headers, body: buf, text, json };
    },

    async startTunnelAndLogin(accessProfile = 'standard', slug = 'r364-tun', password = 'R364!Tunnel#2026', cfIp = '203.0.113.64') {
      await inst.api('POST', '/api/tunnel/password', { password, revokeExistingSessions: true });
      await inst.api('POST', '/api/tunnel/emergency-stop').catch(() => {});
      inst.setFakeCfState({ mode: 'quick-ok', slug });
      const st = await inst.api('POST', '/api/tunnel/start', { mode: 'quick', accessProfile });
      assert.equal(st.status, 200, `启动隧道应返 200: ${st.text}`);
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

    async stop() {
      if (child && child.exitCode === null) {
        const pid = child.pid;
        if (process.platform !== 'win32') {
          try { process.kill(-pid, 'SIGTERM'); } catch { /* ignore */ }
        }
        try { child.kill('SIGTERM'); } catch { /* ignore */ }
        const end = Date.now() + 4500;
        while (child.exitCode === null && Date.now() < end) await sleep(60);
        if (child.exitCode === null) {
          if (process.platform !== 'win32') {
            try { process.kill(-pid, 'SIGKILL'); } catch { /* ignore */ }
          }
          try { child.kill('SIGKILL'); } catch { /* ignore */ }
        }
        activeChildPids.delete(pid);
      }
      try { fs.closeSync(logFd); } catch { /* ignore */ }
      const cliPidFile = path.join(ctl, 'cli-pids.log');
      if (fs.existsSync(cliPidFile)) {
        for (const l of fs.readFileSync(cliPidFile, 'utf8').split('\n').filter(Boolean)) {
          const p = Number(l.trim().split(/\s+/).at(-1));
          if (Number.isInteger(p) && p > 1) { try { process.kill(p, 'SIGKILL'); } catch { /* ignore */ } }
        }
      }
      for (const p of [port, oaPort, anPort, gmPort]) releasePort(p);
      try { fs.chmodSync(inst.prefsFile, 0o600); } catch { /* ignore */ }
      try { fs.chmodSync(inst.projectsDir, 0o700); } catch { /* ignore */ }
      rmDirSafe(runDir);
    },
  };

  return inst;
}
