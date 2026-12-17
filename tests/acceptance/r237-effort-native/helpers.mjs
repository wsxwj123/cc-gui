// r237-effort-native 的运行环境、假上游(Anthropic Messages 协议)、会话夹具与接口封装。
// 只走后端公开接口(HTTP)、命令行进程登记(~/.claude/sessions)、会话记录文件与假上游收到的请求来观测;不 import 产品源码。
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { pretrustWorkspace } from '../pretrust.mjs';

export const BPORT = 7771; // 隔离后端
export const UPORT = 7772; // 假上游
export const MODEL = 'claude-opus-4-7'; // 该模型的上游请求会带 output_config.effort
export const ROOT = process.env.R237_ROOT || '';
if (!ROOT) throw new Error('环境不满足:没有 R237_ROOT。请用 bash tests/acceptance/r237-effort-native/run.sh 运行');
export const HOME = path.join(ROOT, 'home');
export const PROJECTS = path.join(HOME, '.claude', 'projects');
export const SESSIONS = path.join(HOME, '.claude', 'sessions');
export const SETTINGS = path.join(HOME, '.claude', 'settings.json');
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const rid = () => crypto.randomUUID();
export const envFail = (msg) => new Error(`环境不满足:${msg}`);

export async function api(method, urlPath, body) {
  const init = { method, headers: {} };
  if (body !== undefined) { init.headers['content-type'] = 'application/json'; init.body = JSON.stringify(body); }
  const res = await fetch(`http://127.0.0.1:${BPORT}${urlPath}`, init);
  const text = await res.text();
  let json = null; try { json = JSON.parse(text); } catch { /* 非 JSON */ }
  return { status: res.status, json, text };
}

// ───────────── 假上游 ─────────────
// 主请求 = 带工具定义的 /v1/messages。回复规则(按「最后一条带 R237M 标记的用户文字消息」):
//  - 标记消息含 R237BG 且还没有工具结果:回一个后台 Bash 调用(run_in_background,命令 sleep 90 并带本次运行的标记便于认出);
//  - 标记消息含 R237SLOW:该标记第一次出现时先拖 SLOW_MS 毫秒再回(模拟慢响应);
//  - 其余:回 `R237REPLY <标记>`。
export const SLOW_MS = 6000;
export const upstream = { records: [], seq: 0, slowDone: new Set() };
const blocksOf = (m) => (typeof m?.content === 'string' ? [{ type: 'text', text: m.content }] : (Array.isArray(m?.content) ? m.content : []));
const markerOfBody = (body) => {
  for (const m of [...(body.messages || [])].reverse()) {
    if (m.role !== 'user') continue;
    const txt = blocksOf(m).filter((b) => b?.type === 'text').map((b) => b.text || '').join('\n');
    const hit = txt.match(/R237M[A-Za-z0-9]+/);
    if (hit) return { marker: hit[0], text: txt };
  }
  return { marker: '', text: '' };
};
const hasToolResultAtEnd = (body) => {
  const last = (body.messages || [])[(body.messages || []).length - 1];
  return !!last && last.role === 'user' && blocksOf(last).some((b) => b?.type === 'tool_result');
};
export function startUpstream() {
  const server = http.createServer(async (req, res) => {
    const chunks = []; for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks).toString('utf8');
    let body = {}; try { body = JSON.parse(raw || '{}'); } catch { /* 忽略 */ }
    const url = req.url || '';
    if (/count_tokens/.test(url)) { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ input_tokens: 12 })); return; }
    if (!/\/v1\/messages/.test(url)) { res.writeHead(404, { 'content-type': 'application/json' }); res.end(JSON.stringify({ type: 'error', error: { type: 'not_found_error', message: 'not found' } })); return; }
    const isMain = Array.isArray(body.tools) && body.tools.length > 0;
    const n = ++upstream.seq;
    const { marker, text } = markerOfBody(body);
    const rec = { n, at: Date.now(), isMain, model: body.model, effort: body.output_config?.effort, stream: body.stream === true, raw, marker };
    upstream.records.push(rec);
    const id = `msg_r237_${n}`; const model = body.model || 'unknown';
    const toolResultBack = hasToolResultAtEnd(body);
    const wantBg = isMain && /R237BG/.test(text) && !toolResultBack && !JSON.stringify(body.messages || []).includes('tool_use_id');
    if (isMain && /R237SLOW/.test(text) && !upstream.slowDone.has(marker)) { upstream.slowDone.add(marker); await sleep(SLOW_MS); }
    const replyText = isMain ? `R237REPLY ${marker}` : '{"title":"r237"}';
    if (body.stream !== true) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id, type: 'message', role: 'assistant', model, content: [{ type: 'text', text: replyText }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 5, output_tokens: 3 } }));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    const ev = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    ev('message_start', { message: { id, type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 20, output_tokens: 1 } } });
    if (wantBg) {
      const input = { command: `sleep 90 # ${bgTag()}`, run_in_background: true, description: 'r237 background' };
      ev('content_block_start', { index: 0, content_block: { type: 'tool_use', id: `toolu_r237_${n}`, name: 'Bash', input: {} } });
      ev('content_block_delta', { index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(input) } });
      ev('content_block_stop', { index: 0 });
      ev('message_delta', { delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 3 } });
    } else {
      ev('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
      ev('content_block_delta', { index: 0, delta: { type: 'text_delta', text: replyText } });
      ev('content_block_stop', { index: 0 });
      ev('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 3 } });
    }
    ev('message_stop', {});
    res.end();
  });
  return new Promise((resolve, reject) => { server.once('error', reject); server.listen(UPORT, '127.0.0.1', () => resolve({ stop: () => new Promise((r) => { server.closeAllConnections?.(); server.close(() => r()); }) })); });
}
export const bgTag = () => `r237bg-${path.basename(ROOT)}`;
export const mainReqs = () => upstream.records.filter((r) => r.isMain);
/** 第一次出现该标记的主请求(「第一次出现这条消息内容的那次上游请求」)。 */
export const firstReqWith = (marker) => mainReqs().find((r) => r.raw.includes(marker)) || null;
/** 从该标记第一次出现起的所有主请求(含之后的)。 */
export const reqsFrom = (marker) => { const f = firstReqWith(marker); return f ? mainReqs().filter((r) => r.n >= f.n) : []; };

