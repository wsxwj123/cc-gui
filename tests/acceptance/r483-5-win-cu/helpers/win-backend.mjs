// r483-5 隔离模拟 win32 后端驱动器：纯黑盒通过 HTTP / WS / MCP stdio 驱动 server/index.js。
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import WebSocket from 'ws';
import { SUITE_DIR, WORKTREE } from './module-loader.mjs';
import { pretrustWorkspace } from '../../pretrust.mjs';

export const FORBIDDEN_PORTS = new Set([6677, 6689, 6710, 8788, 8789, 8798, 8799]);
const PRELOAD_PATH = path.join(SUITE_DIR, 'helpers', 'win-env-preload.mjs');
const FAKE_DRIVER_PATH = path.join(SUITE_DIR, 'helpers', 'fake-driver.mjs');
const FAKE_CLAUDE_PATH = path.join(SUITE_DIR, 'helpers', 'fake-claude.mjs');

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const uniq = (p = '') => `${p}${Date.now().toString(36).slice(-5)}${crypto.randomBytes(2).toString('hex')}`;

export async function waitFor(fn, timeoutMs = 15_000, stepMs = 120) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const v = await fn();
      if (v) return v;
    } catch { /* retry */ }
    if (Date.now() >= deadline) return null;
    await sleep(stepMs);
  }
}

export async function pickFreePort() {
  for (let i = 0; i < 30; i += 1) {
    const port = await new Promise((resolve, reject) => {
      const srv = net.createServer();
      srv.unref();
      srv.on('error', reject);
      srv.listen(0, '127.0.0.1', () => {
        const addr = srv.address();
        const p = typeof addr === 'object' && addr ? addr.port : 0;
        srv.close(() => resolve(p));
      });
    });
    if (port > 1024 && !FORBIDDEN_PORTS.has(port)) return port;
  }
  throw new Error('未能分配非受保护的空闲本地端口');
}

function recordPid(label, pid) {
  const pidfile = process.env.R483_PIDFILE;
  if (!pidfile || !pid) return;
  try { fs.appendFileSync(pidfile, `${label} ${pid}\n`); } catch { /* ignore */ }
}

function readJsonLines(file) {
  try {
    return fs.readFileSync(file, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => { try { return JSON.parse(line); } catch { return null; } })
      .filter(Boolean);
  } catch {
    return [];
  }
}

function parseMcpFromArgv(argv) {
  let cfg = null;
  for (let i = 0; i < argv.length; i += 1) {
    let raw = null;
    if (argv[i] === '--mcp-config' || argv[i] === '--mcpConfig') raw = argv[i + 1];
    else if (typeof argv[i] === 'string' && argv[i].startsWith('--mcp-config=')) raw = argv[i].slice('--mcp-config='.length);
    if (!raw) continue;
    let text = raw;
    if (!raw.trim().startsWith('{') && fs.existsSync(raw)) {
      try { text = fs.readFileSync(raw, 'utf8'); } catch { text = ''; }
    }
    try {
      const parsed = JSON.parse(text);
      if (parsed && parsed.mcpServers) cfg = parsed;
    } catch { /* ignore */ }
  }
  return cfg;
}

export async function httpRequest(base, method, urlPath, body, { token, accessToken, timeoutMs = 30_000 } = {}) {
  const headers = {};
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (token) headers['x-cgui-grant-token'] = token;
  if (accessToken) headers['X-CGUI-CU-Access'] = accessToken;
  const fullPath = urlPath.startsWith('/api/') || urlPath === '/api'
    ? urlPath
    : `/api${urlPath.startsWith('/') ? urlPath : `/${urlPath}`}`;
  const res = await fetch(`${base}${fullPath}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* non-json */ }
  return { status: res.status, body: json, text };
}

export function fetchWsGrantToken(base, timeoutMs = 8_000) {
  const u = new URL(base);
  return new Promise((resolve, reject) => {
    let settled = false;
    let ws = null;
    const finish = (err, tok) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { ws?.terminate(); } catch { /* ignore */ }
      if (err) reject(new Error(`获取 cu:grant-token 失败: ${err}`));
      else resolve(tok);
    };
    const timer = setTimeout(() => finish(`${timeoutMs}ms 内未收到 cu:grant-token`), timeoutMs);
    ws = new WebSocket(`ws://${u.host}/ws`, { origin: `http://${u.host}` });
    ws.on('message', (d) => {
      let j;
      try { j = JSON.parse(d.toString()); } catch { return; }
      if (j?.type === 'cu:grant-token' && typeof j.token === 'string') finish(null, j.token);
    });
    ws.on('error', (e) => finish(e.message));
    ws.on('close', (code) => finish(`连接关闭 (${code})`));
  });
}

