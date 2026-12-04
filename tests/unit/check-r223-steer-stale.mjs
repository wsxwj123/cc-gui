// check-r223-steer-stale:/api/chat/steer(acceptSteer)遇到账本里已有的编号(r223 小修,接口 3.12「steer 的应答与改动前相同」)。
// node tests/unit/check-r223-steer-stale.mjs
// 旧记录没有开始也没被撤回、收下它的进程已结束 → 撤掉旧记录、照改动前再推一次;其余重号(进程还活着、已开始、已撤回)维持上一批的
// 409 queue-id-conflict;已登记撤回、没有在跑的回合时与改动前一样不动账本。pushToBusySlot 本身(排队交付与 ⚡ 并入共用)的重号判定不变。
// 直接调真函数(假进程表 + 真交付账本),不起服务、不起命令行;HOME 指向 realpath(tmpdir) 下自建的临时目录,结束时只删它。
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

const TMP = realpathSync(mkdtempSync(join(tmpdir(), 'r223-steer-stale-')));
process.env.HOME = TMP; process.env.USERPROFILE = TMP;
const chat = await import('../../server/routes/chat.js');
const lg = await import('../../server/services/handoff-ledger.js');
const anchor = await import('../../server/utils/message-anchor.js');
const { acceptSteer, pushToBusySlot } = chat;

const results = [];
function check(name, fn) {
  try { fn(); results.push(true); console.log(`  ok  ${name}`); }
  catch (e) { results.push(false); console.log(`  FAIL ${name}\n       ${String(e?.stack || e).split('\n').slice(0, 5).join('\n       ')}`); }
}
// 在跑的进程(findBusySlot 的判据):非空闲、不在关闭、泵没结束、没退出、有输入。pushed 收下推入的消息。
const busySlot = (sessionId, pushed) => ({ sessionId, idle: false, closing: false, pumpEnded: false, exitCode: null, input: { push: (m) => { pushed.push(m); return true; } } });
const NO_TURN = { ok: false, code: 'no-active-turn', error: '当前没有可并入的回合' };
const CONFLICT = { ok: false, code: 'queue-id-conflict', error: '排队编号冲突' };
// 旧进程 p-old 收下过编号 uuid(经并入,不带优先级),之后按 states 走过生命周期;ended 为真时它的消息泵已结束
function priorHandoff(sessionId, uuid, { states = [], ended = true } = {}) {
  lg.registerSlot('p-old', { sessionId, cancel: () => true });
  lg.beginHandoff(uuid, { sessionId, procId: 'p-old' });
  for (const state of states) lg.noteLifecycle({ type: 'command_lifecycle', command_uuid: uuid, state });
  if (ended) { lg.noteSlotEnded('p-old'); lg.unregisterSlot('p-old'); }
}
const reset = () => { lg.__resetHandoffLedger(); anchor.__resetMessageWithdrawals(); };