// ───────────── 会话夹具 ─────────────
/** r249c:把工作区登记为已信任(后端已在运行,真实命令行的 workspace-trust 读隔离家目录的 .claude.json)。 */
export function trust(workspace) { pretrustWorkspace(path.join(ROOT, 'home'), workspace); }
export function newCtx(tag) {
  const workspace = path.join(ROOT, 'ws', `${tag}${rid().slice(0, 6)}`);
  fs.mkdirSync(workspace, { recursive: true });
  trust(workspace);
  return { tag, workspace, hash: workspace.replace(/[^a-zA-Z0-9]/g, '-'), sid: null };
}
/** 新会话发完第一条消息后,按工作区记录目录里唯一的 jsonl 认出会话号。 */
function adoptSession(ctx) {
  const dir = path.join(PROJECTS, ctx.hash);
  const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl')) : [];
  if (files.length === 1) ctx.sid = files[0].replace(/\.jsonl$/, '');
}
const walk = (dir, out = []) => { try { for (const e of fs.readdirSync(dir, { withFileTypes: true })) { const p = path.join(dir, e.name); if (e.isDirectory()) walk(p, out); else if (e.name.endsWith('.jsonl')) out.push(p); } } catch { /* 目录还没有 */ } return out; };
/** 会话记录里出现过的全部文字(不限工作区目录,换工作区的用例也能找到)。 */
export const allTranscriptText = () => walk(PROJECTS).map((f) => { try { return fs.readFileSync(f, 'utf8'); } catch { return ''; } }).join('\n');

export async function chat(ctx, prompt, extra = {}) {
  const epoch = (await api('GET', '/api/health')).json.serverEpoch;
  return api('POST', '/api/chat', { prompt, clientTurnId: `ct${rid().slice(0, 10)}`, serverEpoch: epoch, ...(ctx.sid ? { sessionId: ctx.sid } : {}), cwd: ctx.workspace, model: MODEL, permissionMode: 'default', globalRead: true, keepAlive: true, messageUuid: rid(), ...extra });
}
/** 等回复(文字含 R237REPLY <标记>)写进会话记录,再多等一会儿让回合收尾。 */
export async function waitReply(ctx, marker, timeoutMs = 90000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (!ctx.sid) adoptSession(ctx);
    if (allTranscriptText().includes(`R237REPLY ${marker}`)) { await sleep(700); return true; }
    await sleep(200);
  }
  return false;
}
/** 发一条并等回复;发送接口必须 200、回复必须出现,否则抛「环境不满足」(与断言失败分开)。返回发送应答。 */
export async function sendAndWait(ctx, prompt, marker, extra = {}) {
  const r = await chat(ctx, prompt, extra);
  if (r.status !== 200) throw envFail(`POST /api/chat 应 200,实际 ${r.status} ${r.text.slice(0, 300)}`);
  if (!(await waitReply(ctx, marker))) throw envFail(`90 秒内没等到标记 ${marker} 的回复;上游收到 ${upstream.records.length} 条;后端日志见 ${ROOT}/server.stderr.log`);
  return r;
}
/** 处理消息的命令行进程号:进程登记里 sessionId 或工作目录对得上、且仍存活的,取启动最晚的一个。 */
export function handlerPid(ctx) {
  let best = null;
  try {
    for (const f of fs.readdirSync(SESSIONS).filter((x) => /^\d+\.json$/.test(x))) {
      let j; try { j = JSON.parse(fs.readFileSync(path.join(SESSIONS, f), 'utf8')); } catch { continue; }
      if (!(j.sessionId === ctx.sid || j.cwd === ctx.workspace)) continue;
      try { process.kill(j.pid, 0); } catch { continue; }
      if (!best || (j.startedAt || 0) >= (best.startedAt || 0)) best = j;
    }
  } catch { /* 目录还没有 */ }
  return best ? best.pid : null;
}
export const pidOrFail = (ctx) => { const p = handlerPid(ctx); if (!p) throw envFail(`进程登记里找不到会话 ${ctx.sid} 的存活命令行进程(${SESSIONS})`); return p; };
/** 本次运行留下的后台 sleep 是否还在(进程命令行里带本次运行标记)。 */
export const bgAlive = () => { try { return execFileSync('pgrep', ['-f', bgTag()], { encoding: 'utf8' }).trim().length > 0; } catch { return false; } };
export const readSettingsBytes = () => fs.readFileSync(SETTINGS);
export const mk = (tag) => `R237M${tag}${rid().replace(/-/g, '').slice(0, 6)}`;
