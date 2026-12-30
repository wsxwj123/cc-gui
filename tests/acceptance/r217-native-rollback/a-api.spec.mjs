// r217-native-rollback 接口验收:A1 读历史不变(基准文件)、A4/A4b 预览、A5/A5b 提交、A8/A8b「本来就不在」与撤回、A9 停回合新参数、A10 待生效时的其他历史操作、A11 参数 400、A12 发送带回退点。
// 全部走本套件隔离后端(经开发服务器代理)的公开接口;假命令行日志(helpers/fake-claude.mjs)用来断言「命令行收到过什么 / 被启动过几次」。
import fs from 'node:fs';
import path from 'node:path';
import { test, expect } from '@playwright/test';
import { seedSession, writeScenario, requestAbort, readFile, recordsOf, userRowOf, stdinLog, launchLog, controlLog, argValue, uniqueTag, rid, detId, ISO, suitePath, readRewindPoint, rewindFile, rewindDir, appendRecords } from './helpers/fixtures.mjs';
import { api } from './helpers/runtime.mjs';
import { chat, chatBody, trim, messagesOf, newMsgUuid, previewAndCommit, waitRoundOver, withApiCtx, sleepMs, sha256, REASONS, REJECT_TEXT } from './helpers/common.mjs';

const NUMBERED = new Set(['user', 'assistant', 'system', 'attachment', 'progress']);
const isNumbered = (r) => r && typeof r.uuid === 'string' && r.uuid && NUMBERED.has(r.type);
const T = (n) => ISO(3, n);
const SLOW = { chunkCount: 60, chunkIntervalMs: 500 };
const FAST = { chunkCount: 3, chunkIntervalMs: 100 };
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const E = {
  REJ: '命令行拒绝了这次回退:要丢弃的部分含有这一轮之外的内容,对话保持原样',
  UNSUP: '当前命令行版本不支持原生回退(需要 2.1.318 或更新),请升级命令行,对话保持原样',
  UNCONF: '命令行没有确认这次回退,对话保持原样,请稍后再试',
  CHANGED_LIVE: '会话刚有新活动,请重新预览再提交',
  STARTED: '这条消息命令行已经开始处理，但尚未写入会话记录，请稍候重试',
  PENDING: '这个会话有一次回退要等下一条消息发出后才生效,请先发送消息再做这项操作',
  SEEN: 'seenUuids 必须是 1 到 500 个编号的数组,每个是 1 到 128 位字母、数字、_ 或 -',
  PROBE: 'probe 必须是布尔值',
  PREV: 'prevPromptUuid 必须是 1 到 128 位字母、数字、_ 或 -',
  WITHDRAW: 'withdrawUuids 必须是 1 到 64 个小写的第 4 版标准 UUID',
  CANCELQ: 'cancelQueued 必须是布尔值',
};
const WITHDRAWN = { ok: false, code: 'CHAT_MESSAGE_WITHDRAWN', error: '这条消息已经回退，没有交给命令行' };

// 用例隔离:场景文件是全套件共用的一份,前一条用例写的开关(unknownOptionExit、writeUuidLineOnExit、rowDelayMs、慢回合……)不许漏到下一条。
// 每条用例开始前统一恢复默认场景;要别的场景的用例在自己开头再写。
test.beforeEach(() => { writeScenario({ chunkCount: 3, chunkIntervalMs: 100 }); });

/** 回合进行中补发一条:页面走的是 POST /api/chat/steer(接口 3.8),不是 POST /api/chat(后者不把消息推进在跑的那一轮)。 */
const steer = (ctx, content, uuid) => api('POST', '/api/chat/steer', { sessionId: ctx.sid, content, uuid });
const expectSteered = (r, firstPid, what) => {
  expect(r.status, `${what}(${r.text.slice(0, 200)})`).toBe(200);
  expect(r.json.accepted, `${what}应答 accepted`).toBe(true);
  expect(r.json.pid, `${what}应答 pid 应等于第一条的进程号`).toBe(firstPid);
};

/** 一份合成会话:n 轮(问 + 答),返回 { recs, us, as }。 */
function turns(mk, n, det) {
  const us = []; const as = []; const recs = [];
  for (let i = 0; i < n; i += 1) {
    const u = det ? detId(`${det}-u${i}`) : rid(); const a = det ? detId(`${det}-a${i}`) : rid();
    recs.push(mk.user(u, i ? as[i - 1] : null, `问${i + 1}`, T(i * 2 + 1), det ? { promptId: `p-${u}` } : {}), mk.asst(a, u, `答${i + 1}`, T(i * 2 + 2)));
    us.push(u); as.push(a);
  }
  return { recs, us, as };
}
const syn = (n) => { let built; return { opts: (c) => { built = turns(c.mk, n); return built.recs; }, get b() { return built; } }; };
const seedTurns = (n) => { const s = syn(n); const ctx = seedSession(uniqueTag(), s.opts); return { ctx, us: s.b.us, as: s.b.as }; };

