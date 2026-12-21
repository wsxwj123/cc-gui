// r217(接口 3.2、3.3):后台排空发送遇到「回退没有生效」—— 500 CHAT_START_FAILED 且带 rewindCleared(带回退点启动即退出,
// 服务端已删掉回退点)—— 不再重发(再发就接在回退前的对话后面),条目留在排队栏转复核,原因文字是 3.2 的黄字。
//   P 纯函数:classifyBgSendResponse 新分支(首发、重发两个阶段);不带 rewindCleared 的 500 照旧可重试;holdReasonText 新原因码。
//   C 控制器(backgroundDrain 真跑,假定时器):首发遇到 → 只发一次、转复核、通知 onRewindCleared、不留言;不带 → 照旧退避后重发;
//     504 之后的同号查询遇到 → 同样转复核。
import assert from 'node:assert/strict';

const storage = new Map();
globalThis.localStorage = {
  getItem: (k) => storage.get(k) ?? null, setItem: (k, v) => { storage.set(k, String(v)); }, removeItem: (k) => { storage.delete(k); },
  key: (i) => [...storage.keys()][i] ?? null, get length() { return storage.size; },
};
const { classifyBgSendResponse: classify, holdReasonText, createBackgroundDrainer } = await import('../../client/src/utils/backgroundDrain.js');
const { useStore, RUN_ID } = await import('../../client/src/stores/sessionStore.js');
const { REWIND_CLEARED_NOTICE } = await import('../../client/src/utils/historyOps.js');

let checks = 0;
const eq = (a, b, m) => { assert.deepEqual(a, b, m); checks++; };
const NOTICE = '回退没有生效：命令行没有按回退点续接，对话已恢复为回退前的内容，这条消息没有发出。';
const rc500 = (sessionId) => ({ status: 500, body: { ok: false, code: 'CHAT_START_FAILED', error: '起不来', rewindCleared: { sessionId, detail: 'boom' } } });

// ── P 纯函数 ──────────────────────────────────────────────────────────────────────────
{
  const RC = { sessionId: 'S-1', detail: 'boom' };
  eq([classify('first', 500, { ok: false, code: 'CHAT_START_FAILED', rewindCleared: RC }), classify('resend', 500, { code: 'CHAT_START_FAILED', rewindCleared: RC })],
    ['rewind-cleared', 'rewind-cleared'], 'P:500 CHAT_START_FAILED 带 rewindCleared → 新的一类(两个阶段都是)');
  eq([classify('first', 500, { code: 'CHAT_START_FAILED' }), classify('first', 500, { code: 'CHAT_START_FAILED', rewindCleared: null }), classify('resend', 500, { code: 'CHAT_START_FAILED' })],
    ['retryable', 'retryable', 'retryable'], 'P:不带 rewindCleared 的 500 CHAT_START_FAILED 照旧可重试');
  eq([classify('first', 503, { code: 'TURN_CAPACITY', rewindCleared: RC }), classify('first', 500, { code: 'OTHER', rewindCleared: RC })],
    ['retryable', 'ambiguous'], 'P:别的状态码 / 代码带了 rewindCleared 也按原分类');
  eq(REWIND_CLEARED_NOTICE, NOTICE, 'P:窗格发送那句黄字(接口 3.2 逐字)');
  eq([holdReasonText('rewind-cleared'), holdReasonText('rewind-cleared', 'x')], [NOTICE, NOTICE], 'P 文案:复核原因 rewind-cleared = 同一句黄字,detail 不进文案');
}

// ── C 控制器 ─────────────────────────────────────────────────────────────────────────
let clock = 10_000_000;
let timers = [];
let tid = 0;
const flush = async () => { for (let i = 0; i < 30; i++) await new Promise((r) => setImmediate(r)); };
async function advance(ms) {
  const end = clock + ms;
  for (;;) {
    await flush();
    timers.sort((a, b) => a.at - b.at);
    const t = timers[0];
    if (!t || t.at > end) break;
    timers.shift(); clock = t.at; t.fn();
  }
  clock = end;
  await flush();
}
const proc = (sessionId, extra = {}) => ({ kind: 'chat-process', pid: 'p-' + sessionId, sessionId, stoppable: true, status: 'idle', ...extra });
function makeEnv({ responder }) {
  const env = { posts: [], notices: [], cleared: [], accepted: null };
  env.drainer = createBackgroundDrainer({
    subscribe: (cb) => { env.cb = cb; return () => { env.cb = null; }; },
    fetchFresh: async () => ({
      agents: env.accepted ? [{ kind: 'chat-process', pid: env.accepted.pid, sessionId: env.accepted.sessionId, stoppable: true, status: 'streaming' }] : [],
    }),
    store: useStore, runId: RUN_ID,
    postChat: async (body) => {
      env.posts.push(JSON.parse(JSON.stringify(body)));
      const r = responder(body, env.posts.length);
      if (r?.status === 200 && r?.body?.pid != null) env.accepted = { sessionId: body.sessionId, pid: String(r.body.pid) };
      return r;
    },
    getServerEpoch: async () => 'ep-1', clearServerEpoch: () => {},
    now: () => clock,
    setTimer: (fn, ms) => { const id = ++tid; timers.push({ at: clock + ms, fn, id }); return id; },
    clearTimer: (id) => { timers = timers.filter((t) => t.id !== id); },
    newTurnId: (() => { let n = 0; return () => `bg-t${++n}`; })(),
    leaveNotice: (k, text) => env.notices.push([k, text]),
    onRewindCleared: (k, info) => env.cleared.push([k, info]),
  });
  env.drainer.start();
  env.poll = async (agents = []) => { env.cb({ agents }); await flush(); };
  return env;
}
const item = (queueId) => ({ queueId, text: `msg ${queueId}`, queuedAt: 1, runId: RUN_ID, owner: { cwd: '/w/a', projectHash: '-w-a', histMsg: null } });
function seed(queues) {
  timers = [];
  useStore.setState({
    messageQueue: queues, orphanDraftQueues: {}, permissionModeBySession: {}, modelBySession: {}, permissionMode: 'bypassPermissions',
    currentProvider: { providerHint: 'anthropic' }, autoAuditStatus: { official: true, enabled: false }, remoteControlled: {},
    lastProviderBySession: {}, pendingDeleteSessions: new Set(), availableModels: [], customModels: [], currentModel: 'm-global',
    context1mBySession: {}, providerEpoch: 0, persistentChat: true, maxBudgetUsd: 0, genuiRender: true,
  });
}
const q = (k) => useStore.getState().messageQueue[k] || [];

