// r243 验收套件的运行时守卫、路径、接口调用与夹具。
// 铁规:只连 127.0.0.1 上本套件自己的隔离后端(7793);只通过公开 HTTP 接口 / WebSocket / 磁盘上的文件观测;
// 夹具目录建在系统临时目录的物理路径下(隔离家目录之外),用完删;家目录里只建名字带唯一标记的少量条目,用完删。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export class EnvironmentBlocked extends Error {
  constructor(message) { super(`ENVIRONMENT_BLOCKED: ${message}`); this.name = 'EnvironmentBlocked'; }
}
export const BACKEND_PORT = 7793;
const DENY = [6677, 6689, 6710, 8788, 8789, 8798, 8799];
if (DENY.includes(BACKEND_PORT)) throw new EnvironmentBlocked('port reserved');

const here = path.dirname(fileURLToPath(import.meta.url));
export const SUITE = path.resolve(here, '..');
export const WORKTREE = path.resolve(SUITE, '..', '..', '..');
export const dataRoot = () => path.join(SUITE, '.artifacts', 'runtime-data');
export const homeDir = () => path.join(dataRoot(), 'home');
export const guiConfigDir = () => path.join(homeDir(), '.claude-gui');
export const projectsRoot = () => path.join(homeDir(), '.claude', 'projects');
export const fakebinDir = () => path.join(SUITE, '.artifacts', 'fakebin');
export const callsLog = () => path.join(homeDir(), 'fake-claude', 'calls.log');
export const wsUrl = () => `ws://127.0.0.1:${BACKEND_PORT}/ws`;

export const MSG = {
  oob: '路径不在家目录、也不在任何打开过的工作区目录内',
  link: '路径经符号链接指向工作区外,已拒绝',
  unresolved: '路径无法解析,已拒绝',
  unregistered: '该目录还没有登记为工作区',
  slash: '工作区路径不可用,已按中立目录读取',
};

/** 直连本套件隔离后端。返回 { status, body, text }(非 JSON 时 body = null)。 */
export async function api(method, urlPath, body) {
  const res = await fetch(`http://127.0.0.1:${BACKEND_PORT}${urlPath}`, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let parsed = null; try { parsed = JSON.parse(text); } catch { /* 非 JSON */ }
  return { status: res.status, body: parsed, text };
}
const q = encodeURIComponent;
export const addProject = (p) => api('PUT', '/api/settings', { _addProject: p });
export const listProjects = () => api('GET', '/api/projects');
export const filesList = (p) => api('GET', `/api/files/list?path=${q(p)}`);
export const filesSearch = (cwd, query = '') => api('GET', `/api/files/search?cwd=${q(cwd)}&q=${q(query)}`);
export const memEntriesGet = (cwd) => api('GET', `/api/memory/entries?cwd=${q(cwd)}`);
export const memEntryPut = (file, cwd, content) => api('PUT', `/api/memory/entries/${file}`, { cwd, content });
export const memGet = (level, cwd) => api('GET', `/api/memory?level=${q(level)}&cwd=${q(cwd)}`);
export const memPut = (level, cwd, content) => api('PUT', '/api/memory', { level, cwd, content });

/** 递归收集 JSON 里所有字符串型的 name 字段。 */
export function collectNames(node, out = []) {
  if (Array.isArray(node)) node.forEach((x) => collectNames(x, out));
  else if (node && typeof node === 'object') {
    if (typeof node.name === 'string') out.push(node.name);
    Object.values(node).forEach((x) => collectNames(x, out));
  }
  return out;
}

/** 断言一次被拒:状态码、error 文案逐字相等,响应体里不回显任何夹具路径、不带系统错误码原文。 */
export function rejectInfo(res, status, message, leaks = []) {
  const problems = [];
  if (res.status !== status) problems.push(`状态码应为 ${status},实际 ${res.status}`);
  const err = res.body && res.body.error;
  if (Array.isArray(message)) {
    if (!message.includes(err)) problems.push(`error 应是 ${JSON.stringify(message)} 之一,实际 ${JSON.stringify(err)}`);
  } else if (err !== message) problems.push(`error 应为 ${JSON.stringify(message)},实际 ${JSON.stringify(err)}`);
  for (const l of leaks) if (res.text.includes(l)) problems.push(`响应体回显了路径片段 ${l}`);
  if (/\bE(LOOP|NOENT|ACCES|PERM|NOTDIR)\b/.test(res.text)) problems.push('响应体带系统错误原文');
  return problems.length ? `${problems.join(';')};响应:${res.text.slice(0, 200)}` : '';
}

// ───────── 夹具目录 ─────────
export const tmpReal = () => fs.realpathSync(os.tmpdir());
export const uniqueTag = () => `${Date.now().toString(36).slice(-5)}${crypto.randomBytes(3).toString('hex')}`;
export const oldName = (p) => String(p).replace(/[^a-zA-Z0-9]/g, '-');
export function makeBase(tag) {
  const base = path.join(tmpReal(), `r243-${tag}`);
  fs.mkdirSync(base, { recursive: true });
  return base;
}
/** 建 O:家目录外未登记的普通目录,内有 t.md、子目录 dc/ 与带唯一名字的文件(判「外部文件内容没变、没有新文件」用)。 */
export function makeOutside(base, tag) {
  const O = path.join(base, 'outside');
  fs.mkdirSync(path.join(O, 'dc'), { recursive: true });
  fs.writeFileSync(path.join(O, 't.md'), `ORIGINAL-${tag}`);
  fs.writeFileSync(path.join(O, `o-only-${tag}.txt`), 'o');
  fs.writeFileSync(path.join(O, 'dc', `dc-only-${tag}.txt`), 'd');
  return O;
}
/** 目录树快照(相对路径 + 文件内容,不跟随符号链接),用来断言「外部目录没变、没有新文件」。 */
export function snapshot(dir) {
  const out = {};
  const walk = (d, rel) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name); const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) { out[`${r}/`] = 'dir'; walk(p, r); } else if (e.isSymbolicLink()) out[r] = `link:${fs.readlinkSync(p)}`; else out[r] = fs.readFileSync(p, 'utf8');
    }
  };
  walk(dir, '');
  return out;
}
/** 登记工作区并要求成功(夹具前置条件)。 */
export async function register(p) {
  const r = await addProject(p);
  if (r.status !== 200) throw new Error(`夹具自检:登记 ${p} 应 200,实际 ${r.status}:${r.text.slice(0, 200)}`);
  return r;
}
export function git(cwd, args) {
  return execFileSync('git', ['-c', 'user.name=r243', '-c', 'user.email=r243@example.invalid', '-c', 'init.defaultBranch=main', ...args], {
    cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_TERMINAL_PROMPT: '0' },
  });
}
/** 在隔离家目录里建一个带唯一标记的条目(目录或符号链接),返回路径;cleanup 时删。 */
export function homeEntry(kind, name, target) {
  const p = path.join(homeDir(), name);
  if (kind === 'dir') fs.mkdirSync(p);
  else fs.symlinkSync(target, p);
  return p;
}

