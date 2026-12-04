// r223 接口验收(一):POST /api/chat/queue(交付)、/withdraw(撤回)、/promote(并入)。只依据 INTERFACE 3.0–3.3、3.7。
// 观测:公开接口应答、假命令行三份日志(标准输入 / 控制请求 / 每轮批次)、会话记录文件。
import { test, expect } from '@playwright/test';
import { api } from './helpers/runtime.mjs';
import { recordsOf, stdinLog, launchLog, writeScenario, sleepMs, rid, seedSession } from './helpers/fixtures.mjs';
import { E, err, chat, queue, withdraw, promote, status, promptRows, rowText, waitRounds, stdinOf, waitTurnStarted, cancelsOf, interrupts, withCtx, startTurn, expectBody } from './helpers/common.mjs';

test.beforeEach(() => { writeScenario({ chunkCount: 3, chunkIntervalMs: 100 }); });
const WITHDRAWN = err('CHAT_MESSAGE_WITHDRAWN', E.WITHDRAWN);

test('D1 回合进行中交付一条:200 且 accepted、pid 等于在跑进程;命令行收到带该编号的 later 消息;这一轮结束后排队的那条被处理且只处理一次', withCtx(async (ctx) => {
  const r1 = await startTurn(ctx, 'D1 首条 SLOW3');
  const u = rid();
  const r = await queue(ctx, u, 'D1 排队消息');
  expect({ status: r.status, ok: r.json && r.json.ok, accepted: r.json && r.json.accepted, pid: r.json && r.json.pid }, `交付应答(${r.text.slice(0, 200)})`).toEqual({ status: 200, ok: true, accepted: true, pid: r1.json.pid });
  expect(r.json, '没有图片时不带 imageAttach').not.toHaveProperty('imageAttach');
  const got = stdinOf(ctx, u);
  expect(got.map((e) => [e.text, e.priority]), '命令行应收到恰好一条:文字原样、priority 为 later').toEqual([['D1 排队消息', 'later']]);
  await waitRounds(ctx, 2);
  expect(promptRows(ctx).filter((x) => rowText(x) === 'D1 排队消息').length, '排队消息只被处理一次').toBe(1);
}));

test('D3 同一交付编号重复交付(含换会话):第二次 409 queue-id-conflict「排队编号冲突」,命令行只收到过一次', withCtx(async (ctx) => {
  await startTurn(ctx, 'D3 首条 SLOW3');
  const other = seedSession(`d3o${rid().slice(0, 6)}`);
  await startTurn(other, 'D3 另一会话首条 SLOW3');
  const u = rid();
  expect((await queue(ctx, u, 'D3 甲')).status, '第一次交付').toBe(200);
  expectBody(await queue(ctx, u, 'D3 甲'), 409, err('queue-id-conflict', E.CONFLICT), '同会话重复交付');
  expectBody(await queue(other, u, 'D3 乙'), 409, err('queue-id-conflict', E.CONFLICT), '换一个会话交付同一编号(账本不分会话)');
  expect(stdinLog(ctx.workspaceName).filter((e) => e.uuid === u).length, '本会话命令行只收到一次').toBe(1);
  expect(stdinLog(other.workspaceName).filter((e) => e.uuid === u).length, '另一会话的命令行不应收到').toBe(0);
}));

test('D4 判断顺序:已登记撤回的编号先回 CHAT_MESSAGE_WITHDRAWN(哪怕账本里也有它);账本里已有(已处理完)的编号空闲时回 queue-id-conflict;全新编号空闲时回 no-active-turn', withCtx(async (ctx) => {
  await startTurn(ctx, 'D4 首条 SLOW2');
  const uw = rid(); const ud = rid();
  expect((await queue(ctx, uw, 'D4 将被撤回')).status).toBe(200);
  expect((await withdraw(ctx, [uw])).json.cancelled, '先撤回').toEqual([uw]);
  expectBody(await queue(ctx, uw, 'D4 将被撤回'), 409, WITHDRAWN, '回合进行中再交付已撤回编号(账本里有它,但撤回登记优先)');
  expect((await queue(ctx, ud, 'D4 会处理完')).status).toBe(200);
  await waitRounds(ctx, 2);
  // 本套件起回合的请求带 promptSuggestions:'auto',假命令行不发输入预测:每轮 result 到达后后端要等满 4 秒才转空闲(INTERFACE 3.13 第 1 条),这里等 6 秒(4 秒 + 2 秒余量)
  await sleepMs(6000);
  expectBody(await queue(ctx, uw, 'D4 将被撤回'), 409, WITHDRAWN, '空闲时交付已撤回编号');
  expectBody(await queue(ctx, ud, 'D4 会处理完'), 409, err('queue-id-conflict', E.CONFLICT), '空闲时交付账本里已有的编号');
  expectBody(await queue(ctx, rid(), 'D4 全新'), 409, err('no-active-turn', E.NOACTIVE), '空闲时交付全新编号');
}));

