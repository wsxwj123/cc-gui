// r223 T8:状态库(client/src/stores/sessionStore.js)的交付状态机。
//   E 交付器:条件(真会话编号、在跑的回合 / 排队回合在跑标记、回退、切过设置、在途挡板、不可交付类即停)、一次一条应答后再看下一条、
//     被动取消后换新编号再交;3.1 各结果(local / review / 结果不明 → 核对撤回)。
//   F 推送 queue-lifecycle 四种状态(含 prev 里的编号、closing:true、本页面撤回在途时 cancelled 被忽略)。
//   G 比对并改写:推送先到、应答后到(只补记 pid;已移除的不复活)。
//   H 已交付条目拒删;两个会话标记的设置与清除;切设置撤回;⚡ / Cmd+Enter / 删除 / 核对 / 再核。
//   各处去掉 delivery、条目仍留在队列里(本地待发或人工复核)时都记下交过的编号(formerDeliveryUuids,回退并入气泡时认条目用)。
// node tests/unit/check-r223-store-delivery.mjs
import assert from 'node:assert/strict';

const storage = new Map();
let failWrites = false; // I3:模拟本地存储写不进(存储已满)
globalThis.localStorage = {
  getItem: (k) => storage.get(k) ?? null,
  setItem: (k, v) => { if (failWrites) throw new Error('QuotaExceededError'); storage.set(k, String(v)); },
  removeItem: (k) => { storage.delete(k); },
  key: (i) => [...storage.keys()][i] ?? null,
  get length() { return storage.size; },
};
const { useStore } = await import('../../client/src/stores/sessionStore.js');
const { isMsgUuid } = await import('../../client/src/utils/steerQueue.js');

let checks = 0;
const eq = (a, b, m) => { assert.deepEqual(a, b, m); checks++; };
const ok = (c, m) => { assert.ok(c, m); checks++; };
const st = () => useStore.getState();
const q = (sid) => st().messageQueue[sid] || [];
const seed = (sid, list) => useStore.setState((s) => ({ messageQueue: { ...s.messageQueue, [sid]: list } }));
const persisted = (sid) => JSON.parse(storage.get('cgui-message-queue') || '{}')[sid] || [];
const U = (n) => `${String(n).padStart(8, '0')}-0000-4000-8000-000000000000`;
const D = (id, uuid, state, extra = {}) => ({ queueId: id, text: id, delivery: { uuid, prev: [], mode: 'later', pid: null, at: 1000, state, ...extra } });

// 假后端:按地址分派;每个请求记下 { url, body } 与此刻的队列快照。
let calls = [];
let routes = {};
const reply = (status, body) => ({ status, json: async () => body });
globalThis.fetch = async (url, init) => {
  const body = JSON.parse(init.body);
  calls.push({ url, body });
  const h = routes[url];
  if (!h) throw new TypeError('no route');
  return h(body);
};
const reset = (r = {}) => { calls = []; routes = r; };
const urls = () => calls.map((c) => c.url);

