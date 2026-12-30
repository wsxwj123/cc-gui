// r223 T7:页面纯函数(client/src/utils/nativeQueue.js、client/src/utils/steerQueue.js 的新判据)。
//   A 3.9.10 调用结果总表每一格(交付 / steer / 撤回 / ⚡ / 核对请求失败);请求封装的地址、请求体、超时。
//   B 3.9.7 合并判断五条与次数规则;fromReconcile 发出前再核。
//   C 3.10 迁移:本地待发、旧 accepted(合格 / 不合格 steerId)、其余旧状态照旧、新版已交付条目重载。
//   D orderQueue、firstDrainableIndex 不越过已交付条目、firstDeliverableIndex、⚡ 判据与原因码、persistedSteerKeys、T0 留本地命令。
// node tests/unit/check-r223-native-queue-pure.mjs
import assert from 'node:assert/strict';

const NQ = await import('../../client/src/utils/nativeQueue.js');
const SQ = await import('../../client/src/utils/steerQueue.js');

let checks = 0;
const eq = (a, b, m) => { assert.deepEqual(a, b, m); checks++; };
const ok = (c, m) => { assert.ok(c, m); checks++; };

const U1 = '11111111-1111-4111-8111-111111111111';
const U2 = '22222222-2222-4222-9222-222222222222';
const U3 = '33333333-3333-4333-a333-333333333333';
const r = (status, body) => ({ status, body, networkError: false });
const NET = { status: 0, body: null, networkError: true };

