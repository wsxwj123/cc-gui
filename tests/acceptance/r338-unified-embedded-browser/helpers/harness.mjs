// r338-unified-embedded-browser 纯黑盒验收核心脚手架（零内部模块导入，不 mock 内部层）
// 隔离纪律：
//   1. 独占端口段 6741–6769，硬拒受保护端口 {6677, 6689, 6710, 8788, 8789, 8790, 8798, 8799}
//   2. 使用 mkdtempSync 隔离临时 HOME / USERPROFILE / TMPDIR，绝不读写宿主机真实 ~/.claude、~/.claude-gui 或本机 Chrome/Edge 用户数据
//   3. 所有子进程均记录 PID，仅按记录 PID 精准回收，禁止按端口或进程名批量杀
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import WebSocket from 'ws';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const SUITE_DIR = path.resolve(__dirname, '..');
export const WORKTREE = path.resolve(__dirname, '..', '..', '..', '..');
export const SERVER_ENTRY = path.join(WORKTREE, 'server', 'index.js');
export const CU_PRELOAD_URL = pathToFileURL(path.join(WORKTREE, 'tests', 'unit', 'q8-helpers', 'cu-preload.mjs')).href;

export const PROTECTED_PORTS = new Set([6677, 6689, 6710, 8788, 8789, 8790, 8798, 8799]);
export const PORT_MIN = 6741;
export const PORT_MAX = 6769;

export const TMP_BASE = fs.existsSync('/private/var/tmp')
  ? '/private/var/tmp'
  : fs.realpathSync(os.tmpdir());

export const HOST_HOME = process.env.R338_HOST_HOME || os.homedir();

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
  const pf = process.env.R338_PIDFILE;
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
  const kids = spawnSync('pgrep', ['-P', String(pid)], { encoding: 'utf8' });
  const childPids = String(kids.stdout || '').split('\n').map((s) => Number(s.trim())).filter((n) => n > 1);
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

