// check-r223-stop-queued:停回合与关进程遇到「交给命令行、还没有终态的排队消息」时的四处改动(r223 T5;接口 3.7)。
// node tests/unit/check-r223-stop-queued.mjs
// 前半段直接调真 applyStop(假槽 + 真交付账本):选择性停止有排队消息时不置关闭、空闲时不关流;兜底到点时活动段号已变 → 不中止、
// 对停止时发过 stopTask 还没停下的任务再发一次、记日志;hard 停止先撤回再中断(逐条 / 带 cancel_queued 的中断两种),请求自带
// cancel_queued 中断时不重复,没有排队消息时与改动前一样同步。后半段用 r151b 的 SDK 桩驱动真实 chatRoute 与消息泵:常驻关的
// finalize 有排队消息时转空闲不关输入,编号都有终态后照常关;POST /api/chat 等待段强制中止旧进程之前先撤回它的无终态编号。
// 不起命令行、不连网;HOME 指向 realpath(tmpdir) 下自建的临时目录,结束时只删它。
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, chmodSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { registerR151bSdkStub } from './helpers/r151b-sdk-stub.mjs';
import { pretrustInProcess } from './helpers/pretrust.mjs';

const TMP = realpathSync(mkdtempSync(join(tmpdir(), 'r223-stop-queued-')));
const HOME = join(TMP, 'home'); const BIN = join(TMP, 'bin'); const WORK = join(TMP, 'work');
for (const d of [join(HOME, '.claude', 'sessions'), join(HOME, '.claude-gui'), BIN, WORK]) mkdirSync(d, { recursive: true });
process.env.HOME = HOME; process.env.USERPROFILE = HOME; process.env.CGUI_DISABLE_FILE_WATCHER = '1';
for (const k of Object.keys(process.env)) if (/^ANTHROPIC_/.test(k)) delete process.env[k];
writeFileSync(join(BIN, 'claude'), '#!/bin/sh\ncase "$1" in\n  --version) echo "2.1.334 (Claude Code)";;\n  --help) echo "Usage: claude [options]";;\nesac\nexit 0\n');
chmodSync(join(BIN, 'claude'), 0o755);
process.env.PATH = `${BIN}:/usr/bin:/bin`;

registerR151bSdkStub();
const ctl = (globalThis.__r151bSdkControl = {});
// 第二批第 17 条:只有能力表含 msg_lifecycle_v1 的命令行才接受排队交付;本文件的桩模拟会发生命周期事件的命令行。
const LIFECYCLE_CAPS = ['msg_lifecycle_v1'];
ctl.initCapabilities = LIFECYCLE_CAPS;
const sdkCalls = globalThis.__r151bSdkCalls;
const { default: express } = await import('express');
const chat = await import('../../server/routes/chat.js');
await pretrustInProcess([WORK]); // r249a:夹具工作区预先信任(起命令行要求工作区已信任)
const lg = await import('../../server/services/handoff-ledger.js');
const anchor = await import('../../server/utils/message-anchor.js');
const { applyStop, getActiveChatProcesses, closeAllPersistentProcesses } = chat;