// ───────────────────────── A1 读历史:普通会话应答与改动前逐字节相同 ─────────────────────────
const A1_FILE = suitePath('baseline', 'a1-messages.json');
const A1_SPECS = {
  plain: (mk) => turns(mk, 3, 'a1p').recs,
  parallel: (mk) => { const d = (n) => detId(`a1par-${n}`); const M = 'msg_a1_parallel_0001'; const p = (id) => ({ promptId: `p-${id}` });
    return [mk.user(d('u1'), null, '并行工具问', T(1), p(d('u1'))), mk.asst(d('r1'), d('u1'), '先说一句', T(2), M), mk.toolUse(d('r2'), d('r1'), 'toolu_a1pa', T(3), M), mk.toolUse(d('r3'), d('r2'), 'toolu_a1pb', T(4), M),
      mk.toolResult(d('t1'), d('r3'), 'toolu_a1pa', T(5)), mk.toolResult(d('t2'), d('t1'), 'toolu_a1pb', T(6)), mk.asst(d('a2'), d('t2'), '并行完成', T(7))]; },
  fold: (mk) => { const d = (n) => detId(`a1fold-${n}`);
    return [mk.user(d('u1'), null, '带并入的问', T(1), { promptId: 'p-a1f' }), mk.toolUse(d('tu'), d('u1'), 'toolu_a1f', T(2)), mk.toolResult(d('tr'), d('tu'), 'toolu_a1f', T(3)), mk.queued(d('att'), d('tr'), d('q'), '回合中并入的话', T(4)), mk.asst(d('a2'), d('att'), '并入后的回答', T(5))]; },
  compact: (mk) => { const d = (n) => detId(`a1cmp-${n}`); const t = turns(mk, 1, 'a1c');
    return [...t.recs, mk.boundary(d('bd'), T(5)), mk.summary(d('sm'), d('bd'), T(6)), mk.user(d('u2'), d('sm'), '压缩后的问', T(7), { promptId: 'p-a1c2' }), mk.asst(d('a2'), d('u2'), '压缩后的答', T(8))]; },
  interrupted: (mk) => { const d = (n) => detId(`a1int-${n}`);
    return [mk.user(d('u1'), null, '被中断的问', T(1), { promptId: 'p-a1i1' }), mk.asst(d('a1'), d('u1'), '说到一半', T(2)), mk.interrupted(d('x'), d('a1'), T(3)), mk.user(d('u2'), d('x'), '中断之后的问', T(4), { promptId: 'p-a1i2' }), mk.asst(d('a2'), d('u2'), '中断之后的答', T(5))]; },
  apierror: (mk) => { const d = (n) => detId(`a1err-${n}`);
    const err = { ...mk.asst(d('e1'), d('u1'), 'API Error: 529 overloaded_error', T(2)), isApiErrorMessage: true, error: 'unknown' };
    return [mk.user(d('u1'), null, '会遇到接口报错的问', T(1), { promptId: 'p-a1e1' }), err, mk.user(d('u2'), d('e1'), '会遇到接口报错的问', T(3), { promptId: 'p-a1e2' }), mk.asst(d('a2'), d('u2'), '重试成功', T(4))]; },
};
test('A1 普通会话读历史不变:无分支的 6 种形态(普通多轮 / 并行工具 / 并入 / 压缩 / 被中断 / 接口报错重试)的 GET messages 应答(含分页参数)与基准文件逐字节相同', async () => {
  const write = process.env.R217_WRITE_BASELINE === '1';
  const got = {};
  for (const [name, mkRecs] of Object.entries(A1_SPECS)) {
    const ctx = seedSession(`a1${name}`, { sid: detId(`a1-sid-${name}`), lines: (c) => mkRecs(c.mk) });
    const norm = (t) => t.split(ctx.workspace).join('<WS>').split(ctx.hash).join('<HASH>');
    got[name] = {};
    const qs = ['', '&limit=2', '&limit=2&before=3'];
    const first = await messagesOf(ctx, '&limit=2');
    const cur = first.json && (first.json.beforeCursor ?? first.json.nextBefore ?? first.json.before ?? first.json.cursor ?? first.json.nextCursor ?? null);
    if (cur !== null && cur !== undefined && typeof cur !== 'object') qs.push(`&limit=2&before=${encodeURIComponent(cur)}`);
    for (const q of qs) { const r = await messagesOf(ctx, q); got[name][q || '(无分页)'] = { status: r.status, body: norm(r.text) }; }
  }
  if (write) { fs.writeFileSync(A1_FILE, `${JSON.stringify(got, null, 1)}\n`); test.info().annotations.push({ type: 'baseline', description: '已写基准文件' }); return; }
  const want = JSON.parse(fs.readFileSync(A1_FILE, 'utf8'));
  const bad = [];
  for (const [name, byQ] of Object.entries(want)) {
    for (const [q, exp] of Object.entries(byQ)) {
      const act = got[name] && got[name][q];
      if (!act) { bad.push(`${name} ${q}:这次没有取到对应请求(游标写法变了?)`); continue; }
      if (act.status !== exp.status) bad.push(`${name} ${q}:状态应为 ${exp.status},实际 ${act.status}`);
      if (act.body !== exp.body) bad.push(`${name} ${q}:应答正文与基准不同(基准 ${exp.body.length} 字符,实际 ${act.body.length} 字符,首个差异位置 ${[...exp.body].findIndex((ch, i) => ch !== act.body[i])})`);
    }
  }
  expect(bad, `A1 不符之处:\n${bad.join('\n')}`).toEqual([]);
});

