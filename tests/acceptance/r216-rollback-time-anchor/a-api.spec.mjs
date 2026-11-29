// r216-rollback-time-anchor 接口与纯函数验收 A1–A8:不开页面。纯函数直接导入接口约定列出的导出函数(只调用),接口类用例走本套件隔离后端。
// 假命令行的输入日志(helpers/fake-claude.mjs)用来断言「这条消息从没交给命令行 / 交给命令行时带了什么 uuid」。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { test, expect } from '@playwright/test';
import { seedSession, writeScenario, requestAbort, readFile, recordsOf, stdinLog, launchLog, uniqueTag, checkpointsDir, WORKTREE } from './helpers/fixtures.mjs';
import { api } from './helpers/runtime.mjs';

const hist = await import(pathToFileURL(path.join(WORKTREE, 'server', 'routes', 'session-history.js')).href);
const chatMod = await import(pathToFileURL(path.join(WORKTREE, 'server', 'routes', 'chat.js')).href);
const newMsgUuid = () => crypto.randomUUID(); // 小写第 4 版
const sha256 = (t) => crypto.createHash('sha256').update(t).digest('hex');
const E_AMBIG = '会话里有多条记录用了这个编号,为免截错没有裁剪';
const E_NOT_FOUND = '会话里找不到该锚点';
const E_PREV_FMT = 'prevPromptUuid 必须是 1 到 128 位字母、数字、_ 或 -';
const E_PREV_WITH_TS = 'prevPromptUuid 只能与 uuid 一起给';
const E_MSG_FMT = 'messageUuid 必须是小写的第 4 版标准 UUID';

// ───────── 合成会话记录(纯函数用例用)─────────
const SID = 'a2160000-0000-4000-8000-000000000001';
const TS = (sec) => new Date(Date.UTC(2026, 10, 27, 10, 0, sec)).toISOString();
const rid = () => crypto.randomUUID();
const R = {
  enq: (content = 'q') => ({ type: 'queue-operation', operation: 'enqueue', timestamp: TS(1), sessionId: SID, content }),
  deq: () => ({ type: 'queue-operation', operation: 'dequeue', timestamp: TS(1), sessionId: SID }),
  noUuid: (type) => ({ type, sessionId: SID }),
  att: (kind) => ({ type: 'attachment', uuid: rid(), attachment: { type: kind }, timestamp: TS(1), sessionId: SID }),
  asst: () => ({ type: 'assistant', uuid: rid(), message: { role: 'assistant', content: [{ type: 'text', text: '回复' }] }, timestamp: TS(2), sessionId: SID }),
  meta: () => ({ type: 'user', uuid: rid(), isMeta: true, message: { role: 'user', content: '<command-name>/context</command-name>' }, timestamp: TS(1), sessionId: SID }),
  boundary: () => ({ type: 'system', subtype: 'compact_boundary', uuid: rid(), timestamp: TS(1), sessionId: SID }),
  summary: () => ({ type: 'user', uuid: rid(), isCompactSummary: true, message: { role: 'user', content: '摘要' }, timestamp: TS(1), sessionId: SID }),
  user: (uuid, text = '问题') => ({ type: 'user', uuid, message: { role: 'user', content: text }, timestamp: TS(1), sessionId: SID }),
  title: (t) => ({ type: 'custom-title', customTitle: t, sessionId: SID }),
};
const toRaw = (recs) => `${recs.map((r) => JSON.stringify(r)).join('\n')}\n`;
/** 一份会话记录:共用前缀(summary、u0、a0)+ seq + 锚点之后的回复与改名记录。返回 { recs, raw, A(锚点 uuid) }。seqFn(A) 返回 seq。 */
function sessionOf(seqFn) {
  const A = rid();
  const pre = [{ type: 'summary', summary: 'A1', leafUuid: 'x' }, R.user(rid(), '之前的问题'), R.asst()];
  const recs = [...pre, ...seqFn(A), R.asst(), R.title('甲')];
  return { recs, raw: toRaw(recs), A, preLen: pre.length };
}

