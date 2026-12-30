// r362-browser-ux-redesign 纯黑盒验收核心脚手架（零内部模块导入，不 mock 内部层）
// 隔离纪律：
//   1. 独占端口段 6941–6979，硬拒受保护端口 {6677, 6689, 6710, 8788, 8789, 8790, 8798, 8799}
//   2. 使用 os.tmpdir() 下 mkdtempSync 隔离临时 HOME / USERPROFILE / TMPDIR，绝不触碰宿主机真实配置或浏览器目录
//   3. 所有子进程均记录 PID，收尾仅按记录 PID 精准回收，严禁按端口或进程名批杀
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
export const SUITE_DIR = path.resolve(__dirname, '..');
export const WORKTREE = path.resolve(__dirname, '..', '..', '..', '..');
export const SERVER_ENTRY = path.join(WORKTREE, 'server', 'index.js');
export const CU_PRELOAD_URL = pathToFileURL(path.join(WORKTREE, 'tests', 'unit', 'q8-helpers', 'cu-preload.mjs')).href;
export const FAKE_CF_SCRIPT = path.join(__dirname, 'fake-cloudflared.mjs');

export const PROTECTED_PORTS = new Set([6677, 6689, 6710, 8788, 8789, 8790, 8798, 8799]);
export const PORT_MIN = 6941;
export const PORT_MAX = 6979;

export const TMP_BASE = fs.realpathSync(os.tmpdir());
export const HOST_HOME = process.env.R362_HOST_HOME || os.homedir();

export const DEFAULT_QUICK_PORTS = [
  { label: 'Vite', port: 5173 },
  { label: 'Next / React', port: 3000 },
  { label: 'Vite Preview', port: 4173 },
  { label: 'Web Dev', port: 8080 },
  { label: 'Python / FastAPI', port: 8000 },
];