export function openWsEvents(base) {
  const u = new URL(base);
  const events = [];
  const waiters = [];
  const ws = new WebSocket(`ws://${u.host}/ws`, { origin: `http://${u.host}` });
  ws.on('message', (d) => {
    let j;
    try { j = JSON.parse(d.toString()); } catch { return; }
    events.push(j);
    for (let i = waiters.length - 1; i >= 0; i -= 1) {
      const w = waiters[i];
      if (w.pred(j)) {
        clearTimeout(w.timer);
        waiters.splice(i, 1);
        w.resolve(j);
      }
    }
  });
  return {
    events,
    ready: new Promise((resolve, reject) => {
      ws.once('open', resolve);
      ws.once('error', reject);
    }),
    waitFor(pred, timeoutMs = 10_000) {
      const hit = events.find(pred);
      if (hit) return Promise.resolve(hit);
      return new Promise((resolve) => {
        const w = { pred, resolve };
        w.timer = setTimeout(() => {
          const idx = waiters.indexOf(w);
          if (idx >= 0) waiters.splice(idx, 1);
          resolve(null);
        }, timeoutMs);
        waiters.push(w);
      });
    },
    close() {
      for (const w of waiters) { clearTimeout(w.timer); w.resolve(null); }
      waiters.length = 0;
      try { ws.terminate(); } catch { /* ignore */ }
    },
  };
}

export function startAccessClient(envVars) {
  const script = path.join(WORKTREE, 'server', 'computer-use', 'access-server.js');
  if (!fs.existsSync(script)) throw new Error(`缺少 ${script}`);
  const child = spawn(process.execPath, [script], {
    env: { ...process.env, ...envVars },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  recordPid('access-server', child.pid);
  let buf = '';
  let seq = 0;
  let stderr = '';
  const pending = new Map();
  child.stderr.on('data', (c) => { stderr += c.toString(); });
  child.stdout.on('data', (c) => {
    buf += c.toString();
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      if (msg.id !== undefined && pending.has(msg.id)) {
        const entry = pending.get(msg.id);
        clearTimeout(entry.timer);
        pending.delete(msg.id);
        entry.resolve(msg);
      }
    }
  });
  const rpc = (method, params, timeoutMs = 20_000) => new Promise((resolve, reject) => {
    seq += 1;
    const id = seq;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`access-server ${method} 超时; stderr=${stderr.slice(0, 300)}`));
    }, timeoutMs);
    pending.set(id, { resolve, timer });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
  return {
    child,
    get stderr() { return stderr; },
    async initialize() {
      await rpc('initialize', {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'r483-5-acceptance', version: '1.0.0' },
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
    },
    async callTool(name, args, timeoutMs = 20_000) {
      const r = await rpc('tools/call', { name, arguments: args }, timeoutMs);
      return r.result || r.error || r;
    },
    close() {
      for (const [, entry] of pending) clearTimeout(entry.timer);
      pending.clear();
      try { child.kill('SIGTERM'); } catch { /* ignore */ }
    },
  };
}

/**
 * 启动一个隔离的模拟 win32 后端实例（动态空闲端口 + 独立短临时家目录 + 虚拟 Windows 边界预加载）。
 */