// ── E 交付器 ──────────────────────────────────────────────────────────────────
{
  reset({ '/api/chat/queue': () => reply(200, { ok: true, accepted: true, pid: '77' }) });
  seed('draft-h-d1-1', [{ queueId: 'a', text: 'a' }]);
  eq((await st().deliverQueued('draft-h-d1-1', { turnActive: true })).stop, 'no-session', 'E1:草稿键(没有真会话编号)不交付');
  seed('s-e1', [{ queueId: 'a', text: 'a' }]);
  eq((await st().deliverQueued('s-e1', { turnActive: false })).stop, 'no-turn', 'E1:没有在跑的回合不交付');
  eq((await st().deliverQueued('s-e1', { turnActive: true, rollbackBusy: () => true })).stop, 'rollback', 'E1:回退进行中不交付');
  eq(calls.length, 0, 'E1:以上都没发请求');

  st().markQueuedTurnRunning('s-e1');
  ok(st().queuedTurnRunning['s-e1'] === true, 'E2 标记:排队回合在跑已记');
  routes['/api/chat/queue'] = (b) => {
    // 一次只交一条:第二个请求发出时第一条已是 queued(应答之后才看下一条)
    if (b.content === 'b') eq(q('s-e1').map((it) => it.delivery?.state), ['queued', 'sending'], 'E2:第一条应答之后才交第二条');
    return reply(200, { ok: true, accepted: true, pid: '77' });
  };
  seed('s-e1', [{ queueId: 'a', text: 'a' }, { queueId: 'b', text: 'b' }]);
  const seen = [];
  const r1 = await st().deliverQueued('s-e1', { onDelivered: (item, { uuid }) => seen.push([item.queueId, uuid]) });
  eq(r1, { delivered: 2, stop: 'none' }, 'E2:只靠「排队回合在跑」标记也交付,两条依次交完');
  eq(q('s-e1').map((it) => [it.delivery.state, it.delivery.pid, it.delivery.mode]), [['queued', '77', 'later'], ['queued', '77', 'later']], 'E2:200 → queued、记 pid');
  ok(calls.every((c) => isMsgUuid(c.body.uuid)) && calls[0].body.uuid !== calls[1].body.uuid, 'E2:每条新生成合格的交付编号');
  eq(seen.map((x) => x[0]), ['a', 'b'], 'E2:200 后回调 onDelivered(补附件旁存用)');
  eq(persisted('s-e1').map((it) => it.delivery.state), ['queued', 'queued'], 'E2:已落盘');
  st().clearTurnFlags('s-e1');
  ok(!st().queuedTurnRunning['s-e1'], 'E2 标记:clearTurnFlags 清掉排队回合在跑');

  reset({ '/api/chat/queue': () => reply(200, { ok: true, accepted: true, pid: '1' }) });
  seed('s-e3', [D('w', U(1), 'withdrawing'), { queueId: 'a', text: 'a' }]);
  eq((await st().deliverQueued('s-e3', { turnActive: true })).stop, 'none', 'E3:有撤回在途 → 不交');
  for (const head of [{ queueId: 'h', text: 'x', hidden: true, opts: { hiddenUserMessage: true } }, { queueId: 'c', text: '/compact' }, D('r', U(2), 'reconcile')]) {
    seed('s-e3', [head, { queueId: 'a', text: 'a' }]);
    await st().deliverQueued('s-e3', { turnActive: true });
  }
  eq(calls.length, 0, 'E3:队首是隐藏续跑 / 留本地命令 / 待核对时即停,不越过');
  seed('s-e3', [D('q', U(3), 'queued'), { queueId: 'k', text: 'k', steerState: 'kept' }, { queueId: 'a', text: 'a' }]);
  await st().deliverQueued('s-e3', { turnActive: true });
  eq(calls.map((c) => c.body.content), ['a'], 'E3:跳过 queued 与 kept 交下一条');

  // 3.1 的其余结果
  reset({ '/api/chat/queue': () => reply(409, { ok: false, code: 'no-active-turn' }) });
  seed('s-e4', [{ queueId: 'a', text: 'a' }]);
  eq(await st().deliverQueued('s-e4', { turnActive: true }), { delivered: 0, stop: 'local', code: 'no-active-turn' }, 'E4:409 no-active-turn → 本地待发,告诉调用方查排空');
  const e4FirstUuid = calls[0].body.uuid;
  eq(q('s-e4')[0], { queueId: 'a', text: 'a', formerDeliveryUuids: [e4FirstUuid] }, 'E4:delivery 去掉,记下交过的编号');
  reset({ '/api/chat/queue': () => reply(400, { ok: false, code: 'invalid-queue-request', error: '排队请求参数无效' }) });
  await st().deliverQueued('s-e4', { turnActive: true });
  eq(q('s-e4')[0], { queueId: 'a', text: 'a', formerDeliveryUuids: [e4FirstUuid, calls[0].body.uuid], steerState: 'needs-review', holdReason: { code: 'delivery-rejected', detail: '排队请求参数无效' } },
    'E4:400 → 人工复核 delivery-rejected,前后两次交过的编号都记下');

  for (const [withdrawBody, expectQueue, label] of [
    [{ ok: true, beforeHandoff: [], cancelled: ['X'], started: [], unknown: [] }, (u) => [{ queueId: 'a', text: 'a', formerDeliveryUuids: [u] }], '撤回成功 → 本地待发(记下交过的编号)'],
    [{ ok: true, beforeHandoff: [], cancelled: [], started: ['X'], unknown: [] }, () => [], '已开始 → 移除'],
    [{ ok: true, beforeHandoff: [], cancelled: [], started: [], unknown: ['X'] }, (u) => [{ queueId: 'a', text: 'a', delivery: { uuid: u, prev: [], mode: 'later', pid: null, at: 0, state: 'reconcile' } }], '没确认 → reconcile'],
  ]) {
    let inFlight = null;
    reset({
      '/api/chat/queue': () => reply(500, { ok: false, code: 'queue-acceptance-unknown' }),
      '/api/chat/queue/withdraw': (b) => {
        inFlight = { state: q('s-e5')[0].delivery.state, pageWithdrawing: st().isPageWithdrawing(b.uuids[0]) };
        // 撤回在途时同编号的 cancelled 推送被忽略(由应答处理)
        eq(st().applyQueueLifecycle({ sessionId: 's-e5', uuid: b.uuids[0], state: 'cancelled' }).action, 'ignored', `E5 ${label}:撤回在途时 cancelled 推送被忽略`);
        return reply(200, JSON.parse(JSON.stringify(withdrawBody).replace(/"X"/g, JSON.stringify(b.uuids[0]))));
      },
    });
    seed('s-e5', [{ queueId: 'a', text: 'a' }]);
    eq((await st().deliverQueued('s-e5', { turnActive: true })).stop, 'ambiguous', `E5 ${label}:500 → 结果不明`);
    const uuid = calls[0].body.uuid;
    eq(calls[1].body, { sessionId: 's-e5', uuids: [uuid] }, `E5 ${label}:对全部编号调撤回`);
    eq(inFlight, { state: 'withdrawing', pageWithdrawing: true }, `E5 ${label}:撤回期间条目 withdrawing、编号在「本页面撤回在途」`);
    ok(!st().isPageWithdrawing(uuid), `E5 ${label}:应答之后放开编号`);
    const got = q('s-e5').map((it) => (it.delivery ? { ...it, delivery: { ...it.delivery, at: 0 } } : it));
    eq(got, expectQueue(uuid), `E5 ${label}`);
  }
}

