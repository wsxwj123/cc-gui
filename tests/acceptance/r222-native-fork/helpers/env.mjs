// r222-native-fork 的共用工具:只通过 HTTP 接口 + 会话记录文件(接口文件里写明的被测对象)工作。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

export class EnvironmentBlocked extends Error {
  constructor(message) { super(`ENVIRONMENT_BLOCKED: ${message}`); this.name = 'EnvironmentBlocked'; }
}

const suiteDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const HOME = path.join(suiteDir, '.artifacts', 'runtime-data', 'home');
export const NL = String.fromCharCode(10);

export function backendBase() {
  const port = Number(process.env.R222_BACKEND_PORT || 0);
  if (!port) throw new EnvironmentBlocked('set R222_BACKEND_PORT (use run-isolated.sh)');
  if ([6677, 6689, 6710, 8788, 8789, 8798, 8799].includes(port)) throw new EnvironmentBlocked(`port ${port} is reserved`);
  if (port < 6700 || port > 6999) throw new EnvironmentBlocked(`port ${port} outside 6700-6999`);
  return `http://127.0.0.1:${port}`;
}

/** 调接口:返回 { status, json, text }。 */
export async function call(request, method, url, body) {
  const opts = { method };
  if (body !== undefined) { opts.data = body; opts.headers = { 'content-type': 'application/json' }; }
  const res = await request.fetch(`${backendBase()}${url}`, opts);
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* 非 JSON */ }
  return { status: res.status(), json, text };
}

export const uuid = () => crypto.randomUUID();
export const rand = () => crypto.randomBytes(5).toString('hex');
export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const T0 = Date.parse('2026-11-18T10:00:00.000Z');
export const iso = (n) => new Date(T0 + n * 1000).toISOString();
export const encodeProjectDir = (cwd) => cwd.replace(/[^A-Za-z0-9]/g, '-');

// ───────────── 会话记录各类行 ─────────────
const base = (c) => ({ isSidechain: false, userType: 'external', cwd: c.ws, sessionId: c.sid, version: '2.1.334' });
export const userRec = (c, id, parent, n, content) => ({ parentUuid: parent, ...base(c), type: 'user', message: { role: 'user', content }, uuid: id, timestamp: iso(n) });
export const asstRec = (c, id, parent, n, content) => ({
  parentUuid: parent, ...base(c), type: 'assistant',
  message: { id: `msg_${id.slice(0, 12)}`, type: 'message', role: 'assistant', model: 'claude-sonnet-4-6', content, stop_reason: 'end_turn', usage: { input_tokens: 10, output_tokens: 5 } },
  uuid: id, timestamp: iso(n),
});
export const customTitleRec = (sid, t) => ({ type: 'custom-title', customTitle: t, sessionId: sid });
export const queueRec = (sid, op, n, content) => ({ type: 'queue-operation', operation: op, timestamp: iso(n), sessionId: sid, ...(content === undefined ? {} : { content }) });

const toLine = (x) => (typeof x === 'string' ? x : JSON.stringify(x));
export function writeLines(file, lines) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, lines.length ? `${lines.map(toLine).join(NL)}${NL}` : ''); }
export function rawLines(file) { return fs.readFileSync(file, 'utf8').split(NL).filter((l) => l !== ''); }
export function records(file) { return rawLines(file).map((l) => JSON.parse(l)); }
export const lastOfType = (recs, type) => { for (let i = recs.length - 1; i >= 0; i -= 1) if (recs[i].type === type) return recs[i]; return null; };

// ───────────── 夹具 ─────────────
/** 新建一个全新的工作区(系统临时目录物理路径下,随机名)。返回 ctx(尚未写会话文件)。 */
export function newWorkspace(prefix = 'r222ws') {
  const ws = path.join(fs.realpathSync(os.tmpdir()), `${prefix}-${rand()}`);
  fs.mkdirSync(ws, { recursive: true });
  const hash = encodeProjectDir(ws);
  const dir = path.join(HOME, '.claude', 'projects', hash);
  fs.mkdirSync(dir, { recursive: true });
  const sid = uuid();
  return { ws, hash, dir, sid, file: path.join(dir, `${sid}.jsonl`) };
}

