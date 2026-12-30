// r372-input-ai-predict 纯黑盒验收公共脚手架（零内部模块导入，零内部层 Mock）
// 端口硬隔离：独占端口段 6760–6769，硬拒受保护端口 6677 / 6689 / 6710 / 8788 / 8789 / 8798 / 8799
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const SUITE_DIR = path.resolve(__dirname, '..');
export const WORKTREE = path.resolve(SUITE_DIR, '..', '..', '..');
export const SERVER_ENTRY = path.join(WORKTREE, 'server', 'index.js');
export const FAKE_CLAUDE_SCRIPT = path.join(__dirname, 'fake-claude.mjs');
export const FAKE_CF_SCRIPT = path.resolve(SUITE_DIR, '..', 'r349-desktop-ui-final-redesign', 'helpers', 'fake-cloudflared.mjs');

export const PROTECTED_PORTS = new Set([6677, 6689, 6710, 8788, 8789, 8798, 8799]);
export const PORT_MIN = 6760;
export const PORT_MAX = 6769;

const allocatedPorts = new Set();
const activeChildPids = new Set();

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const uniq = (prefix = '') => `${prefix}${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
export const newUuid = () => crypto.randomUUID();

export const WIN_SDK_FAKE_CLI_SKIP = process.platform === 'win32'
  ? 'Windows SDK spawn 仅接受原生 .exe，跳过 .cmd 假 CLI 实时回调子用例'
  : false;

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
  const pf = process.env.R372_PIDFILE;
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
  const rootEnv = process.env.R372_RUN_ROOT;
  const base = (rootEnv && fs.existsSync(rootEnv))
    ? rootEnv
    : (fs.existsSync('/private/var/tmp') ? '/private/var/tmp' : fs.realpathSync(os.tmpdir()));
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(base, `cgui-r372-${tag}-`)));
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

export function gitEnv(extra = {}) {
  return {
    PATH: process.env.PATH || '/usr/bin:/bin',
    HOME: '/nonexistent',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'R372 Test',
    GIT_AUTHOR_EMAIL: 'r372@local.test',
    GIT_COMMITTER_NAME: 'R372 Test',
    GIT_COMMITTER_EMAIL: 'r372@local.test',
    ...extra,
  };
}

export function tunnelHeaders(hostname, {
  cfIp = '203.0.113.72',
  visitorScheme = 'https',
  origin = `https://${hostname}`,
  cookie = null,
  extra = {},
} = {}) {
  const h = {
    Host: hostname,
    'CF-Ray': `r372-${crypto.randomBytes(4).toString('hex')}-HKG`,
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

/** 连接应用主 WebSocket (/ws) 并提供消息等待与断言辅助 */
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
        try { ws.terminate(); } catch { /* 忽略 */ }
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
        clear() {
          messages.length = 0;
        },
        waitForMessage(pred, waitMs = 8_000) {
          const hit = messages.find((m) => !pred || pred(m));
          if (hit) return Promise.resolve(hit);
          return new Promise((resM, rejM) => {
            const w = {
              pred,
              resolve: resM,
              timer: setTimeout(() => {
                const idx = waiters.indexOf(w);
                if (idx >= 0) waiters.splice(idx, 1);
                rejM(new Error(`等待 /ws 消息超时 (${waitMs}ms)，最近消息: ${JSON.stringify(messages.slice(-8))}`));
              }, waitMs),
            };
            waiters.push(w);
          });
        },
        close() {
          try { ws.close(); } catch { /* 忽略 */ }
        },
      });
    });
  });
}

