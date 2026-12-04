#!/usr/bin/env node
// r26-B3 原哨兵:reattach / 转后台中途的历史刷新把 accepted 未落盘条目误判 needs-review → 落盘宽限(RECONCILE_GRACE_MS)。
// r223 改写:旧 ⚡ 的未定态(prepareSteer → settleSteer accepted / ambiguous / explicit-reject)与回合收尾对账
// (reconcileSteered / reconcileSteerQueue / steerStillInFlight / steerWindowJudge / isSteered / RECONCILE_GRACE_MS)
// 已按 PLAN 1.4 第 2 条删除:并入改为交给命令行(delivery.state 为 steering),结局由命令行推送决定,不再有「等落盘宽限」。
// 本文件改为删除哨兵:①这些导出与状态库方法不再存在;②settleSteer 只认 'kept',其余结局原样不动、不写 acceptedAt。
// Run: node tests/unit/check-r26-steer-reconcile-grace.mjs
import assert from 'node:assert/strict';

const storage = new Map();
globalThis.localStorage = {
  getItem: (key) => storage.get(key) ?? null,
  setItem: (key, value) => { storage.set(key, String(value)); },
  removeItem: (key) => { storage.delete(key); },
};

const steerQueue = await import('../../client/src/utils/steerQueue.js');
const { useStore } = await import('../../client/src/stores/sessionStore.js');

// ① 旧对账与宽限的导出、旧 ⚡ 入口与对账方法都已删
for (const name of ['reconcileSteered', 'RECONCILE_GRACE_MS', 'steerStillInFlight', 'steerWindowJudge', 'isSteered']) {
  assert.equal(name in steerQueue, false, `r223: steerQueue.js 不再导出 ${name}`);
}
for (const name of ['prepareSteer', 'reconcileSteerQueue']) {
  assert.equal(name in useStore.getState(), false, `r223: 状态库不再有 ${name}`);
}

// ② settleSteer 只认 'kept'
{
  useStore.setState({ messageQueue: {} });
  const item = useStore.getState().enqueueMessage('sess-grace', { text: 'x', queuedAt: 1 });
  for (const outcome of ['accepted', 'ambiguous', 'explicit-reject', 'unknown']) {
    useStore.getState().settleSteer('sess-grace', item.queueId, outcome);
    const cur = useStore.getState().messageQueue['sess-grace'][0];
    assert.equal(cur.steerState, undefined, `r223: settleSteer('${outcome}') 不再改条目`);
    assert.equal(cur.acceptedAt, undefined, `r223: settleSteer('${outcome}') 不写 acceptedAt`);
  }
  const review = { ...useStore.getState().messageQueue['sess-grace'][0], steerId: 'steer-r', steerState: 'needs-review', attemptWasAmbiguous: true };
  useStore.setState({ messageQueue: { 'sess-grace': [review] } });
  useStore.getState().settleSteer('sess-grace', review.queueId, 'kept');
  const kept = useStore.getState().messageQueue['sess-grace'][0];
  assert.equal(kept.steerState, 'kept', "r223: settleSteer('kept') 仍是「保留不发」");
  assert.equal(kept.attemptWasAmbiguous, false, "r223: 'kept' 清掉 attemptWasAmbiguous(不再是挡板)");
  assert.equal(steerQueue.isSteerBarrier(kept), false, "r223: 'kept' 不挡队列");
}

console.log('PASS check-r26-steer-reconcile-grace');
