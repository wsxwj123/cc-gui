#!/usr/bin/env node
// 单测 r216 T4:页面侧消息编号工具(client/src/utils/messageAnchor.js)与 buildChatRequestBody 的 messageUuid(接口 3.6、3.7)。
//   newMessageUuid:去掉 crypto.randomUUID(局域网 http 访问的情形)后 1 万次都符合小写第 4 版 UUID 且不重复;连 crypto 都没有也能用。
//   recordUuidOf / prevPromptUuidOf / trimAnchorForMessage / trimAnchorForCheckpoint / checkpointResolveParams:接口每条分支各一例。
//   交付登记:未登记直接放行、撤回待定时门等待、settle(true) 拦下、settle(false) 放行、只认第一次 settle、几次撤回同时在等。
//   buildChatRequestBody:有 messageUuid 时请求体带同名字段;没有时与改动前逐字相同。
// 跑法:node tests/unit/check-r216-message-anchor.mjs
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import {
  newMessageUuid, recordUuidOf, prevPromptUuidOf, trimAnchorForMessage, trimAnchorForCheckpoint, checkpointResolveParams,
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

// ── prevPromptUuidOf(接口 3.6.2)──────────────────────────────────────────────────
{
  const turn = { type: 'turn', uuid: 'chat-turn-1' };
  const histUser = { type: 'user', uuid: REC };
  const liveUser = { type: 'user', uuid: 'chat-user-2', messageUuid: M1 };
  eq(prevPromptUuidOf([liveUser, turn], [histUser, { type: 'turn', uuid: 'a1' }]), M1, '本地消息优先:最后一条用户消息是在途气泡 → 它的 messageUuid');
  eq(prevPromptUuidOf([turn, { type: 'btw', uuid: 'btw-1' }], [histUser, { type: 'turn', uuid: 'a1' }]), REC, '本地没有用户消息 → 在历史里从后往前找');
  eq(prevPromptUuidOf([], [{ type: 'user', uuid: 'u-old' }, { type: 'user', uuid: REC }]), REC, '历史里取最后一条用户消息');
  eq(prevPromptUuidOf([{ type: 'user', uuid: 'chat-user-3' }], [histUser]), null, '找到的第一条取不到记录编号 → null(不再往前找)');
  eq(prevPromptUuidOf([turn], [turn]), null, '一条用户消息都没有 → null');
  eq(prevPromptUuidOf(undefined, null), null, '两份都不是数组 → null');
  eq(prevPromptUuidOf([], [{ type: 'user', uuid: 'has space' }]), null, '编号不符合 1–128 位字母数字 _ - → null(服务端会拒收)');
}

// ── trimAnchorForMessage(接口 3.6.4)──────────────────────────────────────────────
{
  eq(trimAnchorForMessage({ uuid: REC, messageUuid: M1, prevPromptUuid: 'p1', timestamp: '2026-01-01T00:00:00Z' }), { uuid: REC }, '已写进记录 → { uuid }');
  eq(trimAnchorForMessage({ uuid: 'chat-user-9', messageUuid: M1, prevPromptUuid: REC, timestamp: '2026-01-01T00:00:00Z' }), { uuid: M1, prevPromptUuid: REC }, '在途气泡 → 编号 + 证明');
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
  eq(trimAnchorForCheckpoint({ sha: 'abc1234', ts, messageUuid: M1, prevPromptUuid: REC }), { uuid: M1, prevPromptUuid: REC }, '新条目 → 编号 + 证明(不看 ts)');
  eq(trimAnchorForCheckpoint({ sha: 'abc1234', ts, messageUuid: M1 }), { uuid: M1 }, '新条目没有证明 → 只带编号');
  eq(trimAnchorForCheckpoint({ sha: 'abc1234', ts }), { fromTimestamp: '2026-11-20T08:00:00.000Z' }, '旧条目 → fromTimestamp(与修复前同一写法)');
  eq(trimAnchorForCheckpoint({ sha: 'abc1234', ts: 'not-a-time' }), null, '时间不合法 → 不裁剪');
  eq(trimAnchorForCheckpoint({ sha: 'abc1234' }), null, '都没有 → 不裁剪');
  eq(trimAnchorForCheckpoint('abc1234'), null, '只给 sha 字符串 → 不裁剪');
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
