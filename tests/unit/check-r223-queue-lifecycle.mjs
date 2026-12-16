// check-r223-queue-lifecycle:routes/chat.js 的 queueStartKind、trackQueueLifecycle、sessionHasQueuedWork,以及消息泵推
// queue-lifecycle、排队回合在跑时 POST /api/chat 回 409 queued-turn-running(r223 T4;接口 3.6、3.7)。
// node tests/unit/check-r223-queue-lifecycle.mjs
// 事件序列取自 RESEARCH R1、R4 的取样(E1、E1d、E4、E10a;编号换成标签)。后半段用 r151b 的 SDK 桩驱动真实 chatRoute 与消息泵:
// 结果之后由桩吐 command_lifecycle started(模拟命令行自己开始排着的消息),全局推送用 broadcast 的客户端表里放一个假客户端收。
// 不起命令行、不连网;HOME 指向 realpath(tmpdir) 下自建的临时目录,结束时只删它。
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, chmodSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { registerR151bSdkStub } from './helpers/r151b-sdk-stub.mjs';
import { pretrustInProcess } from './helpers/pretrust.mjs';

const TMP = realpathSync(mkdtempSync(join(tmpdir(), 'r223-queue-lifecycle-')));
const HOME = join(TMP, 'home'); const BIN = join(TMP, 'bin'); const WORK = join(TMP, 'work');
for (const d of [join(HOME, '.claude', 'sessions'), join(HOME, '.claude-gui'), BIN, WORK]) mkdirSync(d, { recursive: true });
process.env.HOME = HOME; process.env.USERPROFILE = HOME; process.env.CGUI_DISABLE_FILE_WATCHER = '1';
for (const k of Object.keys(process.env)) if (/^ANTHROPIC_/.test(k)) delete process.env[k];
writeFileSync(join(BIN, 'claude'), '#!/bin/sh\ncase "$1" in\n  --version) echo "2.1.334 (Claude Code)";;\n  --help) echo "Usage: claude [options]";;\nesac\nexit 0\n');
chmodSync(join(BIN, 'claude'), 0o755);
process.env.PATH = `${BIN}:/usr/bin:/bin`;

registerR151bSdkStub();
const ctl = (globalThis.__r151bSdkControl = {});
const sdkCalls = globalThis.__r151bSdkCalls;
const { default: express } = await import('express');
const chat = await import('../../server/routes/chat.js');
await pretrustInProcess([WORK]); // r249a:夹具工作区预先信任(起命令行要求工作区已信任)
const lg = await import('../../server/services/handoff-ledger.js');
const { clients } = await import('../../server/broadcast.js');
const { queueStartKind, trackQueueLifecycle, sessionHasQueuedWork, getActiveChatProcesses, closeAllPersistentProcesses, startInternalTurn } = chat;