// ── A 3.9.10 总表 ──────────────────────────────────────────────────────────────
{
  const d = NQ.decideAfterDeliver;
  eq(d(r(200, { ok: true, accepted: true, pid: '7' })), 'queued', 'A 3.1:200 → queued');
  eq(d(r(200, { ok: false })), 'ambiguous', 'A 3.1:200 但应答体不对 → 结果不明');
  eq(d(r(409, { code: 'no-active-turn' })), 'local', 'A 3.1:409 no-active-turn → 本地待发');
  eq(d(r(409, { code: 'internal-turn' })), 'local', 'A 3.1:409 internal-turn → 本地待发');
  eq(d(r(409, { code: 'native-queue-unsupported', pid: '7' })), 'local', 'A 3.1:409 native-queue-unsupported(旧版命令行)→ 本地待发(第二批第 24 条)');
  eq(d(r(409, { code: 'CHAT_MESSAGE_WITHDRAWN' })), 'ambiguous', 'A 3.1:409 已撤回 → 结果不明');
  eq(d(r(409, { code: 'queue-id-conflict' })), 'ambiguous', 'A 3.1:409 编号冲突 → 结果不明');
  eq(d(r(400, { code: 'invalid-queue-request' })), 'review', 'A 3.1:400 → 人工复核');
  eq(d(r(413, { code: 'request-too-large' })), 'review', 'A 3.1:413 → 人工复核');
  eq(d(r(500, { code: 'queue-acceptance-unknown' })), 'ambiguous', 'A 3.1:500 → 结果不明');
  eq(d(NET), 'ambiguous', 'A 3.1:网络错误 / 超时 → 结果不明');
  eq(d(r(404, null)), 'ambiguous', 'A 3.1:表里没写的状态码按结果不明');

  const s = NQ.decideAfterSteer;
  eq(s(r(200, { ok: true, accepted: true, pid: '7' })), 'steering', 'A steer:200 → steering');
  for (const code of ['no-active-turn', 'steer-id-conflict']) eq(s(r(409, { code })), 'local', `A steer:409 ${code} → 本地待发`);
  eq(s(r(400, { code: 'invalid-steer-request' })), 'local', 'A steer:400 → 本地待发');
  eq(s(r(413, {})), 'local', 'A steer:413 → 本地待发');
  eq(s(r(409, { code: 'CHAT_MESSAGE_WITHDRAWN' })), 'ambiguous', 'A steer:409 已撤回 → 结果不明');
  eq(s(r(500, {})), 'ambiguous', 'A steer:500 → 结果不明');
  eq(s(NET), 'ambiguous', 'A steer:网络错误 → 结果不明');

  const w = NQ.decideAfterWithdraw;
  const body = (o) => ({ ok: true, beforeHandoff: [], cancelled: [], started: [], unknown: [], ...o });
  eq(w(body({ beforeHandoff: [U1] })), 'withdrawn', 'A 3.2:全部 beforeHandoff → 撤回成功');
  eq(w(body({ cancelled: [U1, U2] })), 'withdrawn', 'A 3.2:全部 cancelled → 撤回成功');
  eq(w(body({ beforeHandoff: [U1], cancelled: [U2] })), 'withdrawn', 'A 3.2:beforeHandoff 与 cancelled 混合 → 撤回成功');
  eq(w(body({ cancelled: [U1], started: [U2] })), 'started', 'A 3.2:任一 started → started');
  eq(w(body({ started: [U1], unknown: [U2] })), 'started', 'A 3.2:started 先于 unknown');
  eq(w(body({ cancelled: [U1], unknown: [U2] })), 'unknown', 'A 3.2:有 unknown → 结果不明');
  eq(w(null), 'unknown', 'A 3.2:500 / 网络错误 / 超时(null)→ 结果不明');
  eq(w(body({})), 'unknown', 'A 3.2:一个编号都没归类 → 结果不明');
  eq(NQ.withdrawResultOf(r(200, body({ cancelled: [U1] }))), body({ cancelled: [U1] }), 'A 3.2:200 应答体原样交给判断');
  eq(NQ.withdrawResultOf(r(500, { ok: false })), null, 'A 3.2:500 → null');
  eq(NQ.withdrawResultOf(NET), null, 'A 3.2:网络错误 → null');

  const p = NQ.decideAfterPromote;
  eq(p(r(200, { ok: true, promoted: true, uuid: U2, pid: '7' })), 'steering', 'A 3.3:200 → steering');
  eq(p(r(409, { code: 'queue-item-started' })), 'started', 'A 3.3:409 已开始 → 移除');
  eq(p(r(409, { code: 'queue-withdraw-unconfirmed' })), 'reconcile', 'A 3.3:409 撤回没确认 → 待核对');
  eq(p(r(409, { code: 'queue-item-unknown' })), 'reconcile', 'A 3.3:409 服务端没有记录 → 待核对');
  eq(p(r(409, { code: 'no-active-turn' })), 'local', 'A 3.3:409 没有在跑的回合 → 本地待发');
  eq(p(r(409, { code: 'queue-id-conflict' })), 'restore', 'A 3.3:409 编号冲突 → 恢复 queued');
  eq(p(r(400, {})), 'restore', 'A 3.3:400 → 恢复 queued');
  eq(p(r(413, {})), 'restore', 'A 3.3:413 → 恢复 queued');
  eq(p(r(500, {})), 'ambiguous', 'A 3.3:500 → 结果不明');
  eq(p(NET), 'ambiguous', 'A 3.3:网络错误 → 结果不明');

  eq(NQ.decideAfterStatus(null, {}), { action: 'wait', countsTowardLimit: true }, 'A 3.4:请求失败 / 超时 → 保持并计次数');

  // 请求封装:地址、请求体、超时(3.9.10 的毫秒数)、网络错误归一。
  const calls = [];
  const timeouts = [];
  const origTimeout = AbortSignal.timeout;
  AbortSignal.timeout = (ms) => { timeouts.push(ms); return origTimeout.call(AbortSignal, ms); };
  globalThis.fetch = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body), method: init.method, signal: !!init.signal });
    return { status: 200, json: async () => ({ ok: true }) };
  };
  await NQ.requestDeliver({ sessionId: 's1', uuid: U1, content: 'hi' });
  await NQ.requestWithdraw({ sessionId: 's1', uuids: [U1, U2] });
  await NQ.requestPromote({ sessionId: 's1', uuid: U1, newUuid: U2, content: 'hi' });
  await NQ.requestStatus({ sessionId: 's1', cwd: '/w', since: 5, uuids: [U1] });
  const st = await NQ.requestSteer({ sessionId: 's1', uuid: U3, content: 'go' });
  eq(calls.map((c) => c.url), ['/api/chat/queue', '/api/chat/queue/withdraw', '/api/chat/queue/promote', '/api/chat/queue/status', '/api/chat/steer'], 'A 封装:五个地址');
  eq(calls.map((c) => c.body), [
    { sessionId: 's1', uuid: U1, content: 'hi' },
    { sessionId: 's1', uuids: [U1, U2] },
    { sessionId: 's1', uuid: U1, newUuid: U2, content: 'hi' },
    { sessionId: 's1', cwd: '/w', since: 5, uuids: [U1] },
    { sessionId: 's1', content: 'go', uuid: U3 },
  ], 'A 封装:请求体字段');
  ok(calls.every((c) => c.method === 'POST' && c.signal), 'A 封装:都是 POST 且带超时信号');
  eq(timeouts, [4000, 4000, 6000, 8000, 4000], 'A 封装:超时 3.1 / 3.2 4000、3.3 6000、3.4 8000、steer 4000 毫秒');
  eq(st, { status: 200, body: { ok: true }, networkError: false }, 'A 封装:应答归一为 { status, body, networkError }');
  globalThis.fetch = async () => { throw new TypeError('Failed to fetch'); };
  eq(await NQ.requestDeliver({ sessionId: 's1', uuid: U1, content: 'x' }), NET, 'A 封装:网络错误 → networkError');
  globalThis.fetch = async () => ({ status: 502, json: async () => { throw new SyntaxError('html'); } });
  eq(await NQ.requestStatus({ sessionId: 's1', cwd: '/w', since: 0, uuids: [U1] }), { status: 502, body: null, networkError: false }, 'A 封装:应答不是 JSON → body null');
  AbortSignal.timeout = origTimeout;
}

