// r235-btw-native 公共封装:只走后端公开接口(HTTP / SSE)、系统进程表、会话记录文件。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { pretrustWorkspace } from '../pretrust.mjs';

export const BPORT = 7761;
export const UPORT = 7762;
export const ROOT = process.env.R235_ROOT || '';
if (!ROOT) throw new Error('环境不满足:没有 R235_ROOT。请用 bash tests/acceptance/r235-btw-native/run.sh 运行(它负责起隔离后端与临时家目录)');
export const BACKEND_PID = Number(process.env.R235_BACKEND_PID || 0);
export const HOME = path.join(ROOT, 'home');
export const PROJECTS = path.join(HOME, '.claude', 'projects');
export const BASE = `http://127.0.0.1:${BPORT}`;
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const rid = () => crypto.randomUUID();

export async function api(method, urlPath, body) {
  const init = { method, headers: {} };
  if (body !== undefined) { init.headers['content-type'] = 'application/json'; init.body = JSON.stringify(body); }
  const res = await fetch(`${BASE}${urlPath}`, init);
  const text = await res.text();
  let json = null; try { json = JSON.parse(text); } catch { /* 非 JSON */ }
  return { status: res.status, json, text };
}

/** 新会话:会话号 + 系统临时目录下的工作区(不在项目目录树里)。 */
export function newSession(tag, model = 'claude-sonnet-4-6') {
  const dir = path.join(ROOT, 'ws', `${tag}-${rid().slice(0, 6)}`);
  fs.mkdirSync(dir, { recursive: true });
  const cwd = fs.realpathSync(dir);
  pretrustWorkspace(HOME, cwd); // r249c:工作区登记为已信任(后端已在运行,真实命令行的 workspace-trust 读这份记录)
  return { sid: rid(), cwd, tag, model };
}
/** 会话号 + 工作区 + 一份只有「旧一轮」的记录文件(标记 SEEDQ<tag> / SEEDA<tag>);主回合发送时命令行续接它。 */
export function seededSession(tag, model = 'claude-sonnet-4-6') {
  const dir = path.join(ROOT, 'ws', `${tag}-${rid().slice(0, 6)}`);
  fs.mkdirSync(dir, { recursive: true });
  const cwd = fs.realpathSync(dir);
  pretrustWorkspace(HOME, cwd); // r249c:工作区登记为已信任
  const sid = rid();
  const proj = path.join(PROJECTS, cwd.replace(/[^A-Za-z0-9]/g, '-'));
  fs.mkdirSync(proj, { recursive: true });
  const base = { isSidechain: false, userType: 'external', entrypoint: 'cli', cwd, sessionId: sid, version: '2.1.296', gitBranch: '' };
  const lines = [
    { ...base, type: 'user', uuid: rid(), parentUuid: null, timestamp: '2026-10-01T08:00:00.000Z', message: { role: 'user', content: `SEEDQ${tag} 旧的第一句` } },
  ];
  const u = lines[0].uuid;
  lines.push({ ...base, type: 'assistant', uuid: rid(), parentUuid: u, timestamp: '2026-10-01T08:00:01.000Z', requestId: `req_${sid.slice(0, 8)}`, message: { id: `msg_${sid.slice(0, 8)}`, type: 'message', role: 'assistant', model, content: [{ type: 'text', text: `SEEDA${tag} 旧的第一句回复` }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 10, output_tokens: 5 } } });
  fs.writeFileSync(path.join(proj, `${sid}.jsonl`), `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`);
  return { sid, cwd, tag, model };
}

/** 发主回合:POST /api/chat,再打开该回合的事件流(SSE)。返回 { res, pid, stream }。 */
export async function sendMain(sess, prompt, extra = {}) {
  const epoch = (await api('GET', '/api/health')).json?.serverEpoch;
  const res = await api('POST', '/api/chat', { prompt, clientTurnId: `ct${rid().slice(0, 10)}`, serverEpoch: epoch, sessionId: sess.sid, cwd: sess.cwd, model: sess.model, permissionMode: 'bypassPermissions', globalRead: true, keepAlive: true, messageUuid: rid(), ...extra });
  const pid = res.json?.pid;
  if (res.status !== 200 || !pid) throw new Error(`发主回合应 200 且带 pid,实际 ${res.status} ${res.text.slice(0, 300)}`);
  const stream = openStream(pid);
  return { res, pid, stream };
}

export function openStream(pid) {
  const ctrl = new AbortController();
  const events = [];
  const st = { events, closed: false };
  (async () => {
    try {
      const r = await fetch(`${BASE}/api/chat/${encodeURIComponent(pid)}/stream`, { signal: ctrl.signal });
      const reader = r.body.getReader(); const dec = new TextDecoder(); let buf = '';
      for (;;) {
        const { value, done } = await reader.read(); if (done) break;
        buf += dec.decode(value, { stream: true }); let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, i); buf = buf.slice(i + 2);
          const data = block.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).join('\n');
          if (!data) continue;
          try { events.push({ t: Date.now(), ev: JSON.parse(data) }); } catch { /* 非 JSON */ }
        }
      }
    } catch { /* 中止 / 断开 */ }
    st.closed = true;
  })();
  st.abort = () => ctrl.abort();
  st.count = (type) => events.filter((e) => e.ev && e.ev.type === type).length;
  st.has = (pred) => events.some((e) => pred(e.ev));
  st.summary = () => JSON.stringify(events.map((e) => `${e.ev && e.ev.type}${e.ev && e.ev.subtype ? `/${e.ev.subtype}` : ''}`));
  st.waitFor = async (pred, ms = 40_000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { const f = events.find((e) => pred(e.ev)); if (f) return f; await sleep(50); } return null; };
  return st;
}
export const isDone = (e) => e && e.type === 'done';

