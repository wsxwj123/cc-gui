// r216-rollback-time-anchor 接口验收 A2–A8(不开页面)。r217 起回退改走命令行原生的截断式续接(不再改写会话记录):
// 原 A1(附带前缀 9 种形态的截断)、A4(判不出「本来就不在」→ 404)随旧做法删除;A2、A3a/A3b、A7 的期望按接口 3.1 改写;A5a/A5b/A6a/A6b 照旧。
// 假命令行的输入日志(helpers/fake-claude.mjs)用来断言「这条消息从没交给命令行 / 交给命令行时带了什么 uuid」。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { test, expect } from '@playwright/test';
import { seedSession, writeScenario, requestAbort, readFile, recordsOf, stdinLog, launchLog, uniqueTag, checkpointsDir, readRewindPoint, WORKTREE } from './helpers/fixtures.mjs';
import { api } from './helpers/runtime.mjs';

const chatMod = await import(pathToFileURL(path.join(WORKTREE, 'server', 'routes', 'chat.js')).href);
const newMsgUuid = () => crypto.randomUUID(); // 小写第 4 版
const sha256 = (t) => crypto.createHash('sha256').update(t).digest('hex');
const E_AMBIG = '会话里有多条记录用了这个编号,为免截错没有裁剪';
const E_PREV_FMT = 'prevPromptUuid 必须是 1 到 128 位字母、数字、_ 或 -';
const E_PREV_WITH_TS = 'prevPromptUuid 只能与 uuid 一起给';
const E_MSG_FMT = 'messageUuid 必须是小写的第 4 版标准 UUID';
const TS = (sec) => new Date(Date.UTC(2026, 10, 27, 10, 0, sec)).toISOString();
const rid = () => crypto.randomUUID();
const NUMBERED = new Set(['user', 'assistant', 'system', 'attachment', 'progress']);