test('B1 交付与并入的参数边界:缺字段 / 类型错 / 会话编号只由点组成或 129 位 / 编号大写或非第 4 版 / content 只有空白 都 400;128 位会话编号与带点的编号合法(走到 no-active-turn)', withCtx(async (ctx) => {
  await startTurn(ctx, 'B1 首条 SLOW3');
  const ok = { sessionId: ctx.sid, uuid: rid(), content: '参数边界' };
  const bad = [['缺 sessionId', { ...ok, sessionId: undefined }], ['缺 uuid', { ...ok, uuid: undefined }], ['缺 content', { ...ok, content: undefined }], ['sessionId 是数字', { ...ok, sessionId: 123 }],
    ['sessionId 是 ..', { ...ok, sessionId: '..' }], ['sessionId 是 .', { ...ok, sessionId: '.' }], ['sessionId 是 ...', { ...ok, sessionId: '...' }], ['sessionId 129 位', { ...ok, sessionId: 'a'.repeat(129) }], ['sessionId 含斜杠', { ...ok, sessionId: 'a/b' }], ['sessionId 空串', { ...ok, sessionId: '' }],
    ['uuid 大写', { ...ok, uuid: rid().toUpperCase() }], ['uuid 版本位是 1', { ...ok, uuid: `${rid().slice(0, 14)}1${rid().slice(15)}`.replace(/.{36}$/, (m) => m) }], ['uuid 不是字符串', { ...ok, uuid: 5 }], ['uuid 乱写', { ...ok, uuid: 'abc' }],
    ['content 空串', { ...ok, content: '' }], ['content 只有空白', { ...ok, content: ' \n\t  ' }], ['content 是数字', { ...ok, content: 7 }], ['content 是 null', { ...ok, content: null }]];
  const bads = [];
  for (const [name, body] of bad) {
    const v1 = name === 'uuid 版本位是 1' ? { ...ok, uuid: '12345678-1234-1234-8234-123456789abc' } : body;
    const r = await api('POST', '/api/chat/queue', v1);
    if (r.status !== 400 || JSON.stringify(r.json) !== JSON.stringify(err('invalid-queue-request', E.INV_Q))) bads.push(`交付「${name}」应 400 invalid-queue-request「${E.INV_Q}」,实际 ${r.status} ${r.text.slice(0, 120)}`);
    const p = await api('POST', '/api/chat/queue/promote', { sessionId: v1.sessionId, uuid: v1.uuid, newUuid: rid(), content: v1.content });
    if (p.status !== 400 || JSON.stringify(p.json) !== JSON.stringify(err('invalid-queue-request', E.INV_P))) bads.push(`并入「${name}」应 400 invalid-queue-request「${E.INV_P}」,实际 ${p.status} ${p.text.slice(0, 120)}`);
  }
  const same = rid();
  const ps = await api('POST', '/api/chat/queue/promote', { sessionId: ctx.sid, uuid: same, newUuid: same, content: 'x' });
  if (ps.status !== 400 || JSON.stringify(ps.json) !== JSON.stringify(err('invalid-queue-request', E.INV_P))) bads.push(`并入 newUuid 等于 uuid 应 400,实际 ${ps.status} ${ps.text.slice(0, 120)}`);
  for (const sid of ['a'.repeat(128), 'a.b']) {
    const r = await api('POST', '/api/chat/queue', { sessionId: sid, uuid: rid(), content: '合法边界' });
    if (r.status !== 409 || !r.json || r.json.code !== 'no-active-turn') bads.push(`会话编号「${sid.slice(0, 12)}…(${sid.length} 位)」合法,应走到 409 no-active-turn,实际 ${r.status} ${r.text.slice(0, 120)}`);
  }
  expect(stdinLog(ctx.workspaceName).length, '被 400 拒绝的请求一条都不能交给命令行').toBe(1);
  expect(bads, `B1 不符之处:\n${bads.join('\n')}`).toEqual([]);
}));

