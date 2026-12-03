// check-r223-ledger:server/services/handoff-ledger.js 的 r223 扩展(PLAN 2.1、接口 3.11):priority 字段与筛选、
// noteLifecycle 返回值、withdrawPendingOfSlot 两种撤回方式、sessionHandoffs。
// node tests/unit/check-r223-ledger.mjs
// 撤回函数与带 cancel_queued 的中断都用本文件里的替身,不起任何命令行进程;HOME 指向 mkdtemp 临时目录。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

const home = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'r223-ledger-'));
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
const EMPTY = { cancelled: [], started: [], unknown: [] };

console.log('[priority 字段与 pendingHandoffs 筛选]');
await check('beginHandoff 记下 priority(不带为 null);pendingHandoffs 按 priority 筛,不传不筛、传 null 只要不带的;与会话、进程筛选可叠加', () => {
  const sid = rid(); const other = rid();
  const [l1, n1, l2, lo, done] = [rid(), rid(), rid(), rid(), rid()];
  lg.registerSlot('p1', { sessionId: sid, cancel: () => true }); lg.registerSlot('p2', { sessionId: other, cancel: () => true });
  lg.beginHandoff(l1, { sessionId: sid, procId: 'p1', priority: 'later' });
  lg.beginHandoff(n1, { sessionId: sid, procId: 'p1' });
  lg.beginHandoff(l2, { sessionId: sid, procId: 'p1', priority: 'later' });
  lg.beginHandoff(lo, { sessionId: other, procId: 'p2', priority: 'later' });
  lg.beginHandoff(done, { sessionId: sid, procId: 'p1', priority: 'later' }); lg.noteLifecycle(life(done, 'started'));
  assert.deepEqual(lg.pendingHandoffs({ priority: 'later' }), [l1, l2, lo]);
  assert.deepEqual(lg.pendingHandoffs({ priority: null }), [n1]);
  assert.deepEqual(lg.pendingHandoffs({ procId: 'p1' }), [l1, n1, l2], '不传 priority 不筛;有终态的不算');
  assert.deepEqual(lg.pendingHandoffs({ sessionId: sid, priority: 'later' }), [l1, l2]);
  assert.deepEqual(lg.pendingHandoffs({ procId: 'p2', priority: 'later' }), [lo]);
  assert.deepEqual(lg.pendingHandoffs({ procId: 'p2', priority: null }), []);
  assert.deepEqual(lg.handoffStateOf(l1), { known: true, sessionId: sid, states: [], slotAlive: true, endedAt: null, endedByAbort: false }, 'handoffStateOf 的形态不变');
});
await check('priority 不是非空字符串时按不带记(null)', () => {
  const sid = rid(); const [a, b] = [rid(), rid()];
  lg.registerSlot(1, { sessionId: sid, cancel: () => true });
  lg.beginHandoff(a, { sessionId: sid, procId: 1, priority: '' }); lg.beginHandoff(b, { sessionId: sid, procId: 1, priority: 5 });
  assert.deepEqual(lg.pendingHandoffs({ priority: null }), [a, b]);
  assert.deepEqual(lg.sessionHandoffs(sid).map((r) => r.priority), [null, null]);
});

console.log('[noteLifecycle 返回值]');
await check('登记过的编号 → 返回更新后的记录(副本,含这次的状态);会话编号缺时用事件里的 session_id 补上', () => {
  const sid = rid(); const u = rid();
  lg.beginHandoff(u, { sessionId: null, procId: 9, priority: 'later' });
  const r1 = lg.noteLifecycle(life(u, 'queued', sid));
  assert.deepEqual(r1, { uuid: u, sessionId: sid, procId: '9', priority: 'later', states: ['queued'] });
  const r2 = lg.noteLifecycle(life(u, 'started'));
  assert.deepEqual(r2, { uuid: u, sessionId: sid, procId: '9', priority: 'later', states: ['queued', 'started'] });
  r2.states.push('completed'); r2.sessionId = 'x';
  assert.deepEqual(lg.handoffStateOf(u).states, ['queued', 'started'], '改返回值不影响账本'); assert.equal(lg.handoffStateOf(u).sessionId, sid);
  assert.deepEqual(r1.states, ['queued'], '先前的返回值不随后来的状态变');
});
await check('会话编号来自进程登记时,返回值里的 sessionId 是进程的会话', () => {
  const sid = rid(); const u = rid();
  lg.registerSlot('s', { sessionId: sid, cancel: () => true });
  lg.beginHandoff(u, { procId: 's' });
  assert.equal(lg.noteLifecycle(life(u, 'queued')).sessionId, sid);
});
await check('没登记过、已撤销、已过期的编号,以及不是生命周期的消息 → null,不记', () => {
  const u = rid(); const gone = rid(); const old = rid();
  assert.equal(lg.noteLifecycle(life(rid(), 'started')), null);
  assert.equal(lg.noteLifecycle(null), null); assert.equal(lg.noteLifecycle(undefined), null);
  lg.beginHandoff(u, { sessionId: 's', procId: 1 });
  assert.equal(lg.noteLifecycle({ type: 'result', command_uuid: u, state: 'started' }), null);
  assert.equal(lg.noteLifecycle({ type: 'command_lifecycle', command_uuid: u }), null, '没有 state');
  assert.deepEqual(lg.handoffStateOf(u).states, []);
  lg.beginHandoff(gone, { sessionId: 's', procId: 1 }); lg.abortHandoff(gone);
  assert.equal(lg.noteLifecycle(life(gone, 'queued')), null);
  const keep = Date.now; let now = 5_000_000; Date.now = () => now;
  try {
    lg.beginHandoff(old, { sessionId: 's', procId: 1 });
    now += 24 * 60 * 60 * 1000;
    assert.equal(lg.noteLifecycle(life(old, 'started')), null);
  } finally { Date.now = keep; }
});