const results = [];
async function check(name, fn) {
  try { await fn(); results.push(true); console.log(`  ok  ${name}`); }
  catch (e) { results.push(false); console.log(`  FAIL ${name}\n       ${String(e?.stack || e).split('\n').slice(0, 5).join('\n       ')}`); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(pred, what, ms = 8000) {
  for (const t = Date.now(); Date.now() - t < ms;) { const v = pred(); if (v) return v; await sleep(10); }
  throw new Error(`等不到:${what}`);
}

// ── 前半段:真 applyStop + 假槽 ─────────────────────────────────────────────
// 假槽只给 applyStop 用到的字段;不给 sessionId(不碰挂起卡片)。calls 记下对命令行的每个动作的先后。
function fakeSlot(calls, extra = {}) {
  return {
    liveTasks: new Map(), turnEpoch: 1, reviveSeq: 0, idle: false,
    query: {
      interrupt: () => { calls.push('interrupt'); return Promise.resolve(); },
      stopTask: (tid) => { calls.push(`stopTask ${tid}`); return Promise.resolve(); },
    },
    input: { close: () => calls.push('close') },
    abort: { abort: () => calls.push('abort') },
    ...extra,
  };
}
const task = (kind, epoch, createdAt = Date.now()) => ({ kind, epoch, createdAt, toolUseId: null });
// 本进程在账本里登记撤回函数,并交一条 later 编号(还没有终态)
function queueOn(pid, calls, { cancel, interruptCancelQueued } = {}) {
  const sid = randomUUID(); const uuid = randomUUID();
  lg.registerSlot(pid, {
    sessionId: sid,
    cancel: cancel || ((u) => { calls.push(`cancel ${u === uuid ? 'U' : u}`); return Promise.resolve(true); }),
    ...(interruptCancelQueued ? { interruptCancelQueued } : {}),
  });
  lg.beginHandoff(uuid, { sessionId: sid, procId: pid, priority: 'later' });
  return uuid;
}
// 只截下 applyStop 挂的那一个兜底计时器(不让它真到点),由用例手动执行
function captureStopTimer(run) {
  const realSetTimeout = globalThis.setTimeout;
  let captured = null;
  globalThis.setTimeout = (fn, ms) => { captured = { fn, ms }; return { fake: true }; };
  try { return { out: run(), timer: () => captured }; } finally { globalThis.setTimeout = realSetTimeout; }
}
function captureWarn(run) {
  const realWarn = console.warn; const lines = [];
  console.warn = (...args) => { lines.push(args.join(' ')); };
  try { run(); } finally { console.warn = realWarn; }
  return lines;
}
const clearStopTimer = (slot) => { if (slot.stopTimer && !slot.stopTimer.fake) clearTimeout(slot.stopTimer); slot.stopTimer = null; };

console.log('[①选择性停止:有排队消息时不置关闭]');
await check('在跑的回合 + 排队消息 → 照常发普通中断(声明了 cancel_queued 也不用)、挂兜底,但不置关闭;没有排队消息时照旧置关闭', () => {
  lg.__resetHandoffLedger();
  const calls = [];
  const slot = fakeSlot(calls, { cliCapabilities: ['interrupt_cancel_queued_v1'] });
  slot.query.request = () => { calls.push('request'); return Promise.resolve({}); };
  queueOn('a1', calls);
  const { out, timer } = captureStopTimer(() => applyStop(slot, 'a1', { hard: false, allTasks: false }));
  assert.deepEqual(out, { ok: true });
  assert.equal(slot.closing, undefined, '有排队消息:不置关闭');
  assert.deepEqual(calls, ['interrupt'], '普通中断,不撤回、不发 cancel_queued');
  assert.equal(timer()?.ms, 2000, '兜底照挂(无任务 2000ms)');
  const calls2 = [];
  const slot2 = fakeSlot(calls2);
  captureStopTimer(() => applyStop(slot2, 'a1-none', { hard: false, allTasks: false }));
  assert.equal(slot2.closing, true, '对照:账本里没有这个进程的排队消息 → 照旧置关闭');
  const calls3 = [];
  const slot3 = fakeSlot(calls3);
  queueOn('a1-cq', calls3);
  captureStopTimer(() => applyStop(slot3, 'a1-cq', { hard: false, allTasks: false, interrupt: () => { calls3.push('flags.interrupt'); return Promise.resolve(); } }));
  assert.deepEqual([calls3, slot3.closing], [['flags.interrupt'], true], '停回合自带 cancel_queued 中断(r217 cancelQueued):那一下就取消了排队消息,照旧置关闭');
});
await check('空闲、无任务 + 排队消息 → 不关流、不中断;没有排队消息时照旧直接关流', () => {
  lg.__resetHandoffLedger();
  const calls = [];
  const slot = fakeSlot(calls, { idle: true });
  queueOn('a2', calls);
  const { out, timer } = captureStopTimer(() => applyStop(slot, 'a2', { hard: false, allTasks: false }));
  assert.deepEqual(out, { ok: true });
  assert.deepEqual(calls, [], '什么都不做');
  assert.equal(slot.closing, undefined);
  assert.equal(timer(), null, '不挂兜底');
  const calls2 = [];
  const slot2 = fakeSlot(calls2, { idle: true });
  applyStop(slot2, 'a2-none', { hard: false, allTasks: false });
  assert.deepEqual([calls2, slot2.closing], [['close'], true], '对照:照旧关流');
});

await check('r223 修:空闲、无任务 + 排队消息 → 什么都不做时停止标记还原成请求前的值(不带进排队那一轮),stoppedSegment 留着给页面解闩锁', () => {
  lg.__resetHandoffLedger();
  for (const before of [false, true]) {
    const calls = [];
    const slot = fakeSlot(calls, { idle: true, turnStopRequested: before, runtimeTurn: { stopRequested: before } });
    queueOn(`a3-${before}`, calls);
    assert.deepEqual(applyStop(slot, `a3-${before}`, { hard: false, allTasks: false }), { ok: true });
    assert.deepEqual([slot.turnStopRequested, slot.runtimeTurn.stopRequested], [before, before], `请求前为 ${before}`);
    assert.equal(slot.stoppedSegment, '1.0', '被停的是哪一段照记');
    assert.deepEqual(calls, []);
  }
  const calls2 = [];
  const slot2 = fakeSlot(calls2, { idle: true, turnStopRequested: false, runtimeTurn: { stopRequested: false } });
  applyStop(slot2, 'a3-none', { hard: false, allTasks: false });
  assert.deepEqual([slot2.turnStopRequested, slot2.runtimeTurn.stopRequested, calls2], [true, true, ['close']], '对照:没有排队消息照旧置标记、关流');
});

console.log('[②选择性停止的兜底:活动段号变了不中止]');
// 被停那一轮有一个子代理 T1(停止前创建,不听停止);停止后约 5 毫秒命令行开始排队那一轮(复活:复活次数加一),那一轮又起了子代理 T2
function stoppedThenQueuedTurn({ revive }) {
  lg.__resetHandoffLedger();
  const calls = [];
  const slot = fakeSlot(calls);
  slot.liveTasks.set('T1', task('subagent', 1, Date.now() - 1000));
  slot.liveTasks.set('T0', task('subagent', 1, Date.now() - 1000));
  const L1 = queueOn('b1', calls);
  const { timer } = captureStopTimer(() => applyStop(slot, 'b1', { hard: false, allTasks: false }));
  assert.equal(timer()?.ms, 3000, '有任务 3000ms');
  slot.lastResultAt = Date.now() + 1; // 被停那一轮的中断结果
  slot.liveTasks.delete('T0'); // T0 听了停止
  if (revive) {
    lg.noteLifecycle({ type: 'command_lifecycle', command_uuid: L1, state: 'started' });
    slot.reviveSeq += 1; // 消息泵的复活守卫:命令行自己开始的排队那一轮 = 新的一段
    slot.liveTasks.set('T2', task('subagent', 1, Date.now() + 5)); // 排队那一轮起的子代理,回合代数相同
  }
  calls.length = 0;
  const lines = captureWarn(() => timer().fn());
  return { calls, lines, slot };
}
await check('段号已变 → 不中止、不关输入;只对停止时发过 stopTask、还没停下的 T1 再发一次(不碰排队那一轮的 T2);记一行日志', () => {
  const { calls, lines, slot } = stoppedThenQueuedTurn({ revive: true });
  assert.deepEqual(calls, ['stopTask T1']);
  assert.deepEqual(lines, ['[chat] stop(b1): queued turn started, abort skipped']);
  assert.equal(slot.stopTimer, null);
});
await check('对照:段号没变(排队那一轮没开始)、被停那一轮的子代理没停净 → 照旧中止并关输入、不记那行日志', () => {
  const { calls, lines } = stoppedThenQueuedTurn({ revive: false });
  assert.deepEqual(calls, ['abort', 'close']);
  assert.equal(lines.some((l) => l.includes('queued turn started')), false);
});
await check('段号已变但被停那一轮已停净、也没有别的活任务 → 与改动前一样静默结束(不再发 stopTask、不记日志)', () => {
  lg.__resetHandoffLedger();
  const calls = [];
  const slot = fakeSlot(calls);
  queueOn('b2', calls);
  const { timer } = captureStopTimer(() => applyStop(slot, 'b2', { hard: false, allTasks: false }));
  slot.lastResultAt = Date.now() + 1;
  slot.reviveSeq += 1;
  calls.length = 0;
  const lines = captureWarn(() => timer().fn());
  assert.deepEqual([calls, lines], [[], []]);
});
await check('r223 修:停止时没有排队编号 → 段号变了也与改动前相同(被停那一轮的子代理没停净 → 中止并关输入,不记那行日志)', () => {
  lg.__resetHandoffLedger();
  const calls = [];
  const slot = fakeSlot(calls);
  slot.liveTasks.set('T1', task('subagent', 1, Date.now() - 1000));
  const { timer } = captureStopTimer(() => applyStop(slot, 'b3', { hard: false, allTasks: false }));
  assert.equal(slot.closing, true, '没有排队消息:照旧置关闭');
  slot.lastResultAt = Date.now() + 1;
  slot.reviveSeq += 1; // 别的续跑让段号变了(不是排队那一轮)
  calls.length = 0;
  const lines = captureWarn(() => timer().fn());
  assert.deepEqual(calls, ['abort', 'close']);
  assert.equal(lines.some((l) => l.includes('queued turn started')), false);
});

console.log('[hard 停止:中断之前先撤回]');
await check('不支持 cancel_queued → 先 stopTask、再逐条撤回,撤回有结论之后才中断、挂兜底;撤回成功的登记撤回', async () => {
  lg.__resetHandoffLedger(); anchor.__resetMessageWithdrawals();
  const calls = [];
  const slot = fakeSlot(calls);
  slot.liveTasks.set('T1', task('subagent', 1));
  const U = queueOn('h1', calls);
  const out = applyStop(slot, 'h1', { hard: true, allTasks: false });
  assert.deepEqual(out, { ok: true });
  assert.equal(slot.closing, true);
  assert.deepEqual(calls, ['stopTask T1', 'cancel U'], '同步段:stopTask 在前,撤回已发出,中断还没发');
  assert.equal(slot.stopTimer, undefined, '兜底还没挂');
  await waitFor(() => slot.stopTimer, '撤回之后挂上兜底', 3000);
  clearStopTimer(slot);
  assert.deepEqual(calls, ['stopTask T1', 'cancel U', 'interrupt']);
  assert.equal(lg.handoffVerdictOf(U), 'cancelled');
  assert.equal(anchor.isMessageWithdrawn(U), true);
});
// r223 修(审查建议 3b):带 cancel_queued 的中断经产品代码 registerLedgerSlot 登记的那一份发出(它在槽上留记号)
function cancelQueuedSlot(calls, reply) {
  const slot = fakeSlot(calls, { cliCapabilities: ['interrupt_cancel_queued_v1'] });
  slot.query.request = (r) => { calls.push(`request ${r.subtype} cancel_queued=${r.cancel_queued}`); return reply(); };
  return slot;
}
function queueViaLedgerSlot(pid, slot) {
  const uuid = randomUUID();
  chat.registerLedgerSlot(pid, slot);
  lg.beginHandoff(uuid, { sessionId: randomUUID(), procId: pid, priority: 'later' });
  return uuid;
}
await check('声明了 interrupt_cancel_queued_v1 且有 request → 撤回用带 cancel_queued 的中断(回执列出的算撤回成功,不再逐条);它就是这次的中断,不再发第二次普通中断,兜底照挂', async () => {
  lg.__resetHandoffLedger(); anchor.__resetMessageWithdrawals();
  const calls = [];
  let U = null;
  const slot = cancelQueuedSlot(calls, () => Promise.resolve({ still_queued: [], cancelled: [U] }));
  U = queueViaLedgerSlot('h2', slot);
  applyStop(slot, 'h2', { hard: true, allTasks: false });
  assert.deepEqual(calls, ['request interrupt cancel_queued=true']);
  await waitFor(() => slot.stopTimer, '撤回之后挂上兜底', 3000);
  clearStopTimer(slot);
  assert.deepEqual(calls, ['request interrupt cancel_queued=true'], '只有那一下带 cancel_queued 的中断');
  assert.equal(anchor.isMessageWithdrawn(U), true);
});
await check('带 cancel_queued 的中断请求被拒 → 逐条撤回之后照旧发自己的普通中断、挂兜底', async () => {
  lg.__resetHandoffLedger(); anchor.__resetMessageWithdrawals();
  const calls = [];
  const slot = cancelQueuedSlot(calls, () => Promise.reject(new Error('rejected')));
  slot.query.cancelAsyncMessage = () => { calls.push('cancel'); return Promise.resolve(true); };
  queueViaLedgerSlot('h2b', slot);
  applyStop(slot, 'h2b', { hard: true, allTasks: false });
  await waitFor(() => slot.stopTimer, '撤回之后挂上兜底', 3000);
  clearStopTimer(slot);
  assert.deepEqual(calls, ['request interrupt cancel_queued=true', 'cancel', 'interrupt']);
});
await check('撤回到点没结论(1.5 秒)→ 照样中断、挂兜底,不会因为撤回卡住而不停', async () => {
  lg.__resetHandoffLedger();
  const calls = [];
  const slot = fakeSlot(calls);
  queueOn('h3', calls, { cancel: () => { calls.push('cancel'); return new Promise(() => {}); } });
  const t0 = Date.now();
  applyStop(slot, 'h3', { hard: true, allTasks: false });
  await waitFor(() => slot.stopTimer, '到点后挂上兜底', 4000);
  clearStopTimer(slot);
  const ms = Date.now() - t0;
  assert.ok(ms >= 1400 && ms < 2500, `撤回最多等约 1.5 秒(${ms}ms)`);
  assert.deepEqual(calls, ['cancel', 'interrupt']);
});
await check('停回合请求自带 cancel_queued 中断(r217 cancelQueued)→ 不另撤回,同步发它、挂兜底(与改动前相同);没有排队消息时同步中断', () => {
  lg.__resetHandoffLedger();
  const calls = [];
  const slot = fakeSlot(calls);
  queueOn('h4', calls);
  applyStop(slot, 'h4', { hard: true, allTasks: false, interrupt: () => { calls.push('flags.interrupt'); return Promise.resolve(); } });
  assert.deepEqual(calls, ['flags.interrupt']);
  assert.ok(slot.stopTimer, '兜底同步挂上');
  clearStopTimer(slot);
  const calls2 = [];
  const slot2 = fakeSlot(calls2);
  applyStop(slot2, 'h4-none', { hard: true, allTasks: false });
  assert.deepEqual(calls2, ['interrupt']);
  assert.ok(slot2.stopTimer, '兜底同步挂上');
  clearStopTimer(slot2);
  const calls3 = [];
  const slot3 = fakeSlot(calls3, { idle: true });
  queueOn('h5', calls3);
  applyStop(slot3, 'h5', { hard: true, allTasks: false });
  assert.deepEqual(calls3, ['cancel U'], '空闲、无任务:先撤回,还没关流');
  return waitFor(() => calls3.includes('close'), '撤回之后关流', 3000).then(() => assert.deepEqual(calls3, ['cancel U', 'close']));
});

// r223 修(审查建议 3a):hard 兜底比对的回合代数在停止请求到达时取。只截下 2000/3000ms 的那个兜底计时器,其余照常
async function hardStopTimer(slot, pid) {
  const realSetTimeout = globalThis.setTimeout;
  let captured = null;
  globalThis.setTimeout = (fn, ms, ...rest) => ((ms === 2000 || ms === 3000) && !captured ? (captured = { fn, ms }, { fake: true }) : realSetTimeout(fn, ms, ...rest));
  try {
    applyStop(slot, pid, { hard: true, allTasks: false });
    await waitFor(() => captured, '撤回之后挂上兜底', 3000);
  } finally { globalThis.setTimeout = realSetTimeout; }
  return captured;
}
await check('hard 停止:撤回期间回合代数变了 → 兜底按停止时的代数认它属于上一回合,不中止;对照:代数没变、没停稳 → 中止', async () => {
  lg.__resetHandoffLedger();
  const calls = [];
  const slot = fakeSlot(calls);
  queueOn('h6', calls, { cancel: () => { slot.turnEpoch += 1; return Promise.resolve(true); } });
  const t = await hardStopTimer(slot, 'h6');
  calls.length = 0;
  t.fn();
  assert.deepEqual(calls, [], '不中止、不关输入');
  const calls2 = [];
  const slot2 = fakeSlot(calls2);
  queueOn('h6b', calls2);
  const t2 = await hardStopTimer(slot2, 'h6b');
  calls2.length = 0;
  t2.fn();
  assert.deepEqual(calls2, ['abort', 'close']);
});

console.log('[真实 chatRoute + 消息泵(SDK 桩)]');
const gates = new Map();
const gate = (name) => {
  if (!gates.has(name)) { let open; const p = new Promise((r) => { open = r; }); gates.set(name, { p, open }); }
  return gates.get(name);
};
const textOf = (input) => JSON.stringify(input?.message?.content ?? '');
ctl.reply = (input) => { const m = /\[W:([a-z0-9]+)\]/.exec(textOf(input)); return m ? gate(m[1]).p.then(() => 'ok') : 'ok'; };
let afterResultPlan = null; // 结果之后由桩吐的事件(模拟命令行自己开始排着的消息),用一次即清
ctl.afterResult = () => { const plan = afterResultPlan; afterResultPlan = null; return plan; };
const app = express(); app.use(express.json()); app.use('/api', chat.default);
const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
const api = async (path, body) => {
  const r = await fetch(`http://127.0.0.1:${server.address().port}/api${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { status: r.status, body: await r.json() };
};
const BODY = (extra) => ({ prompt: 'x', cwd: WORK, model: 'r223-model', permissionMode: 'default', keepAlive: true, promptSuggestions: false, ...extra });
const snap = (pid) => getActiveChatProcesses().find((p) => p.pid === pid);
async function startTurn(gateName, extra) {
  const first = await api('/chat', BODY({ prompt: `首条 [W:${gateName}]`, ...extra }));
  assert.equal(first.status, 200, JSON.stringify(first.body));
  const pid = first.body.pid;
  const sid = await waitFor(() => snap(pid)?.sessionId, '拿到会话编号');
  return { pid, sid, record: sdkCalls.at(-1) };
}

await check('常驻关:收尾时还有排队消息 → 转空闲、不关输入;排队那一轮开始(复活)跑完、编号都有终态后照常关', async () => {
  lg.__resetHandoffLedger();
  const { pid, sid } = await startTurn('a1', { keepAlive: false });
  const L1 = randomUUID();
  const q = await api('/chat/queue', { sessionId: sid, uuid: L1, content: '排队的 [W:q1]' });
  assert.equal(q.status, 200, JSON.stringify(q.body));
  afterResultPlan = (async function* () { await gate('s1').p; yield { type: 'command_lifecycle', command_uuid: L1, state: 'started' }; })();
  gate('a1').open();
  await waitFor(() => snap(pid)?.idle, '首轮收尾后转空闲(改动前常驻关会直接关输入、不转空闲)');
  await sleep(1300); // 跨过一次收尾后挂的检查(1 秒):还有排队消息,不关
  assert.deepEqual([snap(pid).idle, snap(pid).usable], [true, true], '空闲、输入没关');
  gate('s1').open();
  await waitFor(() => snap(pid)?.busy, '排队那一轮开始:复活转忙');
  gate('q1').open();
  await waitFor(() => !snap(pid) || !snap(pid).usable, '排队那一轮收尾:编号都有终态,照常关输入');
});
await check('常驻关:空闲等着的排队消息被撤回(编号有了终态)→ 之后的检查照常关输入', async () => {
  lg.__resetHandoffLedger(); anchor.__resetMessageWithdrawals();
  const { pid, sid } = await startTurn('a2', { keepAlive: false });
  const L2 = randomUUID();
  const q = await api('/chat/queue', { sessionId: sid, uuid: L2, content: '排队的 [W:never2]' });
  assert.equal(q.status, 200, JSON.stringify(q.body));
  gate('a2').open();
  await waitFor(() => snap(pid)?.idle, '首轮收尾后转空闲');
  await sleep(1300);
  assert.equal(snap(pid).usable, true, '排队消息还在:不关');
  lg.registerSlot(pid, { cancel: () => true }); // 桩没有 cancelAsyncMessage:换成命令行收下撤回的样子
  const w = await api('/chat/queue/withdraw', { sessionId: sid, uuids: [L2] });
  assert.deepEqual(w.body.cancelled, [L2], JSON.stringify(w.body));
  await waitFor(() => !snap(pid) || !snap(pid).usable, '撤回之后的检查关输入', 4000);
});
// r223 修(审查建议 7):整链。按调研 R4 的事件顺序:选择性停止 → 被停那一轮的结果到达 → 进程转空闲、给流发 done →
// 命令行开始排着的那条(command_lifecycle started)→ 复活转忙、记新的一段 → 停止兜底到点不中止 → 排队那一轮跑完照常收尾。
await check('整链:选择性停止 → 被停那一轮结果到达转空闲 → 排队消息 started 后复活成新的一段;兜底到点不中止,排队那一轮跑完照常关', async () => {
  lg.__resetHandoffLedger(); anchor.__resetMessageWithdrawals();
  const { pid, sid, record } = await startTurn('c7', { keepAlive: false });
  let aborted = false;
  record.options.abortController.signal.addEventListener('abort', () => { aborted = true; }, { once: true });
  const L7 = randomUUID();
  const q = await api('/chat/queue', { sessionId: sid, uuid: L7, content: '排队的 [W:q7]' });
  assert.equal(q.status, 200, JSON.stringify(q.body));
  afterResultPlan = (async function* () { await gate('s7').p; yield { type: 'command_lifecycle', command_uuid: L7, state: 'started' }; })();
  const stopAt = Date.now();
  const st = await api(`/chat/${pid}/stop`, {});
  assert.equal(st.status, 200, JSON.stringify(st.body));
  const stopped = snap(pid);
  assert.equal(stopped.stoppedSegment, stopped.segment, '停的是当前这一段');
  gate('c7').open(); // 被停那一轮的(中断)结果到达
  await waitFor(() => snap(pid)?.idle, '被停那一轮收尾:转空闲(给流发 done)');
  assert.equal(snap(pid).usable, true, '有排队消息:没置关闭、输入没关');
  gate('s7').open(); // 约 5 毫秒后命令行开始排着的那条
  await waitFor(() => snap(pid)?.busy, '排队那一轮开始:复活转忙');
  const revived = snap(pid);
  assert.notEqual(revived.segment, revived.stoppedSegment, '新的一段:页面据此解除停止闩锁、接流');
  await waitFor(() => Date.now() - stopAt > 2300, '跨过 2 秒的停止兜底', 4000);
  assert.deepEqual([aborted, snap(pid)?.busy], [false, true], '兜底到点没中止排队那一轮');
  assert.equal(lg.handoffVerdictOf(L7), 'started');
  gate('q7').open();
  await waitFor(() => !snap(pid) || !snap(pid).usable, '排队那一轮收尾:编号都有终态,照常关输入');
  assert.equal(aborted, false);
});
await check('r223 修:常驻关、因排队消息保持空闲超过 60 秒仍没有终态 → 照改动前关输入,记一行日志(进程号与编号个数)', async () => {
  lg.__resetHandoffLedger();
  assert.equal(chat.QUEUED_IDLE_HOLD_MAX_MS, 60000);
  const { pid, sid } = await startTurn('a5', { keepAlive: false });
  const L5 = randomUUID();
  const q = await api('/chat/queue', { sessionId: sid, uuid: L5, content: '排队的 [W:q5]' });
  assert.equal(q.status, 200, JSON.stringify(q.body));
  gate('a5').open();
  await waitFor(() => snap(pid)?.idle, '首轮收尾后转空闲');
  await sleep(1200);
  assert.equal(snap(pid).usable, true, '不到 60 秒:不关');
  const realNow = Date.now; const realWarn = console.warn; const lines = [];
  Date.now = () => realNow() + 61000; // 时钟往后拨 61 秒(账本记录 24 小时才过期,不受影响)
  console.warn = (...args) => { lines.push(args.join(' ')); };
  try {
    await waitFor(() => !snap(pid) || !snap(pid).usable, '超过上限后的检查关输入', 4000);
  } finally { Date.now = realNow; console.warn = realWarn; }
  const hit = lines.filter((l) => l.includes('queued message(s) still pending'));
  assert.deepEqual(hit, [`[chat] proc ${pid}: 1 queued message(s) still pending after 60s idle, closing input`]);
  assert.equal(hit[0].includes('排队的'), false, '日志不含消息内容');
  gate('q5').open(); // 关了输入,桩先把排着的那条跑完再结束(不等它,收尾由文件末尾 closeAllPersistentProcesses 兜)
});
await check('等待段:同会话旧进程到点仍在忙、要强制中止 → 先撤回它无终态的编号(这里是 /api/chat/steer 交的),再中止', async () => {
  lg.__resetHandoffLedger(); anchor.__resetMessageWithdrawals();
  const { pid, sid, record } = await startTurn('w1');
  const N1 = randomUUID();
  const s = await api('/chat/steer', { sessionId: sid, uuid: N1, content: '并入的一条' });
  assert.equal(s.status, 200, JSON.stringify(s.body));
  const order = [];
  lg.registerSlot(pid, { cancel: (u) => { order.push(u === N1 ? 'cancel N1' : `cancel ${u}`); return true; } });
  record.options.abortController.signal.addEventListener('abort', () => order.push('abort'), { once: true });
  const r = await api('/chat', BODY({ sessionId: sid, prompt: '又发一条' }));
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.notEqual(r.body.pid, pid, '旧进程被中止,另起了新进程');
  assert.deepEqual(order, ['cancel N1', 'abort']);
  assert.equal(lg.handoffVerdictOf(N1), 'cancelled');
});
// r223 小修(主会话裁定):等待段只逐条撤回。带 cancel_queued 的中断会在得知排队那一轮有没有开始之前就把它打断,命令行声明了
// interrupt_cancel_queued_v1、查询对象也有 request 方法时同样不用(改动前这种情形先发那一下中断)。
await check('等待段:命令行声明了 interrupt_cancel_queued_v1 且有 request 方法 → 仍逐条撤回、不发带 cancel_queued 的中断,再中止', async () => {
  lg.__resetHandoffLedger(); anchor.__resetMessageWithdrawals();
  const order = [];
  ctl.initCapabilities = [...LIFECYCLE_CAPS, 'interrupt_cancel_queued_v1'];
  ctl.request = (_record, req) => { order.push(`request ${req.subtype} cancel_queued=${req.cancel_queued === true}`); return Promise.resolve({ cancelled: [], still_queued: [] }); };
  try {
    const { pid, sid, record } = await startTurn('w4');
    const N4 = randomUUID();
    const s = await api('/chat/steer', { sessionId: sid, uuid: N4, content: '并入的一条' });
    assert.equal(s.status, 200, JSON.stringify(s.body));
    lg.registerSlot(pid, { cancel: (u) => { order.push(u === N4 ? 'cancel N4' : `cancel ${u}`); return true; } });
    record.options.abortController.signal.addEventListener('abort', () => order.push('abort'), { once: true });
    const r = await api('/chat', BODY({ sessionId: sid, prompt: '又发一条' }));
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.notEqual(r.body.pid, pid, '旧进程被中止,另起了新进程');
    assert.deepEqual(order, ['cancel N4', 'abort']);
    assert.equal(lg.handoffVerdictOf(N4), 'cancelled');
  } finally { ctl.initCapabilities = LIFECYCLE_CAPS; delete ctl.request; }
});
// r223 修(审查建议 1):撤回结果里有 started,或撤回之后会话有了无终态 later 编号 → 不中止旧进程,用户请求回 409 queued-turn-running
async function waitSectionRace(gateName, onCancel) {
  lg.__resetHandoffLedger(); anchor.__resetMessageWithdrawals();
  const { pid, sid, record } = await startTurn(gateName);
  const N = randomUUID();
  const s = await api('/chat/steer', { sessionId: sid, uuid: N, content: '并入的一条' });
  assert.equal(s.status, 200, JSON.stringify(s.body));
  let aborted = false;
  record.options.abortController.signal.addEventListener('abort', () => { aborted = true; }, { once: true });
  lg.registerSlot(pid, { cancel: (u) => onCancel(u, { pid, sid }) });
  const r = await api('/chat', BODY({ sessionId: sid, prompt: '又发一条' }));
  const alive = snap(pid)?.usable;
  gate(gateName).open();
  return { r, aborted, alive, N };
}
await check('等待段:撤回请求到达时命令行已开始那条消息(started)→ 不中止旧进程,回 409 queued-turn-running', async () => {
  const { r, aborted, alive, N } = await waitSectionRace('w2', (u) => {
    lg.noteLifecycle({ type: 'command_lifecycle', command_uuid: u, state: 'started' });
    return false;
  });
  assert.deepEqual([r.status, r.body.code], [409, 'queued-turn-running'], JSON.stringify(r.body));
  assert.deepEqual([aborted, alive], [false, true], '旧进程没被中止、输入没关');
  assert.equal(lg.handoffVerdictOf(N), 'started');
});
await check('等待段:撤回成功,但撤回期间会话又交了一条 later 编号(无终态)→ 同样不中止,回 409 queued-turn-running', async () => {
  const L = randomUUID();
  const { r, aborted, alive, N } = await waitSectionRace('w3', (u, { pid, sid }) => {
    lg.beginHandoff(L, { sessionId: sid, procId: pid, priority: 'later' });
    return true;
  });
  assert.deepEqual([r.status, r.body.code], [409, 'queued-turn-running'], JSON.stringify(r.body));
  assert.deepEqual([aborted, alive], [false, true]);
  assert.deepEqual([lg.handoffVerdictOf(N), lg.handoffVerdictOf(L)], ['cancelled', null]);
});

closeAllPersistentProcesses();
await new Promise((resolve) => server.close(resolve));
rmSync(TMP, { recursive: true, force: true }); // 只删本次 mkdtemp 建的临时目录
const failed = results.filter((ok) => !ok).length;
console.log(`\ncheck-r223-stop-queued: ${results.length - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
