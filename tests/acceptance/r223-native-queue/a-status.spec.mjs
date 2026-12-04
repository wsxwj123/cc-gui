// r223 接口验收(二):POST /api/chat/queue/status(核对)、读历史的 queue-operation / mergedUuids、回退定位、SIGTERM 退出时放回。只依据 INTERFACE 3.0、3.4、3.5、3.8。
import fs from 'node:fs';
import { test, expect } from '@playwright/test';
import { api } from './helpers/runtime.mjs';
import { seedSession, uniqueTag, recordsOf, writeScenario, sleepMs, rid, ageFile, plantRegistration, plantDeadRegistration, plantStaleRegistrations, stopAllHolders, treeDigest, restartBackend, serverLogs, launchLog, alive } from './helpers/fixtures.mjs';
import { E, err, chat, queue, withdraw, status, messagesOf, promptRows, rowText, lastPrompts, waitRounds, cancelsOf, interrupts, withCtx, startTurn, expectBody, waitTurnStarted } from './helpers/common.mjs';

test.beforeEach(() => { writeScenario({ chunkCount: 3, chunkIntervalMs: 100 }); });
test.afterEach(() => { stopAllHolders(); });
const verdicts = (r) => Object.fromEntries(((r.json && r.json.items) || []).map((i) => [i.uuid, i.verdict]));
const now = () => new Date().toISOString();

test('S2 核对账本里的编号:排着的 queued、撤回的 cancelled、没交付过且记录里没有的 absent;开始后 started、跑完后 completed;应答顺序与请求一致', withCtx(async (ctx) => {
  await startTurn(ctx, 'S2 首条 SLOW2');
  const a = rid(); const b = rid(); const c = rid();
  expect((await queue(ctx, a, 'S2 甲 SLOW2')).status).toBe(200);
  expect((await queue(ctx, b, 'S2 乙')).status).toBe(200);
  expect((await withdraw(ctx, [b])).json.cancelled).toEqual([b]);
  const r = await status(ctx, [a, b, c]);
  expect(r.status, `核对状态(${r.text.slice(0, 200)})`).toBe(200);
  expect(r.json.items, '顺序与请求相同').toEqual([{ uuid: a, verdict: 'queued' }, { uuid: b, verdict: 'cancelled' }, { uuid: c, verdict: 'absent' }]);
  await expect.poll(async () => verdicts(await status(ctx, [a]))[a], { message: '甲开始处理后应为 started', timeout: 20_000, intervals: [200] }).toBe('started');
  await expect.poll(async () => verdicts(await status(ctx, [a]))[a], { message: '甲跑完后应为 completed', timeout: 20_000, intervals: [300] }).toBe('completed');
}));

test('S3 按会话文件判:提问行 / 合批的 mergedSendUuids / queued_command 并入 / absorbed_mid_turn 移除 都是 processed;cleared_on_cancel 是 cancelled;enqueue、dequeue、其他原因的 remove、元记录、中断标记、没出现过的都是 absent', async () => {
  const [x1, x2, x3, x4, c1, n1, n2, n3, n4, n5, z, mrow] = Array.from({ length: 12 }, () => rid());
  const ctx = seedSession(uniqueTag(), { lines: (c) => { const t = now(); const { user, att, qop } = c.mk; return [
    user(x1, null, 'S3 提问行', t), user(mrow, x1, 'S3 合批\nS3 合批2', t, { mergedSendUuids: [x2] }), att(rid(), mrow, x3, 'S3 并入', t),
    qop('remove', t, { reason: 'absorbed_mid_turn', commandUuid: x4, content: 'S3' }), qop('remove', t, { reason: 'cleared_on_cancel', commandUuid: c1, content: 'S3' }),
    qop('enqueue', t, { commandUuid: n1 }), qop('remove', t, { reason: 'something_else', commandUuid: n2 }), qop('dequeue', t, { commandUuid: n3 }),
    user(n4, mrow, '<local-command-caveat>x</local-command-caveat>', t, { isMeta: true }), user(n5, mrow, [{ type: 'text', text: '[Request interrupted by user]' }], t)]; } });
  const r = await status(ctx, [x1, x2, x3, x4, c1, n1, n2, n3, n4, n5, z]);
  expect(r.status, `核对状态(${r.text.slice(0, 200)})`).toBe(200);
  expect(verdicts(r)).toEqual({ [x1]: 'processed', [x2]: 'processed', [x3]: 'processed', [x4]: 'processed', [c1]: 'cancelled', [n1]: 'absent', [n2]: 'absent', [n3]: 'absent', [n4]: 'absent', [n5]: 'absent', [z]: 'absent' });
});