// A1:接口约定 3.0 的 9 个附带前缀示例。
test('A1 附带前缀:9 种命令行写盘形态下,按编号截断都从排队记录起截,之前逐字保留,标题类记录接回末尾', () => {
  const EX = [
    ['enqueue,dequeue,user', (A) => [R.enq(), R.deq(), R.user(A)], (s) => 0],
    ['enqueue,dequeue,tools-used,user(@文件)', (A) => [R.enq(), R.deq(), R.noUuid('tools-used'), R.user(A)], () => 0],
    ['assistant,enqueue,dequeue,user(isMeta),user(命令)', (A) => [R.asst(), R.enq(), R.deq(), R.meta(), R.user(A)], () => 1],
    ['enqueue,dequeue,attachment(goal_status),user(/goal)', (A) => [R.enq(), R.deq(), R.att('goal_status'), R.user(A)], () => 0],
    ['enqueue,dequeue,compact_boundary,isCompactSummary,isMeta,user(/compact)', (A) => [R.enq(), R.deq(), R.boundary(), R.summary(), R.meta(), R.user(A)], () => 0],
    ['enqueue,dequeue,attachment(hook_success),attachment(hook_additional_context),user', (A) => [R.enq(), R.deq(), R.att('hook_success'), R.att('hook_additional_context'), R.user(A)], () => 0],
    ['assistant,last-prompt,atis-latch,enqueue,dequeue,user(保留 last-prompt 与 atis-latch)', (A) => [R.asst(), R.noUuid('last-prompt'), R.noUuid('atis-latch'), R.enq(), R.deq(), R.user(A)], () => 3],
    ['enqueue(A 的),assistant,attachment,last-prompt,atis-latch,dequeue,user(上一回合进行中送达)', (A) => [R.enq(), R.asst(), R.att('queued_command'), R.noUuid('last-prompt'), R.noUuid('atis-latch'), R.deq(), R.user(A)], () => 5],
    ['assistant,user(isMeta),user(没有排队记录)', (A) => [R.asst(), R.meta(), R.user(A)], () => 2],
  ];
  const bad = [];
  for (const [name, seq, sIn] of EX) {
    const { recs, raw, A, preLen } = sessionOf(seq);
    const S = preLen + sIn();
    const total = raw.split('\n').length;
    const r = hist.applyHistoryOp('trim', raw, { uuid: A });
    if (!r.ok) { bad.push(`${name}:应成功,实际 ${JSON.stringify(r).slice(0, 160)}`); continue; }
    const want = `${recs.slice(0, S).map((x) => JSON.stringify(x)).join('\n')}\n${JSON.stringify(R.title('甲'))}\n`;
    if (r.newContent !== want) bad.push(`${name}:新内容应为前 ${S} 行原样 + 接回的改名记录;实际 ${r.newContent.split('\n').length - 1} 行`);
    if (r.changed !== true) bad.push(`${name}:changed 应为 true`);
    const wantReport = { op: 'trim', anchor: { kind: 'uuid', uuid: A }, removedFromLine: S, removedRecords: total - S, keptRecords: S };
    if (JSON.stringify(r.report) !== JSON.stringify(wantReport)) bad.push(`${name}:report 应为 ${JSON.stringify(wantReport)},实际 ${JSON.stringify(r.report)}`);
    const wantRange = { kind: 'lines', fromLine: S, toLine: total };
    if (JSON.stringify(r.affectedRange) !== JSON.stringify(wantRange)) bad.push(`${name}:affectedRange 应为 ${JSON.stringify(wantRange)},实际 ${JSON.stringify(r.affectedRange)}`);
  }
  expect(bad, `A1 不符之处:\n${bad.join('\n')}`).toEqual([]);
});

