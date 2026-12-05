// check-r217-handoff:server/services/handoff-ledger.js 白盒单测 + routes/chat.js 三处推入点的源码守卫(r217 S3;接口 3.0.2、3.7)。
// node tests/unit/check-r217-handoff.mjs
// 撤回函数用本文件里的替身(按需返回 true / false / 抛错 / 永不应答),不起任何命令行进程;HOME 指向 mkdtemp 临时目录。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'r217-handoff-'));
process.env.HOME = home; process.env.USERPROFILE = home; process.env.CGUI_DISABLE_FILE_WATCHER = '1';
for (const k of Object.keys(process.env)) if (k.startsWith('ANTHROPIC_')) delete process.env[k];
const lg = await import('../../server/services/handoff-ledger.js');
const anchor = await import('../../server/utils/message-anchor.js');

const results = [];
async function check(name, fn) {
  lg.__resetHandoffLedger(); anchor.__resetMessageWithdrawals();
  try { await fn(); results.push(true); console.log(`  ok  ${name}`); }
  catch (e) { results.push(false); console.log(`  FAIL ${name}\n       ${String(e?.stack || e).split('\n').slice(0, 4).join('\n       ')}`); }
}
const rid = () => crypto.randomUUID();
const life = (uuid, state, sid) => ({ type: 'command_lifecycle', command_uuid: uuid, state, uuid: rid(), ...(sid ? { session_id: sid } : {}) });
const later = (ms, fn) => setTimeout(fn, ms);

console.log('[账本记录与生命周期]');
await check('beginHandoff:已登记撤回 → false、不记;否则记下;abortHandoff 撤销;不认识的编号 known:false', () => {
  const sid = rid(); const w = rid(); const u = rid();
  anchor.markMessageWithdrawn(w);
  assert.equal(lg.beginHandoff(w, { sessionId: sid, procId: 1 }), false);
  assert.equal(lg.handoffStateOf(w).known, false);
  assert.equal(lg.beginHandoff(u, { sessionId: sid, procId: 1 }), true);
  assert.deepEqual(lg.handoffStateOf(u), { known: true, sessionId: sid, states: [], slotAlive: false, endedAt: null, endedByAbort: false });
  lg.abortHandoff(u);
  assert.deepEqual(lg.handoffStateOf(u), { known: false, sessionId: null, states: [], slotAlive: false, endedAt: null, endedByAbort: false });
});
await check('noteLifecycle 按顺序追加、只认本账本的编号与 command_lifecycle;会话编号缺时用事件里的 session_id 补上', () => {
  const sid = rid(); const u = rid();
  lg.beginHandoff(u, { sessionId: null, procId: 'p1' });
  lg.noteLifecycle(life(u, 'queued', sid)); lg.noteLifecycle(life(rid(), 'started')); lg.noteLifecycle({ type: 'result', command_uuid: u, state: 'x' });
  lg.noteLifecycle(life(u, 'started')); lg.noteLifecycle(null);
  assert.deepEqual(lg.handoffStateOf(u).states, ['queued', 'started']); assert.equal(lg.handoffStateOf(u).sessionId, sid);
});
await check('registerSlot / noteSlotEnded / unregisterSlot:进程活着才算 slotAlive;结束时刻与是否中止记进本进程的记录;进程号数字与字符串同一个', () => {
  const sid = rid(); const a = rid(); const b = rid();
  lg.beginHandoff(a, { sessionId: null, procId: 7 }); lg.beginHandoff(b, { sessionId: sid, procId: 8 });
  lg.registerSlot(7, { sessionId: null, cancel: () => true }); lg.registerSlot('8', { sessionId: sid, cancel: () => true });
  assert.equal(lg.handoffStateOf(a).slotAlive, true); assert.equal(lg.handoffStateOf(a).sessionId, null);
  lg.registerSlot('7', { sessionId: sid });
  assert.equal(lg.handoffStateOf(a).sessionId, sid, '后补的会话编号归到记录上');
  lg.noteSlotEnded(7, { aborted: true, at: 12345 });
  assert.deepEqual(lg.handoffStateOf(a), { known: true, sessionId: sid, states: [], slotAlive: false, endedAt: 12345, endedByAbort: true });
  assert.equal(lg.handoffStateOf(b).slotAlive, true); assert.equal(lg.handoffStateOf(b).endedAt, null);
  lg.unregisterSlot(8);
  assert.equal(lg.handoffStateOf(b).slotAlive, false); assert.equal(lg.handoffStateOf(b).sessionId, sid);
});
await check('上限 2000 条(最早的先出)、24 小时过期', () => {
  const keep = Date.now; let now = 1_000_000;
  Date.now = () => now;
  try {
    const first = rid(); lg.beginHandoff(first, { sessionId: 's', procId: 1 });
    for (let i = 0; i < 2000; i++) lg.beginHandoff(rid(), { sessionId: 's', procId: 1 });
    assert.equal(lg.__handoffCount(), 2000); assert.equal(lg.handoffStateOf(first).known, false);
    lg.__resetHandoffLedger();
    const u = rid(); lg.beginHandoff(u, { sessionId: 's', procId: 1 });
    now += 24 * 60 * 60 * 1000 - 1; assert.equal(lg.handoffStateOf(u).known, true);
    now += 1; assert.equal(lg.handoffStateOf(u).known, false);
  } finally { Date.now = keep; }
});