// ── F 推送四种状态 ─────────────────────────────────────────────────────────────
{
  const sid = 's-f';
  seed(sid, [D('a', U(10), 'sending'), D('n', U(11), 'sending', { mode: 'now' }), D('r', U(12), 'reconcile')]);
  eq(st().applyQueueLifecycle({ sessionId: sid, uuid: U(10), state: 'queued' }).action, 'queued', 'F queued:sending → queued');
  st().applyQueueLifecycle({ sessionId: sid, uuid: U(11), state: 'queued' });
  st().applyQueueLifecycle({ sessionId: sid, uuid: U(12), state: 'queued' });
  eq(q(sid).map((it) => [it.queueId, it.delivery.state]), [['n', 'steering'], ['a', 'queued'], ['r', 'reconcile']], 'F queued:now → steering(排到最前);其余状态不变');
  eq(st().applyQueueLifecycle({ sessionId: sid, uuid: U(99), state: 'started', kind: 'turn' }), { matched: false, action: 'ignored', refetch: false }, 'F:找不到忽略(不记标记)');
  ok(!st().queuedTurnRunning[sid], 'F:找不到时不记排队回合在跑');
  eq(st().applyQueueLifecycle({ sessionId: sid, uuid: U(11), state: 'started', kind: 'absorbed' }), { matched: true, action: 'removed', refetch: false }, 'F started absorbed:移除,不重拉');
  ok(!st().queuedTurnRunning[sid], 'F absorbed 不记排队回合在跑');
  eq(st().applyQueueLifecycle({ sessionId: sid, uuid: U(10), state: 'started', kind: 'turn' }), { matched: true, action: 'removed', refetch: true }, 'F started turn:移除并让窗格重拉历史');
  ok(st().queuedTurnRunning[sid] === true && !q(sid).some((it) => it.queueId === 'a'), 'F started turn:同一次写入里记排队回合在跑');
  eq(st().applyQueueLifecycle({ sessionId: sid, uuid: U(12), state: 'completed' }).action, 'removed', 'F completed:移除');
  eq(persisted(sid), [], 'F:本地副本已删');

  seed(sid, [D('p', U(20), 'queued', { prev: [U(21), U(22)] }), D('c', U(23), 'queued'), D('z', U(24), 'queued')]);
  eq(st().applyQueueLifecycle({ sessionId: sid, uuid: U(21), state: 'cancelled', closing: true }).action, 'prev-dropped', 'F cancelled:prev 里的编号 → 从 prev 去掉(先于 closing)');
  eq(q(sid)[0].delivery.prev, [U(22)], 'F cancelled:prev 只剩没确认的');
  eq(st().applyQueueLifecycle({ sessionId: sid, uuid: U(23), state: 'cancelled', closing: true }).action, 'reconcile', 'F cancelled closing:true → reconcile');
  eq(q(sid).find((it) => it.queueId === 'c').delivery.state, 'reconcile', 'F cancelled closing:条目待核对');
  eq(st().applyQueueLifecycle({ sessionId: sid, uuid: U(24), state: 'cancelled' }).action, 'local', 'F cancelled(被动)→ 本地待发');
  eq(q(sid).map((it) => it.queueId), ['p', 'c', 'z'], 'F:转回本地待发的排在已交付之后');
  ok(!q(sid)[2].delivery, 'F:被动取消的去掉 delivery');
  eq(q(sid)[2].formerDeliveryUuids, [U(24)], 'F:被动取消转本地待发时记下交过的编号');
  st().applyQueueLifecycle({ sessionId: sid, uuid: U(22), state: 'started', kind: 'turn' });
  ok(!q(sid).some((it) => it.queueId === 'p'), 'F started:prev 里的编号开始处理也移除条目');

  // 几条先后被动取消(如回退清排队):转回本地待发的按入队时刻插回,保持原来的先后;从没交付过的本地条目排在它们后面
  const T = (id, n, at) => ({ ...D(id, U(n), 'queued'), queuedAt: at });
  seed('s-f3', [T('a', 140, 1), T('b', 141, 2), T('c', 142, 3), { queueId: 'd', text: 'd', queuedAt: 4 }]);
  st().applyQueueLifecycle({ sessionId: 's-f3', uuid: U(140), state: 'cancelled' });
  eq(q('s-f3').map((it) => it.queueId), ['b', 'c', 'a', 'd'], 'F 顺序:取消一条 → 排在已交付之后、本地组按入队时刻');
  st().applyQueueLifecycle({ sessionId: 's-f3', uuid: U(141), state: 'cancelled' });
  st().applyQueueLifecycle({ sessionId: 's-f3', uuid: U(142), state: 'cancelled' });
  eq(q('s-f3').map((it) => it.queueId), ['a', 'b', 'c', 'd'], 'F 顺序:三条依次取消后仍是原来的先后');
  eq(persisted('s-f3').map((it) => it.queueId), ['a', 'b', 'c', 'd'], 'F 顺序:已落盘');

  // 被动取消后由交付器换新编号再交
  reset({ '/api/chat/queue': () => reply(200, { ok: true, accepted: true, pid: '5' }) });
  seed('s-f2', [D('a', U(30), 'queued')]);
  st().applyQueueLifecycle({ sessionId: 's-f2', uuid: U(30), state: 'cancelled' });
  await st().deliverQueued('s-f2', { turnActive: true });
  ok(calls.length === 1 && calls[0].body.uuid !== U(30) && q('s-f2')[0].delivery.state === 'queued', 'F:被动取消的条目由交付器换新编号再交');
}

// ── G 比对并改写:推送先到、应答后到 ───────────────────────────────────────────
{
  reset({ '/api/chat/queue': (b) => {
    st().applyQueueLifecycle({ sessionId: 's-g', uuid: b.uuid, state: 'queued' }); // 推送先到
    return reply(200, { ok: true, accepted: true, pid: '88' });
  } });
  seed('s-g', [{ queueId: 'a', text: 'a' }]);
  await st().deliverQueued('s-g', { turnActive: true });
  eq([q('s-g')[0].delivery.state, q('s-g')[0].delivery.pid], ['queued', '88'], 'G:推送已改成 queued,应答只补记 pid');

  reset({ '/api/chat/queue': (b) => {
    st().applyQueueLifecycle({ sessionId: 's-g2', uuid: b.uuid, state: 'started', kind: 'turn' }); // 已开始的推送先到
    return reply(200, { ok: true, accepted: true, pid: '88' });
  } });
  seed('s-g2', [{ queueId: 'a', text: 'a' }]);
  await st().deliverQueued('s-g2', { turnActive: true, });
  eq(q('s-g2'), [], 'G:推送已移除的条目,迟到的应答不让它复活');

  seed('s-g3', [D('a', U(40), 'queued')]);
  eq(st().setQueueDelivery('s-g3', 'a', { uuid: U(41), state: 'queued' }, { remove: true }), 'stale', 'G:编号不同 → 不改');
  eq(st().setQueueDelivery('s-g3', 'a', { uuid: U(40), state: 'sending' }, { delivery: { state: 'queued' } }), 'stale', 'G:状态已变且没给 pid → 不改');
  eq(st().setQueueDelivery('s-g3', 'a', { uuid: U(40), state: 'queued' }, { delivery: null, fields: { fromReconcile: { uuids: [U(40)], since: 1 } } }), 'applied', 'G:比对相符 → 改写');
  eq(q('s-g3')[0], { queueId: 'a', text: 'a', fromReconcile: { uuids: [U(40)], since: 1 }, formerDeliveryUuids: [U(40)] }, 'G:去掉 delivery、并入字段,并记下交过的编号');
}

