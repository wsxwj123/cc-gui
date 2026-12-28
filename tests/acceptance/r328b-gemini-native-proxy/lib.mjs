// r328b-gemini-native-proxy 黑盒验收公共脚手架（零内部模块导入，不 mock 内部层）。
// 职责：
// 1. 严格在 6741–6769 区间动态探测空闲端口，硬拒 6677 / 6689 / 6710 / 8788 / 8789 / 8790 / 8798 / 8799
// 2. 使用独立临时目录 /private/var/tmp/cgui-r328b-*（非 macOS 回退 os.tmpdir()），退出时仅按记录 PID 清理子进程
// 3. 仅以真实子进程形态启动 server/index.js，通过公开 HTTP API 与外部 mock 上游（HTTP 与本地 HTTPS CONNECT 隧道）交互
// 4. 提供真实 HTTP/SSE 解析、Gemini 原生响应构造、脱敏与错误信封断言工具
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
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
export const PORT_MIN = 6741;
export const PORT_MAX = 6769;
export const SSE_CT = 'text/event-stream; charset=utf-8';
export const CLIENT_DUMMY_KEY = 'client-r328b-placeholder-key-xyz';

const allocatedPorts = new Set();
const activeChildPids = new Set();

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
export const uniq = (prefix = '') => `${prefix}${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;

process.on('exit', () => {
  for (const pid of activeChildPids) {
    try { process.kill(pid, 'SIGKILL'); } catch { /* 已退出 */ }
  }
});

/** 确保临时隔离目录位于 R328B_RUN_ROOT（或 /private/var/tmp/cgui-r328b-*，非 macOS 回退 os.tmpdir()） */
export function makeRunDir(tag = 'run') {
  const rootEnv = process.env.R328B_RUN_ROOT;
  const base = (rootEnv && fs.existsSync(rootEnv))
    ? rootEnv
    : (fs.existsSync('/private/var/tmp') ? '/private/var/tmp' : fs.realpathSync(os.tmpdir()));
  const dir = fs.mkdtempSync(path.join(base, `cgui-r328b-${tag}-`));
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
  const pf = process.env.R328B_PIDFILE;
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

/** 启动监听在 6741–6769 动态空闲端口的纯外部本地 HTTP mock 上游 */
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
 * 启动纯外部本地 HTTPS CONNECT + TLS mock 上游（用于零外网验证官方域名 googleapis.com 鉴权锁死）。
 * 仅依赖标准 openssl 签发临时自签证书 + Node 原生 NODE_EXTRA_CA_CERTS / HTTPS_PROXY / NODE_USE_ENV_PROXY。
 */
export async function startOfficialHttpsMock(runDir) {
  const keyFile = path.join(runDir, 'mock-googleapis.key');
  const certFile = path.join(runDir, 'mock-googleapis.crt');
  const confFile = path.join(runDir, 'mock-googleapis.cnf');
  fs.writeFileSync(
    confFile,
    [
      '[req]',
      'distinguished_name=dn',
      'x509_extensions=v3',
      'prompt=no',
      '[dn]',
      'CN=generativelanguage.googleapis.com',
      '[v3]',
      'basicConstraints=CA:TRUE',
      'subjectAltName=DNS:generativelanguage.googleapis.com,DNS:googleapis.com,DNS:*.googleapis.com',
    ].join('\n') + '\n',
  );
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
    '-keyout', keyFile, '-out', certFile, '-days', '2', '-config', confFile,
  ], { stdio: 'ignore' });

  const innerPort = await findFreePort();
  const proxyPort = await findFreePort();
  const requests = [];
  const connectTargets = [];
  let handler = (_req, res) => sendOnce(res, 404, 'no handler', 'text/plain');

  const httpsServer = https.createServer({
    key: fs.readFileSync(keyFile),
    cert: fs.readFileSync(certFile),
  }, (req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      const body = Buffer.concat(chunks);
      let json = null;
      try { json = JSON.parse(body.toString('utf8')); } catch { /* 非 JSON */ }
      const rec = { url: req.url, method: req.method, headers: req.headers, body, json };
      requests.push(rec);
      try {
        await handler(req, res, rec);
      } catch {
        try { res.destroy(); } catch { /* 忽略 */ }
      }
    });
  });

  await new Promise((resolve, reject) => {
    httpsServer.once('error', reject);
    httpsServer.listen(innerPort, '127.0.0.1', resolve);
  });

  const tunnelServer = http.createServer((_req, res) => {
    res.writeHead(405, { connection: 'close' });
    res.end();
  });
  tunnelServer.on('connect', (req, clientSock, head) => {
    connectTargets.push(req.url);
    const upSock = net.connect(innerPort, '127.0.0.1', () => {
      clientSock.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head && head.length) upSock.write(head);
      upSock.pipe(clientSock);
      clientSock.pipe(upSock);
    });
    upSock.on('error', () => clientSock.destroy());
    clientSock.on('error', () => upSock.destroy());
  });

  await new Promise((resolve, reject) => {
    tunnelServer.once('error', reject);
    tunnelServer.listen(proxyPort, '127.0.0.1', resolve);
  });

  return {
    certFile,
    proxyPort,
    innerPort,
    proxyURL: `http://127.0.0.1:${proxyPort}`,
    requests,
    connectTargets,
    set(fn) {
      handler = fn;
      requests.length = 0;
    },
    clear() { requests.length = 0; connectTargets.length = 0; },
    async close() {
      tunnelServer.closeAllConnections?.();
      httpsServer.closeAllConnections?.();
      await Promise.all([
        new Promise((resolve) => tunnelServer.close(() => resolve())),
        new Promise((resolve) => httpsServer.close(() => resolve())),
      ]);
      releasePort(proxyPort);
      releasePort(innerPort);
    },
  };
}

