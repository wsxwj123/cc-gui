// r333-request-trace-and-session-worktree 纯黑盒验收公共脚手架（零内部模块导入，不 mock 内部层）。
// 约束：
// 1. 严格独占 6741–6769 端口段，硬拒 6677 / 6689 / 6710 / 8788 / 8789 / 8790 / 8798 / 8799
// 2. 所有临时 HOME、Git 夹具、日志、PID 文件均落在 /private/var/tmp/cgui-r333-*（非 macOS 回退 os.tmpdir()）
// 3. 仅以真实子进程方式启动 server/index.js，通过公开 HTTP/代理接口、Git 磁盘状态与 Playwright 观测外部行为
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const SUITE_DIR = __dirname;
export const WORKTREE = path.resolve(__dirname, '..', '..', '..');
export const SERVER_ENTRY = path.join(WORKTREE, 'server', 'index.js');
export const FAKE_CLAUDE_SCRIPT = path.join(SUITE_DIR, 'fake-claude.mjs');

export const PROTECTED_PORTS = new Set([6677, 6689, 6710, 8788, 8789, 8790, 8798, 8799]);
export const PORT_MIN = 6741;
export const PORT_MAX = 6769;
export const SSE_CT = 'text/event-stream; charset=utf-8';
export const CLIENT_DUMMY_KEY = 'client-r333-placeholder-key-xyz';