const allocatedPorts = new Set();
const activeChildPids = new Set();

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const uniq = (prefix = '') => `${prefix}${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;

process.on('exit', () => {
  for (const pid of activeChildPids) {
    try { process.kill(-pid, 'SIGKILL'); } catch { /* ignore */ }
    try { process.kill(pid, 'SIGKILL'); } catch { /* ignore */ }
  }
});

export function isPidAlive(pid) {
  if (!Number.isInteger(Number(pid)) || Number(pid) <= 1) return false;
  try {
    process.kill(Number(pid), 0);
    return true;
  } catch {
    return false;
  }
}

export function assertSafePort(port, label = 'port', { requireRange = true } = {}) {
  const n = Number(port);
  assert.ok(Number.isInteger(n) && n > 0 && n < 65536, `${label}: 非法端口 ${port}`);
  assert.ok(!PROTECTED_PORTS.has(n), `${label}: 严禁触碰受保护端口 ${n}`);
  if (requireRange) {
    assert.ok(n >= PORT_MIN && n <= PORT_MAX, `${label}: 必须位于独占端口段 ${PORT_MIN}–${PORT_MAX}，实际 ${n}`);
  }
  return n;
}

function probePortAvailable(port, host, ipv6Only = false) {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.once('error', () => resolve(false));
    const opts = ipv6Only ? { port, host, ipv6Only: true } : { port, host };
    s.listen(opts, () => s.close(() => resolve(true)));
  });
}

export async function findFreePort(host = '127.0.0.1', { ipv6Only = false } = {}) {
  const candidates = [];
  for (let p = PORT_MIN; p <= PORT_MAX; p += 1) {
    if (!PROTECTED_PORTS.has(p) && !allocatedPorts.has(p)) candidates.push(p);
  }
  const offset = candidates.length ? Math.floor(Math.random() * candidates.length) : 0;
  for (let i = 0; i < candidates.length; i += 1) {
    const port = candidates[(offset + i) % candidates.length];
    const okPrimary = await probePortAvailable(port, host, ipv6Only);
    if (!okPrimary) continue;
    // 若要求仅 IPv6 监听，同步确认 127.0.0.1 端口空闲，保证双栈探测不会误连到 IPv4
    if (ipv6Only) {
      const okV4Free = await probePortAvailable(port, '127.0.0.1', false);
      if (!okV4Free) continue;
    }
    allocatedPorts.add(port);
    return port;
  }
  throw new Error(`独占端口段 ${PORT_MIN}–${PORT_MAX} 无可用空闲端口 (host=${host}, ipv6Only=${ipv6Only})`);
}

export function releasePort(port) {
  allocatedPorts.delete(Number(port));
}

export function recordPid(name, pid) {
  if (!pid) return;
  activeChildPids.add(pid);
  const pf = process.env.R362_PIDFILE;
  if (pf) {
    try { fs.appendFileSync(pf, `${name} ${pid}\n`); } catch { /* ignore */ }
  }
}

export function removePid(pid) {
  activeChildPids.delete(pid);
}

export async function killPidTree(pid, waitMs = 3_500) {
  if (!pid || !isPidAlive(pid)) {
    removePid(pid);
    return;
  }
  let childPids = [];
  if (process.platform !== 'win32') {
    const kids = spawnSync('pgrep', ['-P', String(pid)], { encoding: 'utf8' });
    childPids = String(kids.stdout || '').split('\n').map((s) => Number(s.trim())).filter((n) => n > 1);
  }
  for (const c of childPids) {
    try { process.kill(c, 'SIGTERM'); } catch { /* ignore */ }
  }
  try { process.kill(-pid, 'SIGTERM'); } catch { /* ignore */ }
  try { process.kill(pid, 'SIGTERM'); } catch { /* ignore */ }

  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline && isPidAlive(pid)) {
    await sleep(60);
  }
  if (isPidAlive(pid)) {
    for (const c of childPids) {
      try { process.kill(c, 'SIGKILL'); } catch { /* ignore */ }
    }
    try { process.kill(-pid, 'SIGKILL'); } catch { /* ignore */ }
    try { process.kill(pid, 'SIGKILL'); } catch { /* ignore */ }
  }
  removePid(pid);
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

export function makeRunDir(tag = 'run') {
  const rootEnv = process.env.R362_RUN_ROOT;
  const parent = (rootEnv && fs.existsSync(rootEnv)) ? rootEnv : TMP_BASE;
  const dir = fs.mkdtempSync(path.join(parent, `cgui-r362-${process.pid}-${tag}-`));
  const real = fs.realpathSync(dir);
  const home = path.join(real, 'home');
  fs.mkdirSync(path.join(home, '.claude', 'projects'), { recursive: true });
  fs.mkdirSync(path.join(home, '.claude-gui', 'cu-runtime'), { recursive: true });
  fs.mkdirSync(path.join(home, 'work'), { recursive: true });
  fs.mkdirSync(path.join(real, 'tmp'), { recursive: true });
  fs.mkdirSync(path.join(real, 'fakebin'), { recursive: true });
  fs.mkdirSync(path.join(real, 'ctl'), { recursive: true });
  return { runDir: real, home };
}

export function rmDirSafe(dir) {
  if (!dir) return;
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  } catch { /* ignore */ }
}

export function assertNoStoreHeaders(res, label = 'response', { requirePragma = false } = {}) {
  const ct = String(res.headers?.['content-type'] || '').toLowerCase();
  const cc = String(res.headers?.['cache-control'] || '').toLowerCase();
  assert.ok(ct.includes('application/json'), `${label}: Content-Type 须含 application/json，实际 "${ct}"`);
  assert.ok(cc.includes('no-store'), `${label}: Cache-Control 须含 no-store，实际 "${cc}"`);
  if (requirePragma) {
    assert.ok(cc.includes('no-cache') && cc.includes('must-revalidate'), `${label}: Cache-Control 须含 no-store, no-cache, must-revalidate，实际 "${cc}"`);
    const pragma = String(res.headers?.['pragma'] || '').toLowerCase();
    assert.equal(pragma, 'no-cache', `${label}: Pragma 须为 no-cache，实际 "${pragma}"`);
  }
}

export function assertErrorJson(res, status, code, label = 'error', { requirePragma = false } = {}) {
  assert.equal(res.status, status, `${label}: 期望 HTTP ${status}，实际 ${res.status} (${String(res.text || '').slice(0, 240)})`);
  assertNoStoreHeaders(res, label, { requirePragma });
  assert.equal(res.json?.ok, false, `${label}: ok 必须为 false`);
  if (code) {
    assert.equal(res.json?.code, code, `${label}: 期望 code=${code}，实际 ${res.json?.code} (${res.json?.error || ''})`);
  }
  assert.equal(typeof res.json?.error, 'string', `${label}: error 须为非空字符串`);
  assert.ok(res.json.error.length > 0, `${label}: error 不能为空`);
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

export function installFakeClaudeCli(binDir, version = '2.1.358') {
  fs.mkdirSync(binDir, { recursive: true });
  if (process.platform === 'win32') {
    const cmdPath = path.join(binDir, 'claude.cmd');
    fs.writeFileSync(cmdPath, `@echo off\r\necho ${version} (Claude Code)\r\n`, 'utf8');
    return cmdPath;
  }
  const p = path.join(binDir, 'claude');
  fs.writeFileSync(
    p,
    `#!/bin/sh\nif [ "$1" = "--version" ] || [ "$1" = "-v" ]; then echo "${version} (Claude Code)"; exit 0; fi\nexit 0\n`,
    { mode: 0o755 },
  );
  fs.chmodSync(p, 0o755);
  return p;
}