// A2:同一编号出现两次。
test('A2 记录里同一编号出现两次:纯函数与接口预览都应 409 SESSION_ANCHOR_AMBIGUOUS,会话文件不变', async () => {
  const dupId = rid();
  const raw = toRaw([{ type: 'summary', summary: 'A2', leafUuid: 'x' }, R.user(dupId, '第一次'), R.asst(), R.user(dupId, '第二次'), R.asst()]);
  const r = hist.applyHistoryOp('trim', raw, { uuid: dupId });
  expect(r, '纯函数应拒绝').toMatchObject({ ok: false, status: 409, code: 'SESSION_ANCHOR_AMBIGUOUS', error: E_AMBIG });
  const ctx = seedSession(uniqueTag(), () => raw.split('\n').filter(Boolean));
  try {
    const before = readFile(ctx);
    const pv = await api('POST', `/api/sessions/${ctx.sid}/trim`, { projectHash: ctx.hash, uuid: dupId, dryRun: true });
    expect(pv.status, `接口预览状态(${pv.text.slice(0, 160)})`).toBe(409);
    expect(pv.json, '接口预览应答').toMatchObject({ ok: false, code: 'SESSION_ANCHOR_AMBIGUOUS', error: E_AMBIG });
    expect(readFile(ctx), '会话文件应逐字不变').toBe(before);
  } finally { requestAbort(ctx.workspaceName); }
});

// ───────── 接口类用例共用 ─────────
let EPOCH = null;
async function chatBody(ctx, prompt, extra = {}) {
  if (!EPOCH) EPOCH = (await api('GET', '/api/health')).json.serverEpoch;
  return { prompt, clientTurnId: `ct${crypto.randomBytes(5).toString('hex')}`, serverEpoch: EPOCH, sessionId: ctx.sid, cwd: ctx.workspace, model: 'claude-sonnet-4-6', permissionMode: 'default', globalRead: true, keepAlive: true, promptSuggestions: 'auto', genui: true, ...extra };
}
const chat = async (ctx, prompt, extra) => api('POST', '/api/chat', await chatBody(ctx, prompt, extra));
const trim = (ctx, body) => api('POST', `/api/sessions/${ctx.sid}/trim`, { projectHash: ctx.hash, ...body });
const backupsOf = (ctx) => fs.readdirSync(path.dirname(ctx.file)).filter((f) => f.startsWith(`${ctx.sid}.jsonl.histbak-`));
/** 等假命令行把 text 这一轮跑完(会话记录里出现该提问行之后的 last-prompt)。 */
async function waitRoundOver(ctx, text) {
  await expect.poll(() => {
    const recs = recordsOf(readFile(ctx));
    const at = recs.findIndex((r) => r && r.type === 'user' && r.message && r.message.content === text);
    return at >= 0 && recs.slice(at).some((r) => r && r.type === 'last-prompt');
  }, { message: `「${text}」这一轮应跑完`, timeout: 30_000 }).toBe(true);
}
const userRow = (ctx, text) => recordsOf(readFile(ctx)).find((r) => r && r.type === 'user' && r.message && r.message.content === text);
const absentReport = (msg, total) => ({ op: 'trim', anchor: { kind: 'uuid', uuid: msg }, absent: true, removedFromLine: null, removedRecords: 0, keptRecords: total });
const withApiCtx = (fn, opts) => async () => {
  const ctx = seedSession(uniqueTag(), opts && opts.lines);
  try { writeScenario({ chunkCount: 3, chunkIntervalMs: 100 }); await fn(ctx); } finally { requestAbort(ctx.workspaceName); }
};