test('S4 since 窗口与找不到会话文件:比 since 早 5 秒以上的记录不读(absent),窗口内的读;按 cwd 找不到会话文件时全部 unknown 且不去别的目录找', async () => {
  const [old, edge, ghost] = [rid(), rid(), rid()];
  const since = Date.now() - 120_000;
  const ctx = seedSession(uniqueTag(), { lines: (c) => [c.mk.user(old, null, 'S4 很早以前', new Date(since - 3_600_000).toISOString()), c.mk.user(edge, old, 'S4 窗口边缘', new Date(since - 2000).toISOString()), c.mk.user(ghost, edge, 'S4 之后', new Date(since + 1000).toISOString())] });
  const r = await status(ctx, [old, edge, ghost], { since });
  expect(verdicts(r), `窗口:早于 since-5000 的不读(${r.text.slice(0, 200)})`).toEqual({ [old]: 'absent', [edge]: 'processed', [ghost]: 'processed' });
  const r2 = await status(ctx, [old, edge, ghost], { since, cwd: `${ctx.workspace}-nope` });
  expect(r2.status).toBe(200);
  expect(verdicts(r2), '按 cwd 找不到会话文件:全部 unknown(真正的文件在别的目录也不能找)').toEqual({ [old]: 'unknown', [edge]: 'unknown', [ghost]: 'unknown' });
});

test('S5 核对只读:调用前后会话目录与登记文件逐字节不变;核对过的编号之后仍能正常交付(核对没有登记撤回)', withCtx(async (ctx) => {
  ageFile(ctx);
  const reg = plantRegistration(ctx.sid);
  const before = { dir: treeDigest(ctx.dir), reg: fs.readFileSync(reg.file, 'utf8') };
  const x = rid(); const y = rid();
  const r = await status(ctx, [x, y]);
  expect(r.status, `核对状态(${r.text.slice(0, 200)})`).toBe(200);
  expect(treeDigest(ctx.dir), '会话目录逐字节不变').toEqual(before.dir);
  expect(fs.readFileSync(reg.file, 'utf8'), '登记文件逐字节不变').toBe(before.reg);
  reg.stop();
  await startTurn(ctx, 'S5 首条 SLOW3');
  expect((await queue(ctx, x, 'S5 核对过的编号')).status, '核对不登记撤回,之后交付应 200').toBe(200);
}));

test('S6 命令行还在为会话干活(有有效登记、会话文件已 10 秒以上没写):sessionQuiet:false、busyBy:cli;没证据的编号是 absent', withCtx(async (ctx) => {
  ageFile(ctx);
  plantRegistration(ctx.sid);
  const u = rid();
  const r = await status(ctx, [u]);
  expect(r.status, `核对状态(${r.text.slice(0, 200)})`).toBe(200);
  expect({ items: r.json.items, sessionQuiet: r.json.sessionQuiet, busyBy: r.json.busyBy }).toEqual({ items: [{ uuid: u, verdict: 'absent' }], sessionQuiet: false, busyBy: 'cli' });
}));

