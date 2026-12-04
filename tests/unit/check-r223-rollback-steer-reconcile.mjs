#!/usr/bin/env node
// r223(接口 3.9.7、3.9.8;方案 1.6):回退并入气泡时,停回合撤回排队发出的 cancelled 推送若没收到(推送通道断过),
// 重连后这条并入条目转待核对、核对结论为全部已取消 → 转回本地待发。这条路径也要像 cancelled 推送那样记下交过的编号
// (formerDeliveryUuids),回退收尾时 dropRolledBackSteer 才认得出它、丢掉它;否则它会被排空 / 交付器再发一遍。
// 真 import client/src/stores/sessionStore.js,核对接口用假 fetch 应答。
// node tests/unit/check-r223-rollback-steer-reconcile.mjs
import assert from 'node:assert/strict';

const storage = new Map();
globalThis.localStorage = {
  getItem: (k) => storage.get(k) ?? null,
  setItem: (k, v) => { storage.set(k, String(v)); },
  removeItem: (k) => { storage.delete(k); },
  key: (i) => [...storage.keys()][i] ?? null,
  get length() { return storage.size; },
};
let statusItems = [];
const statusCalls = [];
globalThis.fetch = async (url, init) => {
  if (url !== '/api/chat/queue/status') throw new TypeError(`本单测只应答核对接口:${url}`);
  statusCalls.push(JSON.parse(init.body));
  return { status: 200, json: async () => ({ ok: true, sessionQuiet: true, busyBy: null, items: statusItems }) };
};
const { useStore } = await import('../../client/src/stores/sessionStore.js');
const { firstDrainableIndex } = await import('../../client/src/utils/steerQueue.js');

let checks = 0;
const eq = (a, b, m) => { assert.deepEqual(a, b, m); checks++; };
const ok = (c, m) => { assert.ok(c, m); checks++; };
const st = () => useStore.getState();
const q = (sid) => st().messageQueue[sid] || [];
const seed = (sid, list) => useStore.setState((s) => ({ messageQueue: { ...s.messageQueue, [sid]: list } }));
const persisted = (sid) => JSON.parse(storage.get('cgui-message-queue') || '{}')[sid] || [];
const U = (n) => `${String(n).padStart(8, '0')}-0000-4000-8000-0000000000bb`;
const steering = (id, uuid, prev = []) => ({ queueId: id, text: id, queuedAt: 1, delivery: { uuid, prev, mode: 'now', pid: '7', at: 1000, state: 'steering' } });

// ── 1. 推送没收到:重连转待核对 → 核对全部已取消 → 本地待发并记下编号 → 回退收尾按并入编号认出、丢掉 ──
{
  const sid = 's-rbr1';
  seed(sid, [steering('s', U(1), [U(9)]), { queueId: 'l', text: 'l', queuedAt: 2 }]);
  ok(st().markAllQueuedForReconcile() >= 1, '推送通道重连:steering 条目转待核对');
  eq(q(sid)[0].delivery.state, 'reconcile', '并入条目此刻待核对');
  statusItems = [{ uuid: U(1), verdict: 'cancelled' }, { uuid: U(9), verdict: 'cancelled' }];
  eq(await st().reconcileQueue(sid, { cwd: '/w' }), { retryInMs: null }, '核对有结论');
  eq(statusCalls.at(-1).uuids, [U(1), U(9)], '核对带上当前编号与 prev');
  const s = q(sid).find((it) => it.queueId === 's');
  ok(s && !s.delivery, '全部已取消 → 去掉 delivery,转本地待发');
  eq(s.formerDeliveryUuids, [U(1), U(9)], '记下交过的编号(当前编号与 prev),与 cancelled 推送相同');
  eq(persisted(sid).find((it) => it.queueId === 's')?.formerDeliveryUuids, [U(1), U(9)], '记下的编号随条目落盘');
  eq(firstDrainableIndex(q(sid)), 0, '前提:不丢掉它,它就是下一条要发出的本地待发条目(回退之后会再发一遍)');
  eq(st().dropRolledBackSteer(sid, U(1).toUpperCase()), true, '回退收尾按并入编号认出它(大小写不敏感)');
  eq(q(sid).map((it) => it.queueId), ['l'], '只丢那一条,别的排队条目不动');
  eq(persisted(sid).map((it) => it.queueId), ['l'], '本地副本同步删掉');
}

// ── 2. 按 prev 里的旧编号也认得出(⚡ 并入换过编号的条目,气泡可能记的是旧编号)──
{
  const sid = 's-rbr2';
  seed(sid, [{ ...steering('s', U(21), [U(20)]), delivery: { ...steering('s', U(21), [U(20)]).delivery, state: 'reconcile' } }]);
  statusItems = [{ uuid: U(21), verdict: 'cancelled' }, { uuid: U(20), verdict: 'cancelled' }];
  await st().reconcileQueue(sid, { cwd: '/w' });
  eq(st().dropRolledBackSteer(sid, U(20)), true, '按 prev 里的旧编号认出并丢掉');
  eq(q(sid), [], '队列为空');
}

// ── 3. 记下的编号有上限:已记满 8 个时保留最近的(已记的在前、这次的在后)──
{
  const sid = 's-rbr3';
  const old = Array.from({ length: 8 }, (_, i) => U(300 + i));
  seed(sid, [{ ...steering('s', U(399)), formerDeliveryUuids: old, delivery: { ...steering('s', U(399)).delivery, state: 'reconcile' } }]);
  statusItems = [{ uuid: U(399), verdict: 'cancelled' }];
  await st().reconcileQueue(sid, { cwd: '/w' });
  const former = q(sid)[0].formerDeliveryUuids;
  eq(former.length, 8, '最多记 8 个');
  eq(former.at(-1), U(399), '这次的编号在最后(保留最近的)');
  eq(former[0], U(301), '最早的一个被挤掉');
}

console.log(`check-r223-rollback-steer-reconcile: ${checks} 项全部通过`);