console.log('[withdrawPendingOfSlot:逐条撤回(useInterrupt:false)]');
await check('没有无终态编号 → 立即三个空数组,撤回函数与中断都不调', async () => {
  let calls = 0;
  lg.registerSlot('e', { sessionId: 's', cancel: () => { calls += 1; return true; }, interruptCancelQueued: () => { calls += 1; return {}; } });
  const done = rid(); lg.beginHandoff(done, { sessionId: 's', procId: 'e' }); lg.noteLifecycle(life(done, 'started'));
  lg.noteLifecycle(life(done, 'completed'));
  assert.deepEqual(await lg.withdrawPendingOfSlot('e', { useInterrupt: true }), EMPTY);
  assert.deepEqual(await lg.withdrawPendingOfSlot('never'), EMPTY);
  assert.equal(calls, 0);
});
await check('只撤这个进程无终态的编号(不论优先级),并行等终态;返回 true / 后来 cancelled → 撤回成功并登记撤回;后来 started → 已开始;都没来 → 未确认', async () => {
  const sid = rid(); const [t, fc, fs1, nothing, other, done] = [rid(), rid(), rid(), rid(), rid(), rid()];
  const seen = [];
  lg.registerSlot('a', { sessionId: sid, cancel: (u) => { seen.push(u); return Promise.resolve(u === t); }, interruptCancelQueued: () => { throw new Error('不该调'); } });
  lg.registerSlot('b', { sessionId: sid, cancel: (u) => { seen.push(u); return true; } });
  lg.beginHandoff(t, { sessionId: sid, procId: 'a', priority: 'later' }); lg.beginHandoff(fc, { sessionId: sid, procId: 'a' });
  lg.beginHandoff(fs1, { sessionId: sid, procId: 'a', priority: 'later' }); lg.beginHandoff(nothing, { sessionId: sid, procId: 'a', priority: 'later' });
  lg.beginHandoff(other, { sessionId: sid, procId: 'b', priority: 'later' });
  lg.beginHandoff(done, { sessionId: sid, procId: 'a', priority: 'later' }); lg.noteLifecycle(life(done, 'cancelled'));
  later(40, () => lg.noteLifecycle(life(fc, 'cancelled'))); later(40, () => lg.noteLifecycle(life(fs1, 'started')));
  const t0 = Date.now();
  const r = await lg.withdrawPendingOfSlot('a', { useInterrupt: false, waitMs: 300 });
  const took = Date.now() - t0;
  assert.deepEqual(r, { cancelled: [t, fc], started: [fs1], unknown: [nothing] });
  assert.deepEqual(seen.sort(), [t, fc, fs1, nothing].sort(), '别的进程的、已有终态的不调');
  assert.ok(took >= 280 && took < 900, `并行等待约 300ms(实际 ${took}ms)`);
  assert.equal(anchor.isMessageWithdrawn(t), true); assert.equal(anchor.isMessageWithdrawn(fc), true);
  assert.equal(anchor.isMessageWithdrawn(fs1), false); assert.equal(anchor.isMessageWithdrawn(nothing), false);
  assert.deepEqual(lg.pendingHandoffs({ procId: 'b' }), [other], '别的进程的编号不动');
});
await check('默认整体最多 1500ms;进程号数字与字符串同一个;撤回调用抛错 → 未确认', async () => {
  const [hang, th] = [rid(), rid()];
  lg.registerSlot(7, { sessionId: 's', cancel: (u) => (u === th ? (() => { throw new Error('x'); })() : new Promise(() => {})) });
  lg.beginHandoff(hang, { sessionId: 's', procId: 7 }); lg.beginHandoff(th, { sessionId: 's', procId: '7' });
  const t0 = Date.now();
  assert.deepEqual(await lg.withdrawPendingOfSlot('7'), { cancelled: [], started: [], unknown: [hang, th] });
  const took = Date.now() - t0; assert.ok(took >= 1450 && took < 2500, `默认 1500ms(实际 ${took}ms)`);
});