// ── H 拒删、标记、切设置、⚡、Cmd+Enter、删除、核对、再核 ──────────────────────────
{
  seed('s-h', [D('a', U(50), 'queued'), { queueId: 'l', text: 'l' }]);
  ok(!st().removeFromQueueById('s-h', 'a'), 'H 拒删:已交付条目按 queueId 删不掉');
  st().removeFromQueue('s-h', 0);
  ok(q('s-h').length === 2, 'H 拒删:按下标也删不掉');
  ok(st().removeFromQueueById('s-h', 'a', { withdrawn: true }), 'H 拒删:撤回确认后带 withdrawn:true 才删');
  ok(st().removeFromQueueById('s-h', 'l'), 'H:本地待发照旧可删');

  // 切设置:记标记、撤回全部 queued(steering 不动),撤回成功 → 本地待发;标记在时交付器不交;清标记
  reset({ '/api/chat/queue/withdraw': (b) => reply(200, { ok: true, beforeHandoff: [], cancelled: b.uuids, started: [], unknown: [] }) });
  seed('s-set', [D('n', U(60), 'steering', { mode: 'now' }), D('a', U(61), 'queued'), D('b', U(62), 'queued')]);
  const res = await st().markSettingsChangedMidTurn('s-set');
  eq(res.map((r) => r.outcome), ['withdrawn', 'withdrawn'], 'H 切设置:两条 queued 都撤回');
  eq(q('s-set').map((it) => [it.queueId, it.delivery?.state || 'local']), [['n', 'steering'], ['a', 'local'], ['b', 'local']], 'H 切设置:queued → 本地待发,steering 不动');
  eq(q('s-set').filter((it) => !it.delivery).map((it) => it.formerDeliveryUuids), [[U(61)], [U(62)]], 'H 切设置:撤回成功转本地待发时记下交过的编号');
  ok(st().settingsChangedMidTurn['s-set'] === true, 'H 标记:回合中切过设置已记');
  reset({ '/api/chat/queue': () => reply(200, { ok: true, accepted: true, pid: '1' }) });
  eq((await st().deliverQueued('s-set', { turnActive: true })).stop, 'settings', 'H 切设置:标记在时交付器不交');
  st().clearTurnFlags('s-set');
  ok(!st().settingsChangedMidTurn['s-set'], 'H 标记:这一轮结束时清掉');
  // 交付应答 200 时标记已在 → 立即撤回
  reset({
    '/api/chat/queue': () => { useStore.setState((s) => ({ settingsChangedMidTurn: { ...s.settingsChangedMidTurn, 's-set2': true } })); return reply(200, { ok: true, accepted: true, pid: '1' }); },
    '/api/chat/queue/withdraw': (b) => reply(200, { ok: true, beforeHandoff: [], cancelled: b.uuids, started: [], unknown: [] }),
  });
  seed('s-set2', [{ queueId: 'a', text: 'a' }]);
  eq((await st().deliverQueued('s-set2', { turnActive: true })).stop, 'settings', 'H 切设置:应答 200 时标记在 → 立即撤回');
  eq([urls(), q('s-set2')], [['/api/chat/queue', '/api/chat/queue/withdraw'], [{ queueId: 'a', text: 'a', formerDeliveryUuids: [calls[0].body.uuid] }]], 'H 切设置:撤回后回到本地待发,记下交过的编号');
  st().clearTurnFlags('s-set2');

  // ⚡ 已交付队首
  for (const [status, body, expectFn, label] of [
    [200, { ok: true, promoted: true, pid: '9' }, (it, u2) => it.delivery.uuid === u2 && it.delivery.state === 'steering' && it.delivery.mode === 'now' && it.delivery.prev.length === 0 && it.queueId === 'b', '200 → { uuid:U2, prev:[], mode:now, steering }'],
    [409, { ok: false, code: 'queue-id-conflict' }, (it) => it.delivery.uuid === U(71) && it.delivery.state === 'queued' && it.delivery.prev.length === 0, '409 编号冲突 → 恢复 queued(旧编号)'],
    [409, { ok: false, code: 'queue-item-unknown' }, (it) => it.delivery.uuid === U(71) && it.delivery.state === 'reconcile', '409 服务端没有记录 → reconcile(只留 U 与原 prev)'],
    [409, { ok: false, code: 'no-active-turn' }, (it, u2) => !it.delivery && JSON.stringify(it.formerDeliveryUuids) === JSON.stringify([u2, U(71)]), '409 没有在跑的回合 → 本地待发,记下 U2 与 U'],
  ]) {
    let mid = null;
    reset({ '/api/chat/queue/promote': (b) => { mid = { ...q('s-p').find((x) => x.queueId === 'b').delivery }; return reply(status, body); } });
    seed('s-p', [D('b', U(71), 'queued'), D('x', U(72), 'queued')]);
    const out = await st().promoteDelivered('s-p', 'b');
    const u2 = calls[0].body.newUuid;
    ok(calls[0].body.uuid === U(71) && isMsgUuid(u2) && mid.uuid === u2 && mid.state === 'withdrawing' && mid.prev[0] === U(71), `H ⚡ ${label}:请求前先写 { uuid:U2, prev:[U], withdrawing }`);
    ok(expectFn(q('s-p').find((x) => x.queueId === 'b'), u2), `H ⚡ ${label}`);
    ok(!st().isPageWithdrawing(U(71)), `H ⚡ ${label}:放开 U`);
    if (status === 200) eq([out.outcome, q('s-p')[0].queueId], ['steering', 'b'], 'H ⚡:并入后排在最前');
  }

  // Cmd/Ctrl+Enter:本地待发写成 now / sending,移到最前,steer 200 → steering;明确拒绝 → 本地待发
  reset({ '/api/chat/steer': () => reply(200, { ok: true, accepted: true, pid: '3' }) });
  seed('s-n', [D('a', U(80), 'queued'), { queueId: 'l', text: 'l' }, { queueId: 'c', text: 'c' }]);
  eq((await st().steerNowQueued('s-n', 'c')).outcome, 'steering', 'H Cmd+Enter:200 → steering');
  eq(q('s-n').map((it) => [it.queueId, it.delivery?.state || 'local']), [['c', 'steering'], ['a', 'queued'], ['l', 'local']], 'H Cmd+Enter:排在最前');
  ok(isMsgUuid(calls[0].body.uuid) && calls[0].url === '/api/chat/steer', 'H Cmd+Enter:以新编号调 /api/chat/steer');
  reset({ '/api/chat/steer': () => reply(409, { ok: false, code: 'no-active-turn' }) });
  seed('s-n2', [{ queueId: 'c', text: 'c' }]);
  eq([(await st().steerNowQueued('s-n2', 'c')).outcome, q('s-n2')], ['local', [{ queueId: 'c', text: 'c', formerDeliveryUuids: [calls[0].body.uuid] }]], 'H Cmd+Enter:409 → 本地待发,记下交过的编号');

  // 删除已交付条目;删除 reconcile 条目
  for (const [arr, expectLen, outcome] of [['cancelled', 0, 'withdrawn'], ['started', 0, 'started'], ['unknown', 1, 'unknown']]) {
    reset({ '/api/chat/queue/withdraw': (b) => reply(200, { ok: true, beforeHandoff: [], cancelled: [], started: [], unknown: [], [arr]: b.uuids }) });
    seed('s-w', [D('a', U(90), 'queued', { prev: [U(91)] })]);
    const out = await st().withdrawDelivered('s-w', 'a', { purpose: 'edit' });
    eq([out.outcome, out.item?.text, calls[0].body.uuids, q('s-w').length], [outcome, 'a', [U(90), U(91)], expectLen], `H 删除 / 编辑:${arr} → ${outcome}(对全部编号撤回)`);
    if (expectLen) eq(q('s-w')[0].delivery.state, 'reconcile', 'H 删除:没确认 → reconcile');
  }
  reset({ '/api/chat/queue/withdraw': (b) => reply(200, { ok: true, beforeHandoff: [], cancelled: [], started: b.uuids, unknown: [] }) });
  seed('s-w', [D('a', U(92), 'reconcile')]);
  eq([(await st().withdrawDelivered('s-w', 'a', { purpose: 'discard' })).outcome, q('s-w')], ['started', []], 'H 删除 reconcile:结果只用于提示,条目移除');
  eq((await st().withdrawDelivered('s-w', 'zz', {})).outcome, 'stale', 'H 删除:找不到 → stale');

  // 核对(3.4)
  const realNow = Date.now;
  let now = 5_000_000;
  Date.now = () => now;
  let statusBody = null;
  reset({ '/api/chat/queue/status': () => reply(200, statusBody) });
  seed('s-r', [
    D('done', U(100), 'reconcile', { at: 3000 }), D('q', U(101), 'reconcile', { prev: [U(102)], at: 2000 }),
    D('can', U(103), 'reconcile'), D('abs', U(104), 'reconcile', { prev: [U(105)] }),
  ]);
  statusBody = { ok: true, sessionQuiet: true, busyBy: null, items: [
    { uuid: U(100), verdict: 'processed' }, { uuid: U(101), verdict: 'cancelled' }, { uuid: U(102), verdict: 'queued' },
    { uuid: U(103), verdict: 'cancelled' }, { uuid: U(104), verdict: 'absent' }, { uuid: U(105), verdict: 'cancelled' },
  ] };
  eq(await st().reconcileQueue('s-r', { cwd: '/w' }), { retryInMs: null }, 'H 核对:全部有结论');
  eq(calls[0].body, { sessionId: 's-r', cwd: '/w', since: 1000, uuids: [U(100), U(101), U(102), U(103), U(104), U(105)] }, 'H 核对:全部编号、since 取最早交付时刻');
  eq(q('s-r').map((it) => [it.queueId, it.delivery ? [it.delivery.uuid, it.delivery.prev, it.delivery.state] : it.fromReconcile || 'local']),
    [['q', [U(102), [U(101)], 'queued']], ['can', 'local'], ['abs', { uuids: [U(104)], since: 1000 }]], 'H 核对:已处理移除、queued 恢复(其余编号进 prev)、全部取消转本地、absent 记 fromReconcile');
  eq(q('s-r').find((it) => it.queueId === 'can'), { queueId: 'can', text: 'can', formerDeliveryUuids: [U(103)] },
    'H 核对:全部取消转本地待发时与 cancelled 推送一样记下交过的编号(回退并入气泡时靠它认出这条)');
  eq(q('s-r').find((it) => it.queueId === 'abs'), { queueId: 'abs', text: 'abs', fromReconcile: { uuids: [U(104)], since: 1000 }, formerDeliveryUuids: [U(104), U(105)] },
    'H 核对:只有已取消与 absent、会话安静转本地待发(带 fromReconcile)时也记下交过的编号');
  ok(st().dropRolledBackSteer('s-r', U(104)) && !q('s-r').some((it) => it.queueId === 'abs'),
    'H 核对:回退并入气泡时按交过的编号认出这条(带 fromReconcile 的本地待发)并丢掉,不会再核后重发');

  seed('s-r2', [D('a', U(110), 'reconcile')]);
  statusBody = { ok: true, sessionQuiet: false, busyBy: 'cli', items: [{ uuid: U(110), verdict: 'absent' }] };
  for (let i = 0; i < 15; i += 1) { await st().reconcileQueue('s-r2', { cwd: '/w' }); now += 5001; }
  eq([q('s-r2')[0].delivery.state, st().reconcileBusyBy['s-r2']], ['reconcile', 'cli'], 'H 核对:busyBy cli 不计次数,15 次仍等');
  statusBody = { ok: true, sessionQuiet: false, busyBy: 'recent-write', items: [{ uuid: U(110), verdict: 'absent' }] };
  for (let i = 0; i < 10; i += 1) { await st().reconcileQueue('s-r2', { cwd: '/w' }); now += 5001; }
  eq(await st().reconcileQueue('s-r2', { cwd: '/w' }), { retryInMs: 5000 }, 'H 核对:保持时告诉调用方 5000 毫秒后再查');
  ok(q('s-r2')[0].delivery?.state === 'reconcile', 'H 核对:计次数的保持 11 次仍等');
  const n = calls.length;
  await st().reconcileQueue('s-r2', { cwd: '/w' });
  ok(calls.length === n, 'H 核对:5000 毫秒内不重复查');
  now += 5001;
  await st().reconcileQueue('s-r2', { cwd: '/w' });
  eq(q('s-r2')[0], { queueId: 'a', text: 'a', formerDeliveryUuids: [U(110)], steerState: 'needs-review', holdReason: { code: 'delivery-unconfirmed' } }, 'H 核对:第 12 次 → 人工复核,记下交过的编号');

  // 再核(主会话裁定②):回合进行中交付器遇 fromReconcile 先停下 —— 不查核对接口、不交付,也不越过它交后面的本地待发条目;
  // 会话空闲后由排空在发出前再核(recheckFromReconcile):不安静 → 暂不发;安静且 absent → 可发。
  seed('s-rc', [{ queueId: 'a', text: 'a', fromReconcile: { uuids: [U(120)], since: 7 } }, { queueId: 'b', text: 'b' }]);
  reset({ '/api/chat/queue/status': () => reply(200, { ok: true, sessionQuiet: true, busyBy: null, items: [{ uuid: U(120), verdict: 'absent' }] }),
    '/api/chat/queue': () => reply(200, { ok: true, accepted: true, pid: '2' }) });
  eq(await st().deliverQueued('s-rc', { turnActive: true }), { delivered: 0, stop: 'recheck-wait' }, 'H 再核:回合中遇 fromReconcile → 停下');
  eq(urls(), [], 'H 再核:回合中不查核对接口、不交付');
  ok(q('s-rc')[0].fromReconcile && !q('s-rc')[0].delivery && !q('s-rc')[1].delivery, 'H 再核:两条都原样留在本地待发');
  routes['/api/chat/queue/status'] = () => reply(200, { ok: true, sessionQuiet: false, busyBy: 'backend', items: [{ uuid: U(120), verdict: 'absent' }] });
  now += 5001;
  eq(await st().recheckFromReconcile('s-rc', 'a', { cwd: '/w' }), 'wait', 'H 再核(排空):不安静 → 暂不发');
  routes['/api/chat/queue/status'] = () => reply(200, { ok: true, sessionQuiet: true, busyBy: null, items: [{ uuid: U(120), verdict: 'absent' }] });
  now += 5001;
  eq(await st().recheckFromReconcile('s-rc', 'a', { cwd: '/w' }), 'go', 'H 再核(排空):安静且 absent → 可发');
  eq(urls(), ['/api/chat/queue/status', '/api/chat/queue/status'], 'H 再核(排空):只查了核对接口,没有交付');
  seed('s-rc2', [{ queueId: 'a', text: 'a', fromReconcile: { uuids: [U(121)], since: 7 } }]);
  reset({ '/api/chat/queue/status': () => reply(200, { ok: true, sessionQuiet: true, busyBy: null, items: [{ uuid: U(121), verdict: 'processed' }] }) });
  eq([await st().recheckFromReconcile('s-rc2', 'a', { cwd: '/w' }), q('s-rc2')], ['removed', []], 'H 再核:已处理 → 移除');

  seed('s-m', [D('a', U(130), 'queued'), D('b', U(131), 'steering', { mode: 'now' }), D('c', U(132), 'sending')]);
  eq(st().markQueuedForReconcile('s-m'), 2, 'H 重连 / 空闲:queued、steering 改为 reconcile');
  eq(q('s-m').map((it) => it.delivery.state), ['reconcile', 'reconcile', 'sending'], 'H 重连 / 空闲:在途的不动');

  // 主会话裁定③:推送通道重连成功后,全部会话(不只窗格显示的)的 queued / steering 一次改为 reconcile;在途、本地待发不动。
  useStore.setState({ messageQueue: {} });
  seed('s-all1', [D('a', U(140), 'queued'), D('b', U(141), 'sending')]);
  seed('s-all2', [D('c', U(142), 'steering', { mode: 'now' }), { queueId: 'd', text: 'd' }]);
  seed('s-all3', [D('e', U(143), 'withdrawing')]);
  const beforeAll = useStore.getState().messageQueue;
  eq(st().markAllQueuedForReconcile(), 2, 'H 重连(全部会话):queued、steering 改为 reconcile');
  eq(q('s-all1').map((it) => it.delivery.state), ['reconcile', 'sending'], 'H 重连(全部会话):在途的不动');
  eq(q('s-all2').map((it) => (it.delivery ? it.delivery.state : 'local')), ['reconcile', 'local'], 'H 重连(全部会话):另一个会话也改,本地待发不动');
  ok(useStore.getState().messageQueue['s-all3'] === beforeAll['s-all3'], 'H 重连(全部会话):没有要改的会话保持原引用');
  const snapAll = localStorage.getItem('cgui-message-queue') || '';
  ok(snapAll.includes(U(142)) && snapAll.includes('"reconcile"'), 'H 重连(全部会话):已落盘');
  eq(st().markAllQueuedForReconcile(), 0, 'H 重连(全部会话):再调一次没有可改的');
  Date.now = realNow;
}

