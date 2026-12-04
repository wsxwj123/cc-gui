// check-r223-queue-routes:routes/chat.js 的 pushToBusySlot、acceptSteer 改调它,routes/chat-queue.js 的四个处理函数(r223 T2;
// 接口 3.1–3.4、3.11),以及四个新路由与其他 /api 路由同一套鉴权。
// node tests/unit/check-r223-queue-routes.mjs
// 处理函数的依赖全部注入:进程表与进程用本文件的假对象(推入、原生撤回按需返回 true / false / 抛错),账本、撤回登记、
// 会话文件扫描用真模块;会话文件写在 realpath(tmpdir) 下自建的临时目录,HOME 也指向它;不起命令行,结束时只删这个目录。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'r223-queue-routes-'));
process.env.HOME = root; process.env.USERPROFILE = root; process.env.CGUI_DISABLE_FILE_WATCHER = '1';
for (const k of Object.keys(process.env)) if (k.startsWith('ANTHROPIC_')) delete process.env[k];
const lg = await import('../../server/services/handoff-ledger.js');
const anchor = await import('../../server/utils/message-anchor.js');
const reader = await import('../../server/services/session-reader.js');
const chat = await import('../../server/routes/chat.js');
const { createQueueHandlers } = await import('../../server/routes/chat-queue.js');

const results = [];
async function check(name, fn) {
  lg.__resetHandoffLedger(); anchor.__resetMessageWithdrawals();
  try { await fn(); results.push(true); console.log(`  ok  ${name}`); }
  catch (e) { results.push(false); console.log(`  FAIL ${name}\n       ${String(e?.stack || e).split('\n').slice(0, 4).join('\n       ')}`); }
}
const rid = () => crypto.randomUUID();
const err = (code, error) => ({ ok: false, code, error });
const life = (uuid, state) => ({ type: 'command_lifecycle', command_uuid: uuid, state, uuid: rid() });
const E = {
  INV_Q: err('invalid-queue-request', '排队请求参数无效'), INV_W: err('invalid-queue-request', '撤回请求参数无效'),
  INV_P: err('invalid-queue-request', '并入请求参数无效'), INV_S: err('invalid-queue-request', '核对请求参数无效'),
  WITHDRAWN: err('CHAT_MESSAGE_WITHDRAWN', '这条消息已经回退，没有交给命令行'), CONFLICT: err('queue-id-conflict', '排队编号冲突'),
  NOACTIVE: err('no-active-turn', '当前没有在运行的回合'), INTERNAL: err('internal-turn', '当前回合是跨会话自动处理，消息留在本地排队'),
  UNKNOWN500: err('queue-acceptance-unknown', '排队结果无法确认'), WFAIL: err('queue-withdraw-failed', '撤回结果无法确认'),
  STARTED: err('queue-item-started', '这条消息命令行已经开始处理'), UNCONFIRMED: err('queue-withdraw-unconfirmed', '没能确认撤回结果，消息仍在命令行队列中'),
  ITEM_UNKNOWN: err('queue-item-unknown', '服务端没有这条消息的交付记录'), SFAIL: err('queue-status-failed', '读取会话记录失败'),
};

// 假进程:pushed 记推入的消息;push 可换成返回 false / 抛错。cancel 登记进账本(behavior:true / false / 'throw')。
// 默认按已输出过 system/init、能力表含 msg_lifecycle_v1 的命令行(第二批第 17 条、第三批第 27 条)。
function makeSlot(sessionId, over = {}) {
  const slot = { sessionId, idle: false, closing: false, pumpEnded: false, exitCode: null, internalTurn: false, cliInitSeen: true, cliCapabilities: ['msg_lifecycle_v1'], pushed: [], ...over };
  slot.input = { push: (m) => { slot.pushed.push(m); return true; } };
  return slot;
}
function registerCancel(pid, sessionId, behavior = true) {
  const calls = [];
  lg.registerSlot(pid, { sessionId, cancel: (uuid) => { calls.push(uuid); if (behavior === 'throw') throw new Error('no cancel'); return behavior; } });
  return calls;
}
const ledgerDeps = { withdrawUuids: lg.withdrawUuids, sessionHandoffs: lg.sessionHandoffs, handoffStateOf: lg.handoffStateOf, handoffVerdictOf: lg.handoffVerdictOf, isMessageWithdrawn: anchor.isMessageWithdrawn, pendingHandoffs: lg.pendingHandoffs };
function handlers(procs, over = {}) {
  return createQueueHandlers({
    procs, pushToBusySlot: chat.pushToBusySlot, ledger: ledgerDeps,
    liveRegistration: async () => 'none', sessionFileOf: async () => path.join(root, 'no-such.jsonl'),
    scanQueueEvidence: reader.scanQueueEvidence, now: () => Date.now(), ...over,
  });
}
async function call(fn, body) {
  const res = {
    statusCode: 200, payload: undefined, headersSent: false,
    status(code) { this.statusCode = code; return this; },
    json(p) { this.payload = p; this.headersSent = true; return this; },
  };
  await fn({ body }, res);
  return { status: res.statusCode, body: res.payload };
}
const same = (got, status, body, msg) => assert.equal(JSON.stringify([got.status, got.body]), JSON.stringify([status, body]), msg);

