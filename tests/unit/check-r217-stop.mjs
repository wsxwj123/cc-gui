// check-r217-stop:停回合的 withdrawUuids、cancelQueued(r217 S8;接口 3.4)。
// node tests/unit/check-r217-stop.mjs
// ①参数校验(parseStopExtras):文案与检查顺序;不给时应答不多字段。
// ②交付账本:withdrawUuidsOfSlot 只撤这个进程的编号(账本没有的同步登记撤回,别的进程的归 unknown);
//   pendingHandoffs 按进程筛出无终态、进程还活着的编号(不支持 cancel_queued 时逐条撤回用)。
// ③源码守卫:停回合路由先校验、再撤回、再停;cancel_queued 只在能力表含 interrupt_cancel_queued_v1 且有 request 方法时发,
//   否则逐条撤回后照现有逻辑中断;两个字段都不给时不进新分支。
// 端到端(假命令行:排队中撤回、cancel_queued 回执、400 文案)由验收 r217-native-rollback 的 A9 覆盖。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'r217-stop-')));
process.env.HOME = home; process.env.USERPROFILE = home; process.env.CGUI_DISABLE_FILE_WATCHER = '1';
for (const k of Object.keys(process.env)) if (k.startsWith('ANTHROPIC_')) delete process.env[k];
const ledger = await import('../../server/services/handoff-ledger.js');
const anchor = await import('../../server/utils/message-anchor.js');
const chat = await import('../../server/routes/chat.js');
const SRC = fs.readFileSync(path.join(ROOT, 'server/routes/chat.js'), 'utf8');

const results = [];
async function check(name, fn) {
  try { await fn(); results.push(true); console.log(`  ok  ${name}`); }
  catch (e) { results.push(false); console.log(`  FAIL ${name}\n       ${String(e?.stack || e).split('\n').slice(0, 3).join('\n       ')}`); }
}
const rid = () => crypto.randomUUID();
const W_ERR = 'withdrawUuids 必须是 1 到 64 个小写的第 4 版标准 UUID';
const C_ERR = 'cancelQueued 必须是布尔值';

console.log('[①参数校验]');
await check('withdrawUuids:非数组 / 空 / 65 个 / 大写 / 非第 4 版 / 数字 → 400 文案;1 个与 64 个放行;null 等于不给', () => {
  const v4 = rid();
  for (const bad of ['x', [], Array.from({ length: 65 }, rid), [v4.toUpperCase()], [`${v4.slice(0, 14)}1${v4.slice(15)}`], [123]]) {
    assert.deepEqual(chat.parseStopExtras({ withdrawUuids: bad }), { ok: false, error: W_ERR });
  }
  assert.deepEqual(chat.parseStopExtras({ withdrawUuids: [v4] }), { ok: true, withdrawUuids: [v4], cancelQueued: false });
  assert.equal(chat.parseStopExtras({ withdrawUuids: Array.from({ length: 64 }, rid) }).ok, true);
  assert.deepEqual(chat.parseStopExtras({ withdrawUuids: null }), { ok: true, withdrawUuids: null, cancelQueued: false });
});
await check('cancelQueued:非布尔 → 400 文案;withdrawUuids 先查;都不给 = 老请求', () => {
  for (const bad of ['yes', 1, {}]) assert.deepEqual(chat.parseStopExtras({ cancelQueued: bad }), { ok: false, error: C_ERR });
  assert.deepEqual(chat.parseStopExtras({ withdrawUuids: 'x', cancelQueued: 'x' }), { ok: false, error: W_ERR });
  assert.deepEqual(chat.parseStopExtras({ cancelQueued: true }), { ok: true, withdrawUuids: null, cancelQueued: true });
  assert.deepEqual(chat.parseStopExtras({}), { ok: true, withdrawUuids: null, cancelQueued: false });
  assert.deepEqual(chat.parseStopExtras(undefined), { ok: true, withdrawUuids: null, cancelQueued: false });
});