{ // C1 首发遇到:只发一次,队首转复核(原因码 rewind-cleared),后面的不动;通知 onRewindCleared(用应答里的会话编号);不另留言
  seed({ R1: [item('a'), item('b')] });
  const env = makeEnv({ responder: () => rc500('R1') });
  await env.poll();
  eq(env.posts.length, 1, 'C1:发出一次');
  const h = q('R1')[0];
  eq([h.queueId, h.steerState, h.holdReason?.code, h.holdReason?.detail, q('R1')[1].steerState, q('R1').length], ['a', 'needs-review', 'rewind-cleared', undefined, undefined, 2],
    'C1:队首留在排队栏转复核,后面的不动');
  eq(holdReasonText(h.holdReason.code, h.holdReason.detail), NOTICE, 'C1:排队栏显示的复核原因 = 接口 3.2 的黄字');
  eq(env.cleared, [['R1', { sessionId: 'R1' }]], 'C1:通知 onRewindCleared 一次');
  await advance(60_000); await env.poll(); await advance(60_000); await env.poll();
  eq([env.posts.length, env.notices], [1, []], 'C1:不重发、不另留言(复核挡住整条队列)');
  env.drainer.stop();
}
{ // C2 应答里没有会话编号:通知时用队列键
  seed({ R2: [item('a')] });
  const env = makeEnv({ responder: () => ({ status: 500, body: { ok: false, code: 'CHAT_START_FAILED', rewindCleared: { detail: 'boom' } } }) });
  await env.poll();
  eq([q('R2')[0].holdReason?.code, env.cleared], ['rewind-cleared', [['R2', { sessionId: 'R2' }]]], 'C2:没有 sessionId → 用队列键');
  env.drainer.stop();
}
{ // C3 不带 rewindCleared 的 500:行为不变 —— 退回普通排队(不写原因、不通知),5 秒后重发
  seed({ R3: [item('a')] });
  const env = makeEnv({ responder: (b, n) => (n === 1 ? { status: 500, body: { ok: false, code: 'CHAT_START_FAILED', error: '起不来' } } : { status: 200, body: { ok: true, pid: 'p3' } }) });
  await env.poll();
  eq([env.posts.length, q('R3')[0].steerState, q('R3')[0].holdReason], [1, undefined, undefined], 'C3:首发失败 → 退回普通排队');
  await advance(5000); await env.poll();
  eq([env.posts.length, q('R3'), env.cleared], [2, [], []], 'C3:5 秒后重发、收下后移除,不通知');
  env.drainer.stop();
}
{ // C4 504 之后的同号查询遇到(服务端已无记录、按新请求带回退点启动即退出):同样转复核,不按「结果不明」说
  seed({ R4: [item('a')] });
  const env = makeEnv({ responder: (b, n) => (n === 1 ? { status: 504, body: { ok: false, code: 'CHAT_START_TIMEOUT', pid: 'p4' } } : rc500('R4')) });
  await env.poll();
  eq([q('R4')[0].steerState, q('R4')[0].bgStartTimedOut], ['bg-sending', true], 'C4:504 → 保持在途');
  await env.poll([proc('R4', { pid: 'p4', status: 'idle' })]);
  eq([env.posts.length, q('R4')[0].steerState, q('R4')[0].holdReason?.code, env.cleared], [2, 'needs-review', 'rewind-cleared', [['R4', { sessionId: 'R4' }]]],
    'C4:查询遇到 → 复核 rewind-cleared,通知一次');
  await advance(60_000); await env.poll();
  eq(env.posts.length, 2, 'C4:不再发');
  env.drainer.stop();
}

console.log(`✓ check-r217-drain:${checks} 项断言全部通过`);
setTimeout(() => process.exit(process.exitCode || 0), 50).unref();
