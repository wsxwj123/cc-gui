// r375-artifacts-antigravity 纯黑盒验收公共脚手架（零内部模块导入，零内部层 Mock）
// 端口硬隔离：独占端口段 6790–6799，硬拒 6677 / 6689 / 6710 / 8788 / 8789 / 8798 / 8799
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
export const CU_PRELOAD = path.join(WORKTREE, 'tests', 'unit', 'q8-helpers', 'cu-preload.mjs');
export const FAKE_CLAUDE_SCRIPT = path.resolve(SUITE_DIR, '..', 'r349-desktop-ui-final-redesign', 'helpers', 'fake-claude.mjs');
export const FAKE_CF_SCRIPT = path.resolve(SUITE_DIR, '..', 'r349-desktop-ui-final-redesign', 'helpers', 'fake-cloudflared.mjs');

export const PROTECTED_PORTS = new Set([6677, 6689, 6710, 8788, 8789, 8798, 8799]);
export const PORT_MIN = 6790;
export const PORT_MAX = 6799;

export const ARTIFACT_KINDS = new Set(['plan_doc', 'code_diff', 'media', 'interactive_preview']);
export const REVIEW_STATES = ['draft', 'in_review', 'approved', 'changes_requested', 'resolved'];

const allocatedPorts = new Set();
const activeChildPids = new Set();

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const uniq = (prefix = '') => `${prefix}${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
export const newUuid = () => crypto.randomUUID();

export function encodeProjectHash(dirPath) {
  let real = dirPath;
  try { real = fs.realpathSync(dirPath); } catch { /* 保留原路径 */ }
  return real.replace(/[^a-zA-Z0-9-]/g, '-');
}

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
  const pf = process.env.R375_PIDFILE;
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
  const rootEnv = process.env.R375_RUN_ROOT;
  const base = (rootEnv && fs.existsSync(rootEnv))
    ? rootEnv
    : (fs.existsSync('/private/var/tmp') ? '/private/var/tmp' : fs.realpathSync(os.tmpdir()));
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(base, `cgui-r375-${tag}-`)));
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

/** 统一校验 { ok: false, code, error } 错误体与零本机真实路径泄露 */
export function assertErrorContract(res, expectedStatus, expectedCode, homeDir, label = '') {
  if (Array.isArray(expectedStatus)) {
    assert.ok(expectedStatus.includes(res.status), `${label}: 期望状态码 ${expectedStatus.join('/')}，实际 ${res.status} (${res.text})`);
  } else {
    assert.equal(res.status, expectedStatus, `${label}: 期望 HTTP ${expectedStatus}，实际 ${res.status} (${res.text})`);
  }
  assert.ok(res.json && typeof res.json === 'object', `${label}: 失败响应须为 JSON (${res.text})`);
  assert.equal(res.json.ok, false, `${label}: ok 必须为 false`);
  if (Array.isArray(expectedCode)) {
    assert.ok(expectedCode.includes(res.json.code), `${label}: 期望 code 为 ${expectedCode.join('/')}，实际 ${res.json.code}`);
  } else if (expectedCode) {
    assert.equal(res.json.code, expectedCode, `${label}: 期望 code=${expectedCode}，实际 ${res.json.code}`);
  }
  assert.equal(typeof res.json.error, 'string', `${label}: error 必须为字符串`);
  assert.ok(res.json.error.trim().length > 0, `${label}: error 不得为空`);
  assertNoPathLeak(res.text, homeDir, label);
}

export function assertNoPathLeak(text, homeDir, label = '') {
  const s = String(text || '');
  if (homeDir) {
    assert.equal(s.includes(homeDir), false, `${label}: 错误响应泄露隔离 HOME 路径`);
  }
  const user = os.userInfo().username;
  if (user && user.length >= 3) {
    assert.equal(s.includes(`/Users/${user}`), false, `${label}: 错误响应泄露宿主机用户路径`);
  }
  assert.equal(s.includes('/private/var/tmp/cgui-r375-'), false, `${label}: 错误响应泄露运行目录`);
  assert.equal(s.includes('/server/'), false, `${label}: 错误响应泄露服务端源码路径`);
  assert.equal(/\bat\s+\S+\s+\(\//.test(s), false, `${label}: 错误响应泄露调用堆栈`);
}

export function tunnelHeaders(hostname, {
  cfIp = '203.0.113.75',
  visitorScheme = 'https',
  origin = `https://${hostname}`,
  cookie = null,
  extra = {},
} = {}) {
  const h = {
    Host: hostname,
    'CF-Ray': `r375-${crypto.randomBytes(4).toString('hex')}-HKG`,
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

/** 标准 HTTP 请求（保留原始查询串、重复键、裸键、编码变体与任意头/体） */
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
    const hasCL = Object.keys(reqHeaders).some((k) => k.toLowerCase() === 'content-length');
    const hasTE = Object.keys(reqHeaders).some((k) => k.toLowerCase() === 'transfer-encoding');
    if (payload !== null && !hasCL && !hasTE) reqHeaders['Content-Length'] = String(payload.length);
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

/** 原始 TCP HTTP 请求（发送未规范化路径如 %2e%2e 或重复/裸查询参数） */
export function tcpRawHttp(port, rawRequest, timeoutMs = 10_000) {
  assertSafePort(port, 'tcpRawHttp 目标端口');
  return new Promise((resolve, reject) => {
    const sock = net.connect(port, '127.0.0.1');
    const chunks = [];
    let settled = false;
    const done = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { sock.destroy(); } catch { /* 忽略 */ }
      if (err) return reject(err);
      const raw = Buffer.concat(chunks).toString('utf8');
      const splitIdx = raw.indexOf('\r\n\r\n');
      const head = splitIdx >= 0 ? raw.slice(0, splitIdx) : raw;
      const bodyText = splitIdx >= 0 ? raw.slice(splitIdx + 4) : '';
      const headLines = head.split('\r\n');
      const statusMatch = /^HTTP\/\d\.\d\s+(\d{3})/.exec(headLines[0] || '');
      const status = statusMatch ? Number(statusMatch[1]) : 0;
      const headers = {};
      for (const l of headLines.slice(1)) {
        const idx = l.indexOf(':');
        if (idx > 0) headers[l.slice(0, idx).trim().toLowerCase()] = l.slice(idx + 1).trim();
      }
      let json = null;
      try { json = JSON.parse(bodyText); } catch { /* 非 JSON */ }
      resolve({ status, headers, text: bodyText, json, raw });
    };
    const timer = setTimeout(() => done(new Error('tcpRawHttp 超时')), timeoutMs);
    sock.on('connect', () => sock.write(rawRequest));
    sock.on('data', (c) => chunks.push(c));
    sock.on('end', () => done());
    sock.on('error', (err) => done(err));
  });
}

/** 启动本机透明边缘反向代理，将 Playwright 浏览器流量包装为受限公网托管隧道请求 */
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
    fwdHeaders['cf-ray'] = `r375-edge-${crypto.randomBytes(3).toString('hex')}-HKG`;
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
      hdrs['cf-ray'] = `r375-ws-${crypto.randomBytes(3).toString('hex')}-HKG`;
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

// ===========================================================================
// 离线二进制媒体夹具工厂（零外部依赖，仅用 node:zlib）
// ===========================================================================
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
  const t = Buffer.from(type, 'ascii');
  const body = Buffer.concat([t, data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body) >>> 0, 0);
  return Buffer.concat([len, body, crc]);
}

