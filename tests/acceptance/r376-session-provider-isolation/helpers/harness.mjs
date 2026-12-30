// r376-session-provider-isolation 纯黑盒验收公共脚手架（零内部模块导入，零内部层 mock）
// 端口硬隔离：独占端口段 6810–6819，硬拒受保护端口 6677 / 6689 / 6710 / 8788 / 8789 / 8790 / 8798 / 8799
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
export const FAKE_CLAUDE_SCRIPT = path.join(__dirname, 'fake-claude-upstream.mjs');
export const FAKE_CF_SCRIPT = path.resolve(SUITE_DIR, '..', 'r349-desktop-ui-final-redesign', 'helpers', 'fake-cloudflared.mjs');

export const PROTECTED_PORTS = new Set([6677, 6689, 6710, 8788, 8789, 8790, 8798, 8799]);
export const PORT_MIN = 6810;
export const PORT_MAX = 6819;

export const OFFICIAL_ID = 'builtin-official';

const allocatedPorts = new Set();
const activeChildPids = new Set();

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const newUuid = () => crypto.randomUUID();

process.on('exit', () => {
  for (const pid of activeChildPids) {
    try { process.kill(-pid, 'SIGKILL'); } catch { /* 忽略 */ }
    try { process.kill(pid, 'SIGKILL'); } catch { /* 忽略 */ }
  }
});

export const LAN_IP = (() => {
  for (const addrs of Object.values(os.networkInterfaces())) {
    for (const a of addrs || []) {
      if (a && a.family === 'IPv4' && !a.internal && /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(a.address)) {
        return a.address;
      }
    }
  }
  return null;
})();

export function encodeProjectHash(dirPath) {
  let real = dirPath;
  try { real = fs.realpathSync(dirPath); } catch { /* 保留原路径 */ }
  return real.replace(/[^a-zA-Z0-9-]/g, '-');
}

export function readAppVersion() {
  const pkg = JSON.parse(fs.readFileSync(path.join(WORKTREE, 'package.json'), 'utf8'));
  return String(pkg.version || '0.0.0');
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
  const pf = process.env.R376_PIDFILE;
  if (pf) {
    try { fs.appendFileSync(pf, `${name} ${pid}\n`); } catch { /* 忽略 */ }
  }
}

function shellSingleQuote(s) {
  return `'${String(s).replace(/'/g, "'\\''")}'`;
}

function writeShim(dir, baseName, targetScript, shimEnv = {}) {
  fs.mkdirSync(dir, { recursive: true });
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
  const rootEnv = process.env.R376_RUN_ROOT;
  const base = (rootEnv && fs.existsSync(rootEnv))
    ? rootEnv
    : (fs.existsSync('/private/var/tmp') ? '/private/var/tmp' : fs.realpathSync(os.tmpdir()));
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(base, `cgui-r376-${tag}-`)));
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

export function tunnelHeaders(hostname, {
  cfIp = '203.0.113.76',
  visitorScheme = 'https',
  origin = null,
  cookie = null,
  extra = {},
} = {}) {
  const h = {
    Host: hostname,
    'CF-Ray': `r376-${crypto.randomBytes(4).toString('hex')}-HKG`,
    'CF-Connecting-IP': cfIp,
    'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15',
  };
  if (visitorScheme !== null) h['CF-Visitor'] = JSON.stringify({ scheme: visitorScheme });
  if (origin !== null) h.Origin = origin;
  else h.Origin = `${visitorScheme || 'https'}://${hostname}`;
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

export function rawTcpRequest(port, rawText, { target = '127.0.0.1', timeoutMs = 8000 } = {}) {
  assertSafePort(port, 'rawTcpRequest 目标端口');
  return new Promise((resolve, reject) => {
    let buf = '';
    let done = false;
    const sock = net.connect(port, target, () => {
      sock.write(rawText);
    });
    const finish = (err) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      sock.destroy();
      if (err) return reject(err);
      const sep = buf.indexOf('\r\n\r\n');
      const head = sep >= 0 ? buf.slice(0, sep) : buf;
      const body = sep >= 0 ? buf.slice(sep + 4) : '';
      const statusLine = head.split('\r\n')[0] || '';
      const m = statusLine.match(/HTTP\/[\d.]+\s+(\d+)/i);
      let json = null;
      try { json = JSON.parse(body); } catch { /* 非 JSON */ }
      resolve({ status: m ? Number(m[1]) : 0, head, body, text: body, json });
    };
    const timer = setTimeout(() => finish(new Error(`rawTcpRequest 超时 (${timeoutMs}ms)`)), timeoutMs);
    sock.on('data', (c) => { buf += c.toString('utf8'); });
    sock.on('end', () => finish(null));
    sock.on('error', (err) => finish(err));
  });
}