test('W2 撤回还排着的消息:200 且 cancelled 含它,命令行收到 cancel_async_message;这一轮结束后它不被处理(反向),别的排队消息照常处理', withCtx(async (ctx) => {
  await startTurn(ctx, 'W2 首条 SLOW3');
  const a = rid(); const b = rid();
  expect((await queue(ctx, a, 'W2 要撤回的')).status).toBe(200);
  expect((await queue(ctx, b, 'W2 留下的')).status).toBe(200);
  const r = await withdraw(ctx, [a]);
  expectBody(r, 200, { ok: true, beforeHandoff: [], cancelled: [a], started: [], unknown: [] }, '撤回应答');
  expect(cancelsOf(ctx), '命令行应收到对 a 的原生撤回').toEqual([a]);
  await waitRounds(ctx, 2);
  await sleepMs(1500);
  const texts = promptRows(ctx).map(rowText);
  expect(texts.includes('W2 要撤回的'), `撤回成功的消息不能被命令行处理(提问行:${JSON.stringify(texts)})`).toBe(false);
  expect(texts.filter((t) => t === 'W2 留下的').length, '没撤回的那条照常处理一次').toBe(1);
  expect(recordsOf(ctx).filter((x) => x.type === 'last-prompt').length, '总共只跑了两轮(首条 + 留下的)').toBe(2);
}));

test('W3 重复撤回结果稳定:同一组编号撤回两次应答逐字相同;没交付过的编号归 beforeHandoff;之后拿它走交付 / steer 一律 409 CHAT_MESSAGE_WITHDRAWN', withCtx(async (ctx) => {
  await startTurn(ctx, 'W3 首条 SLOW3');
  const a = rid(); const ghost = rid();
  expect((await queue(ctx, a, 'W3 甲')).status).toBe(200);
  const r1 = await withdraw(ctx, [a, ghost]);
  expectBody(r1, 200, { ok: true, beforeHandoff: [ghost], cancelled: [a], started: [], unknown: [] }, '第一次撤回');
  const r2 = await withdraw(ctx, [a, ghost]);
  expect(r2.json, '第二次撤回(同一组)结果应与第一次相同').toEqual(r1.json);
  expect(cancelsOf(ctx).filter((x) => x === a).length, '原生撤回只发给命令行一次').toBe(1);
  expectBody(await queue(ctx, ghost, 'W3 乙'), 409, WITHDRAWN, '用 beforeHandoff 的编号交付');
  expectBody(await queue(ctx, a, 'W3 甲'), 409, WITHDRAWN, '用 cancelled 的编号交付');
  expectBody(await api('POST', '/api/chat/steer', { sessionId: ctx.sid, content: 'W3 丙', uuid: ghost }), 409, WITHDRAWN, '用 beforeHandoff 的编号走 steer');
  expectBody(await chat(ctx, 'W3 丁', { messageUuid: a }), 409, WITHDRAWN, '用 cancelled 的编号走 /api/chat');
}));

test('W4 撤回混合:已开始的归 started(命令行照常处理它)、还排着的归 cancelled、没交付过的归 beforeHandoff,每个编号恰好出现在一个数组里', withCtx(async (ctx) => {
  await startTurn(ctx, 'W4 首条 SLOW1.5');
  const a = rid(); const b = rid(); const ghost = rid();
  expect((await queue(ctx, a, 'W4 甲 SLOW3')).status).toBe(200);
  await waitTurnStarted(ctx, a);
  expect((await queue(ctx, b, 'W4 乙')).status, '甲这一轮在跑时再交付乙').toBe(200);
  expectBody(await withdraw(ctx, [a, b, ghost]), 200, { ok: true, beforeHandoff: [ghost], cancelled: [b], started: [a], unknown: [] }, '混合撤回');
  await waitRounds(ctx, 2);
  await sleepMs(1000);
  expect(promptRows(ctx).map(rowText).filter((t) => t.startsWith('W4 甲')).length, '已开始的甲照常处理完').toBe(1);
  expect(promptRows(ctx).map(rowText).some((t) => t === 'W4 乙'), '撤回成功的乙不被处理').toBe(false);
}));

