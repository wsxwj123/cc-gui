// r363-sdk-thin-shell-sandbox-import 纯黑盒验收公共脚手架（零内部模块导入，零内部层 Mock）
// 端口硬隔离：独占测试端口段 6821–6859，硬拒受保护端口 {6677, 6689, 6710, 8788, 8789, 8790, 8798, 8799}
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
export const SUITE_DIR = path.resolve(__dirname, '..');
export const WORKTREE = path.resolve(SUITE_DIR, '..', '..', '..');
export const SERVER_ENTRY = path.join(WORKTREE, 'server', 'index.js');
export const FAKE_CLAUDE_SCRIPT = path.join(__dirname, 'fake-claude.mjs');
export const FAKE_CF_SCRIPT = path.join(__dirname, 'fake-cloudflared.mjs');

export const PROTECTED_PORTS = new Set([6677, 6689, 6710, 8788, 8789, 8790, 8798, 8799]);
export const PORT_MIN = 6821;
export const PORT_MAX = 6859;

export const TMP_BASE = fs.realpathSync(os.tmpdir());
export const HOST_HOME = process.env.R363_HOST_HOME || os.homedir();

export const WIN_SDK_FAKE_CLI_SKIP = process.platform === 'win32'
  ? 'Windows SDK spawn 仅接受原生 .exe，跳过 .cmd 假 CLI 实时回调子用例'
  : false;

const allocatedPorts = new Set();
const activeChildPids = new Set();

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const uniq = (prefix = '') => `${prefix}${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
export const newUuid = () => crypto.randomUUID();

export function encodeProjectHash(dirPath) {
  let real = dirPath;
  try { real = fs.realpathSync(dirPath); } catch { /* 忽略 */ }
  return real.replace(/[^a-zA-Z0-9-]/g, '-');
}

process.on('exit', () => {
  for (const pid of activeChildPids) {
    try { process.kill(-pid, 'SIGKILL'); } catch { /* 忽略 */ }
    try { process.kill(pid, 'SIGKILL'); } catch { /* 忽略 */ }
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

export function assertSafePort(port, label = 'port') {
  const n = Number(port);
  assert.ok(Number.isInteger(n) && n > 0 && n < 65536, `${label}: 非法端口 ${port}`);
  assert.ok(!PROTECTED_PORTS.has(n), `${label}: 硬拒绝受保护端口 ${n}`);
  assert.ok(n >= PORT_MIN && n <= PORT_MAX, `${label}: 端口必须位于独占区间 (${PORT_MIN}–${PORT_MAX})，实际 ${n}`);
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
  throw new Error(`独占端口段 ${PORT_MIN}–${PORT_MAX} 无可用空闲端口`);
}

export function releasePort(port) {
  allocatedPorts.delete(Number(port));
}

export function recordPid(name, pid) {
  if (!pid) return;
  activeChildPids.add(pid);
  const pf = process.env.R363_PIDFILE;
  if (pf) {
    try { fs.appendFileSync(pf, `${name} ${pid}\n`); } catch { /* 忽略 */ }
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
    try { process.kill(c, 'SIGTERM'); } catch { /* 忽略 */ }
  }
  try { process.kill(-pid, 'SIGTERM'); } catch { /* 忽略 */ }
  try { process.kill(pid, 'SIGTERM'); } catch { /* 忽略 */ }

  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline && isPidAlive(pid)) {
    await sleep(60);
  }
  if (isPidAlive(pid)) {
    for (const c of childPids) {
      try { process.kill(c, 'SIGKILL'); } catch { /* 忽略 */ }
    }
    try { process.kill(-pid, 'SIGKILL'); } catch { /* 忽略 */ }
    try { process.kill(pid, 'SIGKILL'); } catch { /* 忽略 */ }
  }
  removePid(pid);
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
  const rootEnv = process.env.R363_RUN_ROOT;
  const parent = (rootEnv && fs.existsSync(rootEnv)) ? rootEnv : TMP_BASE;
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(parent, `cgui-r363-${process.pid}-${tag}-`)));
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

export function runGit(cwd, args) {
  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: 'r363',
    GIT_AUTHOR_EMAIL: 'r363@local.test',
    GIT_COMMITTER_NAME: 'r363',
    GIT_COMMITTER_EMAIL: 'r363@local.test',
  };
  return execFileSync('git', args, { cwd, env: gitEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

export function tunnelHeaders(hostname, {
  cfIp = '203.0.113.63',
  visitorScheme = 'https',
  origin = `https://${hostname}`,
  cookie = null,
  extra = {},
} = {}) {
  const h = {
    Host: hostname,
    'CF-Ray': `r363-${crypto.randomBytes(4).toString('hex')}-HKG`,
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

/** 连接应用主 WebSocket (/ws)，采集推送消息供契约断言 */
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
        terminate() {
          try { ws.terminate(); } catch { /* 忽略 */ }
        },
      });
    });
  });
}

