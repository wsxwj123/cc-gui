// r230 套件公共辅助。只走 HTTP / 页面 / 配置文件 / 真命令行 / 外部进程记录,不 import 产品代码。
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { pretrustWorkspace } from '../../pretrust.mjs';

const E = process.env;
export const HOME = E.R230_HOME;
export const RES = E.R230_RES;
export const ROOT = E.R230_ROOT;
export const SUITE = E.R230_SUITE;
export const WORKTREE = E.R230_WORKTREE;
export const SB = E.R230_SB;
export const NODE = E.R230_NODE || process.execPath;
export const CLAUDE = E.R230_CLAUDE_REAL;
export const API = E.R230_API_BASE;
export const T0 = Number(E.R230_T0 || 0);
export const UP_PORT = E.R230_UP_PORT;
export const DEAD_PORT = E.R230_DEAD_PORT;
export const UPSTREAM_LOG = path.join(ROOT || '', 'logs', 'upstream.log');
export const P_NAME = 'plugin:r230plug:plug-stdio';

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const uniq = (t = '') => `${t}${Date.now().toString(36)}${crypto.randomBytes(2).toString('hex')}`;
export const put = (p, s) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, typeof s === 'string' ? s : JSON.stringify(s, null, 2)); };
export const readFile = (f) => { try { return fs.readFileSync(f, 'utf8'); } catch { return ''; } };
export const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };
export const lines = (f) => readFile(f).split('\n').filter(Boolean);
export const alive = (pid) => { try { process.kill(Number(pid), 0); return true; } catch (e) { return !(e && e.code === 'ESRCH'); } };
export async function waitFor(fn, ms = 15_000, step = 150) {
  const t0 = Date.now();
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t0 > ms) return null; await sleep(step); }
}

// ---------------- 隔离家目录 / 夹具服务器 / 配置文件 ----------------
/** stdio 夹具服务器条目(命令行配置里的写法)。日志:<RES>/mcp-<标签>.log。 */
export const stdioSrv = (label, mode = 'normal') => ({ type: 'stdio', command: NODE, args: [path.join(SUITE, 'fixtures', 'fake-mcp2.mjs'), label, path.join(RES, `mcp-${label}.log`), mode], env: {} });
/** 夹具服务器 label 的「start」记录:[{ts,pid}]。 */
export const mcpStarts = (label) => lines(path.join(RES, `mcp-${label}.log`)).map((l) => /^(\d+) start label=\S+ pid=(\d+)/.exec(l)).filter(Boolean).map((m) => ({ ts: Number(m[1]), pid: Number(m[2]) }));

/**
 * 建一份隔离家目录:个人设置(env 指向假上游)、命令行配置文件、转发包装(记录每次被拉起的时间与进程号)、claude-bin.json、界面偏好。
 * opts.home 指定目录(主家目录用);opts.configDir 指定 CLAUDE_CONFIG_DIR;opts.settings 并入个人设置。
 */
export function mkHome(name, { servers = {}, configDir = null, settings = {}, home = null } = {}) {
  const h = home || path.join(ROOT, 'homes', `${name}-${uniq()}`);
  fs.mkdirSync(path.join(h, 'work'), { recursive: true });
  const cfg = configDir || path.join(h, '.claude');
  fs.mkdirSync(cfg, { recursive: true });
  put(path.join(cfg, 'settings.json'), { env: { DISABLE_AUTOUPDATER: '1', ANTHROPIC_BASE_URL: `http://127.0.0.1:${UP_PORT}`, ANTHROPIC_AUTH_TOKEN: 'fake-r230-token' }, ...settings });
  const claudeJson = configDir ? path.join(configDir, '.claude.json') : path.join(h, '.claude.json');
  put(claudeJson, { hasCompletedOnboarding: true, mcpServers: servers });
  const calls = path.join(h, 'claude-calls.log');
  const wrap = path.join(h, 'bin', 'claude-wrap.sh');
  put(wrap, `#!/bin/sh\nprintf '%s %s %s\\n' "$(perl -MTime::HiRes=time -e 'printf "%d",time*1000')" "$$" "$1" >> "${calls}"\nexec "${CLAUDE}" "$@"\n`);
  fs.chmodSync(wrap, 0o755);
  put(path.join(h, '.claude-gui', 'claude-bin.json'), { path: wrap });
  const ver = (readJson(path.join(WORKTREE, 'package.json')) || {}).version;
  put(path.join(h, '.claude-gui', 'prefs.json'), { releaseNotesSeen: ver });
  put(path.join(h, '.claude-gui', 'permission-guide-shown.flag'), '2026-09-15T00:00:00.000Z');
  return { home: h, cfg, claudeJson, calls, wrap, work: path.join(h, 'work'), configDir };
}
/** 在家目录 h 下建一个工作区(物理路径)。 */
export function mkWs(h, name) {
  const w = path.join(h.work, `${name}-${uniq()}`); fs.mkdirSync(w, { recursive: true });
  const real = fs.realpathSync(w);
  // r249c:工作区登记为已信任。信任记录在命令行读的那份 .claude.json 里:默认在家目录,指定了配置目录时在配置目录下。
  pretrustWorkspace(h.configDir || h.home, real);
  return real;
}
/** 读出整份命令行配置、只改目标字段、原子写回。 */
export function editClaudeJson(file, fn) { const j = readJson(file) || {}; fn(j); const tmp = `${file}.r230tmp`; fs.writeFileSync(tmp, JSON.stringify(j, null, 2)); fs.renameSync(tmp, file); }
export const disabledOf = (file, ws) => ((readJson(file) || {}).projects || {})[ws]?.disabledMcpServers || [];
export const setDisabled = (file, ws, arr) => editClaudeJson(file, (j) => { j.projects = j.projects || {}; j.projects[ws] = j.projects[ws] || {}; j.projects[ws].disabledMcpServers = arr; });
export const addLocalServer = (file, ws, name, entry) => editClaudeJson(file, (j) => { j.projects = j.projects || {}; j.projects[ws] = j.projects[ws] || {}; j.projects[ws].mcpServers = { ...(j.projects[ws].mcpServers || {}), [name]: entry }; });
export const guiDisabledTable = (h) => readJson(path.join(h.home, '.claude', 'gui', 'disabled-mcp.json')) || {};
/** 命令行包装记录:[{ts,pid}]。 */
export const callsOf = (h) => lines(h.calls).map((l) => /^(\d+) (\d+)/.exec(l)).filter(Boolean).map((m) => ({ ts: Number(m[1]), pid: Number(m[2]) }));