test('B2 撤回与核对的数组边界:撤回 1 个、64 个可以;0 个、65 个返回 400;核对同样;会话编号只由点组成、cwd 空或超 4096、since 负数或小数都是 400,since 0 与 4096 位 cwd 合法', withCtx(async (ctx) => {
  const ids = (n) => Array.from({ length: n }, () => rid());
  const bads = [];
  const chk = (name, r, status, code, error) => { if (r.status !== status || (code && JSON.stringify(r.json) !== JSON.stringify(err(code, error)))) bads.push(`${name}:应 ${status}${code ? ` ${code}「${error}」` : ''},实际 ${r.status} ${r.text.slice(0, 120)}`); };
  const W = (uuids, sessionId = ctx.sid) => api('POST', '/api/chat/queue/withdraw', { sessionId, uuids });
  chk('撤回 1 个', await W(ids(1)), 200); chk('撤回 64 个', await W(ids(64)), 200);
  chk('撤回 0 个', await W([]), 400, 'invalid-queue-request', E.INV_W); chk('撤回 65 个', await W(ids(65)), 400, 'invalid-queue-request', E.INV_W);
  chk('撤回缺 uuids', await api('POST', '/api/chat/queue/withdraw', { sessionId: ctx.sid }), 400, 'invalid-queue-request', E.INV_W);
  chk('撤回元素非法', await W([rid(), 'nope']), 400, 'invalid-queue-request', E.INV_W);
  chk('撤回会话编号 ..', await W(ids(1), '..'), 400, 'invalid-queue-request', E.INV_W);
  const S = (over) => api('POST', '/api/chat/queue/status', { sessionId: ctx.sid, cwd: ctx.workspace, since: 0, uuids: ids(1), ...over });
  chk('核对 1 个', await S({}), 200); chk('核对 64 个', await S({ uuids: ids(64) }), 200); chk('核对 4096 位 cwd', await S({ cwd: `/${'a'.repeat(4095)}` }), 200);
  for (const [n, o] of [['0 个', { uuids: [] }], ['65 个', { uuids: ids(65) }], ['cwd 空串', { cwd: '' }], ['cwd 4097 位', { cwd: `/${'a'.repeat(4096)}` }], ['cwd 不是字符串', { cwd: 5 }], ['since 负数', { since: -1 }], ['since 小数', { since: 1.5 }], ['since 是字符串', { since: '0' }], ['会话编号 ..', { sessionId: '..' }], ['uuids 元素非法', { uuids: ['x'] }]]) chk(`核对 ${n}`, await S(o), 400, 'invalid-queue-request', E.INV_S);
  expect(bads, `B2 不符之处:\n${bads.join('\n')}`).toEqual([]);
}));

test('M1 并入成功:200 {promoted:true, uuid:新编号, pid};命令行撤回了旧编号、再收到不带 later 的新编号;在工具边界并入当前轮(会话记录里是一条 queued_command 并入、没有单独的提问行)', withCtx(async (ctx) => {
  const r1 = await startTurn(ctx, 'M1 首条 SLOW3 TOOL');
  const u = rid(); const n = rid();
  expect((await queue(ctx, u, 'M1 要并入的')).status).toBe(200);
  const r = await promote(ctx, u, n, 'M1 要并入的');
  expectBody(r, 200, { ok: true, promoted: true, uuid: n, pid: r1.json.pid }, '并入应答');
  expect(cancelsOf(ctx), '旧编号应被原生撤回').toEqual([u]);
  const pushed = stdinOf(ctx, n);
  expect(pushed.length, '新编号应交给命令行一次').toBe(1);
  expect(pushed[0].priority, '新编号走默认优先级(不带 later)').not.toBe('later');
  await waitRounds(ctx, 1);
  await sleepMs(1500);
  const att = recordsOf(ctx).filter((x) => x.type === 'attachment' && x.attachment && x.attachment.type === 'queued_command');
  expect(att.map((a) => [a.attachment.prompt, a.attachment.source_uuid]), '并入当前轮:一条 queued_command,来源是新编号').toEqual([['M1 要并入的', n]]);
  expect(promptRows(ctx).map(rowText).includes('M1 要并入的'), '并入的消息不再另起一轮').toBe(false);
}));

