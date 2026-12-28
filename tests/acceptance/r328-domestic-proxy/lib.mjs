// r328-domestic-proxy 黑盒验收公共脚手架（零内部模块导入，不 mock 内部层）。
// 职责：
// 1. 严格在 6771–6799 区间动态探测空闲端口，硬拒 6677 / 6689 / 6710 / 8788 / 8789 / 8798 / 8799
// 2. 使用独立临时目录 /private/var/tmp/cgui-r328-*，退出时仅按记录 PID 清理子进程
// 3. 提供假上游 HTTP 服务（支持 OpenAI/Ollama/Anthropic/redirect）、隔离 server/index.js 与代理入口封装
// 4. 提供真实 HTTP/SSE 解析与脱敏/错误契约断言工具
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const SUITE_DIR = __dirname;
export const WORKTREE = path.resolve(__dirname, '..', '..', '..');
export const SERVER_ENTRY = path.join(WORKTREE, 'server', 'index.js');

export const PROTECTED_PORTS = new Set([6677, 6689, 6710, 8788, 8789, 8798, 8799]);
export const PORT_MIN = 6771;
export const PORT_MAX = 6799;
export const MODEL = 'r328-probe-model';
export const SSE_CT = 'text/event-stream; charset=utf-8';
export const CLIENT_DUMMY_KEY = 'client-r328-placeholder-key-xyz';

