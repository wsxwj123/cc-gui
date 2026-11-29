#!/usr/bin/env node
// 单测 r216 T4:页面侧消息编号工具(client/src/utils/messageAnchor.js)与 buildChatRequestBody 的 messageUuid(接口 3.6、3.7)。
//   newMessageUuid:去掉 crypto.randomUUID(局域网 http 访问的情形)后 1 万次都符合小写第 4 版 UUID 且不重复;连 crypto 都没有也能用。
//   recordUuidOf / trimAnchorForMessage / trimAnchorForCheckpoint / checkpointResolveParams:接口每条分支各一例。
//   交付登记:未登记直接放行、撤回待定时门等待、settle(true) 拦下、settle(false) 放行、只认第一次 settle、几次撤回同时在等。
//   buildChatRequestBody:有 messageUuid 时请求体带同名字段;没有时与改动前逐字相同。
// 跑法:node tests/unit/check-r216-message-anchor.mjs
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import {
  newMessageUuid, recordUuidOf, trimAnchorForMessage, trimAnchorForCheckpoint, checkpointResolveParams,
  seenUuidsFrom, withdrawUuidsFrom, SEEN_UUIDS_MAX, WITHDRAW_UUIDS_MAX,
  trackDelivery, waitDeliveryGate, withdrawDelivery, untrackDelivery,
} from '../../client/src/utils/messageAnchor.js';
import { buildChatRequestBody } from '../../client/src/utils/chatRequest.js';

let checks = 0;
const eq = (a, b, m) => { assert.deepEqual(a, b, m); checks += 1; };
const ok = (c, m) => { assert.ok(c, m); checks += 1; };
const MSG_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/; // 接口 3.0 的 MSG_UUID,逐字
const M1 = '0f6b7a3e-1c2d-4e5f-8a9b-0c1d2e3f4a5b';
const M2 = '9a8b7c6d-5e4f-4a3b-9c2d-1e0f9a8b7c6d';
const REC = '3e1f0c55-7b2a-4d19-a0e3-5c6d7e8f9a01'; // 命令行自己起的记录编号

// ── newMessageUuid ────────────────────────────────────────────────────────────────
{
  const desc = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
  const swap = (value) => Object.defineProperty(globalThis, 'crypto', { value, configurable: true, writable: true, enumerable: desc?.enumerable ?? false });
  try {
    // 只留 getRandomValues(局域网 http 访问不是安全上下文,没有 randomUUID)
    swap({ getRandomValues: (a) => webcrypto.getRandomValues(a) });
    ok(typeof globalThis.crypto.randomUUID === 'undefined', '自检:randomUUID 已去掉');
    const seen = new Set();
    let bad = 0;
    for (let i = 0; i < 10000; i += 1) {
      const id = newMessageUuid();
      if (!MSG_UUID.test(id)) bad += 1;
      seen.add(id);
    }
    eq(bad, 0, '没有 randomUUID 时 1 万次都符合 MSG_UUID');
    eq(seen.size, 10000, '1 万次不重复');
    // 连 crypto 都没有(或 getRandomValues 抛错)也能生成合格的编号
    swap(undefined);
    ok(MSG_UUID.test(newMessageUuid()), '没有 crypto 时回落也符合 MSG_UUID');
    swap({ getRandomValues: () => { throw new Error('不可用'); } });
    ok(MSG_UUID.test(newMessageUuid()), 'getRandomValues 抛错时回落也符合 MSG_UUID');
  } finally {
    if (desc) Object.defineProperty(globalThis, 'crypto', desc); else delete globalThis.crypto;
  }
  ok(MSG_UUID.test(newMessageUuid()), '还原后照常');
}

