// r229 套件公共辅助。只走 HTTP / 页面 / 文件 / 外部进程记录,不 import 产品代码。
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { pretrustWorkspace } from '../../pretrust.mjs';

const E = process.env;
export const HOME = E.R229_HOME;
export const RES = E.R229_RES;
export const ROOT = E.R229_ROOT;
export const SUITE = E.R229_SUITE;
export const WORKTREE = E.R229_WORKTREE;
export const API = E.R229_API_BASE;
export const MAIN_WS = path.join(HOME, 'work', 'main');
export const MCP_LOG = path.join(RES, 'mcp-launch.log');
export const HOOK_LOG = path.join(RES, 'hook-marks.log');
export const APIKEY_LOG = path.join(RES, 'apikey-marks.log');
export const UPSTREAM_LOG = path.join(ROOT, 'logs', 'upstream.log');
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const uniq = (t = '') => `${t}${Date.now().toString(36)}${crypto.randomBytes(2).toString('hex')}`;
export const put = (p, s) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, typeof s === 'string' ? s : JSON.stringify(s, null, 2)); };
export const md = (fm, body = 'Say hi.') => `---\n${Object.entries(fm).map(([k, v]) => `${k}: ${v}`).join('\n')}\n---\n\n${body}\n`;

// ---------------- HTTP ----------------
export async function http(method, p, body, { base = API, timeoutMs = 60_000 } = {}) {
  const t0 = Date.now();
  const init = { method, headers: {}, signal: AbortSignal.timeout(timeoutMs) };
  if (body !== undefined) { init.headers['content-type'] = 'application/json'; init.body = JSON.stringify(body); }
  const r = await fetch(base + p, init);
  const text = await r.text();
  let json = null; try { json = JSON.parse(text); } catch { /* 非 JSON */ }
  return { status: r.status, body: json, text, ms: Date.now() - t0 };
}
export const qs = (o) => { const u = new URLSearchParams(); for (const [k, v] of Object.entries(o)) if (v !== undefined && v !== null) u.set(k, String(v)); const s = u.toString(); return s ? `?${s}` : ''; };
export const getCommands = (o = {}, opt) => http('GET', `/api/slash-commands${qs(o)}`, undefined, opt);
export const getAgents = (o = {}, opt) => http('GET', `/api/agents${qs(o)}`, undefined, opt);
export const getTools = (name, o = {}, opt) => http('GET', `/api/mcp/${encodeURIComponent(name)}/tools${qs(o)}`, undefined, opt);
export const getPlugin = (name, opt) => http('GET', `/api/plugins/${encodeURIComponent(name)}/contents`, undefined, opt);

// ---------------- 工作区 / 记录文件 ----------------
/** 在隔离家目录里新建一个工作区,带项目命令 / 技能 / 子代理 / .mcp.json / 三类钩子。opts.apiKeyHelper 加取密钥命令;opts.approveMcp 批准项目 MCP。 */
export function mkWorkspace(name, opts = {}) {
  const w = path.join(HOME, 'work', `${name}-${uniq()}`);
  fs.mkdirSync(w, { recursive: true });
  const hook = (tag) => [{ hooks: [{ type: 'command', command: `echo "${tag} $(date +%s)" >> "${HOOK_LOG}"` }] }];
  const hooks = (who) => ({ SessionStart: hook(`${who}-SessionStart`), SessionEnd: hook(`${who}-SessionEnd`) });
  put(path.join(w, '.claude', 'commands', 'p-cmd.md'), md({ description: 'R229 project command' }));
  put(path.join(w, '.claude', 'skills', 'p-skill', 'SKILL.md'), md({ name: 'p-skill', description: 'R229 project skill' }));
  put(path.join(w, '.claude', 'agents', 'p-agent.md'), md({ name: 'p-agent', description: 'R229 project agent' }, 'You are a project agent.'));
  put(path.join(w, '.mcp.json'), { mcpServers: { 'r229-proj-stdio': { type: 'stdio', command: process.execPath, args: [path.join(SUITE, 'fixtures', 'mcp-stdio.mjs'), 'pstdio', MCP_LOG] } } });
  const settings = { hooks: hooks('project') };
  if (opts.apiKeyHelper) settings.apiKeyHelper = `echo "apikeyhelper $(date +%s)" >> "${APIKEY_LOG}"; echo fake-r229-key`;
  put(path.join(w, '.claude', 'settings.json'), settings);
  const local = { hooks: hooks('local') };
  if (opts.approveMcp) { local.enableAllProjectMcpServers = true; local.enabledMcpjsonServers = ['r229-proj-stdio']; }
  put(path.join(w, '.claude', 'settings.local.json'), local);
  pretrustWorkspace(HOME, w); // r249c:工作区登记为已信任(写隔离家目录的 .claude.json),否则工作区设置不生效、会话被 403 挡下
  return fs.realpathSync(w);
}
export const readFile = (f) => { try { return fs.readFileSync(f, 'utf8'); } catch { return ''; } };
export const lines = (f) => readFile(f).split('\n').filter(Boolean);
export const sha = (f) => { try { return crypto.createHash('sha1').update(fs.readFileSync(f)).digest('hex'); } catch { return 'absent'; } };
/** 目录下全部文件(相对路径,排序);目录不存在返回空数组。 */
export function listTree(dir) {
  const out = [];
  const walk = (d, rel) => { let es; try { es = fs.readdirSync(d, { withFileTypes: true }); } catch { return; } for (const e of es) { const r = rel ? `${rel}/${e.name}` : e.name; if (e.isDirectory()) walk(path.join(d, e.name), r); else out.push(r); } };
  walk(dir, '');
  return out.sort();
}
export const upstreamRequests = () => lines(UPSTREAM_LOG).filter((l) => /requests (POST|GET)/.test(l)).length;
export const alive = (pid) => { try { process.kill(Number(pid), 0); return true; } catch (e) { return !(e && e.code === 'ESRCH'); } };
export async function waitFor(fn, ms = 15_000, step = 150) {
  const t0 = Date.now();
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t0 > ms) return null; await sleep(step); }
}