export async function startWinBackend(label, scenario = {}) {
  const port = await pickFreePort();
  if (FORBIDDEN_PORTS.has(port)) throw new Error(`禁止使用受保护端口 ${port}`);

  const baseRoot = process.env.R483_SHORT_ROOT && fs.existsSync(process.env.R483_SHORT_ROOT)
    ? process.env.R483_SHORT_ROOT
    : fs.mkdtempSync(path.join('/tmp', 'r483i-'));
  const root = path.join(fs.realpathSync(baseRoot), `${label}-${uniq()}`);
  const home = path.join(root, 'home');
  const fakebin = path.join(root, 'fakebin');
  const claudeCtl = path.join(home, 'fake-claude');
  const pipeDir = path.join(root, 'pipes');
  const runtimeDir = path.join(home, '.claude-gui', 'cu-runtime');
  const scenarioFile = path.join(root, 'scenario.json');
  const fsLogFile = path.join(root, 'fs-access.jsonl');
  const cmdLogFile = path.join(root, 'cmd.jsonl');
  const logPath = path.join(root, 'server.log');

  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  fs.mkdirSync(path.join(home, '.claude-gui'), { recursive: true });
  fs.mkdirSync(claudeCtl, { recursive: true });
  fs.mkdirSync(fakebin, { recursive: true });
  fs.mkdirSync(pipeDir, { recursive: true });

  fs.chmodSync(FAKE_DRIVER_PATH, 0o755);
  fs.chmodSync(FAKE_CLAUDE_PATH, 0o755);

  // 准备 fake claude shim（兼容 POSIX 与 win32 扩展名探测）
  const shimContent = `#!/bin/sh\nexec "${process.execPath}" "${FAKE_CLAUDE_PATH}" "$@"\n`;
  for (const name of ['claude', 'claude.cmd', 'claude.exe']) {
    const p = path.join(fakebin, name);
    fs.writeFileSync(p, shimContent, { mode: 0o755 });
  }

  fs.writeFileSync(path.join(home, '.claude-gui', 'network.json'), JSON.stringify({ host: '127.0.0.1' }));
  fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ hasCompletedOnboarding: true, projects: {} }, null, 2));
  fs.writeFileSync(scenarioFile, JSON.stringify(scenario, null, 2));
  fs.writeFileSync(fsLogFile, '');
  fs.writeFileSync(cmdLogFile, '');

  const env = { ...process.env };
  for (const k of Object.keys(env)) {
    if (/^(ANTHROPIC_|CLAUDE_CODE_|CU_ALLOW_|http_proxy|https_proxy|HTTP_PROXY|HTTPS_PROXY|ALL_PROXY|all_proxy)/.test(k)) {
      delete env[k];
    }
  }
  const preloadUrl = pathToFileURL(PRELOAD_PATH).href;
  Object.assign(env, {
    HOME: home,
    USERPROFILE: home,
    CU_TEST_HOME: home,
    HOST: '127.0.0.1',
    PORT: String(port),
    NO_PROXY: '127.0.0.1,localhost',
    no_proxy: '127.0.0.1,localhost',
    // 同时兼容模拟 win32 下按 ';' 切 PATH 与 macOS 内核按 ':' 查 PATH
    PATH: `${fakebin};:${fakebin}:${process.env.PATH || ''}`,
    CGUI_FAKE_CLAUDE_DIR: claudeCtl,
    CGUI_DISABLE_FILE_WATCHER: '1',
    CCGUI_CUA_DRIVER: FAKE_DRIVER_PATH,
    R483_WIN_SCENARIO: scenarioFile,
    R483_WIN_FS_LOG: fsLogFile,
    R483_WIN_CMD_LOG: cmdLogFile,
    R483_PIPE_DIR: pipeDir,
    R483_FAKE_CLAUDE_BIN: path.join(fakebin, 'claude'),
  });

  const outFd = fs.openSync(logPath, 'w');
  const child = spawn(process.execPath, ['--import', preloadUrl, path.join(WORKTREE, 'server', 'index.js')], {
    cwd: root,
    env,
    stdio: ['ignore', outFd, outFd],
    detached: false,
  });
  recordPid(`backend-${label}`, child.pid);

  const base = `http://127.0.0.1:${port}`;
  const ready = await waitFor(async () => {
    const r = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(1500) });
    return r.ok;
  }, 25_000, 150);

  if (!ready) {
    let tail = '';
    try { tail = fs.readFileSync(logPath, 'utf8').slice(-1000); } catch { /* ignore */ }
    try { child.kill('SIGKILL'); } catch { /* ignore */ }
    try { fs.closeSync(outFd); } catch { /* ignore */ }
    throw new Error(`模拟 win32 后端 ${label} (端口 ${port}) 启动失败:\n${tail}`);
  }

  const inst = {
    label,
    port,
    base,
    root,
    home,
    runtimeDir,
    logPath,
    child,
    http: (method, urlPath, body, opts) => httpRequest(base, method, urlPath, body, opts),
    grantToken: () => fetchWsGrantToken(base),
    wsEvents: () => openWsEvents(base),
    setScenario(next) { fs.writeFileSync(scenarioFile, JSON.stringify(next, null, 2)); },
    readFsLog: () => readJsonLines(fsLogFile),
    clearFsLog: () => { fs.writeFileSync(fsLogFile, ''); },
    readCmdLog: () => readJsonLines(cmdLogFile),
    async startAccessSession(tag = 'sess') {
      const rawCwd = path.join(home, 'work', `ws-${tag}-${uniq()}`);
      fs.mkdirSync(rawCwd, { recursive: true });
      const cwd = fs.realpathSync(rawCwd);
      pretrustWorkspace(home, cwd);
      const sid = crypto.randomUUID();
      // 夹具前置：macOS 上模拟 win32 时 workspace-trust 对 POSIX 路径存在跨平台不兼容，
      // 仅在登记工作区信任并建立测试会话取 CCGUI_CU_ACCESS_TOKEN 期间临时切回 darwin，
      // 取到令牌前（进入任何 cu-access request_access 调用前）立刻恢复 win32。
      const prevScenario = JSON.parse(fs.readFileSync(scenarioFile, 'utf8'));
      let spawnRec = null;
      try {
        inst.setScenario({ ...prevScenario, platform: 'darwin' });
        const getTrust = await httpRequest(base, 'GET', `/api/workspace-trust?cwd=${encodeURIComponent(cwd)}`);
        if (getTrust.status !== 200 || !getTrust.body?.root) {
          throw new Error(`查询工作区信任失败 HTTP ${getTrust.status}: ${getTrust.text}`);
        }
        const postTrust = await httpRequest(base, 'POST', '/api/workspace-trust', { cwd, expectRoot: getTrust.body.root });
        if (postTrust.status !== 200) {
          throw new Error(`预信任工作区失败 HTTP ${postTrust.status}: ${postTrust.text}`);
        }
        const chatRes = await httpRequest(base, 'POST', '/api/chat', {
          sessionId: sid,
          cwd,
          prompt: `R483 ${tag}`,
          permissionMode: 'default',
          promptSuggestions: false,
        });
        if (chatRes.status !== 200) {
          const logTail = (() => { try { return fs.readFileSync(logPath, 'utf8').slice(-800); } catch { return ''; } })();
          throw new Error(`启动会话失败 HTTP ${chatRes.status}: ${chatRes.text}\nserver.log:\n${logTail}`);
        }
        spawnRec = await waitFor(() => {
          const recs = readJsonLines(path.join(claudeCtl, 'spawn.jsonl'));
          return recs.filter((r) => r.kind === 'session' && r.sid === sid).pop() || null;
        }, 15_000, 150);
      } finally {
        inst.setScenario(prevScenario);
      }
      if (!spawnRec) {
        const logTail = (() => { try { return fs.readFileSync(logPath, 'utf8').slice(-800); } catch { return ''; } })();
        throw new Error(`假 claude 未记录会话 ${sid}; server.log:\n${logTail}`);
      }
      const mcp = parseMcpFromArgv(spawnRec.argv);
      const accessEnv = mcp?.mcpServers?.['ccgui-cu-access']?.env || {};
      if (!accessEnv.CCGUI_CU_ACCESS_TOKEN) {
        const logTail = (() => { try { return fs.readFileSync(logPath, 'utf8').slice(-1000); } catch { return ''; } })();
        throw new Error(`会话未注入 ccgui-cu-access 令牌; mcp=${JSON.stringify(mcp)}\nserver.log:\n${logTail}`);
      }
      const client = startAccessClient({ HOME: home, USERPROFILE: home, ...accessEnv });
      await client.initialize();
      return { sid, cwd, accessEnv, client };
    },
    async stop() {
      try { child.kill('SIGTERM'); } catch { /* ignore */ }
      const dead = await waitFor(() => {
        try { process.kill(child.pid, 0); return false; } catch { return true; }
      }, 3000, 80);
      if (!dead) {
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
      }
      // 清理本隔离实例自记录的假驱动子进程
      try {
        const sdir = path.join(runtimeDir, 's');
        if (fs.existsSync(sdir)) {
          for (const f of fs.readdirSync(sdir)) {
            if (!f.endsWith('.pid')) continue;
            try {
              const rec = JSON.parse(fs.readFileSync(path.join(sdir, f), 'utf8'));
              if (rec?.pid && Number.isInteger(rec.pid)) {
                try { process.kill(rec.pid, 'SIGKILL'); } catch { /* ignore */ }
              }
            } catch { /* ignore */ }
          }
        }
      } catch { /* ignore */ }
      try { fs.closeSync(outFd); } catch { /* ignore */ }
      try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ }
    },
  };
  return inst;
}