export function makePng(width = 16, height = 16, rgb = [0x25, 0x63, 0xeb]) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const rowLen = 1 + width * 3;
  const raw = Buffer.alloc(height * rowLen);
  for (let y = 0; y < height; y += 1) {
    const off = y * rowLen;
    raw[off] = 0;
    for (let x = 0; x < width; x += 1) {
      raw[off + 1 + x * 3] = rgb[0] & 0xff;
      raw[off + 2 + x * 3] = rgb[1] & 0xff;
      raw[off + 3 + x * 3] = rgb[2] & 0xff;
    }
  }
  return Buffer.concat([sig, pngChunk('IHDR', ihdr), pngChunk('IDAT', zlib.deflateSync(raw, { level: 6 })), pngChunk('IEND', Buffer.alloc(0))]);
}

/** 构造精确字节长度的合法魔数 PNG（在 IEND 后附合规 tEXt/填充块或尾部字节，用于配额与并发测试） */
export function makeSizedPng(targetBytes) {
  const base = makePng(2, 2);
  if (targetBytes <= base.length) return base;
  const iendLen = 12;
  const bodyBeforeIend = base.subarray(0, base.length - iendLen);
  const need = targetBytes - base.length;
  if (need <= 12) return Buffer.concat([base, Buffer.alloc(need, 0x41)]);
  const padData = Buffer.alloc(need - 12, 0x78);
  const padChunk = pngChunk('tEXt', padData);
  return Buffer.concat([bodyBeforeIend, padChunk, base.subarray(base.length - iendLen)]);
}