const allocatedPorts = new Set();
const activeChildPids = new Set();

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
export const uniq = (prefix = '') => `${prefix}${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;

process.on('exit', () => {
  for (const pid of activeChildPids) {
    try { process.kill(pid, 'SIGKILL'); } catch { /* 已退出 */ }
  }
});

/** 确保临时隔离目录位于 /private/var/tmp/cgui-r328-*（非 macOS 回退 os.tmpdir()） */
export function makeRunDir(tag = 'run') {
  const base = fs.existsSync('/private/var/tmp') ? '/private/var/tmp' : fs.realpathSync(os.tmpdir());
  const dir = fs.mkdtempSync(path.join(base, `cgui-r328-${tag}-`));
  fs.mkdirSync(path.join(dir, 'home', '.claude'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'home', '.claude-gui'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'tmp'), { recursive: true });
  return dir;
}

export function rmDirSafe(dir) {
  if (!dir) return;
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  } catch { /* 忽略偶发清理错误 */ }
}

export function scrubProxyEnv() {
  for (const k of [
    'http_proxy', 'https_proxy', 'HTTP_PROXY', 'HTTPS_PROXY',
    'ALL_PROXY', 'all_proxy', 'NODE_USE_ENV_PROXY', 'NODE_TLS_REJECT_UNAUTHORIZED',
  ]) {
    delete process.env[k];
  }
  process.env.NO_PROXY = '127.0.0.1,localhost,::1';
  process.env.no_proxy = '127.0.0.1,localhost,::1';
}

export function assertSafePort(port, label = 'port', { requireRange = true } = {}) {
  const n = Number(port);
  assert.ok(Number.isInteger(n) && n > 0 && n < 65536, `${label}: 端口应为合法正整数，实际 ${port}`);
  assert.ok(!PROTECTED_PORTS.has(n), `${label}: 严禁触碰受保护端口 ${n}`);
  if (requireRange) {
    assert.ok(n >= PORT_MIN && n <= PORT_MAX, `${label}: 隔离端口必须在 ${PORT_MIN}–${PORT_MAX} 区间内，实际 ${n}`);
  }
  return n;
}

export async function findFreePort() {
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
      s.listen(port, '127.0.0.1', () => s.close(() => resolve(true)));
    });
    if (ok) {
      allocatedPorts.add(port);
      return port;
    }
  }
  throw new Error(`端口段 ${PORT_MIN}–${PORT_MAX} 内无可用空闲端口`);
}

export function releasePort(port) {
  allocatedPorts.delete(Number(port));
}

function recordPid(name, pid) {
  activeChildPids.add(pid);
  const pf = process.env.R328_PIDFILE;
  if (pf) {
    try { fs.appendFileSync(pf, `${name} ${pid}\n`); } catch { /* 忽略 */ }
  }
}

function removePid(pid) {
  activeChildPids.delete(pid);
}

/** 构造 macOS sandbox-exec 策略文件，硬拒向受保护端口发起任何出站连接 */
function maybeCreateSandboxProfile(runDir) {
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
  const file = path.join(runDir, 'deny-protected-ports.sb');
  fs.writeFileSync(file, `${lines.join('\n')}\n`);
  return file;
}

/** 动态导入公开代理入口，并绑定 6771–6799 区间空闲端口 */
export async function loadIsolatedProxies() {
  scrubProxyEnv();
  const oaMod = await import(pathToFileURL(path.join(WORKTREE, 'server', 'services', 'openai-proxy.js')).href);
  const anMod = await import(pathToFileURL(path.join(WORKTREE, 'server', 'services', 'anthropic-proxy.js')).href);
  const oaPort = await findFreePort();
  const anPort = await findFreePort();
  const boundOa = assertSafePort(await oaMod.startOpenAIProxy(oaPort), '隔离 OpenAI 代理');
  const boundAn = assertSafePort(await anMod.startAnthropicProxy(anPort), '隔离 Anthropic 代理');
  return {
    oaMod,
    anMod,
    oaPort: boundOa,
    anPort: boundAn,
    async close() {
      await Promise.allSettled([
        Promise.resolve().then(() => oaMod.stopOpenAIProxy?.()),
        Promise.resolve().then(() => anMod.stopAnthropicProxy?.()),
      ]);
      releasePort(oaPort);
      releasePort(anPort);
    },
  };
}

/** 启动监听在 6771–6799 动态空闲端口的本地 HTTP 假上游 */
export async function startUpstream() {
  const port = await findFreePort();
  const requests = [];
  const sockets = new Set();
  const timers = new Set();
  let handler = (_req, res) => {
    res.writeHead(404, { 'content-type': 'text/plain', connection: 'close' });
    res.end('no handler');
  };

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      const body = Buffer.concat(chunks);
      let json = null;
      try { json = JSON.parse(body.toString('utf8')); } catch { /* 非 JSON */ }
      let resolveClosed;
      const closedPromise = new Promise((r) => { resolveClosed = r; });
      const rec = {
        url: req.url,
        method: req.method,
        headers: req.headers,
        body,
        json,
        at: performance.now(),
        closedAt: null,
        waitClosed(timeoutMs = 1500) {
          if (rec.closedAt !== null) return Promise.resolve(rec.closedAt);
          return Promise.race([closedPromise, sleep(timeoutMs).then(() => rec.closedAt)]);
        },
      };
      const markClosed = () => {
        if (rec.closedAt === null) {
          rec.closedAt = performance.now();
          resolveClosed(rec.closedAt);
        }
      };
      req.socket.once('close', markClosed);
      res.once('close', () => { if (!res.writableEnded) markClosed(); });
      requests.push(rec);
      try {
        await handler(req, res, rec);
      } catch {
        try { res.destroy(); } catch { /* 忽略 */ }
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
    trackTimer(t) { timers.add(t); return t; },
    clearTimers() {
      for (const t of timers) clearInterval(t);
      timers.clear();
    },
    set(fn) {
      this.clearTimers();
      handler = fn;
      requests.length = 0;
    },
    clear() { requests.length = 0; },
    closeAllSockets() {
      for (const s of sockets) {
        try { s.destroy(); } catch { /* 忽略 */ }
      }
    },
    async close() {
      this.clearTimers();
      this.closeAllSockets();
      sockets.clear();
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(() => resolve()));
      releasePort(port);
    },
  };
}

/** 启动完全隔离的真实 server/index.js 子进程（端口 6771–6799，可选复用同一 HOME 模拟重启） */
export async function startIsolatedServer({ tag = 'srv', existingRunDir = null, extraEnv = {} } = {}) {
  const ownsDir = !existingRunDir;
  const runDir = existingRunDir || makeRunDir(tag);
  const home = path.join(runDir, 'home');
  const tmpDir = path.join(runDir, 'tmp');
  const port = await findFreePort();
  const oaProxyPort = await findFreePort();
  const anProxyPort = await findFreePort();
  const logPath = path.join(runDir, `server-${port}.log`);
  const logFd = fs.openSync(logPath, 'a');

  const env = { ...process.env };
  for (const k of Object.keys(env)) {
    if (/^(anthropic_|claude_code_|claude_config_dir|http_proxy|https_proxy|all_proxy|no_proxy|node_use_env_proxy|cgui_|ccgui_|openai_api_key|openai_proxy_port|anthropic_proxy_port|host|port|tunnel_hostname)/i.test(k)) {
      delete env[k];
    }
  }
  Object.assign(env, {
    HOME: home,
    USERPROFILE: home,
    APPDATA: path.join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    TMPDIR: tmpDir,
    TEMP: tmpDir,
    TMP: tmpDir,
    PORT: String(port),
    HOST: '127.0.0.1',
    OPENAI_PROXY_PORT: String(oaProxyPort),
    ANTHROPIC_PROXY_PORT: String(anProxyPort),
    CGUI_DISABLE_FILE_WATCHER: '1',
    NO_PROXY: '127.0.0.1,localhost,::1',
    no_proxy: '127.0.0.1,localhost,::1',
    ...extraEnv,
  });

  const sbProfile = maybeCreateSandboxProfile(runDir);
  const cmd = sbProfile ? '/usr/bin/sandbox-exec' : process.execPath;
  const args = sbProfile ? ['-f', sbProfile, process.execPath, SERVER_ENTRY] : [SERVER_ENTRY];

  const child = spawn(cmd, args, {
    cwd: WORKTREE,
    env,
    stdio: ['ignore', logFd, logFd],
  });
  recordPid(`server-${port}`, child.pid);

  const baseURL = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 20_000;
  let ready = false;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) break;
    try {
      const res = await fetch(`${baseURL}/api/health`, { signal: AbortSignal.timeout(1000) });
      if (res.ok) { ready = true; break; }
    } catch { /* 继续等待 */ }
    await sleep(150);
  }
  if (!ready) {
    let tail = '';
    try { tail = fs.readFileSync(logPath, 'utf8').slice(-1200); } catch { /* 忽略 */ }
    try { child.kill('SIGKILL'); } catch { /* 忽略 */ }
    removePid(child.pid);
    try { fs.closeSync(logFd); } catch { /* 忽略 */ }
    releasePort(port);
    releasePort(oaProxyPort);
    releasePort(anProxyPort);
    if (ownsDir) rmDirSafe(runDir);
    throw new Error(`隔离后端启动失败 (:${port})：${tail}`);
  }

  return {
    runDir,
    home,
    tmpDir,
    port,
    oaProxyPort,
    anProxyPort,
    baseURL,
    logPath,
    pid: child.pid,
    customProvidersPath: path.join(home, '.claude-gui', 'custom-providers.json'),
    settingsPath: path.join(home, '.claude', 'settings.json'),
    async api(method, urlPath, body, headers = {}) {
      const res = await fetch(`${baseURL}${urlPath}`, {
        method,
        headers: {
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
          ...headers,
        },
        body: body !== undefined ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined,
        signal: AbortSignal.timeout(10_000),
      });
      const text = await res.text();
      let json = null;
      try { json = JSON.parse(text); } catch { /* 非 JSON */ }
      return { status: res.status, headers: res.headers, text, json };
    },
    readLogs() {
      try { return fs.readFileSync(logPath, 'utf8'); } catch { return ''; }
    },
    async stop({ cleanupDir = ownsDir } = {}) {
      if (child.exitCode === null) {
        try { child.kill('SIGTERM'); } catch { /* 忽略 */ }
        const end = Date.now() + 3000;
        while (child.exitCode === null && Date.now() < end) await sleep(80);
        if (child.exitCode === null) {
          try { child.kill('SIGKILL'); } catch { /* 忽略 */ }
        }
      }
      removePid(child.pid);
      try { fs.closeSync(logFd); } catch { /* 忽略 */ }
      releasePort(port);
      releasePort(oaProxyPort);
      releasePort(anProxyPort);
      if (cleanupDir) rmDirSafe(runDir);
    },
  };
}

/** 从隔离后端 settings.json 读取激活的代理地址并强制校验不在受保护端口集合内 */
export function readSafeActiveProxyUrl(settingsPath) {
  const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
  const raw = String(settings?.env?.ANTHROPIC_BASE_URL || '');
  assert.ok(raw, 'settings.json 缺少 env.ANTHROPIC_BASE_URL');
  const u = new URL(raw);
  const p = Number(u.port || (u.protocol === 'https:' ? 443 : 80));
  assertSafePort(p, `激活代理地址 ${raw}`, { requireRange: true });
  return { url: raw.replace(/\/+$/, ''), port: p };
}

export function sendOnce(res, status, body = '', contentType = 'application/json', extra = {}) {
  const payload = Buffer.isBuffer(body) ? body : Buffer.from(body, 'utf8');
  const headers = { connection: 'close', ...extra };
  if (status !== 204) headers['content-length'] = String(payload.length);
  if (contentType) headers['content-type'] = contentType;
  res.writeHead(status, headers);
  res.end(status === 204 ? undefined : payload);
}

export async function writeChunk(res, chunk) {
  if (res.destroyed || res.writableEnded) return false;
  let ok;
  try { ok = res.write(chunk); } catch { return false; }
  if (ok) return true;
  return new Promise((resolve) => {
    const done = (v) => {
      res.off('drain', onDrain);
      res.off('close', onClose);
      res.off('error', onClose);
      resolve(v);
    };
    const onDrain = () => done(true);
    const onClose = () => done(false);
    res.once('drain', onDrain);
    res.once('close', onClose);
    res.once('error', onClose);
  });
}

export function credsOf(rec) {
  const out = [];
  if (rec.headers['x-api-key']) out.push(String(rec.headers['x-api-key']));
  if (rec.headers.authorization) out.push(String(rec.headers.authorization).replace(/^Bearer\s+/i, ''));
  return [...new Set(out)];
}

export function httpPost(port, {
  path: reqPath = '/v1/messages',
  body,
  headers = {},
  timeoutMs = 15_000,
} = {}) {
  assertSafePort(port, 'httpPost 目标端口', { requireRange: true });
  const payload = Buffer.isBuffer(body)
    ? body
    : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8');
  const t0 = performance.now();
  return new Promise((resolve, reject) => {
    let settled = false;
    const req = http.request({
      host: '127.0.0.1',
      port,
      agent: false,
      method: 'POST',
      path: reqPath,
      headers: {
        'content-type': 'application/json',
        'anthropic-version': '2023-06-01',
        'x-api-key': CLIENT_DUMMY_KEY,
        'content-length': String(payload.length),
        connection: 'close',
        ...headers,
      },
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
        resolve({ status: res.statusCode, headers: res.headers, buf, text, json, ms: performance.now() - t0 });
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
      const err = new Error(`请求 :${port}${reqPath} 超时 (${timeoutMs}ms)`);
      req.destroy(err);
      reject(err);
    }, timeoutMs);
    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    req.end(payload);
  });
}

export const oaData = (obj) => `data: ${typeof obj === 'string' ? obj : JSON.stringify(obj)}\n\n`;
export const oaChunk = (delta, finish = null, extra = {}) => oaData({
  id: 'chatcmpl_r328',
  object: 'chat.completion.chunk',
  created: 1700000000,
  model: MODEL,
  choices: [{ index: 0, delta, finish_reason: finish }],
  ...extra,
});

export function parseSse(text) {
  const events = [];
  const blocks = String(text).split(/(?:\r\n|\r|\n)(?:\r\n|\r|\n)/);
  for (const rawBlock of blocks) {
    if (!rawBlock.trim()) continue;
    let event = null;
    const dataLines = [];
    for (const line of rawBlock.split(/\r\n|\r|\n/)) {
      if (line.startsWith(':')) continue;
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) {
        const v = line.slice(5);
        dataLines.push(v.startsWith(' ') ? v.slice(1) : v);
      }
    }
    if (event === null && dataLines.length === 0) continue;
    const rawData = dataLines.join('\n');
    let data = rawData;
    try { data = JSON.parse(rawData); } catch { /* 保留原文 */ }
    events.push({ event, data, rawData, rawBlock });
  }
  return events;
}

/** 从 Anthropic SSE 流中重组成有序语义内容块数组 */
export function reconstructSseBlocks(sseText) {
  const events = parseSse(sseText);
  const blocks = new Map();
  const order = [];
  for (const ev of events) {
    if (ev.event === 'content_block_start') {
      const idx = ev.data?.index;
      const cb = ev.data?.content_block || {};
      const entry = {
        index: idx,
        type: cb.type,
        text: cb.type === 'text' ? String(cb.text || '') : '',
        thinking: cb.type === 'thinking' ? String(cb.thinking || '') : '',
        id: cb.id,
        name: cb.name,
        inputJson: '',
      };
      blocks.set(idx, entry);
      order.push(idx);
    } else if (ev.event === 'content_block_delta') {
      const idx = ev.data?.index;
      const entry = blocks.get(idx);
      if (!entry) continue;
      const d = ev.data?.delta || {};
      if (d.type === 'text_delta') entry.text += String(d.text || '');
      else if (d.type === 'thinking_delta') entry.thinking += String(d.thinking || '');
      else if (d.type === 'input_json_delta') entry.inputJson += String(d.partial_json || '');
    }
  }
  return { events, blocks: order.map((i) => blocks.get(i)) };
}

export function assertErrorEnvelope(r, { status, category, retry, subkind, errType }, label) {
  if (status !== undefined) {
    assert.equal(r.status, status, `${label}: HTTP 状态码应为 ${status}，实际 ${r.status}，体=${r.text.slice(0, 300)}`);
  }
  if (category !== undefined) {
    assert.equal(
      r.headers['x-cgui-error-category'],
      category,
      `${label}: x-cgui-error-category 应为 ${category}，实际 ${JSON.stringify(r.headers['x-cgui-error-category'])}`,
    );
  }
  if (subkind !== undefined) {
    assert.equal(
      r.headers['x-cgui-error-subkind'] ?? null,
      subkind,
      `${label}: x-cgui-error-subkind 应为 ${JSON.stringify(subkind)}，实际 ${JSON.stringify(r.headers['x-cgui-error-subkind'] ?? null)}`,
    );
  }
  if (retry === 'false') {
    assert.equal(r.headers['x-should-retry'], 'false', `${label}: x-should-retry 应为 false，实际 ${r.headers['x-should-retry']}`);
  } else if (retry === null) {
    assert.equal(r.headers['x-should-retry'] ?? null, null, `${label}: 不应返回 x-should-retry`);
  }
  assert.equal(r.json?.type, 'error', `${label}: 顶层 type 应为 error，实际 ${r.text.slice(0, 260)}`);
  assert.equal(typeof r.json?.error?.message, 'string', `${label}: error.message 应为字符串`);
  if (errType !== undefined) {
    assert.equal(r.json?.error?.type, errType, `${label}: error.type 应为 ${errType}，实际 ${r.json?.error?.type}`);
  }
  return r.json.error.message;
}

export function assertNoSecretWindows(text, secret, label, n = 8) {
  if (!secret) return;
  const w = Math.min(n, secret.length);
  for (let i = 0; i + w <= secret.length; i += 1) {
    const piece = secret.slice(i, i + w);
    assert.ok(!text.includes(piece), `${label}: 输出泄露密钥片段 ${JSON.stringify(piece)}`);
  }
}

export function extractProviderList(json) {
  if (Array.isArray(json)) return json;
  const out = [];
  if (Array.isArray(json?.providers)) out.push(...json.providers);
  if (Array.isArray(json?.customProviders)) out.push(...json.customProviders);
  return out;
}

export function extractCreatedProvider(json) {
  if (json?.provider && typeof json.provider === 'object') return json.provider;
  return json;
}

export function assertNoAnsiControl(text, label) {
  assert.ok(!/(?:\u001b\[|\u001b\]|\u009b|\u009d|\u001b[PX^_])/.test(text), `${label}: 不应残留 ANSI/C1 控制序列`);
}