const allocatedPorts = new Set();
const activeChildPids = new Set();

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
export const uniq = (prefix = '') => `${prefix}${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;

export const REAL_GIT = (() => {
  try {
    const out = execFileSync('/usr/bin/which', ['git'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    if (out && fs.existsSync(out)) return out;
  } catch { /* fallback */ }
  for (const cand of ['/opt/homebrew/bin/git', '/usr/local/bin/git', '/usr/bin/git']) {
    if (fs.existsSync(cand)) return cand;
  }
  return 'git';
})();

process.on('exit', () => {
  for (const pid of activeChildPids) {
    try { process.kill(pid, 'SIGKILL'); } catch { /* 已退出 */ }
  }
});

/** 确保临时隔离根目录位于 R333_RUN_ROOT 或 /private/var/tmp/cgui-r333-* */
export function makeRunDir(tag = 'run') {
  const rootEnv = process.env.R333_RUN_ROOT;
  const base = (rootEnv && fs.existsSync(rootEnv))
    ? rootEnv
    : (fs.existsSync('/private/var/tmp') ? '/private/var/tmp' : fs.realpathSync(os.tmpdir()));
  const dir = fs.mkdtempSync(path.join(base, `cgui-r333-${tag}-`));
  fs.mkdirSync(path.join(dir, 'home', '.claude', 'projects'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'home', '.claude-gui'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'home', 'work'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'tmp'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'fakebin'), { recursive: true });
  return dir;
}

export function rmDirSafe(dir) {
  if (!dir) return;
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  } catch { /* 忽略清理竞态 */ }
}

export function assertSafePort(port, label = 'port', { requireRange = true } = {}) {
  const n = Number(port);
  assert.ok(Number.isInteger(n) && n > 0 && n < 65536, `${label}: 端口应为合法正整数，实际 ${port}`);
  assert.ok(!PROTECTED_PORTS.has(n), `${label}: 严禁触碰受保护端口 ${n}`);
  if (requireRange) {
    assert.ok(n >= PORT_MIN && n <= PORT_MAX, `${label}: 端口必须在 ${PORT_MIN}–${PORT_MAX} 区间内，实际 ${n}`);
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
  const pf = process.env.R333_PIDFILE;
  if (pf) {
    try { fs.appendFileSync(pf, `${name} ${pid}\n`); } catch { /* 忽略 */ }
  }
}

function removePid(pid) {
  activeChildPids.delete(pid);
}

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

/** 启动监听在 6741–6769 的离线本地 HTTP 模拟上游 */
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
      for (const t of timers) clearTimeout(t);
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

/**
 * 启动完全隔离的真实 server/index.js 子进程（端口 6741–6769，可选复用同一 runDir 模拟重启）。
 * wrapGit: 在 PATH 前置记录型 git 垫片，用来 100% 确定性验证未信任零 Git 派生
 * fakeClaude: 在 PATH 前置 fake-claude.mjs，用于离线模拟活跃会话与前端发消息
 */
export async function startIsolatedServer({
  tag = 'srv',
  existingRunDir = null,
  extraEnv = {},
  wrapGit = false,
  fakeClaude = false,
} = {}) {
  const ownsDir = !existingRunDir;
  const runDir = existingRunDir || makeRunDir(tag);
  const home = path.join(runDir, 'home');
  const tmpDir = path.join(runDir, 'tmp');
  const fakebin = path.join(runDir, 'fakebin');
  const gitCallsLog = path.join(runDir, 'git-calls.log');

  // 预写当前版本号以避免 UI 弹出升级/引导提示干扰
  const prefsPath = path.join(home, '.claude-gui', 'prefs.json');
  if (!fs.existsSync(prefsPath)) {
    let ver = '0.0.0';
    try { ver = JSON.parse(fs.readFileSync(path.join(WORKTREE, 'package.json'), 'utf8')).version || ver; } catch { /* 忽略 */ }
    fs.writeFileSync(prefsPath, `${JSON.stringify({ releaseNotesSeen: ver })}\n`);
  }
  const permFlag = path.join(home, '.claude-gui', 'permission-guide-shown.flag');
  if (!fs.existsSync(permFlag)) {
    fs.writeFileSync(permFlag, `${new Date().toISOString()}\n`);
  }

  if (wrapGit) {
    fs.writeFileSync(gitCallsLog, '');
    const gitShim = path.join(fakebin, 'git');
    const escapedLog = gitCallsLog.replace(/'/g, "'\\''");
    const escapedGit = REAL_GIT.replace(/'/g, "'\\''");
    fs.writeFileSync(gitShim, `#!/bin/sh\nprintf '%s\\t%s\\t%s\\n' "$$" "$(pwd -P)" "$*" >> '${escapedLog}'\nexec '${escapedGit}' "$@"\n`);
    fs.chmodSync(gitShim, 0o755);
  }
  if (fakeClaude) {
    const claudeShim = path.join(fakebin, 'claude');
    const escapedNode = process.execPath.replace(/'/g, "'\\''");
    const escapedScript = FAKE_CLAUDE_SCRIPT.replace(/'/g, "'\\''");
    fs.writeFileSync(claudeShim, `#!/bin/sh\nexec '${escapedNode}' '${escapedScript}' "$@"\n`);
    fs.chmodSync(claudeShim, 0o755);
  }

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
    CU_TEST_HOME: home,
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
    CGUI_OPEN_BROWSER: '0',
    DISABLE_AUTOUPDATER: '1',
    NO_PROXY: '127.0.0.1,localhost,::1',
    no_proxy: '127.0.0.1,localhost,::1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    ...extraEnv,
  });
  if (wrapGit || fakeClaude) {
    env.PATH = `${fakebin}:${env.PATH || ''}`;
  }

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
  const deadline = Date.now() + 25_000;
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
    workDir: path.join(home, 'work'),
    port,
    oaProxyPort,
    anProxyPort,
    gmProxyPort,
    baseURL,
    logPath,
    gitCallsLog,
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
    readGitCalls() {
      try { return fs.readFileSync(gitCallsLog, 'utf8').split('\n').filter(Boolean); } catch { return []; }
    },
    clearGitCalls() {
      try { fs.writeFileSync(gitCallsLog, ''); } catch { /* 忽略 */ }
    },
    async stop({ cleanupDir = ownsDir } = {}) {
      if (child.exitCode === null) {
        // 清理隔离后端衍生的子进程（如活跃 fake-claude）
        const kids = spawnSync('pgrep', ['-P', String(child.pid)], { encoding: 'utf8' });
        for (const c of String(kids.stdout || '').split('\n').filter(Boolean)) {
          try { process.kill(Number(c), 'SIGTERM'); } catch { /* 已退出 */ }
        }
        try { child.kill('SIGTERM'); } catch { /* 忽略 */ }
        const end = Date.now() + 4000;
        while (child.exitCode === null && Date.now() < end) await sleep(80);
        if (child.exitCode === null) {
          for (const c of String(kids.stdout || '').split('\n').filter(Boolean)) {
            try { process.kill(Number(c), 'SIGKILL'); } catch { /* 已退出 */ }
          }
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

/** 读激活代理地址并强制断言位于 6741–6769 隔离区间 */
export function readSafeActiveProxy(settingsPath) {
  const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
  const rawUrl = String(settings?.env?.ANTHROPIC_BASE_URL || '');
  assert.ok(rawUrl, 'settings.json 缺少 env.ANTHROPIC_BASE_URL');
  const u = new URL(rawUrl);
  const port = Number(u.port || (u.protocol === 'https:' ? 443 : 80));
  assert.equal(u.hostname, '127.0.0.1', `本地代理应绑定 127.0.0.1，实际 ${u.hostname}`);
  assertSafePort(port, `激活代理地址 ${rawUrl}`, { requireRange: true });
  return { url: rawUrl.replace(/\/+$/, ''), port };
}

export function extractCreatedProvider(json) {
  if (json?.provider && typeof json.provider === 'object') return json.provider;
  return json;
}

/** 创建并切换自定义 Provider（支持 openai / anthropic / gemini） */
export async function activateProvider(srv, {
  name = uniq('prov-'),
  type = 'openai',
  baseURL,
  apiKey = 'sk-r333-default-0123456789abcdef',
  apiKeys,
  keyPoolStrategy,
  models = ['r333-model'],
  model,
  providerKind,
} = {}) {
  const payload = { name, type, baseURL, apiKey, models };
  if (apiKeys !== undefined) payload.apiKeys = apiKeys;
  if (keyPoolStrategy !== undefined) payload.keyPoolStrategy = keyPoolStrategy;
  if (providerKind !== undefined) payload.providerKind = providerKind;
  const created = await srv.api('POST', '/api/custom-providers', payload);
  assert.equal(created.status, 200, `创建 ${type} Provider 应返回 200，实际 ${created.status}: ${created.text}`);
  const id = extractCreatedProvider(created.json)?.id;
  assert.ok(id, `创建结果应含 id: ${created.text}`);
  const sw = await srv.api('POST', '/api/provider/switch', model ? { id, model } : { id });
  assert.equal(sw.status, 200, `切换 ${type} Provider 应返回 200，实际 ${sw.status}: ${sw.text}`);
  const proxy = readSafeActiveProxy(srv.settingsPath);
  return { id, proxyPort: proxy.port, switchJson: sw.json };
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
  if (rec.headers['x-goog-api-key']) out.push(String(rec.headers['x-goog-api-key']));
  if (rec.headers.authorization) out.push(String(rec.headers.authorization).replace(/^Bearer\s+/i, ''));
  return [...new Set(out)];
}

export const oaData = (obj) => `data: ${typeof obj === 'string' ? obj : JSON.stringify(obj)}\n\n`;
export const oaChunk = (delta, finish = null, extra = {}) => oaData({
  id: 'chatcmpl_r333',
  object: 'chat.completion.chunk',
  created: 1766918400,
  model: 'oa-chat-r333',
  choices: [{ index: 0, delta, finish_reason: finish }],
  ...extra,
});

export function gemResponse(parts, {
  finishReason = 'STOP',
  usageMetadata = { promptTokenCount: 100, candidatesTokenCount: 20 },
} = {}) {
  return {
    candidates: [{
      content: { role: 'model', parts },
      finishReason,
    }],
    ...(usageMetadata !== undefined ? { usageMetadata } : {}),
  };
}

/** 使用 node:http 发送原始 HTTP 请求（支持自定义 Host 头、无损测试 401/403 或手动中断） */
export function httpRaw(port, {
  method = 'GET',
  path: reqPath = '/',
  body,
  headers = {},
  timeoutMs = 15_000,
  abortAfterMs = null,
} = {}) {
  assertSafePort(port, 'httpRaw 目标端口', { requireRange: true });
  const payload = body === undefined
    ? null
    : (Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8'));
  const t0 = performance.now();
  return new Promise((resolve, reject) => {
    let settled = false;
    const reqHeaders = { connection: 'close', ...headers };
    if (payload !== null && reqHeaders['content-length'] === undefined) {
      reqHeaders['content-length'] = String(payload.length);
    }
    const req = http.request({
      host: '127.0.0.1',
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
        if (abortTimer) clearTimeout(abortTimer);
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
        if (abortTimer) clearTimeout(abortTimer);
        resolve({ aborted: true, error: err, ms: performance.now() - t0 });
      });
    });
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      if (abortTimer) clearTimeout(abortTimer);
      req.destroy(new Error(`请求 :${port}${reqPath} 超时 (${timeoutMs}ms)`));
      reject(new Error(`请求 :${port}${reqPath} 超时 (${timeoutMs}ms)`));
    }, timeoutMs);
    const abortTimer = abortAfterMs !== null
      ? setTimeout(() => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          req.destroy();
          resolve({ aborted: true, ms: performance.now() - t0 });
        }, abortAfterMs)
      : null;
    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (abortTimer) clearTimeout(abortTimer);
      if (abortAfterMs !== null) {
        resolve({ aborted: true, error: err, ms: performance.now() - t0 });
      } else {
        reject(err);
      }
    });
    if (payload !== null) req.end(payload);
    else req.end();
  });
}