// ---------------- 会话 ----------------
/** 发一条消息并等这一回合结束(收到 done / result)。返回 { status, sid, cwd, pid, ok }。 */
export async function runTurn(sid, cwd, prompt, { timeoutMs = 90_000 } = {}) {
  // 新会话不带 sessionId(后端对不存在的编号会按「恢复」处理而失败);编号从回合流的 session_id 取
  const r = await http('POST', '/api/chat', { ...(sid ? { sessionId: sid } : {}), cwd, prompt, permissionMode: 'default', promptSuggestions: false });
  const out = { status: r.status, sid: sid || null, cwd, pid: r.body && r.body.pid, ok: false, text: r.text.slice(0, 300) };
  if (r.status !== 200 || !out.pid) return out;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(`${API}/api/chat/${encodeURIComponent(out.pid)}/stream`, { signal: ctrl.signal });
    const reader = res.body.getReader(); const dec = new TextDecoder(); let buf = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      if (/"type":"done"/.test(buf)) { out.ok = /"type":"result"/.test(buf) && !/"is_error":true/.test(buf); const m = /"session_id":"([0-9a-f-]{36})"/.exec(buf); if (m && !out.sid) out.sid = m[1]; out.stream = buf.slice(-600); break; }
    }
  } catch { /* 超时中止 */ }
  clearTimeout(timer); ctrl.abort();
  return out;
}
export const newSid = () => crypto.randomUUID();

