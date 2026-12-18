// r234-title-native 的运行环境、假上游(Anthropic Messages 协议)、会话夹具与接口封装。
// 只走后端公开接口(HTTP)与会话记录文件(~/.claude/projects 下的 jsonl)观测;不 import 产品源码。
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { pretrustWorkspace } from '../pretrust.mjs';

export const BPORT = 7751; // 隔离后端
export const UPORT = 7752; // 假上游
export const HAIKU = 'r234-haiku-fake'; // run.sh 里设给后端的 ANTHROPIC_DEFAULT_HAIKU_MODEL
export const MAIN_MODEL = 'claude-sonnet-4-6';
export const ROOT = process.env.R234_ROOT || '';
if (!ROOT) throw new Error('环境不满足:没有 R234_ROOT。请用 bash tests/acceptance/r234-title-native/run.sh 运行');
export const HOME = path.join(ROOT, 'home');
export const TMP = path.join(ROOT, 'tmp');
export const PROJECTS = path.join(HOME, '.claude', 'projects');
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const rid = () => crypto.randomUUID();

export async function api(method, urlPath, body) {
  const init = { method, headers: {} };
  if (body !== undefined) { init.headers['content-type'] = 'application/json'; init.body = JSON.stringify(body); }
  const t0 = Date.now();
  const res = await fetch(`http://127.0.0.1:${BPORT}${urlPath}`, init);
  const text = await res.text();
  let json = null; try { json = JSON.parse(text); } catch { /* 非 JSON */ }
  return { status: res.status, json, text, ms: Date.now() - t0 };
}

// ───────────── 假上游 ─────────────
// 没有工具定义的请求都当作「起标题类」请求;主请求带工具定义。titleMode 控制起标题类请求的回应方式:ok / 500 / empty / nonjson。
export const upstream = { records: [], titleMode: 'ok', seq: 0 };
const textOfMsg = (m) => (typeof m?.content === 'string' ? m.content : (Array.isArray(m?.content) ? m.content.map((b) => b?.text || '').join(' ') : ''));
export function startUpstream() {
  const server = http.createServer(async (req, res) => {
    const chunks = []; for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks).toString('utf8');
    let body = {}; try { body = JSON.parse(raw || '{}'); } catch { /* 忽略 */ }
    const url = req.url || '';
    if (/count_tokens/.test(url)) { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ input_tokens: 12 })); return; }
    if (!/\/v1\/messages/.test(url)) { res.writeHead(404, { 'content-type': 'application/json' }); res.end(JSON.stringify({ type: 'error', error: { type: 'not_found_error', message: 'not found' } })); return; }
    const isMain = Array.isArray(body.tools) && body.tools.length > 0;
    const id = `msg_r234_${++upstream.seq}`; const model = body.model || 'unknown';
    const lastUser = [...(body.messages || [])].reverse().find((m) => m.role === 'user');
    const rec = { n: upstream.seq, at: Date.now(), isMain, model, stream: body.stream === true, text: raw, mode: isMain ? 'main' : upstream.titleMode };
    upstream.records.push(rec);
    let replyText;
    if (isMain) replyText = `R234REPLY ${(textOfMsg(lastUser).match(/R234M[A-Za-z0-9]+/) || [''])[0]}`;
    else {
      if (upstream.titleMode === '500') { res.writeHead(500, { 'content-type': 'application/json' }); res.end(JSON.stringify({ type: 'error', error: { type: 'api_error', message: 'r234 forced 500' } })); return; }
      if (upstream.titleMode === 'nonjson') { res.writeHead(200, { 'content-type': 'text/html' }); res.end('<html>r234 not json</html>'); return; }
      replyText = upstream.titleMode === 'empty' ? '' : JSON.stringify({ title: `R234标题${upstream.seq}` });
    }
    if (body.stream !== true) { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ id, type: 'message', role: 'assistant', model, content: replyText ? [{ type: 'text', text: replyText }] : [], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 5, output_tokens: 3 } })); return; }
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    const ev = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    ev('message_start', { message: { id, type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 20, output_tokens: 1 } } });
    if (replyText) { ev('content_block_start', { index: 0, content_block: { type: 'text', text: '' } }); ev('content_block_delta', { index: 0, delta: { type: 'text_delta', text: replyText } }); ev('content_block_stop', { index: 0 }); }
    ev('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 3 } });
    ev('message_stop', {});
    res.end();
  });
  return new Promise((resolve, reject) => { server.once('error', reject); server.listen(UPORT, '127.0.0.1', () => resolve({ stop: () => new Promise((r) => { server.closeAllConnections?.(); server.close(() => r()); }) })); });
}
/** 起标题类请求:没有工具定义、不是 count_tokens;可按 tag(首条消息里的标记)过滤,避免串到别的会话。 */
export const titleReqs = (tag, since = 0) => upstream.records.filter((r) => !r.isMain && r.n > since && (!tag || r.text.includes(tag)));
export const mainReqs = (tag, since = 0) => upstream.records.filter((r) => r.isMain && r.n > since && (!tag || r.text.includes(tag)));
export const mark = () => upstream.seq; // 取当前水位,之后的请求 n 都大于它