/** 轻量外部假 cua-driver（按公开 CLI 协议响应，用于外部浏览器接管设置验收） */
export function installFakeCuaDriver(runDir) {
  const dir = path.join(runDir, 'fake-cua');
  fs.mkdirSync(dir, { recursive: true });
  const scriptPath = path.join(dir, 'cua-driver.mjs');
  fs.writeFileSync(scriptPath, `#!/usr/bin/env node
import fs from 'node:fs';
import net from 'node:net';
const argv = process.argv.slice(2);
if (argv.includes('--version')) {
  process.stdout.write('cua-driver 0.76.7\\n');
  process.exit(0);
}
if (argv[0] === 'serve') {
  const idx = argv.indexOf('--socket');
  const sock = idx >= 0 ? argv[idx + 1] : '';
  if (sock) {
    try { fs.unlinkSync(sock); } catch {}
    const srv = net.createServer((s) => s.end());
    srv.listen(sock);
    const stop = () => { try { srv.close(); } catch {} try { fs.unlinkSync(sock); } catch {} process.exit(0); };
    process.on('SIGTERM', stop);
    process.on('SIGINT', stop);
    setInterval(() => {}, 60000);
  }
}
`, { mode: 0o755 });
  return writeShim(dir, 'cua-driver', scriptPath);
}

function escapeSb(p) {
  return String(p).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function maybeCreateNoKernelSandbox(runDir) {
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
  const sysBrowsers = [
    '/Applications/Google Chrome.app',
    '/Applications/Microsoft Edge.app',
    '/Applications/Chromium.app',
  ];
  if (HOST_HOME) {
    sysBrowsers.push(
      path.join(HOST_HOME, 'Applications', 'Google Chrome.app'),
      path.join(HOST_HOME, 'Applications', 'Microsoft Edge.app'),
    );
  }
  for (const p of sysBrowsers) {
    lines.push(`(deny file-read* process-exec (subpath "${escapeSb(p)}"))`);
  }
  const file = path.join(runDir, `sandbox-${uniq()}.sb`);
  fs.writeFileSync(file, `${lines.join('\n')}\n`);
  return file;
}

export function tunnelHeaders(hostname, {
  cfIp = '203.0.113.62',
  visitorScheme = 'https',
  origin = `https://${hostname}`,
  cookie = null,
  extra = {},
} = {}) {
  const h = {
    Host: hostname,
    'CF-Ray': `r362-${crypto.randomBytes(4).toString('hex')}-HKG`,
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

/** 通过 node:http 发原始请求 */
export function httpRaw(port, {
  target = '127.0.0.1',
  method = 'GET',
  path: reqPath = '/',
  body,
  headers = {},
  timeoutMs = 30_000,
  requireRange = true,
} = {}) {
  assertSafePort(port, 'httpRaw 目标端口', { requireRange });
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
        try { json = JSON.parse(text); } catch { /* non-JSON */ }
        resolve({ status: res.statusCode, headers: res.headers, buf, text, json });
      });
      res.on('error', (err) => {
        if (!settled) { settled = true; clearTimeout(timer); reject(err); }
      });
    });
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        const err = new Error(`httpRaw 超时 (${timeoutMs}ms): ${method} ${reqPath}`);
        req.destroy(err);
        reject(err);
      }
    }, timeoutMs);
    req.on('error', (err) => {
      if (!settled) { settled = true; clearTimeout(timer); reject(err); }
    });
    if (payload !== null) req.write(payload);
    req.end();
  });
}