/**
 * 启动完全隔离的真实 server/index.js 子进程（端口 6741–6769，可选复用同一 HOME 模拟重启）。
 * geminiPortEnvName: 'CGUI_GEMINI_PROXY_PORT' | 'GEMINI_PROXY_PORT' | null（为 null 时允许由 extraEnv 自行指定）
 */
export async function startIsolatedServer({
  tag = 'srv',
  existingRunDir = null,
  extraEnv = {},
  geminiPortEnvName = 'CGUI_GEMINI_PROXY_PORT',
  skipDefaultGeminiPort = false,
} = {}) {
  const ownsDir = !existingRunDir;
  const runDir = existingRunDir || makeRunDir(tag);
  const home = path.join(runDir, 'home');
  const tmpDir = path.join(runDir, 'tmp');
  const ownsMainPort = !extraEnv.PORT;
  const port = extraEnv.PORT ? Number(extraEnv.PORT) : await findFreePort();
  const ownsOaPort = !extraEnv.OPENAI_PROXY_PORT;
  const oaProxyPort = extraEnv.OPENAI_PROXY_PORT ? Number(extraEnv.OPENAI_PROXY_PORT) : await findFreePort();
  const ownsAnPort = !extraEnv.ANTHROPIC_PROXY_PORT;
  const anProxyPort = extraEnv.ANTHROPIC_PROXY_PORT ? Number(extraEnv.ANTHROPIC_PROXY_PORT) : await findFreePort();
  const gmProxyPort = skipDefaultGeminiPort ? null : await findFreePort();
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
    CGUI_DISABLE_FILE_WATCHER: '1',
    NO_PROXY: '127.0.0.1,localhost,::1',
    no_proxy: '127.0.0.1,localhost,::1',
  });
  if (gmProxyPort !== null && geminiPortEnvName) {
    env[geminiPortEnvName] = String(gmProxyPort);
  }
  Object.assign(env, extraEnv);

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
    try { tail = fs.readFileSync(logPath, 'utf8').slice(-1500); } catch { /* 忽略 */ }
    try { child.kill('SIGKILL'); } catch { /* 忽略 */ }
    removePid(child.pid);
    try { fs.closeSync(logFd); } catch { /* 忽略 */ }
    if (ownsMainPort) releasePort(port);
    if (ownsOaPort) releasePort(oaProxyPort);
    if (ownsAnPort) releasePort(anProxyPort);
    if (gmProxyPort !== null) releasePort(gmProxyPort);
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
    customProvidersPath: path.join(home, '.claude-gui', 'custom-providers.json'),
    settingsPath: path.join(home, '.claude', 'settings.json'),
    cguiDir: path.join(home, '.claude-gui'),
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
      if (ownsMainPort) releasePort(port);
      if (ownsOaPort) releasePort(oaProxyPort);
      if (ownsAnPort) releasePort(anProxyPort);
      if (gmProxyPort !== null) releasePort(gmProxyPort);
      if (cleanupDir) rmDirSafe(runDir);
    },
  };
}