// ───────────────────────── A4 预览 ─────────────────────────
test('A4 预览(probe:true):report / affectedRange 字段确切;起一次带续接参数、没推消息的校验进程;不停回合、不撤回、不关原有进程、不改带编号记录', withApiCtx(async (ctx) => {
  const t1 = 'A4 第二问'; const u = newMsgUuid();
  const r1 = await chat(ctx, t1, { messageUuid: u });
  expect(r1.status, `首发状态(${r1.text.slice(0, 200)})`).toBe(200);
  await waitRoundOver(ctx, t1);
  const ws = ctx.workspaceName;
  const pid0 = launchLog(ws)[0].pid;
  const numberedBefore = recordsOf(readFile(ctx)).filter(isNumbered);
  const pv = await trim(ctx, { uuid: u, dryRun: true, probe: true, seenUuids: [u] });
  expect(pv.status, `预览状态(${pv.text.slice(0, 300)})`).toBe(200);
  expect(pv.json, '预览应答').toMatchObject({ ok: true, changed: true, compatibility: 'compatible', requiresNewSession: false });
  expect(typeof pv.json.sessionRunning, 'sessionRunning 应是布尔').toBe('boolean');
  expect(typeof pv.json.previewToken, 'previewToken 应是字符串').toBe('string');
  expect(typeof pv.json.expiresAt, 'expiresAt 应是数字(毫秒)').toBe('number');
  expect(pv.json.baseVersion, '应带 baseVersion').toBeTruthy();
  expect(pv.json.report, 'report').toEqual({ op: 'trim', anchor: { kind: 'uuid', uuid: u }, mode: 'native', target: 'turn', targetUuid: u, forkAtUuid: ctx.a0, dropsTurnUuid: u, validated: true, droppedEntries: 2, probed: true });
  expect(pv.json.affectedRange, 'affectedRange').toEqual({ kind: 'branch', forkAtUuid: ctx.a0, droppedEntries: 2 });
  const ls = launchLog(ws);
  expect(ls.length, '应多出恰好一次启动(校验进程)').toBe(2);
  expect(argValue(ls[1].argv, '--resume'), '校验进程续接本会话').toBe(ctx.sid);
  expect(argValue(ls[1].argv, '--resume-session-at'), '校验进程带回退点').toBe(ctx.a0);
  expect(argValue(ls[1].argv, '--resume-drops-turn'), '单轮时带要丢弃那一轮的提问编号').toBe(u);
  expect(stdinLog(ws).length, '校验进程不推任何消息:标准输入日志里仍只有首发那一条').toBe(1);
  expect(controlLog(ws).filter((c) => c.subtype === 'interrupt' || c.subtype === 'cancel_async_message'), '预览不停回合、不撤回').toEqual([]);
  expect(alive(pid0), '预览不应关掉原有常驻进程').toBe(true);
  expect(recordsOf(readFile(ctx)).filter(isNumbered), '带编号的记录一条不变').toEqual(numberedBefore);
}));

test('A4b 预览被拒:probe:true 时按接口 3.1.4 回 409(拒绝带 detail、旧版本不带),会话文件不变;不带 probe 的预览照常 200、probed 为 false、不起进程;first 与 absent 带 probe 也不起进程、probed 为 false', async () => {
  const { ctx, us } = seedTurns(2);
  try {
    const before = readFile(ctx);
    writeScenario({ ...FAST, rejectWith: REJECT_TEXT });
    const rej = await trim(ctx, { uuid: us[1], dryRun: true, probe: true, seenUuids: [us[1]] });
    expect(rej.status, `拒绝的状态(${rej.text.slice(0, 300)})`).toBe(409);
    expect(rej.json, '拒绝的应答').toEqual({ ok: false, code: 'SESSION_REWIND_REJECTED', error: E.REJ, detail: REJECT_TEXT });
    const n = launchLog(ctx.workspaceName).length;
    const plain = await trim(ctx, { uuid: us[1], dryRun: true, seenUuids: [us[1]] });
    expect(plain.status, `不带 probe 的预览(${plain.text.slice(0, 300)})`).toBe(200);
    expect(plain.json.report.probed, '没起校验进程时 probed 应为 false').toBe(false);
    expect(launchLog(ctx.workspaceName).length, '不带 probe 的预览不应起进程').toBe(n);
    // 接口 3.1.2:first、absent 不起校验进程,probed 为 false(此时场景仍是「带续接参数的启动一律拒绝」,真起了校验进程会拿到 409)
    const n2 = launchLog(ctx.workspaceName).length;
    const first = await trim(ctx, { uuid: us[0], dryRun: true, probe: true, seenUuids: [us[0], us[1]] });
    expect(first.status, `回退第一条的预览(${first.text.slice(0, 300)})`).toBe(200);
    expect(first.json, 'first 预览').toMatchObject({ ok: true, changed: true, requiresNewSession: true });
    expect(first.json.report, 'first 的 report').toMatchObject({ op: 'trim', mode: 'native', target: 'first', forkAtUuid: null, dropsTurnUuid: null, validated: false, droppedEntries: 4, probed: false });
    expect(first.json.affectedRange, 'first 的 affectedRange').toEqual({ kind: 'branch', forkAtUuid: null, droppedEntries: 4 });
    const ghost = newMsgUuid();
    const abs = await trim(ctx, { uuid: ghost, dryRun: true, probe: true });
    expect(abs.status, `没有这条消息的预览(${abs.text.slice(0, 300)})`).toBe(200);
    expect(abs.json, 'absent 预览').toMatchObject({ ok: true, changed: false, requiresNewSession: false });
    expect(abs.json.report, 'absent 的 report').toEqual({ op: 'trim', anchor: { kind: 'uuid', uuid: ghost }, mode: 'native', target: 'absent', absent: true, targetUuid: ghost, forkAtUuid: null, dropsTurnUuid: null, validated: false, droppedEntries: 0, probed: false });
    expect(launchLog(ctx.workspaceName).length, 'first 与 absent 带 probe 也不应起校验进程').toBe(n2);
    writeScenario({ ...FAST, unknownOptionExit: true });
    const old = await trim(ctx, { uuid: us[1], dryRun: true, probe: true, seenUuids: [us[1]] });
    expect(old.status, `旧版本的状态(${old.text.slice(0, 300)})`).toBe(409);
    expect(old.json, '旧版本的应答').toEqual({ ok: false, code: 'SESSION_REWIND_UNSUPPORTED', error: E.UNSUP });
    expect(readFile(ctx), '被拒的预览不改会话文件').toBe(before);
    expect(readRewindPoint(ctx.sid), '预览从不写回退点').toBeNull();
  } finally { requestAbort(ctx.workspaceName); }
});

