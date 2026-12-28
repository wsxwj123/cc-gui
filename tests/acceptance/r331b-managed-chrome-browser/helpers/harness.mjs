// r331b-managed-chrome-browser 纯黑盒验收核心脚手架（零内部模块导入，不 mock 内部业务层）
// 隔离纪律：
//   1. 严格独占端口段 6711–6739，硬拒受保护端口 {6677, 6689, 6710, 8788, 8789, 8790, 8798, 8799}
//   2. 隔离运行目录置于 /private/var/tmp/cgui-r331b-runtime-*，挂载 cu-preload.mjs + CU_TEST_HOME 彻底隔离
//   3. 预置 HOME/.claude-gui/prefs.json 含 onboardingCompleted: true 跳过首启向导
//   4. macOS 叠加 sandbox-exec 物理封锁受保护端口与宿主机真实 ~/.claude-gui / Chrome / Edge 用户数据目录
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import WebSocket from 'ws';
import { createTestCA } from './tls-ca.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const SUITE_DIR = path.resolve(__dirname, '..');
export const WORKTREE = path.resolve(__dirname, '..', '..', '..', '..');
export const SERVER_ENTRY = path.join(WORKTREE, 'server', 'index.js');
export const CU_PRELOAD_URL = pathToFileURL(path.join(WORKTREE, 'tests', 'unit', 'q8-helpers', 'cu-preload.mjs')).href;
export const NET_PRELOAD_URL = pathToFileURL(path.join(__dirname, 'offline-net-preload.mjs')).href;
export const FAKE_CHROME_SCRIPT = path.join(__dirname, 'fake-managed-chrome.mjs');

export const PROTECTED_PORTS = new Set([6677, 6689, 6710, 8788, 8789, 8790, 8798, 8799]);
export const PORT_MIN = 6711;
export const PORT_MAX = 6739;

export const TMP_BASE = fs.existsSync('/private/var/tmp')
  ? '/private/var/tmp'
  : fs.realpathSync(os.tmpdir());

export const HOST_HOME = process.env.R331B_HOST_HOME || os.homedir();

export const LAN_IP = (() => {
  for (const [name, addrs] of Object.entries(os.networkInterfaces())) {
    if (!/^(en|eth|wlan)\d*/i.test(name)) continue;
    for (const a of addrs || []) {
      if (a.family === 'IPv4' && !a.internal) return a.address;
    }
  }
  return null;
})();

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

export function assertSafePort(port, label = 'port', { requireRange = true } = {}) {
  const n = Number(port);
  assert.ok(Number.isInteger(n) && n > 0 && n < 65536, `${label}: 非法端口 ${port}`);
  assert.ok(!PROTECTED_PORTS.has(n), `${label}: 严禁触碰受保护端口 ${n}`);
  if (requireRange) {
    assert.ok(n >= PORT_MIN && n <= PORT_MAX, `${label}: 必须在 ${PORT_MIN}–${PORT_MAX} 区间内，实际 ${n}`);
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
  throw new Error(`端口段 ${PORT_MIN}–${PORT_MAX} 无可用空闲端口`);
}

export function releasePort(port) {
  allocatedPorts.delete(Number(port));
}

export function recordPid(name, pid) {
  if (!pid) return;
  activeChildPids.add(pid);
  const pf = process.env.R331B_PIDFILE;
  if (pf) {
    try { fs.appendFileSync(pf, `${name} ${pid}\n`); } catch { /* ignore */ }
  }
}

export function removePid(pid) {
  activeChildPids.delete(pid);
}

export function makeRunDir(tag = 'run') {
  const rootEnv = process.env.R331B_RUN_ROOT;
  const parent = (rootEnv && fs.existsSync(rootEnv)) ? rootEnv : TMP_BASE;
  const dir = fs.mkdtempSync(path.join(parent, `cgui-r331b-runtime-${process.pid}-${tag}-`));
  const real = fs.realpathSync(dir);
  fs.mkdirSync(path.join(real, 'home', '.claude', 'projects'), { recursive: true });
  fs.mkdirSync(path.join(real, 'home', '.claude-gui', 'cu-runtime'), { recursive: true });
  fs.mkdirSync(path.join(real, 'home', 'work'), { recursive: true });
  fs.mkdirSync(path.join(real, 'tmp'), { recursive: true });
  fs.mkdirSync(path.join(real, 'fakebin'), { recursive: true });
  return real;
}

export function rmDirSafe(dir) {
  if (!dir) return;
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  } catch { /* ignore */ }
}

