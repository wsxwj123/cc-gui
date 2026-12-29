// r350-anthropic-proxy-thinking-and-500-ux 纯黑盒验收公共脚手架（零内部模块导入，不 mock 内部层）。
// 严格隔离规则：
// - 槽位 3 独占端口段：6771–6799
// - 硬拒受保护端口 6677 / 6689 / 6710 / 8788 / 8789 / 8790 / 8798 / 8799 及槽位 1（6711–6739）、槽位 2（6741–6769）
// - 临时隔离目录与 PIDFILE 仅按自身记录 PID 精准回收
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const SUITE_DIR = __dirname;
export const WORKTREE = path.resolve(__dirname, '..', '..', '..');
export const SERVER_ENTRY = path.join(WORKTREE, 'server', 'index.js');

export const PROTECTED_PORTS = new Set([6677, 6689, 6710, 8788, 8789, 8790, 8798, 8799]);
export const PORT_MIN = 6771;
export const PORT_MAX = 6799;
export const CLIENT_DUMMY_KEY = 'client-r350-placeholder-key';

const allocatedPorts = new Set();
const activeChildPids = new Set();

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
export const uniq = (prefix = '') => `${prefix}${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;

process.on('exit', () => {
  for (const pid of activeChildPids) {
    try { process.kill(pid, 'SIGKILL'); } catch { /* 已退出 */ }
  }
});

export function isForbiddenRangePort(port) {
  const n = Number(port);
  return PROTECTED_PORTS.has(n) || (n >= 6711 && n <= 6739) || (n >= 6741 && n <= 6769);
}

export function assertSafePort(port, label = 'port') {
  const n = Number(port);
  assert.ok(Number.isInteger(n) && n > 0 && n < 65536, `${label}: 端口必须为合法正整数，实际 ${port}`);
  assert.ok(!isForbiddenRangePort(n), `${label}: 严禁触碰受保护或他槽位端口 ${n}`);
  assert.ok(n >= PORT_MIN && n <= PORT_MAX, `${label}: 隔离端口必须在 ${PORT_MIN}–${PORT_MAX} 区间内，实际 ${n}`);
  return n;
}

export async function findFreePort() {
  const candidates = [];
  for (let p = PORT_MIN; p <= PORT_MAX; p += 1) {
    if (!isForbiddenRangePort(p) && !allocatedPorts.has(p)) candidates.push(p);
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
  throw new Error(`槽位 3 端口段 ${PORT_MIN}–${PORT_MAX} 内无可用空闲端口`);
}

export function releasePort(port) {
  allocatedPorts.delete(Number(port));
}

export function makeRunDir(tag = 'run') {
  const rootEnv = process.env.R350_RUN_ROOT;
  const base = (rootEnv && fs.existsSync(rootEnv))
    ? rootEnv
    : (fs.existsSync('/private/var/tmp') ? '/private/var/tmp' : fs.realpathSync(os.tmpdir()));
  const dir = fs.mkdtempSync(path.join(base, `cgui-r350-${tag}-`));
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

function recordPid(name, pid) {
  activeChildPids.add(pid);
  const pf = process.env.R350_PIDFILE;
  if (pf) {
    try { fs.appendFileSync(pf, `${name} ${pid}\n`); } catch { /* 忽略 */ }
  }
}

function removePid(pid) {
  activeChildPids.delete(pid);
}

/** 构造 macOS sandbox-exec 策略文件，硬拒向受保护端口与槽位 1/2 发起出站连接 */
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
  for (let p = 6711; p <= 6739; p += 1) {
    lines.push(`(deny network-outbound (remote ip "*:${p}"))`);
  }
  for (let p = 6741; p <= 6769; p += 1) {
    lines.push(`(deny network-outbound (remote ip "*:${p}"))`);
  }
  const file = path.join(runDir, 'deny-protected-ports.sb');
  fs.writeFileSync(file, `${lines.join('\n')}\n`);
  return file;
}

/** 启动监听在 6771–6799 空闲端口的本地可控假上游（支持并发请求与按标记路由） */
export async function startUpstream() {
  const port = await findFreePort();
  const requests = [];
  const sockets = new Set();
  const timers = new Set();
  let handler = (_req, res) => {
    sendOnce(res, 404, 'no handler', 'text/plain');
  };

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      const body = Buffer.concat(chunks);
      const bodyText = body.toString('utf8');
      let json = null;
      try { json = JSON.parse(bodyText); } catch { /* 非 JSON */ }
      const rec = {
        url: req.url,
        method: req.method,
        headers: req.headers,
        body,
        bodyText,
        json,
        at: performance.now(),
      };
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
      for (const t of timers) clearTimeout(t);
      timers.clear();
    },
    set(fn) {
      this.clearTimers();
      handler = fn;
      requests.length = 0;
    },
    setRouter(fn) {
      this.clearTimers();
      handler = fn;
    },
    clear() { requests.length = 0; },
    countMatching(tag) {
      return requests.filter((r) => r.bodyText.includes(tag)).length;
    },
    matching(tag) {
      return requests.filter((r) => r.bodyText.includes(tag));
    },
    async close() {
      this.clearTimers();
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

/** 启动完全隔离的真实 server/index.js 子进程（端口全部落在 6771–6799） */
export async function startIsolatedServer({ tag = 'srv', existingRunDir = null, extraEnv = {} } = {}) {
  const ownsDir = !existingRunDir;
  const runDir = existingRunDir || makeRunDir(tag);
  const home = path.join(runDir, 'home');
  const tmpDir = path.join(runDir, 'tmp');
  const port = await findFreePort();
  const oaProxyPort = await findFreePort();
  const anProxyPort = await findFreePort();
  const gmProxyPort = await findFreePort();
  const logPath = path.join(runDir, `server-${port}.log`);
  const logFd = fs.openSync(logPath, 'a');

  const env = { ...process.env };
  for (const k of Object.keys(env)) {
    if (/^(anthropic_|claude_code_|claude_config_dir|http_proxy|https_proxy|all_proxy|no_proxy|node_use_env_proxy|node_extra_ca_certs|cgui_|ccgui_|openai_api_key|openai_proxy_port|anthropic_proxy_port|gemini_proxy_port|host|port|tunnel_hostname)/i.test(k)) {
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
    CGUI_GEMINI_PROXY_PORT: String(gmProxyPort),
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
  recordPid(`server-${tag}-${port}`, child.pid);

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
    try { tail = fs.readFileSync(logPath, 'utf8').slice(-1500); } catch { /* 忽略 */ }
    try { child.kill('SIGKILL'); } catch { /* 忽略 */ }
    removePid(child.pid);
    try { fs.closeSync(logFd); } catch { /* 忽略 */ }
    releasePort(port);
    releasePort(oaProxyPort);
    releasePort(anProxyPort);
    releasePort(gmProxyPort);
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
    gmProxyPort,
    baseURL,
    logPath,
    pid: child.pid,
    settingsPath: path.join(home, '.claude', 'settings.json'),
    async api(method, urlPath, body, headers = {}) {
      const res = await fetch(`${baseURL}${urlPath}`, {
        method,
        headers: {
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
          ...headers,
        },
        body: body !== undefined ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined,
        signal: AbortSignal.timeout(15_000),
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
      releasePort(gmProxyPort);
      if (cleanupDir) rmDirSafe(runDir);
    },
  };
}

export function extractCreatedProvider(json) {
  if (json?.provider && typeof json.provider === 'object') return json.provider;
  return json;
}

export function readSafeActiveProxy(settingsPath) {
  const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
  const rawUrl = String(settings?.env?.ANTHROPIC_BASE_URL || '');
  assert.ok(rawUrl, 'settings.json 缺少 env.ANTHROPIC_BASE_URL');
  const u = new URL(rawUrl);
  assert.equal(u.hostname, '127.0.0.1', `本地代理仅允许绑定 127.0.0.1，实际 ${u.hostname}`);
  const port = Number(u.port || (u.protocol === 'https:' ? 443 : 80));
  assertSafePort(port, `激活代理 ${rawUrl}`);
  return { url: rawUrl.replace(/\/+$/, ''), host: u.hostname, port, raw: settings };
}

/** 经公开接口创建并切换 provider，并返回安全代理端口 */
export async function activateProvider(srv, {
  name = uniq('r350-'),
  type,
  baseURL,
  apiKey,
  apiKeys,
  keyPoolStrategy = 'failover',
  models,
  model,
}) {
  const payload = { name, type, baseURL, apiKey, models };
  if (apiKeys !== undefined) {
    payload.apiKeys = apiKeys;
    payload.keyPoolStrategy = keyPoolStrategy;
  }
  const created = await srv.api('POST', '/api/custom-providers', payload);
  assert.equal(created.status, 200, `创建 ${type} provider 失败: ${created.status} ${created.text}`);
  const id = extractCreatedProvider(created.json)?.id;
  assert.ok(id, `创建 ${type} provider 响应缺少 id: ${created.text}`);
  const sw = await srv.api('POST', '/api/provider/switch', model ? { id, model } : { id });
  assert.equal(sw.status, 200, `切换 ${type} provider 失败: ${sw.status} ${sw.text}`);
  const proxy = readSafeActiveProxy(srv.settingsPath);
  return { id, switchJson: sw.json, proxyPort: proxy.port, proxy };
}

export function sendOnce(res, status, body = '', contentType = 'application/json', extra = {}) {
  const payload = Buffer.isBuffer(body) ? body : Buffer.from(body, 'utf8');
  const headers = { connection: 'close', ...extra };
  if (status !== 204) headers['content-length'] = String(payload.length);
  if (contentType) headers['content-type'] = contentType;
  res.writeHead(status, headers);
  res.end(status === 204 ? undefined : payload);
}

export function credsOf(rec) {
  const out = [];
  if (rec.headers['x-api-key']) out.push(String(rec.headers['x-api-key']));
  if (rec.headers['x-goog-api-key']) out.push(String(rec.headers['x-goog-api-key']));
  if (rec.headers.authorization) out.push(String(rec.headers.authorization).replace(/^Bearer\s+/i, ''));
  return [...new Set(out)];
}

export function httpPost(port, {
  path: reqPath = '/v1/messages',
  body,
  headers = {},
  timeoutMs = 30_000,
} = {}) {
  assertSafePort(port, 'httpPost 目标端口');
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

export function assertErrorEnvelope(r, { status, category, retry }, label) {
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
  if (retry === 'false') {
    assert.equal(r.headers['x-should-retry'], 'false', `${label}: x-should-retry 应为 false，实际 ${JSON.stringify(r.headers['x-should-retry'])}`);
  } else if (retry === 'absent') {
    assert.notEqual(r.headers['x-should-retry'], 'false', `${label}: 不应下发 x-should-retry: false，实际 ${JSON.stringify(r.headers['x-should-retry'])}`);
  }
}

export function makeAnthropicOkBody(text = 'ok', model = 'r350-an-model') {
  return JSON.stringify({
    id: `msg_${uniq()}`,
    type: 'message',
    role: 'assistant',
    model,
    content: [{ type: 'text', text }],
    stop_reason: 'end_turn',
    stop_sequence: null,
    usage: { input_tokens: 10, output_tokens: 5 },
  });
}

export function makeOpenAIOkBody(text = 'ok') {
  return JSON.stringify({
    id: `chatcmpl_${uniq()}`,
    choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
  });
}

export function makeGeminiOkBody(text = 'ok') {
  return JSON.stringify({
    candidates: [{ content: { role: 'model', parts: [{ text }] }, finishReason: 'STOP' }],
    usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 },
  });
}