// ── I 第二批(INTERFACE 3.13 第 24–26 条;代码质量审查第 7 条)──────────────────────────
// I1 第 24 条:3.1 回 409 native-queue-unsupported → 去掉 delivery、留本地待发,不核对撤回;按应答里的 pid 记在状态库,
//   同一个进程(或调用方不知道当前进程)不再交付;进程换了再试。
{
  const unsupported = { ok: false, code: 'native-queue-unsupported', error: '当前命令行版本不支持排队交付，消息留在本地排队', pid: '55' };
  reset({ '/api/chat/queue': () => reply(409, unsupported) });
  seed('s-i1', [{ queueId: 'a', text: 'a', queuedAt: 1 }, { queueId: 'b', text: 'b', queuedAt: 2 }]);
  eq(await st().deliverQueued('s-i1', { turnActive: true, pid: '55' }), { delivered: 0, stop: 'local', code: 'native-queue-unsupported' }, 'I1:409 native-queue-unsupported → 停下');
  eq(q('s-i1').map((it) => [it.queueId, 'delivery' in it]), [['a', false], ['b', false]], 'I1:两条都留在本地待发');
  eq(urls(), ['/api/chat/queue'], 'I1:只发了一次交付请求,不核对撤回');
  eq(st().nativeQueueUnsupportedPid['s-i1'], '55', 'I1:按应答里的 pid 记在状态库');
  for (const ctx of [{ turnActive: true, pid: '55' }, { turnActive: true, pid: () => '55' }, { turnActive: true }]) {
    eq((await st().deliverQueued('s-i1', ctx)).stop, 'unsupported', 'I1:同一个进程(或不知道当前进程)不再交付');
  }
  st().markQueuedTurnRunning('s-i1');
  eq((await st().deliverQueued('s-i1', { turnActive: false })).stop, 'unsupported', 'I1:推送触发的交付(不带进程号)同样不交付');
  st().clearTurnFlags('s-i1');
  eq(urls(), ['/api/chat/queue'], 'I1:同一回合里没有重投');
  routes['/api/chat/queue'] = () => reply(200, { ok: true, accepted: true, pid: '56' });
  eq(await st().deliverQueued('s-i1', { turnActive: true, pid: () => '56' }), { delivered: 2, stop: 'none' }, 'I1:进程换了 → 再试,两条依次交付');
  ok(!st().nativeQueueUnsupportedPid['s-i1'], 'I1:进程换了即忘掉旧记录');
  reset({ '/api/chat/queue': () => reply(409, { ok: false, code: 'no-active-turn' }) });
  seed('s-i1b', [{ queueId: 'c', text: 'c' }]);
  eq((await st().deliverQueued('s-i1b', { turnActive: true, pid: '57' })).code, 'no-active-turn', 'I1 对照:no-active-turn 照旧回本地待发');
  ok(!st().nativeQueueUnsupportedPid['s-i1b'], 'I1 对照:别的拒绝不记进程');
}