// ── recordUuidOf(接口 3.0)─────────────────────────────────────────────────────────
{
  eq(recordUuidOf({ uuid: REC, messageUuid: M1 }), REC, 'uuid 与 messageUuid 都有且不相等时取已写进记录的 uuid');
  eq(recordUuidOf({ uuid: 'chat-user-1700000000000', messageUuid: M1 }), M1, '在途气泡取 messageUuid');
  eq(recordUuidOf({ uuid: 'chat-user-1700000000000' }), null, '旧页面的 chat- 气泡没有 messageUuid → null');
  eq(recordUuidOf({ messageUuid: M1 }), M1, '没有 uuid 时取 messageUuid');
  eq(recordUuidOf({}), null, '都没有 → null');
  eq(recordUuidOf(null), null, '空消息 → null');
}

// ── trimAnchorForMessage(接口 3.6.4)──────────────────────────────────────────────
{
  eq(trimAnchorForMessage({ uuid: REC, messageUuid: M1, prevPromptUuid: 'p1', timestamp: '2026-01-01T00:00:00Z' }), { uuid: REC }, '已写进记录 → { uuid }');
  eq(trimAnchorForMessage({ uuid: 'chat-user-9', messageUuid: M1, prevPromptUuid: REC, timestamp: '2026-01-01T00:00:00Z' }), { uuid: M1 }, 'r217:在途气泡 → 只带编号(不再带 prevPromptUuid)');
  eq(trimAnchorForMessage({ uuid: 'chat-user-9', messageUuid: M1, timestamp: '2026-01-01T00:00:00Z' }), { uuid: M1 }, '在途气泡没有证明 → 只带编号');
  eq(trimAnchorForMessage({ uuid: 'chat-user-9', timestamp: '2026-01-01T00:00:00Z' }), null, '旧页面 chat- 气泡 → null(不再发 fromTimestamp)');
  eq(trimAnchorForMessage(null), null, '空消息 → null');
  for (const m of [{ uuid: REC, timestamp: 't' }, { uuid: 'chat-user-9', messageUuid: M1, timestamp: 't' }]) {
    ok(!('fromTimestamp' in (trimAnchorForMessage(m) || {})), '任何情形都不带 fromTimestamp');
  }
}

// ── trimAnchorForCheckpoint(接口 3.6.5)───────────────────────────────────────────
{
  const ts = Date.parse('2026-11-20T08:00:00.000Z');
  eq(trimAnchorForCheckpoint({ sha: 'abc1234', ts, messageUuid: M1, prevPromptUuid: REC }), { uuid: M1 }, 'r217:新条目 → 只带编号(不看 ts,不再带 prevPromptUuid)');
  eq(trimAnchorForCheckpoint({ sha: 'abc1234', ts, messageUuid: M1 }), { uuid: M1 }, '新条目没有证明 → 只带编号');
  eq(trimAnchorForCheckpoint({ sha: 'abc1234', ts }), { fromTimestamp: '2026-11-20T08:00:00.000Z' }, '旧条目 → fromTimestamp(与修复前同一写法)');
  eq(trimAnchorForCheckpoint({ sha: 'abc1234', ts: 'not-a-time' }), null, '时间不合法 → 不裁剪');
  eq(trimAnchorForCheckpoint({ sha: 'abc1234' }), null, '都没有 → 不裁剪');
  eq(trimAnchorForCheckpoint('abc1234'), null, '只给 sha 字符串 → 不裁剪');
}