test('M2 并入已开始的消息:409 queue-item-started「这条消息命令行已经开始处理」,新编号没有交给命令行,那一轮不被打断', withCtx(async (ctx) => {
  await startTurn(ctx, 'M2 首条 SLOW1.5');
  const u = rid(); const n = rid();
  expect((await queue(ctx, u, 'M2 乙 SLOW3')).status).toBe(200);
  await waitTurnStarted(ctx, u);
  expectBody(await promote(ctx, u, n, 'M2 乙 SLOW3'), 409, err('queue-item-started', E.STARTED), '并入已开始的');
  expect(stdinOf(ctx, n).length, '新编号不能交给命令行').toBe(0);
  expect(interrupts(ctx).length, '不打断').toBe(0);
  await waitRounds(ctx, 2);
}));

test('M3 并入的新编号已被占用(账本里已有 / 已登记撤回):409 queue-id-conflict,旧编号不被撤回、仍在命令行队列里', withCtx(async (ctx) => {
  await startTurn(ctx, 'M3 首条 SLOW4');
  const u = rid(); const v = rid(); const w = rid();
  expect((await queue(ctx, u, 'M3 甲')).status).toBe(200);
  expect((await queue(ctx, v, 'M3 乙')).status).toBe(200);
  expect((await queue(ctx, w, 'M3 丙')).status).toBe(200);
  expect((await withdraw(ctx, [w])).json.cancelled).toEqual([w]);
  expectBody(await promote(ctx, u, v, 'M3 甲'), 409, err('queue-id-conflict', E.CONFLICT), '新编号在账本里');
  expectBody(await promote(ctx, u, w, 'M3 甲'), 409, err('queue-id-conflict', E.CONFLICT), '新编号已登记撤回');
  expect(cancelsOf(ctx), '旧编号 u 不应被撤回(只有 w 撤回过)').toEqual([w]);
  expect((await withdraw(ctx, [u])).json.cancelled, 'u 仍在队列里,此刻撤回应成功').toEqual([u]);
}));

test('M4 并入的旧编号服务端没有交付记录:409 queue-item-unknown「服务端没有这条消息的交付记录」,新编号不推入;旧编号就地登记撤回(之后交付它 409 CHAT_MESSAGE_WITHDRAWN)', withCtx(async (ctx) => {
  await startTurn(ctx, 'M4 首条 SLOW3');
  const ghost = rid(); const n = rid();
  expectBody(await promote(ctx, ghost, n, 'M4 并入'), 409, err('queue-item-unknown', E.UNKNOWN_ITEM), '旧编号不在账本');
  expect(stdinOf(ctx, n).length, '新编号不推入').toBe(0);
  expectBody(await queue(ctx, ghost, 'M4 并入'), 409, WITHDRAWN, '旧编号已就地登记撤回');
}));

test('M6 撤回超过 1500 毫秒还没确认(命令行回 cancelled:false 过 4 秒才真的取消):并入 409 queue-withdraw-unconfirmed「没能确认撤回结果，消息仍在命令行队列中」,新编号不推入', withCtx(async (ctx) => {
  writeScenario({ chunkCount: 3, chunkIntervalMs: 100, cancelPendingMs: 4000 });
  await startTurn(ctx, 'M6 首条 SLOW8');
  const u = rid(); const n = rid();
  expect((await queue(ctx, u, 'M6 甲')).status).toBe(200);
  const t0 = Date.now();
  const r = await promote(ctx, u, n, 'M6 甲');
  expectBody(r, 409, err('queue-withdraw-unconfirmed', E.UNCONFIRMED), '撤回结果无法确认');
  expect(Date.now() - t0, '应等满约 1500 毫秒才放弃').toBeGreaterThanOrEqual(1300);
  expect(stdinOf(ctx, n).length, '新编号不推入').toBe(0);
}));