console.log('[withdrawUuids:撤回与等终态]');
await check('账本里没有 → 在同一段同步代码里登记撤回(调用一返回就已登记),归 beforeHandoff;已判出终态的直接归类、不调撤回', async () => {
  const sid = rid(); const none = rid(); const c = rid(); const s = rid(); const late = rid();
  let calls = 0;
  lg.registerSlot(1, { sessionId: sid, cancel: () => { calls += 1; return false; } });
  for (const u of [c, s, late]) lg.beginHandoff(u, { sessionId: sid, procId: 1 });
  lg.noteLifecycle(life(c, 'queued')); lg.noteLifecycle(life(c, 'cancelled'));
  lg.noteLifecycle(life(s, 'started')); lg.noteLifecycle(life(late, 'started')); lg.noteLifecycle(life(late, 'cancelled'));
  const p = lg.withdrawUuids(sid, [none, c, s, late, none]);
  assert.equal(anchor.isMessageWithdrawn(none), true, '同步登记');
  const r = await p;
  assert.deepEqual(r, { beforeHandoff: [none], cancelled: [c], started: [s, late], unknown: [] });
  assert.equal(calls, 0); assert.equal(anchor.isMessageWithdrawn(c), true); assert.equal(anchor.isMessageWithdrawn(s), false);
});
await check('无终态、进程活着:返回 true → 撤回成功;返回 false 后来了 cancelled → 撤回成功;后来了 started → 已开始;都没来 → 未确认', async () => {
  const sid = rid(); const [t, fc, fs1, nothing] = [rid(), rid(), rid(), rid()];
  const seen = [];
  lg.registerSlot('x', { sessionId: sid, cancel: (u) => { seen.push(u); return Promise.resolve(u === t); } });
  for (const u of [t, fc, fs1, nothing]) lg.beginHandoff(u, { sessionId: sid, procId: 'x' });
  later(40, () => lg.noteLifecycle(life(fc, 'cancelled')));
  later(40, () => lg.noteLifecycle(life(fs1, 'started')));
  const t0 = Date.now();
  const r = await lg.withdrawUuids(sid, [t, fc, fs1, nothing], { waitMs: 300 });
  const took = Date.now() - t0;
  assert.deepEqual(r, { beforeHandoff: [], cancelled: [t, fc], started: [fs1], unknown: [nothing] });
  assert.deepEqual(seen.sort(), [t, fc, fs1, nothing].sort());
  assert.ok(took >= 280 && took < 900, `并行等待,约 300ms(实际 ${took}ms)`);
  assert.equal(anchor.isMessageWithdrawn(t), true); assert.equal(anchor.isMessageWithdrawn(fc), true); assert.equal(anchor.isMessageWithdrawn(nothing), false);
});
await check('撤回调用抛错 → 立即未确认;调用永不应答 → 到点未确认(默认 1500ms);进程中途结束 → 立即收尾', async () => {
  const sid = rid(); const [th, hang, end] = [rid(), rid(), rid()];
  lg.registerSlot('a', { sessionId: sid, cancel: () => { throw new Error('no method'); } });
  lg.registerSlot('b', { sessionId: sid, cancel: () => new Promise(() => {}) });
  lg.beginHandoff(th, { sessionId: sid, procId: 'a' }); lg.beginHandoff(hang, { sessionId: sid, procId: 'b' });
  let t0 = Date.now();
  assert.deepEqual(await lg.withdrawUuids(sid, [th], { waitMs: 5000 }), { beforeHandoff: [], cancelled: [], started: [], unknown: [th] });
  assert.ok(Date.now() - t0 < 500);
  t0 = Date.now();
  assert.deepEqual(await lg.withdrawUuids(sid, [hang]), { beforeHandoff: [], cancelled: [], started: [], unknown: [hang] });
  const took = Date.now() - t0; assert.ok(took >= 1450 && took < 2500, `默认等 1500ms(实际 ${took}ms)`);
  lg.registerSlot('c', { sessionId: sid, cancel: () => false }); lg.beginHandoff(end, { sessionId: sid, procId: 'c' });
  later(30, () => lg.noteSlotEnded('c', { aborted: false }));
  t0 = Date.now();
  assert.deepEqual((await lg.withdrawUuids(sid, [end], { waitMs: 5000 })).unknown, [end]);
  assert.ok(Date.now() - t0 < 1000);
});
await check('别的会话的编号、进程已结束或没登记撤回函数的 → 未确认,不调撤回', async () => {
  const sid = rid(); const other = rid(); const [o, e, n] = [rid(), rid(), rid()];
  let calls = 0;
  lg.registerSlot('o', { sessionId: other, cancel: () => { calls += 1; return true; } });
  lg.registerSlot('e', { sessionId: sid, cancel: () => { calls += 1; return true; } });
  lg.beginHandoff(o, { sessionId: other, procId: 'o' }); lg.beginHandoff(e, { sessionId: sid, procId: 'e' }); lg.beginHandoff(n, { sessionId: sid, procId: 'never-registered' });
  lg.noteSlotEnded('e', { aborted: false });
  assert.deepEqual(await lg.withdrawUuids(sid, [o, e, n], { waitMs: 50 }), { beforeHandoff: [], cancelled: [], started: [], unknown: [o, e, n] });
  assert.equal(calls, 0); assert.equal(anchor.isMessageWithdrawn(o), false);
});