export function makeJpeg() {
  return Buffer.from('/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=', 'base64');
}

export function makeGif() {
  return Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
}

export function makeWebp() {
  return Buffer.from('UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=', 'base64');
}

export function makeAvif() {
  return Buffer.from('AAAAIGZ0eXBhdmlmAAAAAGF2aWZtaWYxbWlhZk1BMUIAAAD5bWV0YQAAAAAAAAAvaGRscgAAAAAAAAAAcGljdAAAAAAAAAAAAAAAAFBpY3R1cmVIYW5kbGVyAAAAAA5waXRtAAAAAAABAAAAHmlsb2MAAAAARAAAAQABAAAAAQAAASEAAAAbAAAAKGlpbmYAAAAAAAEAAAAaaW5mZQIAAAAAAQAAYXYwMUNvbG9yAAAAAGppcHJwAAAAS2lwY28AAAAUaXNwZQAAAAAAAAAIAAAACAAAABBwaXhpAAAAAAMICAgAAAAMYXYxQ4EADAAAAAATY29scm5jbHgAAgACAAIAAAAAF2lwbWEAAAAAAAAAAQABBAECgwQAAAAjbWRhdAoFGAi/bAIyEhgAAABQAAAAALATUT8UTny0YA==', 'base64');
}

export function makeMp4() {
  return Buffer.from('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', 'base64');
}

export function makeWebm() {
  return Buffer.from('GkXfo59ChoEBQveBAULygQRC84EIQoKEd2VibUKHgQJChYECGFOAZwEAAAAAAALgEU2bdLpNu4tTq4QVSalmU6yBoU27i1OrhBZUrmtTrIHWTbuMU6uEElTDZ1OsggEjTbuMU6uEHFO7a1OsggLK7AEAAAAAAABZAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAVSalmsCrXsYMPQkBNgIxMYXZmNjIuMy4xMDBXQYxMYXZmNjIuMy4xMDBEiYhAj0AAAAAAABZUrmvIrgEAAAAAAAA/14EBc8WIwY+tui88KgCcgQAitZyDdW5kiIEAhoVWX1ZQOIOBASPjg4QF9eEA4JCwgUC6gUCagQJVsIRVuYEBElTDZ/tzc59jwIBnyJlFo4dFTkNPREVSRIeMTGF2ZjYyLjMuMTAwc3PWY8CLY8WIwY+tui88KgBnyKFFo4dFTkNPREVSRIeUTGF2YzYyLjExLjEwMCBsaWJ2cHhnyKFFo4hEVVJBVElPTkSHkzAwOjAwOjAxLjAwMDAwMDAwMAAfQ7Z1QSHngQCjxIEAAICQAwCdASpAAEAAAEcIhYWIhYSIAgICdaoD+AIG6EFcMdITAFVYAP75Ns//rzL68y+vMv+vMv/u837eb9vN/vyAo5aBAGQA0QEABhDEABgAGFgv9AAIjoAAo5aBAMgA0QEABhDEABgAGFgv9AAIjoAAo5aBASwA0QEABhDEABgAGFgv9AAIjoAAo5aBAZAA0QEABhDEABgAGFgv9AAIjoAAo5aBAfQA0QEABhDEABgAGFgv9AAIjoAAo5aBAlgA0QEABhDEABgAGFgv9AAIjoAAo5aBArwA0QEABhAQFGAAYWC/0AAiOgAAo5aBAyAA0QEABhDEABgAGFgv9AAIjoAAo5aBA4QA0QEABhDEABgAGFgv9AAIjoAAHFO7a5G7j7OBALeK94EB8YIBo/CBAw==', 'base64');
}

