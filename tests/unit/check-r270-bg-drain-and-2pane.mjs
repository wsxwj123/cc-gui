#!/usr/bin/env node
// r270 (R196-VERIFY + R198-2PANE): 后台排空受理核对加固 + 同页双屏同会话防互踢 锁定测试
import assert from 'node:assert/strict';
import fs from 'node:fs';

// 模拟浏览器 localStorage 供 sessionStore 导入
const ls = new Map();
globalThis.localStorage = {
  getItem: (k) => (ls.has(k) ? ls.get(k) : null),
  setItem: (k, v) => { ls.set(k, String(v)); },
  removeItem: (k) => { ls.delete(k); },
};

const { useStore, RUN_ID } = await import('../../client/src/stores/sessionStore.js');
const { createBackgroundDrainer } = await import('../../client/src/utils/backgroundDrain.js');
const reattachMod = await import('../../client/src/utils/reattach.js');

let clock = 1_000_000;
const item = (queueId, extra = {}) => ({
  queueId, text: `msg ${queueId}`, queuedAt: 1, runId: RUN_ID,
  owner: { cwd: '/w/a', projectHash: '-w-a', histMsg: null }, ...extra,
});
const proc = (sid, extra = {}) => ({ kind: 'chat-process', pid: 'p1', sessionId: sid, stoppable: true, status: 'streaming', ...extra });
const flush = async () => { for (let i = 0; i < 8; i += 1) await Promise.resolve(); };

function resetStore(queues) {
  useStore.setState({
    messageQueue: queues, orphanDraftQueues: {}, permissionModeBySession: {}, modelBySession: {}, permissionMode: 'default',
    currentProvider: { providerHint: 'anthropic' }, autoAuditStatus: { official: true, enabled: false }, remoteControlled: {},
    lastProviderBySession: {}, pendingDeleteSessions: new Set(), availableModels: [], customModels: [], currentModel: 'm-global',
    context1mBySession: {}, providerEpoch: 0, persistentChat: true, maxBudgetUsd: 0, genuiRender: true,
  });
}

let passed = 0;

// T1 (R196-VERIFY): accept() 核对不到 pid 进程时不直接删除，保留在途；后续 poll 核对到再删或报错；兜底超时无确认转 delivery-unconfirmed
{
  resetStore({ S1: [item('q1')] });
  let pollCb = null;
  const drainer = createBackgroundDrainer({
    subscribe: (cb) => { pollCb = cb; return () => { pollCb = null; }; },
    fetchFresh: async () => ({ agents: [] }), // 受理后 fetchFresh 查不到 pid 进程
    store: useStore,
    runId: RUN_ID,
    postChat: async () => ({ status: 200, body: { ok: true, pid: 'p-ghost' } }),
    getServerEpoch: async () => 'ep-1',
    now: () => clock,
    fallbackTimeoutMs: 120_000,
  });
  drainer.start();
  pollCb({ agents: [] });
  await drainer.whenIdle();
  await flush();

  // 关键：!proc 时绝不能悄悄删掉条目
  const afterAccept = useStore.getState().messageQueue.S1 || [];
  assert.equal(afterAccept.length, 1, 'accept 核对不到进程时不得直接删掉排队条目');
  assert.equal(afterAccept[0].steerState, 'bg-sending');
  assert.equal(afterAccept[0].bgAcceptedPid, 'p-ghost');

  // 情况 A：后续轮询查到同 pid 属于别的会话 -> 立即转 session-mismatch 复核
  pollCb({ agents: [proc('OTHER_SID', { pid: 'p-ghost' })] });
  await flush();
  const afterMismatch = useStore.getState().messageQueue.S1 || [];
  assert.equal(afterMismatch.length, 1);
  assert.equal(afterMismatch[0].steerState, 'needs-review');
  assert.equal(afterMismatch[0].holdReason?.code, 'session-mismatch');
  drainer.stop();

  // 情况 B：后续轮询查到同 pid 属于本会话 -> 确认无误后才删除
  resetStore({ S2: [item('q2')] });
  let pollCb2 = null;
  const drainer2 = createBackgroundDrainer({
    subscribe: (cb) => { pollCb2 = cb; return () => { pollCb2 = null; }; },
    fetchFresh: async () => ({ agents: [] }),
    store: useStore,
    runId: RUN_ID,
    postChat: async () => ({ status: 200, body: { ok: true, pid: 'p-ok' } }),
    getServerEpoch: async () => 'ep-1',
    now: () => clock,
    fallbackTimeoutMs: 120_000,
  });
  drainer2.start();
  pollCb2({ agents: [] });
  await drainer2.whenIdle();
  await flush();
  assert.equal((useStore.getState().messageQueue.S2 || []).length, 1, '未核对到前保持在途');
  pollCb2({ agents: [proc('S2', { pid: 'p-ok' })] });
  await flush();
  assert.equal((useStore.getState().messageQueue.S2 || []).length, 0, '后续轮询核对到匹配进程后移除');
  drainer2.stop();

  // 情况 C：一直核对不到进程直至兜底超时 -> 转 delivery-unconfirmed 复核，绝不静默删
  resetStore({ S3: [item('q3')] });
  let pollCb3 = null;
  const drainer3 = createBackgroundDrainer({
    subscribe: (cb) => { pollCb3 = cb; return () => { pollCb3 = null; }; },
    fetchFresh: async () => ({ agents: [] }),
    store: useStore,
    runId: RUN_ID,
    postChat: async () => ({ status: 200, body: { ok: true, pid: 'p-lost' } }),
    getServerEpoch: async () => 'ep-1',
    now: () => clock,
    fallbackTimeoutMs: 120_000,
  });
  drainer3.start();
  pollCb3({ agents: [] });
  await drainer3.whenIdle();
  await flush();
  clock += 120_001;
  pollCb3({ agents: [] });
  await flush();
  const afterTimeout = useStore.getState().messageQueue.S3 || [];
  assert.equal(afterTimeout.length, 1, '兜底超时且未确认送达时不得静默删除');
  assert.equal(afterTimeout[0].steerState, 'needs-review');
  assert.equal(afterTimeout[0].holdReason?.code, 'delivery-unconfirmed');
  drainer3.stop();
  passed += 1;
}