// I2 第 25 条:⚡ / Cmd+Enter 遇带 fromReconcile 的本地待发条目,先按 3.9.7 再核一次(与排空共用 recheckFromReconcile):
//   已处理 → 移除、不并入;其余 → 不并入、条目原样留在原位;可发 → 照常并入并去掉标记。
{
  const fr = (n) => ({ uuids: [U(n)], since: 7 });
  const statusOf = (n, verdict, extra = {}) => () => reply(200, { ok: true, sessionQuiet: true, busyBy: null, items: [{ uuid: U(n), verdict }], ...extra });
  const steerOk = () => reply(200, { ok: true, accepted: true, pid: '9' });
  reset({ '/api/chat/queue/status': statusOf(160, 'processed'), '/api/chat/steer': steerOk });
  seed('s-i2a', [{ queueId: 'a', text: 'a', fromReconcile: fr(160) }]);
  const ra = await st().steerNowQueued('s-i2a', 'a', { cwd: '/w' });
  eq([ra.outcome, q('s-i2a'), urls()], ['removed', [], ['/api/chat/queue/status']], 'I2:再核结论已处理 → 移除条目,不调 steer');
  eq(calls[0].body, { sessionId: 's-i2a', cwd: '/w', since: 7, uuids: [U(160)] }, 'I2:再核用 fromReconcile 的编号与 since');
  reset({ '/api/chat/queue/status': statusOf(161, 'absent', { sessionQuiet: false, busyBy: 'backend' }), '/api/chat/steer': steerOk });
  seed('s-i2b', [{ queueId: 'b', text: 'b', fromReconcile: fr(161) }, { queueId: 'c', text: 'c' }]);
  const rb = await st().steerNowQueued('s-i2b', 'b', { cwd: '/w' });
  eq([rb.outcome, q('s-i2b'), urls()], ['recheck-wait', [{ queueId: 'b', text: 'b', fromReconcile: fr(161) }, { queueId: 'c', text: 'c' }], ['/api/chat/queue/status']],
    'I2:其余 → 不并入,条目原样留在原位');
  reset({ '/api/chat/queue/status': statusOf(162, 'absent'), '/api/chat/steer': steerOk });
  seed('s-i2c', [{ queueId: 'd', text: 'd', fromReconcile: fr(162) }]);
  const rc = await st().steerNowQueued('s-i2c', 'd', { cwd: '/w' });
  eq([rc.outcome, urls()], ['steering', ['/api/chat/queue/status', '/api/chat/steer']], 'I2:结论可发 → 照常并入');
  ok(q('s-i2c')[0].delivery?.state === 'steering' && !('fromReconcile' in q('s-i2c')[0]), 'I2:并入后去掉 fromReconcile');
}