/** 原始 TCP HTTP/1.1 请求：可精确发出重复同名请求头（如双 X-CGUI-Grant-Token） */
export function rawTcpHttpRequest(port, {
  method = 'POST',
  path: reqPath = '/',
  headerLines = [],
  body = '',
  timeoutMs = 15_000,
} = {}) {
  assertSafePort(port, 'rawTcpHttpRequest 目标端口');
  const payload = Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8');
  const lines = [
    `${method} ${reqPath} HTTP/1.1`,
    `Host: 127.0.0.1:${port}`,
    'Connection: close',
    `Content-Length: ${payload.length}`,
    ...headerLines,
  ];
  const rawReq = Buffer.concat([Buffer.from(`${lines.join('\r\n')}\r\n\r\n`, 'utf8'), payload]);

  return new Promise((resolve, reject) => {
    let settled = false;
    const chunks = [];
    const sock = net.connect(port, '127.0.0.1', () => {
      sock.write(rawReq);
    });
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        try { sock.destroy(); } catch { /* ignore */ }
        reject(new Error(`rawTcpHttpRequest 超时: ${method} ${reqPath}`));
      }
    }, timeoutMs);
    sock.on('data', (c) => chunks.push(c));
    sock.on('end', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const raw = Buffer.concat(chunks).toString('utf8');
      const sep = raw.indexOf('\r\n\r\n');
      const head = sep >= 0 ? raw.slice(0, sep) : raw;
      const bodyStr = sep >= 0 ? raw.slice(sep + 4) : '';
      const headLines = head.split('\r\n');
      const statusMatch = (headLines[0] || '').match(/^HTTP\/\d\.\d\s+(\d{3})/);
      const status = statusMatch ? Number(statusMatch[1]) : 0;
      const headers = {};
      for (const l of headLines.slice(1)) {
        const idx = l.indexOf(':');
        if (idx > 0) {
          const k = l.slice(0, idx).trim().toLowerCase();
          const v = l.slice(idx + 1).trim();
          headers[k] = headers[k] ? `${headers[k]}, ${v}` : v;
        }
      }
      // 处理 chunked 响应体
      let text = bodyStr;
      if (String(headers['transfer-encoding'] || '').toLowerCase().includes('chunked')) {
        const parts = [];
        let pos = 0;
        while (pos < bodyStr.length) {
          const rn = bodyStr.indexOf('\r\n', pos);
          if (rn < 0) break;
          const sz = parseInt(bodyStr.slice(pos, rn).trim(), 16);
          if (!Number.isFinite(sz) || sz <= 0) break;
          parts.push(bodyStr.slice(rn + 2, rn + 2 + sz));
          pos = rn + 2 + sz + 2;
        }
        text = parts.join('');
      }
      let json = null;
      try { json = JSON.parse(text); } catch { /* non-JSON */ }
      resolve({ status, headers, text, json });
    });
    sock.on('error', (err) => {
      if (!settled) { settled = true; clearTimeout(timer); reject(err); }
    });
  });
}

