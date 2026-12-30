// r361a-rollback-queue-steer-think 纯黑盒验收公共脚手架（零内部模块导入，零内部层 Mock）
// 端口硬隔离：独占端口段 6901–6939，硬拒 6677 / 6689 / 6710 / 8788 / 8789 / 8790 / 8798 / 8799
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
export const FAKE_CF_SCRIPT = path.join(__dirname, 'fake-cloudflared.mjs');

export const PROTECTED_PORTS = new Set([6677, 6689, 6710, 8788, 8789, 8790, 8798, 8799]);
export const PORT_MIN = 6901;
export const PORT_MAX = 6939;

export const WIN_SDK_FAKE_CLI_SKIP = process.platform === 'win32'
  ? 'Windows SDK spawn 仅接受原生 .exe，跳过脚本假 CLI 实时回调子用例'
  : false;

export const TINY_PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAFElEQVR42mP8z8BQz0AEYBxVSF+FABJADveWkH6oAAAAAElFTkSuQmCC',
  'base64',
);

const allocatedPorts = new Set();
const activeChildPids = new Set();

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const uniq = (prefix = '') => `${prefix}${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
export const newUuid = () => crypto.randomUUID();
export const isoAt = (min, sec = 0) => new Date(Date.UTC(2026, 11, 20, 9, min, sec)).toISOString();

export const encodeProjectHash = (dirPath) => {
  let real = dirPath;
  try { real = fs.realpathSync(dirPath); } catch { /* ignore */ }
  return real.replace(/[^a-zA-Z0-9]/g, '-');
};

process.on('exit', () => {
  for (const pid of activeChildPids) {
    try { process.kill(-pid, 'SIGKILL'); } catch { /* ignore */ }
    try { process.kill(pid, 'SIGKILL'); } catch { /* ignore */ }
  }
});

export function assertSafePort(port, label = 'port') {
  const n = Number(port);
  assert.ok(Number.isInteger(n) && n > 0 && n < 65536, `${label}: 非法端口 ${port}`);
  assert.ok(!PROTECTED_PORTS.has(n), `${label}: 硬拒绝受保护端口 ${n}`);
  assert.ok(n >= PORT_MIN && n <= PORT_MAX, `${label}: 端口须位于 ${PORT_MIN}–${PORT_MAX}，实际 ${n}`);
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

export async function waitFor(fn, timeoutMs = 15_000, stepMs = 80) {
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
  const pf = process.env.R361A_PIDFILE;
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

export function makeRunDir(tag = 'run') {
  const rootEnv = process.env.R361A_RUN_ROOT;
  const base = (rootEnv && fs.existsSync(rootEnv))
    ? rootEnv
    : (fs.existsSync('/private/var/tmp') ? '/private/var/tmp' : fs.realpathSync(os.tmpdir()));
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(base, `cgui-r361a-${tag}-`)));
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
  try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 }); } catch { /* ignore */ }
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
    'CF-Ray': `r361a-${crypto.randomBytes(4).toString('hex')}-HKG`,
    'CF-Connecting-IP': cfIp,
    'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15',
  };
  if (visitorScheme !== null) h['CF-Visitor'] = JSON.stringify({ scheme: visitorScheme });
  if (origin !== null) h.Origin = origin;
  if (cookie) h.Cookie = cookie;
  return { ...h, ...extra };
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
        try { json = JSON.parse(text); } catch { /* non-json */ }
        resolve({ status: res.statusCode, headers: res.headers, buf, text, json });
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

export function parseAuthCookie(headers) {
  const raw = headers?.['set-cookie'];
  const list = Array.isArray(raw) ? raw : (raw ? [raw] : []);
  const line = list.find((c) => /cgui_token=|cgui_session=|session=/i.test(c)) || list[0] || '';
  if (!line) return null;
  const first = line.split(';')[0] || '';
  return first.includes('=') ? first.trim() : null;
}

/** 透明公网边缘反向代理：把浏览器请求透传为 Cloudflare 托管隧道流量（支持带或不带预置 Cookie）。 */
export async function startTunnelEdgeProxy(serverPort, tunnelHost, { cfIp = '203.0.113.88', cookie = null } = {}) {
  assertSafePort(serverPort, 'edge proxy upstream');
  const proxyPort = await findFreePort('127.0.0.1');
  const activeSockets = new Set();
  const trackSocket = (sock) => {
    if (!sock) return;
    activeSockets.add(sock);
    sock.once('close', () => activeSockets.delete(sock));
  };

  const server = http.createServer((req, res) => {
    const fwdHeaders = { ...req.headers };
    delete fwdHeaders['accept-encoding'];
    fwdHeaders.host = tunnelHost;
    fwdHeaders['cf-ray'] = `r361a-edge-${crypto.randomBytes(3).toString('hex')}-HKG`;
    fwdHeaders['cf-connecting-ip'] = cfIp;
    fwdHeaders['cf-visitor'] = JSON.stringify({ scheme: 'https' });
    if (fwdHeaders.origin) fwdHeaders.origin = `https://${tunnelHost}`;
    if (fwdHeaders.referer) {
      fwdHeaders.referer = fwdHeaders.referer.replace(/^https?:\/\/[^/]+/i, `https://${tunnelHost}`);
    }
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
      const outHeaders = { ...upRes.headers };
      if (outHeaders['set-cookie']) {
        const list = Array.isArray(outHeaders['set-cookie']) ? outHeaders['set-cookie'] : [outHeaders['set-cookie']];
        outHeaders['set-cookie'] = list.map((c) => c.replace(/;\s*Secure\b/gi, ''));
      }
      res.writeHead(upRes.statusCode || 502, outHeaders);
      upRes.pipe(res);
    });
    up.on('error', (err) => {
      if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain' });
      res.end(String(err.message || err));
    });
    req.pipe(up);
  });

  server.on('connection', trackSocket);
  server.on('upgrade', (req, socket, head) => {
    trackSocket(socket);
    const upSock = net.connect(serverPort, '127.0.0.1', () => {
      const lines = [`${req.method} ${req.url} HTTP/${req.httpVersion}`];
      const hdrs = { ...req.headers };
      hdrs.host = tunnelHost;
      hdrs['cf-ray'] = `r361a-ws-${crypto.randomBytes(3).toString('hex')}-HKG`;
      hdrs['cf-connecting-ip'] = cfIp;
      hdrs['cf-visitor'] = JSON.stringify({ scheme: 'https' });
      if (hdrs.origin) hdrs.origin = `https://${tunnelHost}`;
      if (cookie) hdrs.cookie = hdrs.cookie ? `${cookie}; ${hdrs.cookie}` : cookie;
      for (const [k, v] of Object.entries(hdrs)) {
        if (v !== undefined) lines.push(`${k}: ${Array.isArray(v) ? v.join(', ') : v}`);
      }
      upSock.write(`${lines.join('\r\n')}\r\n\r\n`);
      if (head && head.length) upSock.write(head);
      upSock.pipe(socket);
      socket.pipe(upSock);
    });
    trackSocket(upSock);
    upSock.on('error', () => socket.destroy());
    socket.on('error', () => upSock.destroy());
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(proxyPort, '127.0.0.1', resolve);
  });

  return {
    port: proxyPort,
    base: `http://127.0.0.1:${proxyPort}`,
    async stop() {
      for (const s of activeSockets) {
        try { s.destroy(); } catch { /* ignore */ }
      }
      await new Promise((resolve) => server.close(() => resolve()));
      releasePort(proxyPort);
    },
  };
}