// ───────────────────────── A5 提交 ─────────────────────────
test('A5 提交:200 应答字段、会话文件只多出无编号行、回退点文件字段与权限(0600 / 0700)、不写备份;同一令牌再提交原样返回上次结果', async () => {
  const { ctx, us, as } = seedTurns(3);
  try {
    const original = readFile(ctx);
    const t0 = Date.now();
    const { pv, sub } = await previewAndCommit(ctx, { uuid: us[2] }, { seenUuids: [us[2]] });
    expect(pv.status, `预览(${pv.text.slice(0, 300)})`).toBe(200);
    expect(sub.status, `提交(${sub.text.slice(0, 400)})`).toBe(200);
    expect(sub.json, '提交应答').toMatchObject({ ok: true, changed: true, baseVersion: pv.json.baseVersion, backupRef: null, resultSessionId: ctx.sid, compatibility: 'compatible' });
    expect(sub.json.resultVersion, '应带 resultVersion').toBeTruthy();
    expect(sub.json.report, '提交的 report 与预览同一份计划').toMatchObject({ op: 'trim', mode: 'native', target: 'turn', targetUuid: us[2], forkAtUuid: as[1], dropsTurnUuid: us[2], validated: true, droppedEntries: 2 });
    const after = readFile(ctx);
    expect(after.startsWith(original), '会话文件原有字节一个不变').toBe(true);
    expect(recordsOf(after.slice(original.length)).filter(isNumbered), '之后新增的行只允许是无编号记录').toEqual([]);
    const pt = readRewindPoint(ctx.sid);
    expect(pt, '回退点文件').toMatchObject({ v: 1, sessionId: ctx.sid, projectHash: ctx.hash, targetUuid: us[2], kind: 'turn', forkAtUuid: as[1], dropsTurnUuid: us[2], leafUuid: as[2] });
    expect(pt.createdAt, 'createdAt 应是提交时的毫秒时间').toBeGreaterThanOrEqual(t0 - 5_000);
    expect(pt.createdAt).toBeLessThanOrEqual(Date.now() + 5_000);
    expect((fs.statSync(rewindFile(ctx.sid)).mode & 0o777).toString(8), '回退点文件权限').toBe('600');
    expect((fs.statSync(rewindDir()).mode & 0o777).toString(8), '回退点目录权限').toBe('700');
    expect(fs.readdirSync(path.dirname(ctx.file)).filter((f) => f.includes('histbak')), '不写备份').toEqual([]);
    const again = await trim(ctx, { uuid: us[2], seenUuids: [us[2]], dryRun: false, baseVersion: pv.json.baseVersion, previewToken: pv.json.previewToken });
    expect(again.status, '同一令牌再提交的状态').toBe(200);
    expect(again.json, '同一令牌再提交应原样返回上次结果').toEqual(sub.json);
  } finally { requestAbort(ctx.workspaceName); }
});

test('A5b 提交时命令行退出又写进一条带编号记录(writeUuidLineOnExit):409 SESSION_CHANGED「会话刚有新活动」,不写回退点', async () => {
  const { ctx, us } = seedTurns(2);
  try {
    writeScenario({ ...FAST, writeUuidLineOnExit: true });
    const { pv, sub } = await previewAndCommit(ctx, { uuid: us[1] }, { seenUuids: [us[1]] });
    expect(pv.status, `预览(${pv.text.slice(0, 300)})`).toBe(200);
    expect(sub.status, `提交状态(${sub.text.slice(0, 300)})`).toBe(409);
    expect(sub.json, '提交应答').toEqual({ ok: false, code: 'SESSION_CHANGED', error: E.CHANGED_LIVE });
    expect(readRewindPoint(ctx.sid), '没有写回退点').toBeNull();
    expect(fs.existsSync(rewindFile(ctx.sid)), '回退点文件不应存在').toBe(false);
  } finally { requestAbort(ctx.workspaceName); }
});

// ───────────────────────── A8 「本来就不在」的提交 ─────────────────────────
test('A8a 没交给命令行的消息:预览与提交都 200、会话文件不动、命令行没被启动;之后用这个编号发送 409 CHAT_MESSAGE_WITHDRAWN', withApiCtx(async (ctx) => {
  const msg = newMsgUuid();
  const before = readFile(ctx);
  const { pv, sub } = await previewAndCommit(ctx, { uuid: msg });
  expect(pv.status, `预览(${pv.text.slice(0, 300)})`).toBe(200);
  expect(pv.json, '预览应答').toMatchObject({ ok: true, changed: false, requiresNewSession: false });
  expect(pv.json.report, '预览 report').toEqual({ op: 'trim', anchor: { kind: 'uuid', uuid: msg }, mode: 'native', target: 'absent', absent: true, targetUuid: msg, forkAtUuid: null, dropsTurnUuid: null, validated: false, droppedEntries: 0, probed: false });
  expect(sub.status, `提交(${sub.text.slice(0, 300)})`).toBe(200);
  expect(sub.json, '提交应答').toMatchObject({ ok: true, changed: false, backupRef: null, resultSessionId: ctx.sid, compatibility: 'compatible' });
  expect(readFile(ctx), '会话文件字节不变').toBe(before);
  expect(readRewindPoint(ctx.sid), '不写回退点').toBeNull();
  const r = await chat(ctx, 'A8a 被撤回的消息', { messageUuid: msg });
  expect(r.status, `发送状态(${r.text.slice(0, 200)})`).toBe(409);
  expect(r.json, '发送应答').toEqual(WITHDRAWN);
  await sleepMs(1_200);
  expect(launchLog(ctx.workspaceName), '命令行不应被启动(预览没带 probe、提交走「本来就不在」不起校验)').toEqual([]);
  expect(stdinLog(ctx.workspaceName), '命令行不应收到任何消息').toEqual([]);
}));