console.log('[withdrawPendingOfSlot:带 cancel_queued 的中断(useInterrupt:true)]');
await check('发一次中断;回执 cancelled 列出的算撤回成功、不再逐条撤回;回执 still_queued 里的逐条撤回;后来 started 的归已开始', async () => {
  const sid = rid(); const [c1, c2, sq, st] = [rid(), rid(), rid(), rid()];
  let interrupts = 0; const cancelled = [];
  lg.registerSlot('i', {
    sessionId: sid,
    cancel: (u) => { cancelled.push(u); return u === sq; },
    interruptCancelQueued: () => { interrupts += 1; later(5, () => lg.noteLifecycle(life(st, 'started'))); return Promise.resolve({ still_queued: [sq, st], cancelled: [c1, c2] }); },
  });
  for (const u of [c1, c2, sq, st]) lg.beginHandoff(u, { sessionId: sid, procId: 'i', priority: 'later' });
  const r = await lg.withdrawPendingOfSlot('i', { useInterrupt: true, waitMs: 400 });
  assert.equal(interrupts, 1);
  assert.deepEqual(r, { cancelled: [c1, c2, sq], started: [st], unknown: [] });
  assert.ok(!cancelled.includes(c1) && !cancelled.includes(c2), '回执已取消的不逐条撤回');
  assert.ok(cancelled.includes(sq), '还排着的逐条撤回');
  for (const u of [c1, c2, sq]) assert.equal(anchor.isMessageWithdrawn(u), true);
  assert.equal(anchor.isMessageWithdrawn(st), false);
  assert.equal(lg.handoffVerdictOf(c1), 'cancelled', '回执里的编号在账本里也判为撤回成功');
});
await check('回执先到、生命周期 cancelled 后到:结论一样;回执里不属于这个进程的编号不受影响', async () => {
  const sid = rid(); const [a, b, foreign] = [rid(), rid(), rid()];
  lg.registerSlot('j', { sessionId: sid, cancel: () => false, interruptCancelQueued: () => { later(10, () => { lg.noteLifecycle(life(a, 'cancelled')); lg.noteLifecycle(life(b, 'cancelled')); }); return Promise.resolve({ still_queued: [], cancelled: [a, b, foreign] }); } });
  lg.registerSlot('k', { sessionId: sid, cancel: () => false });
  lg.beginHandoff(a, { sessionId: sid, procId: 'j', priority: 'later' }); lg.beginHandoff(b, { sessionId: sid, procId: 'j', priority: 'later' });
  lg.beginHandoff(foreign, { sessionId: sid, procId: 'k', priority: 'later' });
  assert.deepEqual(await lg.withdrawPendingOfSlot('j', { useInterrupt: true }), { cancelled: [a, b], started: [], unknown: [] });
  assert.equal(lg.handoffVerdictOf(foreign), null); assert.equal(anchor.isMessageWithdrawn(foreign), false);
});
await check('中断同步抛错、被拒、没登记 → 改为逐条撤回', async () => {
  for (const mode of ['throw', 'reject', 'missing']) {
    lg.__resetHandoffLedger(); anchor.__resetMessageWithdrawals();
    const sid = rid(); const [u1, u2] = [rid(), rid()]; const seen = [];
    const interruptCancelQueued = mode === 'throw' ? () => { throw new Error('no request'); }
      : mode === 'reject' ? () => Promise.reject(new Error('denied')) : undefined;
    lg.registerSlot('m', { sessionId: sid, cancel: (u) => { seen.push(u); return true; }, interruptCancelQueued });
    lg.beginHandoff(u1, { sessionId: sid, procId: 'm', priority: 'later' }); lg.beginHandoff(u2, { sessionId: sid, procId: 'm' });
    assert.deepEqual(await lg.withdrawPendingOfSlot('m', { useInterrupt: true, waitMs: 300 }), { cancelled: [u1, u2], started: [], unknown: [] }, mode);
    assert.deepEqual(seen, [u1, u2], `${mode}:逐条撤回`);
  }
});
await check('中断迟迟不回执 → 到点(整体 waitMs)按当时的状态归类,不超时太多;期间来了生命周期的照样认', async () => {
  const sid = rid(); const [u1, u2, u3] = [rid(), rid(), rid()];
  lg.registerSlot('h', { sessionId: sid, cancel: () => new Promise(() => {}), interruptCancelQueued: () => new Promise(() => {}) });
  for (const u of [u1, u2, u3]) lg.beginHandoff(u, { sessionId: sid, procId: 'h', priority: 'later' });
  later(30, () => { lg.noteLifecycle(life(u1, 'cancelled')); lg.noteLifecycle(life(u2, 'started')); });
  const t0 = Date.now();
  const r = await lg.withdrawPendingOfSlot('h', { useInterrupt: true, waitMs: 300 });
  const took = Date.now() - t0;
  assert.deepEqual(r, { cancelled: [u1], started: [u2], unknown: [u3] });
  assert.ok(took >= 280 && took < 900, `整体约 300ms(实际 ${took}ms)`);
});