export function assertNoSecrets(haystack, secrets, label = '') {
  const text = typeof haystack === 'string' ? haystack : JSON.stringify(haystack ?? '');
  for (const s of secrets) {
    if (!s) continue;
    assert.ok(!text.includes(s), `${label}: 严禁出现明文敏感串 (${String(s).slice(0, 6)}***)`);
  }
}

export function assertNoStack(text, label = '') {
  assert.ok(!/\bat\s+\S+\s+\(\//.test(String(text || '')), `${label}: 不得泄露内部堆栈`);
}

export function assertErrorEnvelope(res, expectedStatus, expectedCode, label = '') {
  assert.equal(res.status, expectedStatus, `${label}: 期望 HTTP ${expectedStatus}，实际 ${res.status}: ${res.text}`);
  assert.equal(res.json?.ok, false, `${label}: 错误信封 ok 须为 false: ${res.text}`);
  if (expectedCode !== undefined && expectedCode !== null) {
    assert.equal(res.json?.code, expectedCode, `${label}: 期望错误码 ${expectedCode}，实际 ${res.json?.code}: ${res.text}`);
  }
  assert.equal(typeof res.json?.error, 'string', `${label}: 错误信封须含字符串 error: ${res.text}`);
  assert.ok(res.json.error.trim().length > 0, `${label}: error 文案不得为空`);
  assertNoStack(res.text, label);
}

export function extractCreatedProvider(json) {
  return json?.provider || json?.data || json?.item || json || null;
}

export function extractProviderList(json) {
  if (Array.isArray(json)) return json;
  const list = [];
  if (Array.isArray(json?.providers)) list.push(...json.providers);
  if (Array.isArray(json?.customProviders)) list.push(...json.customProviders);
  return list;
}

export function authTokenOf(req) {
  const h = req?.headers || {};
  const auth = String(h.authorization || '');
  const m = auth.match(/^Bearer\s+(.+)$/i);
  if (m) return m[1];
  if (h['x-api-key']) return String(h['x-api-key']);
  return '';
}

/** 模拟上游 HTTP 服务（支持 Anthropic /v1/messages、OpenAI /v1/chat/completions 与自定义处理器） */
export async function startMockUpstream(label = 'up') {
  const port = await findFreePort('127.0.0.1');
  const requests = [];
  let handler = null;

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8');
      let json = null;
      try { json = JSON.parse(rawBody); } catch { /* 非 JSON */ }
      const rec = {
        at: Date.now(),
        label,
        method: req.method,
        url: req.url,
        headers: { ...req.headers },
        token: authTokenOf({ headers: req.headers }),
        rawBody,
        json,
      };
      requests.push(rec);

      if (handler) {
        handler(req, res, rec);
        return;
      }

      const wantStream = Boolean(json?.stream);
      const replyText = `${label}_OK_${rec.json?.model || 'default'}`;
      if (String(req.url || '').includes('/chat/completions')) {
        if (wantStream) {
          res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
          res.write(`data: ${JSON.stringify({ id: `cmpl_${label}`, choices: [{ index: 0, delta: { content: replyText }, finish_reason: null }] })}\n\n`);
          res.write(`data: ${JSON.stringify({ id: `cmpl_${label}`, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`);
          res.end('data: [DONE]\n\n');
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          id: `cmpl_${label}`,
          choices: [{ index: 0, message: { role: 'assistant', content: replyText }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        }));
        return;
      }

      if (wantStream) {
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
        res.write(`event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { id: `msg_${label}`, role: 'assistant', content: [], model: json?.model || 'mock' } })}\n\n`);
        res.write(`event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })}\n\n`);
        res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: replyText } })}\n\n`);
        res.write(`event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}\n\n`);
        res.write(`event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 5 } })}\n\n`);
        res.end(`event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`);
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        id: `msg_${label}`,
        type: 'message',
        role: 'assistant',
        model: json?.model || 'mock',
        content: [{ type: 'text', text: replyText }],
        stop_reason: 'end_turn',
        usage: { input_tokens: 10, output_tokens: 5 },
      }));
    });
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });

  return {
    label,
    port,
    baseURL: `http://127.0.0.1:${port}`,
    requests,
    clear() { requests.length = 0; },
    setHandler(fn) { handler = fn; },
    async close() {
      server.closeIdleConnections?.();
      server.closeAllConnections?.();
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 2500);
        timer.unref?.();
        try { server.close(() => { clearTimeout(timer); resolve(); }); } catch { clearTimeout(timer); resolve(); }
      });
      releasePort(port);
    },
  };
}