console.log('[接口 3.1 交付 + pushToBusySlot]');
await check('参数不合格 → 400「排队请求参数无效」,什么都不推;128 位与带点的会话编号合法', async () => {
  const sid = 'sess-a'; const slot = makeSlot(sid); const h = handlers(new Map([['p1', slot]]));
  const ok = { sessionId: sid, uuid: rid(), content: '正文' };
  for (const body of [null, [], 'x', { ...ok, sessionId: undefined }, { ...ok, sessionId: '..' }, { ...ok, sessionId: '.' }, { ...ok, sessionId: 'a'.repeat(129) }, { ...ok, sessionId: 'a/b' },
    { ...ok, sessionId: ' sess-a' }, { ...ok, uuid: ok.uuid.toUpperCase() }, { ...ok, uuid: '12345678-1234-1234-8234-123456789abc' }, { ...ok, uuid: 5 }, { ...ok, content: ' \n\t ' }, { ...ok, content: 7 }]) {
    same(await call(h.queue, body), 400, E.INV_Q, `应 400:${JSON.stringify(body)?.slice(0, 80)}`);
  }
  assert.equal(slot.pushed.length, 0);
  for (const s of ['a'.repeat(128), 'a.b']) same(await call(h.queue, { ...ok, sessionId: s, uuid: rid() }), 409, E.NOACTIVE, `会话编号 ${s.slice(0, 8)} 合法`);
});
await check('判断顺序:已撤回(哪怕账本里也有)→ CHAT_MESSAGE_WITHDRAWN;账本里已有(不论哪个会话)→ 排队编号冲突;再判有没有在跑的回合', async () => {
  const slot = makeSlot('s1'); const other = makeSlot('s2'); const procs = new Map([['p1', slot], ['p2', other]]); const h = handlers(procs);
  const u = rid();
  same(await call(h.queue, { sessionId: 's1', uuid: u, content: '甲' }), 200, { ok: true, accepted: true, pid: 'p1' }, '第一次交付');
  same(await call(h.queue, { sessionId: 's2', uuid: u, content: '甲' }), 409, E.CONFLICT, '换会话同编号');
  slot.idle = true;
  same(await call(h.queue, { sessionId: 's1', uuid: u, content: '甲' }), 409, E.CONFLICT, '空闲时账本里已有 → 冲突先于没有回合');
  anchor.markMessageWithdrawn(u);
  same(await call(h.queue, { sessionId: 's1', uuid: u, content: '甲' }), 409, E.WITHDRAWN, '已撤回先于重号');
  same(await call(h.queue, { sessionId: 's1', uuid: rid(), content: '乙' }), 409, E.NOACTIVE, '只有空闲进程 = 没有在跑的回合');
  assert.equal(slot.pushed.length + other.pushed.length, 1);
});
await check('推入成功:消息带 priority:later、键序同接口,账本记 later;跨会话自动回合在跑 → internal-turn;输入已关 / 推入抛错撤销账本', async () => {
  const slot = makeSlot('s1'); const procs = new Map([['sdk-7', slot]]); const h = handlers(procs);
  const u = rid();
  same(await call(h.queue, { sessionId: 's1', uuid: u, content: ' 正文 ' }), 200, { ok: true, accepted: true, pid: 'sdk-7' });
  assert.equal(JSON.stringify(slot.pushed[0]), JSON.stringify({ type: 'user', message: { role: 'user', content: ' 正文 ' }, parent_tool_use_id: null, uuid: u, priority: 'later' }));
  assert.deepEqual(lg.sessionHandoffs('s1').map((r) => [r.uuid, r.priority]), [[u, 'later']]);
  slot.internalTurn = true; const v = rid();
  same(await call(h.queue, { sessionId: 's1', uuid: v, content: 'x' }), 409, E.INTERNAL);
  assert.equal(lg.handoffStateOf(v).known, false, '被拒的不进账本');
  slot.internalTurn = false; slot.input.push = () => false; const w = rid();
  same(await call(h.queue, { sessionId: 's1', uuid: w, content: 'x' }), 409, E.NOACTIVE);
  assert.equal(lg.handoffStateOf(w).known, false);
  slot.input.push = () => { throw new Error('private detail'); }; const x = rid();
  same(await call(h.queue, { sessionId: 's1', uuid: x, content: 'x' }), 500, E.UNKNOWN500);
  assert.equal(lg.handoffStateOf(x).known, false);
});
await check('读图:prepareContent 的结果推给命令行、成功应答带 imageAttach;推入函数意外抛错 → 500 排队结果无法确认', async () => {
  const slot = makeSlot('s1'); const procs = new Map([['p1', slot]]);
  const arr = [{ type: 'text', text: 'T' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AA==' } }];
  const h = handlers(procs, { prepareContent: async () => ({ content: arr, imageAttachFields: { imageAttach: { inlined: 1 } } }) });
  const r = await call(h.queue, { sessionId: 's1', uuid: rid(), content: 'T' });
  assert.deepEqual(r, { status: 200, body: { ok: true, accepted: true, pid: 'p1', imageAttach: { inlined: 1 } } });
  assert.equal(slot.pushed[0].message.content, arr);
  const boom = handlers(procs, { pushToBusySlot: () => { throw new Error('x'); } });
  same(await call(boom.queue, { sessionId: 's1', uuid: rid(), content: 'T' }), 500, E.UNKNOWN500);
});

console.log('[/api/chat/steer 经 pushToBusySlot]');
await check('acceptSteer:应答文案与改动前相同(没有回合 / 推入抛错 / 成功),推入的消息不带 priority;收下它的进程已不在、没开始没撤回的编号照改动前再推一次', () => {
  const slot = makeSlot('s1'); const procs = new Map([['p1', slot]]);
  assert.deepEqual(chat.acceptSteer(new Map(), { sessionId: 's1', uuid: 'steer-a', content: 'x' }), { status: 409, body: { ok: false, code: 'no-active-turn', error: '当前没有可并入的回合' } });
  const ok = chat.acceptSteer(procs, { sessionId: 's1', uuid: 'steer-b', content: 'x' });
  assert.equal(JSON.stringify(ok), JSON.stringify({ status: 200, body: { ok: true, accepted: true, duplicate: false, pid: 'p1' } }));
  assert.equal('priority' in slot.pushed[0], false);
  assert.equal(slot.steerReceipts.get('steer-b'), 'x');
  assert.equal(lg.handoffStateOf('steer-b').known, true);
  const other = makeSlot('s1'); const later = new Map([['p2', other]]); // 收下它的进程已不在(回执随之没了)
  // r223 小修(主会话裁定):这种重试与改动前相同,撤掉旧记录再推一次;其余重号仍回 queue-id-conflict(见 check-r223-steer-stale)
  assert.equal(JSON.stringify(chat.acceptSteer(later, { sessionId: 's1', uuid: 'steer-b', content: 'x' })), JSON.stringify({ status: 200, body: { ok: true, accepted: true, duplicate: false, pid: 'p2' } }));
  assert.equal(other.pushed.length, 1);
  slot.input.push = () => { throw new Error('private'); };
  assert.deepEqual(chat.acceptSteer(procs, { sessionId: 's1', uuid: 'steer-c', content: 'x' }), { status: 500, body: { ok: false, code: 'steer-acceptance-unknown', error: '并入结果无法确认' } });
  const src = fs.readFileSync(path.join(HERE, '..', '..', 'server', 'routes', 'chat.js'), 'utf8');
  const body = src.slice(src.indexOf('export function acceptSteer('), src.indexOf('export function pushToBusySlot('));
  assert.ok(body.includes('pushToBusySlot(procs, request)') && !body.includes('beginHandoff('), 'acceptSteer 只经 pushToBusySlot 推入');
});

console.log('[接口 3.2 撤回]');
await check('参数不合格 → 400「撤回请求参数无效」;四类归类、去重、按请求先后;账本抛错 → 500 撤回结果无法确认', async () => {
  const slot = makeSlot('s1'); const procs = new Map([['p1', slot]]); const h = handlers(procs);
  const calls = registerCancel('p1', 's1', true);
  for (const uuids of [[], Array.from({ length: 65 }, rid), [rid(), 'nope'], undefined]) same(await call(h.withdraw, { sessionId: 's1', uuids }), 400, E.INV_W);
  same(await call(h.withdraw, { sessionId: '..', uuids: [rid()] }), 400, E.INV_W);
  const r64 = await call(h.withdraw, { sessionId: 's1', uuids: Array.from({ length: 64 }, rid) });
  assert.deepEqual([r64.status, r64.body.ok, r64.body.beforeHandoff.length], [200, true, 64], '64 个合法(都没交付过 → beforeHandoff)');
  lg.__resetHandoffLedger(); anchor.__resetMessageWithdrawals(); registerCancel('p1', 's1', true); calls.length = 0;
  const q = rid(); const st = rid(); const ghost = rid(); const foreign = rid();
  for (const u of [q, st]) assert.equal((await call(h.queue, { sessionId: 's1', uuid: u, content: u })).status, 200);
  lg.noteLifecycle(life(st, 'started'));
  lg.beginHandoff(foreign, { sessionId: 's2', procId: 'p9' });
  const r = await call(h.withdraw, { sessionId: 's1', uuids: [foreign, st, ghost, q, q] });
  same(r, 200, { ok: true, beforeHandoff: [ghost], cancelled: [q], started: [st], unknown: [foreign] });
  assert.equal(anchor.isMessageWithdrawn(ghost) && anchor.isMessageWithdrawn(q), true, 'beforeHandoff 与 cancelled 都登记撤回');
  const boom = handlers(procs, { ledger: { ...ledgerDeps, withdrawUuids: async () => { throw new Error('x'); } } });
  same(await call(boom.withdraw, { sessionId: 's1', uuids: [rid()] }), 500, E.WFAIL);
});

console.log('[接口 3.3 并入]');
await check('参数不合格(含 newUuid 等于 uuid)→ 400;第 ⓪ 步:新编号在账本或已撤回 → 冲突且旧编号不撤回', async () => {
  const slot = makeSlot('s1'); const procs = new Map([['p1', slot]]); const h = handlers(procs);
  const calls = registerCancel('p1', 's1', true);
  const u = rid();
  same(await call(h.promote, { sessionId: 's1', uuid: u, newUuid: u, content: 'x' }), 400, E.INV_P);
  same(await call(h.promote, { sessionId: 's1', uuid: u, newUuid: rid().toUpperCase(), content: 'x' }), 400, E.INV_P);
  same(await call(h.promote, { sessionId: 's1', uuid: u, newUuid: rid(), content: '  ' }), 400, E.INV_P);
  assert.equal((await call(h.queue, { sessionId: 's1', uuid: u, content: '甲' })).status, 200);
  const v = rid(); assert.equal((await call(h.queue, { sessionId: 's1', uuid: v, content: '乙' })).status, 200);
  same(await call(h.promote, { sessionId: 's1', uuid: u, newUuid: v, content: '甲' }), 409, E.CONFLICT, '新编号在账本里');
  const w = rid(); anchor.markMessageWithdrawn(w);
  same(await call(h.promote, { sessionId: 's1', uuid: u, newUuid: w, content: '甲' }), 409, E.CONFLICT, '新编号已登记撤回');
  assert.deepEqual(calls, [], '旧编号没被撤回');
});
await check('第 ① 步:已开始 → queue-item-started;撤回未确认 → queue-withdraw-unconfirmed;账本没有 → queue-item-unknown 且就地登记撤回;新编号都不推入', async () => {
  const slot = makeSlot('s1'); const procs = new Map([['p1', slot]]); const h = handlers(procs);
  registerCancel('p1', 's1', 'throw');
  const a = rid(); const b = rid(); const ghost = rid();
  for (const u of [a, b]) assert.equal((await call(h.queue, { sessionId: 's1', uuid: u, content: u })).status, 200);
  lg.noteLifecycle(life(a, 'started'));
  const n1 = rid(); same(await call(h.promote, { sessionId: 's1', uuid: a, newUuid: n1, content: 'x' }), 409, E.STARTED);
  const n2 = rid(); same(await call(h.promote, { sessionId: 's1', uuid: b, newUuid: n2, content: 'x' }), 409, E.UNCONFIRMED);
  const n3 = rid(); same(await call(h.promote, { sessionId: 's1', uuid: ghost, newUuid: n3, content: 'x' }), 409, E.ITEM_UNKNOWN);
  assert.equal(anchor.isMessageWithdrawn(ghost), true);
  assert.deepEqual(slot.pushed.map((m) => m.uuid), [a, b], '新编号一条都没推');
});
await check('第 ② 步:撤回成功 → 新编号不带 priority 推入,200 {promoted,uuid:新编号,pid};没有在跑的回合 → no-active-turn;推入抛错 → 500', async () => {
  const slot = makeSlot('s1'); const procs = new Map([['p1', slot]]); const h = handlers(procs);
  registerCancel('p1', 's1', true);
  const u = rid(); const n = rid();
  assert.equal((await call(h.queue, { sessionId: 's1', uuid: u, content: '甲' })).status, 200);
  same(await call(h.promote, { sessionId: 's1', uuid: u, newUuid: n, content: '甲' }), 200, { ok: true, promoted: true, uuid: n, pid: 'p1' });
  assert.equal(JSON.stringify(slot.pushed[1]), JSON.stringify({ type: 'user', message: { role: 'user', content: '甲' }, parent_tool_use_id: null, uuid: n }));
  assert.deepEqual(lg.sessionHandoffs('s1').find((r) => r.uuid === n).priority, null);
  const u2 = rid(); assert.equal((await call(h.queue, { sessionId: 's1', uuid: u2, content: '乙' })).status, 200);
  const idleAfter = handlers(procs, { ledger: { ...ledgerDeps, withdrawUuids: async (sid, ids) => { const out = await lg.withdrawUuids(sid, ids); slot.idle = true; return out; } } });
  same(await call(idleAfter.promote, { sessionId: 's1', uuid: u2, newUuid: rid(), content: '乙' }), 409, E.NOACTIVE);
  slot.idle = false; const u3 = rid(); assert.equal((await call(h.queue, { sessionId: 's1', uuid: u3, content: '丙' })).status, 200);
  slot.input.push = () => { throw new Error('x'); };
  same(await call(h.promote, { sessionId: 's1', uuid: u3, newUuid: rid(), content: '丙' }), 500, E.UNKNOWN500);
});

console.log('[接口 3.4 核对]');
const SESSIONS = path.join(root, 'status'); fs.mkdirSync(SESSIONS, { recursive: true });
const line = (o) => JSON.stringify(o);
function sessionFile(name, rows, ageMs = 60_000) {
  const f = path.join(SESSIONS, `${name}.jsonl`);
  fs.writeFileSync(f, rows.map(line).join('\n') + '\n');
  const t = new Date(Date.now() - ageMs); fs.utimesSync(f, t, t);
  return f;
}
const at = () => new Date().toISOString();
const promptRow = (uuid, text, extra = {}) => ({ parentUuid: null, isSidechain: false, type: 'user', message: { role: 'user', content: text }, uuid, timestamp: at(), ...extra, sessionId: 's1' });
const removeRow = (reason, commandUuid) => ({ type: 'queue-operation', operation: 'remove', timestamp: at(), sessionId: 's1', content: 'x', reason, commandUuid });
await check('参数不合格 → 400「核对请求参数无效」(cwd 相对 / 空 / 超 4096,since 负数 / 小数 / 字符串,uuids 0 或 65 个,会话编号 ..);since 0 与 4096 位 cwd 合法', async () => {
  const h = handlers(new Map());
  const ok = { sessionId: 's1', cwd: '/w', since: 0, uuids: [rid()] };
  for (const over of [{ cwd: 'rel/path' }, { cwd: '' }, { cwd: `/${'a'.repeat(4096)}` }, { cwd: 5 }, { cwd: `/a${String.fromCharCode(0)}b` }, { since: -1 }, { since: 1.5 }, { since: '0' }, { uuids: [] }, { uuids: Array.from({ length: 65 }, rid) }, { uuids: ['x'] }, { sessionId: '..' }]) {
    same(await call(h.status, { ...ok, ...over }), 400, E.INV_S, JSON.stringify(over).slice(0, 60));
  }
  assert.equal((await call(h.status, { ...ok, cwd: `/${'a'.repeat(4095)}` })).status, 200);
  assert.equal((await call(h.status, { ...ok, uuids: Array.from({ length: 64 }, rid) })).status, 200);
});
await check('账本判:completed / started / cancelled(生命周期或撤回已确认)/ queued;别的会话 → absent;账本没有但已撤回 → cancelled;进程已结束且无终态 → 按文件判', async () => {
  const slot = makeSlot('s1'); const procs = new Map([['p1', slot]]);
  const [done, run, can, conf, que, foreign, wd, ended, proc] = Array.from({ length: 9 }, rid);
  const file = sessionFile('ledger', [promptRow(ended, '已处理')]);
  let scanned = null;
  const h = handlers(procs, { sessionFileOf: async () => file, scanQueueEvidence: async (f, ids, o) => { scanned = ids; return reader.scanQueueEvidence(f, ids, o); } });
  registerCancel('p1', 's1', true);
  for (const u of [done, run, can, conf, que]) assert.equal((await call(h.queue, { sessionId: 's1', uuid: u, content: u })).status, 200);
  lg.noteLifecycle(life(done, 'started')); lg.noteLifecycle(life(done, 'completed'));
  lg.noteLifecycle(life(run, 'started')); lg.noteLifecycle(life(can, 'cancelled'));
  assert.deepEqual((await lg.withdrawUuids('s1', [conf])).cancelled, [conf]); // cancelAsyncMessage 返回 true,生命周期还没到
  lg.beginHandoff(foreign, { sessionId: 's2', procId: 'p9' }); anchor.markMessageWithdrawn(wd);
  lg.beginHandoff(ended, { sessionId: 's1', procId: 'p8', priority: 'later' }); lg.registerSlot('p8', { sessionId: 's1' }); lg.noteSlotEnded('p8');
  const ids = [done, run, can, conf, que, foreign, wd, ended, proc];
  const r = await call(h.status, { sessionId: 's1', cwd: '/w', since: 0, uuids: ids });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.items, ids.map((uuid, i) => ({ uuid, verdict: ['completed', 'started', 'cancelled', 'cancelled', 'queued', 'absent', 'cancelled', 'processed', 'absent'][i] })));
  assert.deepEqual(scanned, [ended, proc], '只有账本判不了的才查会话文件');
  assert.deepEqual([r.body.sessionQuiet, r.body.busyBy], [false, 'backend']);
});
await check('按会话文件判:四种已处理证据 processed、cleared_on_cancel cancelled、其余 absent;文件不存在 → 全部 unknown', async () => {
  const [p1, p2, p3, p4, c1, n1] = Array.from({ length: 6 }, rid);
  const file = sessionFile('evidence', [promptRow(p1, '一'), promptRow(rid(), '二\n三', { mergedSendUuids: [p2] }),
    { type: 'attachment', attachment: { type: 'queued_command', prompt: 'x', source_uuid: p3 }, uuid: rid(), timestamp: at() },
    removeRow('absorbed_mid_turn', p4), removeRow('cleared_on_cancel', c1), removeRow('something_else', n1)]);
  const h = handlers(new Map(), { sessionFileOf: async () => file });
  const r = await call(h.status, { sessionId: 's1', cwd: '/w', since: 0, uuids: [p1, p2, p3, p4, c1, n1] });
  assert.deepEqual(r.body.items.map((i) => i.verdict), ['processed', 'processed', 'processed', 'processed', 'cancelled', 'absent']);
  assert.deepEqual([r.body.sessionQuiet, r.body.busyBy], [true, null]);
  const missing = handlers(new Map(), { sessionFileOf: async () => path.join(SESSIONS, 'nope.jsonl') });
  const m = await call(missing.status, { sessionId: 's1', cwd: '/w', since: 0, uuids: [p1, n1] });
  assert.deepEqual(m.body, { ok: true, items: [{ uuid: p1, verdict: 'unknown' }, { uuid: n1, verdict: 'unknown' }], sessionQuiet: true, busyBy: null });
});
await check('busyBy 四种取值按顺序取第一个不满足的:backend → cli / cli-unverified → recent-write;读登记或会话文件出错 → 500 读取会话记录失败', async () => {
  const file = sessionFile('busy', [promptRow(rid(), 'x')], 60_000);
  const base = { sessionFileOf: async () => file };
  const q = async (procs, over) => (await call(handlers(procs, { ...base, ...over }).status, { sessionId: 's1', cwd: '/w', since: 0, uuids: [rid()] })).body;
  assert.equal((await q(new Map([['p1', makeSlot('s1')]]), { liveRegistration: async () => 'live' })).busyBy, 'backend', '本后端有在跑回合的进程(非空闲)最先');
  assert.equal((await q(new Map([['p1', makeSlot('s1', { pumpEnded: true })]]), {})).busyBy, null, '泵已结束的不算');
  assert.equal((await q(new Map(), { liveRegistration: async () => 'live' })).busyBy, 'cli');
  assert.equal((await q(new Map(), { liveRegistration: async () => 'unverified' })).busyBy, 'cli-unverified');
  const mtime = fs.statSync(file).mtimeMs;
  const recent = await q(new Map(), { now: () => mtime + 9999 });
  assert.deepEqual([recent.sessionQuiet, recent.busyBy], [false, 'recent-write'], '会话文件 10 秒内写过');
  const quiet = await q(new Map(), { now: () => mtime + 10000 });
  assert.deepEqual([quiet.sessionQuiet, quiet.busyBy], [true, null], '满 10 秒即安静');
  same(await call(handlers(new Map(), { ...base, liveRegistration: async () => { throw new Error('EACCES'); } }).status, { sessionId: 's1', cwd: '/w', since: 0, uuids: [rid()] }), 500, E.SFAIL);
  same(await call(handlers(new Map(), { sessionFileOf: async () => SESSIONS }).status, { sessionId: 's1', cwd: '/w', since: 0, uuids: [rid()] }), 500, E.SFAIL, '会话文件不是普通文件');
});
await check('第二批第 18 条:只剩空闲常驻进程不算 backend,它的命令行进程号交给登记读取排除;空闲但持有无终态交付编号、或非空闲(含结果后等待期)仍算 backend', async () => {
  const file = sessionFile('busy18', [promptRow(rid(), 'x')], 60_000);
  const seen = [];
  const reg = async (sid, opts) => { const own = [...(opts?.ownPids || [])]; seen.push([sid, own]); return own.includes(4242) ? 'none' : 'live'; };
  const q = async (procs) => (await call(handlers(procs, { sessionFileOf: async () => file, liveRegistration: reg }).status, { sessionId: 's1', cwd: '/w', since: 0, uuids: [rid()] })).body;
  const idle = makeSlot('s1', { idle: true, cliPid: 4242 });
  let b = await q(new Map([['p1', idle], ['p2', makeSlot('s2', { idle: true, cliPid: 777 })]]));
  assert.deepEqual([b.sessionQuiet, b.busyBy], [true, null], '只剩空闲常驻进程:安静');
  assert.deepEqual(seen.at(-1), ['s1', [4242]], '只传本会话空闲进程的命令行进程号');
  lg.registerSlot('p1', { sessionId: 's1' });
  const u = rid(); lg.beginHandoff(u, { sessionId: 's1', procId: 'p1' });
  b = await q(new Map([['p1', idle]]));
  assert.deepEqual([b.sessionQuiet, b.busyBy], [false, 'backend'], '空闲但还有交给命令行、没有终态的编号(不论优先级)');
  lg.noteLifecycle(life(u, 'started')); lg.noteLifecycle(life(u, 'completed'));
  assert.equal((await q(new Map([['p1', idle]]))).busyBy, null, '编号有终态后不再算');
  assert.equal((await q(new Map([['p1', makeSlot('s1', { idle: false, cliPid: 4242 })]]))).busyBy, 'backend', '非空闲(结果后等输入预测 / 子代理收尾时 idle 仍为 false)');
  assert.equal((await q(new Map([['p1', makeSlot('s1', { idle: true })]]))).busyBy, 'cli', '没记下命令行进程号时不排除,登记照常算');
});
await check('核对只读:不登记撤回、不改会话文件与目录;路由按 cwd 定位(真 sessionFileOf)', async () => {
  const [x, y] = [rid(), rid()];
  const file = sessionFile('readonly', [promptRow(x, 'x')]);
  const digest = () => fs.readdirSync(SESSIONS).sort().map((n) => `${n}:${crypto.createHash('sha256').update(fs.readFileSync(path.join(SESSIONS, n))).digest('hex')}:${fs.statSync(path.join(SESSIONS, n)).mtimeMs}`).join('|');
  const before = digest();
  const r = await call(handlers(new Map(), { sessionFileOf: async () => file }).status, { sessionId: 's1', cwd: '/w', since: 0, uuids: [x, y] });
  assert.deepEqual(r.body.items.map((i) => i.verdict), ['processed', 'absent']);
  assert.equal(digest(), before);
  assert.equal(anchor.isMessageWithdrawn(y), false, '核对不登记撤回');
  // 挂在 chat.js 上的那份:会话文件 = ~/.claude/projects/<按命令行规则的目录名>/<sid>.jsonl(HOME 已指向临时目录)
  const ws = fs.mkdtempSync(path.join(root, 'ws-'));
  const proj = path.join(root, '.claude', 'projects', ws.replace(/[^A-Za-z0-9]/g, '-'));
  fs.mkdirSync(proj, { recursive: true });
  const sid = `sid-${rid().slice(0, 8)}`; const z = rid();
  fs.writeFileSync(path.join(proj, `${sid}.jsonl`), line(promptRow(z, 'z', { sessionId: sid })) + '\n');
  const layer = chat.default.stack.find((l) => l.route?.path === '/chat/queue/status');
  const res = { statusCode: 200, headersSent: false, status(c) { this.statusCode = c; return this; }, json(p) { this.payload = p; this.headersSent = true; return this; } };
  await layer.route.stack[0].handle({ body: { sessionId: sid, cwd: ws, since: 0, uuids: [z] } }, res, () => {});
  assert.deepEqual(res.payload.items, [{ uuid: z, verdict: 'processed' }]);
});

console.log('[第二批第 17 条:旧版命令行不交付]');
await check('能力表不含 msg_lifecycle_v1(含没收到能力表)→ 交付 409 native-queue-unsupported 带 pid,不记账本、不推入;排在「没有在跑的回合」之后;⚡ 与 steer 不看能力表', async () => {
  const unsupported = (pid) => ({ ok: false, code: 'native-queue-unsupported', error: '当前命令行版本不支持排队交付，消息留在本地排队', pid });
  for (const caps of [undefined, null, [], ['interrupt_cancel_queued_v1'], 'msg_lifecycle_v1']) {
    const slot = makeSlot('s1', { cliCapabilities: caps });
    const u = rid();
    same(await call(handlers(new Map([['p7', slot]])).queue, { sessionId: 's1', uuid: u, content: '甲' }), 409, unsupported('p7'), `caps=${JSON.stringify(caps)}`);
    assert.equal(slot.pushed.length, 0, '命令行没收到');
    assert.equal(lg.handoffStateOf(u).known, false, '没记账本');
  }
  same(await call(handlers(new Map([['p8', makeSlot('s1', { cliCapabilities: [], idle: true })]])).queue, { sessionId: 's1', uuid: rid(), content: '乙' }), 409, E.NOACTIVE, '没有在跑的回合时仍是 no-active-turn');
  const internalOld = makeSlot('s1', { cliCapabilities: [], internalTurn: true });
  same(await call(handlers(new Map([['p6', internalOld]])).queue, { sessionId: 's1', uuid: rid(), content: '戊' }), 409, unsupported('p6'), '排在跨会话自动回合那一步之前');
  const old = makeSlot('s1', { cliCapabilities: [] });
  const procs = new Map([['p9', old]]);
  assert.equal(chat.pushToBusySlot(procs, { sessionId: 's1', uuid: rid(), content: '丙' }).status, 200, '不带 priority 的推入不看能力表');
  assert.equal(chat.acceptSteer(procs, { sessionId: 's1', uuid: rid(), content: '丁' }).status, 200, 'steer 不看能力表');
  assert.equal(old.pushed.length, 2);
  const ok = makeSlot('s1');
  assert.equal((await call(handlers(new Map([['p5', ok]])).queue, { sessionId: 's1', uuid: rid(), content: '己' })).status, 200, '能力表含 msg_lifecycle_v1 照常交付');
});

console.log('[第三批第 27 条:init 还没到时不判旧版]');
const UNSUPPORTED27 = (pid) => ({ ok: false, code: 'native-queue-unsupported', error: '当前命令行版本不支持排队交付，消息留在本地排队', pid });
await check('进程还没输出 system/init → 交付照常推入(带 later)并记账本、回 200;init 已到且能力表不含 msg_lifecycle_v1 → 409 native-queue-unsupported', async () => {
  const slot = makeSlot('s1', { cliInitSeen: false, cliCapabilities: undefined });
  const u = rid();
  same(await call(handlers(new Map([['p27', slot]])).queue, { sessionId: 's1', uuid: u, content: '甲' }), 200, { ok: true, accepted: true, pid: 'p27' }, 'init 之前照常交付');
  assert.deepEqual([slot.pushed.length, slot.pushed[0]?.uuid, slot.pushed[0]?.priority], [1, u, 'later'], '以 later 推入');
  assert.equal(lg.handoffStateOf(u).known, true, '记了账本');
  for (const caps of [[], ['interrupt_cancel_queued_v1']]) {
    const old = makeSlot('s1', { cliInitSeen: true, cliCapabilities: caps });
    const v = rid();
    same(await call(handlers(new Map([['p28', old]])).queue, { sessionId: 's1', uuid: v, content: '乙' }), 409, UNSUPPORTED27('p28'), `init 已到 caps=${JSON.stringify(caps)}`);
    assert.deepEqual([old.pushed.length, lg.handoffStateOf(v).known], [0, false], '不推入、不记账本');
  }
});
await check('init 之前收下的 later 编号在 init 表明不含 msg_lifecycle_v1 之后:不算 busyBy backend、不挡新回合(sessionHasQueuedWork)、核对按会话文件判;撤回类读取照旧看得到;默认优先级的编号照旧算', async () => {
  const pre = rid();
  const file = sessionFile('pre27', [promptRow(pre, '甲')], 60_000);
  lg.registerSlot('p1', { sessionId: 's1' });
  lg.beginHandoff(pre, { sessionId: 's1', procId: 'p1', priority: 'later' });
  const procs = new Map([['p1', makeSlot('s1', { idle: true, cliPid: 4242, cliCapabilities: [] })]]);
  const q = async () => (await call(handlers(procs, { sessionFileOf: async () => file }).status, { sessionId: 's1', cwd: '/w', since: 0, uuids: [pre] })).body;
  let b = await q();
  assert.deepEqual([b.busyBy, b.items[0].verdict, chat.sessionHasQueuedWork(procs, 's1')], ['backend', 'queued', true], 'init 表明之前:照常算无终态编号');
  assert.equal(lg.markLaterWithoutLifecycle('p1'), 1, '标记这个进程已有的 later 编号');
  b = await q();
  assert.deepEqual([b.sessionQuiet, b.busyBy, b.items[0].verdict], [true, null, 'processed'], '不算 backend;核对按会话文件判');
  assert.equal(chat.sessionHasQueuedWork(procs, 's1'), false, 'POST /api/chat 不因它回 409 queued-turn-running');
  assert.deepEqual(lg.pendingHandoffs({ procId: 'p1' }), [pre], '不加排除选项的读取方(撤回、收尾保持)照旧看得到');
  const late = rid();
  lg.beginHandoff(late, { sessionId: 's1', procId: 'p1', priority: 'later' });
  assert.equal(chat.sessionHasQueuedWork(procs, 's1'), true, '标记之后才登记的 later 编号不受影响');
  lg.abortHandoff(late);
  lg.beginHandoff(rid(), { sessionId: 's1', procId: 'p1' });
  assert.equal((await q()).busyBy, 'backend', '同一进程默认优先级的无终态编号照旧算');
});

console.log('[第二批第 19 条:请求体上限]');
await check('交付、⚡ 并入与 steer 走聊天正文的 8MiB 解析器(路径不分大小写、末尾斜杠可有可无、不看查询串),超限回 413 request-too-large;撤回与核对不在内', async () => {
  const cq = await import('../../server/routes/chat-queue.js');
  for (const p of ['/api/chat/queue', '/api/chat/queue/promote', '/api/chat/steer', '/API/Chat/Queue', '/api/chat/queue/', '/api/chat/steer?x=1']) assert.equal(cq.isQueueBodyPath(p), true, p);
  for (const p of ['/api/chat', '/api/chat/queue/withdraw', '/api/chat/queue/status', '/api/chat/queues', '/api/chat/steer/x', '', undefined]) assert.equal(cq.isQueueBodyPath(p), false, String(p));
  const idx = fs.readFileSync(path.join(HERE, '..', '..', 'server', 'index.js'), 'utf8');
  assert.match(idx, /req\.method === 'POST' && \(isChatBodyPath\(req\.path\) \|\| isQueueBodyPath\(req\.path\)\)\) return chatJsonParser\(req, res, next\)/, '解析器按路径选 8MiB');
  assert.match(idx, /if \(isQueueBodyPath\(req\.originalUrl\) && \(err\?\.type === 'entity\.too\.large' \|\| err\?\.status === 413\)\) \{\s*return res\.status\(413\)\.json\(\{ ok: false, code: 'request-too-large', error: '消息内容过大' \}\);/, '超限应答');
  const express = (await import('express')).default;
  const app = express();
  app.use((req, res, next) => (req.method === 'POST' && cq.isQueueBodyPath(req.path) ? express.json({ limit: '8mb' })(req, res, next) : express.json({ limit: '25mb' })(req, res, next)));
  app.post('/api/chat/queue', (req, res) => res.json({ n: req.body.content.length }));
  app.use((err, req, res, next) => (cq.isQueueBodyPath(req.originalUrl) && err?.type === 'entity.too.large' ? res.status(413).json({ code: 'request-too-large' }) : next(err)));
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const post = (p, n) => fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ content: 'x'.repeat(n) }) }).then(async (r) => [r.status, await r.json()]);
    assert.deepEqual(await post('/api/chat/queue/', 9 * 1024 * 1024), [413, { code: 'request-too-large' }], '9MiB(末尾斜杠的写法)');
    assert.deepEqual(await post('/api/chat/queue', 7 * 1024 * 1024), [200, { n: 7 * 1024 * 1024 }], '7MiB 照常解析');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

