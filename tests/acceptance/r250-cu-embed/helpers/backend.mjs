// r250 黑盒观测层:主实例/临时实例的 HTTP、WebSocket、假命令行记录、假驱动记录、access-server stdio 客户端。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import WebSocket from 'ws';
import { manifestPath, fakebinDir, suitePath, tmpRoot } from './fixtures.mjs';

export const BACKEND_PORT = 7841;
export const PAGE_PORT = 7842;
export const WORKTREE = path.resolve(suitePath('..', '..', '..'));
export const RESERVED = [6677, 6689, 6710, 8788, 8789, 8798, 8799];
export const MAIN_BASE = `http://127.0.0.1:${BACKEND_PORT}`;
export const FAKE_DRIVER = suitePath('helpers', 'fake-driver.mjs');
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const uniq = (p = '') => `${p}${Date.now().toString(36).slice(-5)}${crypto.randomBytes(2).toString('hex')}`;
export const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };
export const readText = (f) => { try { return fs.readFileSync(f, 'utf8'); } catch { return null; } };
export const exists = (f) => fs.existsSync(f);
export async function waitFor(fn, ms = 15_000, step = 150) {
  const t0 = Date.now();
  for (;;) { const v = await Promise.resolve().then(() => fn()).catch(() => null); if (v) return v; if (Date.now() - t0 > ms) return null; await sleep(step); }
}
export function manifest() { return JSON.parse(fs.readFileSync(manifestPath(), 'utf8')); }

export async function http(base, method, p, body, { token, accessToken, timeoutMs = 60_000 } = {}) {
  const headers = {};
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (token) headers['x-cgui-grant-token'] = token;
  if (accessToken) headers['X-CGUI-CU-Access'] = accessToken;
  // 用例里的接口路径按 INTERFACE 的短写法(/computer-use/...);HTTP 前缀统一 /api。
  const urlPath = p.startsWith('/api/') || p === '/api' ? p : `/api${p.startsWith('/') ? p : `/${p}`}`;
  const r = await fetch(`${base}${urlPath}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) });
  const text = await r.text();
  let json = null; try { json = JSON.parse(text); } catch { /* 非 JSON */ }
  return { status: r.status, body: json, text };
}

export function wsGrantToken(base, { timeoutMs = 8_000 } = {}) {
  const u = new URL(base);
  return new Promise((resolve, reject) => {
    let settled = false; let ws = null;
    const finish = (err, token) => { if (settled) return; settled = true; clearTimeout(timer); try { ws?.terminate(); } catch { /* */ } if (err) reject(new Error(`取面板凭证失败:${err}`)); else resolve(token); };
    const timer = setTimeout(() => finish(`${timeoutMs}ms 内没收到 cu:grant-token`), timeoutMs);
    ws = new WebSocket(`ws://${u.host}/ws`, { origin: `http://${u.host}` });
    ws.on('message', (d) => { let j; try { j = JSON.parse(d.toString()); } catch { return; } if (j?.type === 'cu:grant-token' && typeof j.token === 'string') finish(null, j.token); });
    ws.on('error', (e) => finish(e.message));
    ws.on('close', (c) => finish(`连接提前关闭(${c})`));
  });
}

/** 持续收 WS 帧的观察者,返回 {events, waitFor(pred, ms), close()}。 */
export function wsEvents(base) {
  const u = new URL(base);
  const events = [];
  const waiters = [];
  const ws = new WebSocket(`ws://${u.host}/ws`, { origin: `http://${u.host}` });
  ws.on('message', (d) => {
    let j; try { j = JSON.parse(d.toString()); } catch { return; }
    events.push(j);
    for (let i = waiters.length - 1; i >= 0; i -= 1) {
      const w = waiters[i];
      if (w.pred(j)) { clearTimeout(w.timer); waiters.splice(i, 1); w.resolve(j); }
    }
  });
  return {
    events,
    ready: new Promise((res, rej) => { ws.once('open', res); ws.once('error', rej); }),
    waitFor(pred, ms = 10_000) {
      const hit = events.find(pred);
      if (hit) return Promise.resolve(hit);
      return new Promise((resolve) => { const w = { pred, resolve }; w.timer = setTimeout(() => { const i = waiters.indexOf(w); if (i >= 0) waiters.splice(i, 1); resolve(null); }, ms); waiters.push(w); });
    },
    close() { try { ws.terminate(); } catch { /* */ } },
  };
}