/** 主回合跑完(收到 done)才返回;超时直接抛错。 */
export async function runMain(sess, prompt, extra) {
  const turn = await sendMain(sess, prompt, extra);
  const d = await turn.stream.waitFor(isDone, 60_000);
  if (!d) throw new Error(`主回合 60 秒内没有 done:${turn.stream.summary()}`);
  return turn;
}

/** 旁问请求;abortAfterMs 设了就在该时刻主动断开。返回 { status, contentType, text, lines, deltas, done, errors, ms, aborted }。 */
export async function btw(body, { abortAfterMs = 0, timeoutMs = 60_000 } = {}) {
  const ctrl = new AbortController(); const t0 = Date.now();
  const timers = [setTimeout(() => ctrl.abort(), timeoutMs)];
  let aborted = false;
  if (abortAfterMs) timers.push(setTimeout(() => { aborted = true; ctrl.abort(); }, abortAfterMs));
  const out = { status: 0, contentType: '', text: '', lines: [], deltas: [], done: false, errors: [], ms: 0, aborted: false };
  try {
    const r = await fetch(`${BASE}/api/chat/btw`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: ctrl.signal });
    out.status = r.status; out.contentType = r.headers.get('content-type') || '';
    out.text = await r.text();
  } catch { out.aborted = true; }
  timers.forEach(clearTimeout);
  out.ms = Date.now() - t0; out.aborted = out.aborted || aborted;
  for (const l of out.text.split('\n').filter(Boolean)) { try { out.lines.push(JSON.parse(l)); } catch { /* 非 JSON 行 */ } }
  out.json = out.lines.length === 1 ? out.lines[0] : null;
  for (const l of out.lines) { if (typeof l.delta === 'string') out.deltas.push(l.delta); if (l.done === true) out.done = true; if (l.error !== undefined) out.errors.push(l.error); }
  out.reply = out.deltas.join('');
  return out;
}

// ---------- 会话记录文件 ----------
/** projects 目录下全部文件 -> 内容哈希(用于「旁问前后记录文件不变」)。 */
export function snapshotProjects() {
  const m = {};
  const walk = (d) => { if (!fs.existsSync(d)) return; for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else m[path.relative(PROJECTS, p)] = crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex'); } };
  walk(PROJECTS);
  return m;
}
/** 等记录文件连续 2 秒没有变化再返回快照(主回合收尾时命令行还会补写几行)。 */
export async function settledSnapshot() {
  let prev = JSON.stringify(snapshotProjects()); let since = Date.now();
  for (let i = 0; i < 80; i += 1) { await sleep(250); const cur = JSON.stringify(snapshotProjects()); if (cur !== prev) { prev = cur; since = Date.now(); } else if (Date.now() - since >= 2000) break; }
  return JSON.parse(prev);
}
export function findTranscript(sid) {
  if (!fs.existsSync(PROJECTS)) return null;
  for (const d of fs.readdirSync(PROJECTS)) { const p = path.join(PROJECTS, d, `${sid}.jsonl`); if (fs.existsSync(p)) return { dir: path.join(PROJECTS, d), hash: d, file: p }; }
  return null;
}
export function transcriptText(sid) { const t = findTranscript(sid); return t ? fs.readFileSync(t.file, 'utf8') : ''; }

// ---------- 进程 ----------
/** 隔离后端的全部子孙进程(命令行及其子进程)。 */
export function descendants() {
  const rows = execFileSync('/bin/ps', ['-axo', 'pid=,ppid=,command='], { encoding: 'utf8' }).split('\n').map((l) => l.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/)).filter(Boolean).map((m) => ({ pid: Number(m[1]), ppid: Number(m[2]), cmd: m[3] }));
  const kids = new Map(rows.map((r) => [r.pid, r])); const out = [];
  for (const r of rows) { let x = r; for (let i = 0; i < 20 && x; i += 1) { if (x.ppid === BACKEND_PID) { out.push(r); break; } x = kids.get(x.ppid); } }
  return out.filter((r) => !/\bps -axo\b/.test(r.cmd));
}
/** 命令行进程(命令行里含 claude 的子孙)。 */
export const cliProcs = () => descendants().filter((r) => /claude/.test(r.cmd));
/** 在 fn 执行期间每 100ms 采样一次命令行进程数,返回 { value, max, min }。 */
export async function sampleCli(fn) {
  let max = 0; let min = Infinity; let stop = false;
  const loop = (async () => { while (!stop) { const n = cliProcs().length; max = Math.max(max, n); min = Math.min(min, n); await sleep(100); } })();
  try { const value = await fn(); return { value, max, min: min === Infinity ? 0 : min }; } finally { stop = true; await loop; }
}