/** 「本来就不在」的预览 + 提交(第一条消息的前一条 = prev)。返回 { pv, sub }。 */
async function absentPreviewAndCommit(ctx, msg, prev) {
  // 会话开着「下一步提示建议」时,命令行写完回答后服务端还要再等最多约 4 秒,这段时间里这一轮仍算在跑,预览按 3.5.4 回 409 SESSION_RUNNING
  // (页面的回退遇到它也是重试约 6 秒)。这里同样有上限地重试,等这一轮在服务端结算;其他状态码与应答不重试,照常断言。
  const deadline = Date.now() + 12_000;
  let pv = await trim(ctx, { uuid: msg, prevPromptUuid: prev, dryRun: true });
  while (pv.status === 409 && pv.json?.code === 'SESSION_RUNNING' && Date.now() < deadline) {
    await new Promise((res) => setTimeout(res, 300));
    pv = await trim(ctx, { uuid: msg, prevPromptUuid: prev, dryRun: true });
  }
  const before = readFile(ctx);
  const total = before.split('\n').length;
  expect(pv.status, `预览状态(${pv.text.slice(0, 200)})`).toBe(200);
  expect(pv.json, '预览应答').toMatchObject({ ok: true, changed: false, requiresNewSession: false, report: absentReport(msg, total), affectedRange: { kind: 'lines', fromLine: total, toLine: total } });
  const sub = await trim(ctx, { uuid: msg, prevPromptUuid: prev, dryRun: false, baseVersion: pv.json.baseVersion, previewToken: pv.json.previewToken });
  expect(sub.status, `提交状态(${sub.text.slice(0, 200)})`).toBe(200);
  expect(sub.json, '提交应答').toMatchObject({ ok: true, changed: false, backupRef: null, resultSessionId: ctx.sid, compatibility: 'compatible', report: absentReport(msg, total) });
  expect(typeof sub.json.resultVersion, '提交应答带 resultVersion').toBe('string');
  expect(sha256(readFile(ctx)), '提交后会话文件哈希应不变').toBe(sha256(before));
  expect(backupsOf(ctx), '「本来就不在」不应写备份').toEqual([]);
}
const WITHDRAWN = { ok: false, code: 'CHAT_MESSAGE_WITHDRAWN', error: '这条消息已经回退，没有交给命令行' };

// A3:本来就不在 → 回滚完成、记录不动、之后用这个编号发送被拒。
test('A3a 本来就不在(冷启动):预览与提交都按「本来就不在」完成且不写备份,之后用这个编号发送 409 CHAT_MESSAGE_WITHDRAWN,命令行没被启动', withApiCtx(async (ctx) => {
  const msg = newMsgUuid();
  await absentPreviewAndCommit(ctx, msg, ctx.u0);
  const r = await chat(ctx, 'A3a 被撤回的消息', { messageUuid: msg });
  expect(r.status, `发送状态(${r.text.slice(0, 200)})`).toBe(409);
  expect(r.json, '发送应答').toEqual(WITHDRAWN);
  await new Promise((res) => setTimeout(res, 1_500));
  expect(launchLog(ctx.workspaceName), '假命令行不应被启动').toEqual([]);
  expect(stdinLog(ctx.workspaceName), '假命令行不应收到任何消息').toEqual([]);
}));

test('A3b 本来就不在(会话有常驻空闲进程):提交后再发一条别的消息让进程留着,用撤回的编号发送仍 409,假命令行没收到', withApiCtx(async (ctx) => {
  const t1 = 'A3b 先发一条';
  const r1 = await chat(ctx, t1, { messageUuid: newMsgUuid() });
  expect(r1.status, `首发状态(${r1.text.slice(0, 200)})`).toBe(200);
  await waitRoundOver(ctx, t1);
  const msg = newMsgUuid();
  await absentPreviewAndCommit(ctx, msg, userRow(ctx, t1).uuid);
  const t2 = 'A3b 提交后再发一条';
  const r2 = await chat(ctx, t2, { messageUuid: newMsgUuid() });
  expect(r2.status, `再发状态(${r2.text.slice(0, 200)})`).toBe(200);
  await waitRoundOver(ctx, t2);
  const launches = launchLog(ctx.workspaceName).length;
  const r = await chat(ctx, 'A3b 被撤回的消息', { messageUuid: msg });
  expect(r.status, `撤回编号的发送状态(${r.text.slice(0, 200)})`).toBe(409);
  expect(r.json, '发送应答').toEqual(WITHDRAWN);
  await new Promise((res) => setTimeout(res, 1_500));
  expect(launchLog(ctx.workspaceName).length, '被拒的发送不应启动新进程').toBe(launches);
  expect(stdinLog(ctx.workspaceName).filter((e) => e.text === 'A3b 被撤回的消息'), '假命令行从没收到被撤回的消息').toEqual([]);
}));