/**
 * 启动本机可控透明代理（独占端口段 6821–6859）。
 * - 常规本机模式（tunnelHost = null）：保持本机直连身份，支持随时调用 dropWsConnections() 在传输层真实断开前端 /ws 触发断线重连对账。
 * - 公网隧道模式（传入 tunnelHost + cookie）：注入 Cloudflare 边缘头与会话 Cookie，将浏览器请求伪装为已认证的公网受限流量。
 */
export async function startControllableProxy(serverPort, {
  tunnelHost = null,
  cfIp = '203.0.113.88',
  cookie = null,
} = {}) {
  assertSafePort(serverPort, 'proxy upstream');
  const proxyPort = await findFreePort('127.0.0.1');
  const activeSockets = new Set();
  const wsSocketPairs = new Set();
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
      res.end('proxy closing');
      return;
    }
    const fwdHeaders = { ...req.headers };
    if (tunnelHost) {
      fwdHeaders.host = tunnelHost;
      fwdHeaders['cf-ray'] = `r363-edge-${crypto.randomBytes(3).toString('hex')}-HKG`;
      fwdHeaders['cf-connecting-ip'] = cfIp;
      fwdHeaders['cf-visitor'] = JSON.stringify({ scheme: 'https' });
      if (fwdHeaders.origin) fwdHeaders.origin = `https://${tunnelHost}`;
      if (fwdHeaders.referer) fwdHeaders.referer = `https://${tunnelHost}/`;
      if (cookie) fwdHeaders.cookie = fwdHeaders.cookie ? `${cookie}; ${fwdHeaders.cookie}` : cookie;
    } else {
      fwdHeaders.host = `127.0.0.1:${serverPort}`;
      if (fwdHeaders.origin) fwdHeaders.origin = `http://127.0.0.1:${serverPort}`;
      if (fwdHeaders.referer) fwdHeaders.referer = String(fwdHeaders.referer).replace(`:${proxyPort}`, `:${serverPort}`);
    }
    const up = http.request({
      host: '127.0.0.1',
      port: serverPort,
      method: req.method,
      path: req.url,
      headers: fwdHeaders,
    }, (upRes) => {
      const respHeaders = { ...upRes.headers };
      if (tunnelHost) delete respHeaders['content-security-policy'];
      res.writeHead(upRes.statusCode || 502, respHeaders);
      upRes.pipe(res);
    });
    up.on('error', () => {
      if (!res.headersSent) res.writeHead(502);
      res.end('proxy upstream error');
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
      if (tunnelHost) {
        hdrs.host = tunnelHost;
        hdrs.origin = `https://${tunnelHost}`;
        hdrs['cf-ray'] = `r363-ws-${crypto.randomBytes(3).toString('hex')}-HKG`;
        hdrs['cf-connecting-ip'] = cfIp;
        hdrs['cf-visitor'] = JSON.stringify({ scheme: 'https' });
        if (cookie) hdrs.cookie = hdrs.cookie ? `${cookie}; ${hdrs.cookie}` : cookie;
      } else {
        hdrs.host = `127.0.0.1:${serverPort}`;
        hdrs.origin = `http://127.0.0.1:${serverPort}`;
      }
      for (const [k, v] of Object.entries(hdrs)) {
        if (v !== undefined) lines.push(`${k}: ${Array.isArray(v) ? v.join(', ') : v}`);
      }
      upSocket.write(`${lines.join('\r\n')}\r\n\r\n`);
      if (head && head.length) upSocket.write(head);
      upSocket.pipe(clientSocket);
      clientSocket.pipe(upSocket);
    });
    trackSocket(upSocket);
    const pair = { clientSocket, upSocket };
    wsSocketPairs.add(pair);
    const dropPair = () => wsSocketPairs.delete(pair);
    upSocket.on('error', () => { dropPair(); clientSocket.destroy(); });
    clientSocket.on('error', () => { dropPair(); upSocket.destroy(); });
    upSocket.on('close', () => { dropPair(); if (!clientSocket.destroyed) clientSocket.destroy(); });
    clientSocket.on('close', () => { dropPair(); if (!upSocket.destroyed) upSocket.destroy(); });
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(proxyPort, '127.0.0.1', resolve);
  });

  return {
    port: proxyPort,
    base: `http://127.0.0.1:${proxyPort}`,
    baseURL: `http://127.0.0.1:${proxyPort}`,
    dropWsConnections() {
      let dropped = 0;
      for (const pair of [...wsSocketPairs]) {
        dropped += 1;
        try { pair.clientSocket.destroy(); } catch { /* 忽略 */ }
        try { pair.upSocket.destroy(); } catch { /* 忽略 */ }
        wsSocketPairs.delete(pair);
      }
      return dropped;
    },
    wsCount() {
      return wsSocketPairs.size;
    },
    async close() {
      closing = true;
      for (const sock of [...activeSockets]) {
        try { sock.destroy(); } catch { /* 忽略 */ }
      }
      activeSockets.clear();
      wsSocketPairs.clear();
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

export async function startTunnelEdgeProxy(serverPort, tunnelHost, { cfIp = '203.0.113.88', cookie } = {}) {
  return startControllableProxy(serverPort, { tunnelHost, cfIp, cookie });
}

/** 订阅 /api/chat/:pid/stream SSE 流直至结束或手动关闭 */
export function openChatSse(port, pid, { timeoutMs = 30_000 } = {}) {
  assertSafePort(port, 'openChatSse 端口');
  const events = [];
  let done = false;
  let reqRef = null;
  let resolveDone;
  const donePromise = new Promise((r) => { resolveDone = r; });

  const req = http.request({
    host: '127.0.0.1',
    port,
    method: 'GET',
    path: `/api/chat/${encodeURIComponent(String(pid))}/stream`,
    headers: { Accept: 'text/event-stream', Connection: 'keep-alive' },
  }, (res) => {
    let buf = '';
    res.setEncoding('utf8');
    res.on('data', (chunk) => {
      buf += chunk;
      let sep;
      while ((sep = buf.indexOf('\n\n')) >= 0) {
        const frame = buf.slice(0, sep);
        buf = buf.slice(sep + 2);
        let evName = 'message';
        const dataLines = [];
        for (const line of frame.split('\n')) {
          if (line.startsWith('event:')) evName = line.slice(6).trim();
          else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
        }
        const raw = dataLines.join('\n');
        let data = raw;
        try { data = JSON.parse(raw); } catch { /* 保持原文 */ }
        events.push({ event: evName, data, t: Date.now() });
        if (evName === 'done' || (data && typeof data === 'object' && data.type === 'done')) {
          done = true;
          resolveDone(events);
        }
      }
    });
    res.on('end', () => { done = true; resolveDone(events); });
    res.on('error', () => { done = true; resolveDone(events); });
  });
  reqRef = req;
  req.on('error', () => { done = true; resolveDone(events); });
  req.end();

  const timer = setTimeout(() => {
    if (!done) {
      done = true;
      try { reqRef?.destroy(); } catch { /* 忽略 */ }
      resolveDone(events);
    }
  }, timeoutMs);
  timer.unref?.();

  return {
    events,
    donePromise,
    close() {
      clearTimeout(timer);
      done = true;
      try { reqRef?.destroy(); } catch { /* 忽略 */ }
      resolveDone(events);
    },
  };
}

/** 启动完全隔离的真实 server/index.js 实例（独占端口段 6821–6859） */
export async function startIsolatedServer({
  tag = 'srv',
  existingRunDir = null,
  enableFakeCloudflared = false,
  initialSettings = null,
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
  const guiDir = path.join(home, '.claude-gui');
  const cfStatePath = path.join(ctl, 'fake-cf-state.json');

  const realIsolatedHome = fs.realpathSync(home);
  const realHostHome = HOST_HOME && fs.existsSync(HOST_HOME) ? fs.realpathSync(HOST_HOME) : HOST_HOME;
  assert.notEqual(realIsolatedHome, realHostHome, '隔离测试 HOME 严禁等于宿主机真实 HOME');

  const prefsPath = path.join(guiDir, 'prefs.json');
  if (!fs.existsSync(prefsPath)) {
    let ver = '0.0.0';
    try { ver = JSON.parse(fs.readFileSync(path.join(WORKTREE, 'package.json'), 'utf8')).version || ver; } catch { /* 忽略 */ }
    fs.writeFileSync(prefsPath, `${JSON.stringify({ releaseNotesSeen: ver, ...(initialPrefs || {}) }, null, 2)}\n`);
  }
  const permFlag = path.join(guiDir, 'permission-guide-shown.flag');
  if (!fs.existsSync(permFlag)) fs.writeFileSync(permFlag, `${new Date().toISOString()}\n`);

  const settingsFile = path.join(home, '.claude', 'settings.json');
  if (!fs.existsSync(settingsFile)) {
    fs.writeFileSync(settingsFile, `${JSON.stringify(initialSettings || { model: 'claude-sonnet-4-6', env: {} }, null, 2)}\n`);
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
    R363_CTL_DIR: ctl,
    ...(process.env.R363_PIDFILE ? { R363_PIDFILE: process.env.R363_PIDFILE } : {}),
  });
  fs.writeFileSync(path.join(guiDir, 'claude-bin.json'), `${JSON.stringify({ path: cliShim }, null, 2)}\n`);

  if (enableFakeCloudflared) {
    if (!fs.existsSync(cfStatePath)) fs.writeFileSync(cfStatePath, JSON.stringify({ mode: 'quick-ok' }));
    writeShim(fakebin, 'cloudflared', FAKE_CF_SCRIPT, {
      R363_FAKE_CF_STATE: cfStatePath,
      ...(process.env.R363_PIDFILE ? { R363_PIDFILE: process.env.R363_PIDFILE } : {}),
    });
  }

  const port = assertSafePort(await findFreePort(), 'server port');
  const oaPort = assertSafePort(await findFreePort(), 'openai proxy port');
  const anPort = assertSafePort(await findFreePort(), 'anthropic proxy port');
  const gmPort = assertSafePort(await findFreePort(), 'gemini proxy port');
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
    ANTHROPIC_API_KEY: 'sk-r363-dummy-test-key',
    R363_CTL_DIR: ctl,
    ...extraEnv,
  });

  const child = spawn(process.execPath, [SERVER_ENTRY], {
    cwd: WORKTREE,
    env,
    stdio: ['ignore', logFd, logFd],
    detached: process.platform !== 'win32',
  });
  recordPid(`server-${tag}-${port}`, child.pid);
  const base = `http://127.0.0.1:${port}`;

  const ready = await waitFor(async () => {
    if (child.exitCode !== null) return null;
    const r = await httpRaw(port, { method: 'GET', path: '/api/health', timeoutMs: 1500 });
    return r.status === 200 ? true : null;
  }, 25_000, 120);

  if (!ready) {
    let logTail = '';
    try { logTail = fs.readFileSync(logPath, 'utf8').slice(-2000); } catch { /* 忽略 */ }
    await killPidTree(child.pid, 1500);
    try { fs.closeSync(logFd); } catch { /* 忽略 */ }
    for (const p of [port, oaPort, anPort, gmPort]) releasePort(p);
    if (ownsDir) rmDirSafe(runDir);
    throw new Error(`隔离后端启动失败 (port=${port}, exit=${child.exitCode}):\n${logTail}`);
  }

  await httpRaw(port, {
    method: 'POST',
    path: '/api/onboarding/dismiss',
    body: { mode: 'dismiss' },
    timeoutMs: 3_000,
  }).catch(() => {});

  const killFakeClis = () => {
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
  };

  const inst = {
    runDir,
    home,
    guiDir,
    ctl,
    wsRoot,
    prefsPath,
    settingsFile,
    claudeJsonFile,
    port,
    base,
    baseURL: base,
    logPath,
    pid: child.pid,

    registerExistingDir(dir, { trusted = true } = {}) {
      let real = dir;
      try { real = fs.realpathSync(dir); } catch { /* 忽略 */ }
      const hash = encodeProjectHash(real);
      const pDir = path.join(home, '.claude', 'projects', hash);
      fs.mkdirSync(pDir, { recursive: true });
      fs.writeFileSync(path.join(pDir, '.cgui-meta.json'), `${JSON.stringify({ cwd: real, addedAt: Date.now() })}\n`);
      if (trusted) {
        const cj = JSON.parse(fs.readFileSync(claudeJsonFile, 'utf8'));
        cj.projects = cj.projects || {};
        cj.projects[real] = { ...(cj.projects[real] || {}), hasTrustDialogAccepted: true };
        fs.writeFileSync(claudeJsonFile, `${JSON.stringify(cj, null, 2)}\n`);
        const trustFile = path.join(guiDir, 'workspace-trust.json');
        let tObj = {};
        try { tObj = JSON.parse(fs.readFileSync(trustFile, 'utf8')) || {}; } catch { /* 忽略 */ }
        if (!Array.isArray(tObj.ccGui)) tObj.ccGui = [];
        if (!tObj.ccGui.includes(real)) tObj.ccGui.push(real);
        fs.writeFileSync(trustFile, `${JSON.stringify(tObj, null, 2)}\n`);
      }
      return { cwd: real, hash, pDir, name: path.basename(real) };
    },

    createWorkspace(name = 'ws', { initGit = false, trusted = true, exactName = false } = {}) {
      fs.mkdirSync(wsRoot, { recursive: true });
      let dir;
      if (exactName) {
        dir = path.join(wsRoot, name);
        fs.mkdirSync(dir, { recursive: true });
        dir = fs.realpathSync(dir);
      } else {
        dir = fs.realpathSync(fs.mkdtempSync(path.join(wsRoot, `${name}-`)));
      }
      if (initGit) {
        fs.writeFileSync(path.join(dir, 'README.md'), `# ${name}\n\nInitial workspace readme.\n`);
        fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
        fs.writeFileSync(path.join(dir, 'src', 'app.js'), 'export function greet(name) { return `hello ${name}`; }\n');
        try {
          runGit(dir, ['init', '-q', '-b', 'main']);
          runGit(dir, ['add', '.']);
          runGit(dir, ['commit', '-q', '-m', 'init']);
        } catch { /* 忽略 */ }
      }
      return inst.registerExistingDir(dir, { trusted });
    },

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
      return { sid, file, archivedFile: path.join(proj.pDir, `${sid}.jsonl.archived`), title, cwd: proj.cwd, hash: proj.hash };
    },

    seedSession(proj, {
      sid = newUuid(),
      title = 'R363默认会话',
      turns = null,
      model = 'claude-sonnet-4-6',
      effort = 'medium',
      archived = false,
      ageMs = 60_000,
    } = {}) {
      const t0 = Date.now() - ageMs;
      const baseRec = { sessionId: sid, cwd: proj.cwd, version: '2.1.358', userType: 'external', isSidechain: false, gitBranch: 'main' };
      const pairs = turns || [{ q: `${title}：首轮消息`, a: `${title}_REPLY_1` }];
      const lines = [];
      let parentUuid = null;
      pairs.forEach((pair, idx) => {
        const turnTs = pair.tsMs || (t0 + idx * 8_000);
        const uId = pair.uUuid || newUuid();
        lines.push({
          ...baseRec,
          parentUuid,
          type: 'user',
          uuid: uId,
          timestamp: new Date(turnTs).toISOString(),
          message: { role: 'user', content: pair.q },
        });
        parentUuid = uId;

        if (pair.thinking || (Array.isArray(pair.tools) && pair.tools.length > 0)) {
          const aToolId = newUuid();
          const content = [];
          if (pair.thinking) content.push({ type: 'thinking', thinking: pair.thinking });
          for (const t of (pair.tools || [])) {
            content.push({ type: 'tool_use', id: t.id, name: t.name, input: t.input });
          }
          lines.push({
            ...baseRec,
            parentUuid,
            type: 'assistant',
            uuid: aToolId,
            effort,
            timestamp: new Date(turnTs + 1_500).toISOString(),
            message: {
              id: `msg_${aToolId.slice(0, 8)}`,
              type: 'message',
              role: 'assistant',
              model: pair.model || model,
              stop_reason: pair.tools && pair.tools.length > 0 ? 'tool_use' : 'end_turn',
              content,
              usage: { input_tokens: 320, output_tokens: 90, cache_read_input_tokens: 1200 },
            },
          });
          parentUuid = aToolId;

          if (Array.isArray(pair.tools) && pair.tools.length > 0) {
            const trId = newUuid();
            lines.push({
              ...baseRec,
              parentUuid,
              type: 'user',
              uuid: trId,
              timestamp: new Date(turnTs + 2_500).toISOString(),
              message: {
                role: 'user',
                content: pair.tools.map((t) => ({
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

        const aId = pair.aUuid || newUuid();
        lines.push({
          ...baseRec,
          parentUuid,
          type: 'assistant',
          uuid: aId,
          effort,
          durationMs: pair.durationMs || 1_200,
          timestamp: new Date(turnTs + 4_000).toISOString(),
          message: {
            id: `msg_${aId.slice(0, 8)}`,
            type: 'message',
            role: 'assistant',
            model: pair.model || model,
            stop_reason: 'end_turn',
            content: [{ type: 'text', text: pair.a || `${title}_REPLY_${idx + 1}` }],
            usage: { input_tokens: 900, output_tokens: 180, cache_read_input_tokens: 2000 },
          },
        });
        parentUuid = aId;
      });
      return inst.writeRawSession(proj, { sid, title, lines, archived });
    },

    writeScript(name, def) {
      const dir = path.join(ctl, 'scripts');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, `${name}.json`), JSON.stringify(def, null, 2));
    },

    touchCtl(rel) {
      const full = path.join(ctl, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, String(Date.now()));
    },

    hasCtl(rel) {
      return fs.existsSync(path.join(ctl, rel));
    },

    readCtlJson(rel) {
      try { return JSON.parse(fs.readFileSync(path.join(ctl, rel), 'utf8')); } catch { return null; }
    },

    setFakeCfState(state) {
      fs.writeFileSync(cfStatePath, JSON.stringify(state, null, 2));
    },

    api(method, urlPath, body, { headers = {}, timeoutMs = 25_000 } = {}) {
      return httpRaw(port, { method, path: urlPath, body, headers, timeoutMs });
    },

    connectWs(opts = {}) {
      return connectAppWs(port, opts);
    },

    async startChat({ sessionId, cwd, prompt, permissionMode = 'default', promptSuggestions = false } = {}) {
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

    async startTunnelAndLogin(accessProfile = 'standard', slug = 'r363-tun', password = 'R363!TunnelGate#2026', cfIp = '203.0.113.63') {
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

    async setupStaticTunnelAndLogin(tunnelHost = 'static.r363.local', password = 'R363!StaticGate#2026', cfIp = '203.0.113.64') {
      const setPw = await inst.api('POST', '/api/network/password', { password });
      assert.equal(setPw.status, 200, `设置静态隧道口令应返 200: ${setPw.text}`);
      const netCfgPath = path.join(guiDir, 'network.json');
      let curNet = { host: '127.0.0.1' };
      try { curNet = JSON.parse(fs.readFileSync(netCfgPath, 'utf8')); } catch { /* 忽略 */ }
      fs.writeFileSync(netCfgPath, `${JSON.stringify({ ...curNet, tunnelHostname: tunnelHost }, null, 2)}\n`);
      const lg = await httpRaw(port, {
        method: 'POST',
        path: '/api/login',
        headers: tunnelHeaders(tunnelHost, { cfIp, extra: { 'Content-Type': 'application/json' } }),
        body: { password },
      });
      assert.equal(lg.status, 200, `静态隧道登录应返 200: ${lg.text}`);
      const cookie = parseAuthCookie(lg.headers);
      assert.ok(cookie, '静态隧道登录须返回会话 Cookie');
      return {
        hostname: tunnelHost,
        cookie,
        cfIp,
        headers: (extra = {}) => tunnelHeaders(tunnelHost, { cfIp, cookie, extra }),
      };
    },

    readLogs() {
      try { return fs.readFileSync(logPath, 'utf8'); } catch { return ''; }
    },

    async stop({ cleanupDir = ownsDir } = {}) {
      try {
        await httpRaw(port, { method: 'POST', path: '/api/tunnel/emergency-stop', body: {}, timeoutMs: 2_500 });
      } catch { /* 忽略 */ }
      killFakeClis();
      await killPidTree(child.pid, 4_500);
      killFakeClis();
      try { fs.closeSync(logFd); } catch { /* 忽略 */ }
      for (const p of [port, oaPort, anPort, gmPort]) releasePort(p);
      if (cleanupDir) rmDirSafe(runDir);
    },
  };

  return inst;
}