export function makeStaticSvg(label = 'R375_SVG') {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="120" height="80" viewBox="0 0 120 80"><rect width="120" height="80" rx="8" fill="#2563eb"/><text x="16" y="46" fill="#ffffff" font-size="14">${label}</text></svg>\n`;
}

/** 扫描隔离 HOME 下包含某文件名的所有文件（用于验证拒绝上传后零磁盘落地 & 预置异常媒体文件定位） */
export function findFilesByName(rootDir, fileNameLower) {
  const hits = [];
  const walk = (dir, depth = 0) => {
    if (depth > 8 || !fs.existsSync(dir)) return;
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(full, depth + 1);
      else if (ent.name.toLowerCase() === fileNameLower) hits.push(full);
    }
  };
  walk(rootDir);
  return hits;
}

/** 启动完全隔离的真实 server/index.js 实例（强制 --import cu-preload.mjs + CU_TEST_HOME） */
export async function startIsolatedServer({
  tag = 'srv',
  existingRunDir = null,
  enableFakeCloudflared = false,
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
  const pkgVer = (() => {
    try { return JSON.parse(fs.readFileSync(path.join(WORKTREE, 'package.json'), 'utf8')).version || '0.0.0'; } catch { return '0.0.0'; }
  })();
  const readPrefs = () => {
    try { return JSON.parse(fs.readFileSync(prefsPath, 'utf8')) || {}; } catch { return {}; }
  };
  const writePrefs = (obj) => {
    fs.mkdirSync(path.dirname(prefsPath), { recursive: true });
    fs.writeFileSync(prefsPath, `${JSON.stringify(obj, null, 2)}\n`);
  };
  if (!fs.existsSync(prefsPath)) {
    writePrefs({
      onboarding: { dismissed: true, completed: true },
      releaseNotesSeen: pkgVer,
      customTitles: {},
    });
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

  const cliShim = writeShim(fakebin, 'claude', FAKE_CLAUDE_SCRIPT, {
    R349_CTL_DIR: ctl,
  });
  fs.writeFileSync(path.join(home, '.claude-gui', 'claude-bin.json'), `${JSON.stringify({ path: cliShim }, null, 2)}\n`);

  if (enableFakeCloudflared) {
    if (!fs.existsSync(cfStatePath)) fs.writeFileSync(cfStatePath, JSON.stringify({ mode: 'quick-ok' }));
    writeShim(fakebin, 'cloudflared', FAKE_CF_SCRIPT, {
      R349_FAKE_CF_STATE: cfStatePath,
      ...(process.env.R375_PIDFILE ? { R349_PIDFILE: process.env.R375_PIDFILE } : {}),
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
      R349_CTL_DIR: ctl,
      ...extraEnv,
    });

    const nodeArgs = ['--import', CU_PRELOAD, SERVER_ENTRY];
    child = spawn(process.execPath, nodeArgs, {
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
    wsRoot,
    claudeJsonFile,
    get port() { return port; },
    get base() { return base; },
    get networkConfigPath() { return path.join(home, '.claude-gui', 'network.json'); },

    createWorkspace(name = 'ws') {
      const dir = fs.realpathSync(fs.mkdtempSync(path.join(wsRoot, `${name}-`)));
      const hash = encodeProjectHash(dir);
      const pDir = path.join(home, '.claude', 'projects', hash);
      fs.mkdirSync(pDir, { recursive: true });
      fs.writeFileSync(path.join(pDir, '.cgui-meta.json'), `${JSON.stringify({ cwd: dir, addedAt: Date.now() })}\n`);
      const cj = JSON.parse(fs.readFileSync(claudeJsonFile, 'utf8'));
      cj.projects = cj.projects || {};
      cj.projects[dir] = { ...(cj.projects[dir] || {}), hasTrustDialogAccepted: true };
      fs.writeFileSync(claudeJsonFile, `${JSON.stringify(cj, null, 2)}\n`);
      const trustFile = path.join(home, '.claude-gui', 'workspace-trust.json');
      let tObj = { trusted: [] };
      try { tObj = JSON.parse(fs.readFileSync(trustFile, 'utf8')) || { trusted: [] }; } catch { /* 忽略 */ }
      const list = Array.isArray(tObj.trusted) ? tObj.trusted : [];
      if (!list.includes(dir)) list.push(dir);
      fs.writeFileSync(trustFile, `${JSON.stringify({ ...tObj, trusted: list }, null, 2)}\n`);
      return { cwd: dir, hash, pDir, name: path.basename(dir) };
    },

    writeDiskFile(filePath, content) {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(filePath, content);
      return filePath;
    },

    /** 构造隔离种子会话：同时写 prefs.json customTitles[sid] 与 jsonl custom-title 记录 */
    createSessionBuilder(ws, { title = `R375-${uniq('s-')}`, sid = newUuid(), archived = false, baseMs = Date.UTC(2026, 11, 25, 9, 0, 0) } = {}) {
      const lines = [];
      let seq = 0;
      let toolSeq = 0;
      let lastUuid = null;
      const nextTs = () => new Date(baseMs + (++seq) * 5000).toISOString();
      const common = {
        isSidechain: false,
        userType: 'external',
        entrypoint: 'cli',
        cwd: ws.cwd,
        sessionId: sid,
        version: '2.1.358',
        gitBranch: 'main',
      };
      const usage = { input_tokens: 100, output_tokens: 40, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };

      const builder = {
        sid,
        title,
        ws,
        addUser(text) {
          const uuid = newUuid();
          lines.push({
            ...common, type: 'user', uuid, parentUuid: lastUuid, timestamp: nextTs(),
            isMeta: false, promptId: `p-${uuid.slice(0, 8)}`, permissionMode: 'default', promptSource: 'sdk',
            message: { role: 'user', content: text },
          });
          lastUuid = uuid;
          return uuid;
        },
        addAssistantBlocks(blocks, { stopReason = null } = {}) {
          const hasTool = blocks.some((b) => b.type === 'tool_use');
          const uuid = newUuid();
          lines.push({
            ...common, type: 'assistant', uuid, parentUuid: lastUuid, timestamp: nextTs(),
            requestId: `req-${uuid.slice(0, 12)}`,
            message: {
              id: `msg_${uuid.replace(/-/g, '').slice(0, 16)}`, type: 'message', role: 'assistant',
              model: 'claude-sonnet-4-6', content: blocks,
              stop_reason: stopReason || (hasTool ? 'tool_use' : 'end_turn'), stop_sequence: null, usage,
            },
          });
          lastUuid = uuid;
          return uuid;
        },
        addAssistantText(text) {
          return builder.addAssistantBlocks([{ type: 'text', text }], { stopReason: 'end_turn' });
        },
        addToolCall(name, input, { resultContent = 'ok', isError = false, toolUseResult = undefined } = {}) {
          const toolId = `toolu_r375_${++toolSeq}`;
          const aUuid = builder.addAssistantBlocks([{ type: 'tool_use', id: toolId, name, input }], { stopReason: 'tool_use' });
          const rUuid = newUuid();
          lines.push({
            ...common, type: 'user', uuid: rUuid, parentUuid: aUuid, timestamp: nextTs(),
            message: {
              role: 'user',
              content: [{ type: 'tool_result', tool_use_id: toolId, content: resultContent, ...(isError ? { is_error: true } : {}) }],
            },
            ...(toolUseResult ? { toolUseResult } : {}),
          });
          lastUuid = rUuid;
          return { toolId, aUuid, rUuid };
        },
        addWrite(filePath, content, { writeDisk = true } = {}) {
          if (writeDisk) inst.writeDiskFile(filePath, content);
          return builder.addToolCall('Write', { file_path: filePath, content }, { toolUseResult: { type: 'create', filePath } });
        },
        addEdit(filePath, oldString, newString) {
          return builder.addToolCall('Edit', { file_path: filePath, old_string: oldString, new_string: newString });
        },
        addPlan(planMarkdown, { approved = true } = {}) {
          return builder.addToolCall('ExitPlanMode', { plan: planMarkdown }, {
            isError: !approved,
            resultContent: approved ? 'User approved the plan.' : 'User requested revisions.',
          });
        },
        addTodoWrite(todos) {
          return builder.addToolCall('TodoWrite', { todos }, { resultContent: 'Todos have been modified successfully.' });
        },
        flush() {
          const out = [
            { type: 'summary', summary: title, leafUuid: lastUuid },
            ...lines,
            { type: 'custom-title', customTitle: title, sessionId: sid },
          ];
          const jsonlPath = path.join(ws.pDir, `${sid}.jsonl`);
          fs.mkdirSync(ws.pDir, { recursive: true });
          fs.writeFileSync(jsonlPath, `${out.map((l) => JSON.stringify(l)).join('\n')}\n`, 'utf8');
          if (archived) {
            fs.writeFileSync(path.join(ws.pDir, `${sid}.jsonl.archived`), '', 'utf8');
          }
          const prefs = readPrefs();
          prefs.customTitles = { ...(prefs.customTitles || {}), [sid]: title };
          writePrefs(prefs);
          return { sid, title, hash: ws.hash, wsName: ws.name, cwd: ws.cwd, jsonlPath };
        },
      };
      return builder;
    },

    writeScript(name, def) {
      const dir = path.join(ctl, 'scripts');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, `${name}.json`), JSON.stringify(def, null, 2));
    },

    setFakeCfState(state) {
      fs.writeFileSync(cfStatePath, JSON.stringify(state, null, 2));
    },

    async api(method, urlPath, body, { headers = {}, timeoutMs = 30_000 } = {}) {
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
        text,
        json,
      };
    },

    async uploadMedia(sid, hash, { fileName, mimeType, bytes, contentBase64 }) {
      const b64 = contentBase64 !== undefined ? contentBase64 : bytes.toString('base64');
      return inst.api('POST', `/api/sessions/${encodeURIComponent(sid)}/artifacts/media?projectHash=${encodeURIComponent(hash)}`, {
        fileName,
        mimeType,
        contentBase64: b64,
      });
    },

    async startTunnelAndLogin(accessProfile, slug, password = 'R375!TunnelGate#2026', cfIp = '203.0.113.75') {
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

    async enableStaticTunnelAndLogin(staticHost = 'static-r375.example.com', password = 'R375!StaticPass#2026', cfIp = '203.0.113.175') {
      await inst.api('POST', '/api/tunnel/password', { password, revokeExistingSessions: true });
      let netCfg = {};
      try { netCfg = JSON.parse(fs.readFileSync(inst.networkConfigPath, 'utf8')); } catch { netCfg = {}; }
      netCfg.tunnelHostname = staticHost;
      fs.writeFileSync(inst.networkConfigPath, `${JSON.stringify(netCfg, null, 2)}\n`, { mode: 0o600 });
      const lg = await httpRaw(port, {
        method: 'POST',
        path: '/api/login',
        headers: tunnelHeaders(staticHost, { cfIp }),
        body: { password },
      });
      assert.equal(lg.status, 200, `静态隧道登录应返 200: ${lg.text}`);
      const cookie = parseAuthCookie(lg.headers);
      assert.ok(cookie, '静态隧道登录须返回会话 Cookie');
      return {
        hostname: staticHost,
        cookie,
        cfIp,
        headers: (extra = {}) => tunnelHeaders(staticHost, { cfIp, cookie, extra }),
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
