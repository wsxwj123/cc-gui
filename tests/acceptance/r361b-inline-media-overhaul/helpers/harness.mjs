// r361b-inline-media-overhaul 纯黑盒验收公共脚手架（零内部源码导入、零内部层 Mock）
// 端口硬隔离：独占动态端口区间 6801–6859，硬拒 6677 / 6689 / 6710 / 8788 / 8789 / 8790 / 8798 / 8799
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

export {
  ALL_19_MEDIA_SPECS,
  makeAudioOnlyWebm,
  makeAvif,
  makeBmp,
  makeCommentMp4Payload,
  makeEmptyId3Mp3,
  makeEvilScriptSvg,
  makeGif,
  makeHtmlPayload,
  makeJpeg,
  makeMp3,
  makeMp4,
  makeOversizedSvg,
  makePng,
  makeUtf16LeBomMp3,
  makeValidSvg,
  makeWav,
  makeWebp,
  makeXxeSvg,
} from '../../r343-chat-inline-media-preview/helpers/media-fixtures.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const SUITE_DIR = path.resolve(__dirname, '..');
export const WORKTREE = path.resolve(SUITE_DIR, '..', '..', '..');
export const SERVER_ENTRY = path.join(WORKTREE, 'server', 'index.js');
export const FAKE_CLAUDE_SCRIPT = path.join(__dirname, 'fake-claude.mjs');
export const FAKE_CF_SCRIPT = path.join(__dirname, 'fake-cloudflared.mjs');

export const PROTECTED_PORTS = new Set([6677, 6689, 6710, 8788, 8789, 8790, 8798, 8799]);
export const PORT_MIN = Number(process.env.R361B_PORT_MIN || 6801);
export const PORT_MAX = Number(process.env.R361B_PORT_MAX || 6859);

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

// 高效生成任意分辨率合法 RGB PNG（含 960×540 / 200×1200 / 1600×200 等大尺寸，生成 < 5ms）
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

export function makeSizedPng(width, height, rgb = [0x25, 0x63, 0xeb]) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const rowLen = 1 + width * 3;
  const singleRow = Buffer.alloc(rowLen);
  singleRow[0] = 0;
  for (let x = 0; x < width; x += 1) {
    singleRow[1 + x * 3] = rgb[0] & 0xff;
    singleRow[2 + x * 3] = rgb[1] & 0xff;
    singleRow[3 + x * 3] = rgb[2] & 0xff;
  }
  const raw = Buffer.alloc(rowLen * height);
  for (let y = 0; y < height; y += 1) {
    singleRow.copy(raw, y * rowLen);
  }
  // 中心留一条高对比色带方便视觉与调试辨认，不影响压缩速度
  const midY = Math.floor(height / 2);
  const off = midY * rowLen;
  for (let x = 0; x < width; x += 1) {
    raw[off + 1 + x * 3] = (255 - rgb[0]) & 0xff;
    raw[off + 2 + x * 3] = (255 - rgb[1]) & 0xff;
    raw[off + 3 + x * 3] = (255 - rgb[2]) & 0xff;
  }
  const idat = zlib.deflateSync(raw, { level: 1 });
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

export function safeSymlink(target, linkPath, type = 'file') {
  fs.mkdirSync(path.dirname(linkPath), { recursive: true });
  try { fs.unlinkSync(linkPath); } catch { /* ignore */ }
  fs.symlinkSync(target, linkPath, type);
  return linkPath;
}

export function assertSafePort(port, label = 'port') {
  const n = Number(port);
  assert.ok(Number.isInteger(n) && n > 0 && n < 65536, `${label}: 非法端口 ${port}`);
  assert.ok(!PROTECTED_PORTS.has(n), `${label}: 硬拒绝受保护端口 ${n}`);
  assert.ok(n >= 6700 && n <= 6999, `${label}: 端口必须位于测试区间 6700–6999，实际 ${n}`);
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
  throw new Error(`端口段 ${PORT_MIN}–${PORT_MAX} 无可用空闲端口`);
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
  const pf = process.env.R361B_PIDFILE;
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

export function makeRunDir(tag = 'run', baseOverride = null) {
  const rootEnv = process.env.R361B_RUN_ROOT;
  const base = baseOverride
    || ((rootEnv && fs.existsSync(rootEnv))
      ? rootEnv
      : (fs.existsSync('/private/var/tmp') ? '/private/var/tmp' : fs.realpathSync(os.tmpdir())));
  fs.mkdirSync(base, { recursive: true });
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(base, `cgui-r361b-${tag}-`)));
  fs.mkdirSync(path.join(dir, 'home', '.claude', 'projects'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'home', '.claude-gui'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'tmp'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'ctl'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'fakebin'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'workspaces'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'outside'), { recursive: true });
  return dir;
}