// ───────────── 会话夹具 ─────────────
/** isNew=true:新会话(不预先给会话号,发第一条消息后由后端定,再从工作区的记录目录里认出来)。 */
export function newCtx(tag, isNew = false) {
  const workspace = path.join(ROOT, 'ws', `${tag}${rid().slice(0, 6)}`);
  fs.mkdirSync(workspace, { recursive: true });
  pretrustWorkspace(HOME, workspace); // r249c:工作区登记为已信任(后端已在运行,真实命令行的 workspace-trust 读这份记录)
  const hash = workspace.replace(/[^a-zA-Z0-9]/g, '-');
  const sid = isNew ? null : rid();
  return { tag, workspace, hash, sid, isNew, file: sid ? path.join(PROJECTS, hash, `${sid}.jsonl`) : null };
}
/** 新会话发完第一条消息后,按工作区记录目录里唯一的 jsonl 认出会话号。 */
export function adoptSession(ctx) {
  const dir = path.join(PROJECTS, ctx.hash);
  const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl')) : [];
  if (files.length !== 1) throw new Error(`环境不满足:新会话的记录目录里应恰有 1 份 jsonl,实际 ${JSON.stringify(files)}`);
  ctx.sid = files[0].replace(/\.jsonl$/, ''); ctx.file = path.join(dir, files[0]);
}
/** 写一份没有任何标题的老会话:一问一答。firstText 是首条真实用户消息。 */
export function seedOld(ctx, firstText) {
  const base = { isSidechain: false, userType: 'external', entrypoint: 'cli', cwd: ctx.workspace, sessionId: ctx.sid, version: '2.1.341', gitBranch: '' };
  const u = rid(); const a = rid();
  const lines = [
    { parentUuid: null, ...base, type: 'user', message: { role: 'user', content: firstText }, uuid: u, timestamp: '2026-12-01T10:00:00.000Z', permissionMode: 'default' },
    { parentUuid: u, ...base, type: 'assistant', message: { id: `msg_${a.slice(0, 8)}`, type: 'message', role: 'assistant', model: 'claude-sonnet-4-5', content: [{ type: 'text', text: '好的,已处理。' }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 10, output_tokens: 5 } }, requestId: `req_${a.slice(0, 8)}`, uuid: a, timestamp: '2026-12-01T10:00:01.000Z' },
  ];
  fs.mkdirSync(path.dirname(ctx.file), { recursive: true });
  fs.writeFileSync(ctx.file, `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`);
}
export const records = (ctx) => { try { return fs.readFileSync(ctx.file, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean); } catch { return []; } };
export const aiTitles = (ctx) => records(ctx).filter((r) => r.type === 'ai-title').map((r) => r.aiTitle);

export async function chat(ctx, prompt, extra = {}) {
  const epoch = (await api('GET', '/api/health')).json.serverEpoch;
  return api('POST', '/api/chat', { prompt, clientTurnId: `ct${rid().slice(0, 10)}`, serverEpoch: epoch, ...(ctx.sid ? { sessionId: ctx.sid } : {}), cwd: ctx.workspace, model: MAIN_MODEL, permissionMode: 'default', globalRead: true, keepAlive: true, messageUuid: rid(), ...extra });
}
/** 等助手回复(文字含 R234REPLY <标记>)写进会话记录,再多等一小会儿让回合收尾。 */
export async function waitReply(ctx, marker, timeoutMs = 60000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (ctx.isNew && !ctx.sid) { try { adoptSession(ctx); } catch { /* 还没出现 */ } }
    if (records(ctx).some((r) => r.type === 'assistant' && JSON.stringify(r.message?.content || '').includes(`R234REPLY ${marker}`))) { await sleep(500); return true; }
    await sleep(200);
  }
  return false;
}
/** 发一条消息并等回复落盘;发送接口必须 200、回复必须出现,否则直接抛错(环境问题与断言失败分开)。 */
export async function sendAndWait(ctx, prompt, marker, extra = {}) {
  const r = await chat(ctx, prompt, extra);
  if (r.status !== 200) throw new Error(`环境不满足:POST /api/chat 应 200,实际 ${r.status} ${r.text.slice(0, 300)}`);
  if (!(await waitReply(ctx, marker))) throw new Error(`环境不满足:60 秒内没等到会话 ${ctx.sid} 的回复落盘(标记 ${marker});发送应答 ${r.text.slice(0, 300)};上游收到 ${upstream.records.length} 条;记录末尾 ${JSON.stringify(records(ctx).slice(-2)).slice(0, 600)};后端日志见 ${ROOT}/server.stderr.log`);
}
/** 等会话记录里出现 ai-title(命令行自己起的标题)。 */
export async function waitAiTitle(ctx, timeoutMs = 20000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) { if (aiTitles(ctx).length) return aiTitles(ctx); await sleep(200); }
  return [];
}
export const postTitle = (ctx, firstUser, extra = {}) => api('POST', '/api/chat/title', { firstUser, firstAssistant: '', cwd: ctx.workspace, model: HAIKU, sessionId: ctx.sid, ...extra });
export async function listItem(ctx) {
  const r = await api('GET', `/api/projects/${encodeURIComponent(ctx.hash)}/sessions`);
  return Array.isArray(r.json) ? (r.json.find((x) => x.sessionId === ctx.sid) || null) : null;
}