export function makeRunDir(tag = 'run', { homeSubdir = 'home' } = {}) {
  const rootEnv = process.env.R338_RUN_ROOT;
  const parent = (rootEnv && fs.existsSync(rootEnv)) ? rootEnv : TMP_BASE;
  const dir = fs.mkdtempSync(path.join(parent, `cgui-r338-${process.pid}-${tag}-`));
  const real = fs.realpathSync(dir);
  const home = path.join(real, homeSubdir);
  fs.mkdirSync(path.join(home, '.claude', 'projects'), { recursive: true });
  fs.mkdirSync(path.join(home, '.claude-gui', 'cu-runtime'), { recursive: true });
  fs.mkdirSync(path.join(home, 'work'), { recursive: true });
  fs.mkdirSync(path.join(real, 'tmp'), { recursive: true });
  fs.mkdirSync(path.join(real, 'fakebin'), { recursive: true });
  return { runDir: real, home };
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

export function assertErrorJson(res, status, code, label = 'error') {
  assert.equal(res.status, status, `${label}: 期望 HTTP ${status}，实际 ${res.status} (${String(res.text || '').slice(0, 200)})`);
  assertNoStoreJson(res, label);
  assert.equal(res.json?.ok, false, `${label}: ok 必须为 false`);
  if (code) {
    assert.equal(res.json?.code, code, `${label}: 期望 code=${code}，实际 ${res.json?.code} (${res.json?.error || ''})`);
  }
  assert.equal(typeof res.json?.error, 'string', `${label}: error 应为非空字符串`);
  assert.ok(res.json.error.length > 0, `${label}: error 不能为空`);
}

/** 查找宿主机系统 Chrome / Edge / Chromium 可执行文件（用于黑盒构造真实残留锁/孤儿进程） */
export function findSystemChromeBinary() {
  const candidates = process.platform === 'darwin'
    ? [
        '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
        '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
        '/Applications/Chromium.app/Contents/MacOS/Chromium',
      ]
    : [
        '/usr/bin/google-chrome',
        '/usr/bin/google-chrome-stable',
        '/usr/bin/chromium',
        '/usr/bin/chromium-browser',
        '/usr/bin/microsoft-edge',
      ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

/** 构造隔离的真实残留 Chrome 进程（严格绑定到测试专属 userDataDir 并记录 PID 清理） */
export async function spawnResidualChrome({
  userDataDir,
  headless = true,
  withDebugPort = false,
  initialUrl = 'about:blank',
  tag = 'residual-chrome',
} = {}) {
  const bin = findSystemChromeBinary();
  assert.ok(bin, '宿主机缺少系统 Chrome/Edge/Chromium 可执行文件，无法构造真实残留进程测试');
  fs.mkdirSync(userDataDir, { recursive: true });

  const args = [
    `--user-data-dir=${userDataDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-sync',
    '--disable-gpu',
    '--use-mock-keychain',
    '--password-store=basic',
  ];
  if (headless) {
    args.push('--headless=new');
  } else {
    args.push('--window-size=900,680', '--window-position=20000,20000');
  }
  if (withDebugPort) {
    args.push('--remote-debugging-port=0', '--remote-debugging-address=127.0.0.1');
  }
  args.push(initialUrl);

  const child = spawn(bin, args, {
    detached: true,
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  recordPid(tag, child.pid);

  let stderrBuf = '';
  child.stderr.on('data', (d) => {
    if (stderrBuf.length < 8192) stderrBuf += d.toString('utf8');
  });

  const lockPath = path.join(userDataDir, 'SingletonLock');
  const portFilePath = path.join(userDataDir, 'DevToolsActivePort');
  const deadline = Date.now() + 15_000;
  let debugPort = null;
  let wsBrowserPath = null;

  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`残留 Chrome 提前退出 (code=${child.exitCode}): ${stderrBuf.slice(-400)}`);
    }
    const hasLock = fs.existsSync(lockPath) || (() => {
      try { fs.lstatSync(lockPath); return true; } catch { return false; }
    })();
    if (withDebugPort) {
      if (fs.existsSync(portFilePath)) {
        const lines = fs.readFileSync(portFilePath, 'utf8').trim().split(/\r?\n/);
        const p = Number(lines[0]);
        if (Number.isInteger(p) && p > 0 && hasLock) {
          debugPort = p;
          wsBrowserPath = lines[1] || '';
          break;
        }
      }
    } else if (hasLock) {
      await sleep(300);
      break;
    }
    await sleep(100);
  }

  if (withDebugPort) {
    assert.ok(debugPort && debugPort > 0, `等待残留 Chrome DevToolsActivePort 超时: ${stderrBuf.slice(-400)}`);
  }

  return {
    pid: child.pid,
    child,
    userDataDir,
    debugPort,
    wsBrowserPath,
    async kill() {
      await killPidTree(child.pid);
    },
  };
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

/** 通过 node:http 发原始请求（支持自定义 Host / Origin / Sec-Fetch-Site / 数组重复头 / 非回环 IP） */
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

/** 原始 TCP HTTP Upgrade 请求：精确捕获 WS 握手阶段的 HTTP 400/403/404/429 或 101 状态码 */
export function rawWsUpgrade(port, {
  rawRequestTarget = '/ws/managed-browser',
  hostHeader = null,
  headers = {},
  timeoutMs = 6_000,
} = {}) {
  assertSafePort(port, 'rawWsUpgrade 端口', { requireRange: true });
  return new Promise((resolve, reject) => {
    const key = crypto.randomBytes(16).toString('base64');
    const hdrLines = [
      `GET ${rawRequestTarget} HTTP/1.1`,
      `Host: ${hostHeader ?? `127.0.0.1:${port}`}`,
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Key: ${key}`,
      'Sec-WebSocket-Version: 13',
    ];
    for (const [k, v] of Object.entries(headers)) {
      if (v === undefined || v === null) continue;
      if (Array.isArray(v)) {
        for (const item of v) hdrLines.push(`${k}: ${item}`);
      } else {
        hdrLines.push(`${k}: ${v}`);
      }
    }
    const raw = `${hdrLines.join('\r\n')}\r\n\r\n`;

    let settled = false;
    let buf = '';
    const sock = net.connect(port, '127.0.0.1', () => {
      sock.write(raw);
    });
    const finish = (res) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(res);
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { sock.destroy(); } catch { /* ignore */ }
      reject(new Error(`rawWsUpgrade 超时: ${rawRequestTarget}`));
    }, timeoutMs);

    sock.on('data', (chunk) => {
      buf += chunk.toString('latin1');
      const idx = buf.indexOf('\r\n\r\n');
      if (idx >= 0) {
        const head = buf.slice(0, idx);
        const firstLine = head.split('\r\n')[0] || '';
        const m = firstLine.match(/^HTTP\/\d\.\d\s+(\d{3})/);
        const status = m ? Number(m[1]) : 0;
        finish({
          status,
          head,
          socket: sock,
          close() {
            try { sock.destroy(); } catch { /* ignore */ }
          },
        });
      }
    });
    sock.on('end', () => {
      if (!settled) {
        const firstLine = buf.split('\r\n')[0] || '';
        const m = firstLine.match(/^HTTP\/\d\.\d\s+(\d{3})/);
        finish({ status: m ? Number(m[1]) : 0, head: buf, socket: sock, close() {} });
      }
    });
    sock.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
  });
}