// A4:判不出「本来就不在」→ 404 SESSION_NOT_FOUND(与改动前相同)。
test('A4 判不出本来就不在:没给前一条 / 找不到前一条 / 前一条之后有提问行 / 前一条之后只有一条入队记录,预览都是 404 SESSION_NOT_FOUND', async () => {
  const bad = [];
  const cases = [
    ['没给 prevPromptUuid', undefined, undefined],
    ['前一条在记录里找不到', 'no-such-prev', undefined],
    ['前一条之后有提问行', 'U0', (c) => [{ type: 'summary', summary: 'A4', leafUuid: 'x' }, c.mk.user(c.u0, null, '前一条', '2026-11-27T10:00:00.000Z'), c.mk.asst(c.a0, c.u0, '回复', '2026-11-27T10:00:01.000Z'), c.mk.user(rid(), c.a0, '后面还有一条提问', '2026-11-27T10:00:02.000Z')]],
    ['前一条之后只有一条入队记录', 'U0', (c) => [{ type: 'summary', summary: 'A4', leafUuid: 'x' }, c.mk.user(c.u0, null, '前一条', '2026-11-27T10:00:00.000Z'), c.mk.asst(c.a0, c.u0, '回复', '2026-11-27T10:00:01.000Z'), R.enq('排队的消息')]],
  ];
  for (const [name, prevIn, lines] of cases) {
    const ctx = seedSession(uniqueTag(), lines);
    try {
      const before = readFile(ctx);
      const prev = prevIn === 'U0' ? ctx.u0 : prevIn;
      const pv = await trim(ctx, { uuid: newMsgUuid(), ...(prev ? { prevPromptUuid: prev } : {}), dryRun: true });
      if (pv.status !== 404 || JSON.stringify(pv.json) !== JSON.stringify({ ok: false, code: 'SESSION_NOT_FOUND', error: E_NOT_FOUND })) bad.push(`${name}:应 404 SESSION_NOT_FOUND「${E_NOT_FOUND}」,实际 ${pv.status} ${pv.text.slice(0, 160)}`);
      if (readFile(ctx) !== before) bad.push(`${name}:会话文件不应变`);
    } finally { requestAbort(ctx.workspaceName); }
  }
  expect(bad, `A4 不符之处:\n${bad.join('\n')}`).toEqual([]);
});

// A5a:发送与裁剪的 400。
test('A5a 新增 400:裁剪的 prevPromptUuid 格式错 / 与 fromTimestamp 同给,发送的 messageUuid 大写、非第 4 版、空串、数字(接口与纯函数),错误都不放行', withApiCtx(async (ctx) => {
  const bad = [];
  const u = newMsgUuid();
  const t1 = await trim(ctx, { uuid: u, prevPromptUuid: 'bad id!', dryRun: true });
  if (t1.status !== 400 || JSON.stringify(t1.json) !== JSON.stringify({ ok: false, code: 'SESSION_INVALID_INPUT', error: E_PREV_FMT })) bad.push(`裁剪 prevPromptUuid 格式错:应 400 SESSION_INVALID_INPUT「${E_PREV_FMT}」,实际 ${t1.status} ${t1.text.slice(0, 160)}`);
  const t2 = await trim(ctx, { fromTimestamp: '2026-11-27T10:00:00.000Z', prevPromptUuid: 'ok-id', dryRun: true });
  if (t2.status !== 400 || JSON.stringify(t2.json) !== JSON.stringify({ ok: false, code: 'SESSION_INVALID_INPUT', error: E_PREV_WITH_TS })) bad.push(`裁剪 prevPromptUuid 与 fromTimestamp 同给:应 400「${E_PREV_WITH_TS}」,实际 ${t2.status} ${t2.text.slice(0, 160)}`);
  const upper = newMsgUuid().toUpperCase();
  // 版本位固定是下标 14 的那个字符,直接改它。按「第一个以 4 开头的分段」替换的写法,
  // 第二段恰好以 4 开头时(约 1/16)会改错位置,造出来的仍是合法的第 4 版编号。
  const v4 = newMsgUuid();
  const v1 = `${v4.slice(0, 14)}1${v4.slice(15)}`;
  for (const [name, val] of [['大写', upper], ['非第 4 版', v1], ['空串', ''], ['数字', 123]]) {
    const r = await chat(ctx, `A5a ${name}`, { messageUuid: val });
    if (r.status !== 400 || JSON.stringify(r.json) !== JSON.stringify({ ok: false, code: 'CHAT_INVALID_INPUT', error: E_MSG_FMT })) bad.push(`发送 messageUuid ${name}:应 400 CHAT_INVALID_INPUT「${E_MSG_FMT}」,实际 ${r.status} ${r.text.slice(0, 160)}`);
    const pure = chatMod.validateChatTurnInput(await chatBody(ctx, `A5a ${name}`, { messageUuid: val }));
    if (!(pure && pure.ok === false && pure.status === 400 && pure.code === 'CHAT_INVALID_INPUT' && pure.error === E_MSG_FMT)) bad.push(`validateChatTurnInput messageUuid ${name}:应返回 400 CHAT_INVALID_INPUT,实际 ${JSON.stringify(pure)}`);
  }
  const okPure = chatMod.validateChatTurnInput(await chatBody(ctx, 'A5a 合法', { messageUuid: newMsgUuid() }));
  if (okPure && okPure.error === E_MSG_FMT) bad.push('validateChatTurnInput:合法的 messageUuid 不应被这一项拦下');
  await new Promise((res) => setTimeout(res, 1_000));
  if (stdinLog(ctx.workspaceName).length) bad.push(`被拒的发送不应交给命令行,但日志里有 ${stdinLog(ctx.workspaceName).length} 条`);
  expect(bad, `A5a 不符之处:\n${bad.join('\n')}`).toEqual([]);
}));