test('S7 会话安静的其余取值:无登记且文件久未写 → quiet;文件刚写 → recent-write;登记的进程已死 / 进程启动晚于 startedAt+2 秒(编号被复用)→ 忽略;startedAt 不是数字 → cli-unverified;后端有在跑的进程 → backend', async () => {
  const mk = (aged = true) => { const c = seedSession(uniqueTag()); if (aged) ageFile(c); return c; };
  const bads = [];
  const check = async (name, c, want) => { const r = await status(c, [rid()]); const got = { quiet: r.json && r.json.sessionQuiet, busyBy: r.json && r.json.busyBy }; if (JSON.stringify(got) !== JSON.stringify(want)) bads.push(`${name}:应 ${JSON.stringify(want)},实际 ${JSON.stringify(got)}(${r.status})`); };
  await check('无登记、文件久未写', mk(), { quiet: true, busyBy: null });
  await check('文件刚写', mk(false), { quiet: false, busyBy: 'recent-write' });
  const c3 = mk(); await plantDeadRegistration(c3.sid); await check('登记的进程已不在', c3, { quiet: true, busyBy: null });
  const c4 = mk(); plantRegistration(c4.sid, { startedAt: Date.now() - 3_600_000 }); await check('进程启动时刻晚于 startedAt+2000(编号被别的进程复用)', c4, { quiet: true, busyBy: null });
  const c5 = mk(); plantRegistration(c5.sid, { stringStartedAt: true }); await check('startedAt 不是数字', c5, { quiet: false, busyBy: 'cli-unverified' });
  const c6 = mk(); await startTurn(c6, 'S7 后端的进程 SLOW3'); await check('本后端有在跑的进程', c6, { quiet: false, busyBy: 'backend' });
  expect(bads, `S7 不符之处:\n${bads.join('\n')}`).toEqual([]);
});

test('H1 读历史:queue-operation 行(enqueue、dequeue、任何原因的 remove,含中止后只剩 enqueue 的)不生成任何消息', async () => {
  const ctx = seedSession(uniqueTag(), { lines: (c) => { const t = now(); const { user, asst, qop } = c.mk; const u = rid(); const a = rid(); return [
    qop('enqueue', t, { content: 'H1 入队内容' }), qop('dequeue', t), user(u, null, 'H1 提问', t), asst(a, u, 'H1 回答', t),
    qop('remove', t, { reason: 'cleared_on_cancel', commandUuid: rid(), content: 'H1 撤销内容' }), qop('remove', t, { reason: 'absorbed_mid_turn', commandUuid: rid(), content: 'H1 并入内容' }), qop('enqueue', t, { content: 'H1 孤儿入队内容' })]; } });
  const r = await messagesOf(ctx);
  expect(r.status, `读历史(${r.text.slice(0, 200)})`).toBe(200);
  expect(r.json.messages.map((m) => m.type), '只有一问一答两条消息').toEqual(['user', 'turn']);
  for (const w of ['入队内容', '撤销内容', '并入内容', '孤儿入队内容']) expect(r.text.includes(w), `「${w}」不应出现在读历史的应答里`).toBe(false);
});

test('H2 合批提问行:mergedSendUuids 是非空数组且每个元素合规 → 用户消息多 mergedUuids(原样、顺序不变);空数组 / 含非法元素 / 不是数组 / 没有该字段 → 不加', async () => {
  const [m1, m2, pa, pb, pc] = [rid(), rid(), rid(), rid(), rid()];
  const rows = [['合批', { mergedSendUuids: [m2, m1] }], ['空数组', { mergedSendUuids: [] }], ['含非法元素', { mergedSendUuids: [m1, 'has space'] }], ['不是数组', { mergedSendUuids: 'x' }], ['普通', {}]];
  const ids = rows.map(() => rid());
  const ctx = seedSession(uniqueTag(), { lines: (c) => rows.flatMap(([name, extra], i) => { const u = ids[i]; const a = rid(); return [c.mk.user(u, i ? `${c.sid}-p` : null, `H2 ${name}`, now(), extra), { ...c.mk.asst(a, u, `H2 答${i}`, now()) }]; }).map((r, i, all) => ({ ...r, parentUuid: i ? all[i - 1].uuid : null })) });
  const r = await messagesOf(ctx);
  expect(r.status, `读历史(${r.text.slice(0, 200)})`).toBe(200);
  const by = Object.fromEntries(r.json.messages.filter((m) => m.type === 'user').map((m) => [m.text, m]));
  expect(by['H2 合批'] && by['H2 合批'].mergedUuids, '合批行带 mergedUuids,原样、顺序不变').toEqual([m2, m1]);
  for (const name of ['空数组', '含非法元素', '不是数组', '普通']) expect(by[`H2 ${name}`] && 'mergedUuids' in by[`H2 ${name}`], `「${name}」不应带 mergedUuids`).toBe(false);
  void pa; void pb; void pc;
});