/** 构造 CLI 2.1.358 外部写盘 JSONL 记录集合。 */
export function makeBuilders(base) {
  const USAGE = { input_tokens: 140, output_tokens: 48, cache_read_input_tokens: 2400, cache_creation_input_tokens: 120 };
  const user = (uuid, parent, content, ts, extra = {}) => ({
    ...base,
    parentUuid: parent,
    promptId: newUuid(),
    type: 'user',
    message: { role: 'user', content },
    uuid,
    timestamp: ts,
    permissionMode: 'default',
    ...extra,
  });
  const asst = (uuid, parent, text, ts, msgId, extraBlocks = []) => ({
    ...base,
    parentUuid: parent,
    type: 'assistant',
    uuid,
    timestamp: ts,
    requestId: `req_${uuid}`,
    message: {
      model: 'claude-sonnet-4-6',
      id: msgId || `msg_${uuid}`,
      type: 'message',
      role: 'assistant',
      content: [...extraBlocks, ...(text ? [{ type: 'text', text }] : [])],
      stop_reason: 'end_turn',
      stop_sequence: null,
      usage: USAGE,
    },
  });
  const toolUse = (uuid, parent, toolId, ts, { name = 'Bash', input = { command: 'echo hi' }, msgId, preBlocks = [] } = {}) => ({
    ...base,
    parentUuid: parent,
    type: 'assistant',
    uuid,
    timestamp: ts,
    requestId: `req_${uuid}`,
    message: {
      model: 'claude-sonnet-4-6',
      id: msgId || `msg_${uuid}`,
      type: 'message',
      role: 'assistant',
      content: [...preBlocks, { type: 'tool_use', id: toolId, name, input }],
      stop_reason: 'tool_use',
      stop_sequence: null,
      usage: USAGE,
    },
  });
  const toolResult = (uuid, parent, toolId, ts, { content = 'hi', isError = false } = {}) => ({
    ...base,
    parentUuid: parent,
    type: 'user',
    uuid,
    timestamp: ts,
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolId, content, is_error: isError }] },
    toolUseResult: { stdout: content },
  });
  const queued = (uuid, parent, sourceUuid, promptText, ts) => ({
    ...base,
    parentUuid: parent,
    type: 'attachment',
    uuid,
    timestamp: ts,
    attachment: { type: 'queued_command', prompt: promptText, source_uuid: sourceUuid, commandMode: 'prompt', timestamp: ts },
  });
  const hookSuccess = (uuid, parent, ts, hookName = 'PostToolUse') => ({
    ...base,
    parentUuid: parent,
    type: 'attachment',
    uuid,
    timestamp: ts,
    attachment: { type: 'hook_success', hookName, output: '' },
  });
  const skillListing = (uuid, parent, ts) => ({
    ...base,
    parentUuid: parent,
    type: 'attachment',
    uuid,
    timestamp: ts,
    attachment: { type: 'skill_listing', skills: [] },
  });
  const mcpDelta = (uuid, parent, ts) => ({
    ...base,
    parentUuid: parent,
    type: 'attachment',
    uuid,
    timestamp: ts,
    attachment: { type: 'mcp_instructions_delta', delta: '' },
  });
  const stopHookSummary = (uuid, parent, ts) => ({
    ...base,
    parentUuid: parent,
    type: 'system',
    subtype: 'stop_hook_summary',
    uuid,
    timestamp: ts,
    hookCount: 1,
  });
  const boundary = (uuid, ts, parent = null) => ({
    ...base,
    parentUuid: parent,
    type: 'system',
    subtype: 'compact_boundary',
    uuid,
    timestamp: ts,
    content: 'Conversation compacted',
    isMeta: false,
    compactMetadata: { trigger: 'manual', preTokens: 1200 },
  });
  const summary = (uuid, parent, ts) => ({
    ...base,
    parentUuid: parent,
    type: 'user',
    uuid,
    timestamp: ts,
    isCompactSummary: true,
    message: { role: 'user', content: '摘要：之前的对话已压缩。' },
  });
  const droppedInterrupt = (uuid, parent, droppedPromptUuids, ts) => ({
    ...base,
    parentUuid: parent,
    type: 'user',
    uuid,
    timestamp: ts,
    message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user]' }] },
    droppedPromptUuids: Array.isArray(droppedPromptUuids) ? droppedPromptUuids : [droppedPromptUuids],
  });
  const enq = (content, ts) => ({ type: 'queue-operation', operation: 'enqueue', timestamp: ts, sessionId: base.sessionId, content });
  const deq = (ts) => ({ type: 'queue-operation', operation: 'dequeue', timestamp: ts, sessionId: base.sessionId });
  return {
    user, asst, toolUse, toolResult, queued, hookSuccess, skillListing, mcpDelta,
    stopHookSummary, boundary, summary, droppedInterrupt, enq, deq,
  };
}