/** 解析 24 字节 CGBF 实时画面二进制帧头（§3.3 A） */
export function parseCgbfFrame(rawBuf) {
  const buf = Buffer.isBuffer(rawBuf) ? rawBuf : Buffer.from(rawBuf);
  assert.ok(buf.length > 26, `CGBF 帧长度过短: ${buf.length}`);
  assert.ok(buf.length <= 2 * 1024 * 1024, `CGBF 单帧超过 2 MiB: ${buf.length}`);
  const magic = buf.subarray(0, 4).toString('ascii');
  assert.equal(magic, 'CGBF', `CGBF 魔数错误: ${JSON.stringify(magic)}`);
  const seq = buf.readUInt32LE(4);
  const deviceWidth = buf.readUInt16LE(8);
  const deviceHeight = buf.readUInt16LE(10);
  const scrollOffsetX = buf.readFloatLE(12);
  const scrollOffsetY = buf.readFloatLE(16);
  const pageScaleFactor = buf.readFloatLE(20);
  const jpeg = buf.subarray(24);
  assert.equal(jpeg[0], 0xff, `JPEG 首字节须为 0xFF，实际 0x${jpeg[0]?.toString(16)}`);
  assert.equal(jpeg[1], 0xd8, `JPEG 次字节须为 0xD8，实际 0x${jpeg[1]?.toString(16)}`);
  return {
    magic,
    seq,
    deviceWidth,
    deviceHeight,
    scrollOffsetX,
    scrollOffsetY,
    pageScaleFactor,
    jpeg,
    byteLength: buf.length,
  };
}