check('旧记录没开始也没撤回、收下它的进程已结束 → 撤掉旧记录、推给现在在跑的进程,应答与改动前逐字相同;账本改记到新进程', () => {
  reset();
  const sid = randomUUID(); const uuid = randomUUID(); const pushed = [];
  priorHandoff(sid, uuid, { states: ['queued'] });
  lg.registerSlot('p-new', { sessionId: sid });
  const procs = new Map([['p-new', busySlot(sid, pushed)]]);
  const out = acceptSteer(procs, { sessionId: sid, uuid, content: '再并入一次' });
  assert.deepEqual(out, { status: 200, body: { ok: true, accepted: true, duplicate: false, pid: 'p-new' } });
  assert.deepEqual(pushed, [{ type: 'user', message: { role: 'user', content: '再并入一次' }, parent_tool_use_id: null, uuid }], '不带 priority');
  const st = lg.handoffStateOf(uuid);
  assert.deepEqual([st.known, st.slotAlive, st.states], [true, true, []], '账本是新的一条(属于在跑的进程,状态从头记)');
  const again = acceptSteer(procs, { sessionId: sid, uuid, content: '再并入一次' });
  assert.deepEqual(again.body, { ok: true, accepted: true, duplicate: true, pid: 'p-new' }, '同一编号再重试:回执去重,不再推');
  assert.equal(pushed.length, 1);
});
check('同样的旧记录、但没有在跑的回合 → 与改动前一样 409 no-active-turn(并入文案,不是排队编号冲突);r223 修:旧记录保留不动', () => {
  reset();
  const sid = randomUUID(); const uuid = randomUUID();
  priorHandoff(sid, uuid, { states: ['queued'] });
  const before = lg.handoffStateOf(uuid);
  // 同会话只有空闲进程(不算在跑的回合)时同样如此
  const idle = { ...busySlot(sid, []), idle: true };
  for (const procs of [new Map(), new Map([['p-idle', idle]])]) {
    const out = acceptSteer(procs, { sessionId: sid, uuid, content: 'x' });
    assert.deepEqual(out, { status: 409, body: NO_TURN });
    const st = lg.handoffStateOf(uuid);
    assert.deepEqual([st.known, st.slotAlive, st.states], [true, false, before.states], '旧记录还在、状态没变');
  }
  assert.equal(lg.handoffVerdictOf(uuid), null);
});
check('同样的旧记录、但编号已登记撤回 → 409 CHAT_MESSAGE_WITHDRAWN,不推、旧记录不动', () => {
  reset();
  const sid = randomUUID(); const uuid = randomUUID(); const pushed = [];
  priorHandoff(sid, uuid);
  anchor.markMessageWithdrawn(uuid);
  const out = acceptSteer(new Map([['p-new', busySlot(sid, pushed)]]), { sessionId: sid, uuid, content: 'x' });
  assert.equal(out.status, 409);
  assert.equal(out.body.code, 'CHAT_MESSAGE_WITHDRAWN');
  assert.deepEqual(pushed, []);
  assert.equal(lg.handoffStateOf(uuid).known, true);
});
check('其余重号维持上一批:已开始、已撤回(cancelled)、收下它的进程还活着 → 409 queue-id-conflict,不推', () => {
  for (const [what, opts] of [['已开始', { states: ['queued', 'started'] }], ['已撤回', { states: ['queued', 'cancelled'] }], ['进程还活着', { states: ['queued'], ended: false }]]) {
    reset();
    const sid = randomUUID(); const uuid = randomUUID(); const pushed = [];
    priorHandoff(sid, uuid, opts);
    const out = acceptSteer(new Map([['p-new', busySlot(sid, pushed)]]), { sessionId: sid, uuid, content: 'x' });
    assert.deepEqual(out, { status: 409, body: CONFLICT }, what);
    assert.deepEqual(pushed, [], what);
    assert.equal(lg.handoffStateOf(uuid).known, true, what);
  }
});
check('第二批第 20 条:旧记录属于别的会话(进程已结束、没开始没撤回)→ 不撤旧记录,409 queue-id-conflict,不推;旧记录没记会话时照常撤旧重推', () => {
  reset();
  const sidB = randomUUID(); const sidA = randomUUID(); const uuid = randomUUID(); const pushed = [];
  priorHandoff(sidB, uuid, { states: ['queued'] });
  const before = lg.handoffStateOf(uuid);
  const r = acceptSteer(new Map([['p-a', busySlot(sidA, pushed)]]), { sessionId: sidA, uuid, content: '甲' });
  assert.deepEqual([r.status, r.body], [409, CONFLICT]);
  assert.equal(pushed.length, 0, 'A 的命令行没收到');
  assert.deepEqual(lg.handoffStateOf(uuid), before, 'B 的旧记录原样保留(B 的核对仍按它判)');
  reset();
  const uuid2 = randomUUID(); const pushed2 = [];
  priorHandoff(null, uuid2, { states: ['queued'] });
  assert.equal(lg.handoffStateOf(uuid2).sessionId, null, '前提:旧记录没记会话');
  const r2 = acceptSteer(new Map([['p-a', busySlot(sidA, pushed2)]]), { sessionId: sidA, uuid: uuid2, content: '乙' });
  assert.equal(r2.status, 200);
  assert.equal(pushed2.length, 1);
  assert.equal(lg.handoffStateOf(uuid2).sessionId, sidA, '账本改记到 A');
});

check('pushToBusySlot 本身不变:同样的旧记录(进程已结束、没开始没撤回)→ 排队交付与 ⚡ 并入仍回 409 queue-id-conflict', () => {
  for (const priority of ['later', null]) {
    reset();
    const sid = randomUUID(); const uuid = randomUUID(); const pushed = [];
    priorHandoff(sid, uuid);
    const out = pushToBusySlot(new Map([['p-new', busySlot(sid, pushed)]]), { sessionId: sid, uuid, content: 'x' }, { priority });
    assert.deepEqual(out, { status: 409, body: CONFLICT }, String(priority));
    assert.deepEqual(pushed, []);
  }
});

rmSync(TMP, { recursive: true, force: true }); // 只删本次 mkdtemp 建的临时目录
const failed = results.filter((ok) => !ok).length;
console.log(`\ncheck-r223-steer-stale: ${results.length - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