export function spawnRecords(root = manifest().dataRoot) {
  const f = path.join(root, 'home', 'fake-claude', 'spawn.jsonl');
  return (readText(f) || '').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
}
export function driverRecords(logFile) {
  return (readText(logFile) || '').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
}
export function spawnRecordOfSession(sid, root = manifest().dataRoot) {
  return spawnRecords(root).filter((r) => r.kind === 'session' && r.sid === sid).pop() || null;
}

/** 从命令行参数里取 MCP 配置对象(支持 --mcp-config 后接 JSON 串或文件路径)与工具名单。 */
export function parseMcpFromArgv(argv) {
  let cfg = null;
  for (let i = 0; i < argv.length; i += 1) {
    let raw = null;
    if (argv[i] === '--mcp-config' || argv[i] === '--mcpConfig') raw = argv[i + 1];
    else if (/^--mcp-config=/.test(argv[i])) raw = argv[i].slice('--mcp-config='.length);
    if (!raw) continue;
    let text = raw;
    if (!raw.trim().startsWith('{') && fs.existsSync(raw)) text = readText(raw) || '';
    try { const j = JSON.parse(text); if (j && j.mcpServers) cfg = j; } catch { /* 不是 JSON */ }
  }
  return cfg;
}
export function parseToolsFromArgv(argv, flag) {
  const out = [];
  for (let i = 0; i < argv.length; i += 1) {
    let vals = null;
    if (argv[i] === flag) { vals = []; let j = i + 1; while (j < argv.length && !argv[j].startsWith('--')) { vals.push(argv[j]); j += 1; } }
    else if (argv[i].startsWith(`${flag}=`)) vals = [argv[i].slice(flag.length + 1)];
    if (!vals) continue;
    for (const v of vals) for (const name of v.split(/[,\s]+/).filter(Boolean)) out.push(name);
  }
  return [...new Set(out)];
}