/** 三轮会话夹具(接口文件第三节)。opts.sid 可指定会话编号;opts.prefix 指定工作区名前缀。 */
export function threeRounds(opts = {}) {
  const c = newWorkspace(opts.prefix);
  if (opts.sid) { c.sid = opts.sid; c.file = path.join(c.dir, `${c.sid}.jsonl`); }
  c.name = `源名${rand()}`;
  c.toolId = `toolu_${rand()}${rand()}`;
  c.q1 = uuid(); c.a1 = uuid(); c.q2 = uuid(); c.a2a = uuid(); c.t2 = uuid(); c.a2b = uuid(); c.q3 = uuid(); c.a3 = uuid();
  c.lines = [
    customTitleRec(c.sid, c.name),
    userRec(c, c.q1, null, 1, '第一问'),
    asstRec(c, c.a1, c.q1, 2, [{ type: 'text', text: '第一答' }]),
    userRec(c, c.q2, c.a1, 3, '第二问'),
    asstRec(c, c.a2a, c.q2, 4, [{ type: 'tool_use', id: c.toolId, name: 'Bash', input: { command: 'ls' } }]),
    userRec(c, c.t2, c.a2a, 5, [{ type: 'tool_result', tool_use_id: c.toolId, content: '工具输出二' }]),
    asstRec(c, c.a2b, c.t2, 6, [{ type: 'text', text: '第二答' }]),
    userRec(c, c.q3, c.a2b, 7, '第三问'),
    asstRec(c, c.a3, c.q3, 8, [{ type: 'text', text: '第三答' }]),
  ];
  writeLines(c.file, c.lines);
  c.sourceUuids = new Set(c.lines.map((l) => l.uuid).filter(Boolean));
  return c;
}

/** 目录文件列表(含点开头的文件),排序后返回。 */
export const listDir = (dir) => fs.readdirSync(dir).sort();

// ───────────── 接口封装 ─────────────
export const forkOf = (request, body) => call(request, 'POST', '/api/fork', body);

export async function sessionList(request, hash) {
  const r = await call(request, 'GET', `/api/projects/${encodeURIComponent(hash)}/sessions`);
  if (r.status !== 200 || !Array.isArray(r.json)) throw new Error(`会话列表异常:HTTP ${r.status} ${r.text.slice(0, 200)}`);
  return r.json;
}
export async function listItem(request, hash, sid) {
  return (await sessionList(request, hash)).find((x) => x.sessionId === sid) || null;
}
export const messagesOf = (request, c, sid = c.sid) => call(request, 'GET', `/api/sessions/${sid}/messages?projectHash=${encodeURIComponent(c.hash)}`);

// 把读历史接口的返回压成一串「标记」,只比角色、文字、工具名、工具结果文字和先后顺序,不比编号与时间。
// 读历史接口返回 { messages: [...] }:type 为 user 的项带 text;type 为 turn 的项带 blocks(text 块 content、tool_use 块 toolCall.name / toolCall.result.content)。
const resultText = (v) => (typeof v === 'string' ? v : Array.isArray(v) ? v.map((x) => (typeof x === 'string' ? x : x?.text ?? '')).join('') : JSON.stringify(v));
export function tokensOf(json) {
  const arr = Array.isArray(json?.messages) ? json.messages : [];
  const out = [];
  for (const m of arr) {
    if (m?.type === 'user') out.push(`user:${m.text}`);
    else if (m?.type === 'turn') {
      for (const b of m.blocks || []) {
        if (b?.type === 'text') out.push(`assistant:${b.content}`);
        else if (b?.type === 'tool_use') {
          out.push(`tool:${b.toolCall?.name}`);
          if (b.toolCall?.result) out.push(`result:${resultText(b.toolCall.result.content)}`);
        }
      }
    }
  }
  return out;
}
export async function historyTokens(request, c, sid = c.sid) {
  const r = await messagesOf(request, c, sid);
  if (r.status !== 200) throw new Error(`读历史接口异常:HTTP ${r.status} ${r.text.slice(0, 200)}`);
  return tokensOf(r.json);
}

export const ROUND1 = ['user:第一问', 'assistant:第一答'];
export const ROUND2 = ['user:第二问', 'tool:Bash', 'result:工具输出二', 'assistant:第二答'];
export const ROUND3 = ['user:第三问', 'assistant:第三答'];