async function queuedSetup(extra) {
  const ctx = seedSession(uniqueTag());
  const ws = ctx.workspaceName;
  writeScenario({ ...SLOW, ...extra });
  const r1 = await chat(ctx, 'A8b 慢的第一条', { messageUuid: newMsgUuid() });
  expect(r1.status, `首发(${r1.text.slice(0, 200)})`).toBe(200);
  await expect.poll(() => stdinLog(ws).length, { message: '命令行应收到第一条', timeout: 20_000 }).toBe(1);
  const q = newMsgUuid();
  const r2 = await steer(ctx, 'A8b 排队的第二条', q); // 慢回合(无工具边界)进行中经 steer 交给同一个进程排队
  expectSteered(r2, r1.json.pid, '第二条经 steer');
  await expect.poll(() => stdinLog(ws).some((e) => e.uuid === q), { message: '命令行应收到排队的第二条', timeout: 20_000 }).toBe(true);
  await sleepMs(600); // 让 queued 事件传到服务端账本
  return { ctx, q };
}
const A8B = [
  ['在命令行队列里:原生撤回成功 → 200', {}, 200, null],
  ['撤回应答 false、500ms 后输出 cancelled(小于 1500ms 的等待) → 200', { cancelPendingMs: 500 }, 200, null],
  ['撤回应答 false、4000ms 后才输出 cancelled(超过 1500ms 的等待) → 409 SESSION_REWIND_UNCONFIRMED', { cancelPendingMs: 4_000 }, 409, { ok: false, code: 'SESSION_REWIND_UNCONFIRMED', error: E.UNCONF }],
];
test('A8b 已交给命令行的消息:队列里撤回成功 200 且没有它的提问行、撤回慢(<1500ms)200、撤回慢(>1500ms)409 未确认、命令行已开始处理 409 SESSION_MESSAGE_STARTED_UNPERSISTED', async () => {
  const bad = [];
  for (const [name, extra, status, body] of A8B) {
    const { ctx, q } = await queuedSetup(extra);
    try {
      const { pv, sub } = await previewAndCommit(ctx, { uuid: q });
      if (pv.status !== 200 || !pv.json.report || pv.json.report.absent !== true) bad.push(`${name}:预览应为「本来就不在」200,实际 ${pv.status} ${pv.text.slice(0, 200)}`);
      if (!sub || sub.status !== status) { bad.push(`${name}:提交应 ${status},实际 ${sub && sub.status} ${sub && sub.text.slice(0, 200)}`); continue; }
      if (body && JSON.stringify(sub.json) !== JSON.stringify(body)) bad.push(`${name}:提交应答应为 ${JSON.stringify(body)},实际 ${sub.text.slice(0, 200)}`);
      if (!controlLog(ctx.workspaceName).some((c) => c.subtype === 'cancel_async_message' && c.message_uuid === q)) bad.push(`${name}:命令行应收到对 ${q} 的 cancel_async_message`);
      if (status === 200) {
        if (recordsOf(readFile(ctx)).some((r) => r && r.type === 'user' && r.uuid === q)) bad.push(`${name}:会话记录里不应有它的提问行`);
        const again = await chat(ctx, 'A8b 再发被撤回的编号', { messageUuid: q });
        if (again.status !== 409 || JSON.stringify(again.json) !== JSON.stringify(WITHDRAWN)) bad.push(`${name}:撤回成功后再用这个编号发送应 409 CHAT_MESSAGE_WITHDRAWN,实际 ${again.status} ${again.text.slice(0, 160)}`);
      }
    } finally { requestAbort(ctx.workspaceName); }
  }
  // 已开始:命令行在 started 之后 5 秒才写提问行;预览时记录里还没有它(本来就不在),提交时账本里已是已开始
  const ctx = seedSession(uniqueTag());
  try {
    writeScenario({ ...FAST, rowDelayMs: 5_000 });
    const q = newMsgUuid();
    const r = await chat(ctx, 'A8b 已开始的一条', { messageUuid: q });
    if (r.status !== 200) bad.push(`已开始:发送应 200,实际 ${r.status}`);
    await expect.poll(() => stdinLog(ctx.workspaceName).some((e) => e.uuid === q), { timeout: 20_000 }).toBe(true);
    await sleepMs(700);
    const { pv, sub } = await previewAndCommit(ctx, { uuid: q });
    if (pv.status !== 200 || !pv.json.report || pv.json.report.absent !== true) bad.push(`已开始:预览应是「本来就不在」,实际 ${pv.status} ${pv.text.slice(0, 200)}`);
    else if (!sub || sub.status !== 409 || JSON.stringify(sub.json) !== JSON.stringify({ ok: false, code: 'SESSION_MESSAGE_STARTED_UNPERSISTED', error: E.STARTED })) bad.push(`已开始:提交应 409 SESSION_MESSAGE_STARTED_UNPERSISTED「${E.STARTED}」,实际 ${sub && sub.status} ${sub && sub.text.slice(0, 200)}`);
    if (readRewindPoint(ctx.sid)) bad.push('已开始:不应写回退点');
  } finally { requestAbort(ctx.workspaceName); }
  expect(bad, `A8b 不符之处:\n${bad.join('\n')}`).toEqual([]);
});