/** 起一个隔离后端(测试自带的临时实例)。driver 可为绝对路径/相对路径/不存在路径;不传走假驱动。 */
export function spawnBackend(label, { port, driver = FAKE_DRIVER, scenario = {}, home = null, driverPathCopy = null } = {}) {
  if (RESERVED.includes(port) || port === BACKEND_PORT || port === PAGE_PORT) throw new Error(`端口 ${port} 不合规`);
  const root = path.join(tmpRoot(), `${label}-${uniq()}`);
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const h = home || path.join(root, 'home');
  const claudeCtl = path.join(h, 'fake-claude');
  fs.mkdirSync(path.join(h, '.claude'), { recursive: true });
  fs.mkdirSync(path.join(h, '.claude-gui'), { recursive: true });
  fs.mkdirSync(claudeCtl, { recursive: true });
  if (!home) {
    const ver = readJson(path.join(WORKTREE, 'package.json'))?.version;
    fs.writeFileSync(path.join(h, '.claude-gui', 'prefs.json'), `${JSON.stringify({ releaseNotesSeen: ver })}\n`);
    fs.writeFileSync(path.join(h, '.claude-gui', 'permission-guide-shown.flag'), `${new Date().toISOString()}\n`);
    if (!fs.existsSync(path.join(h, '.claude.json'))) fs.writeFileSync(path.join(h, '.claude.json'), JSON.stringify({ hasCompletedOnboarding: true, projects: {} }, null, 2));
  }
  const driverLog = path.join(root, 'driver.jsonl');
  const scenarioFile = path.join(root, 'driver-scenario.json');
  fs.writeFileSync(driverLog, '');
  fs.writeFileSync(scenarioFile, JSON.stringify(scenario));
  const sb = path.join(suitePath('.artifacts'), 'deny-ports.sb');
  if (!fs.existsSync(sb)) {
    const lines = ['(version 1)', '(allow default)', ...RESERVED.map((p) => `(deny network-outbound (remote ip "*:${p}"))`)];
    fs.mkdirSync(path.dirname(sb), { recursive: true });
    fs.writeFileSync(sb, `${lines.join('\n')}\n`);
  }
  const noout = pathToFileURL(path.join(WORKTREE, 'tests', 'unit', 'q8-helpers', 'no-outbound.mjs')).href;
  const pre = pathToFileURL(path.join(WORKTREE, 'tests', 'unit', 'q8-helpers', 'cu-preload.mjs')).href;
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (/^(ANTHROPIC_|CLAUDE_CODE_|CU_ALLOW_|http_proxy|https_proxy|HTTP_PROXY|HTTPS_PROXY|ALL_PROXY|all_proxy)/.test(k)) delete env[k];
  Object.assign(env, {
    HOME: h, USERPROFILE: h, CU_TEST_HOME: h, PORT: String(port),
    PATH: `${fakebinDir()}:${process.env.PATH || ''}`,
    CGUI_FAKE_CLAUDE_DIR: claudeCtl, CGUI_DISABLE_FILE_WATCHER: '1', CGUI_ENABLE_LOCAL_ROUTES: '1',
    CUA_FAKE_DRIVER_LOG: driverLog, CUA_FAKE_DRIVER_SCENARIO: scenarioFile,
    NODE_OPTIONS: `--import=${noout} --import=${pre}`,
  });
  if (driverPathCopy) {
    // 假驱动 import './tool-lists.mjs',复制可执行文件时把同目录的依赖一并复制。
    fs.mkdirSync(path.dirname(driverPathCopy), { recursive: true });
    fs.copyFileSync(FAKE_DRIVER, driverPathCopy); fs.chmodSync(driverPathCopy, 0o755);
    const tl = path.join(path.dirname(FAKE_DRIVER), 'tool-lists.mjs');
    if (fs.existsSync(tl)) fs.copyFileSync(tl, path.join(path.dirname(driverPathCopy), 'tool-lists.mjs'));
    env.CCGUI_CUA_DRIVER = driverPathCopy;
  }
  else if (driver === null) env.CCGUI_CUA_DRIVER = path.join(root, 'no-such-driver');
  else env.CCGUI_CUA_DRIVER = driver;
  const logPath = path.join(root, 'server.log');
  // 子进程推迟到 start() 才派生:只创建不 start 的实例(如失败路径里的后续夹具)不会占端口与单实例锁。
  let child = null;
  let out = null;
  const inst = {
    label, root, home: h, port, base: `http://127.0.0.1:${port}`, proc: null, child: null,
    runtimeDir: path.join(h, '.claude-gui', 'cu-runtime'), driverLog, scenarioFile, logPath, claudeCtl,
    http: (method, p, body, opts) => http(inst.base, method, p, body, opts),
    token: () => wsGrantToken(inst.base),
    setScenario(obj) { fs.writeFileSync(scenarioFile, JSON.stringify(obj)); },
    driverRecords: () => driverRecords(driverLog),
    spawnRecords: () => spawnRecords(root),
    spawnOf: (sid) => spawnRecordOfSession(sid, root),
    async start(timeoutMs = 30_000) {
      if (!child) {
        out = fs.openSync(logPath, 'w');
        child = spawn('sandbox-exec', ['-f', sb, process.execPath, path.join(WORKTREE, 'server', 'index.js')], { cwd: root, env, stdio: ['ignore', out, out], detached: false });
        inst.child = child; inst.proc = child;
      }
      const ok = await waitFor(async () => { const r = await fetch(`${inst.base}/api/health`, { signal: AbortSignal.timeout(1500) }); return r.ok; }, timeoutMs, 200);
      if (!ok) throw new Error(`临时后端 ${label}(端口 ${port})起不来:看 ${logPath}`);
      return inst;
    },
    driverPids() {
      const dir = path.join(inst.runtimeDir, 's');
      const pids = [];
      try { for (const f of fs.readdirSync(dir)) if (f.endsWith('.pid')) { const j = readJson(path.join(dir, f)); if (j?.pid) pids.push(j.pid); } } catch { /* */ }
      return pids;
    },
    async stop() {
      if (!child) return;
      try { child.kill('SIGTERM'); } catch { /* */ }
      const dead = await waitFor(async () => { try { process.kill(child.pid, 0); return false; } catch { return true; } }, 3000, 100);
      if (!dead) { try { child.kill('SIGKILL'); } catch { /* */ } }
      for (const pid of inst.driverPids()) { try { process.kill(pid, 'SIGKILL'); } catch { /* */ } }
      try { if (out !== null) fs.closeSync(out); } catch { /* */ }
    },
  };
  return inst;
}