await check('第三批第 29 条:POST /api/chat 的 8MiB 上限与超限应答对大小写不同、末尾带斜杠、带查询串的写法同样生效(与排队交付同一套路径判断)', async () => {
  const cq = await import('../../server/routes/chat-queue.js');
  for (const p of ['/api/chat', '/API/Chat', '/api/chat/', '/Api/CHAT//', '/api/chat?x=1']) assert.equal(cq.isChatBodyPath(p), true, p);
  for (const p of ['/api/chat/queue', '/api/chat/steer', '/api/chats', '/api/chat/x', '/api', '', undefined, null]) assert.equal(cq.isChatBodyPath(p), false, String(p));
  const idx = fs.readFileSync(path.join(HERE, '..', '..', 'server', 'index.js'), 'utf8');
  assert.doesNotMatch(idx, /req\.path === '\/api\/chat'/, '解析器不再用精确比较');
  assert.match(idx, /if \(isChatBodyPath\(req\.originalUrl\)\) \{\s*if \(err\?\.type === 'entity\.too\.large' \|\| err\?\.status === 413\) \{\s*return res\.status\(413\)\.json\(\{ ok: false, code: 'CHAT_TOO_LARGE'/, '超限应答按同一套路径判断');
  const express = (await import('express')).default;
  const app = express();
  app.use((req, res, next) => (req.method === 'POST' && (cq.isChatBodyPath(req.path) || cq.isQueueBodyPath(req.path)) ? express.json({ limit: '8mb' })(req, res, next) : express.json({ limit: '25mb' })(req, res, next)));
  app.post('/api/chat', (req, res) => res.json({ n: req.body.prompt.length }));
  app.use((err, req, res, next) => (cq.isChatBodyPath(req.originalUrl) && err?.type === 'entity.too.large' ? res.status(413).json({ code: 'CHAT_TOO_LARGE' }) : next(err)));
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const post = (p, n) => fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ prompt: 'x'.repeat(n) }) }).then(async (r) => [r.status, await r.json()]);
    assert.deepEqual(await post('/API/chat/', 7 * 1024 * 1024), [200, { n: 7 * 1024 * 1024 }], '这种写法进的是 POST /api/chat 的处理函数');
    assert.deepEqual(await post('/API/chat/', 9 * 1024 * 1024), [413, { code: 'CHAT_TOO_LARGE' }], '9MiB(大写加末尾斜杠)同样超限');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

console.log('[鉴权:与其他 /api 路由同一套]');
await check('四个新路由挂在 chat.js 的路由器上(index.js 里它在 authMiddleware 之后挂载);设了密码时外部请求 401,与 /api/chat/steer 相同', async () => {
  const paths = chat.default.stack.filter((l) => l.route?.methods?.post).map((l) => l.route.path);
  for (const p of ['/chat/queue', '/chat/queue/withdraw', '/chat/queue/promote', '/chat/queue/status', '/chat/steer']) assert.ok(paths.includes(p), `缺少 POST ${p}`);
  const idx = fs.readFileSync(path.join(HERE, '..', '..', 'server', 'index.js'), 'utf8');
  const authAt = idx.indexOf("app.use('/api', authMiddleware);");
  assert.ok(authAt > 0 && idx.indexOf("app.use('/api', chatRoutes);") > authAt, 'chat 路由器挂在鉴权之后');
  const express = (await import('express')).default;
  const auth = await import('../../server/services/auth.js');
  auth.setPassword('r223-unit-only');
  const app = express(); app.use(express.json()); app.use('/api', auth.authMiddleware); app.use('/api', chat.default);
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const post = (p, headers = {}) => fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: '{}' }).then(async (r) => [r.status, await r.json()]);
    for (const p of ['/api/chat/queue', '/api/chat/queue/withdraw', '/api/chat/queue/promote', '/api/chat/queue/status', '/api/chat/steer']) {
      assert.deepEqual(await post(p, { 'cf-connecting-ip': '203.0.113.9' }), [401, { error: 'unauthorized', authRequired: true }], `外部请求 ${p}`);
    }
    assert.deepEqual(await post('/api/chat/queue'), [400, E.INV_Q], '本机请求照常到达处理函数');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

fs.rmSync(root, { recursive: true, force: true }); // 只删本次 mkdtemp 建的临时目录
const failed = results.filter((ok) => !ok).length;
console.log(`\ncheck-r223-queue-routes: ${results.length - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