// ── B 3.9.7 合并判断五条与次数规则 ─────────────────────────────────────────────
{
  const v = (uuid, verdict) => ({ uuid, verdict });
  const ds = NQ.decideAfterStatus;
  for (const done of ['started', 'completed', 'processed']) {
    eq(ds([v(U1, 'absent'), v(U2, done)], { sessionQuiet: false, busyBy: 'cli' }), { action: 'remove', countsTowardLimit: false }, `B1:任一 ${done} → 移除`);
  }
  eq(ds([v(U1, 'cancelled'), v(U2, 'queued'), v(U3, 'unknown')], { sessionQuiet: false, busyBy: 'backend' }),
    { action: 'queued', uuid: U2, countsTowardLimit: false }, 'B2:任一 queued → 恢复,uuid 取该编号');
  eq(ds([v(U1, 'unknown')], { sessionQuiet: true, busyBy: null }), { action: 'wait', countsTowardLimit: true }, 'B3:任一 unknown → 保持并计次数');
  eq(ds([v(U1, 'absent')], { sessionQuiet: false, busyBy: 'cli' }), { action: 'wait', countsTowardLimit: false }, 'B3:absent 且不安静、busyBy cli → 保持、不计次数');
  // 主会话裁定①:busyBy backend(后端自己的回合在跑)与 cli 一样不计次数。
  eq(ds([v(U1, 'absent'), v(U2, 'cancelled')], { sessionQuiet: false, busyBy: 'backend' }), { action: 'wait', countsTowardLimit: false }, 'B3:absent 且不安静、busyBy backend → 保持、不计次数');
  for (const busyBy of ['cli-unverified', 'recent-write']) {
    eq(ds([v(U1, 'absent'), v(U2, 'cancelled')], { sessionQuiet: false, busyBy }), { action: 'wait', countsTowardLimit: true }, `B3:absent 且不安静、busyBy ${busyBy} → 保持并计次数`);
  }
  eq(ds([v(U1, 'bogus')], { sessionQuiet: true, busyBy: null }), { action: 'wait', countsTowardLimit: true }, 'B3:认不出的结论按 unknown');
  eq(ds([v(U1, 'cancelled'), v(U2, 'cancelled')], { sessionQuiet: false, busyBy: 'cli' }), { action: 'local', countsTowardLimit: false }, 'B4:全部 cancelled → 本地待发(不看安静)');
  eq(ds([v(U1, 'cancelled'), v(U2, 'absent'), v(U3, 'absent')], { sessionQuiet: true, busyBy: null }),
    { action: 'local-recheck', recheckUuids: [U2, U3], countsTowardLimit: false }, 'B5:只有 cancelled 与 absent 且安静 → 本地待发并记 absent 编号再核');
  eq(ds([], { sessionQuiet: true, busyBy: null }), { action: 'wait', countsTowardLimit: true }, 'B:应答里没有这个条目的编号 → 保持并计次数');
  eq([NQ.RECONCILE_RETRY_MS, NQ.RECONCILE_HOLD_LIMIT], [5000, 12], 'B 次数规则:5000 毫秒再查、12 次转人工复核');

  const dr = NQ.decideRecheck;
  eq(dr([v(U1, 'absent'), v(U2, 'cancelled')], { sessionQuiet: true, busyBy: null }), { action: 'go', countsTowardLimit: false }, 'B 再核:全部 absent / cancelled 且安静 → 发出');
  eq(dr([v(U1, 'cancelled')], { sessionQuiet: false, busyBy: 'recent-write' }), { action: 'wait', countsTowardLimit: true }, 'B 再核:不安静 → 暂不发、计次数');
  eq(dr([v(U1, 'cancelled')], { sessionQuiet: false, busyBy: 'backend' }), { action: 'wait', countsTowardLimit: false }, 'B 再核:busyBy backend → 暂不发、不计次数(主会话裁定①)');
  eq(dr([v(U1, 'absent')], { sessionQuiet: false, busyBy: 'cli' }), { action: 'wait', countsTowardLimit: false }, 'B 再核:busyBy cli → 暂不发、不计次数');
  eq(dr([v(U1, 'absent'), v(U2, 'processed')], { sessionQuiet: true, busyBy: null }), { action: 'remove', countsTowardLimit: false }, 'B 再核:已处理 → 移除');
  eq(dr([v(U1, 'queued')], { sessionQuiet: true, busyBy: null }), { action: 'wait', countsTowardLimit: true }, 'B 再核:其余结论 → 暂不发');
  eq(dr(null, {}), { action: 'wait', countsTowardLimit: true }, 'B 再核:请求失败 → 暂不发、计次数');
}