const trimWith = (ctx, anchor, seen) => api('POST', `/api/sessions/${ctx.sid}/trim`, { projectHash: ctx.hash, uuid: anchor, dryRun: true, seenUuids: seen });
test('H3 回退定位:锚点是合批行 mergedSendUuids 里的编号、且该合批行在页面所见中 → 预览 200,种类 turn,目标是合批行的编号', async () => {
  const [A, B, M] = [rid(), rid(), rid()];
  const ctx = seedSession(uniqueTag(), { lines: (c) => [c.mk.user(c.u0, null, 'H3 第一问', now()), c.mk.asst(c.a0, c.u0, 'H3 答', now()), c.mk.user(M, c.a0, 'H3 甲\nH3 乙\nH3 丙', now(), { mergedSendUuids: [A, B] }), c.mk.asst(rid(), M, 'H3 合批的答', now())] });
  const r = await trimWith(ctx, A, [ctx.u0, M]);
  expect(r.status, `预览(${r.text.slice(0, 300)})`).toBe(200);
  expect({ target: r.json.report.target, targetUuid: r.json.report.targetUuid }).toEqual({ target: 'turn', targetUuid: M });
});

test('H3b 回退定位:有两条合批行的 mergedSendUuids 都含锚点编号、且都在页面所见中 → 409 SESSION_ANCHOR_AMBIGUOUS', async () => {
  const [A, M1, M2] = [rid(), rid(), rid()];
  const ctx = seedSession(uniqueTag(), { lines: (c) => { const a1 = rid(); return [c.mk.user(c.u0, null, 'H3b 第一问', now()), c.mk.asst(c.a0, c.u0, 'H3b 答', now()), c.mk.user(M1, c.a0, 'H3b 合批一', now(), { mergedSendUuids: [A] }), c.mk.asst(a1, M1, 'H3b 答一', now()), c.mk.user(M2, a1, 'H3b 合批二', now(), { mergedSendUuids: [A] }), c.mk.asst(rid(), M2, 'H3b 答二', now())]; } });
  const r = await trimWith(ctx, A, [ctx.u0, M1, M2]);
  expect({ status: r.status, code: r.json && r.json.code }, `预览(${r.text.slice(0, 300)})`).toEqual({ status: 409, code: 'SESSION_ANCHOR_AMBIGUOUS' });
});

test('X1 后端收到 SIGTERM:日志有 [shutdown] queued released: cancelled=2 started=0 unknown=0;两条排着的消息被原生撤回、不被处理;在跑的那一轮不被中断、照常跑完;后端以退出码 0 退出', async () => {
  await restartBackend('SIGTERM'); // 先换成本用例自己起的后端(这样才能读到退出码)
  const ctx = seedSession(uniqueTag());
  await startTurn(ctx, 'X1 首条 SLOW5');
  const u1 = rid(); const u2 = rid();
  expect((await queue(ctx, u1, 'X1 排队甲')).status).toBe(200);
  expect((await queue(ctx, u2, 'X1 排队乙')).status).toBe(200);
  const res = await restartBackend('SIGTERM');
  expect(serverLogs().slice(res.logBefore), '日志应有放回统计行').toMatch(/\[shutdown\] queued released: cancelled=2 started=0 unknown=0/);
  expect({ owned: res.owned, exitCode: res.exitCode, signal: res.signal }, '后端以退出码 0 退出').toEqual({ owned: true, exitCode: 0, signal: null });
  expect(cancelsOf(ctx).sort(), '两条都被原生撤回').toEqual([u1, u2].sort());
  expect(interrupts(ctx).length, '不中断在跑的回合').toBe(0);
  await expect.poll(() => lastPrompts(ctx), { message: '孤儿命令行把首轮跑完', timeout: 30_000 }).toBeGreaterThanOrEqual(1);
  await sleepMs(2500);
  const texts = promptRows(ctx).map(rowText);
  expect(texts.filter((t) => t.startsWith('X1 排队')), '被放回的两条不能被命令行处理').toEqual([]);
  expect(recordsOf(ctx).some((r) => r.type === 'user' && JSON.stringify(r.message).includes('[Request interrupted')), '首轮没有被中断').toBe(false);
});