/** 连接实时互动画布 WebSocket（/ws/managed-browser），支持事件/帧队列与关闭码捕获 */
export function connectCanvasWs(port, {
  wsPath = '/ws/managed-browser',
  origin = undefined,
  headers = {},
  timeoutMs = 10_000,
} = {}) {
  assertSafePort(port, 'connectCanvasWs 端口', { requireRange: true });
  return new Promise((resolve, reject) => {
    const wsHeaders = { ...headers };
    if (origin !== undefined && origin !== null) {
      wsHeaders.Origin = origin;
    }
    const ws = new WebSocket(`ws://127.0.0.1:${port}${wsPath}`, {
      headers: wsHeaders,
      perMessageDeflate: false,
    });

    const jsonMessages = [];
    const binaryFrames = [];
    const jsonWaiters = [];
    const frameWaiters = [];
    let closedInfo = null;
    const closeWaiters = [];
    let opened = false;
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { ws.terminate(); } catch { /* ignore */ }
      reject(new Error(`connectCanvasWs 打开超时 (${timeoutMs}ms): ${wsPath}`));
    }, timeoutMs);

    const resolveWaiters = (waiters, item) => {
      for (let i = waiters.length - 1; i >= 0; i -= 1) {
        const w = waiters[i];
        if (!w.pred || w.pred(item)) {
          waiters.splice(i, 1);
          clearTimeout(w.timer);
          w.resolve(item);
        }
      }
    };

    ws.on('message', (data, isBinary) => {
      if (isBinary) {
        const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
        binaryFrames.push(buf);
        resolveWaiters(frameWaiters, buf);
      } else {
        let msg = null;
        try { msg = JSON.parse(String(data)); } catch { msg = { _raw: String(data) }; }
        jsonMessages.push(msg);
        resolveWaiters(jsonWaiters, msg);
      }
    });

    ws.on('close', (code, reasonBuf) => {
      closedInfo = { code, reason: String(reasonBuf || '') };
      for (const w of closeWaiters.splice(0)) {
        clearTimeout(w.timer);
        w.resolve(closedInfo);
      }
      for (const w of jsonWaiters.splice(0)) {
        clearTimeout(w.timer);
        w.reject(new Error(`WS 已关闭 (code=${code})，未收到预期 JSON 消息`));
      }
      for (const w of frameWaiters.splice(0)) {
        clearTimeout(w.timer);
        w.reject(new Error(`WS 已关闭 (code=${code})，未收到预期二进制帧`));
      }
    });

    ws.on('unexpected-response', (_req, res) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        resolve({
          upgraded: false,
          httpStatus: res.statusCode,
          httpBody: Buffer.concat(chunks).toString('utf8'),
          close() {},
        });
      });
    });

    ws.on('error', (err) => {
      if (!opened && !settled) {
        settled = true;
        clearTimeout(timer);
        reject(err);
      }
    });

    ws.on('open', () => {
      opened = true;
      if (settled) return;
      settled = true;
      clearTimeout(timer);

      let jsonCursor = 0;
      let frameCursor = 0;

      const handle = {
        upgraded: true,
        ws,
        jsonMessages,
        binaryFrames,
        get closed() { return closedInfo; },
        sendJson(obj) {
          ws.send(JSON.stringify(obj));
        },
        sendBinary(buf) {
          ws.send(buf, { binary: true });
        },
        nextJson(pred = null, waitMs = 10_000) {
          while (jsonCursor < jsonMessages.length) {
            const item = jsonMessages[jsonCursor++];
            if (!pred || pred(item)) return Promise.resolve(item);
          }
          if (closedInfo) {
            return Promise.reject(new Error(`WS 已关闭 (code=${closedInfo.code})`));
          }
          return new Promise((resMsg, rejMsg) => {
            const w = {
              pred: (item) => {
                jsonCursor = jsonMessages.length;
                return !pred || pred(item);
              },
              resolve: resMsg,
              reject: rejMsg,
              timer: setTimeout(() => {
                const idx = jsonWaiters.indexOf(w);
                if (idx >= 0) jsonWaiters.splice(idx, 1);
                rejMsg(new Error(`等待 WS JSON 消息超时 (${waitMs}ms)，已收到: ${JSON.stringify(jsonMessages.slice(-4))}`));
              }, waitMs),
            };
            jsonWaiters.push(w);
          });
        },
        nextFrame(pred = null, waitMs = 12_000) {
          while (frameCursor < binaryFrames.length) {
            const item = binaryFrames[frameCursor++];
            if (!pred || pred(item)) return Promise.resolve(item);
          }
          if (closedInfo) {
            return Promise.reject(new Error(`WS 已关闭 (code=${closedInfo.code})`));
          }
          return new Promise((resF, rejF) => {
            const w = {
              pred: (item) => {
                frameCursor = binaryFrames.length;
                return !pred || pred(item);
              },
              resolve: resF,
              reject: rejF,
              timer: setTimeout(() => {
                const idx = frameWaiters.indexOf(w);
                if (idx >= 0) frameWaiters.splice(idx, 1);
                rejF(new Error(`等待 WS 二进制帧超时 (${waitMs}ms)，已收帧数=${binaryFrames.length}`));
              }, waitMs),
            };
            frameWaiters.push(w);
          });
        },
        waitClose(waitMs = 10_000) {
          if (closedInfo) return Promise.resolve(closedInfo);
          return new Promise((resC, rejC) => {
            const w = {
              resolve: resC,
              timer: setTimeout(() => {
                const idx = closeWaiters.indexOf(w);
                if (idx >= 0) closeWaiters.splice(idx, 1);
                rejC(new Error(`等待 WS 关闭超时 (${waitMs}ms)`));
              }, waitMs),
            };
            closeWaiters.push(w);
          });
        },
        close() {
          try { ws.close(); } catch { /* ignore */ }
        },
        terminate() {
          try { ws.terminate(); } catch { /* ignore */ }
        },
      };
      resolve(handle);
    });
  });
}