export function assertNoStoreJson(res, label = 'response') {
  const ct = String(res.headers?.['content-type'] || '').toLowerCase();
  const cc = String(res.headers?.['cache-control'] || '').toLowerCase();
  assert.ok(ct.includes('application/json'), `${label}: Content-Type 应含 application/json，实际 "${ct}"`);
  assert.ok(cc.includes('no-store'), `${label}: Cache-Control 应含 no-store，实际 "${cc}"`);
}

function escapeSb(s) {
  return String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function maybeCreateSandboxProfile(runDir, {
  hideSystemBrowsers = false,
  breakChromeCodeSignature = false,
  useSandbox = false,
} = {}) {
  if (process.platform !== 'darwin') return null;
  // 仅在屏蔽系统浏览器、破坏签名或显式要求沙箱的用例启用 sandbox-exec，
  // 避免 macOS XNU 内核禁止嵌套 Seatbelt 沙箱导致真实 Chrome（不传 --no-sandbox）子进程 SIGTRAP 崩溃。
  if (!hideSystemBrowsers && !breakChromeCodeSignature && !useSandbox) return null;
  try {
    execFileSync('/usr/bin/sandbox-exec', ['-p', '(version 1)(allow default)', '/usr/bin/true'], { stdio: 'ignore' });
  } catch {
    return null;
  }

  const lines = ['(version 1)', '(allow default)'];
  for (const p of PROTECTED_PORTS) {
    lines.push(`(deny network-outbound (remote ip "*:${p}"))`);
  }

  // 物理拒访宿主机真实用户配置与真实 Chrome/Edge 用户数据目录
  if (HOST_HOME && fs.existsSync(HOST_HOME)) {
    const realHost = fs.realpathSync(HOST_HOME);
    const homeProtected = [
      path.join(realHost, '.claude-gui'),
      path.join(realHost, 'Library', 'Application Support', 'Google', 'Chrome'),
      path.join(realHost, 'Library', 'Application Support', 'Microsoft Edge'),
    ];
    for (const p of homeProtected) {
      lines.push(`(deny file-read* file-write* (subpath "${escapeSb(p)}"))`);
    }
  }

  if (hideSystemBrowsers) {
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
  }

  if (breakChromeCodeSignature) {
    lines.push('(deny file-read* (subpath "/Applications/Google Chrome.app/Contents/_CodeSignature"))');
  }

  const file = path.join(runDir, `sandbox-${uniq()}.sb`);
  fs.writeFileSync(file, `${lines.join('\n')}\n`);
  return file;
}

export function installFakeClaudeCli(binDir, version = '2.1.358') {
  fs.mkdirSync(binDir, { recursive: true });
  const p = path.join(binDir, 'claude');
  fs.writeFileSync(
    p,
    `#!/bin/sh\nif [ "$1" = "--version" ] || [ "$1" = "-v" ]; then echo "${version} (Claude Code)"; exit 0; fi\nexit 0\n`,
    { mode: 0o755 },
  );
  fs.chmodSync(p, 0o755);
  return p;
}

/** 轻量外部假 cua-driver（仅按公开 CLI 协议响应，用于模式二电脑操控接管验收，不触碰真实桌面） */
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
  const binPath = path.join(dir, 'cua-driver');
  fs.writeFileSync(binPath, `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`, { mode: 0o755 });
  fs.chmodSync(binPath, 0o755);
  return binPath;
}