// ───────────────────────── A9 停回合新参数 ─────────────────────────
test('A9 停回合:withdrawUuids / cancelQueued 的 400 文案(不停回合);withdraw 与 cancelledQueued 应答字段;两个都不给时应答里没有这两个字段', withApiCtx(async (ctx) => {
  const ws = ctx.workspaceName;
  writeScenario(SLOW);
  const r1 = await chat(ctx, 'A9 慢的第一条', { messageUuid: newMsgUuid() });
  expect(r1.status, `首发(${r1.text.slice(0, 200)})`).toBe(200);
  const pid = r1.json.pid;
  expect(pid, '发送应答里应有 pid').toBeTruthy();
  const stop = (body) => api('POST', `/api/chat/${encodeURIComponent(pid)}/stop`, body);
  const v4 = newMsgUuid();
  const bad = [];
  const cases = [['withdrawUuids 不是数组', { withdrawUuids: 'x' }, E.WITHDRAW], ['withdrawUuids 空数组', { withdrawUuids: [] }, E.WITHDRAW], ['withdrawUuids 65 个', { withdrawUuids: Array.from({ length: 65 }, newMsgUuid) }, E.WITHDRAW],
    ['withdrawUuids 大写', { withdrawUuids: [newMsgUuid().toUpperCase()] }, E.WITHDRAW], ['withdrawUuids 非第 4 版', { withdrawUuids: [`${v4.slice(0, 14)}1${v4.slice(15)}`] }, E.WITHDRAW], ['withdrawUuids 元素是数字', { withdrawUuids: [123] }, E.WITHDRAW],
    ['cancelQueued 是字符串', { cancelQueued: 'yes' }, E.CANCELQ], ['cancelQueued 是数字', { cancelQueued: 1 }, E.CANCELQ]];
  for (const [name, body, error] of cases) {
    const r = await stop(body);
    if (r.status !== 400 || JSON.stringify(r.json) !== JSON.stringify({ ok: false, code: 'CHAT_INVALID_INPUT', error })) bad.push(`${name}:应 400 CHAT_INVALID_INPUT「${error}」,实际 ${r.status} ${r.text.slice(0, 160)}`);
  }
  if (controlLog(ws).some((c) => c.subtype === 'interrupt')) bad.push('被 400 拒绝的请求不应中断回合');
  const q = newMsgUuid(); const ghost = newMsgUuid();
  const r2 = await steer(ctx, 'A9 排队的第二条', q); // 慢回合(无工具边界)进行中经 steer 交给同一个进程排队
  expectSteered(r2, pid, '第二条经 steer');
  await expect.poll(() => stdinLog(ws).some((e) => e.uuid === q), { timeout: 20_000 }).toBe(true);
  await sleepMs(600);
  const ok = await stop({ withdrawUuids: [q, ghost], cancelQueued: true });
  if (ok.status !== 200) bad.push(`合法的停止应 200,实际 ${ok.status} ${ok.text.slice(0, 200)}`);
  else {
    if (JSON.stringify(ok.json.withdraw) !== JSON.stringify({ beforeHandoff: [ghost], cancelled: [q], started: [], unknown: [] })) bad.push(`withdraw 应为 {beforeHandoff:[ghost],cancelled:[q],started:[],unknown:[]},实际 ${JSON.stringify(ok.json.withdraw)}`);
    if (!Array.isArray(ok.json.cancelledQueued)) bad.push(`给了 cancelQueued:true,应答应带数组 cancelledQueued,实际 ${JSON.stringify(ok.json.cancelledQueued)}`);
  }
  const ctl = controlLog(ws);
  if (!ctl.some((c) => c.subtype === 'cancel_async_message' && c.message_uuid === q)) bad.push('排队的那条应经原生撤回(cancel_async_message)');
  if (!ctl.some((c) => c.subtype === 'interrupt' && c.cancel_queued === true)) bad.push('cancelQueued:true 且命令行声明了能力时,应发 interrupt 并带 cancel_queued:true');
  const g = await chat(ctx, 'A9 用被登记撤回的编号发送', { messageUuid: ghost });
  if (g.status !== 409 || JSON.stringify(g.json) !== JSON.stringify(WITHDRAWN)) bad.push(`没交给命令行就登记撤回的编号,再发送应 409 CHAT_MESSAGE_WITHDRAWN,实际 ${g.status} ${g.text.slice(0, 160)}`);
  const r3 = await chat(ctx, 'A9 第三条', { messageUuid: newMsgUuid() });
  const plain = await api('POST', `/api/chat/${encodeURIComponent(r3.json.pid)}/stop`, {});
  if (plain.status !== 200) bad.push(`不带新参数的停止应 200,实际 ${plain.status} ${plain.text.slice(0, 160)}`);
  else if ('withdraw' in plain.json || 'cancelledQueued' in plain.json) bad.push(`不带新参数时应答不应有 withdraw / cancelledQueued,实际键 ${Object.keys(plain.json).join(',')}`);
  expect(bad, `A9 不符之处:\n${bad.join('\n')}`).toEqual([]);
}));