console.log('[②交付账本:按进程撤回]');
await check('withdrawUuidsOfSlot:本进程无终态的原生撤回;账本没有的同步登记撤回;别的进程的、已开始的不撤', async () => {
  ledger.__resetHandoffLedger(); anchor.__resetMessageWithdrawals();
  const sid = rid(); const [a, b, c, d] = [rid(), rid(), rid(), rid()];
  const called = [];
  ledger.registerSlot('p1', { sessionId: sid, cancel: (u) => { called.push(['p1', u]); return Promise.resolve(true); } });
  ledger.registerSlot('p2', { sessionId: sid, cancel: (u) => { called.push(['p2', u]); return Promise.resolve(true); } });
  assert.equal(ledger.beginHandoff(a, { sessionId: sid, procId: 'p1' }), true);
  assert.equal(ledger.beginHandoff(b, { sessionId: sid, procId: 'p2' }), true);
  assert.equal(ledger.beginHandoff(d, { sessionId: sid, procId: 'p1' }), true);
  ledger.noteLifecycle({ type: 'command_lifecycle', command_uuid: d, state: 'started' });
  const pending = ledger.withdrawUuidsOfSlot('p1', [a, b, c, d], { waitMs: 200 });
  assert.equal(anchor.isMessageWithdrawn(c), true, '账本没有的在同步段里就登记撤回');
  const out = await pending;
  assert.deepEqual(out, { beforeHandoff: [c], cancelled: [a], started: [d], unknown: [b] });
  assert.deepEqual(called, [['p1', a]], '只调本进程的撤回,别的进程的不碰');
  assert.equal(anchor.isMessageWithdrawn(a), true, '撤回成功的同时登记撤回');
  assert.equal(anchor.isMessageWithdrawn(b), false);
});
await check('pendingHandoffs:按进程筛出无终态、进程还活着的编号;进程号数字与字符串同一个', () => {
  ledger.__resetHandoffLedger();
  const sid = rid(); const [a, b, c] = [rid(), rid(), rid()];
  ledger.registerSlot(7, { sessionId: sid, cancel: () => true });
  ledger.registerSlot(8, { sessionId: sid, cancel: () => true });
  ledger.beginHandoff(a, { sessionId: sid, procId: 7 });
  ledger.beginHandoff(b, { sessionId: sid, procId: '7' });
  ledger.beginHandoff(c, { sessionId: sid, procId: 8 });
  ledger.noteLifecycle({ type: 'command_lifecycle', command_uuid: b, state: 'cancelled' });
  assert.deepEqual(ledger.pendingHandoffs({ procId: '7' }), [a]);
  assert.deepEqual(ledger.pendingHandoffs({ sessionId: sid }), [a, c]);
  ledger.noteSlotEnded(8, { aborted: false });
  assert.deepEqual(ledger.pendingHandoffs({ sessionId: sid }), [a], '进程已结束的不算');
});

console.log('[③源码守卫:停回合路由]');
await check('先校验(不合格 400、不停回合),再撤回,再停;cancel_queued 只在声明了能力且有 request 方法时发', () => {
  const at = SRC.indexOf("router.post('/chat/:pid/stop'");
  const body = SRC.slice(at, SRC.indexOf('\n});\n', at));
  const iParse = body.indexOf('parseStopExtras(req.body)');
  const i400 = body.indexOf("code: 'CHAT_INVALID_INPUT'");
  const iWithdraw = body.indexOf('await prepareStopWithdraw(');
  const iStop = Math.min(...['stopWithIdentity(', 'applyStop('].map((s) => body.indexOf(s)).filter((i) => i > 0));
  assert.ok(iParse > 0 && i400 > iParse && iWithdraw > i400 && iStop > iWithdraw, `顺序 ${[iParse, i400, iWithdraw, iStop]}`);
  const prep = SRC.slice(SRC.indexOf('async function prepareStopWithdraw('), SRC.indexOf('const valueWithin'));
  assert.ok(prep.includes('withdrawUuidsOfSlot(pid, extras.withdrawUuids)'), '撤回只作用于 pid 指定的进程');
  assert.ok(prep.includes('pendingHandoffs({ procId: pid })'), '不支持 cancel_queued 时逐条撤回这个进程无终态的编号');
  const stop = SRC.slice(SRC.indexOf('export function applyStop('), SRC.indexOf('// ── 停止链路 #1'));
  assert.equal((stop.match(/sendInterrupt\(\)\?\.catch\?\.\(\(\) => \{\}\)/g) || []).length, 2, 'applyStop 的两处中断都经 sendInterrupt');
  assert.ok(!stop.includes('slot.query?.interrupt?.()?.catch'), '不再直接调 interrupt');
  assert.ok(SRC.includes("cliCapabilities?.includes('interrupt_cancel_queued_v1')"), '按 system/init 的能力表判');
  assert.ok(SRC.includes("subtype: 'interrupt', cancel_queued: true"), '带 cancel_queued 的中断');
  assert.ok(/slot\.cliCapabilities = Array\.isArray\(m\.capabilities\) \? m\.capabilities : \[\]/.test(SRC), '消息泵记下 system/init 的能力表(init 里没有能力表记为空表,r223 第三批第 27 条)');
});