// ── C 3.10 迁移 ────────────────────────────────────────────────────────────────
{
  const plain = { queueId: 'p', text: 'plain', runId: 'run-old', queuedAt: 10 };
  const accUpper = { queueId: 'a', text: 'a', queuedAt: 20, steerState: 'accepted', steerId: U1.toUpperCase(), acceptedAt: 30, missCount: 2, attemptWasAmbiguous: false };
  const accNoAt = { queueId: 'b', text: 'b', queuedAt: 21, steerState: 'accepted', steerId: U2 };
  const accBad = { queueId: 'c', text: 'c', queuedAt: 22, steerState: 'accepted', steerId: 'steer-1700-abc', acceptedAt: 31, missCount: 1 };
  const unknown = { queueId: 'u', text: 'u', steerState: 'unknown', steerId: 'steer-x' };
  const kept = { queueId: 'k', text: 'k', steerState: 'kept' };
  const bgAccepted = { queueId: 'g', text: 'g', steerState: 'bg-sending', bgTurnId: 't', bgStartedAt: 1, bgAcceptedPid: '9' };
  const delivered = { queueId: 'd', text: 'd', delivery: { uuid: U3, prev: [U2, 'junk'], mode: 'later', pid: '42', at: 40, state: 'queued' } };
  const corrupt = { queueId: 'x', text: 'x', delivery: { uuid: 'not-a-uuid', prev: [], mode: 'later', pid: null, at: 1, state: 'sending' } };
  const out = SQ.stripSteerState({ S: [plain, accUpper, accNoAt, accBad, unknown, kept, bgAccepted, delivered, corrupt] }, 99);
  eq(out.S.map((it) => it.queueId), ['p', 'a', 'b', 'c', 'u', 'k', 'd', 'x'], 'C:任何条目都不删(后台排空已收下的那条照改动前移除),顺序不变');
  eq(out.S[0], plain, 'C 本地待发:原样(旧运行号保留,不在后台发)');
  eq(out.S[1], { queueId: 'a', text: 'a', queuedAt: 20, attemptWasAmbiguous: false, delivery: { uuid: U1, prev: [], mode: 'now', pid: null, at: 30, state: 'reconcile' } },
    'C 旧 accepted:steerId 转小写合格 → 已交付 now 待核对,at 取 acceptedAt,去掉四个旧字段');
  eq(out.S[2].delivery, { uuid: U2, prev: [], mode: 'now', pid: null, at: 21, state: 'reconcile' }, 'C 旧 accepted:没有 acceptedAt 时 at 取 queuedAt');
  eq(out.S[3], { queueId: 'c', text: 'c', queuedAt: 22, steerState: 'needs-review', holdReason: { code: 'delivery-unconfirmed' } },
    'C 旧 accepted:steerId 不合格 → 人工复核(delivery-unconfirmed),去掉四个旧字段');
  eq(out.S[4], { queueId: 'u', text: 'u', steerState: 'needs-review', attemptWasAmbiguous: true, steerId: 'steer-x' }, 'C 其余旧状态照改动前(unknown → 复核)');
  eq(out.S[5], kept, 'C 其余旧状态照改动前(保留不发不动)');
  eq(out.S[6], { queueId: 'd', text: 'd', delivery: { uuid: U3, prev: [U2], mode: 'later', pid: null, at: 40, state: 'reconcile' } }, 'C 新版已交付:重载一律待核对、pid 清空(不合格旧编号剔除)');
  eq(out.S[7], { queueId: 'x', text: 'x', steerState: 'needs-review', holdReason: { code: 'delivery-unconfirmed' } }, 'C 新版已交付但编号坏了 → 人工复核');
  const noTimes = SQ.stripSteerState({ S: [{ queueId: 'n', text: 'n', steerState: 'accepted', steerId: U1 }] }).S[0];
  eq(noTimes.delivery.at, 0, 'C 旧 accepted:两个时刻都没有 → at 为 0(核对从文件末尾读到头)');
}