/** 离线可控 HTTPS 下载桩（支持多主机策略、重定向、慢流、断流、自定义载荷） */
export async function createDownloadHttpsStub(runDir) {
  const ca = createTestCA(path.join(runDir, 'tls'));
  const port = await findFreePort();
  const requests = [];
  const state = {
    // mode: 'ok-bytes' | 'status-503' | 'redirect-evil' | 'redirect-http' | 'redirect-private-ip' | 'drop-stream' | 'slow-stream'
    defaultMode: 'ok-bytes',
    hostModes: {}, // e.g. { 'registry.npmmirror.com': 'status-503', 'storage.googleapis.com': 'ok-bytes' }
    payload: Buffer.from('R331B_DEFAULT_FAKE_ARCHIVE_BYTES', 'utf8'),
    slowChunkDelayMs: 400,
  };
  const openSlowSockets = new Set();

  const server = https.createServer({
    key: ca.defaultKey,
    cert: ca.defaultCert,
    SNICallback: ca.sniCallback,
  }, (req, res) => {
    const host = String(req.headers.host || '').toLowerCase().replace(/:\d+$/, '');
    const mode = state.hostModes[host] || state.defaultMode;
    requests.push({ host, method: req.method, url: req.url, mode, at: Date.now() });

    if (mode === 'status-503') {
      res.writeHead(503, { 'Content-Type': 'text/plain' });
      res.end('Service Unavailable');
      return;
    }
    if (mode === 'redirect-evil') {
      res.writeHead(302, { Location: 'https://evil.untrusted.invalid/chrome.zip' });
      res.end();
      return;
    }
    if (mode === 'redirect-http') {
      res.writeHead(302, { Location: 'http://registry.npmmirror.com/chrome.zip' });
      res.end();
      return;
    }
    if (mode === 'redirect-private-ip') {
      res.writeHead(302, { Location: 'https://169.254.169.254/latest/meta-data/' });
      res.end();
      return;
    }
    if (mode === 'drop-stream') {
      res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Length': '1048576' });
      res.write(Buffer.alloc(1024, 0x41));
      setTimeout(() => req.socket.destroy(), 50);
      return;
    }
    if (mode === 'slow-stream') {
      const total = 2 * 1024 * 1024;
      res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Length': String(total) });
      let sent = 0;
      const chunk = Buffer.alloc(8192, 0x42);
      openSlowSockets.add(req.socket);
      const timer = setInterval(() => {
        if (res.writableEnded || req.socket.destroyed) {
          clearInterval(timer);
          return;
        }
        res.write(chunk);
        sent += chunk.length;
        if (sent >= total) {
          clearInterval(timer);
          res.end();
        }
      }, state.slowChunkDelayMs);
      req.socket.on('close', () => {
        clearInterval(timer);
        openSlowSockets.delete(req.socket);
      });
      return;
    }

    // ok-bytes
    const buf = Buffer.isBuffer(state.payload) ? state.payload : Buffer.from(String(state.payload));
    res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Length': String(buf.length) });
    res.end(buf);
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });

  return {
    port,
    caCertPath: ca.caCertPath,
    state,
    requests,
    clearRequests() { requests.length = 0; },
    async close() {
      for (const s of openSlowSockets) {
        try { s.destroy(); } catch { /* ignore */ }
      }
      openSlowSockets.clear();
      await new Promise((resolve) => server.close(() => resolve()));
      releasePort(port);
    },
  };
}