console.log('[routes/chat.js 接线]');
const chat = await import('../../server/routes/chat.js');
await check('acceptSteer:已撤回的编号 → 409 CHAT_MESSAGE_WITHDRAWN、不推入;正常推入时记进账本(进程号 = 槽的键);输入队列已关 → 撤销账本记录', () => {
  const sid = rid(); const pushed = [];
  const slot = { sessionId: sid, idle: false, closing: false, pumpEnded: false, exitCode: null, steerReceipts: new Map(), input: { push: (m) => { pushed.push(m.uuid); return true; } } };
  const procs = new Map([[42, slot]]);
  const w = rid(); anchor.markMessageWithdrawn(w);
  assert.deepEqual(chat.acceptSteer(procs, { sessionId: sid, uuid: w, content: 'x' }), { status: 409, body: anchor.messageWithdrawnBody() });
  assert.deepEqual(pushed, []); assert.equal(lg.handoffStateOf(w).known, false);
  const u = rid();
  assert.equal(chat.acceptSteer(procs, { sessionId: sid, uuid: u, content: 'y' }).status, 200);
  assert.deepEqual(pushed, [u]); assert.equal(lg.handoffStateOf(u).known, true); assert.equal(lg.handoffStateOf(u).sessionId, sid);
  const v = rid(); slot.input.push = () => false;
  assert.equal(chat.acceptSteer(procs, { sessionId: sid, uuid: v, content: 'z' }).status, 409);
  assert.equal(lg.handoffStateOf(v).known, false);
  const x = rid(); slot.input.push = () => { throw new Error('boom'); };
  assert.equal(chat.acceptSteer(procs, { sessionId: sid, uuid: x, content: 'z' }).status, 500);
  assert.equal(lg.handoffStateOf(x).known, false);
});
await check('源码守卫:三处推入点「查撤回登记 → beginHandoff → 推入」依次出现、之间没有 await,推入抛错撤销;泵与进程登记接线齐全', () => {
  const src = fs.readFileSync(path.join(HERE, '..', '..', 'server', 'routes', 'chat.js'), 'utf8');
  const code = (s) => s.replace(/\/\/.*$/gm, '');
  const seq = (from, marks) => {
    const at = []; let i = src.indexOf(from);
    assert.ok(i > 0, `找不到 ${from}`);
    for (const m of marks) { i = src.indexOf(m, i); assert.ok(i > 0, `${from} 之后找不到 ${m}`); at.push(i); }
    return at;
  };
  const CHECK = 'if (messageUuid && isMessageWithdrawn(messageUuid))';
  const pushPoints = [
    ['const reuseRecheck = runEntryRecheck(entry);', [CHECK, 'beginHandoff(messageUuid, { sessionId, procId: alivePid });', 's.input.push(userTurnMessage(turnContent, messageUuid));', 'abortHandoff(messageUuid);']],
    ['const recheckOut = runEntryRecheck(entry);', [`${CHECK} return rejectWithdrawn();`, 'beginHandoff(messageUuid, { sessionId: sessionId || null, procId });', '  input.push(userTurnMessage(turnContent, messageUuid));', 'abortHandoff(messageUuid);']],
    // r223:并入(acceptSteer)的推入抽成 pushToBusySlot(排队交付、⚡ 并入共用),账本记录多带 priority(方案 2.1、接口 3.11)。
    ['export function pushToBusySlot(', ['if (isMessageWithdrawn(request.uuid)) return { status: 409, body: messageWithdrawnBody() };', 'beginHandoff(request.uuid, { sessionId: request.sessionId, procId: hit.pid, priority });', 'hit.slot.input.push(msg)', 'abortHandoff(request.uuid);']],
  ];
  for (const [from, marks] of pushPoints) {
    const [iCheck, iBegin, iPush, iAbort] = seq(from, marks);
    assert.equal(code(src.slice(iCheck, iPush)).indexOf('await'), -1, `${from}:查登记到推入之间不能有 await`);
    assert.ok(iBegin < iPush && iAbort - iPush < 400, `${from}:beginHandoff 紧挨推入之前、abortHandoff 在推入失败分支里`);
  }
  assert.equal((src.match(/beginHandoff\(/g) || []).length, 3, '只有三处推入点登记账本');
  const [iSet, iReg] = seq('activeProcesses.set(procId, slot);', ['activeProcesses.set(procId, slot);', 'registerLedgerSlot(procId, slot);']);
  assert.ok(iReg - iSet < 80, '槽登记后紧接着登记撤回函数');
  // r225 第 21 条:启动命令行收进 startQuery()(带 onFailure 时首条消息等握手再交、被拒可重起一次),锚点跟着改;守的接线不变。
  seq('q = startQuery();', ['} catch (err) {', 'abortHandoff(messageUuid);', 'unregisterSlot(procId);', 'return res.status(500)']);
  // r223:泵要用 noteLifecycle 的返回推 queue-lifecycle(接口 3.6),写法改成取返回值。
  seq('for await (const m of queryWithOnFailureRetry()) {', ["const lifecycle = m.type === 'command_lifecycle' ? noteLifecycle(m) : null;", 'slot.sessionId = m.session_id;', 'registerLedgerSlot(procId, slot);']);
  seq('if (lastResultLine) maybeBroadcastTurnComplete(slot, lastResultLine);', ['noteSlotEnded(procId, { aborted: abort.signal.aborted, at: Date.now() });', 'unregisterSlot(procId);', 'finishSlot(slot, procId);']);
});

fs.rmSync(home, { recursive: true, force: true }); // 只删本次 mkdtemp 建的临时目录
const failed = results.filter((ok) => !ok).length;
console.log(`\ncheck-r217-handoff: ${results.length - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