test('T1 排队那一轮在跑时再发一条:POST /api/chat 回 409 queued-turn-running「命令行正在处理排队的消息，这条消息留在队列中」,不打断那一轮、不新起进程、那条文字没交给命令行', withCtx(async (ctx) => {
  await startTurn(ctx, 'T1 首条 SLOW1.5');
  const u = rid();
  expect((await queue(ctx, u, 'T1 排队的 SLOW5')).status).toBe(200);
  await waitTurnStarted(ctx, u);
  const launches = launchLog(ctx.workspaceName).length;
  expectBody(await chat(ctx, 'T1 又发一条'), 409, err('queued-turn-running', E.QTR), '排队回合在跑时发送');
  expect(interrupts(ctx).length, '没有任何中断').toBe(0);
  expect(launchLog(ctx.workspaceName).length, '没有新起进程').toBe(launches);
  expect(stdinLog(ctx.workspaceName).some((e) => e.text === 'T1 又发一条'), '被拒绝的文字不能交给命令行').toBe(false);
  await waitRounds(ctx, 2);
  const marks = recordsOf(ctx).filter((x) => x.type === 'user' && JSON.stringify(x.message).includes('[Request interrupted'));
  expect(marks.length, '排队那一轮没有被中断(会话记录里没有中断标记)').toBe(0);
}));

test('T2 持有还没开始的排队消息(无终态编号)时再发一条:POST /api/chat 同样 409 queued-turn-running,在跑的首轮不被打断', withCtx(async (ctx) => {
  await startTurn(ctx, 'T2 首条 SLOW4');
  expect((await queue(ctx, rid(), 'T2 排队的')).status).toBe(200);
  expectBody(await chat(ctx, 'T2 又发一条'), 409, err('queued-turn-running', E.QTR), '持有无终态排队编号时发送');
  expect(interrupts(ctx).length, '没有任何中断').toBe(0);
  expect(stdinLog(ctx.workspaceName).some((e) => e.text === 'T2 又发一条'), '被拒绝的文字不能交给命令行').toBe(false);
  await waitRounds(ctx, 2);
}));

// ───────────────────────── 第二批(INTERFACE 3.13 第 17–26 条)新增 ─────────────────────────
const LEGACY = { chunkCount: 3, chunkIntervalMs: 100, noLifecycleCap: true }; // 旧版命令行:system/init 能力表不含 msg_lifecycle_v1

test('N1 旧版命令行(能力表不含 msg_lifecycle_v1)回合进行中交付:409 native-queue-unsupported 且带 pid;命令行没有收到这条、不记账本、不处理它;这一轮结束后 POST /api/chat 能正常开始新一轮', withCtx(async (ctx) => {
  const r1 = await startTurn(ctx, 'N1 首条 SLOW3');
  await sleepMs(600); // 让后端读到这个进程启动时的 system/init
  const u = rid();
  const r = await queue(ctx, u, 'N1 排队消息');
  expectBody(r, 409, { ok: false, code: 'native-queue-unsupported', error: '当前命令行版本不支持排队交付，消息留在本地排队', pid: r1.json.pid }, '旧版命令行上交付');
  expect.soft(stdinOf(ctx, u).length, '命令行不应收到这条消息').toBe(0);
  expect.soft((await status(ctx, [u])).json.items, '没记账本:核对这个编号只能是 absent').toEqual([{ uuid: u, verdict: 'absent' }]);
  await waitRounds(ctx, 1);
  // 本套件的 chat 请求带输入预测:result 之后后端要等满 4 秒才转空闲,再留 2 秒余量
  await sleepMs(6000);
  expect.soft(promptRows(ctx).map(rowText).includes('N1 排队消息'), '被拒绝的消息不能被命令行处理').toBe(false);
  const next = await chat(ctx, 'N1 之后再发一条');
  expect({ status: next.status, code: next.json && next.json.code }, `这一轮结束后发新一轮(${next.text.slice(0, 160)})`).toEqual({ status: 200, code: undefined });
  await waitRounds(ctx, 2);
  expect(promptRows(ctx).map(rowText).filter((t) => t === 'N1 之后再发一条').length, '新一轮被处理一次').toBe(1);
}, LEGACY));