/** 启动本机透明边缘反向代理，将浏览器流量伪装为已认证的 Cloudflare 托管隧道流量。 */
export async function startTunnelEdgeProxy(serverPort, tunnelHost, { cfIp = '203.0.113.76', cookie } = {}) {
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
    fwdHeaders['cf-ray'] = `r376-edge-${crypto.randomBytes(3).toString('hex')}-HKG`;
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
      hdrs['cf-ray'] = `r376-ws-${crypto.randomBytes(3).toString('hex')}-HKG`;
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

/** 递归枚举隔离目录下的所有相对文件路径，用于黑盒观察公开操作落盘副作用（零猜内部文件名） */
export function snapshotDirFiles(rootDir) {
  const out = new Map();
  const walk = (dir) => {
    if (!fs.existsSync(dir)) return;
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (ent.isFile()) {
        const rel = path.relative(rootDir, full);
        const st = fs.statSync(full);
        out.set(rel, { full, size: st.size, mtimeMs: st.mtimeMs });
      }
    }
  };
  walk(rootDir);
  return out;
}

/** 启动完全隔离的真实 server/index.js 实例（端口段 6810–6819，启用 cu-preload.mjs 隔离 HOME） */
export async function startIsolatedServer({
  tag = 'srv',
  existingRunDir = null,
  host = '127.0.0.1',
  enableFakeCloudflared = false,
  initialPrefs = {},
  initialSettings = null,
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
  const configDir = path.join(home, '.claude-gui');
  const settingsPath = path.join(home, '.claude', 'settings.json');
  const claudeJsonPath = path.join(home, '.claude.json');
  const networkConfigPath = path.join(configDir, 'network.json');
  const cliLogPath = path.join(ctl, 'cli.jsonl');

  const prefsPath = path.join(configDir, 'prefs.json');
  if (!fs.existsSync(prefsPath)) {
    const ver = readAppVersion();
    const seeded = {
      onboarding: { dismissed: true, completed: true },
      releaseNotesSeen: ver,
      ...initialPrefs,
    };
    fs.writeFileSync(prefsPath, `${JSON.stringify(seeded, null, 2)}\n`);
  }
  const permFlag = path.join(configDir, 'permission-guide-shown.flag');
  if (!fs.existsSync(permFlag)) fs.writeFileSync(permFlag, `${new Date().toISOString()}\n`);

  if (!fs.existsSync(settingsPath)) {
    fs.writeFileSync(settingsPath, `${JSON.stringify(initialSettings || { model: 'claude-sonnet-4-6', env: {} }, null, 2)}\n`);
  }
  if (!fs.existsSync(claudeJsonPath)) {
    fs.writeFileSync(claudeJsonPath, `${JSON.stringify({
      hasCompletedOnboarding: true,
      mcpServers: {},
      projects: {},
    }, null, 2)}\n`);
  }

  if (host === '0.0.0.0' && !fs.existsSync(networkConfigPath)) {
    const salt = crypto.randomBytes(16).toString('hex');
    const hash = crypto.scryptSync('r376-lan-init-pass', salt, 64).toString('hex');
    fs.writeFileSync(networkConfigPath, `${JSON.stringify({
      host: '0.0.0.0',
      passwordHash: { salt, hash },
      defaultPassword: true,
      passwordStrong: false,
    }, null, 2)}\n`, { mode: 0o600 });
  }

  const cliShim = writeShim(fakebin, 'claude', FAKE_CLAUDE_SCRIPT, {
    R376_CTL_DIR: ctl,
    ...(process.env.R376_PIDFILE ? { R376_PIDFILE: process.env.R376_PIDFILE } : {}),
  });
  fs.writeFileSync(path.join(configDir, 'claude-bin.json'), `${JSON.stringify({ path: cliShim }, null, 2)}\n`);

  if (enableFakeCloudflared) {
    if (!fs.existsSync(cfStatePath)) fs.writeFileSync(cfStatePath, JSON.stringify({ mode: 'quick-ok' }));
    writeShim(fakebin, 'cloudflared', FAKE_CF_SCRIPT, {
      R349_FAKE_CF_STATE: cfStatePath,
      ...(process.env.R376_PIDFILE ? { R376_PIDFILE: process.env.R376_PIDFILE } : {}),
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
    port = await findFreePort(host === '0.0.0.0' ? '0.0.0.0' : '127.0.0.1');
    oaPort = await findFreePort('127.0.0.1');
    anPort = await findFreePort('127.0.0.1');
    gmPort = await findFreePort('127.0.0.1');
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
      HOST: host,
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
    configDir,
    settingsPath,
    claudeJsonPath,
    networkConfigPath,
    cliLogPath,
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

    createWorkspace(name = 'ws') {
      fs.mkdirSync(wsRoot, { recursive: true });
      const dir = fs.realpathSync(fs.mkdtempSync(path.join(wsRoot, `${name}-`)));
      const hash = encodeProjectHash(dir);
      const pDir = path.join(home, '.claude', 'projects', hash);
      fs.mkdirSync(pDir, { recursive: true });
      fs.writeFileSync(path.join(pDir, '.cgui-meta.json'), `${JSON.stringify({ cwd: dir, addedAt: Date.now() })}\n`);
      const cj = JSON.parse(fs.readFileSync(claudeJsonPath, 'utf8'));
      cj.projects = cj.projects || {};
      cj.projects[dir] = { ...(cj.projects[dir] || {}), hasTrustDialogAccepted: true };
      fs.writeFileSync(claudeJsonPath, `${JSON.stringify(cj, null, 2)}\n`);
      const trustFile = path.join(configDir, 'workspace-trust.json');
      let tObj = {};
      try { tObj = JSON.parse(fs.readFileSync(trustFile, 'utf8')) || {}; } catch { /* 忽略 */ }
      if (!Array.isArray(tObj.ccGui)) tObj.ccGui = [];
      if (!tObj.ccGui.includes(dir)) tObj.ccGui.push(dir);
      fs.writeFileSync(trustFile, `${JSON.stringify(tObj, null, 2)}\n`);
      return { cwd: dir, hash, pDir, name: path.basename(dir) };
    },

    seedSession(ws, {
      sid = newUuid(),
      title = 'R376测试会话',
      userText = '你好',
      assistantText = '已收到',
      model = 'claude-sonnet-4-6',
      archived = false,
      ageMs = 60_000,
    } = {}) {
      const t0 = Date.now() - ageMs;
      const uId = newUuid();
      const aId = newUuid();
      const baseLine = { sessionId: sid, cwd: ws.cwd, version: '2.1.358', userType: 'external', isSidechain: false, gitBranch: 'main' };
      const lines = [
        { ...baseLine, parentUuid: null, type: 'user', uuid: uId, timestamp: new Date(t0).toISOString(), message: { role: 'user', content: userText } },
        {
          ...baseLine,
          parentUuid: uId,
          type: 'assistant',
          uuid: aId,
          timestamp: new Date(t0 + 2000).toISOString(),
          message: {
            id: `msg_${aId.slice(0, 8)}`,
            type: 'message',
            role: 'assistant',
            model,
            stop_reason: 'end_turn',
            content: [{ type: 'text', text: assistantText }],
            usage: { input_tokens: 100, output_tokens: 20 },
          },
        },
        { type: 'custom-title', customTitle: title, sessionId: sid },
      ];
      const file = path.join(ws.pDir, `${sid}.jsonl`);
      fs.writeFileSync(file, `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`);
      const archivedFile = path.join(ws.pDir, `${sid}.jsonl.archived`);
      if (archived) fs.writeFileSync(archivedFile, '');
      return { sid, file, archivedFile, title, cwd: ws.cwd, hash: ws.hash, wsName: ws.name };
    },

    readCliLogs() {
      try {
        return fs.readFileSync(cliLogPath, 'utf8')
          .split(/\r?\n/)
          .filter(Boolean)
          .map((l) => JSON.parse(l));
      } catch {
        return [];
      }
    },

    clearCliLogs() {
      try { fs.rmSync(cliLogPath, { force: true }); } catch { /* 忽略 */ }
    },

    readLogs() {
      try { return fs.readFileSync(logPath, 'utf8'); } catch { return ''; }
    },

    async readSseTurn(pid, timeoutMs = 15_000) {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), timeoutMs);
      const events = [];
      let raw = '';
      try {
        const res = await fetch(`${base}/api/chat/${encodeURIComponent(String(pid))}/stream`, {
          signal: ctrl.signal,
        });
        const status = res.status;
        if (!res.body) return { status, events, raw };
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buf = '';
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          const chunk = decoder.decode(value, { stream: true });
          raw += chunk;
          buf += chunk;
          let idx;
          while ((idx = buf.indexOf('\n\n')) >= 0) {
            const frame = buf.slice(0, idx);
            buf = buf.slice(idx + 2);
            const dataLines = frame.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim());
            for (const dl of dataLines) {
              try { events.push(JSON.parse(dl)); } catch { events.push({ raw: dl }); }
            }
          }
          if (events.some((e) => e?.type === 'done' || e?.type === 'result' || e?.type === 'exit' || e?.type === 'error' || e?.subtype === 'error')) {
            break;
          }
        }
        return { status, events, raw };
      } catch (err) {
        return { status: 0, events, raw, aborted: err?.name === 'AbortError', error: String(err?.message || err) };
      } finally {
        clearTimeout(timer);
        ctrl.abort();
      }
    },

    async setFakeCfState(state) {
      fs.writeFileSync(cfStatePath, JSON.stringify(state, null, 2));
    },

    async startTunnelAndLogin(accessProfile = 'standard', slug = 'r376-tun', password = 'R376!TunnelGate#2026', cfIp = '203.0.113.76') {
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

    async createCustomProvider({
      name,
      type = 'anthropic',
      baseURL,
      apiKey,
      apiKeys,
      models = ['r376-model-a'],
      defaultModel,
      ...rest
    }) {
      const payload = { name, type, baseURL, apiKey, models, ...rest };
      if (apiKeys !== undefined) payload.apiKeys = apiKeys;
      if (defaultModel !== undefined) payload.defaultModel = defaultModel;
      const r = await inst.api('POST', '/api/custom-providers', payload);
      return r;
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