// ── r217 seenUuidsFrom / withdrawUuidsFrom(接口 3.2、3.7)────────────────────────
{
  const M2 = '22222222-2222-4222-8222-222222222222'; const M3 = '33333333-3333-4333-9333-333333333333';
  const h1 = { type: 'user', uuid: 'rec-1' }; const a1 = { type: 'turn', uuid: 'a-1' };
  const h2 = { type: 'user', uuid: 'rec-2' }; const a2 = { type: 'turn', uuid: 'a-2' };
  const l1 = { type: 'user', uuid: 'chat-user-1', messageUuid: M2 }; const lt = { type: 'turn', uuid: 'chat-assistant-1' };
  const l2 = { type: 'user', uuid: 'chat-user-2', messageUuid: M3 }; const btw = { type: 'btw', uuid: 'btw-1' };
  const persisted = [h1, a1, h2, a2]; const local = [l1, lt, btw, l2];
  eq(seenUuidsFrom(h2, local, persisted), ['rec-2', M2, M3], '目标在历史里:从它起的历史用户消息 + 全部本地气泡,按显示顺序');
  eq(seenUuidsFrom({ uuid: 'rec-1' }, [], persisted), ['rec-1', 'rec-2'], '按 uuid 认目标');
  eq(seenUuidsFrom(l2, local, persisted), [M3], '目标是本地气泡:只从它起的本地消息');
  eq(seenUuidsFrom({ messageUuid: M2 }, local, persisted), [M2, M3], '按消息编号认目标(回到检查点的新条目)');
  eq(seenUuidsFrom({ uuid: 'chat-user-9', messageUuid: 'rec-2' }, local, persisted), ['rec-2', M2, M3], '在途气泡已写进记录:按 messageUuid 认出历史里的孪生');
  eq(seenUuidsFrom({ uuid: 'nope' }, local, persisted), null, '两处都找不到 → null');
  eq(seenUuidsFrom(h1, [{ ...l1 }, { type: 'user', uuid: 'rec-1' }], [h1]), ['rec-1', M2], '去重');
  eq(seenUuidsFrom(h1, [{ type: 'user', uuid: 'bad id' }, { type: 'user', uuid: 'chat-user-x' }], [h1]), ['rec-1'], '不合格的编号与没有编号的在途气泡不带');
  eq(seenUuidsFrom(a1, [], [h1, a1]), null, '一个用户消息都没有 → null');
  ok(SEEN_UUIDS_MAX === 500, '上限 500');
  const many = Array.from({ length: 501 }, (_, i) => ({ type: 'user', uuid: `r-${i}` }));
  eq(seenUuidsFrom(many[0], [], many), null, '超过 500 个 → null(不给)');
  eq(seenUuidsFrom(many[1], [], many).length, 500, '恰 500 个照给');
  eq(withdrawUuidsFrom(h2, local), [M2, M3], '目标已写进记录:全部本地在途气泡的 messageUuid');
  eq(withdrawUuidsFrom(l2, local), [M3], '目标是本地气泡:从它起');
  eq(withdrawUuidsFrom({ type: 'user', uuid: 'chat-user-gone', messageUuid: M1 }, local), [M1], '目标是在途气泡但本地列表里已找不到:只看它自己');
  eq(withdrawUuidsFrom(h2, [lt, btw, { type: 'user', uuid: 'rec-3', messageUuid: M2 }]), null, '没有 chat- 开头的气泡 → null');
  eq(withdrawUuidsFrom(h2, [{ type: 'user', uuid: 'chat-user-3', messageUuid: 'not-a-uuid' }, { type: 'user', uuid: 'chat-user-4', messageUuid: M1.toUpperCase() }]), null, '不是小写第 4 版编号的不带');
  ok(WITHDRAW_UUIDS_MAX === 64, '上限 64');
  const bubbles = Array.from({ length: 70 }, () => ({ type: 'user', uuid: 'chat-user-n', messageUuid: newMessageUuid() }));
  eq(withdrawUuidsFrom(h2, bubbles), bubbles.slice(0, 64).map((b) => b.messageUuid), '超过 64 个只带前 64 个');
  eq(withdrawUuidsFrom(null, local), null, '没有目标 → null');
  // r217(接口 3.2 新定义):另加目标及其后、已被并入接口接受而读历史里还没有的并入气泡的并入编号(第三个参数,可省略)
  const S1 = '44444444-4444-4444-a444-444444444444'; const S2 = '55555555-5555-4555-b555-555555555555';
  const steers = [{ steerId: S1, steerState: 'accepted' }, { steerId: S2, steerState: 'accepted' }];
  eq(withdrawUuidsFrom(h2, local, steers), [M2, M3, S1, S2], '目标已写进记录:全部本地在途气泡 + 全部在队列里的并入');
  eq(withdrawUuidsFrom(l2, local, steers), [M3, S1, S2], '目标是本地气泡:从它起的本地 + 全部并入(并入画在正在跑的那一轮里,排在本地消息之后)');
  eq(withdrawUuidsFrom({ type: 'user', uuid: S1, steered: true }, local, steers), [S1, S2], '目标就是一条并入气泡:它及其后的并入,本地消息在它之前不带');
  eq(withdrawUuidsFrom({ type: 'user', uuid: S2.toUpperCase(), steered: true }, local, steers), [S2], '并入编号按小写比较;最后一条只带它自己');
  eq(withdrawUuidsFrom({ type: 'user', uuid: S1 }, local, steers), [M2, M3, S1, S2], '不是 steered 的目标不按并入认');
  eq(withdrawUuidsFrom(h2, local, [{ steerId: 'steer-1700000000000-abc' }, { steerId: S1 }, { steerId: S1 }, null]), [M2, M3, S1], '不是小写第 4 版编号的并入不带,去重');
  eq(withdrawUuidsFrom(h2, [], steers), [S1, S2], '没有本地在途气泡时只有并入');
  eq(withdrawUuidsFrom(h2, local, undefined), [M2, M3], '省略第三个参数:与改动前相同');
  const manySteers = Array.from({ length: 70 }, () => ({ steerId: newMessageUuid() }));
  const mixed = withdrawUuidsFrom(h2, bubbles.slice(0, 60), manySteers);
  eq(mixed, [...bubbles.slice(0, 60).map((b) => b.messageUuid), ...manySteers.slice(0, 4).map((s) => s.steerId)], '两部分合计最多 64 个');
  // r217(接口 3.2):回退还在命令行队列里的并入气泡(两处列表都没有它)时,seenUuids = 它及其后的并入编号(第四个参数,可省略)
  eq(seenUuidsFrom({ type: 'user', uuid: S1, steered: true }, local, persisted, steers), [S1, S2], 'seen:目标是队列里的并入气泡 → 它及其后的并入编号,按显示顺序');
  eq(seenUuidsFrom({ type: 'user', uuid: S2.toUpperCase(), steered: true }, local, persisted, steers), [S2], 'seen:并入编号不分大小写认目标,带条目上的编号');
  eq(seenUuidsFrom({ type: 'user', uuid: 'att-9', steerUuid: S1, steered: true }, local, persisted, steers), [S1, S2], 'seen:按 steerUuid 也认得出');
  eq(seenUuidsFrom({ type: 'user', uuid: S1 }, local, persisted, steers), null, 'seen:不是 steered 的目标不按并入认,仍为 null');
  eq(seenUuidsFrom({ type: 'user', uuid: newMessageUuid(), steered: true }, local, persisted, steers), null, 'seen:队列里也没有这条并入 → null');
  eq(seenUuidsFrom({ type: 'user', uuid: S1, steered: true }, local, persisted), null, 'seen:省略第四个参数:与改动前相同(null)');
  // 目标在历史或本地列表里:现有结果之后接上全部并入编号(并入气泡显示在本地消息之后)
  eq(seenUuidsFrom(h2, local, persisted, steers), ['rec-2', M2, M3, S1, S2], 'seen:目标在历史里、其后有已并入未刷新的并入气泡 → 结果带上它们');
  eq(seenUuidsFrom(l2, local, persisted, steers), [M3, S1, S2], 'seen:目标是本地气泡 → 从它起的本地消息之后接上并入编号');
  eq(seenUuidsFrom({ messageUuid: M2 }, local, persisted, steers), [M2, M3, S1, S2], 'seen:按消息编号认出的目标同样接上');
  eq(seenUuidsFrom(h2, [...local, { type: 'user', uuid: S1 }], persisted, steers), ['rec-2', M2, M3, S1, S2], 'seen:已在结果里的并入编号不重复');
  eq(seenUuidsFrom(h2, local, persisted, [{ steerId: 'bad id' }, null, { steerId: S2 }]), ['rec-2', M2, M3, S2], 'seen:不合格的并入编号不带');
  const before = [[h2, ['rec-2', M2, M3]], [l2, [M3]], [{ messageUuid: M2 }, [M2, M3]], [{ uuid: 'chat-user-9', messageUuid: 'rec-2' }, ['rec-2', M2, M3]],
    [{ uuid: 'nope' }, null], [{ type: 'user', uuid: S1, steered: true }, null]];
  for (const [t, want] of before) {
    eq([seenUuidsFrom(t, local, persisted), seenUuidsFrom(t, local, persisted, undefined), seenUuidsFrom(t, local, persisted, [])], [want, want, want],
      `seen:不传(或传空)第四个参数:与改动前逐项相同 ${JSON.stringify(t)}`);
  }
  eq(seenUuidsFrom(a1, [], [h1, a1], steers), [S1, S2], 'seen:目标之后只有并入气泡时只带并入编号');
  eq(seenUuidsFrom(many[1], [], many, [{ steerId: S1 }]), null, 'seen:历史 500 个 + 1 个并入,合计超过 500 → null');
  eq(seenUuidsFrom(many[2], [], many, [{ steerId: S1 }]).length, 500, 'seen:历史 499 个 + 1 个并入,合计恰 500 照给');
  eq(seenUuidsFrom({ type: 'user', uuid: S1, steered: true }, [], [], [{ steerId: S1 }, { steerId: 'bad id' }, null, { steerId: S1 }, { steerId: S2 }]), [S1, S2], 'seen:不合格的编号不带,去重');
  const manySeen = [{ steerId: S1 }, ...Array.from({ length: 500 }, () => ({ steerId: newMessageUuid() }))];
  eq(seenUuidsFrom({ type: 'user', uuid: S1, steered: true }, [], [], manySeen), null, 'seen:并入编号超过 500 个 → null(不给)');
  eq(seenUuidsFrom({ type: 'user', uuid: S1, steered: true }, [], [], manySeen.slice(0, 500)).length, 500, 'seen:恰 500 个照给');
}