export async function startIsolatedServer({
  tag = 'r361a',
  enableFakeCloudflared = true,
  initialPrefs = null,
  omitPrefsFile = false,
  corruptPrefsFile = false,
  extraEnv = {},
} = {}) {
  const runDir = makeRunDir(tag);
  const home = path.join(runDir, 'home');
  const tmpDir = path.join(runDir, 'tmp');
  const ctl = path.join(runDir, 'ctl');
  const fakebin = path.join(runDir, 'fakebin');
  const wsRoot = path.join(runDir, 'workspaces');
  const cfStatePath = path.join(ctl, 'fake-cf-state.json');

  const prefsPath = path.join(home, '.claude-gui', 'prefs.json');
  if (corruptPrefsFile) {
    fs.writeFileSync(prefsPath, '{ broken-json :::', 'utf8');
  } else if (!omitPrefsFile) {
    let ver = '0.0.0';
    try { ver = JSON.parse(fs.readFileSync(path.join(WORKTREE, 'package.json'), 'utf8')).version || ver; } catch { /* ignore */ }
    fs.writeFileSync(prefsPath, `${JSON.stringify({ releaseNotesSeen: ver, ...(initialPrefs || {}) }, null, 2)}\n`);
  }

  fs.writeFileSync(path.join(home, '.claude-gui', 'permission-guide-shown.flag'), `${new Date().toISOString()}\n`);
  fs.writeFileSync(path.join(home, '.claude', 'settings.json'), `${JSON.stringify({ model: 'claude-sonnet-4-6', env: {} }, null, 2)}\n`);
  fs.writeFileSync(path.join(home, '.claude.json'), `${JSON.stringify({ hasCompletedOnboarding: true, mcpServers: {}, projects: {} }, null, 2)}\n`);

  const cliShim = writeShim(fakebin, 'claude', FAKE_CLAUDE_SCRIPT, {
    R361A_CTL_DIR: ctl,
    ...(process.env.R361A_PIDFILE ? { R361A_PIDFILE: process.env.R361A_PIDFILE } : {}),
  });
  fs.writeFileSync(path.join(home, '.claude-gui', 'claude-bin.json'), `${JSON.stringify({ path: cliShim }, null, 2)}\n`);

  if (enableFakeCloudflared) {
    fs.writeFileSync(cfStatePath, JSON.stringify({ mode: 'quick-ok' }));
    writeShim(fakebin, 'cloudflared', FAKE_CF_SCRIPT, {
      R361A_FAKE_CF_STATE: cfStatePath,
      ...(process.env.R361A_PIDFILE ? { R361A_PIDFILE: process.env.R361A_PIDFILE } : {}),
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
  let serverEpoch = null;

  const launch = async () => {
    port = await findFreePort();
    oaPort = await findFreePort();
    anPort = await findFreePort();
    gmPort = await findFreePort();
    logPath = path.join(runDir, `server-${port}.log`);
    logFd = fs.openSync(logPath, 'a');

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
      R361A_CTL_DIR: ctl,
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

    const health = await waitFor(async () => {
      if (child.exitCode !== null) return null;
      const r = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(1500) });
      if (!r.ok) return null;
      return r.json().catch(() => ({ ok: true }));
    }, 25_000, 100);

    if (!health) {
      let logTail = '';
      try { logTail = fs.readFileSync(logPath, 'utf8').slice(-1800); } catch { /* ignore */ }
      throw new Error(`隔离后端启动失败 (port=${port}, exit=${child?.exitCode}):\n${logTail}`);
    }
    serverEpoch = health.serverEpoch || null;

    if (!omitPrefsFile && !corruptPrefsFile) {
      await fetch(`${base}/api/onboarding/dismiss`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ mode: 'dismiss' }),
        signal: AbortSignal.timeout(3000),
      }).catch(() => {});
      await fetch(`${base}/api/prefs/stall-timeout`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ value: 'never' }),
        signal: AbortSignal.timeout(3000),
      }).catch(() => {});
    }
  };

  const stopChildOnly = async () => {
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
    if (logFd !== null) {
      try { fs.closeSync(logFd); } catch { /* ignore */ }
      logFd = null;
    }
    const cliPidFile = path.join(ctl, 'cli-pids.log');
    if (fs.existsSync(cliPidFile)) {
      const lines = fs.readFileSync(cliPidFile, 'utf8').split('\n').filter(Boolean);
      for (const l of lines) {
        const p = Number(l.trim().split(/\s+/).at(-1));
        if (Number.isInteger(p) && p > 1) {
          try { process.kill(p, 'SIGKILL'); } catch { /* exited */ }
        }
      }
      try { fs.writeFileSync(cliPidFile, ''); } catch { /* ignore */ }
    }
    for (const p of [port, oaPort, anPort, gmPort]) {
      if (p) releasePort(p);
    }
    port = oaPort = anPort = gmPort = null;
    child = null;
  };

  await launch();

  const readJsonl = (file) => {
    try {
      return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => {
        try { return JSON.parse(l); } catch { return null; }
      }).filter(Boolean);
    } catch { return []; }
  };

  const inst = {
    runDir,
    home,
    ctl,
    wsRoot,
    prefsPath,
    get port() { return port; },
    get base() { return base; },
    get serverEpoch() { return serverEpoch; },

    createWorkspace(name = 'ws', { initGit = false } = {}) {
      const dir = fs.realpathSync(fs.mkdtempSync(path.join(wsRoot, `${name}-`)));
      const hash = encodeProjectHash(dir);
      const pDir = path.join(home, '.claude', 'projects', hash);
      fs.mkdirSync(pDir, { recursive: true });
      fs.writeFileSync(path.join(pDir, '.cgui-meta.json'), `${JSON.stringify({ cwd: dir, addedAt: Date.now() })}\n`);
      fs.writeFileSync(path.join(dir, 'note.txt'), 'v0\n');
      if (initGit) {
        const gitEnv = {
          ...process.env,
          GIT_AUTHOR_NAME: 'r361a',
          GIT_AUTHOR_EMAIL: 'r361a@local.test',
          GIT_COMMITTER_NAME: 'r361a',
          GIT_COMMITTER_EMAIL: 'r361a@local.test',
        };
        try {
          execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir, env: gitEnv, stdio: 'ignore' });
          execFileSync('git', ['add', '.'], { cwd: dir, env: gitEnv, stdio: 'ignore' });
          execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: dir, env: gitEnv, stdio: 'ignore' });
        } catch { /* ignore */ }
      }
      const cjPath = path.join(home, '.claude.json');
      const cj = JSON.parse(fs.readFileSync(cjPath, 'utf8'));
      cj.projects = cj.projects || {};
      cj.projects[dir] = { ...(cj.projects[dir] || {}), hasTrustDialogAccepted: true };
      fs.writeFileSync(cjPath, `${JSON.stringify(cj, null, 2)}\n`);
      const trustFile = path.join(home, '.claude-gui', 'workspace-trust.json');
      let tObj = {};
      try { tObj = JSON.parse(fs.readFileSync(trustFile, 'utf8')) || {}; } catch { /* ignore */ }
      if (!Array.isArray(tObj.ccGui)) tObj.ccGui = [];
      if (!tObj.ccGui.includes(dir)) tObj.ccGui.push(dir);
      fs.writeFileSync(trustFile, `${JSON.stringify(tObj, null, 2)}\n`);
      return { cwd: dir, hash, pDir, name: path.basename(dir), note: path.join(dir, 'note.txt') };
    },

    writeSession(ws, { sid = newUuid(), title = null, buildLines } = {}) {
      const baseFields = { isSidechain: false, userType: 'external', entrypoint: 'sdk-cli', cwd: ws.cwd, sessionId: sid, version: '2.1.358', gitBranch: '' };
      const mk = makeBuilders(baseFields);
      const u0 = newUuid();
      const a0 = newUuid();
      const ctx = { sid, cwd: ws.cwd, hash: ws.hash, workspaceName: ws.name, note: ws.note, base: baseFields, mk, u0, a0, file: path.join(ws.pDir, `${sid}.jsonl`), title };
      const built = buildLines ? buildLines(ctx) : [
        mk.user(u0, null, '初始历史提问', isoAt(1, 0)),
        mk.asst(a0, u0, 'R361A_INIT_REPLY', isoAt(1, 5)),
      ];
      const recs = Array.isArray(built) ? built : built.recs;
      const meta = Array.isArray(built) ? {} : built;
      const all = [...recs];
      if (title && !all.some((l) => l && l.type === 'custom-title')) {
        all.push({ type: 'custom-title', customTitle: title, sessionId: sid });
      }
      fs.writeFileSync(ctx.file, `${all.map((l) => JSON.stringify(l)).join('\n')}\n`);
      return { ...ctx, ...meta };
    },

    readRecords: (sess) => readJsonl(sess.file),
    readRaw: (sess) => fs.readFileSync(sess.file, 'utf8'),
    appendRecords: (sess, recs) => fs.appendFileSync(sess.file, `${recs.map((l) => JSON.stringify(l)).join('\n')}\n`),

    rewindFile: (sid) => path.join(home, '.claude-gui', 'rewind-points', `${sid}.json`),
    readRewindPoint(sid) {
      try { return JSON.parse(fs.readFileSync(inst.rewindFile(sid), 'utf8')); } catch { return null; }
    },

    setScenario(wsName, scenario) {
      const target = wsName ? path.join(ctl, `scenario-${wsName}.json`) : path.join(ctl, 'scenario.json');
      fs.writeFileSync(target, `${JSON.stringify(scenario, null, 2)}\n`);
    },
    touchGate(wsName, gateName) {
      fs.writeFileSync(path.join(ctl, `gate-${gateName}-${wsName}`), `${Date.now()}\n`);
    },
    clearGate(wsName, gateName) {
      try { fs.unlinkSync(path.join(ctl, `gate-${gateName}-${wsName}`)); } catch { /* ignore */ }
    },
    hasFlag: (wsName, flagName) => fs.existsSync(path.join(ctl, `flag-${flagName}-${wsName}`)),
    clearFlag(wsName, flagName) {
      try { fs.unlinkSync(path.join(ctl, `flag-${flagName}-${wsName}`)); } catch { /* ignore */ }
    },
    waitFlag: (wsName, flagName, timeoutMs = 20_000) => waitFor(() => inst.hasFlag(wsName, flagName), timeoutMs, 50),
    abortWs(wsName) {
      try { fs.writeFileSync(path.join(ctl, `abort-${wsName}`), `${Date.now()}\n`); } catch { /* ignore */ }
    },
    clearAbort(wsName) {
      try { fs.unlinkSync(path.join(ctl, `abort-${wsName}`)); } catch { /* ignore */ }
    },

    stdinLog: (wsName) => readJsonl(path.join(ctl, `stdin-${wsName}.jsonl`)),
    launchLog: (wsName) => readJsonl(path.join(ctl, `launch-${wsName}.jsonl`)),
    controlLog: (wsName) => readJsonl(path.join(ctl, `control-${wsName}.jsonl`)),
    foldedLog: (wsName) => readJsonl(path.join(ctl, `folded-${wsName}.jsonl`)),

    argValue(argv, name) {
      const i = argv.indexOf(name);
      if (i >= 0) return argv[i + 1];
      const eq = argv.find((a) => a.startsWith(`${name}=`));
      return eq === undefined ? undefined : eq.slice(name.length + 1);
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
      const text = await res.text();
      let json = null;
      try { json = JSON.parse(text); } catch { /* non-json */ }
      return { status: res.status, headers: res.headers, json, text };
    },

    async chat(sess, prompt, extra = {}) {
      return inst.api('POST', '/api/chat', {
        prompt,
        clientTurnId: `ct${crypto.randomBytes(5).toString('hex')}`,
        serverEpoch,
        sessionId: sess.sid,
        cwd: sess.cwd,
        model: 'claude-sonnet-4-6',
        permissionMode: 'default',
        globalRead: true,
        keepAlive: true,
        promptSuggestions: 'off',
        ...extra,
      });
    },

    async trim(sess, body) {
      return inst.api('POST', `/api/sessions/${sess.sid}/trim`, { projectHash: sess.hash, ...body });
    },

    async previewAndCommit(sess, anchor, extra = {}) {
      const retrying = async (fn, ms = 10_000) => {
        const end = Date.now() + ms;
        let r = await fn();
        while (r.status === 409 && r.json?.code === 'SESSION_RUNNING' && Date.now() < end) {
          await sleep(250);
          r = await fn();
        }
        return r;
      };
      const pv = await retrying(() => inst.trim(sess, { ...anchor, dryRun: true, ...extra }));
      if (pv.status !== 200) return { pv, sub: null };
      const { probe: _probe, ...rest } = extra;
      const sub = await retrying(() => inst.trim(sess, {
        ...anchor,
        ...rest,
        dryRun: false,
        baseVersion: pv.json.baseVersion,
        previewToken: pv.json.previewToken,
      }));
      return { pv, sub };
    },

    async messages(sess, qs = '') {
      return inst.api('GET', `/api/sessions/${sess.sid}/messages?projectHash=${encodeURIComponent(sess.hash)}${qs}`);
    },

    connectWs() {
      return new Promise((resolve, reject) => {
        const events = [];
        const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
        ws.on('message', (data) => {
          try { events.push(JSON.parse(String(data))); } catch { /* ignore */ }
        });
        ws.once('open', () => resolve({
          ws,
          events,
          waitEvent: (pred, timeoutMs = 5000) => waitFor(() => events.find(pred) || null, timeoutMs, 40),
          close: () => { try { ws.close(); } catch { /* ignore */ } },
        }));
        ws.once('error', reject);
      });
    },

    async startTunnelAndLogin(accessProfile, slug, password = 'R361A!GatePass#2026', cfIp = '203.0.113.61') {
      await inst.api('POST', '/api/tunnel/password', { password, revokeExistingSessions: true });
      await inst.api('POST', '/api/tunnel/emergency-stop').catch(() => {});
      fs.writeFileSync(cfStatePath, JSON.stringify({ mode: 'quick-ok', slug }));
      const st = await inst.api('POST', '/api/tunnel/start', { mode: 'quick', accessProfile });
      assert.equal(st.status, 200, `启动 ${accessProfile} 隧道应返 200: ${st.text}`);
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
        password,
        cfIp,
        headers: (extra = {}) => tunnelHeaders(hostname, { cfIp, cookie, extra }),
        anonHeaders: (extra = {}) => tunnelHeaders(hostname, { cfIp, cookie: null, extra }),
      };
    },

    async stopAllChats() {
      const act = await inst.api('GET', '/api/chat/active').catch(() => null);
      const list = Array.isArray(act?.json) ? act.json : (act?.json?.sessions || []);
      for (const item of list) {
        const pid = item?.pid || item?.id;
        if (pid) {
          await inst.api('POST', `/api/chat/${encodeURIComponent(pid)}/stop`, { cancelQueued: true }).catch(() => {});
        }
      }
    },

    async restart() {
      await stopChildOnly();
      await launch();
    },

    async stop() {
      await inst.stopAllChats().catch(() => {});
      await stopChildOnly();
      rmDirSafe(runDir);
    },
  };

  return inst;
}