/** 连接应用主 WebSocket (/ws)，支持监听本机直连或公网隧道推送消息 */
export function connectAppWs(port, { headers = {}, origin = undefined, timeoutMs = 8_000 } = {}) {
  assertSafePort(port, 'connectAppWs 端口');
  return new Promise((resolve, reject) => {
    const wsHeaders = { ...headers };
    if (origin !== undefined && origin !== null) wsHeaders.Origin = origin;
    else if (!wsHeaders.Origin && !wsHeaders.origin) wsHeaders.Origin = `http://127.0.0.1:${port}`;

    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, {
      headers: wsHeaders,
      perMessageDeflate: false,
    });
    const messages = [];
    const waiters = [];
    let settled = false;

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        try { ws.terminate(); } catch { /* ignore */ }
        reject(new Error(`connectAppWs 连接超时 (${timeoutMs}ms)`));
      }
    }, timeoutMs);

    ws.on('message', (data) => {
      let msg = null;
      try { msg = JSON.parse(String(data)); } catch { msg = { _raw: String(data) }; }
      messages.push(msg);
      for (let i = waiters.length - 1; i >= 0; i -= 1) {
        const w = waiters[i];
        if (!w.pred || w.pred(msg)) {
          waiters.splice(i, 1);
          clearTimeout(w.timer);
          w.resolve(msg);
        }
      }
    });

    ws.on('error', (err) => {
      if (!settled) { settled = true; clearTimeout(timer); reject(err); }
    });

    ws.on('open', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        ws,
        messages,
        waitForMessage(pred, waitMs = 4_000) {
          const hit = messages.find((m) => !pred || pred(m));
          if (hit) return Promise.resolve(hit);
          return new Promise((resM, rejM) => {
            const w = {
              pred,
              resolve: resM,
              timer: setTimeout(() => {
                const idx = waiters.indexOf(w);
                if (idx >= 0) waiters.splice(idx, 1);
                rejM(new Error(`等待 /ws 消息超时 (${waitMs}ms)，已收到: ${JSON.stringify(messages.slice(-5))}`));
              }, waitMs),
            };
            waiters.push(w);
          });
        },
        close() {
          try { ws.close(); } catch { /* ignore */ }
        },
        terminate() {
          try { ws.terminate(); } catch { /* ignore */ }
        },
      });
    });
  });
}

/** 经公开 /ws 获取原生桌面宿主 cu:grant-token */
export function getGrantTokenViaWs(port, { waitMs = 4_000 } = {}) {
  assertSafePort(port, 'getGrantTokenViaWs 端口');
  return new Promise((resolve) => {
    let settled = false;
    let token = null;
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, {
      origin: `http://127.0.0.1:${port}`,
    });
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { ws.terminate(); } catch { /* ignore */ }
      resolve(token);
    };
    const timer = setTimeout(done, waitMs);
    ws.on('message', (raw) => {
      try {
        const msg = JSON.parse(String(raw));
        if (msg?.type === 'cu:grant-token' && typeof msg.token === 'string') {
          token = msg.token;
          done();
        }
      } catch { /* ignore */ }
    });
    ws.on('error', done);
    ws.on('close', done);
  });
}

/** 启动本机透明边缘反向代理（6941–6979），将浏览器流量伪装为已认证的公网托管隧道请求 */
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
    fwdHeaders['cf-ray'] = `r362-edge-${crypto.randomBytes(3).toString('hex')}-HKG`;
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
      hdrs['cf-ray'] = `r362-ws-${crypto.randomBytes(3).toString('hex')}-HKG`;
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
    baseURL: `http://127.0.0.1:${proxyPort}`,
    async close() {
      closing = true;
      for (const sock of [...activeSockets]) {
        try { sock.destroy(); } catch { /* ignore */ }
      }
      activeSockets.clear();
      server.closeIdleConnections?.();
      server.closeAllConnections?.();
      await new Promise((resolve) => {
        let settled = false;
        const finish = () => { if (!settled) { settled = true; clearTimeout(timer); resolve(); } };
        const timer = setTimeout(finish, 3_000);
        timer.unref?.();
        try { server.close(() => finish()); } catch { finish(); }
      });
      releasePort(proxyPort);
    },
  };
}