console.log('[④带 cancel_queued 的中断:回执、失败补发普通中断、没发中断时退回逐条撤回(applyStop 真函数)]');
// 槽只给 applyStop 用到的字段;不给 sessionId(不碰挂起卡片)。applyStop 挂的 2–3 秒兜底计时器测完即清,不让它真去 abort。
const fakeSlot = (query, extra = {}) => ({ liveTasks: new Map(), turnEpoch: 1, idle: false, query, input: { close() {} }, cliCapabilities: ['interrupt_cancel_queued_v1'], ...extra });
const clearStopTimer = (slot) => { if (slot.stopTimer) { clearTimeout(slot.stopTimer); slot.stopTimer = null; } };
const CQ = { withdrawUuids: null, cancelQueued: true };
await check('支持时:中断经账本登记的那一份发 cancel_queued、不发普通中断、不逐条撤回;cancelledQueued 取回执并登记撤回', async () => {
  ledger.__resetHandoffLedger(); anchor.__resetMessageWithdrawals();
  const sid = rid(); const q1 = rid(); const calls = [];
  const query = { request: (r) => { calls.push(['request', r]); return Promise.resolve({ still_queued: [], cancelled: [q1] }); }, interrupt: () => { calls.push(['interrupt']); return Promise.resolve(); } };
  ledger.registerSlot('s1', { sessionId: sid, cancel: (u) => { calls.push(['cancel', u]); return true; }, interruptCancelQueued: () => query.request({ subtype: 'interrupt', cancel_queued: true }) });
  ledger.beginHandoff(q1, { sessionId: sid, procId: 's1' });
  const slot = fakeSlot(query);
  const pre = await chat.prepareStopWithdraw('s1', slot, CQ);
  chat.applyStop(slot, 's1', { hard: false, allTasks: false, interrupt: pre.interrupt });
  clearStopTimer(slot);
  chat.startQueuedFallback(pre);
  const out = await chat.withStopExtras({ ok: true }, pre);
  assert.deepEqual(calls, [['request', { subtype: 'interrupt', cancel_queued: true }]]);
  assert.deepEqual(out, { ok: true, cancelledQueued: [q1] });
  assert.equal(anchor.isMessageWithdrawn(q1), true);
});
await check('请求同步抛错 → 在 applyStop 里当场补发一次普通中断;cancelledQueued 只报账本里确实撤回的(这里为空)', async () => {
  ledger.__resetHandoffLedger(); anchor.__resetMessageWithdrawals();
  const sid = rid(); const q1 = rid(); const calls = [];
  const query = { request: () => { throw new Error('boom'); }, interrupt: () => { calls.push('interrupt'); return Promise.reject(new Error('ignored')); } };
  ledger.registerSlot('s2', { sessionId: sid, cancel: (u) => { calls.push(`cancel ${u}`); return true; }, interruptCancelQueued: () => query.request() });
  ledger.beginHandoff(q1, { sessionId: sid, procId: 's2' });
  const slot = fakeSlot(query);
  const pre = await chat.prepareStopWithdraw('s2', slot, CQ);
  chat.applyStop(slot, 's2', { hard: false, allTasks: false, interrupt: pre.interrupt });
  clearStopTimer(slot);
  assert.deepEqual(calls, ['interrupt'], '同步补发,且只发一次');
  const out = await chat.withStopExtras({ ok: true }, pre);
  assert.deepEqual(out, { ok: true, cancelledQueued: [] });
  assert.deepEqual(calls, ['interrupt'], '失败时不另做逐条撤回');
  assert.equal(anchor.isMessageWithdrawn(q1), false);
});
await check('请求被拒 → 拒绝一到就补发普通中断;cancelledQueued = 停回合时在排队、账本里已确认撤回的', async () => {
  ledger.__resetHandoffLedger(); anchor.__resetMessageWithdrawals();
  const sid = rid(); const [q1, q2] = [rid(), rid()]; const calls = [];
  let rejectIt;
  const query = { request: () => new Promise((_, reject) => { rejectIt = reject; }), interrupt: () => { calls.push('interrupt'); return Promise.resolve(); } };
  ledger.registerSlot('s3', { sessionId: sid, cancel: () => true, interruptCancelQueued: () => query.request() });
  ledger.beginHandoff(q1, { sessionId: sid, procId: 's3' });
  ledger.beginHandoff(q2, { sessionId: sid, procId: 's3' });
  const slot = fakeSlot(query);
  const pre = await chat.prepareStopWithdraw('s3', slot, CQ);
  chat.applyStop(slot, 's3', { hard: true, allTasks: false, interrupt: pre.interrupt });
  clearStopTimer(slot);
  assert.deepEqual(calls, [], '请求还没应答时不补发');
  ledger.noteLifecycle({ type: 'command_lifecycle', command_uuid: q1, state: 'cancelled' });
  rejectIt(new Error('rejected'));
  const out = await chat.withStopExtras({ ok: true }, pre);
  assert.deepEqual(calls, ['interrupt']);
  assert.deepEqual(out.cancelledQueued, [q1]);
  assert.equal(anchor.isMessageWithdrawn(q1), true);
  assert.equal(anchor.isMessageWithdrawn(q2), false);
});
await check('支持、但现有逻辑这次不发中断(空闲进程)→ 不发任何中断,startQueuedFallback 当场逐条撤回;cancelledQueued 取撤回成功的', async () => {
  ledger.__resetHandoffLedger(); anchor.__resetMessageWithdrawals();
  const sid = rid(); const q1 = rid(); const calls = [];
  const query = { request: () => { calls.push('request'); return Promise.resolve({ cancelled: [] }); }, interrupt: () => { calls.push('interrupt'); return Promise.resolve(); } };
  ledger.registerSlot('s4', { sessionId: sid, cancel: (u) => { calls.push(`cancel ${u}`); return Promise.resolve(true); }, interruptCancelQueued: () => query.request() });
  ledger.beginHandoff(q1, { sessionId: sid, procId: 's4' });
  const slot = fakeSlot(query, { idle: true });
  const pre = await chat.prepareStopWithdraw('s4', slot, CQ);
  chat.applyStop(slot, 's4', { hard: false, allTasks: false, interrupt: pre.interrupt });
  clearStopTimer(slot);
  chat.startQueuedFallback(pre);
  assert.deepEqual(calls, [`cancel ${q1}`], '没发中断;撤回在停回合的同步部分之后立即发出');
  const out = await chat.withStopExtras({ ok: true }, pre);
  assert.deepEqual(out, { ok: true, cancelledQueued: [q1] });
  assert.deepEqual(calls, [`cancel ${q1}`], '不重复撤回');
  assert.equal(anchor.isMessageWithdrawn(q1), true);
});
await check('源码守卫:cancel_queued 请求只有一份实现;带身份的停回合在等停稳之前就启动退回撤回', () => {
  assert.equal((SRC.match(/subtype: 'interrupt', cancel_queued: true/g) || []).length, 1, '带 cancel_queued 的请求只在 registerLedgerSlot 里写一次');
  assert.ok(SRC.includes('try { sent = interruptCancelQueuedOfSlot(pid); } catch { return sendPlainInterrupt(); }'), '经账本发,同步抛错补发普通中断');
  const at = SRC.indexOf("router.post('/chat/:pid/stop'");
  const body = SRC.slice(at, SRC.indexOf('\n});\n', at));
  const iStop = body.indexOf('const stopping = stopWithIdentity(');
  const iFallback = body.indexOf('startQueuedFallback(pre);');
  const iAwait = body.indexOf('const out = await stopping;');
  assert.ok(iStop > 0 && iFallback > iStop && iAwait > iFallback, `顺序 ${[iStop, iFallback, iAwait]}`);
});

fs.rmSync(home, { recursive: true, force: true });
const failed = results.filter((x) => !x).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