// A5b:建检查点与挑快照的 400。
test('A5b 新增 400:建检查点的三种错误(不拍快照、meta.json 不变)与挑快照的 uuid 格式错', withApiCtx(async (ctx) => {
  const bad = [];
  const metaFile = path.join(checkpointsDir(ctx.sid), 'meta.json');
  const metaNow = () => { try { return fs.readFileSync(metaFile, 'utf8'); } catch { return null; } };
  const dirNow = () => { try { return fs.readdirSync(checkpointsDir(ctx.sid)).sort().join(','); } catch { return null; } };
  const metaBefore = metaNow(); const dirBefore = dirNow();
  const base = { sessionId: ctx.sid, cwd: ctx.workspace, promptPreview: 'A5b', messageTimestamp: Date.now(), clientMessageId: 'a5b' };
  const cases = [
    ['messageUuid 大写', { messageUuid: newMsgUuid().toUpperCase() }, E_MSG_FMT],
    ['prevPromptUuid 格式错', { messageUuid: newMsgUuid(), prevPromptUuid: 'bad id!' }, E_PREV_FMT],
    ['只给 prevPromptUuid', { prevPromptUuid: 'ok-id' }, 'prevPromptUuid 只能与 messageUuid 一起给'],
  ];
  for (const [name, extra, msg] of cases) {
    const r = await api('POST', '/api/checkpoints', { ...base, ...extra });
    if (r.status !== 400 || JSON.stringify(r.json) !== JSON.stringify({ error: msg })) bad.push(`建检查点 ${name}:应 400 {error:'${msg}'},实际 ${r.status} ${r.text.slice(0, 160)}`);
  }
  if (metaNow() !== metaBefore) bad.push('被拒的建检查点请求之后 meta.json 应不变');
  if (dirNow() !== dirBefore) bad.push(`被拒的建检查点请求之后检查点目录应不变(之前 ${dirBefore} 之后 ${dirNow()})`);
  const rs = await api('GET', `/api/checkpoints/${ctx.sid}/resolve?uuid=${encodeURIComponent('bad id!')}`);
  if (rs.status !== 400 || JSON.stringify(rs.json) !== JSON.stringify({ error: 'uuid 必须是 1 到 128 位字母、数字、_ 或 -' })) bad.push(`挑快照 uuid 格式错:应 400,实际 ${rs.status} ${rs.text.slice(0, 160)}`);
  expect(bad, `A5b 不符之处:\n${bad.join('\n')}`).toEqual([]);
}));