export function httpPost(port, {
  path: reqPath = '/v1/messages',
  body,
  headers = {},
  timeoutMs = 15_000,
  abortAfterMs = null,
} = {}) {
  return httpRaw(port, {
    method: 'POST',
    path: reqPath,
    body,
    headers: {
      'content-type': 'application/json',
      'anthropic-version': '2023-06-01',
      'x-api-key': CLIENT_DUMMY_KEY,
      ...headers,
    },
    timeoutMs,
    abortAfterMs,
  });
}

/** 使用真实 git 二进制执行仓库夹具操作，完全独立于 fakebin/git */
export function runGit(cwd, args, { allowFail = false } = {}) {
  const r = spawnSync(REAL_GIT, args, {
    cwd,
    encoding: 'utf8',
    timeout: 15_000,
    env: {
      PATH: process.env.PATH || '',
      HOME: '/nonexistent',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 'R333 Tester',
      GIT_AUTHOR_EMAIL: 'r333@example.invalid',
      GIT_COMMITTER_NAME: 'R333 Tester',
      GIT_COMMITTER_EMAIL: 'r333@example.invalid',
    },
  });
  if (!allowFail && r.status !== 0) {
    throw new Error(`git ${args.join(' ')} 失败 (code=${r.status}): ${r.stderr || r.stdout}`);
  }
  return { status: r.status, stdout: (r.stdout || '').trim(), stderr: (r.stderr || '').trim() };
}