/** 离线可控本地 HTTP CONNECT 代理桩（仅把 CONNECT 请求导向本地 HTTPS 下载桩，用于检验 1 次安全代理回退） */
export async function createLocalProxyStub(httpsStubPort) {
  const port = await findFreePort();
  const connects = [];
  const sockets = new Set();

  const server = http.createServer((_req, res) => {
    res.writeHead(405);
    res.end('CONNECT only');
  });

  server.on('connect', (req, clientSocket, head) => {
    connects.push({ target: req.url, at: Date.now() });
    sockets.add(clientSocket);
    const upstream = net.connect(httpsStubPort, '127.0.0.1', () => {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head && head.length) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    sockets.add(upstream);
    upstream.on('error', () => { try { clientSocket.destroy(); } catch { /* ignore */ } });
    clientSocket.on('error', () => { try { upstream.destroy(); } catch { /* ignore */ } });
    clientSocket.on('close', () => { sockets.delete(clientSocket); sockets.delete(upstream); });
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });

  return {
    port,
    proxyUrl: `http://127.0.0.1:${port}`,
    connects,
    clearConnects() { connects.length = 0; },
    async close() {
      for (const s of sockets) {
        try { s.destroy(); } catch { /* ignore */ }
      }
      sockets.clear();
      await new Promise((resolve) => server.close(() => resolve()));
      releasePort(port);
    },
  };
}

/** 通过 node:http 发原始请求（完整支持自定义 Host / Origin / Sec-Fetch-Site / 同名重复头 / 非回环 IP） */
export function httpRaw(port, {
  target = '127.0.0.1',
  method = 'GET',
  path: reqPath = '/',
  body,
  headers = {},
  timeoutMs = 25_000,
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
      const err = new Error(`httpRaw 超时 (${timeoutMs}ms): ${method} ${reqPath}`);
      req.destroy(err);
      reject(err);
    }, timeoutMs);
    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    if (payload !== null) req.write(payload);
    req.end();
  });
}

/** 打开 SSE 事件流并支持按帧读取或保持并发连接 */
export function openSse(port, { path: reqPath, headers = {}, timeoutMs = 10_000 } = {}) {
  assertSafePort(port, 'openSse 目标端口', { requireRange: true });
  return new Promise((resolve, reject) => {
    let settled = false;
    const req = http.request({
      host: '127.0.0.1',
      port,
      agent: false,
      method: 'GET',
      path: reqPath,
      headers: { Accept: 'text/event-stream', ...headers },
    }, (res) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);

      const events = [];
      const waiters = [];
      let rawBuf = '';
      let ended = false;

      const pushEvent = (evt) => {
        events.push(evt);
        for (let i = waiters.length - 1; i >= 0; i -= 1) {
          const w = waiters[i];
          if (!w.pred || w.pred(evt)) {
            waiters.splice(i, 1);
            clearTimeout(w.timer);
            w.resolve(evt);
          }
        }
      };

      res.on('data', (chunk) => {
        rawBuf += chunk.toString('utf8');
        let sep;
        while ((sep = rawBuf.indexOf('\n\n')) >= 0) {
          const frame = rawBuf.slice(0, sep);
          rawBuf = rawBuf.slice(sep + 2);
          if (!frame.trim() || frame.trim().startsWith(':')) continue;
          let eventName = 'message';
          const dataLines = [];
          for (const line of frame.split(/\r?\n/)) {
            if (line.startsWith('event:')) eventName = line.slice(6).trim();
            else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
          }
          const dataStr = dataLines.join('\n');
          let json = null;
          try { json = JSON.parse(dataStr); } catch { /* ignore */ }
          pushEvent({ event: eventName, data: dataStr, json });
        }
      });

      res.on('end', () => {
        ended = true;
        for (const w of waiters.splice(0)) {
          clearTimeout(w.timer);
          w.reject(new Error('SSE stream ended before matching event'));
        }
      });

      const handle = {
        status: res.statusCode,
        headers: res.headers,
        events,
        isEnded: () => ended,
        async readBodyText() {
          if (!ended) {
            await new Promise((r) => res.once('end', r));
          }
          return rawBuf;
        },
        nextEvent(pred = null, waitMs = 6_000) {
          const existing = events.find((e) => !pred || pred(e));
          if (existing) return Promise.resolve(existing);
          return new Promise((resEv, rejEv) => {
            const w = {
              pred,
              resolve: resEv,
              reject: rejEv,
              timer: setTimeout(() => {
                const idx = waiters.indexOf(w);
                if (idx >= 0) waiters.splice(idx, 1);
                rejEv(new Error(`等待 SSE 事件超时 (${waitMs}ms)`));
              }, waitMs),
            };
            waiters.push(w);
          });
        },
        close() {
          try { req.destroy(); } catch { /* ignore */ }
          try { res.destroy(); } catch { /* ignore */ }
        },
      };
      resolve(handle);
    });

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      req.destroy(new Error(`openSse 连接超时 (${timeoutMs}ms)`));
      reject(new Error(`openSse 连接超时 (${timeoutMs}ms)`));
    }, timeoutMs);

    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    req.end();
  });
}