// A6:检查点接口。
const mkCp = async (ctx, extra, noteText) => {
  fs.writeFileSync(ctx.note, noteText);
  const r = await api('POST', '/api/checkpoints', { sessionId: ctx.sid, cwd: ctx.workspace, clientMessageId: `cm-${crypto.randomBytes(3).toString('hex')}`, messageTimestamp: Date.now(), ...extra });
  expect(r.status, `建检查点应成功(${r.text.slice(0, 200)})`).toBe(200);
  expect(r.json && r.json.ok, `建检查点应答 ok(${r.text.slice(0, 200)})`).toBe(true);
  return r.json.sha;
};
const resolveCp = (ctx, q) => api('GET', `/api/checkpoints/${ctx.sid}/resolve?${new URLSearchParams(q)}`);

test('A6a 带 messageUuid 建的检查点:列表带同名字段,按编号挑中 source:uuid,同编号多条取最后存的,编号没命中又不给时间 → 404', withApiCtx(async (ctx) => {
  const [M1, M2] = [newMsgUuid(), newMsgUuid()];
  const s1 = await mkCp(ctx, { promptPreview: 'A6a 一', messageUuid: M1, prevPromptUuid: 'prev-1' }, 'v1\n');
  const s2 = await mkCp(ctx, { promptPreview: 'A6a 二', messageUuid: M2 }, 'v2\n');
  const s3 = await mkCp(ctx, { promptPreview: 'A6a 三', messageUuid: M1 }, 'v3\n');
  const bad = [];
  const list = await api('GET', `/api/checkpoints/${ctx.sid}`);
  const arr = Array.isArray(list.json) ? list.json : (list.json && (list.json.entries || list.json.checkpoints)) || [];
  const e1 = arr.find((e) => e.sha === s1); const e2 = arr.find((e) => e.sha === s2);
  if (!e1) bad.push(`列表里应有第一条检查点 ${s1.slice(0, 7)};实际 ${list.text.slice(0, 200)}`);
  else {
    if (e1.messageUuid !== M1) bad.push(`列表条目 messageUuid 应为 ${M1},实际 ${e1.messageUuid}`);
    if (e1.prevPromptUuid !== 'prev-1') bad.push(`列表条目 prevPromptUuid 应为 prev-1,实际 ${e1.prevPromptUuid}`);
  }
  if (e2 && 'prevPromptUuid' in e2) bad.push('没给 prevPromptUuid 的条目,列表里不应加这个字段');
  const q2 = await resolveCp(ctx, { uuid: M2 });
  if (q2.status !== 200 || JSON.stringify(q2.json) !== JSON.stringify({ sha: s2, source: 'uuid' })) bad.push(`按 M2 挑:应 200 {sha:${s2.slice(0, 7)},source:'uuid'},实际 ${q2.status} ${q2.text.slice(0, 160)}`);
  const q1 = await resolveCp(ctx, { uuid: M1 });
  if (q1.status !== 200 || JSON.stringify(q1.json) !== JSON.stringify({ sha: s3, source: 'uuid' })) bad.push(`同编号两条:应取最后存的 ${s3.slice(0, 7)},实际 ${q1.status} ${q1.text.slice(0, 160)}`);
  const q0 = await resolveCp(ctx, { uuid: newMsgUuid() });
  if (q0.status !== 404 || JSON.stringify(q0.json) !== JSON.stringify({ error: 'checkpoint not found' })) bad.push(`编号没命中又不给时间:应 404 {error:'checkpoint not found'},实际 ${q0.status} ${q0.text.slice(0, 160)}`);
  expect(bad, `A6a 不符之处:\n${bad.join('\n')}`).toEqual([]);
}));

test('A6b 新条目的发送设备时间比服务端快 2 分钟:不带 uuid、只用 timestamp(电脑当时时间)+text+before=true 仍挑中它,source:meta', withApiCtx(async (ctx) => {
  const text = 'A6b 设备时钟快两分钟';
  const sha = await mkCp(ctx, { promptPreview: text, messageUuid: newMsgUuid(), messageTimestamp: Date.now() + 120_000 }, 'v1\n');
  const q = await resolveCp(ctx, { timestamp: new Date().toISOString(), text, before: 'true' });
  expect(q.status, `挑快照状态(${q.text.slice(0, 200)})`).toBe(200);
  expect(q.json, '应挑中这条新条目').toEqual({ sha, source: 'meta' });
}));