/** 在工作区 cwd 下写一条只有历史记录、没有命令行进程的会话,首条消息含 mark。返回会话编号。 */
export function fakeHistory(h, cwd, mark) {
  const sid = crypto.randomUUID();
  const proj = path.join(h.home, '.claude', 'projects', cwd.replace(/[^A-Za-z0-9]/g, '-'));
  fs.mkdirSync(proj, { recursive: true });
  const base = { isSidechain: false, userType: 'external', entrypoint: 'cli', cwd, sessionId: sid, version: '2.1.296', gitBranch: '' };
  const rows = [
    { type: 'summary', summary: mark, leafUuid: sid + '-a1' },
    { ...base, type: 'user', uuid: sid + '-u0', parentUuid: null, timestamp: '2026-10-01T08:00:00.000Z', message: { role: 'user', content: mark } },
    { ...base, type: 'assistant', uuid: sid + '-a1', parentUuid: sid + '-u0', timestamp: '2026-10-01T08:00:01.000Z', requestId: 'req_' + sid.slice(0, 8),
      message: { id: 'msg_' + sid.slice(0, 8), type: 'message', role: 'assistant', model: 'r230-chat', content: [{ type: 'text', text: mark + ' 旧回复' }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 10, output_tokens: 5 } } },
  ];
  fs.writeFileSync(path.join(proj, sid + '.jsonl'), rows.map((l) => JSON.stringify(l)).join('\n') + '\n');
  return sid;
}

// ---------------- 真命令行(env -i,只给 PATH / HOME / DISABLE_AUTOUPDATER,套 sandbox-exec) ----------------
export function cli(args, { cwd, h, timeoutMs = 90_000 }) {
  const env = [`PATH=${E.PATH}`, `HOME=${h.home}`, 'DISABLE_AUTOUPDATER=1'];
  if (h.configDir) env.push(`CLAUDE_CONFIG_DIR=${h.configDir}`);
  const r = spawnSync('sandbox-exec', ['-f', SB, 'env', '-i', ...env, CLAUDE, ...args], { cwd, encoding: 'utf8', timeout: timeoutMs });
  return { code: r.status, out: r.stdout || '', err: r.stderr || '' };
}