/** 初始化独立 Git 仓库，默认带 1 个初始提交且主分支名为 main */
export function initGitRepo(dir, { withCommit = true, branch = 'main', initialFile = 'README.md', initialContent = '# r333 repo\n' } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  const realDir = fs.realpathSync(dir);
  runGit(realDir, ['init', '-q', '-b', branch]);
  if (withCommit) {
    fs.writeFileSync(path.join(realDir, initialFile), initialContent);
    runGit(realDir, ['add', initialFile]);
    runGit(realDir, ['commit', '-q', '-m', 'init commit']);
  }
  return realDir;
}

/** 将指定目录登记为已信任（写隔离 HOME/.claude.json 与 workspace-trust.json，仅作用于指定真实目录本身） */
export function pretrustDir(home, targetDir) {
  const real = fs.realpathSync(targetDir);
  const claudeJson = path.join(home, '.claude.json');
  let cj = {};
  try { cj = JSON.parse(fs.readFileSync(claudeJson, 'utf8')); } catch { cj = {}; }
  if (!cj || typeof cj !== 'object') cj = {};
  if (!cj.projects || typeof cj.projects !== 'object') cj.projects = {};
  cj.projects[real] = { ...(cj.projects[real] || {}), hasTrustDialogAccepted: true };
  fs.writeFileSync(claudeJson, `${JSON.stringify(cj, null, 2)}\n`);

  const wtTrustPath = path.join(home, '.claude-gui', 'workspace-trust.json');
  let wt = { trusted: [] };
  try { wt = JSON.parse(fs.readFileSync(wtTrustPath, 'utf8')); } catch { wt = { trusted: [] }; }
  if (!Array.isArray(wt.trusted)) wt.trusted = [];
  if (!wt.trusted.includes(real)) wt.trusted.push(real);
  fs.writeFileSync(wtTrustPath, `${JSON.stringify(wt, null, 2)}\n`);
  return real;
}