console.log('[sessionHandoffs]');
await check('按登记先后列出这个会话的全部编号(含已有终态的),只给 uuid / states / slotAlive / priority', () => {
  const sid = rid(); const other = rid(); const [a, b, c, d, x] = [rid(), rid(), rid(), rid(), rid()];
  lg.registerSlot('p', { sessionId: sid, cancel: () => true }); lg.registerSlot('q', { sessionId: null, cancel: () => true });
  lg.beginHandoff(a, { sessionId: sid, procId: 'p', priority: 'later' });
  lg.beginHandoff(x, { sessionId: other, procId: 'p', priority: 'later' });
  lg.beginHandoff(b, { sessionId: sid, procId: 'p' });
  lg.beginHandoff(c, { sessionId: null, procId: 'q', priority: 'later' });
  lg.beginHandoff(d, { sessionId: sid, procId: 'gone', priority: 'later' });
  lg.noteLifecycle(life(a, 'queued')); lg.noteLifecycle(life(a, 'started')); lg.noteLifecycle(life(a, 'completed'));
  lg.noteLifecycle(life(b, 'queued')); lg.noteLifecycle(life(b, 'cancelled'));
  assert.deepEqual(lg.sessionHandoffs(sid), [
    { uuid: a, states: ['queued', 'started', 'completed'], slotAlive: true, priority: 'later' },
    { uuid: b, states: ['queued', 'cancelled'], slotAlive: true, priority: null },
    { uuid: d, states: [], slotAlive: false, priority: 'later' },
  ]);
  lg.registerSlot('q', { sessionId: sid });
  assert.deepEqual(lg.sessionHandoffs(sid).map((r) => r.uuid), [a, b, c, d], '进程后来拿到会话编号,它的记录归到这个会话');
  lg.noteSlotEnded('p', { aborted: false });
  assert.deepEqual(lg.sessionHandoffs(sid).map((r) => r.slotAlive), [false, false, true, false], '消息泵结束 → slotAlive:false');
  assert.deepEqual(lg.sessionHandoffs(other).map((r) => r.uuid), [x]);
  for (const bad of [undefined, null, '', 42]) assert.deepEqual(lg.sessionHandoffs(bad), []);
  const out = lg.sessionHandoffs(sid); out[0].states.push('x');
  assert.deepEqual(lg.sessionHandoffs(sid)[0].states, ['queued', 'started', 'completed'], '返回副本');
});
await check('撤销、过期的不列出', () => {
  const sid = rid(); const [a, b] = [rid(), rid()];
  const keep = Date.now; let now = 9_000_000; Date.now = () => now;
  try {
    lg.beginHandoff(a, { sessionId: sid, procId: 1 }); lg.beginHandoff(b, { sessionId: sid, procId: 1 }); lg.abortHandoff(b);
    assert.deepEqual(lg.sessionHandoffs(sid).map((r) => r.uuid), [a]);
    now += 24 * 60 * 60 * 1000;
    assert.deepEqual(lg.sessionHandoffs(sid), []);
  } finally { Date.now = keep; }
});

fs.rmSync(home, { recursive: true, force: true }); // 只删本次 mkdtemp 建的临时目录
const failed = results.filter((ok) => !ok).length;
console.log(`\ncheck-r223-ledger: ${results.length - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