// ---------------- 另起后端(第 13、14 条) ----------------
const FORBIDDEN = new Set([6677, 6689, 6710, 8788, 8789, 8798, 8799]);
export async function freePort() {
  for (;;) {
    const s = net.createServer();
    await new Promise((res, rej) => { s.once('error', rej); s.listen(0, '0.0.0.0', res); });
    const p = s.address().port; await new Promise((r) => s.close(r));
    if (!FORBIDDEN.has(p) && !(p >= 6703 && p <= 6709)) return p;
  }
}
/** 建一个只含个人子代理的隔离家目录,命令行指向 binPath。 */
export function mkBareHome(name, binPath) {
  const home = path.join(ROOT, 'homes', `${name}-${uniq()}`);
  fs.mkdirSync(home, { recursive: true });
  put(path.join(home, '.claude', 'settings.json'), { env: { DISABLE_AUTOUPDATER: '1' } });
  put(path.join(home, '.claude', 'agents', 'u-agent.md'), md({ name: 'u-agent', description: 'R229 user agent' }, 'You are a user agent.'));
  put(path.join(home, '.claude.json'), { hasCompletedOnboarding: true });
  put(path.join(home, '.claude-gui', 'claude-bin.json'), { path: binPath });
  fs.mkdirSync(path.join(home, 'work', 'ws'), { recursive: true });
  // r249c:这里的命令行是假的(起不来 / 不出声),查不到命令行里的信任记录;改走「已用过」:后端第一次启动之前,
  // 家目录里已有一条工作目录为该工作区的会话记录,后端就把它算作已信任。
  const ws = fs.realpathSync(path.join(home, 'work', 'ws'));
  const sid = crypto.randomUUID();
  const projDir = path.join(home, '.claude', 'projects', ws.replace(/[^A-Za-z0-9]/g, '-'));
  fs.mkdirSync(projDir, { recursive: true });
  const base = { isSidechain: false, userType: 'external', entrypoint: 'cli', cwd: ws, sessionId: sid, version: '2.1.296', gitBranch: '' };
  fs.writeFileSync(path.join(projDir, `${sid}.jsonl`), [
    { type: 'summary', summary: 'R229 已用过', leafUuid: `${sid}-u0` },
    { ...base, type: 'user', uuid: `${sid}-u0`, parentUuid: null, timestamp: '2026-10-01T08:00:00.000Z', message: { role: 'user', content: 'R229 已用过' } },
  ].map((l) => JSON.stringify(l)).join('\n') + '\n');
  pretrustWorkspace(home, ws); // r249c:同时写命令行的信任记录,供假命令行 B 应答 workspace-trust --json 时读
  return home;
}
export async function startBackend(home) {
  const port = await freePort();
  const env = { PATH: E.PATH, HOME: home, USERPROFILE: home, CU_TEST_HOME: home, DISABLE_AUTOUPDATER: '1', PORT: String(port), HOST: '127.0.0.1', LANG: 'en_US.UTF-8', USER: E.USER || 'tester', LOGNAME: E.USER || 'tester' };
  const preload = pathToFileURL(path.join(WORKTREE, 'tests', 'unit', 'q8-helpers', 'cu-preload.mjs')).href;
  const child = spawn('sandbox-exec', ['-f', E.R229_SB, process.execPath, '--import', preload, path.join(WORKTREE, 'server', 'index.js')], { cwd: home, env, stdio: ['ignore', 'pipe', 'pipe'] });
  fs.appendFileSync(path.join(RES, 'spawned-pids.log'), `${child.pid}\n`);
  let log = ''; child.stdout.on('data', (d) => { log += d; }); child.stderr.on('data', (d) => { log += d; });
  const b = { port, base: `http://127.0.0.1:${port}`, child, home, log: () => log, ws: path.join(home, 'work', 'ws') };
  const ok = await waitFor(async () => { try { return (await fetch(`${b.base}/api/health`, { signal: AbortSignal.timeout(1500) })).status === 200; } catch { return false; } }, 25_000, 300);
  if (!ok) { stopBackend(b); throw new Error(`另起的后端没就绪:${log.slice(-400)}`); }
  return b;
}
export function stopBackend(b) {
  // sandbox-exec 是父进程,真正的后端是它的子进程:先按 pgrep -P 找出子进程收掉,再收父进程
  try { if (b && b.child) { const r = spawnSync('pgrep', ['-P', String(b.child.pid)], { encoding: 'utf8' }); for (const c of r.stdout.split('\n').filter(Boolean)) { try { process.kill(Number(c), 'SIGTERM'); } catch { /* 已退出 */ } } b.child.kill('SIGTERM'); } } catch { /* 已退出 */ }
}

/** 在工作区 cwd 下写一条只有历史记录的会话(没有命令行进程),首条消息含 mark,供页面从侧栏搜索打开。返回 sid。 */
export function fakeHistory(cwd, mark) {
  const sid = crypto.randomUUID();
  const proj = path.join(HOME, '.claude', 'projects', cwd.replace(/[^A-Za-z0-9]/g, '-'));
  fs.mkdirSync(proj, { recursive: true });
  const base = { isSidechain: false, userType: 'external', entrypoint: 'cli', cwd, sessionId: sid, version: '2.1.296', gitBranch: '' };
  const rows = [
    { type: 'summary', summary: mark, leafUuid: sid + '-a1' },
    { ...base, type: 'user', uuid: sid + '-u0', parentUuid: null, timestamp: '2026-10-01T08:00:00.000Z', message: { role: 'user', content: mark } },
    { ...base, type: 'assistant', uuid: sid + '-a1', parentUuid: sid + '-u0', timestamp: '2026-10-01T08:00:01.000Z', requestId: 'req_' + sid.slice(0, 8),
      message: { id: 'msg_' + sid.slice(0, 8), type: 'message', role: 'assistant', model: 'r229-chat', content: [{ type: 'text', text: mark + ' 旧回复' }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 10, output_tokens: 5 } } },
  ];
  fs.writeFileSync(path.join(proj, sid + '.jsonl'), rows.map((l) => JSON.stringify(l)).join('\n') + '\n');
  return sid;
}