// ── D 顺序、排空、交付、⚡、落盘键、留本地命令 ───────────────────────────────────
{
  const L = (id, extra = {}) => ({ queueId: id, text: id, ...extra });
  const D = (id, state, mode = 'later') => L(id, { delivery: { uuid: U1, prev: [], mode, pid: null, at: 1, state } });
  const n1 = D('n1', 'steering', 'now');
  const n2 = D('n2', 'reconcile', 'now');
  const q1 = D('q1', 'queued');
  const q2 = D('q2', 'sending');
  const l1 = L('l1');
  const k1 = L('k1', { steerState: 'kept' });
  const mixed = [l1, q1, n1, k1, q2, n2];
  eq(SQ.orderQueue(mixed).map((it) => it.queueId), ['n1', 'n2', 'q1', 'q2', 'l1', 'k1'], 'D orderQueue:now 组在最前,其余已交付,再本地;组内保持原相对顺序');
  const ordered = [n1, n2, q1, l1];
  ok(SQ.orderQueue(ordered) === ordered, 'D orderQueue:已有序时原样返回同一个数组');
  eq(SQ.orderQueue([q1, D('n3', 'steering', 'now')]).map((it) => it.queueId), ['n3', 'q1'], 'D orderQueue:改成 now 的条目移到 now 组末尾');

  const T = (id, at, state) => ({ ...(state ? D(id, state) : L(id)), queuedAt: at });
  const back = T('a', 1);
  eq(SQ.placeLocal([T('a', 1, 'queued'), T('b', 2, 'queued'), T('c', 3)], 0, back).map((it) => it.queueId), ['b', 'a', 'c'], 'D placeLocal:转回本地的插到第一个比它晚入队的本地条目之前');
  eq(SQ.placeLocal([T('b', 2, 'queued'), T('a', 1, 'queued')], 1, back).map((it) => it.queueId), ['b', 'a'], 'D placeLocal:没有更晚的本地条目 → 放最后');
  eq(SQ.firstDrainableIndex([k1, q1, l1]), -1, 'D 排空:跳过 kept 后队首已交付 → 不发,也不越过它');
  eq(SQ.firstDrainableIndex([D('r', 'reconcile'), l1]), -1, 'D 排空:队首待核对 → 不发');
  eq(SQ.firstDrainableIndex([n1, l1]), -1, 'D 排空:队首 steering → 不发');
  eq(SQ.firstDrainableIndex([k1, l1, q1]), 1, 'D 排空:队首是本地待发 → 照旧发它');
  eq(SQ.firstDrainableIndex([L('b', { busyRetryAt: 200 }), l1], 100), -1, 'D 排空:busyRetryAt 规则照旧');

  const fdi = SQ.firstDeliverableIndex;
  eq(fdi([n1, q1, k1, l1, L('l2')]), 3, 'D 交付器:跳过 steering / queued / kept,交第一条本地待发');
  eq(fdi([q1, q2, l1]), -1, 'D 交付器:有 sending → 不交');
  eq(fdi([q1, D('w', 'withdrawing'), l1]), -1, 'D 交付器:有 withdrawing → 不交');
  eq(fdi([D('r', 'reconcile'), l1]), -1, 'D 交付器:遇 reconcile 即停');
  eq(fdi([L('h', { hidden: true, opts: { hiddenUserMessage: true } }), l1]), -1, 'D 交付器:遇隐藏续跑即停,不越过');
  eq(fdi([L('xs', { hidden: true, opts: { hiddenUserMessage: true, xsProcess: { messageId: 'm' } } }), l1]), -1, 'D 交付器:遇跨会话「处理」即停');
  eq(fdi([L('/compact'), l1]), -1, 'D 交付器:遇留本地的斜杠命令即停');
  eq(fdi([L('nr', { steerState: 'needs-review', attemptWasAmbiguous: true }), l1]), -1, 'D 交付器:遇复核态即停');
  eq(fdi([L('bg', { steerState: 'bg-sending' }), l1]), -1, 'D 交付器:遇后台排空在途即停');
  eq(fdi([L('/goal 写完测试'), l1]), 0, 'D 交付器:/goal 交给命令行');
  eq(fdi([L('fr', { fromReconcile: { uuids: [U1], since: 1 } })]), 0, 'D 交付器:带 fromReconcile 的也是候选(交付前由状态库再核)');
  eq(fdi([]), -1, 'D 交付器:空队列');

  eq(SQ.firstSteerableIndex([q1, l1]), 0, 'D ⚡:队首 queued 可并入');
  for (const [state, mode] of [['sending', 'later'], ['withdrawing', 'later'], ['reconcile', 'later'], ['steering', 'now']]) {
    const list = [D('h', state, mode), l1];
    eq(SQ.firstSteerableIndex(list), -1, `D ⚡:队首 ${state} 挡住`);
    eq(SQ.steerBlockReason(list), state, `D ⚡:原因码 ${state}`);
  }
  eq(SQ.steerBlockReason([q1]), null, 'D ⚡:可并入时没有原因码');
  eq(SQ.steerBlockReason([l1]), null, 'D ⚡:本地待发队首照旧可并入');
  ok(SQ.isDeliveryBarrier(q2) && SQ.isDeliveryBarrier(D('w', 'withdrawing')) && SQ.isDeliveryBarrier(D('r', 'reconcile')), 'D isDeliveryBarrier:sending / withdrawing / reconcile');
  ok(!SQ.isDeliveryBarrier(q1) && !SQ.isDeliveryBarrier(n1) && !SQ.isDeliveryBarrier(l1), 'D isDeliveryBarrier:queued / steering / 本地待发不是');
  ok(SQ.isDelivered(q1) && !SQ.isDelivered(l1) && !SQ.isDelivered({ delivery: {} }), 'D isDelivered');

  const keys = SQ.persistedSteerKeys([
    { type: 'user', uuid: U3.toUpperCase(), mergedUuids: [U1.toUpperCase(), U2] },
    { type: 'assistant', uuid: 'a1', mergedUuids: ['zz'] },
    { type: 'user', uuid: 'u9', steerUuid: 'S9' },
  ]);
  eq([...keys].sort(), [U1, U2, U3, 's9', 'u9'].sort(), 'D persistedSteerKeys:认合批行的 mergedUuids(转小写),只看用户消息');

  // r361a(B11): 6 类本地专属斜杠命令升级为忽略大小写并纳入 /side，绝不并入也不交给原生队列。
  for (const t of ['/compact', '/compact 保留代码', '/COMPACT', '  /clear  ', '/btw 问一下', '/side 临时支线', '/rc', '/Remote-Control', 'remote-control']) {
    ok(SQ.isLocalOnlyCommand(t), `D T0:留本地 ${JSON.stringify(t)}`);
  }
  for (const t of ['/compactx', '/goal x', '/context', '/model sonnet', '普通消息', '/btwx']) {
    ok(!SQ.isLocalOnlyCommand(t), `D T0:交给命令行 ${JSON.stringify(t)}`);
  }
  ok(!SQ.isDeliverableKind(L('   ')), 'D T0:空白文字不可交付');

  eq(NQ.deliveryUuids({ delivery: { uuid: U1, prev: [U2, U1, U3], state: 'reconcile' } }), [U1, U2, U3], 'D deliveryUuids:当前编号在前、去重');
  eq(NQ.deliveryUuids(l1), [], 'D deliveryUuids:本地待发没有编号');
  const origCrypto = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
  const ids = new Set(Array.from({ length: 50 }, () => NQ.newDeliveryUuid()));
  ok(ids.size === 50 && [...ids].every(SQ.isMsgUuid), 'D 新交付编号合 MSG_UUID 且不重复');
  const realCrypto = globalThis.crypto;
  Object.defineProperty(globalThis, 'crypto', { value: { getRandomValues: realCrypto.getRandomValues.bind(realCrypto) }, configurable: true });
  ok(typeof globalThis.crypto.randomUUID !== 'function', 'D 前提:模拟的环境里没有 randomUUID');
  ok(SQ.isMsgUuid(NQ.newDeliveryUuid()), 'D 新交付编号:没有 randomUUID(局域网 http)时仍合 MSG_UUID');
  Object.defineProperty(globalThis, 'crypto', origCrypto);
}

// ── 第二批第 25 条:带 fromReconcile 的条目并入前再核没有结论时的提示(逐字)──
eq(NQ.QUEUE_NOTICE.reconcilePending, '这条消息正在核对是否已经发出，核对完成前不能并入', '第 25 条:提示文字逐字');

// ── 第二批第 26 条:人工复核条目「刷新核对」比对它交付过的全部编号 ──
{
  const f = NQ.reviewEvidenceUuids;
  eq(f(null), [], '第 26 条:空条目没有编号');
  eq(f({ queueId: 'r', text: 'r', steerState: 'needs-review', formerDeliveryUuids: [U1, U2.toUpperCase()] }), [U1, U2], '第 26 条:人工复核条目用记下的旧交付编号(转小写)');
  eq(f({ steerId: 'ABC', delivery: { uuid: U3, prev: [U1], mode: 'later', pid: null, at: 1, state: 'reconcile' }, formerDeliveryUuids: [U1, U2] }), ['abc', U3, U1, U2],
    '第 26 条:旧版并入编号、当前交付编号与 prev、旧编号,去重');
}

console.log(`check-r223-native-queue-pure: ${checks} checks passed`);