// ── checkpointResolveParams(接口 3.6.4)──────────────────────────────────────────
{
  const asObj = (p) => Object.fromEntries(p.entries());
  const persisted = checkpointResolveParams({ uuid: REC, messageUuid: M1, text: '你好', timestamp: '2026-11-20T08:00:01.000Z' });
  ok(persisted instanceof URLSearchParams, '返回 URLSearchParams');
  eq(asObj(persisted), { uuid: REC, timestamp: '2026-11-20T08:00:01.000Z', text: '你好', before: 'true' }, '已写进记录:记录编号 + 会话记录时间 + 文字 + before');
  eq(asObj(checkpointResolveParams({ uuid: 'chat-user-5', messageUuid: M1, text: '你好', timestamp: '2026-11-20T08:00:01.000Z' })),
    { uuid: M1, text: '你好', before: 'true' }, '在途气泡:只带编号,不带发送设备时间');
  eq(asObj(checkpointResolveParams({ uuid: 'chat-user-5', text: 'x', timestamp: 't' })), { text: 'x', before: 'true' }, '旧页面 chat- 气泡:没有编号也不带时间');
  eq(asObj(checkpointResolveParams({ uuid: REC })), { uuid: REC, before: 'true' }, '没有文字与时间时只带编号与 before');
}