// ---------------- HTTP / 会话 ----------------
export const qs = (o) => { const u = new URLSearchParams(); for (const [k, v] of Object.entries(o)) if (v !== undefined && v !== null) u.set(k, String(v)); const s = u.toString(); return s ? `?${s}` : ''; };
export function makeApi(base) {
  const http = async (method, p, body, { timeoutMs = 60_000 } = {}) => {
    const t0 = Date.now();
    const init = { method, headers: {}, signal: AbortSignal.timeout(timeoutMs) };
    if (body !== undefined) { init.headers['content-type'] = 'application/json'; init.body = JSON.stringify(body); }
    const r = await fetch(base + p, init);
    const text = await r.text();
    let json = null; try { json = JSON.parse(text); } catch { /* 非 JSON */ }
    return { status: r.status, body: json, text, ms: Date.now() - t0 };
  };
  const getWs = (cwd, sessionId) => http('GET', `/api/mcp-workspace${qs({ cwd, sessionId })}`);
  const putWs = (body, opt) => http('PUT', '/api/mcp-workspace', body, opt);
  const getTools = (name, o = {}, opt) => http('GET', `/api/mcp/${encodeURIComponent(name)}/tools${qs(o)}`, undefined, opt);
  /** 发一条消息,不等回合结束。返回 { status, pid, sid, done, waitSid(), waitDone(), abort() }。 */
  async function startTurn(cwd, prompt, { sid = null } = {}) {
    const r = await http('POST', '/api/chat', { ...(sid ? { sessionId: sid } : {}), cwd, prompt, permissionMode: 'default', promptSuggestions: false });
    const t = { status: r.status, pid: r.body && r.body.pid, sid, done: false, ok: false, text: r.text.slice(0, 300) };
    if (r.status !== 200 || !t.pid) { t.waitSid = async () => null; t.waitDone = async () => false; t.abort = () => {}; return t; }
    const ctrl = new AbortController();
    let buf = '';
    t.abort = () => ctrl.abort();
    t.loop = (async () => {
      try {
        const res = await fetch(`${base}/api/chat/${encodeURIComponent(t.pid)}/stream`, { signal: ctrl.signal });
        const reader = res.body.getReader(); const dec = new TextDecoder();
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          if (!t.sid) { const m = /"session_id":"([0-9a-f-]{36})"/.exec(buf); if (m) t.sid = m[1]; }
          if (/"type":"done"/.test(buf)) { t.done = true; t.ok = /"type":"result"/.test(buf) && !/"is_error":true/.test(buf); break; }
        }
      } catch { /* 中止 */ }
      ctrl.abort();
    })();
    t.waitSid = (ms = 30_000) => waitFor(() => t.sid, ms);
    t.waitDone = async (ms = 90_000) => { await waitFor(() => t.done, ms); return t.done; };
    return t;
  }
  /** 发一条消息,等回合结束(收到 done)再等 2 秒(= 空闲)。返回会话编号;失败抛错。 */
  async function runTurn(cwd, prompt, { sid = null } = {}) {
    const t = await startTurn(cwd, prompt, { sid });
    if (t.status !== 200) throw new Error(`发消息失败 ${t.status} ${t.text}`);
    if (!(await t.waitDone())) throw new Error(`回合没有结束 ${t.text}`);
    await sleep(2000);
    return t.sid;
  }
  return { base, http, getWs, putWs, getTools, startTurn, runTurn };
}
export const api = makeApi(API);
export const statusOf = (r, name) => ((r.body && r.body.servers) || []).find((s) => s.name === name)?.status;
export const release = (tag) => put(path.join(RES, `release-${tag}`), 'go');

// ---------------- 另起后端(第 3、15、16 条) ----------------
async function freePort() {
  const forbidden = new Set([6677, 6689, 6710, 8788, 8789, 8798, 8799]);
  for (let i = 0; i < 400; i += 1) {
    const p = 6711 + Math.floor(Math.random() * 289);
    if (forbidden.has(p) || String(p) === String(E.R230_API_PORT) || String(p) === String(E.R230_UI_PORT) || String(p) === String(UP_PORT) || String(p) === String(DEAD_PORT)) continue;
    const s = net.createServer();
    const ok = await new Promise((res) => { s.once('error', () => res(false)); s.listen(p, '127.0.0.1', () => res(true)); });
    if (ok) { await new Promise((r) => s.close(r)); return p; }
  }
  throw new Error('没有空闲端口');
}
export async function startBackend(h) {
  const port = await freePort();
  const env = { PATH: E.PATH, HOME: h.home, USERPROFILE: h.home, CU_TEST_HOME: h.home, DISABLE_AUTOUPDATER: '1', PORT: String(port), HOST: '127.0.0.1', LANG: 'en_US.UTF-8', USER: E.USER || 'tester', LOGNAME: E.USER || 'tester' };
  if (h.configDir) env.CLAUDE_CONFIG_DIR = h.configDir;
  const preload = pathToFileURL(path.join(WORKTREE, 'tests', 'unit', 'q8-helpers', 'cu-preload.mjs')).href;
  const child = spawn('sandbox-exec', ['-f', SB, process.execPath, '--import', preload, path.join(WORKTREE, 'server', 'index.js')], { cwd: h.home, env, stdio: ['ignore', 'pipe', 'pipe'] });
  fs.appendFileSync(path.join(RES, 'spawned-pids.log'), `${child.pid}\n`);
  let log = ''; child.stdout.on('data', (d) => { log += d; }); child.stderr.on('data', (d) => { log += d; });
  const b = { port, child, log: () => log, api: makeApi(`http://127.0.0.1:${port}`) };
  const ok = await waitFor(async () => { try { return (await fetch(`${b.api.base}/api/health`, { signal: AbortSignal.timeout(1500) })).status === 200; } catch { return false; } }, 30_000, 300);
  if (!ok) { stopBackend(b); throw new Error(`另起的后端没就绪:${log.slice(-400)}`); }
  return b;
}
/** sandbox-exec 是父进程,真正的后端是它的子进程:先收子进程再收父进程(只收自己起的)。 */
export function stopBackend(b) {
  try {
    if (b && b.child) {
      const r = spawnSync('pgrep', ['-P', String(b.child.pid)], { encoding: 'utf8' });
      for (const c of r.stdout.split('\n').filter(Boolean)) { try { process.kill(Number(c), 'SIGTERM'); } catch { /* 已退出 */ } }
      b.child.kill('SIGTERM');
    }
  } catch { /* 已退出 */ }
}