/** 读取单次 POST /api/chat 对应的 SSE 事件流 */
export function openChatSse(port, pid, { timeoutMs = 20_000 } = {}) {
  assertSafePort(port, 'openChatSse 端口');
  const events = [];
  let doneAt = null;
  let resultAt = null;
  let closed = false;
  const ac = new AbortController();
  const donePromise = (async () => {
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/chat/${encodeURIComponent(String(pid))}/stream`, {
        signal: ac.signal,
      });
      if (!res.ok || !res.body) return events;
      const decoder = new TextDecoder();
      let buf = '';
      for await (const chunk of res.body) {
        buf += decoder.decode(chunk, { stream: true });
        for (;;) {
          const idx = buf.indexOf('\n\n');
          if (idx < 0) break;
          const block = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          for (const line of block.split('\n')) {
            if (!line.startsWith('data:')) continue;
            const raw = line.slice(5).trim();
            if (!raw) continue;
            try {
              const ev = JSON.parse(raw);
              events.push(ev);
              if (ev.type === 'result' && resultAt === null) resultAt = Date.now();
              if (ev.type === 'done' && doneAt === null) doneAt = Date.now();
            } catch { /* 非 JSON 行忽略 */ }
          }
        }
      }
    } catch { /* 中止或流关闭 */ } finally {
      clearTimeout(timer);
      closed = true;
    }
    return events;
  })();

  return {
    events,
    get doneAt() { return doneAt; },
    get resultAt() { return resultAt; },
    get closed() { return closed; },
    waitDone(waitMs = 15_000) {
      return waitFor(() => (doneAt !== null || closed ? true : null), waitMs, 50);
    },
    abort() { ac.abort(); },
    finished: donePromise,
  };
}

/** 启动监听在 6760–6769 的本地可控假上游（兼容 Anthropic /v1/messages 与 OpenAI /v1/chat/completions） */
export async function startMockUpstream() {
  const port = await findFreePort('127.0.0.1');
  const requests = [];
  const sockets = new Set();
  const timers = new Set();
  let modeHandler = null;

  const replyAnthropic = (res, text, { status = 200, model = 'claude-haiku-4-5' } = {}) => {
    const body = JSON.stringify({
      id: `msg_mock_${crypto.randomBytes(4).toString('hex')}`,
      type: 'message',
      role: 'assistant',
      model,
      content: [{ type: 'text', text }],
      stop_reason: 'end_turn',
      usage: { input_tokens: 40, output_tokens: 18 },
    });
    res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
    res.end(body);
  };

  const replyOpenAI = (res, text, { status = 200, model = 'gpt-4o-mini' } = {}) => {
    const body = JSON.stringify({
      id: `chatcmpl_mock_${crypto.randomBytes(4).toString('hex')}`,
      object: 'chat.completion',
      model,
      choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 40, completion_tokens: 18, total_tokens: 58 },
    });
    res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
    res.end(body);
  };

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      const bodyText = Buffer.concat(chunks).toString('utf8');
      let json = null;
      try { json = JSON.parse(bodyText); } catch { /* 非 JSON */ }
      let aborted = false;
      req.on('close', () => { if (!res.writableEnded) aborted = true; });
      res.on('close', () => { if (!res.writableEnded) aborted = true; });
      const rec = {
        url: req.url,
        method: req.method,
        headers: req.headers,
        bodyText,
        json,
        at: Date.now(),
        get aborted() { return aborted; },
      };
      requests.push(rec);

      const isOpenAI = String(req.url || '').includes('chat/completions');
      const sendText = (text, opts = {}) => {
        if (res.writableEnded || res.destroyed) return;
        if (isOpenAI) replyOpenAI(res, text, opts);
        else replyAnthropic(res, text, opts);
      };

      try {
        if (typeof modeHandler === 'function') {
          await modeHandler(req, res, rec, { sendText, trackTimer: (t) => { timers.add(t); return t; } });
        } else {
          sendText('跑一下单测看看结果吧 😊');
        }
      } catch {
        try { if (!res.destroyed) res.destroy(); } catch { /* 忽略 */ }
      }
    });
  });

  server.on('connection', (sock) => {
    sockets.add(sock);
    sock.once('close', () => sockets.delete(sock));
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });

  return {
    port,
    baseURL: `http://127.0.0.1:${port}`,
    requests,
    clear() { requests.length = 0; },
    setHandler(fn) {
      for (const t of timers) clearTimeout(t);
      timers.clear();
      modeHandler = fn;
    },
    async close() {
      for (const t of timers) clearTimeout(t);
      timers.clear();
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

/** 启动本机透明边缘反向代理，将浏览器流量伪装为已认证的 Cloudflare 托管隧道流量。 */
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
    fwdHeaders['cf-ray'] = `r372-edge-${crypto.randomBytes(3).toString('hex')}-HKG`;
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
      hdrs['cf-ray'] = `r372-ws-${crypto.randomBytes(3).toString('hex')}-HKG`;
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

/** 启动完全隔离的真实 server/index.js 实例（端口段 6760–6769） */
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
  const wsRoot = path.join(runDir, 'workspaces');
  const cfStatePath = path.join(ctl, 'fake-cf-state.json');

  const prefsPath = path.join(home, '.claude-gui', 'prefs.json');
  if (!fs.existsSync(prefsPath)) {
    let ver = '0.0.0';
    try { ver = JSON.parse(fs.readFileSync(path.join(WORKTREE, 'package.json'), 'utf8')).version || ver; } catch { /* 忽略 */ }
    fs.writeFileSync(prefsPath, `${JSON.stringify({ releaseNotesSeen: ver, ...initialPrefs }, null, 2)}\n`);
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
    R372_CTL_DIR: ctl,
    R372_FAKE_CLI_VERSION: '2.1.358 (Claude Code)',
  });
  fs.writeFileSync(path.join(home, '.claude-gui', 'claude-bin.json'), `${JSON.stringify({ path: cliShim }, null, 2)}\n`);

  if (enableFakeCloudflared) {
    if (!fs.existsSync(cfStatePath)) fs.writeFileSync(cfStatePath, JSON.stringify({ mode: 'quick-ok' }));
    writeShim(fakebin, 'cloudflared', FAKE_CF_SCRIPT, {
      R349_FAKE_CF_STATE: cfStatePath,
      ...(process.env.R372_PIDFILE ? { R349_PIDFILE: process.env.R372_PIDFILE } : {}),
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
      R372_CTL_DIR: ctl,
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
    settingsFile,
    get port() { return port; },
    get base() { return base; },
    get proxyPorts() { return { oaPort, anPort, gmPort }; },

    createWorkspace(name = 'ws', { initGit = true, trusted = true } = {}) {
      const dir = fs.realpathSync(fs.mkdtempSync(path.join(wsRoot, `${name}-`)));
      const hash = encodeProjectHash(dir);
      const pDir = path.join(home, '.claude', 'projects', hash);
      fs.mkdirSync(pDir, { recursive: true });
      fs.writeFileSync(path.join(pDir, '.cgui-meta.json'), `${JSON.stringify({ cwd: dir, addedAt: Date.now() })}\n`);
      if (initGit) {
        fs.writeFileSync(path.join(dir, 'README.md'), `# ${name}\n`);
        execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir, env: gitEnv(), stdio: 'ignore' });
        execFileSync('git', ['add', '.'], { cwd: dir, env: gitEnv(), stdio: 'ignore' });
        execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: dir, env: gitEnv(), stdio: 'ignore' });
      }
      if (trusted) inst.trustWorkspace(dir);
      return { cwd: dir, hash, pDir, name: path.basename(dir) };
    },

    trustWorkspace(dir) {
      const real = fs.realpathSync(dir);
      const cj = JSON.parse(fs.readFileSync(claudeJsonFile, 'utf8'));
      cj.projects = cj.projects || {};
      cj.projects[real] = { ...(cj.projects[real] || {}), hasTrustDialogAccepted: true };
      fs.writeFileSync(claudeJsonFile, `${JSON.stringify(cj, null, 2)}\n`);
    },

    seedSession(proj, { sid = newUuid(), title = '验收会话', turns = [] } = {}) {
      const lines = [];
      let parentUuid = null;
      const baseTs = Date.now() - Math.max(turns.length, 1) * 60_000;
      turns.forEach((pair, idx) => {
        const turnTs = baseTs + idx * 10_000;
        const uId = newUuid();
        const aId = newUuid();
        lines.push({
          type: 'user',
          uuid: uId,
          parentUuid,
          isSidechain: false,
          userType: 'external',
          cwd: proj.cwd,
          sessionId: sid,
          version: '2.1.358',
          timestamp: new Date(turnTs).toISOString(),
          message: { role: 'user', content: pair.q || `问题 ${idx + 1}` },
        });
        lines.push({
          type: 'assistant',
          uuid: aId,
          parentUuid: uId,
          isSidechain: false,
          userType: 'external',
          cwd: proj.cwd,
          sessionId: sid,
          version: '2.1.358',
          timestamp: new Date(turnTs + 2_000).toISOString(),
          message: {
            id: `msg_${aId.slice(0, 8)}`,
            type: 'message',
            role: 'assistant',
            model: 'claude-sonnet-4-6',
            stop_reason: 'end_turn',
            content: [{ type: 'text', text: pair.a || `回复 ${idx + 1}` }],
            usage: { input_tokens: 400, output_tokens: 100 },
          },
        });
        parentUuid = aId;
      });
      if (title) {
        lines.push({ type: 'custom-title', customTitle: title, sessionId: sid });
      }
      const file = path.join(proj.pDir, `${sid}.jsonl`);
      fs.writeFileSync(file, `${lines.map((l) => JSON.stringify(l)).join('\n')}${lines.length ? '\n' : ''}`);
      if (title) {
        const prefsFile = path.join(home, '.claude-gui', 'prefs.json');
        let prefs = {};
        try { prefs = JSON.parse(fs.readFileSync(prefsFile, 'utf8')); } catch { /* 忽略 */ }
        prefs.customTitles = { ...(prefs.customTitles || {}), [sid]: title };
        fs.mkdirSync(path.dirname(prefsFile), { recursive: true });
        fs.writeFileSync(prefsFile, `${JSON.stringify(prefs, null, 2)}\n`);
      }
      return { sid, title, file };
    },

    writeScript(name, def) {
      const dir = path.join(ctl, 'scripts');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, `${name}.json`), JSON.stringify(def, null, 2));
    },

    releaseGate(gate) {
      fs.mkdirSync(ctl, { recursive: true });
      fs.writeFileSync(path.join(ctl, `release-${gate}`), String(Date.now()));
    },

    async waitGateEntered(gate, timeoutMs = 15_000) {
      const f = path.join(ctl, `entered-${gate}`);
      const ok = await waitFor(() => fs.existsSync(f), timeoutMs, 50);
      assert.ok(ok, `等待假 CLI 进入 gate=${gate} 超时`);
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
      return {
        status: res.status,
        headers: Object.fromEntries(res.headers.entries()),
        buf,
        json,
        text,
      };
    },

    connectWs(opts = {}) {
      return connectAppWs(port, opts);
    },

    /** 创建并切换自定义第三方服务商（经公开 HTTP API） */
    async activateProvider({
      name = uniq('r372-prov-'),
      type = 'anthropic',
      baseURL,
      apiKey = 'sk-r372-mock-key-0001',
      models = ['claude-sonnet-4-6', 'claude-haiku-4-5'],
      model,
    }) {
      const created = await inst.api('POST', '/api/custom-providers', { name, type, baseURL, apiKey, models });
      assert.equal(created.status, 200, `创建 ${type} provider 失败: ${created.status} ${created.text}`);
      const id = (created.json?.provider || created.json)?.id;
      assert.ok(id, `创建 provider 响应缺少 id: ${created.text}`);
      const sw = await inst.api('POST', '/api/provider/switch', model ? { id, model } : { id });
      assert.equal(sw.status, 200, `切换 provider 失败: ${sw.status} ${sw.text}`);
      return { id, switchJson: sw.json };
    },

    async startChat({ sessionId, cwd, prompt, permissionMode = 'default', promptSuggestions = 'auto' } = {}) {
      const r = await inst.api('POST', '/api/chat', {
        sessionId,
        cwd,
        prompt,
        permissionMode,
        promptSuggestions,
      });
      assert.equal(r.status, 200, `POST /api/chat 应返 200，实际 ${r.status}: ${r.text}`);
      const pid = r.json?.pid ?? r.json?.processId ?? r.json?.id;
      assert.ok(pid !== undefined && pid !== null, `POST /api/chat 须返回进程标识: ${r.text}`);
      return { res: r, pid, sse: openChatSse(port, pid) };
    },

    async stopChat(pid) {
      return inst.api('POST', `/api/chat/${encodeURIComponent(String(pid))}/stop`, { hard: true, allTasks: true });
    },

    async setFakeCfState(state) {
      fs.writeFileSync(cfStatePath, JSON.stringify(state, null, 2));
    },

    async startTunnelAndLogin(accessProfile = 'standard', slug = 'r372-tun', password = 'R372!TunnelGate#2026', cfIp = '203.0.113.72') {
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