// A2:当前分支上同一编号出现两次。
test('A2 当前分支上同一编号出现两次(两条都是提问行):预览 409 SESSION_ANCHOR_AMBIGUOUS,会话文件不变、没有回退点', async () => {
  const dupId = rid();
  const ctx = seedSession(uniqueTag(), (c) => { const [a1, a2] = [rid(), rid()];
    return [c.mk.user(dupId, null, '第一次', TS(1)), c.mk.asst(a1, dupId, '回复一', TS(2)), c.mk.user(dupId, a1, '第二次', TS(3)), c.mk.asst(a2, dupId, '回复二', TS(4))]; });
  try {
    const before = readFile(ctx);
    const pv = await api('POST', `/api/sessions/${ctx.sid}/trim`, { projectHash: ctx.hash, uuid: dupId, dryRun: true });
    expect(pv.status, `接口预览状态(${pv.text.slice(0, 160)})`).toBe(409);
    expect(pv.json, '接口预览应答').toMatchObject({ ok: false, code: 'SESSION_ANCHOR_AMBIGUOUS', error: E_AMBIG });
    expect(readFile(ctx), '会话文件应逐字不变').toBe(before);
    expect(readRewindPoint(ctx.sid), '没有回退点').toBeNull();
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
const withApiCtx = (fn, opts) => async () => {
  const ctx = seedSession(uniqueTag(), opts && opts.lines);
  try { writeScenario({ chunkCount: 3, chunkIntervalMs: 100 }); await fn(ctx); } finally { requestAbort(ctx.workspaceName); }
};

/** 「本来就不在」(没有这条消息的记录)的预览 + 提交:预览 / 提交都 200,会话记录不动、不写备份、不写回退点(接口 3.1.2、3.1.3 第 4 步)。 */
async function absentPreviewAndCommit(ctx, msg, { cliLive = false } = {}) {
  const before = readFile(ctx);
  const pv = await trim(ctx, { uuid: msg, dryRun: true });
  expect(pv.status, `预览状态(${pv.text.slice(0, 200)})`).toBe(200);
  expect(pv.json, '预览应答').toMatchObject({ ok: true, changed: false, requiresNewSession: false, compatibility: 'compatible' });
  expect(pv.json.report, '预览 report').toEqual({ op: 'trim', anchor: { kind: 'uuid', uuid: msg }, mode: 'native', target: 'absent', absent: true, targetUuid: msg, forkAtUuid: null, dropsTurnUuid: null, validated: false, droppedEntries: 0, probed: false });
  const sub = await trim(ctx, { uuid: msg, dryRun: false, baseVersion: pv.json.baseVersion, previewToken: pv.json.previewToken });
  expect(sub.status, `提交状态(${sub.text.slice(0, 200)})`).toBe(200);
  expect(sub.json, '提交应答').toMatchObject({ ok: true, changed: false, backupRef: null, resultSessionId: ctx.sid, compatibility: 'compatible' });
  expect(sub.json.report, '提交 report').toMatchObject({ op: 'trim', target: 'absent', absent: true, targetUuid: msg });
  // 没有在跑的命令行时,会话文件逐字不变;命令行进程还活着时(cliLive),它自己会往记录里追加(原生撤回写无编号的出队记录、在跑那一轮收尾),
  // CC-GUI 不写会话记录(接口 3.1.3 第 7 步),所以只断言原有字节仍在开头。
  if (cliLive) expect(readFile(ctx).startsWith(before), '提交后会话文件原有字节应仍在开头(只允许命令行追加)').toBe(true);
  else expect(sha256(readFile(ctx)), '提交后会话文件哈希应不变').toBe(sha256(before));
  expect(backupsOf(ctx), '「本来就不在」不应写备份').toEqual([]);
  expect(readRewindPoint(ctx.sid), '「本来就不在」不写回退点').toBeNull();
  return sub;
}
const WITHDRAWN = { ok: false, code: 'CHAT_MESSAGE_WITHDRAWN', error: '这条消息已经回退，没有交给命令行' };

// A3:本来就不在 → 回退完成、记录不动、之后用这个编号发送被拒。
test('A3a 没交给命令行的消息:提交 200、absent:true,会话文件与回退点都不动;再用这个编号发送 409 CHAT_MESSAGE_WITHDRAWN,命令行没被启动', withApiCtx(async (ctx) => {
  const msg = newMsgUuid();
  await absentPreviewAndCommit(ctx, msg);
  const r = await chat(ctx, 'A3a 被撤回的消息', { messageUuid: msg });
  expect(r.status, `发送状态(${r.text.slice(0, 200)})`).toBe(409);
  expect(r.json, '发送应答').toEqual(WITHDRAWN);
  await new Promise((res) => setTimeout(res, 1_500));
  expect(launchLog(ctx.workspaceName), '假命令行不应被启动').toEqual([]);
  expect(stdinLog(ctx.workspaceName), '假命令行不应收到任何消息').toEqual([]);
}));

test('A3b 还在命令行队列里的消息(经回合中并入入口交给命令行):原生撤回后提交 200、absent:true;它始终没写进会话记录(命令行不会再处理它),再用这个编号发送 409', withApiCtx(async (ctx) => {
  const ws = ctx.workspaceName;
  const t1 = 'A3b 慢的第一条'; const t2 = 'A3b 排队的第二条'; const q = newMsgUuid();
  writeScenario({ chunkCount: 16, chunkIntervalMs: 500 }); // 第一条的回合约 8 秒,第二条在命令行队列里等
  const r1 = await chat(ctx, t1, { messageUuid: newMsgUuid() });
  expect(r1.status, `首发状态(${r1.text.slice(0, 200)})`).toBe(200);
  await expect.poll(() => stdinLog(ws).length, { message: '命令行应收到第一条', timeout: 20_000 }).toBe(1);
  // 第二条走回合中并入入口 POST /api/chat/steer(接口 3.8):它把消息推进在跑那一轮的命令行队列;
  // POST /api/chat 在会话有回合在跑时会先等那一轮结束,这条消息不进那一轮的队列。
  const r2 = await api('POST', '/api/chat/steer', { sessionId: ctx.sid, content: t2, uuid: q });
  expect(r2.status, `并入状态(${r2.text.slice(0, 200)})`).toBe(200);
  expect(r2.json, '并入应答').toMatchObject({ ok: true, accepted: true, duplicate: false });
  await expect.poll(() => stdinLog(ws).some((e) => e.uuid === q), { message: '命令行应收到排队的第二条', timeout: 20_000 }).toBe(true);
  await new Promise((res) => setTimeout(res, 600));
  await absentPreviewAndCommit(ctx, q, { cliLive: true });
  await waitRoundOver(ctx, t1);
  await new Promise((res) => setTimeout(res, 3_000)); // 第一条跑完之后,没被撤回的话第二条会接着跑、写下提问行
  expect(userRow(ctx, t2), '被撤回的第二条从没写进会话记录').toBeUndefined();
  const r = await chat(ctx, 'A3b 再发被撤回的编号', { messageUuid: q });
  expect(r.status, `撤回编号的发送状态(${r.text.slice(0, 200)})`).toBe(409);
  expect(r.json, '发送应答').toEqual(WITHDRAWN);
}));

// A9:接口 3.1.3 第 4 步 d —— 无终态、所在进程还活着、原生撤回返回 false、1500ms 内没有终态 → 409 SESSION_REWIND_UNCONFIRMED(页面入口到不了:页面总是先停回合)。
// 构造:假命令行不认编号(提问行用随机编号,预览为 absent)、不发 command_lifecycle(账本里没有终态);这条消息已出队在跑,撤回问不到队列里的它 → cancelled:false。
test('A9 命令行没给结论且进程还活着:本来就不在的消息提交 409 SESSION_REWIND_UNCONFIRMED,会话文件不变、不写回退点;没登记撤回,之后用同一编号发送不回 409 CHAT_MESSAGE_WITHDRAWN', withApiCtx(async (ctx) => {
  const ws = ctx.workspaceName;
  const t = 'A9 在跑的一条'; const m = newMsgUuid();
  writeScenario({ chunkCount: 24, chunkIntervalMs: 500, ignoreUuid: true }); // 回合约 12 秒,提交时进程必然还活着
  const r1 = await chat(ctx, t, { messageUuid: m });
  expect(r1.status, `发送状态(${r1.text.slice(0, 200)})`).toBe(200);
  await expect.poll(() => stdinLog(ws).some((e) => e.uuid === m), { message: '命令行应收到这条', timeout: 20_000 }).toBe(true);
  await expect.poll(() => userRow(ctx, t) !== undefined, { message: '命令行应已写下提问行(出队、在跑)', timeout: 20_000 }).toBe(true);
  expect(userRow(ctx, t).uuid, '前提:提问行编号不是页面给的那个(命令行不认编号)').not.toBe(m);
  const before = readFile(ctx);
  const pv = await trim(ctx, { uuid: m, dryRun: true });
  expect(pv.status, `预览状态(${pv.text.slice(0, 200)})`).toBe(200);
  expect(pv.json.report, '预览 report').toMatchObject({ target: 'absent', absent: true, targetUuid: m });
  const sub = await trim(ctx, { uuid: m, dryRun: false, baseVersion: pv.json.baseVersion, previewToken: pv.json.previewToken });
  expect(sub.status, `提交状态(${sub.text.slice(0, 200)})`).toBe(409);
  expect(sub.json, '提交应答').toMatchObject({ ok: false, code: 'SESSION_REWIND_UNCONFIRMED' });
  expect(sub.json.error, '提交应答文案').toBe('命令行没有确认这次回退,对话保持原样,请稍后再试');
  expect(readFile(ctx).startsWith(before), '会话记录原有字节不变').toBe(true);
  expect(readRewindPoint(ctx.sid), '没有确认就不写回退点').toBeNull();
  await waitRoundOver(ctx, t);
  const again = await chat(ctx, 'A9 再用同一编号', { messageUuid: m });
  expect(again.json && again.json.code, `没登记撤回:同一编号发送不应被拒为已撤回(${again.text.slice(0, 200)})`).not.toBe('CHAT_MESSAGE_WITHDRAWN');
}));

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

// A6:检查点(r228:条目改由接口 3.2.2 提供,旧的建 / 列 / 按时间挑快照的接口已按 3.2.6 停用)。
test('A6a 「检查点」条目(接口 3.2.2):只列会话记录里有 file-history-snapshot 行的用户提问,最新在前,label 压掉连续空白后取前 80 字,ts 是提问行的时间(毫秒);没有备份的提问不列', async () => {
  const mk = (sec) => new Date(Date.UTC(2026, 11, 6, 10, 0, sec)).toISOString();
  const [u1, a1, u2, a2, u3, a3] = [rid(), rid(), rid(), rid(), rid(), rid()];
  const longText = `A6a  很长\n的   提问 ${'字'.repeat(100)}`;
  const snap = (id, sec) => ({ type: 'file-history-snapshot', messageId: id, snapshot: { messageId: id, trackedFileBackups: {}, timestamp: mk(sec) }, isSnapshotUpdate: false });
  const ctx = seedSession(uniqueTag(), (c) => [
    { type: 'summary', summary: 'A6a', leafUuid: a3 },
    c.mk.user(c.u0, null, 'A6a 历史第一问(没有快照行)', mk(0)), c.mk.asst(c.a0, c.u0, 'R216 历史回复。', mk(1)),
    snap(u1, 9), c.mk.user(u1, c.a0, 'A6a 第二问', mk(10)), c.mk.asst(a1, u1, '回复一', mk(11)),
    c.mk.user(u2, a1, 'A6a 第三问(没有备份)', mk(30)), c.mk.asst(a2, u2, '回复二', mk(31)),
    snap(u3, 59), c.mk.user(u3, a2, longText, mk(60)), c.mk.asst(a3, u3, '回复三', mk(61)),
  ]);
  try {
    const r = await api('GET', `/api/sessions/${ctx.sid}/file-checkpoints?projectHash=${encodeURIComponent(ctx.hash)}`);
    expect(r.status, `列条目状态(${r.text.slice(0, 200)})`).toBe(200);
    expect(r.json, '条目:只有带快照行的两条,最新在前').toEqual({ ok: true, entries: [
      { messageUuid: u3, ts: Date.parse(mk(60)), label: longText.replace(/\s+/g, ' ').trim().slice(0, 80) },
      { messageUuid: u1, ts: Date.parse(mk(10)), label: 'A6a 第二问' },
    ] });
  } finally { requestAbort(ctx.workspaceName); }
});

test('A6b 旧检查点接口已停用(接口 3.2.6):建检查点、列检查点、按发送设备时间挑快照一律 410 CHECKPOINT_RETIRED,也不再建出检查点目录', withApiCtx(async (ctx) => {
  const want = { ok: false, code: 'CHECKPOINT_RETIRED', error: '文件快照已改用命令行自己的备份，这个接口已停用' };
  const calls = [
    ['建检查点(带 2 分钟后的发送设备时间)', 'POST', '/api/checkpoints', { sessionId: ctx.sid, cwd: ctx.workspace, promptPreview: 'A6b', messageUuid: newMsgUuid(), messageTimestamp: Date.now() + 120_000, clientMessageId: 'a6b' }],
    ['列检查点', 'GET', `/api/checkpoints/${ctx.sid}`],
    ['按时间挑快照', 'GET', `/api/checkpoints/${ctx.sid}/resolve?${new URLSearchParams({ timestamp: new Date().toISOString(), text: 'A6b', before: 'true' })}`],
  ];
  const bad = [];
  for (const [name, method, url, body] of calls) {
    const r = await api(method, url, body);
    if (r.status !== 410 || JSON.stringify(r.json) !== JSON.stringify(want)) bad.push(`${name}:应 410 ${JSON.stringify(want)},实际 ${r.status} ${r.text.slice(0, 160)}`);
  }
  if (fs.existsSync(checkpointsDir(ctx.sid))) bad.push('被停用的建检查点请求之后不应出现检查点目录');
  expect(bad, `A6b 不符之处:\n${bad.join('\n')}`).toEqual([]);
}));

// A7:fromTimestamp 锚点(接口 3.0.4:L 中第一条时间不早于它的提问行)。
test('A7 fromTimestamp 锚点:预览不动文件;提交不改写会话记录、不写备份,回退点文件记下「时间不早于该时刻的第一条提问」之前的那条记录', async () => {
  const mk = (sec) => new Date(Date.UTC(2026, 10, 27, 10, 0, sec)).toISOString();
  const [u2, a2] = [rid(), rid()];
  const ctx = seedSession(uniqueTag(), (c) => [
    { type: 'summary', summary: 'A7', leafUuid: a2 },
    c.mk.user(c.u0, null, 'A7 第一问', mk(0)), c.mk.asst(c.a0, c.u0, 'R216 历史回复。', mk(1)),
    c.mk.user(u2, c.a0, 'A7 第二问', mk(30)), c.mk.asst(a2, u2, '回复二', mk(31)),
  ]);
  try {
    const original = readFile(ctx);
    const from = mk(29);
    const pv = await trim(ctx, { fromTimestamp: from, dryRun: true });
    expect(pv.status, `预览状态(${pv.text.slice(0, 200)})`).toBe(200);
    expect(pv.json, '预览应答').toMatchObject({ ok: true, changed: true, requiresNewSession: false, report: { op: 'trim', anchor: { kind: 'timestamp', fromTimestamp: from }, mode: 'native', target: 'turn', forkAtUuid: ctx.a0, dropsTurnUuid: u2, validated: true, droppedEntries: 2 } });
    expect(readFile(ctx), '预览不应改文件').toBe(original);
    expect(backupsOf(ctx), '预览不应写备份').toEqual([]);
    expect(readRewindPoint(ctx.sid), '预览不写回退点').toBeNull();
    const sub = await trim(ctx, { fromTimestamp: from, dryRun: false, baseVersion: pv.json.baseVersion, previewToken: pv.json.previewToken });
    expect(sub.status, `提交状态(${sub.text.slice(0, 200)})`).toBe(200);
    expect(sub.json, '提交应答').toMatchObject({ ok: true, changed: true, backupRef: null, resultSessionId: ctx.sid });
    expect(backupsOf(ctx), '提交不再写备份').toEqual([]);
    const after = readFile(ctx);
    expect(after.startsWith(original), '会话记录原有字节一个不变').toBe(true);
    expect(recordsOf(after.slice(original.length)).filter((r) => r && typeof r.uuid === 'string' && NUMBERED.has(r.type)), '之后新增的行只允许是无编号记录').toEqual([]);
    expect(readRewindPoint(ctx.sid), '回退点文件').toMatchObject({ v: 1, sessionId: ctx.sid, projectHash: ctx.hash, kind: 'turn', forkAtUuid: ctx.a0, dropsTurnUuid: u2, leafUuid: a2 });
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