/** 启动完全隔离的真实 server/index.js 子进程（独占端口段 6941–6979） */
export async function startIsolatedServer({
  tag = 'srv',
  host = '127.0.0.1',
  tauri = false,
  enableFakeCloudflared = false,
  hideSystemBrowsers = false,
  computerUseEnabled = false,
  initialPrefs = null,
  extraEnv = {},
} = {}) {
  const { runDir, home } = makeRunDir(tag);
  const tmpDir = path.join(runDir, 'tmp');
  const fakebin = path.join(runDir, 'fakebin');
  const ctl = path.join(runDir, 'ctl');
  const guiDir = path.join(home, '.claude-gui');
  const cuRuntimeDir = path.join(guiDir, 'cu-runtime');
  const cfStatePath = path.join(ctl, 'fake-cf-state.json');

  // 强隔离断言：隔离 HOME 严禁等于宿主机真实 HOME
  const realIsolatedHome = fs.realpathSync(home);
  const realHostHome = HOST_HOME && fs.existsSync(HOST_HOME) ? fs.realpathSync(HOST_HOME) : HOST_HOME;
  assert.notEqual(realIsolatedHome, realHostHome, '隔离测试 HOME 严禁等于宿主机真实 HOME');

  fs.writeFileSync(path.join(guiDir, 'network.json'), `${JSON.stringify({ host })}\n`, { mode: 0o600 });
  fs.writeFileSync(path.join(guiDir, 'permission-guide-shown.flag'), `${new Date().toISOString()}\n`);

  let pkgVer = '0.0.0';
  try { pkgVer = JSON.parse(fs.readFileSync(path.join(WORKTREE, 'package.json'), 'utf8')).version || pkgVer; } catch { /* ignore */ }
  fs.writeFileSync(path.join(guiDir, 'prefs.json'), `${JSON.stringify({ releaseNotesSeen: pkgVer, ...(initialPrefs || {}) }, null, 2)}\n`);

  const fakeClaude = installFakeClaudeCli(fakebin);
  fs.writeFileSync(path.join(guiDir, 'claude-bin.json'), `${JSON.stringify({ path: fakeClaude }, null, 2)}\n`);

  if (enableFakeCloudflared) {
    fs.writeFileSync(cfStatePath, JSON.stringify({ mode: 'quick-ok' }));
    writeShim(fakebin, 'cloudflared', FAKE_CF_SCRIPT, {
      R362_FAKE_CF_STATE: cfStatePath,
      ...(process.env.R362_PIDFILE ? { R362_PIDFILE: process.env.R362_PIDFILE } : {}),
    });
  }

  fs.mkdirSync(cuRuntimeDir, { recursive: true });
  let fakeCuaPath = null;
  if (computerUseEnabled) {
    fakeCuaPath = installFakeCuaDriver(runDir);
  }
  const cuStatePath = path.join(cuRuntimeDir, 'state.json');
  if (!fs.existsSync(cuStatePath)) {
    fs.writeFileSync(
      cuStatePath,
      `${JSON.stringify({
        enabled: Boolean(computerUseEnabled),
        thirdPartyLoad: true,
        migratedFrom: null,
      }, null, 2)}\n`,
      { mode: 0o600 },
    );
  }

  const port = assertSafePort(await findFreePort(host), 'server port');
  const oaProxyPort = assertSafePort(await findFreePort(), 'openai proxy port');
  const anProxyPort = assertSafePort(await findFreePort(), 'anthropic proxy port');
  const gmProxyPort = assertSafePort(await findFreePort(), 'gemini proxy port');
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
    PATH: `${fakebin}${path.delimiter}${env.PATH || '/usr/bin:/bin'}`,
    PORT: String(port),
    HOST: host,
    OPENAI_PROXY_PORT: String(oaProxyPort),
    ANTHROPIC_PROXY_PORT: String(anProxyPort),
    CGUI_GEMINI_PROXY_PORT: String(gmProxyPort),
    CGUI_DISABLE_FILE_WATCHER: '1',
    CGUI_OPEN_BROWSER: '0',
    CGUI_NO_OPEN: '1',
    DISABLE_AUTOUPDATER: '1',
    NO_PROXY: '127.0.0.1,localhost,::1',
    no_proxy: '127.0.0.1,localhost,::1',
    ...(tauri ? { CGUI_TAURI: '1' } : {}),
    ...(fakeCuaPath ? { CUA_DRIVER_PATH: fakeCuaPath, CCGUI_CUA_DRIVER: fakeCuaPath } : {}),
    ...extraEnv,
  });

  const sbProfile = hideSystemBrowsers ? maybeCreateNoKernelSandbox(runDir) : null;
  const spawnCmd = sbProfile ? '/usr/bin/sandbox-exec' : process.execPath;
  const spawnArgs = sbProfile
    ? ['-f', sbProfile, process.execPath, '--import', CU_PRELOAD_URL, SERVER_ENTRY]
    : ['--import', CU_PRELOAD_URL, SERVER_ENTRY];

  const child = spawn(spawnCmd, spawnArgs, {
    cwd: WORKTREE,
    env,
    detached: process.platform !== 'win32',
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
    } catch { /* wait */ }
    await sleep(140);
  }
  if (!ready) {
    let tail = '';
    try { tail = fs.readFileSync(logPath, 'utf8').slice(-2000); } catch { /* ignore */ }
    await killPidTree(child.pid, 1500);
    try { fs.closeSync(logFd); } catch { /* ignore */ }
    releasePort(port);
    releasePort(oaProxyPort);
    releasePort(anProxyPort);
    releasePort(gmProxyPort);
    rmDirSafe(runDir);
    throw new Error(`隔离后端启动失败 (:${port}): ${tail}`);
  }

  await httpRaw(port, {
    method: 'POST',
    path: '/api/onboarding/dismiss',
    body: {},
    headers: { 'Content-Type': 'application/json' },
  }).catch(() => {});

  const inst = {
    runDir,
    home,
    tmpDir,
    workDir: path.join(home, 'work'),
    guiDir,
    cuRuntimeDir,
    browserPrefsPath: path.join(guiDir, 'browser-prefs.json'),
    profilesRoot: path.join(guiDir, 'browser-profiles'),
    port,
    oaProxyPort,
    anProxyPort,
    gmProxyPort,
    baseURL,
    logPath,
    pid: child.pid,

    api(method, reqPath, body, headers = {}) {
      const hasCt = Object.keys(headers).some((k) => k.toLowerCase() === 'content-type');
      return httpRaw(port, {
        method,
        path: reqPath,
        body,
        headers: {
          ...(body !== undefined && !hasCt ? { 'Content-Type': 'application/json' } : {}),
          ...headers,
        },
      });
    },

    async getGrantToken() {
      const wsTok = await getGrantTokenViaWs(port);
      if (wsTok) return wsTok;
      const tokPath = path.join(cuRuntimeDir, 'panel-token');
      try {
        const raw = fs.readFileSync(tokPath, 'utf8').trim();
        if (raw.length >= 32) return raw;
      } catch { /* ignore */ }
      return null;
    },

    setFakeCfState(state) {
      fs.writeFileSync(cfStatePath, JSON.stringify(state, null, 2));
    },

    async startTunnelAndLogin(accessProfile = 'standard', slug = 'r362-tun', password = 'R362!TunnelGate#2026', cfIp = '203.0.113.62') {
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

    async stop() {
      try {
        await httpRaw(port, {
          method: 'POST',
          path: '/api/managed-browser/close',
          body: {},
          headers: { 'Content-Type': 'application/json' },
          timeoutMs: 6_000,
        });
      } catch { /* ignore */ }
      try {
        await httpRaw(port, {
          method: 'POST',
          path: '/api/tunnel/emergency-stop',
          body: {},
          headers: { 'Content-Type': 'application/json' },
          timeoutMs: 3_000,
        });
      } catch { /* ignore */ }
      try {
        await httpRaw(port, {
          method: 'DELETE',
          path: '/api/web-preview/session',
          timeoutMs: 3_000,
        });
      } catch { /* ignore */ }

      await killPidTree(child.pid, 4_500);
      try { fs.closeSync(logFd); } catch { /* ignore */ }
      releasePort(port);
      releasePort(oaProxyPort);
      releasePort(anProxyPort);
      releasePort(gmProxyPort);
      rmDirSafe(runDir);
    },
  };

  return inst;
}