/** 经公开 /ws 获取原生桌面宿主 cu:grant-token */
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

/** 启动完全隔离的真实 server/index.js 子进程（端口严格 6741–6769） */
export async function startIsolatedServer({
  tag = 'srv',
  host = '127.0.0.1',
  tauri = false,
  homeSubdir = 'home',
  extraEnv = {},
} = {}) {
  const { runDir, home } = makeRunDir(tag, { homeSubdir });
  const tmpDir = path.join(runDir, 'tmp');
  const fakebin = path.join(runDir, 'fakebin');
  const guiDir = path.join(home, '.claude-gui');
  const cuRuntimeDir = path.join(guiDir, 'cu-runtime');

  fs.mkdirSync(cuRuntimeDir, { recursive: true });
  fs.mkdirSync(fakebin, { recursive: true });

  // 安全隔离强断言：隔离 HOME 严禁等于宿主机真实 HOME
  const realIsolatedHome = fs.realpathSync(home);
  const realHostHome = HOST_HOME && fs.existsSync(HOST_HOME) ? fs.realpathSync(HOST_HOME) : HOST_HOME;
  assert.notEqual(realIsolatedHome, realHostHome, '隔离测试 HOME 严禁等于宿主机真实 HOME');

  // 预置网络配置
  const netCfgPath = path.join(guiDir, 'network.json');
  let lanPassword = null;
  if (host === '0.0.0.0') {
    lanPassword = 'R338!LanTest#2026';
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

  installFakeClaudeCli(fakebin);
  const permFlag = path.join(guiDir, 'permission-guide-shown.flag');
  fs.writeFileSync(permFlag, `${new Date().toISOString()}\n`);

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
    NO_PROXY: '127.0.0.1,localhost,::1',
    no_proxy: '127.0.0.1,localhost,::1',
    ...(tauri ? { CGUI_TAURI: '1' } : {}),
    ...extraEnv,
  });

  const child = spawn(process.execPath, ['--import', CU_PRELOAD_URL, SERVER_ENTRY], {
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
    await killPidTree(child.pid, 1500);
    try { fs.closeSync(logFd); } catch { /* ignore */ }
    releasePort(port);
    releasePort(oaProxyPort);
    releasePort(anProxyPort);
    releasePort(gmProxyPort);
    rmDirSafe(runDir);
    throw new Error(`隔离后端启动失败 (:${port}): ${tail}`);
  }

  // 经公开接口关闭首启向导
  await httpRaw(port, {
    method: 'POST',
    path: '/api/onboarding/dismiss',
    body: {},
    headers: { 'Content-Type': 'application/json' },
  }).catch(() => {});

  return {
    runDir,
    home,
    tmpDir,
    workDir: path.join(home, 'work'),
    guiDir,
    cuRuntimeDir,
    profilesRoot: path.join(guiDir, 'browser-profiles'),
    port,
    oaProxyPort,
    anProxyPort,
    gmProxyPort,
    host,
    lanPassword,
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
}