/** 通过公开 /ws 握手获取桌面宿主下发的 cu:grant-token（纯黑盒，绝不导入内部模块） */
export function getGrantTokenViaWs(port, { waitMs = 4_000 } = {}) {
  assertSafePort(port, 'getGrantTokenViaWs 端口', { requireRange: true });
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

/**
 * 启动完全隔离的真实 server/index.js 子进程（端口严格 6711–6739）。
 */
export async function startIsolatedServer({
  tag = 'srv',
  host = '127.0.0.1',
  tauri = false,
  existingRunDir = null,
  hideSystemBrowsers = false,
  breakChromeCodeSignature = false,
  useSandbox = false,
  enableNetPreload = false,
  httpsStubPort = 0,
  caCertPath = '',
  computerUseEnabled = false,
  extraEnv = {},
} = {}) {
  const ownsDir = !existingRunDir;
  const runDir = existingRunDir || makeRunDir(tag);
  const home = path.join(runDir, 'home');
  const tmpDir = path.join(runDir, 'tmp');
  const fakebin = path.join(runDir, 'fakebin');
  const guiDir = path.join(home, '.claude-gui');
  const cuRuntimeDir = path.join(guiDir, 'cu-runtime');

  fs.mkdirSync(cuRuntimeDir, { recursive: true });
  fs.mkdirSync(fakebin, { recursive: true });

  // 强制安全隔离兜底断言：隔离 HOME 严禁与宿主机真实 HOME 重合
  const realIsolatedHome = fs.realpathSync(home);
  const realHostHome = HOST_HOME && fs.existsSync(HOST_HOME) ? fs.realpathSync(HOST_HOME) : HOST_HOME;
  assert.notEqual(realIsolatedHome, realHostHome, '隔离测试 HOME 严禁等于宿主机真实 HOME');

  // 预置 prefs.json 含 onboardingCompleted: true 跳过首启向导
  const prefsPath = path.join(guiDir, 'prefs.json');
  if (!fs.existsSync(prefsPath)) {
    let ver = '0.0.0';
    try { ver = JSON.parse(fs.readFileSync(path.join(WORKTREE, 'package.json'), 'utf8')).version || ver; } catch { /* ignore */ }
    fs.writeFileSync(prefsPath, `${JSON.stringify({ onboardingCompleted: true, releaseNotesSeen: ver }, null, 2)}\n`);
  }
  const permFlag = path.join(guiDir, 'permission-guide-shown.flag');
  if (!fs.existsSync(permFlag)) {
    fs.writeFileSync(permFlag, `${new Date().toISOString()}\n`);
  }

  // 预置网络配置：回环模式固定 127.0.0.1；0.0.0.0 局域网测试模式写入临时密码哈希以便正常绑定
  const netCfgPath = path.join(guiDir, 'network.json');
  let lanPassword = null;
  if (!fs.existsSync(netCfgPath)) {
    if (host === '0.0.0.0') {
      lanPassword = 'R331b!LanTest#2026';
      const salt = crypto.randomBytes(16).toString('hex');
      const hash = crypto.scryptSync(lanPassword, salt, 64).toString('hex');
      fs.writeFileSync(netCfgPath, `${JSON.stringify({
        host: '0.0.0.0',
        passwordHash: { salt, hash },
        defaultPassword: false,
        passwordStrong: true,
      }, null, 2)}\n`, { mode: 0o600 });
    } else {
      fs.writeFileSync(netCfgPath, `${JSON.stringify({ host: '127.0.0.1' })}\n`, { mode: 0o600 });
    }
  }

  // 预置假 claude CLI + 假 cua-driver + cu-runtime/state.json
  installFakeClaudeCli(fakebin);
  const fakeCuaDriver = installFakeCuaDriver(runDir);
  const cuStatePath = path.join(cuRuntimeDir, 'state.json');
  if (!fs.existsSync(cuStatePath)) {
    fs.writeFileSync(cuStatePath, JSON.stringify({
      enabled: Boolean(computerUseEnabled),
      thirdPartyLoad: true,
      migratedFrom: null,
    }, null, 2));
  }

  const rulesFile = path.join(runDir, 'net-rules.json');
  const netLogFile = path.join(runDir, 'net-events.jsonl');
  if (!fs.existsSync(rulesFile)) fs.writeFileSync(rulesFile, JSON.stringify({ offlineAllUnknown: true }));
  if (!fs.existsSync(netLogFile)) fs.writeFileSync(netLogFile, '');

  const port = assertSafePort(await findFreePort(host === '0.0.0.0' ? '0.0.0.0' : '127.0.0.1'), 'server port');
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
    PATH: `${fakebin}:${env.PATH || '/usr/bin:/bin'}`,
    PORT: String(port),
    HOST: host,
    OPENAI_PROXY_PORT: String(oaProxyPort),
    ANTHROPIC_PROXY_PORT: String(anProxyPort),
    CGUI_GEMINI_PROXY_PORT: String(gmProxyPort),
    CGUI_DISABLE_FILE_WATCHER: '1',
    CGUI_OPEN_BROWSER: '0',
    DISABLE_AUTOUPDATER: '1',
    CCGUI_CUA_DRIVER: fakeCuaDriver,
    NO_PROXY: '127.0.0.1,localhost,::1',
    no_proxy: '127.0.0.1,localhost,::1',
    ...(tauri ? { CGUI_TAURI: '1' } : {}),
    ...(enableNetPreload ? {
      R331B_HTTPS_STUB_PORT: String(httpsStubPort || 0),
      R331B_RULES_FILE: rulesFile,
      R331B_NET_LOG_FILE: netLogFile,
    } : {}),
    ...(caCertPath ? { NODE_EXTRA_CA_CERTS: caCertPath } : {}),
    ...extraEnv,
  });

  const nodeArgs = ['--import', CU_PRELOAD_URL];
  if (enableNetPreload) {
    nodeArgs.push('--import', NET_PRELOAD_URL);
  }
  nodeArgs.push(SERVER_ENTRY);

  const sbProfile = maybeCreateSandboxProfile(runDir, { hideSystemBrowsers, breakChromeCodeSignature, useSandbox });
  const cmd = sbProfile ? '/usr/bin/sandbox-exec' : process.execPath;
  const spawnArgs = sbProfile ? ['-f', sbProfile, process.execPath, ...nodeArgs] : nodeArgs;

  const child = spawn(cmd, spawnArgs, {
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
    } catch { /* wait */ }
    await sleep(150);
  }
  if (!ready) {
    let tail = '';
    try { tail = fs.readFileSync(logPath, 'utf8').slice(-2000); } catch { /* ignore */ }
    try { child.kill('SIGKILL'); } catch { /* ignore */ }
    removePid(child.pid);
    try { fs.closeSync(logFd); } catch { /* ignore */ }
    releasePort(port);
    releasePort(oaProxyPort);
    releasePort(anProxyPort);
    releasePort(gmProxyPort);
    if (ownsDir) rmDirSafe(runDir);
    throw new Error(`隔离后端启动失败 (:${port}): ${tail}`);
  }

  return {
    runDir,
    home,
    tmpDir,
    workDir: path.join(home, 'work'),
    guiDir,
    cuRuntimeDir,
    port,
    host,
    lanPassword,
    baseURL,
    logPath,
    pid: child.pid,
    rulesFile,
    netLogFile,
    setNetRules(next) {
      fs.writeFileSync(rulesFile, JSON.stringify(next || {}, null, 2));
    },
    readNetEvents() {
      try {
        return fs.readFileSync(netLogFile, 'utf8')
          .split('\n')
          .filter(Boolean)
          .map((l) => { try { return JSON.parse(l); } catch { return null; } })
          .filter(Boolean);
      } catch { return []; }
    },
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
      // 原生桌面宿主模式（CGUI_TAURI=1）下 /ws 受窗口凭证门保护，回退读取本隔离实例写入的外部凭证文件
      const tokPath = path.join(cuRuntimeDir, 'panel-token');
      try {
        const raw = fs.readFileSync(tokPath, 'utf8').trim();
        if (raw.length >= 32) return raw;
      } catch { /* ignore */ }
      return null;
    },
    readLogs() {
      try { return fs.readFileSync(logPath, 'utf8'); } catch { return ''; }
    },
    async stop({ cleanupDir = ownsDir } = {}) {
      // 尽量通过公开接口优雅关闭可能运行中的专属工作浏览器
      try { await httpRaw(port, { method: 'POST', path: '/api/managed-browser/close', body: {}, headers: { 'Content-Type': 'application/json' }, timeoutMs: 5000 }); } catch { /* ignore */ }

      if (child.exitCode === null) {
        const kids = spawnSync('pgrep', ['-P', String(child.pid)], { encoding: 'utf8' });
        for (const c of String(kids.stdout || '').split('\n').filter(Boolean)) {
          try { process.kill(Number(c), 'SIGTERM'); } catch { /* ignore */ }
        }
        try { child.kill('SIGTERM'); } catch { /* ignore */ }
        const end = Date.now() + 4_500;
        while (child.exitCode === null && Date.now() < end) await sleep(80);
        if (child.exitCode === null) {
          for (const c of String(kids.stdout || '').split('\n').filter(Boolean)) {
            try { process.kill(Number(c), 'SIGKILL'); } catch { /* ignore */ }
          }
          try { child.kill('SIGKILL'); } catch { /* ignore */ }
        }
      }
      removePid(child.pid);
      try { fs.closeSync(logFd); } catch { /* ignore */ }
      releasePort(port);
      releasePort(oaProxyPort);
      releasePort(anProxyPort);
      releasePort(gmProxyPort);
      if (cleanupDir) rmDirSafe(runDir);
    },
  };
}

/** 轮询 GET /api/managed-browser/runtime/progress 直至达到终态或匹配条件 */
export async function pollRuntimeProgress(srv, pred, { timeoutMs = 15_000, intervalMs = 150, headers = {} } = {}) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    last = await srv.api('GET', '/api/managed-browser/runtime/progress', undefined, headers);
    if (last.status === 200 && last.json && pred(last.json)) return last;
    await sleep(intervalMs);
  }
  return last;
}

/** 辅助断言：检查字符串中不包含控制字符、零宽字符、BiDi 覆写或行/段分隔符 */
export function assertCleanDisplayText(str, label = 'displayText') {
  assert.equal(typeof str, 'string', `${label}: 应为字符串`);
  assert.equal(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff\u2028\u2029]/.test(str), false, `${label}: 不得残留控制/零宽/BiDi 字符，实际 ${JSON.stringify(str)}`);
}