const results = [];
async function check(name, fn) {
  try { await fn(); results.push(true); console.log(`  ok  ${name}`); }
  catch (e) { results.push(false); console.log(`  FAIL ${name}\n       ${String(e?.stack || e).split('\n').slice(0, 5).join('\n       ')}`); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(pred, what, ms = 8000) {
  for (const t = Date.now(); Date.now() - t < ms;) { const v = pred(); if (v) return v; await sleep(20); }
  throw new Error(`等不到:${what}`);
}

// 取样事件 → 消息对象。LC:状态:标签 = command_lifecycle;其余为类型名(带 P 的是子代理消息,parent_tool_use_id 非空)。
function events(seq) {
  return seq.split(/\s+/).filter(Boolean).map((tok) => {
    if (tok.startsWith('LC:')) { const [, state, label] = tok.split(':'); return { type: 'command_lifecycle', state, command_uuid: label }; }
    if (tok.startsWith('sys:')) return { type: 'system', subtype: tok.slice(4) };
    const sub = tok.endsWith('P');
    return { type: sub ? tok.slice(0, -1) : tok, parent_tool_use_id: sub ? 'toolu_x' : null };
  });
}
// 依次喂给 queueStartKind,返回每条 started 的 [标签, kind]
function kindsOf(seq) {
  let mark = 'idle';
  const out = [];
  for (const ev of events(seq)) {
    const r = queueStartKind(mark, ev);
    mark = r.mark;
    if (ev.type === 'command_lifecycle' && ev.state === 'started') out.push([ev.command_uuid, r.kind]);
    else assert.equal(r.kind, null, `${ev.type}/${ev.state || ''} 不该有 kind`);
  }
  return out;
}

console.log('[接口 3.6:queueStartKind]');
await check('三个例子:结果 → L1、L2、L3 依次 started 都是 turn;工具结果 → N1 started 是 absorbed;中断结果 → L1、L2 started 都是 turn', () => {
  assert.deepEqual(kindsOf('assistant result LC:started:L1 LC:started:L2 LC:started:L3'), [['L1', 'turn'], ['L2', 'turn'], ['L3', 'turn']]);
  assert.deepEqual(kindsOf('assistant user LC:started:N1'), [['N1', 'absorbed']]);
  assert.deepEqual(kindsOf('stream_event user result LC:cancelled:A1 LC:started:L1 LC:started:L2'), [['L1', 'turn'], ['L2', 'turn']]);
});
await check('标记规则:启动时 idle;子代理消息与 system / 其他生命周期状态不改标记;activity 下 started 不改标记', () => {
  assert.deepEqual(queueStartKind(undefined, { type: 'command_lifecycle', state: 'started' }), { mark: 'turnStarted', kind: 'turn' });
  assert.deepEqual(queueStartKind('turnStarted', { type: 'command_lifecycle', state: 'started' }), { mark: 'turnStarted', kind: 'turn' });
  assert.deepEqual(queueStartKind('activity', { type: 'command_lifecycle', state: 'started' }), { mark: 'activity', kind: 'absorbed' });
  assert.deepEqual(queueStartKind('idle', { type: 'assistant', parent_tool_use_id: 'toolu_1' }), { mark: 'idle', kind: null });
  for (const ev of [{ type: 'system', subtype: 'init' }, { type: 'command_lifecycle', state: 'queued' }, { type: 'command_lifecycle', state: 'completed' }, { type: 'rate_limit_event' }, null]) {
    assert.deepEqual(queueStartKind('turnStarted', ev), { mark: 'turnStarted', kind: null }, JSON.stringify(ev));
  }
  for (const type of ['assistant', 'user', 'stream_event', 'tool_progress']) assert.deepEqual(queueStartKind('idle', { type, parent_tool_use_id: null }), { mark: 'activity', kind: null });
  assert.deepEqual(queueStartKind('activity', { type: 'result' }), { mark: 'idle', kind: null });
});
await check('取样序列逐条:E10a(L1、/context、L3 各自一轮)、E1(三条合批)、E1d(N1 工具边界并入、L1 结果后另起)、E4(中断后两条合批)', () => {
  // A1 = 回合开头那条(01),之后依次 02、03…(见 RESEARCH 第 1、4 节)
  assert.deepEqual(kindsOf('LC:queued:A1 LC:started:A1 sys:init sys:status stream_event LC:queued:L1 LC:queued:L2 LC:queued:L3 assistant result LC:completed:A1 LC:started:L1 sys:init sys:status stream_event assistant result LC:completed:L1 LC:started:L2 sys:init assistant result LC:completed:L2 LC:started:L3 sys:init sys:status stream_event assistant result LC:completed:L3'),
    [['A1', 'turn'], ['L1', 'turn'], ['L2', 'turn'], ['L3', 'turn']], 'E10a');
  assert.deepEqual(kindsOf('LC:queued:A1 LC:started:A1 sys:init sys:status stream_event LC:queued:L1 LC:queued:L2 LC:queued:L3 assistant result LC:completed:A1 LC:started:L1 LC:started:L2 LC:started:L3 sys:init sys:status stream_event assistant result LC:completed:L1 LC:completed:L2 LC:completed:L3'),
    [['A1', 'turn'], ['L1', 'turn'], ['L2', 'turn'], ['L3', 'turn']], 'E1');
  assert.deepEqual(kindsOf('LC:queued:A1 LC:started:A1 sys:init sys:status stream_event LC:queued:L1 LC:queued:N1 assistant user LC:started:N1 sys:status stream_event assistant LC:completed:N1 result LC:completed:A1 LC:started:L1 sys:init sys:status stream_event assistant result LC:completed:L1'),
    [['A1', 'turn'], ['N1', 'absorbed'], ['L1', 'turn']], 'E1d');
  assert.deepEqual(kindsOf('LC:queued:A1 LC:started:A1 sys:init sys:status stream_event LC:queued:L1 LC:queued:L2 user result LC:cancelled:A1 LC:started:L1 LC:started:L2 sys:init sys:status stream_event assistant result LC:completed:L1 LC:completed:L2'),
    [['A1', 'turn'], ['L1', 'turn'], ['L2', 'turn']], 'E4');
});

console.log('[第二批第 22 条:默认优先级的消息在本轮之后单独成轮]');
await check('回合中途经 pushToBusySlot 不带优先级推入、本轮之后单独成轮(started 判为 turn)→ 排队回合在跑,到这一轮 result 为止;工具边界并入的不算;POST /api/chat 自己的提问(不经推入函数)不算', () => {
  lg.__resetHandoffLedger();
  const sid = randomUUID(); const pushed = [];
  const slot = { sessionId: sid, idle: false, closing: false, pumpEnded: false, exitCode: null, queueMark: 'idle', queuedTurn: false, input: { push: (m) => { pushed.push(m); return true; } } };
  const procs = new Map([['p22', slot]]);
  lg.registerSlot('p22', { sessionId: sid });
  const feed = (m) => trackQueueLifecycle(slot, 'p22', m, m.type === 'command_lifecycle' ? lg.noteLifecycle(m) : null);
  const lc = (u, state) => ({ type: 'command_lifecycle', command_uuid: u, state, uuid: randomUUID() });
  const own = randomUUID(); lg.beginHandoff(own, { sessionId: sid, procId: 'p22' }); // POST /api/chat 的提问:直接记账本
  feed(lc(own, 'queued')); feed(lc(own, 'started'));
  assert.equal(slot.queuedTurn, false, '用户自己发的这一轮不算排队回合');
  feed({ type: 'assistant', parent_tool_use_id: null });
  const [A, B] = [randomUUID(), randomUUID()];
  assert.equal(chat.pushToBusySlot(procs, { sessionId: sid, uuid: A, content: '甲' }).status, 200);
  assert.equal(chat.pushToBusySlot(procs, { sessionId: sid, uuid: B, content: '乙' }).status, 200);
  feed(lc(A, 'queued')); feed(lc(B, 'queued')); feed(lc(A, 'started'));
  assert.equal(slot.queuedTurn, false, '工具边界并入不算');
  feed(lc(A, 'completed')); feed({ type: 'result' }); feed(lc(own, 'completed'));
  assert.equal(sessionHasQueuedWork(procs, sid), false, '本轮结束、B 还没开始:不算');
  feed(lc(B, 'started'));
  assert.equal(slot.queuedTurn, true, 'B 单独成轮开始:排队回合在跑');
  assert.equal(sessionHasQueuedWork(procs, sid), true, 'POST /api/chat 据此回 409');
  feed({ type: 'assistant', parent_tool_use_id: null }); feed({ type: 'result' }); feed(lc(B, 'completed'));
  assert.equal(slot.queuedTurn, false, '这一轮 result 到了清掉');
  assert.equal(slot.midTurnPushes?.size ?? 0, 0, '记下的编号开始后即清掉,不累积');
});

console.log('[接口 3.6、3.7:trackQueueLifecycle 与 sessionHasQueuedWork]');
await check('只对账本登记过的编号返回推送;later 编号开新一轮记排队回合在跑、result 清掉;并入的与不带优先级的不记;只有 started 带 kind', () => {
  lg.__resetHandoffLedger();
  const sid = randomUUID(); const slot = { queueMark: 'idle', queuedTurn: false };
  const [L1, N1, A1, ghost] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  lg.registerSlot('p1', { sessionId: sid });
  lg.beginHandoff(L1, { sessionId: sid, procId: 'p1', priority: 'later' });
  lg.beginHandoff(N1, { sessionId: sid, procId: 'p1' });
  lg.beginHandoff(A1, { sessionId: null, procId: 'p-nosession' });
  const feed = (m) => trackQueueLifecycle(slot, 'p1', m, m.type === 'command_lifecycle' ? lg.noteLifecycle(m) : null);
  const lc = (u, state) => ({ type: 'command_lifecycle', command_uuid: u, state, uuid: randomUUID() });
  assert.deepEqual(feed(lc(L1, 'queued')), { type: 'queue-lifecycle', sessionId: sid, pid: 'p1', uuid: L1, state: 'queued' });
  assert.equal(feed(lc(ghost, 'started')), null, '没登记过的编号不推');
  assert.equal(slot.queueMark, 'turnStarted', '没登记过的 started 照样推进标记');
  feed({ type: 'assistant', parent_tool_use_id: null });
  assert.deepEqual(feed(lc(N1, 'started')), { type: 'queue-lifecycle', sessionId: sid, pid: 'p1', uuid: N1, state: 'started', kind: 'absorbed' });
  assert.equal(slot.queuedTurn, false);
  feed({ type: 'result' });
  assert.deepEqual(feed(lc(L1, 'started')), { type: 'queue-lifecycle', sessionId: sid, pid: 'p1', uuid: L1, state: 'started', kind: 'turn' });
  assert.equal(slot.queuedTurn, true, 'later 编号开了新一轮');
  feed({ type: 'assistant', parent_tool_use_id: null });
  assert.equal(slot.queuedTurn, true);
  feed({ type: 'result' });
  assert.equal(slot.queuedTurn, false, '这一轮的 result 到了清掉');
  assert.deepEqual(feed(lc(L1, 'completed')), { type: 'queue-lifecycle', sessionId: sid, pid: 'p1', uuid: L1, state: 'completed' });
  const s2 = { queueMark: 'idle', queuedTurn: false };
  assert.deepEqual(trackQueueLifecycle(s2, 'p1', lc(N1, 'started'), { uuid: N1, sessionId: sid, procId: 'p1', priority: null, states: ['started'] }).kind, 'turn');
  assert.equal(s2.queuedTurn, false, '不带优先级的编号开新一轮不算排队回合');
  assert.equal(feed(lc(A1, 'started')), null, '记录没有会话编号时不推');
});
await check('sessionHasQueuedWork:排队回合在跑(泵没结束)或有无终态 later 编号 → true;不带优先级的、已开始的、进程已结束的不算', () => {
  lg.__resetHandoffLedger();
  const sid = randomUUID(); const procs = new Map([['p1', { sessionId: sid, queuedTurn: false, pumpEnded: false }]]);
  assert.equal(sessionHasQueuedWork(procs, sid), false);
  assert.equal(sessionHasQueuedWork(procs, null), false);
  procs.get('p1').queuedTurn = true; assert.equal(sessionHasQueuedWork(procs, sid), true);
  procs.get('p1').pumpEnded = true; assert.equal(sessionHasQueuedWork(procs, sid), false);
  procs.get('p1').queuedTurn = false; procs.get('p1').pumpEnded = false;
  lg.registerSlot('p1', { sessionId: sid });
  const n = randomUUID(); lg.beginHandoff(n, { sessionId: sid, procId: 'p1' });
  assert.equal(sessionHasQueuedWork(procs, sid), false, '不带优先级的(并入)不算');
  const l = randomUUID(); lg.beginHandoff(l, { sessionId: sid, procId: 'p1', priority: 'later' });
  assert.equal(sessionHasQueuedWork(procs, sid), true, '无终态 later 编号');
  assert.equal(sessionHasQueuedWork(procs, randomUUID()), false, '别的会话不算');
  lg.noteLifecycle({ type: 'command_lifecycle', command_uuid: l, state: 'started' });
  assert.equal(sessionHasQueuedWork(procs, sid), false, '已开始的不算(之后靠排队回合标记)');
  const l2 = randomUUID(); lg.beginHandoff(l2, { sessionId: sid, procId: 'p1', priority: 'later' });
  lg.noteSlotEnded('p1');
  assert.equal(sessionHasQueuedWork(procs, sid), false, '所在进程泵已结束的不算');
});

console.log('[真实 chatRoute + 消息泵(SDK 桩)]');
// 桩的回合控制:提示里带 [W:名字] 的这一轮等闸开了才出回复。结果之后吐 afterStarted 里排着的 started(模拟命令行自己开始排队消息)。
const gates = new Map();
const gate = (name) => {
  if (!gates.has(name)) { let open; const p = new Promise((r) => { open = r; }); gates.set(name, { p, open }); }
  return gates.get(name);
};
const textOf = (input) => JSON.stringify(input?.message?.content ?? '');
// 第二批第 17 条:只有能力表含 msg_lifecycle_v1 的命令行才接受排队交付;本文件的桩模拟会发生命周期事件的命令行。
ctl.initCapabilities = ['msg_lifecycle_v1'];
ctl.reply = (input) => { const m = /\[W:([a-z0-9]+)\]/.exec(textOf(input)); return m ? gate(m[1]).p.then(() => 'ok') : 'ok'; };
const afterStarted = [];
ctl.afterResult = () => {
  const list = afterStarted.splice(0);
  return list.length ? (async function* () { for (const u of list) yield { type: 'command_lifecycle', command_uuid: u, state: 'started' }; })() : null;
};
const pushes = [];
clients.add({ readyState: 1, send: (msg) => { const o = JSON.parse(msg); if (o.type === 'queue-lifecycle') pushes.push(o); } });
const app = express(); app.use(express.json()); app.use('/api', chat.default);
const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
const api = async (path, body) => {
  const t0 = Date.now();
  const r = await fetch(`http://127.0.0.1:${server.address().port}/api${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { status: r.status, body: await r.json(), ms: Date.now() - t0 };
};
const BODY = (extra) => ({ prompt: 'x', cwd: WORK, model: 'r223-model', permissionMode: 'default', keepAlive: true, promptSuggestions: false, ...extra });
const QTR = { ok: false, code: 'queued-turn-running', error: '命令行正在处理排队的消息，这条消息留在队列中' };
const snap = (pid) => getActiveChatProcesses().find((p) => p.pid === pid);

let sid = null; let pid = null;
await check('持有无终态 later 编号时 POST /api/chat 立即 409 queued-turn-running:不等待、不起新进程、不打断在跑的那一轮', async () => {
  const first = await api('/chat', BODY({ prompt: '首条 [W:a]' }));
  assert.equal(first.status, 200, JSON.stringify(first.body));
  pid = first.body.pid;
  sid = await waitFor(() => snap(pid)?.sessionId, '拿到会话编号');
  const L1 = randomUUID();
  const q = await api('/chat/queue', { sessionId: sid, uuid: L1, content: '排队的 [W:q]' });
  assert.deepEqual([q.status, q.body], [200, { ok: true, accepted: true, pid }]);
  const calls = sdkCalls.length;
  const r = await api('/chat', BODY({ sessionId: sid, prompt: '又发一条' }));
  assert.deepEqual([r.status, r.body], [409, QTR]);
  assert.ok(r.ms < 1500, `应立即拒绝(${r.ms}ms),不进约 4 秒的等待段`);
  assert.equal(sdkCalls.length, calls, '没起新进程');
  assert.equal(sdkCalls.at(-1).inputs.some((m) => textOf(m).includes('又发一条')), false, '被拒的文字没交给命令行');
  assert.equal(snap(pid).busy, true, '首轮仍在跑(没被中止)');
  afterStarted.push(L1); // 首轮结果之后命令行开始 L1
});
await check('结果之后命令行开始 later 编号:空闲进程立即转忙(不等模型输出)、推 queue-lifecycle(kind:turn);这一轮在跑时同样 409;它的结果到了才放行', async () => {
  const L1 = afterStarted[0];
  gate('a').open();
  await waitFor(() => pushes.some((p) => p.uuid === L1 && p.state === 'started'), 'L1 的 started 推送');
  assert.deepEqual(pushes.find((p) => p.uuid === L1 && p.state === 'started'), { type: 'queue-lifecycle', sessionId: sid, pid, uuid: L1, state: 'started', kind: 'turn' });
  const s = snap(pid);
  assert.deepEqual([s.idle, s.busy], [false, true], 'started 一到进程就是忙的(L1 这一轮还在等闸,没有任何模型输出)');
  const calls = sdkCalls.length;
  const r = await api('/chat', BODY({ sessionId: sid, prompt: '排队回合在跑时又发' }));
  assert.deepEqual([r.status, r.body], [409, QTR]);
  assert.ok(r.ms < 1500, `应立即拒绝(${r.ms}ms)`);
  const internal = await startInternalTurn(BODY({ sessionId: sid, prompt: '跨会话' }), { source: 'r223-unit' });
  assert.equal(internal.body.code, 'CHAT_SESSION_BUSY', '内部回合照它的约定回会话正忙(由调度退回排队)');
  assert.equal(sdkCalls.length, calls, '没起新进程');
  gate('q').open();
  await waitFor(() => snap(pid)?.idle, 'L1 这一轮结束、进程转空闲');
  const ok = await api('/chat', BODY({ sessionId: sid, prompt: '这一轮结束后再发' }));
  assert.deepEqual([ok.status, ok.body.pid], [200, pid], '排队那一轮结束后照常复用同一个进程');
  assert.equal(sdkCalls.length, calls, '复用,不另起进程');
});

console.log('[第三批第 27 条:冷启动 init 之前的交付]');
await check('命令行先吐钩子事件、迟迟才到 init:这期间交付照常推入(200)并记账本;init 不带能力表 → 之后的交付 409 native-queue-unsupported;先收下的那条不挡这一轮之后的 POST /api/chat', async () => {
  const initGate = gate('init27');
  const prevCaps = ctl.initCapabilities;
  ctl.initCapabilities = undefined; // init 里没有能力表(旧版命令行)
  ctl.beforeInit = () => (async function* () { yield { type: 'system', subtype: 'hook_started', hook_name: 'SessionStart:startup' }; await initGate.p; })();
  try {
    const sid27 = randomUUID();
    const first = await api('/chat', BODY({ sessionId: sid27, prompt: '冷启动首条 [W:c27]' }));
    assert.equal(first.status, 200, JSON.stringify(first.body));
    const pid27 = first.body.pid;
    const rec = sdkCalls.at(-1);
    const L = randomUUID();
    const q = await api('/chat/queue', { sessionId: sid27, uuid: L, content: '启动期间排队' });
    assert.deepEqual([q.status, q.body], [200, { ok: true, accepted: true, pid: pid27 }], 'init 之前照常交付');
    assert.equal(lg.handoffStateOf(L).known, true, '记了账本');
    initGate.open();
    await waitFor(() => lg.pendingHandoffs({ sessionId: sid27, priority: 'later', excludeNoLifecycle: true }).length === 0, 'init 到达、这条被认作不会有终态');
    const q2 = await api('/chat/queue', { sessionId: sid27, uuid: randomUUID(), content: 'init 之后再排' });
    assert.deepEqual([q2.status, q2.body], [409, { ok: false, code: 'native-queue-unsupported', error: '当前命令行版本不支持排队交付，消息留在本地排队', pid: pid27 }], 'init 里没有能力表 → 按旧版');
    gate('c27').open();
    await waitFor(() => rec.inputs.length >= 2, '命令行在这一轮之后自己处理先收下的那条');
    await sleep(300);
    await waitFor(() => snap(pid27)?.idle, '两轮都结束、进程转空闲');
    const again = await api('/chat', BODY({ sessionId: sid27, prompt: '之后再发' }));
    assert.deepEqual([again.status, again.body.pid], [200, pid27], '不因那条无终态的 later 编号回 409 queued-turn-running,照常复用');
  } finally {
    ctl.beforeInit = undefined;
    ctl.initCapabilities = prevCaps;
    initGate.open();
    gate('c27').open();
  }
});

closeAllPersistentProcesses();
await new Promise((resolve) => server.close(resolve));
rmSync(TMP, { recursive: true, force: true }); // 只删本次 mkdtemp 建的临时目录
const failed = results.filter((ok) => !ok).length;
console.log(`\ncheck-r223-queue-lifecycle: ${results.length - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