// ───────────────────────── A10 有有效回退点时的其他历史操作 ─────────────────────────
test('A10 有有效回退点:去思考块 / 分段压缩 / 修复 / 分叉都 409 SESSION_REWIND_PENDING;没有回退点的会话不受影响;删会话后回退点文件被删', async () => {
  const { ctx, us } = seedTurns(2);
  const plainCtx = seedTurns(2).ctx;
  try {
    const { sub } = await previewAndCommit(ctx, { uuid: us[1] }, { seenUuids: [us[1]] });
    expect(sub && sub.status, `先建一个回退点(${sub && sub.text.slice(0, 300)})`).toBe(200);
    expect(readRewindPoint(ctx.sid), '夹具自检:回退点应已写').not.toBeNull();
    // 请求参数按接口 3.6:公共 { projectHash, dryRun };compact-segment 另需 uuid 与 direction;POST /api/fork 的请求体为 { sessionId, projectHash, upToUuid }
    const common = (c) => ({ projectHash: c.hash, dryRun: true });
    const ops = [['strip-thinking', (c) => api('POST', `/api/sessions/${c.sid}/strip-thinking`, common(c))], ['compact-segment', (c) => api('POST', `/api/sessions/${c.sid}/compact-segment`, { ...common(c), uuid: us[0], direction: 'before' })],
      ['repair-official-compat', (c) => api('POST', `/api/sessions/${c.sid}/repair-official-compat`, common(c))], ['fork', (c) => api('POST', '/api/fork', { sessionId: c.sid, projectHash: c.hash, upToUuid: us[1] })]];
    const bad = [];
    const before = readFile(ctx);
    for (const [name, call] of ops) {
      const r = await call(ctx);
      if (r.status !== 409 || JSON.stringify(r.json) !== JSON.stringify({ ok: false, code: 'SESSION_REWIND_PENDING', error: E.PENDING })) bad.push(`${name}:应 409 SESSION_REWIND_PENDING「${E.PENDING}」,实际 ${r.status} ${r.text.slice(0, 200)}`);
    }
    if (readFile(ctx) !== before) bad.push('被拒的历史操作不应改会话文件');
    for (const [name, call] of ops.filter(([n]) => n === 'strip-thinking' || n === 'repair-official-compat')) {
      const free = await call(plainCtx);
      if (free.json && free.json.code === 'SESSION_REWIND_PENDING') bad.push(`没有回退点的会话做 ${name} 不应被拦`);
    }
    const badDir = await api('POST', `/api/sessions/${ctx.sid}/compact-segment`, { ...common(ctx), uuid: us[0], direction: 'sideways' });
    if (badDir.status !== 400) bad.push(`参数不合格照旧先回 400(有回退点也一样),compact-segment 的 direction 不合格应 400,实际 ${badDir.status} ${badDir.text.slice(0, 160)}`);
    const del = await api('DELETE', `/api/sessions/${ctx.sid}?projectHash=${encodeURIComponent(ctx.hash)}`);
    if (del.status !== 200) bad.push(`删会话应 200,实际 ${del.status} ${del.text.slice(0, 200)}`);
    if (fs.existsSync(rewindFile(ctx.sid))) bad.push('删会话成功后回退点文件应一并删除');
    expect(bad, `A10 不符之处:\n${bad.join('\n')}`).toEqual([]);
  } finally { requestAbort(ctx.workspaceName); requestAbort(plainCtx.workspaceName); }
});

// ───────────────────────── A11 新增参数的 400 ─────────────────────────
test('A11 回退接口新增参数:seenUuids(非数组 / 空 / 501 个 / 元素格式错)与 probe(非布尔)的 400 文案与检查顺序;500 个与 1 个、null 不被拒;before-tool 路由同样校验', withApiCtx(async (ctx) => {
  const before = readFile(ctx);
  const ok = () => newMsgUuid();
  const bad = [];
  const expect400 = async (name, body, error, route = 'trim') => {
    const r = await api('POST', `/api/sessions/${ctx.sid}/${route}`, { projectHash: ctx.hash, dryRun: true, ...(route === 'trim' ? { uuid: ok() } : { toolUseId: 'toolu_a11' }), ...body });
    if (r.status !== 400 || JSON.stringify(r.json) !== JSON.stringify({ ok: false, code: 'SESSION_INVALID_INPUT', error })) bad.push(`${name}:应 400 SESSION_INVALID_INPUT「${error}」,实际 ${r.status} ${r.text.slice(0, 200)}`);
  };
  await expect400('seenUuids 不是数组', { seenUuids: 'abc' }, E.SEEN);
  await expect400('seenUuids 空数组', { seenUuids: [] }, E.SEEN);
  await expect400('seenUuids 501 个', { seenUuids: Array.from({ length: 501 }, ok) }, E.SEEN);
  await expect400('seenUuids 元素含空格', { seenUuids: [ok(), 'bad id!'] }, E.SEEN);
  await expect400('seenUuids 元素是数字', { seenUuids: [123] }, E.SEEN);
  await expect400('seenUuids 元素 129 位', { seenUuids: ['a'.repeat(129)] }, E.SEEN);
  await expect400('probe 是字符串', { probe: 'true' }, E.PROBE);
  await expect400('probe 是数字', { probe: 1 }, E.PROBE);
  await expect400('seenUuids 与 probe 都错:先报 seenUuids', { seenUuids: 'x', probe: 'x' }, E.SEEN);
  await expect400('prevPromptUuid 与 seenUuids 都错:先报 prevPromptUuid', { prevPromptUuid: 'bad id!', seenUuids: 'x' }, E.PREV);
  await expect400('before-tool 路由的 seenUuids 同样校验', { seenUuids: 'x' }, E.SEEN, 'trim-before-tool');
  await expect400('before-tool 路由的 probe 同样校验', { probe: 'x' }, E.PROBE, 'trim-before-tool');
  for (const [name, extra] of [['seenUuids 恰好 500 个', { seenUuids: Array.from({ length: 500 }, ok) }], ['seenUuids 1 个', { seenUuids: [ok()] }], ['seenUuids 为 null 等于不给', { seenUuids: null }], ['probe 为 null 等于不给', { probe: null }], ['probe 为 false', { probe: false }]]) {
    const r = await trim(ctx, { uuid: ok(), dryRun: true, ...extra });
    if (r.status === 400) bad.push(`${name}:不应被 400 拒绝,实际 ${r.text.slice(0, 200)}`);
  }
  if (readFile(ctx) !== before) bad.push('预览与被拒的请求不应改会话文件');
  expect(bad, `A11 不符之处:\n${bad.join('\n')}`).toEqual([]);
}));