export function rmDirSafe(dir) {
  if (!dir) return;
  try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 }); } catch { /* ignore */ }
}

export function mediaUrl(filePath, { within = undefined, sessionId = undefined } = {}) {
  const qs = [`path=${encodeURIComponent(filePath)}`];
  if (within !== undefined) qs.push(`within=${encodeURIComponent(within)}`);
  if (sessionId !== undefined) qs.push(`sessionId=${encodeURIComponent(sessionId)}`);
  return `/api/files/inline-media?${qs.join('&')}`;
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

export function assertMediaOkHeaders(res, { expectedMimes, expectedKind, expectedSize, isSvg = false, isHead = false, label }) {
  const h = res.headers;
  const ct = String(h['content-type'] || '').split(';')[0].trim().toLowerCase();
  assert.ok(expectedMimes.includes(ct), `${label}: Content-Type 应属于 ${JSON.stringify(expectedMimes)}，实际=${h['content-type']}`);
  assert.equal(String(h['x-content-type-options'] || '').toLowerCase(), 'nosniff', `${label}: 缺少 nosniff`);
  const cc = String(h['cache-control'] || '').toLowerCase();
  assert.ok(cc.includes('no-store') && cc.includes('no-cache') && cc.includes('must-revalidate'), `${label}: Cache-Control 异常=${h['cache-control']}`);
  assert.equal(String(h['cross-origin-resource-policy'] || '').toLowerCase(), 'same-origin', `${label}: CORP 须为 same-origin`);
  assert.equal(String(h['accept-ranges'] || '').toLowerCase(), 'bytes', `${label}: Accept-Ranges 须为 bytes`);
  assert.equal(String(h['x-cgui-media-kind'] || '').toLowerCase(), expectedKind, `${label}: X-CGUI-Media-Kind 应为 ${expectedKind}`);
  const csp = String(h['content-security-policy'] || '').toLowerCase();
  assert.ok(csp.includes('sandbox'), `${label}: CSP 须包含 sandbox，实际=${h['content-security-policy']}`);
  if (isSvg) {
    assert.ok(csp.includes("base-uri 'none'") && csp.includes("form-action 'none'"), `${label}: SVG CSP 缺失禁用指令`);
  }
  if (expectedSize !== undefined) {
    assert.equal(Number(h['content-length']), expectedSize, `${label}: Content-Length 须等于 ${expectedSize}`);
  }
  if (isHead) {
    assert.equal(res.body.length, 0, `${label}: HEAD 响应体须为空`);
  } else if (expectedSize !== undefined) {
    assert.equal(res.body.length, expectedSize, `${label}: GET 响应体字节数须等于 ${expectedSize}`);
  }
}

export function assertMediaError(res, expectedStatus, expectedCode, { isHead = false, label, forbidPaths = [] }) {
  assert.equal(res.status, expectedStatus, `${label}: 期望 HTTP ${expectedStatus}，实际 ${res.status} (${res.text.slice(0, 220)})`);
  const cc = String(res.headers['cache-control'] || '').toLowerCase();
  assert.ok(cc.includes('no-store'), `${label}: 错误响应须含 Cache-Control: no-store`);
  assert.equal(
    res.headers['x-cgui-error-code'],
    expectedCode,
    `${label}: X-CGUI-Error-Code 期望 ${expectedCode}，实际=${res.headers['x-cgui-error-code']}`,
  );
  if (isHead) {
    assert.equal(res.body.length, 0, `${label}: HEAD 错误响应体须为空`);
  } else {
    assert.ok(res.json && typeof res.json === 'object', `${label}: GET 错误响应须为 JSON`);
    assert.equal(res.json.ok, false, `${label}: JSON ok 须为 false`);
    assert.equal(res.json.code, expectedCode, `${label}: JSON code 期望 ${expectedCode}，实际=${res.json.code}`);
    for (const p of forbidPaths) {
      if (p) assert.equal(res.text.includes(p), false, `${label}: 错误体不得泄露路径 ${p}`);
    }
  }
}

export function tunnelHeaders(hostname, {
  cfIp = '203.0.113.61',
  visitorScheme = 'https',
  origin = `https://${hostname}`,
  cookie = null,
  extra = {},
} = {}) {
  const h = {
    Host: hostname,
    'CF-Ray': `r361b-${crypto.randomBytes(4).toString('hex')}-HKG`,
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

/** 本机透明边缘反向代理，将浏览器请求伪装为已认证公网托管隧道受限流量。 */
export async function startTunnelEdgeProxy(serverPort, tunnelHost, { cfIp = '203.0.113.61', cookie } = {}) {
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
    fwdHeaders['cf-ray'] = `r361b-edge-${crypto.randomBytes(3).toString('hex')}-HKG`;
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
      hdrs['cf-ray'] = `r361b-ws-${crypto.randomBytes(3).toString('hex')}-HKG`;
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

/** 启动完全隔离的真实 server/index.js 实例（端口段 6801–6859）。 */
export async function startIsolatedServer({
  tag = 'srv',
  runBaseOverride = null,
  customHome = null,
  customTmpDir = null,
  enableFakeCloudflared = false,
  extraEnv = {},
} = {}) {
  const runDir = makeRunDir(tag, runBaseOverride);
  const home = customHome || path.join(runDir, 'home');
  const tmpDir = customTmpDir || path.join(runDir, 'tmp');
  const ctl = path.join(runDir, 'ctl');
  const fakebin = path.join(runDir, 'fakebin');
  const wsRoot = path.join(runDir, 'workspaces');
  const outsideDir = path.join(runDir, 'outside');
  const cfStatePath = path.join(ctl, 'fake-cf-state.json');

  fs.mkdirSync(path.join(home, '.claude', 'projects'), { recursive: true });
  fs.mkdirSync(path.join(home, '.claude-gui'), { recursive: true });
  if (tmpDir !== '/' && !fs.existsSync(tmpDir)) {
    fs.mkdirSync(tmpDir, { recursive: true });
  }

  let pkgVer = '0.0.0';
  try { pkgVer = JSON.parse(fs.readFileSync(path.join(WORKTREE, 'package.json'), 'utf8')).version || pkgVer; } catch { /* ignore */ }
  writeFileEnsure(path.join(home, '.claude-gui', 'prefs.json'), `${JSON.stringify({ releaseNotesSeen: pkgVer }, null, 2)}\n`);
  writeFileEnsure(path.join(home, '.claude-gui', 'permission-guide-shown.flag'), `${new Date().toISOString()}\n`);
  writeFileEnsure(path.join(home, '.claude', 'settings.json'), `${JSON.stringify({ model: 'claude-sonnet-4-6', env: {} }, null, 2)}\n`);
  writeFileEnsure(path.join(home, '.claude.json'), `${JSON.stringify({ hasCompletedOnboarding: true, mcpServers: {}, projects: {} }, null, 2)}\n`);

  const cliShim = writeShim(fakebin, 'claude', FAKE_CLAUDE_SCRIPT, {
    R361B_CTL_DIR: ctl,
    ...(process.env.R361B_PIDFILE ? { R361B_PIDFILE: process.env.R361B_PIDFILE } : {}),
  });
  writeFileEnsure(path.join(home, '.claude-gui', 'claude-bin.json'), `${JSON.stringify({ path: cliShim }, null, 2)}\n`);

  if (enableFakeCloudflared) {
    writeFileEnsure(cfStatePath, JSON.stringify({ mode: 'quick-ok' }));
    writeShim(fakebin, 'cloudflared', FAKE_CF_SCRIPT, {
      R361B_FAKE_CF_STATE: cfStatePath,
      ...(process.env.R361B_PIDFILE ? { R361B_PIDFILE: process.env.R361B_PIDFILE } : {}),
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
    R361B_CTL_DIR: ctl,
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

  const inst = {
    runDir,
    home,
    tmpDir,
    ctl,
    wsRoot,
    outsideDir,
    port,
    base,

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

    createWorkspace(name = 'ws', { parentDir = null, exactName = false } = {}) {
      const parentBase = parentDir || wsRoot;
      fs.mkdirSync(parentBase, { recursive: true });
      let dir;
      if (exactName) {
        dir = path.join(parentBase, name);
        fs.mkdirSync(dir, { recursive: true });
        dir = fs.realpathSync(dir);
      } else {
        dir = fs.realpathSync(fs.mkdtempSync(path.join(parentBase, `${name}-`)));
      }
      writeFileEnsure(path.join(dir, 'src', 'app.js'), 'export const ok = true;\n');
      return inst.registerExistingDir(dir, { trusted: true });
    },

    writeRawSession(proj, { sid = newUuid(), title = 'R361B测试会话', lines = [] } = {}) {
      const all = [...lines];
      if (title && !all.some((l) => l.type === 'custom-title')) {
        all.push({ type: 'custom-title', customTitle: title, sessionId: sid });
      }
      const file = path.join(proj.pDir, `${sid}.jsonl`);
      writeFileEnsure(file, `${all.map((l) => JSON.stringify(l)).join('\n')}\n`);
      return { sid, file, title, cwd: proj.cwd, hash: proj.hash };
    },

    seedSession(proj, {
      sid = newUuid(),
      title = 'R361B会话',
      turns = [],
      model = 'claude-sonnet-4-6',
      ageMs = 60_000,
    } = {}) {
      const t0 = Date.now() - ageMs;
      const baseFields = { sessionId: sid, cwd: proj.cwd, version: '2.1.358', userType: 'external', isSidechain: false, gitBranch: '' };
      const lines = [];
      let parentUuid = null;
      turns.forEach((turn, idx) => {
        const turnTs = turn.tsMs || (t0 + idx * 5000);
        const uId = turn.uUuid || newUuid();
        lines.push({
          ...baseFields,
          parentUuid,
          type: 'user',
          isMeta: false,
          uuid: uId,
          timestamp: new Date(turnTs).toISOString(),
          message: { role: 'user', content: turn.q || `${title} turn ${idx + 1}` },
        });
        parentUuid = uId;

        if (turn.thinking || (Array.isArray(turn.tools) && turn.tools.length > 0)) {
          const aToolId = newUuid();
          const content = [];
          if (turn.thinking) content.push({ type: 'thinking', thinking: turn.thinking });
          for (const t of (turn.tools || [])) {
            content.push({ type: 'tool_use', id: t.id, name: t.name, input: t.input });
          }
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
              stop_reason: turn.tools && turn.tools.length > 0 ? 'tool_use' : 'end_turn',
              content,
              usage: { input_tokens: 200, output_tokens: 80 },
            },
          });
          parentUuid = aToolId;

          if (Array.isArray(turn.tools) && turn.tools.length > 0) {
            const trId = newUuid();
            lines.push({
              ...baseFields,
              parentUuid,
              type: 'user',
              isMeta: false,
              uuid: trId,
              timestamp: new Date(turnTs + 2000).toISOString(),
              message: {
                role: 'user',
                content: turn.tools.map((t) => ({
                  type: 'tool_result',
                  tool_use_id: t.id,
                  is_error: Boolean(t.isError),
                  content: t.result ?? 'OK',
                })),
              },
            });
            parentUuid = trId;
          }
        }

        if (!turn.omitFinalAssistant) {
          const aId = turn.aUuid || newUuid();
          lines.push({
            ...baseFields,
            parentUuid,
            type: 'assistant',
            uuid: aId,
            timestamp: new Date(turnTs + 3000).toISOString(),
            message: {
              id: `msg_${aId.slice(0, 8)}`,
              type: 'message',
              role: 'assistant',
              model,
              stop_reason: 'end_turn',
              content: [{ type: 'text', text: turn.a || `${title}_REPLY_${idx + 1}` }],
              usage: { input_tokens: 240, output_tokens: 100 },
            },
          });
          parentUuid = aId;
        }
      });
      return inst.writeRawSession(proj, { sid, title, lines });
    },

    writeSubagent(proj, parentSid, agentId, { tools = [], finalText = 'SUBAGENT_DONE' } = {}) {
      const subDir = path.join(proj.pDir, parentSid, 'subagents');
      fs.mkdirSync(subDir, { recursive: true });
      const ts = Date.now() - 10_000;
      const baseFields = { sessionId: agentId, cwd: proj.cwd, version: '2.1.358', userType: 'external', isSidechain: true };
      const u1 = newUuid();
      const lines = [
        { ...baseFields, parentUuid: null, type: 'user', uuid: u1, timestamp: new Date(ts).toISOString(), message: { role: 'user', content: 'subagent task' } },
      ];
      let prev = u1;
      if (tools.length > 0) {
        const a1 = newUuid();
        lines.push({
          ...baseFields,
          parentUuid: prev,
          type: 'assistant',
          uuid: a1,
          timestamp: new Date(ts + 500).toISOString(),
          message: {
            id: `msg_sub_${a1.slice(0, 6)}`,
            type: 'message',
            role: 'assistant',
            model: 'claude-sonnet-4-6',
            stop_reason: 'tool_use',
            content: tools.map((t) => ({ type: 'tool_use', id: t.id, name: t.name, input: t.input })),
          },
        });
        prev = a1;
        const tr = newUuid();
        lines.push({
          ...baseFields,
          parentUuid: prev,
          type: 'user',
          uuid: tr,
          timestamp: new Date(ts + 1000).toISOString(),
          message: {
            role: 'user',
            content: tools.map((t) => ({ type: 'tool_result', tool_use_id: t.id, is_error: Boolean(t.isError), content: t.result ?? 'OK' })),
          },
        });
        prev = tr;
      }
      const aEnd = newUuid();
      lines.push({
        ...baseFields,
        parentUuid: prev,
        type: 'assistant',
        uuid: aEnd,
        timestamp: new Date(ts + 1500).toISOString(),
        message: {
          id: `msg_sub_${aEnd.slice(0, 6)}`,
          type: 'message',
          role: 'assistant',
          model: 'claude-sonnet-4-6',
          stop_reason: 'end_turn',
          content: [{ type: 'text', text: finalText }],
        },
      });
      writeFileEnsure(path.join(subDir, `${agentId}.jsonl`), `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`);
      writeFileEnsure(path.join(subDir, `${agentId}.meta.json`), JSON.stringify({ toolUseId: `toolu_${agentId}`, agentType: 'general', description: agentId }));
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

    async api(method, urlPath, body, { headers = {}, timeoutMs = 20_000 } = {}) {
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
      try { json = JSON.parse(text); } catch { /* ignore */ }
      return { status: res.status, headers: res.headers, body: buf, text, json };
    },

    openSse(pid) {
      const events = [];
      let closed = false;
      const req = http.request({
        host: '127.0.0.1',
        port,
        method: 'GET',
        path: `/api/chat/${encodeURIComponent(String(pid))}/stream`,
        headers: { Accept: 'text/event-stream' },
      }, (res) => {
        let buf = '';
        res.on('data', (chunk) => {
          buf += chunk.toString('utf8');
          const parts = buf.split('\n\n');
          buf = parts.pop() || '';
          for (const frame of parts) {
            for (const line of frame.split('\n')) {
              if (line.startsWith('data:')) {
                try { events.push(JSON.parse(line.slice(5).trim())); } catch { /* ignore */ }
              }
            }
          }
        });
      });
      req.on('error', () => { /* ignore on close */ });
      req.end();
      return {
        events,
        async waitEvent(pred, timeoutMs = 20_000) {
          return waitFor(() => events.find(pred) || null, timeoutMs, 50);
        },
        close() {
          if (!closed) {
            closed = true;
            req.destroy();
          }
        },
      };
    },

    async startTunnelAndLogin(accessProfile = 'standard', slug = 'r361b-tun', password = 'R361B!Tunnel#2026', cfIp = '203.0.113.61') {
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
      rmDirSafe(runDir);
    },
  };

  return inst;
}
