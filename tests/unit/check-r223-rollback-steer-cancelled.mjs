// r223(接口 3.9.5、3.9.8;方案 1.6):回退并入气泡时,停回合撤回排队(cancelQueued)发出的 cancelled 推送可能先于回退收尾到达,
// 把那条 steering 条目转回本地待发。回退成功后 dropRolledBackSteer 按并入编号(交付编号)仍要认出它、同样丢掉,
// 不让它之后被排空 / 交付器再发一遍。真 import client/src/stores/sessionStore.js。
// node tests/unit/check-r223-rollback-steer-cancelled.mjs
import assert from 'node:assert/strict';

const storage = new Map();
globalThis.localStorage = {
  getItem: (k) => storage.get(k) ?? null,
  setItem: (k, v) => { storage.set(k, String(v)); },
  removeItem: (k) => { storage.delete(k); },
  key: (i) => [...storage.keys()][i] ?? null,
  get length() { return storage.size; },
};
globalThis.fetch = async () => { throw new TypeError('本单测不发请求'); };
const { useStore } = await import('../../client/src/stores/sessionStore.js');

let checks = 0;
const eq = (a, b, m) => { assert.deepEqual(a, b, m); checks++; };
const ok = (c, m) => { assert.ok(c, m); checks++; };
const st = () => useStore.getState();
const q = (sid) => st().messageQueue[sid] || [];
const seed = (sid, list) => useStore.setState((s) => ({ messageQueue: { ...s.messageQueue, [sid]: list } }));
const persisted = (sid) => JSON.parse(storage.get('cgui-message-queue') || '{}')[sid] || [];
const U = (n) => `${String(n).padStart(8, '0')}-0000-4000-8000-0000000000aa`;
const D = (id, uuid, state, extra = {}) => ({ queueId: id, text: id, queuedAt: 1, delivery: { uuid, prev: [], mode: 'later', pid: null, at: 1000, state, ...extra } });

// ── 1. cancelled 推送先到:steering 条目转回本地待发,记下交过的编号;回退收尾按并入编号仍认得出、丢掉 ──
{
  const sid = 's-rb1';
  seed(sid, [D('s', U(1), 'steering', { mode: 'now', prev: [U(9)] }), D('q', U(2), 'queued')]);
  eq(st().applyQueueLifecycle({ sessionId: sid, uuid: U(1), state: 'cancelled' }).action, 'local', '被动取消 → 本地待发');
  const s = q(sid).find((it) => it.queueId === 's');
  ok(s && !s.delivery, '去掉 delivery');
  eq(s.formerDeliveryUuids, [U(1), U(9)], '记下交过的编号(当前编号与 prev)');
  ok(persisted(sid).find((it) => it.queueId === 's')?.formerDeliveryUuids?.includes(U(1)), '记下的编号随条目落盘');
  eq(st().dropRolledBackSteer(sid, U(1).toUpperCase()), true, '按并入编号认出转回本地待发的那条(大小写不敏感)');
  eq(q(sid).map((it) => it.queueId), ['q'], '只丢那一条,别的排队条目不动');
  eq(persisted(sid).map((it) => it.queueId), ['q'], '本地副本同步删掉');
}

// ── 2. 回退收尾先到(条目还是 steering):照旧按交付编号丢掉;之后到的 cancelled 推送找不到条目、忽略 ──
{
  const sid = 's-rb2';
  seed(sid, [D('s', U(11), 'steering', { mode: 'now' })]);
  eq(st().dropRolledBackSteer(sid, U(11)), true, '还在 steering 时按交付编号丢掉');
  eq(st().applyQueueLifecycle({ sessionId: sid, uuid: U(11), state: 'cancelled' }).action, 'ignored', '之后的 cancelled 推送忽略');
  eq(q(sid), [], '队列为空');
}

// ── 3. 不误伤:编号对不上的本地待发不动;已再次交付(带新 delivery)的不按旧编号移除;认领中 / 后台在途照旧不动 ──
{
  const sid = 's-rb3';
  seed(sid, [
    { queueId: 'plain', text: 'plain', queuedAt: 1 },
    { ...D('again', U(22), 'queued'), formerDeliveryUuids: [U(21)] },
    { queueId: 'claim', text: 'claim', queuedAt: 2, claimDraft: true, formerDeliveryUuids: [U(23)] },
    { queueId: 'bg', text: 'bg', queuedAt: 3, steerState: 'bg-sending', formerDeliveryUuids: [U(24)] },
  ]);
  eq(st().dropRolledBackSteer(sid, U(20)), false, '编号对不上:不动');
  eq(st().dropRolledBackSteer(sid, U(21)), false, '已再次交付的不按旧编号移除(命令行那份还在,只删本地会漏撤回)');
  eq(st().dropRolledBackSteer(sid, U(23)), false, '认领中的不动');
  eq(st().dropRolledBackSteer(sid, U(24)), false, '后台排空在途的不动');
  eq(q(sid).map((it) => it.queueId).sort(), ['again', 'bg', 'claim', 'plain'], '四条都还在');
}

// ── 4. 反复被动取消:记下的编号有上限,保留最近的 ──
{
  const sid = 's-rb4';
  seed(sid, [D('s', U(100), 'queued')]);
  st().applyQueueLifecycle({ sessionId: sid, uuid: U(100), state: 'cancelled' });
  for (let n = 101; n < 112; n += 1) {
    const it = q(sid)[0];
    seed(sid, [{ ...it, delivery: { uuid: U(n), prev: [], mode: 'later', pid: null, at: 1000, state: 'queued' } }]);
    st().applyQueueLifecycle({ sessionId: sid, uuid: U(n), state: 'cancelled' });
  }
  const former = q(sid)[0].formerDeliveryUuids;
  eq(former.length, 8, '最多记 8 个');
  eq(former[former.length - 1], U(111), '保留最近的');
  eq(st().dropRolledBackSteer(sid, U(111)), true, '按最近的编号仍认得出');
}

console.log(`check-r223-rollback-steer-cancelled: ${checks} 项全部通过`);