export function projectHashOf(dirPath) {
  let real = dirPath;
  try { real = fs.realpathSync(dirPath); } catch { /* 目录可能已被删除 */ }
  const s = process.platform === 'darwin' ? real.normalize('NFC') : real;
  const c = s.replace(/[^a-zA-Z0-9]/g, '-');
  if (c.length <= 200) return c;
  let h = 0;
  for (let i = 0; i < s.length; i += 1) h = ((h << 5) - h + s.charCodeAt(i)) | 0;
  return `${c.slice(0, 200)}-${Math.abs(h).toString(36)}`;
}

/** 写入一条历史会话 JSONL 与 .cgui-meta.json（用于会话列表与 UI 测试夹具） */
export function seedSession(home, cwd, {
  sessionId = crypto.randomUUID(),
  title = 'R333 种子会话',
  gitBranch = '',
  reply = 'R333 历史回复内容',
} = {}) {
  let resolvedCwd = cwd;
  try { resolvedCwd = fs.realpathSync(cwd); } catch { /* 允许指向已删目录 */ }
  const hash = projectHashOf(resolvedCwd);
  const pDir = path.join(home, '.claude', 'projects', hash);
  fs.mkdirSync(pDir, { recursive: true });
  fs.writeFileSync(path.join(pDir, '.cgui-meta.json'), `${JSON.stringify({ cwd: resolvedCwd, addedAt: Date.now() })}\n`);
  const t0 = Date.now() - 30_000;
  const base = {
    isSidechain: false,
    userType: 'external',
    entrypoint: 'sdk-cli',
    cwd: resolvedCwd,
    sessionId,
    version: '2.1.358',
    gitBranch,
  };
  const rows = [
    { type: 'summary', summary: title, leafUuid: `${sessionId}-a1` },
    { ...base, type: 'user', isMeta: false, uuid: `${sessionId}-u1`, parentUuid: null, timestamp: new Date(t0).toISOString(), message: { role: 'user', content: title } },
    {
      ...base,
      type: 'assistant',
      uuid: `${sessionId}-a1`,
      parentUuid: `${sessionId}-u1`,
      timestamp: new Date(t0 + 2000).toISOString(),
      message: {
        id: `msg_${sessionId.slice(0, 8)}`,
        type: 'message',
        role: 'assistant',
        model: 'claude-sonnet-4-6',
        content: [{ type: 'text', text: reply }],
        stop_reason: 'end_turn',
        usage: { input_tokens: 80, output_tokens: 40 },
      },
    },
  ];
  fs.writeFileSync(path.join(pDir, `${sessionId}.jsonl`), `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`);
  return { sessionId, projectHash: hash, cwd: resolvedCwd };
}

/** 8 字符滑动窗口零密钥片段泄漏校验 */
export function assertNoSecretWindows(text, secret, label, windowLen = 8) {
  if (!secret) return;
  const w = Math.min(windowLen, secret.length);
  for (let i = 0; i + w <= secret.length; i += 1) {
    const piece = secret.slice(i, i + w);
    assert.ok(!text.includes(piece), `${label}: 严禁泄露密钥片段 ${JSON.stringify(piece)}`);
  }
}

export function assertNoAnsiOrBidi(text, label) {
  assert.ok(!/(?:\u001b\[|\u001b\]|\u009b|\u009d|\u001b[PX^_])/.test(text), `${label}: 不应残留 ANSI 转义序列`);
  assert.ok(!/[\u202a-\u202e\u2066-\u2069\u200e\u200f]/.test(text), `${label}: 不应残留 Unicode 双向控制符`);
}

export function walkFiles(dir) {
  const out = [];
  const visit = (d) => {
    let entries = [];
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const ent of entries) {
      const full = path.join(d, ent.name);
      if (ent.isSymbolicLink()) continue;
      if (ent.isDirectory()) visit(full);
      else out.push(full);
    }
  };
  visit(dir);
  return out;
}

export async function waitFor(fn, timeoutMs = 8000, intervalMs = 100) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await sleep(intervalMs);
  }
  return null;
}