test('N4 交付 / 并入 / steer 的请求体上限与 POST /api/chat 相同(8MiB):9MiB 的正文三条路由都回 413 request-too-large;7.5MiB 的正文不被拒(走到 no-active-turn / 业务应答)', withCtx(async (ctx) => {
  const big = 'x'.repeat(9 * 1024 * 1024);
  const under = 'x'.repeat(Math.floor(7.5 * 1024 * 1024));
  const bads = [];
  const code413 = (name, r) => { if (r.status !== 413 || !r.json || r.json.code !== 'request-too-large') bads.push(`${name}:应 413 request-too-large,实际 ${r.status} ${r.text.slice(0, 120)}`); };
  code413('交付 9MiB', await api('POST', '/api/chat/queue', { sessionId: ctx.sid, uuid: rid(), content: big }));
  code413('并入 9MiB', await api('POST', '/api/chat/queue/promote', { sessionId: ctx.sid, uuid: rid(), newUuid: rid(), content: big }));
  code413('steer 9MiB', await api('POST', '/api/chat/steer', { sessionId: ctx.sid, uuid: rid(), content: big }));
  const ok = await api('POST', '/api/chat/queue', { sessionId: ctx.sid, uuid: rid(), content: under });
  if (ok.status !== 409 || !ok.json || ok.json.code !== 'no-active-turn') bads.push(`交付 7.5MiB:没有在跑的回合,应 409 no-active-turn,实际 ${ok.status} ${ok.text.slice(0, 120)}`);
  expect(bads, `N4 不符之处:\n${bads.join('\n')}`).toEqual([]);
  expect(stdinLog(ctx.workspaceName).length, '超限与被拒的请求一条都没有交给命令行').toBe(0);
}));

test('N5 编号被别的会话占着(旧记录属于会话 B,B 的进程已结束、这条没开始也没撤回):会话 A 用同一编号走 /api/chat/steer → 409 queue-id-conflict,A 的命令行没收到;B 的核对结论与之前相同', async () => {
  const B = seedSession(`n5b${rid().slice(0, 5)}`); const A = seedSession(`n5a${rid().slice(0, 5)}`);
  writeScenario({ chunkCount: 3, chunkIntervalMs: 100 });
  await startTurn(B, 'N5 B 首条 SLOW8');
  const u = rid();
  expect((await queue(B, u, 'N5 B 排队')).status, 'B 会话交付').toBe(200);
  const bPid = launchLog(B.workspaceName).at(-1).pid;
  process.kill(bPid, 'SIGKILL'); // 只结束自己启动记录里的那个命令行进程;排着的这条没开始也没撤回
  await expect.poll(async () => ((await status(B, [u])).json.items || [])[0]?.verdict, { message: 'B 的进程结束后,核对结论应落到 absent(记录里没有它)', timeout: 20_000, intervals: [300] }).toBe('absent');
  const before = (await status(B, [u])).json;
  await startTurn(A, 'N5 A 首条 SLOW6');
  const r = await api('POST', '/api/chat/steer', { sessionId: A.sid, content: 'N5 A 并入', uuid: u });
  expect({ status: r.status, ok: r.json && r.json.ok, code: r.json && r.json.code }, `A 用别的会话占着的编号并入(${r.text.slice(0, 160)})`).toEqual({ status: 409, ok: false, code: 'queue-id-conflict' });
  expect.soft(stdinOf(A, u).length, 'A 的命令行不应收到这个编号').toBe(0);
  expect.soft((await status(B, [u])).json, 'B 的核对结论与之前相同').toEqual(before);
});

test('N7 默认优先级的消息在本轮之后单独成轮(并入时没有工具边界)、这一轮在跑时:POST /api/chat 回 409 queued-turn-running,不打断、不新起进程、文字没交给命令行', withCtx(async (ctx) => {
  await startTurn(ctx, 'N7 首条 SLOW3');
  const u = rid(); const n = rid();
  expect((await queue(ctx, u, 'N7 并入的 SLOW5')).status).toBe(200);
  expect((await promote(ctx, u, n, 'N7 并入的 SLOW5')).status, '并入(没有工具边界,会在首轮之后单独成轮)').toBe(200);
  await waitTurnStarted(ctx, n); // 首轮结束后,这条默认优先级消息单独成轮开始
  const launches = launchLog(ctx.workspaceName).length;
  expectBody(await chat(ctx, 'N7 又发一条'), 409, err('queued-turn-running', E.QTR), '默认优先级单独成轮的这一轮在跑时发送');
  expect.soft(interrupts(ctx).length, '没有任何中断').toBe(0);
  expect.soft(launchLog(ctx.workspaceName).length, '没有新起进程').toBe(launches);
  expect.soft(stdinLog(ctx.workspaceName).some((e) => e.text === 'N7 又发一条'), '被拒绝的文字不能交给命令行').toBe(false);
  await waitRounds(ctx, 2);
}));