/** 经 /api/chat 起一个会话(假命令行),等命令行启动记录出现;返回 {sid, status, spawn}。 */
export async function startSession(base, cwd, { sid = crypto.randomUUID(), prompt = 'R250 hello', root = manifest().dataRoot } = {}) {
  const r = await http(base, 'POST', '/api/chat', { sessionId: sid, cwd, prompt, permissionMode: 'default', promptSuggestions: false });
  if (r.status !== 200 || !r.body?.pid) return { sid, status: r.status, body: r.body, text: r.text, spawn: null };
  const ctrl = new AbortController();
  try {
    const res = await fetch(`${base}/api/chat/${encodeURIComponent(r.body.pid)}/stream`, { signal: ctrl.signal });
    const reader = res.body.getReader(); const dec = new TextDecoder(); const end = Date.now() + 40_000; let buf = '';
    while (Date.now() < end) {
      const { value, done } = await Promise.race([reader.read(), sleep(200).then(() => ({ done: true, value: null }))]);
      if (value) { buf += dec.decode(value, { stream: true }); if (/"type":"done"/.test(buf)) break; }
      if (done) break;
    }
  } catch { /* 中止 */ } finally { ctrl.abort(); }
  const spawn = await waitFor(async () => spawnRecordOfSession(sid, root), 15_000, 200);
  return { sid, status: r.status, body: r.body, spawn };
}

/** 与 access-server.js 的 MCP stdio 客户端(只用 INTERFACE §4 的公开工具面)。 */
export function startAccessServer(envVars) {
  const script = path.join(WORKTREE, 'server', 'computer-use', 'access-server.js');
  if (!fs.existsSync(script)) throw new Error(`缺少 ${script}(INTERFACE §4 约定路径)`);
  const child = spawn(process.execPath, [script], { env: { ...process.env, ...envVars }, stdio: ['pipe', 'pipe', 'pipe'] });
  let buf = ''; let seq = 0; const pending = new Map(); let stderr = '';
  child.stderr.on('data', (c) => { stderr += c.toString(); });
  child.stdout.on('data', (c) => {
    buf += c.toString();
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim(); buf = buf.slice(idx + 1);
      if (!line) continue;
      let m; try { m = JSON.parse(line); } catch { continue; }
      if (m.id !== undefined && pending.has(m.id)) { const { resolve, timer } = pending.get(m.id); clearTimeout(timer); pending.delete(m.id); resolve(m); }
    }
  });
  const rpc = (method, params, timeoutMs = 30_000) => new Promise((resolve, reject) => {
    seq += 1; const id = seq;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`access-server ${method} 超时;stderr=${stderr.slice(0, 300)}`)); }, timeoutMs);
    pending.set(id, { resolve, timer });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
  return {
    child, rpc,
    get stderr() { return stderr; },
    async initialize() {
      await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'r250', version: '0' } });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
    },
    async callTool(name, args, timeoutMs = 30_000) {
      const r = await rpc('tools/call', { name, arguments: args }, timeoutMs);
      return r.result || r.error || r;
    },
    async listTools() { const r = await rpc('tools/list', {}); return r.result?.tools || []; },
    close() { try { child.kill('SIGTERM'); } catch { /* */ } },
  };
}