// I3 第 26 条:撤回(或 ⚡)的应答改写写不进本地存储 → 条目不停在 withdrawing:用户撤回回到撤回前的状态并返回 stale(编辑、召回
//   不回填输入框);交付结果不明后的核对撤回与 ⚡ 转待核对,编号全部保留。
{
  const withdrawThenFail = (key) => (b) => { failWrites = true; return reply(200, { ok: true, beforeHandoff: [], cancelled: [], started: [], unknown: [], [key]: b.uuids }); };
  reset({ '/api/chat/queue/withdraw': withdrawThenFail('cancelled') });
  seed('s-i3', [D('a', U(170), 'queued', { prev: [U(171)] })]);
  const edit = await st().withdrawDelivered('s-i3', 'a', { purpose: 'edit' });
  failWrites = false;
  eq([edit.outcome, edit.item, q('s-i3')[0].delivery], ['stale', null, { uuid: U(170), prev: [U(171)], mode: 'later', pid: null, at: 1000, state: 'queued' }],
    'I3:编辑撤回的应答写不进 → 回到 queued,返回 stale(不回填)');
  ok(!st().isPageWithdrawing(U(170)) && !st().isPageWithdrawing(U(171)), 'I3:放开撤回在途编号');
  reset({ '/api/chat/queue/withdraw': withdrawThenFail('started') });
  seed('s-i3', [D('d', U(172), 'reconcile')]);
  const discard = await st().withdrawDelivered('s-i3', 'd', { purpose: 'discard' });
  failWrites = false;
  eq([discard.outcome, q('s-i3').map((it) => it.delivery.state)], ['stale', ['reconcile']], 'I3:删除待核对条目写不进 → 回到 reconcile');
  reset({ '/api/chat/queue': () => reply(500, { ok: false, code: 'queue-acceptance-unknown' }), '/api/chat/queue/withdraw': withdrawThenFail('cancelled') });
  seed('s-i3v', [{ queueId: 'v', text: 'v', queuedAt: 1 }]);
  eq((await st().deliverQueued('s-i3v', { turnActive: true, pid: '1' })).stop, 'ambiguous', 'I3 前提:交付结果不明 → 核对撤回');
  failWrites = false;
  eq([q('s-i3v')[0].delivery.state, q('s-i3v')[0].delivery.uuid], ['reconcile', calls[0].body.uuid], 'I3:核对撤回写不进 → 转待核对,不停在 withdrawing');
  reset({ '/api/chat/queue/promote': (b) => { failWrites = true; return reply(200, { ok: true, promoted: true, uuid: b.newUuid, pid: '4' }); } });
  seed('s-i3p', [D('p', U(180), 'queued')]);
  const promote = await st().promoteDelivered('s-i3p', 'p');
  failWrites = false;
  const newUuid = calls[0].body.newUuid;
  eq([promote.outcome, q('s-i3p')[0].delivery.state, q('s-i3p')[0].delivery.uuid, q('s-i3p')[0].delivery.prev], ['stale', 'reconcile', newUuid, [U(180)]],
    'I3:⚡ 应答写不进 → 转待核对,新旧编号都留着');
  ok(!st().isPageWithdrawing(U(180)), 'I3:⚡ 放开旧编号');
  reset({ '/api/chat/queue/promote': () => { failWrites = true; return reply(500, { ok: false, code: 'queue-acceptance-unknown' }); } });
  seed('s-i3q', [D('q', U(185), 'queued')]);
  const pq = await st().promoteDelivered('s-i3q', 'q');
  failWrites = false;
  eq([pq.outcome, pq.verify, q('s-i3q')[0].delivery.state, urls()], ['ambiguous', 'stale', 'reconcile', ['/api/chat/queue/promote']],
    'I3:⚡ 结果不明、核对撤回那一步就写不进 → 不发撤回请求,转待核对(不停在 ⚡ 写下的 withdrawing)');
  // 第三批第 28 条:交付或并入结果不明后的核对撤回,第一次写入(sending 改 withdrawing)就写不进 → 转待核对、编号全部保留,
  // 不停在 sending(否则挡住交付、排空与 ⚡),也不发撤回请求。
  reset({ '/api/chat/queue': () => { failWrites = true; return reply(500, { ok: false, code: 'queue-acceptance-unknown' }); } });
  seed('s-i3s', [{ queueId: 's', text: 's', queuedAt: 1 }]);
  eq((await st().deliverQueued('s-i3s', { turnActive: true, pid: '1' })).stop, 'ambiguous', 'I3 前提:交付结果不明 → 核对撤回');
  failWrites = false;
  eq([q('s-i3s')[0].delivery.state, q('s-i3s')[0].delivery.uuid, urls()], ['reconcile', calls[0].body.uuid, ['/api/chat/queue']],
    'I3:交付结果不明、核对撤回第一步就写不进 → 转待核对,编号保留,不发撤回请求');
  reset({ '/api/chat/steer': () => { failWrites = true; return reply(500, { ok: false, code: 'steer-acceptance-unknown' }); } });
  seed('s-i3t', [{ queueId: 't', text: 't', queuedAt: 1 }]);
  const sv = await st().steerNowQueued('s-i3t', 't', { cwd: '/w' });
  failWrites = false;
  eq([sv.outcome, sv.verify, q('s-i3t')[0].delivery.state, q('s-i3t')[0].delivery.uuid, urls()], ['ambiguous', 'stale', 'reconcile', calls[0].body.uuid, ['/api/chat/steer']],
    'I3:并入结果不明、核对撤回第一步就写不进 → 转待核对,编号保留,不发撤回请求');
}