// ───────────────────────── 第二批(INTERFACE 3.13 第 17–26 条)新增 ─────────────────────────
test('N3 会话只剩空闲的常驻进程(一轮结束后超过 4 秒,请求没开输入预测):核对回 sessionQuiet:true、busyBy:null;它在命令行登记里的那一份也不算 cli', withCtx(async (ctx) => {
  const r = await chat(ctx, 'N3 一轮', { promptSuggestions: undefined });
  expect(r.status, `首发(${r.text.slice(0, 200)})`).toBe(200);
  await waitRounds(ctx, 1);
  await sleepMs(5000); // 超过 4 秒
  const pid = launchLog(ctx.workspaceName).at(-1).pid;
  expect(alive(pid), '前提:常驻的命令行进程还活着(空闲)').toBe(true);
  ageFile(ctx); // 会话文件已 10 秒以上没写
  const s = await status(ctx, [rid()]);
  expect(s.status, `核对状态(${s.text.slice(0, 200)})`).toBe(200);
  expect({ sessionQuiet: s.json.sessionQuiet, busyBy: s.json.busyBy }, '只剩空闲进程不算「会话不安静」').toEqual({ sessionQuiet: true, busyBy: null });
}));

test('N6 命令行登记读取有上限:单个登记文件超过 64KB(进程活着、会话编号相符)→ cli-unverified;登记目录里有几千个陈旧登记时核对仍回 200 且按安静处理', withCtx(async (ctx) => {
  ageFile(ctx);
  const big = plantRegistration(ctx.sid, { padBytes: 70 * 1024 });
  const r = await status(ctx, [rid()]);
  expect(r.status, `核对状态(${r.text.slice(0, 200)})`).toBe(200);
  expect({ sessionQuiet: r.json.sessionQuiet, busyBy: r.json.busyBy }, '超过 64KB 的登记不解析,按「未验证」处理').toEqual({ sessionQuiet: false, busyBy: 'cli-unverified' });
  big.stop();
  const stale = plantStaleRegistrations(ctx.sid, 4000);
  try {
    const r2 = await status(ctx, [rid()]);
    expect({ status: r2.status, sessionQuiet: r2.json && r2.json.sessionQuiet, busyBy: r2.json && r2.json.busyBy }, `登记目录里 4000 个陈旧文件(${r2.text.slice(0, 160)})`).toEqual({ status: 200, sessionQuiet: true, busyBy: null });
  } finally { stale.stop(); }
}));

test('N8 后端收到 SIGINT:它起的命令行进程随后端一起结束(正在跑的那一轮没跑完),后端以退出码 0 退出;SIGTERM 的对照(命令行把这一轮跑完)由 X1 覆盖', async () => {
  await restartBackend('SIGTERM'); // 先换成本用例自己起的后端(这样才能读到退出码)
  const ctx = seedSession(uniqueTag());
  await startTurn(ctx, 'N8 首条 SLOW14');
  const cliPid = launchLog(ctx.workspaceName).at(-1).pid;
  expect(alive(cliPid), '前提:命令行进程在跑').toBe(true);
  const res = await restartBackend('SIGINT');
  expect.soft({ owned: res.owned, exitCode: res.exitCode, signal: res.signal }, '后端以退出码 0 退出').toEqual({ owned: true, exitCode: 0, signal: null });
  await expect.poll(() => alive(cliPid), { message: `SIGINT 时命令行进程(${cliPid})应随后端一起结束,而不是留着把这一轮跑完`, timeout: 4000, intervals: [200] }).toBe(false);
  expect(lastPrompts(ctx), '那一轮没有跑完(没有 last-prompt)').toBe(0);
});