// ───────────────────────── A12 发送带有效回退点 ─────────────────────────
const writePointFile = (ctx, point) => { fs.mkdirSync(rewindDir(), { recursive: true, mode: 0o700 }); fs.writeFileSync(rewindFile(ctx.sid), JSON.stringify(point), { mode: 0o600 }); };
const lastAssistant = (ctx) => recordsOf(readFile(ctx)).filter((r) => r && r.type === 'assistant').pop();
test('A12a 发送带有效回退点:关掉本会话的常驻空闲进程后冷启动,参数含 --resume-session-at(回退点)与 --resume-drops-turn(单轮),新提问行接在回退点之后,这一轮结束后回退点文件被删', withApiCtx(async (ctx) => {
  const ws = ctx.workspaceName;
  const t1 = 'A12a 第一问';
  const r1 = await chat(ctx, t1, { messageUuid: newMsgUuid() });
  expect(r1.status, `首发(${r1.text.slice(0, 200)})`).toBe(200);
  await waitRoundOver(ctx, t1);
  const pid1 = launchLog(ws)[0].pid;
  const row1 = userRowOf(ctx, t1);
  writePointFile(ctx, { v: 1, sessionId: ctx.sid, projectHash: ctx.hash, targetUuid: row1.uuid, kind: 'turn', forkAtUuid: ctx.a0, dropsTurnUuid: row1.uuid, leafUuid: lastAssistant(ctx).uuid, createdAt: Date.now() });
  const t2 = 'A12a 回退后的新问'; const u2 = newMsgUuid();
  const r2 = await chat(ctx, t2, { messageUuid: u2 });
  expect(r2.status, `回退后发送(${r2.text.slice(0, 200)})`).toBe(200);
  expect(r2.json.reused, '有有效回退点时不应复用常驻进程').not.toBe(true);
  await waitRoundOver(ctx, t2);
  const ls = launchLog(ws);
  expect(ls.length, '应多出一次冷启动').toBe(2);
  expect(argValue(ls[1].argv, '--resume-session-at'), '冷启动带回退点').toBe(ctx.a0);
  expect(argValue(ls[1].argv, '--resume-drops-turn'), '单轮带被丢弃那一轮的提问编号').toBe(row1.uuid);
  await expect.poll(() => alive(pid1), { message: '原来的常驻空闲进程应被关掉', timeout: 15_000 }).toBe(false);
  expect(userRowOf(ctx, t2).parentUuid, '新提问行接在回退点之后').toBe(ctx.a0);
  expect(stdinLog(ws).filter((e) => e.uuid === u2).length, '新消息只交给命令行一次').toBe(1);
  await expect.poll(() => fs.existsSync(rewindFile(ctx.sid)), { message: '这一轮结束后回退点文件应被删', timeout: 20_000 }).toBe(false);
}));

test('A12b 回退点已失效(末端对不上):发送不带 --resume-session-at 与 --resume-drops-turn,新提问行接在原末端之后', withApiCtx(async (ctx) => {
  const ws = ctx.workspaceName;
  const t1 = 'A12b 第一问';
  await chat(ctx, t1, { messageUuid: newMsgUuid() });
  await waitRoundOver(ctx, t1);
  const row1 = userRowOf(ctx, t1); const leaf = lastAssistant(ctx).uuid;
  writePointFile(ctx, { v: 1, sessionId: ctx.sid, projectHash: ctx.hash, targetUuid: row1.uuid, kind: 'turn', forkAtUuid: ctx.a0, dropsTurnUuid: row1.uuid, leafUuid: rid(), createdAt: Date.now() });
  const t2 = 'A12b 之后的问';
  const r2 = await chat(ctx, t2, { messageUuid: newMsgUuid() });
  expect(r2.status, `发送(${r2.text.slice(0, 200)})`).toBe(200);
  await waitRoundOver(ctx, t2);
  for (const l of launchLog(ws)) {
    expect(argValue(l.argv, '--resume-session-at'), '失效的回退点不应带 --resume-session-at').toBeUndefined();
    expect(argValue(l.argv, '--resume-drops-turn'), '失效的回退点不应带 --resume-drops-turn').toBeUndefined();
  }
  expect(userRowOf(ctx, t2).parentUuid, '新提问行接在原来的末端之后').toBe(leaf);
}));