// A7:fromTimestamp 裁剪不变。
test('A7 fromTimestamp 锚点:预览不动文件,提交写备份并从「时间不早于该时刻的第一条记录」起截(与修复前相同)', async () => {
  const mk = (sec) => new Date(Date.UTC(2026, 10, 27, 10, 0, sec)).toISOString();
  const ctx = seedSession(uniqueTag(), (c) => [
    { type: 'summary', summary: 'A7', leafUuid: 'x' },
    c.mk.user(c.u0, null, 'A7 第一问', mk(0)), c.mk.asst(c.a0, c.u0, 'R216 历史回复。', mk(1)),
    c.mk.user(rid(), c.a0, 'A7 第二问', mk(30)), c.mk.asst(rid(), null, '回复二', mk(31)),
  ]);
  try {
    const original = readFile(ctx);
    const from = mk(29);
    const pv = await trim(ctx, { fromTimestamp: from, dryRun: true });
    expect(pv.status, `预览状态(${pv.text.slice(0, 200)})`).toBe(200);
    expect(pv.json, '预览应答').toMatchObject({ ok: true, changed: true, report: { op: 'trim', anchor: { kind: 'fromTimestamp', fromTimestamp: from }, removedFromLine: 3, keptRecords: 3 } });
    expect(readFile(ctx), '预览不应改文件').toBe(original);
    expect(backupsOf(ctx), '预览不应写备份').toEqual([]);
    const sub = await trim(ctx, { fromTimestamp: from, dryRun: false, baseVersion: pv.json.baseVersion, previewToken: pv.json.previewToken });
    expect(sub.status, `提交状态(${sub.text.slice(0, 200)})`).toBe(200);
    expect(sub.json.ok, '提交 ok').toBe(true);
    expect(typeof sub.json.backupRef, '提交应带 backupRef').toBe('string');
    const baks = backupsOf(ctx);
    expect(baks.length, '提交应写一份备份').toBe(1);
    expect(fs.readFileSync(path.join(path.dirname(ctx.file), baks[0]), 'utf8'), '备份应与改写前原文逐字相同').toBe(original);
    expect(readFile(ctx), '新内容应为第三行之前的原文').toBe(`${original.split('\n').slice(0, 3).join('\n')}\n`);
  } finally { requestAbort(ctx.workspaceName); }
});

// A8:发送时 messageUuid 变成命令行收到的消息的 uuid。
async function sendTwo(ctx, withUuid) {
  const out = [];
  for (const [i, text] of [`A8 第一条(冷启动)`, `A8 第二条(复用进程)`].entries()) {
    const messageUuid = withUuid ? newMsgUuid() : undefined;
    const r = await chat(ctx, text, withUuid ? { messageUuid } : {});
    expect(r.status, `发送状态(${r.text.slice(0, 200)})`).toBe(200);
    if (i === 1) expect(r.json.reused, '第二条应走复用常驻进程的路径').toBe(true);
    await waitRoundOver(ctx, text);
    out.push({ text, messageUuid });
  }
  return out;
}
test('A8a 发送带 messageUuid:命令行收到的标准输入消息带同值 uuid(冷启动与复用常驻进程各一次),提问行编号也是它', withApiCtx(async (ctx) => {
  const sent = await sendTwo(ctx, true);
  const log = stdinLog(ctx.workspaceName);
  for (const s of sent) {
    expect(log.find((e) => e.text === s.text)?.uuid, `「${s.text}」收到的 uuid`).toBe(s.messageUuid);
    expect(userRow(ctx, s.text)?.uuid, `「${s.text}」的提问行编号`).toBe(s.messageUuid);
  }
}));
test('A8b 发送不带 messageUuid:命令行收到的标准输入消息里没有 uuid(与改动前相同)', withApiCtx(async (ctx) => {
  const sent = await sendTwo(ctx, false);
  const log = stdinLog(ctx.workspaceName);
  for (const s of sent) expect(log.find((e) => e.text === s.text)?.uuid, `「${s.text}」收到的 uuid 应为空`).toBeNull();
}));