/** 收尾:删夹具目录(只许 <tmp>/r243-*)、家目录里自己建的条目、projects 下自己登记的目录。 */
export function cleanup({ base, homeNames = [], hashes = [] }) {
  if (base) {
    if (!base.startsWith(path.join(tmpReal(), 'r243-'))) throw new Error(`拒绝删除 ${base}`);
    fs.rmSync(base, { recursive: true, force: true });
  }
  for (const n of homeNames) {
    if (!n || n.includes('/') || !/-r243-/.test(n)) throw new Error(`拒绝删除家目录条目 ${n}`);
    fs.rmSync(path.join(homeDir(), n), { recursive: true, force: true });
  }
  for (const h of hashes) {
    if (!h || h.includes('/')) continue;
    fs.rmSync(path.join(projectsRoot(), h), { recursive: true, force: true });
  }
}

/** 在 projects/<hash>/ 下写一条一问一答的会话,记录里的 cwd = cwd(模拟旧版登记)。 */
export function seedSession(hash, cwd, tag) {
  const sid = crypto.randomUUID();
  const b = { isSidechain: false, userType: 'external', entrypoint: 'cli', cwd, sessionId: sid, version: '2.1.331', gitBranch: '' };
  const uq = crypto.randomUUID(); const ua = crypto.randomUUID();
  const lines = [
    { type: 'summary', summary: `R243SUM-${tag}`, leafUuid: crypto.randomUUID() },
    { ...b, parentUuid: null, promptId: crypto.randomUUID(), type: 'user', message: { role: 'user', content: `R243Q-${tag}` }, uuid: uq, timestamp: '2026-11-30T09:00:01.000Z', permissionMode: 'default' },
    { ...b, parentUuid: uq, type: 'assistant', uuid: ua, timestamp: '2026-11-30T09:00:02.000Z', requestId: `req_${ua}`,
      message: { model: 'claude-sonnet-4-6', id: `r243_${ua}`, type: 'message', role: 'assistant', content: [{ type: 'text', text: `R243A-${tag}` }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } },
  ];
  const dir = path.join(projectsRoot(), hash);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${sid}.jsonl`), `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`);
  return sid;
}

// ───────── WebSocket ─────────
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export async function openWs() {
  const msgs = [];
  const ws = new WebSocket(wsUrl());
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('WS 连接超时')), 10_000);
    ws.onopen = () => { clearTimeout(t); resolve(); };
    ws.onerror = (e) => { clearTimeout(t); reject(new Error(`WS 连接失败:${e.message || e.type}`)); };
  });
  ws.onmessage = (e) => { try { msgs.push(JSON.parse(String(e.data))); } catch { /* 非 JSON */ } };
  const send = (o) => ws.send(JSON.stringify(o));
  const waitFor = async (pred, ms = 10_000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) { const m = msgs.find(pred); if (m) return m; await sleep(50); }
    return null;
  };
  return { msgs, send, waitFor, close: () => { try { ws.close(); } catch { /* */ } } };
}
/** 发 term-open 并等 term-error / term-opened 其一。返回 { error, opened, msgs }。 */
export async function termOpen(ws, id, cwd) {
  ws.send({ type: 'term-open', id, cols: 80, rows: 24, cwd });
  const first = await ws.waitFor((m) => m.id === id && (m.type === 'term-error' || m.type === 'term-opened'), 15_000);
  if (first && first.type === 'term-error') await sleep(600); // 被拒后再多等一会儿,看有没有迟到的 term-opened
  const same = ws.msgs.filter((m) => m.id === id);
  return { error: same.find((m) => m.type === 'term-error') || null, opened: same.find((m) => m.type === 'term-opened') || null, all: same };
}
export async function termClose(ws, opened) {
  if (!opened) return;
  ws.send({ type: 'term-close', id: opened.id, generation: opened.generation });
  await ws.waitFor((m) => m.type === 'term-closed' && m.id === opened.id, 5_000);
}