// I5 代码质量审查第 7 条:条目被任何路径移出队列时,一并清掉它在核对计次里的记录(按 queueId)。探针:保持一次(记下 5000 毫秒
//   后再核)→ 移出队列 → 同一 queueId 再入队,再核应立即查询,而不是沿用旧记录直接 wait。
{
  reset({ '/api/chat/queue/status': () => reply(200, { ok: true, sessionQuiet: false, busyBy: null, items: [{ uuid: U(190), verdict: 'absent' }] }) });
  const item = (id) => ({ queueId: id, text: id, fromReconcile: { uuids: [U(190)], since: 7 } });
  for (const [id, label, remove] of [
    ['h1', '用户删除', () => ok(st().removeFromQueueById('s-i5', 'h1'), 'I5:用户删除本地待发条目')],
    ['h2', '直接改写队列', () => seed('s-i5', [])],
  ]) {
    seed('s-i5', [item(id)]);
    eq(await st().recheckFromReconcile('s-i5', id, { cwd: '/w' }), 'wait', `I5 前提(${label}):保持一次`);
    const n = calls.length;
    eq(await st().recheckFromReconcile('s-i5', id, { cwd: '/w' }), 'wait', `I5 前提(${label}):5000 毫秒内不重查`);
    eq(calls.length, n, `I5 前提(${label}):没有再查`);
    remove();
    seed('s-i5', [item(id)]);
    await st().recheckFromReconcile('s-i5', id, { cwd: '/w' });
    eq(calls.length, n + 1, `I5(${label}):移出队列时已清掉计次记录,再入队后立即查询`);
  }
}

console.log(`check-r223-store-delivery: ${checks} checks passed`);