/** 读取隔离后端 settings.json 中的激活代理地址与占位 token */
export function readActiveSettings(settingsPath) {
  const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
  const rawUrl = String(settings?.env?.ANTHROPIC_BASE_URL || '');
  const authToken = String(settings?.env?.ANTHROPIC_AUTH_TOKEN || '');
  assert.ok(rawUrl, 'settings.json 缺少 env.ANTHROPIC_BASE_URL');
  const u = new URL(rawUrl);
  const port = Number(u.port || (u.protocol === 'https:' ? 443 : 80));
  return { url: rawUrl.replace(/\/+$/, ''), host: u.hostname, port, authToken, raw: settings };
}

/** 读取并强制校验激活代理端口落在安全区间（严禁受保护端口） */
export function readSafeActiveProxy(settingsPath, { requireRange = true } = {}) {
  const info = readActiveSettings(settingsPath);
  assert.equal(info.host, '127.0.0.1', `本地代理应仅绑定 127.0.0.1，实际 ${info.host}`);
  assertSafePort(info.port, `激活代理地址 ${info.url}`, { requireRange });
  return info;
}

/** 经公开接口创建并激活一个原生 Gemini Provider，返回 id 与安全代理端口 */
export async function activateGeminiProvider(srv, {
  name = uniq('gem-'),
  baseURL,
  apiKey = 'AIzaSy-r328b-primary-ABCDEF123456',
  apiKeys,
  keyPoolStrategy,
  models = ['gemini-2.5-flash'],
  model,
  requireRange = true,
} = {}) {
  const payload = { name, type: 'gemini', baseURL, apiKey, models };
  if (apiKeys !== undefined) payload.apiKeys = apiKeys;
  if (keyPoolStrategy !== undefined) payload.keyPoolStrategy = keyPoolStrategy;
  const created = await srv.api('POST', '/api/custom-providers', payload);
  assert.equal(created.status, 200, `创建原生 Gemini Provider 应返回 200，实际 ${created.status}: ${created.text}`);
  const id = extractCreatedProvider(created.json)?.id;
  assert.ok(id, `创建结果应含 id: ${created.text}`);
  const switchBody = model ? { id, model } : { id };
  const sw = await srv.api('POST', '/api/provider/switch', switchBody);
  assert.equal(sw.status, 200, `切换原生 Gemini Provider 应返回 200，实际 ${sw.status}: ${sw.text}`);
  assert.equal(sw.json?.ok, true, `切换响应应含 ok:true: ${sw.text}`);
  assert.equal(sw.json?.via, 'gemini-proxy', `切换原生 Gemini 应返回 via="gemini-proxy"，实际 ${JSON.stringify(sw.json)}`);
  const proxy = readSafeActiveProxy(srv.settingsPath, { requireRange });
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

/** 构造 Gemini 原生非流式/流式单帧 JSON */
export function gemResponse(parts, {
  finishReason = 'STOP',
  usageMetadata = { promptTokenCount: 10, candidatesTokenCount: 5 },
  promptFeedback,
  extra = {},
} = {}) {
  const out = {};
  if (parts !== null) {
    out.candidates = [{
      content: { role: 'model', parts },
      ...(finishReason !== undefined ? { finishReason } : {}),
    }];
  }
  if (usageMetadata !== undefined) out.usageMetadata = usageMetadata;
  if (promptFeedback !== undefined) out.promptFeedback = promptFeedback;
  return Object.assign(out, extra);
}

export const gemSse = (obj, eol = '\n') => `data: ${typeof obj === 'string' ? obj : JSON.stringify(obj)}${eol}${eol}`;

/** 提取发往上游的 Gemini 鉴权信息（用于断言 x-goog-api-key vs Bearer 与禁 ?key=） */
export function geminiAuthOf(rec) {
  const xGoog = rec.headers['x-goog-api-key'] ? String(rec.headers['x-goog-api-key']) : null;
  const auth = rec.headers.authorization ? String(rec.headers.authorization) : null;
  const bearer = auth && /^Bearer\s+/i.test(auth) ? auth.replace(/^Bearer\s+/i, '') : null;
  const hasQueryKey = /[?&]key=/i.test(String(rec.url || ''));
  return { xGoog, auth, bearer, key: xGoog || bearer, hasQueryKey };
}

export function httpRequest(port, {
  method = 'POST',
  path: reqPath = '/v1/messages',
  body,
  headers = {},
  timeoutMs = 15_000,
  requireRange = true,
  defaultHeaders = true,
} = {}) {
  assertSafePort(port, 'httpRequest 目标端口', { requireRange });
  const payload = body === undefined
    ? null
    : (Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8'));
  const t0 = performance.now();
  return new Promise((resolve, reject) => {
    let settled = false;
    const reqHeaders = defaultHeaders
      ? {
          'content-type': 'application/json',
          'anthropic-version': '2023-06-01',
          'x-api-key': CLIENT_DUMMY_KEY,
          connection: 'close',
          ...headers,
        }
      : { connection: 'close', ...headers };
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
      let gotResponse = true;
      req._cguiGotResponse = gotResponse;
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
      // 服务端提前返 413 并关闭连接时，写大请求体的客户端可能收到 EPIPE/ECONNRESET，等待已到达的响应结束
      if ((err.code === 'EPIPE' || err.code === 'ECONNRESET') && req._cguiGotResponse) return;
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    if (payload !== null) req.end(payload);
    else req.end();
  });
}

export const httpPost = (port, opts = {}) => httpRequest(port, { method: 'POST', ...opts });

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

/** 从 Anthropic SSE 流中重组成有序内容块与元事件 */
export function reconstructSse(sseText) {
  const events = parseSse(sseText);
  const blocks = new Map();
  const order = [];
  let messageStart = null;
  let messageDelta = null;
  let messageStop = null;
  const errorEvents = [];
  const signatureDeltas = [];
  for (const ev of events) {
    if (ev.event === 'message_start') messageStart = ev.data;
    else if (ev.event === 'message_delta') messageDelta = ev.data;
    else if (ev.event === 'message_stop') messageStop = ev.data;
    else if (ev.event === 'error') errorEvents.push(ev.data);
    else if (ev.event === 'content_block_start') {
      const idx = ev.data?.index;
      const cb = ev.data?.content_block || {};
      const entry = {
        index: idx,
        type: cb.type,
        startBlock: cb,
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
      const d = ev.data?.delta || {};
      if (d.type === 'signature_delta') signatureDeltas.push(ev.data);
      if (!entry) continue;
      if (d.type === 'text_delta') entry.text += String(d.text || '');
      else if (d.type === 'thinking_delta') entry.thinking += String(d.thinking || '');
      else if (d.type === 'input_json_delta') entry.inputJson += String(d.partial_json || '');
    }
  }
  return {
    events,
    blocks: order.map((i) => blocks.get(i)),
    order,
    messageStart,
    messageDelta,
    messageStop,
    errorEvents,
    signatureDeltas,
  };
}

export function assertErrorEnvelope(r, { status, category, retry, subkind, errType }, label) {
  if (status !== undefined) {
    assert.equal(r.status, status, `${label}: HTTP 状态码应为 ${status}，实际 ${r.status}，体=${r.text.slice(0, 320)}`);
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