// ── 交付登记(接口 3.6.1、3.6.4、3.7)──────────────────────────────────────────────
{
  const tick = () => new Promise((r) => setTimeout(r, 0));
  const state = (p) => { const s = { v: 'pending' }; p.then((v) => { s.v = v; }); return s; };
  // 没登记过:立即放行;撤回的 settle 什么都不做
  eq(await waitDeliveryGate(M1), true, '未登记的编号直接放行');
  const noop = withdrawDelivery(M1);
  noop.settle(true);
  eq(await waitDeliveryGate(M1), true, '未登记的编号撤回不生效');
  eq(await waitDeliveryGate(null), true, '空编号直接放行');

  // 登记了、没有撤回:放行
  trackDelivery(M1);
  eq(await waitDeliveryGate(M1), true, '登记了、没有撤回 → 放行');

  // 撤回待定:门等待;settle(true) → 不发
  const w1 = withdrawDelivery(M1);
  const g1 = state(waitDeliveryGate(M1));
  await tick(); await tick();
  eq(g1.v, 'pending', '撤回待定时门等待');
  w1.settle(true);
  await tick();
  eq(g1.v, false, 'settle(true) → 门返回 false(不发)');
  eq(await waitDeliveryGate(M1), false, '撤回成功之后再过门也是 false');
  w1.settle(false);
  eq(await waitDeliveryGate(M1), false, '只认第一次 settle');
  untrackDelivery(M1);
  eq(await waitDeliveryGate(M1), true, '注销后放行(没登记的编号)');

  // settle(false) → 放行
  trackDelivery(M2);
  const w2 = withdrawDelivery(M2);
  const g2 = state(waitDeliveryGate(M2));
  await tick();
  eq(g2.v, 'pending', '撤回待定时门等待(2)');
  w2.settle(false);
  await tick();
  eq(g2.v, true, 'settle(false) → 门返回 true(照常发出)');

  // 同一编号两次撤回同时在等:一次 false 还要等另一次;任一次 true 就拦下
  const wa = withdrawDelivery(M2);
  const wb = withdrawDelivery(M2);
  const g3 = state(waitDeliveryGate(M2));
  wa.settle(false);
  await tick();
  eq(g3.v, 'pending', '还有一次撤回没结束 → 继续等');
  wb.settle(false);
  await tick();
  eq(g3.v, true, '两次都失败 → 放行');
  const wc = withdrawDelivery(M2);
  const wd = withdrawDelivery(M2);
  const g4 = state(waitDeliveryGate(M2));
  wc.settle(true);
  await tick();
  eq(g4.v, false, '任一次撤回成功 → 立即拦下,不等另一次');
  wd.settle(false);
  eq(await waitDeliveryGate(M2), false, '撤回成功后另一次失败也不再放行');
  untrackDelivery(M2);

  // 门已在等时注销:settle 照样能把它放出来(不会永远挂着)
  trackDelivery(M1);
  const we = withdrawDelivery(M1);
  const g5 = state(waitDeliveryGate(M1));
  untrackDelivery(M1);
  we.settle(false);
  await tick();
  eq(g5.v, true, '等待中途注销,settle 之后照样放行');
}

// ── buildChatRequestBody 的 messageUuid(接口 3.7)────────────────────────────────
{
  const base = { prompt: 'hi', clientTurnId: 'ct1', serverEpoch: 'ep-1', sessionId: 's1', cwd: '/w', permissionMode: 'default', globalModel: 'm', availableModels: ['m'] };
  const without = JSON.stringify(buildChatRequestBody(base).body);
  eq(JSON.stringify(buildChatRequestBody({ ...base, messageUuid: undefined }).body), without, '给 undefined 时请求体与不给逐字相同');
  eq(JSON.stringify(buildChatRequestBody({ ...base, messageUuid: null }).body), without, '给 null 时请求体与不给逐字相同');
  ok(!without.includes('messageUuid'), '不给时请求体里没有 messageUuid');
  const withId = buildChatRequestBody({ ...base, messageUuid: M1 }).body;
  eq(withId.messageUuid, M1, '有值时请求体带同名字段');
  const { messageUuid, ...rest } = withId;
  void messageUuid;
  eq(JSON.stringify(rest), without, '除了 messageUuid,其余字段与顺序都不变');
}

console.log(`✓ check-r216-message-anchor:${checks} 项断言全部通过`);