// T2 (R198-2PANE): 同页活跃流登记 + nextReattachGuard 抑制同页另一窗格抢占接流
{
  assert.equal(typeof reattachMod.registerActivePaneStream, 'function', 'reattach.js 须导出 registerActivePaneStream');
  assert.equal(typeof reattachMod.hasOtherActivePaneStream, 'function', 'reattach.js 须导出 hasOtherActivePaneStream');

  const paneA = Symbol('pane-a');
  const paneB = Symbol('pane-b');
  const sid = 'sess-2pane';

  assert.equal(reattachMod.hasOtherActivePaneStream(sid, paneA), false);
  assert.equal(reattachMod.hasOtherActivePaneStream(sid, paneB), false);

  // Pane A 发起本地流
  const unregA = reattachMod.registerActivePaneStream(sid, paneA);
  assert.equal(reattachMod.hasOtherActivePaneStream(sid, paneA), false, '自己不算别的窗格');
  assert.equal(reattachMod.hasOtherActivePaneStream(sid, paneB), true, 'Pane B 应看到同页 Pane A 正在直播该会话');

  // Pane B 收到 backgroundPid 时，因 otherPaneStreaming=true 不发起 auto-reattach，且不焊死 guard
  const rB = reattachMod.nextReattachGuard({ guard: null, backgroundPid: '9001', streaming: false, otherPaneStreaming: true });
  assert.equal(rB.reattach, false, '同页已有另一格在流时不得抢占 auto-reattach');
  assert.equal(rB.guard, null, '不应把 guard 焊死，以便 Pane A 切走/释放后 Pane B 可接上');

  // Pane A 注销（切走或流结束）后，若回合仍在后台跑，Pane B 可正常接上
  unregA();
  unregA(); // 幂等
  assert.equal(reattachMod.hasOtherActivePaneStream(sid, paneB), false);
  const rB2 = reattachMod.nextReattachGuard({ guard: rB.guard, backgroundPid: '9001', streaming: false, otherPaneStreaming: false });
  assert.equal(rB2.reattach, true, 'Pane A 释放后 Pane B 应能正常接上后台流');

  // T3 (r273): 释放通知须携带 releasedToken，且 App.jsx 订阅方忽略自身释放及 backgroundPid 为空窗口
  const events = [];
  const unsub = reattachMod.subscribeActivePaneStreams((k, tok) => events.push([k, tok]));
  const unregSelf = reattachMod.registerActivePaneStream('sess-self', paneA);
  unregSelf();
  unsub();
  assert.deepEqual(events, [['sess-self', paneA]], '释放通知必须携带被释放窗格的 paneToken');

  // App.jsx 源码接线核实
  const appSrc = fs.readFileSync(new URL('../../client/src/App.jsx', import.meta.url), 'utf8');
  assert.match(appSrc, /registerActivePaneStream/, 'App.jsx 须在本地流期间登记活跃窗格流');
  assert.match(appSrc, /hasOtherActivePaneStream/, 'App.jsx 须在 auto-reattach 中检查同页其他活跃窗格流');
  assert.match(appSrc, /otherPaneStreaming/, 'App.jsx 须把 otherPaneStreaming 传给 nextReattachGuard');
  const subIdx = appSrc.indexOf('subscribeActivePaneStreams((k, releasedToken) => {');
  assert.ok(subIdx >= 0, 'App.jsx 须在 subscribeActivePaneStreams 回调中接收 releasedToken');
  const subBody = appSrc.slice(subIdx, appSrc.indexOf('}), [paneStreamWatchKey]);', subIdx));
  assert.match(subBody, /releasedToken === paneStreamTokenRef\.current/, 'subscribeActivePaneStreams 回调须忽略自身窗格释放通知，防冲毁 takeover 闩锁');
  assert.match(subBody, /!backgroundPidRef\.current/, 'subscribeActivePaneStreams 回调须仅在存在 backgroundPid 时才唤醒 attachRetryNonce');
  passed += 1;
}

console.log(`check-r270-bg-drain-and-2pane: PASS (${passed} groups)`);
