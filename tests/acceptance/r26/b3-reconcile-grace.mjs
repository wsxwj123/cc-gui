#!/usr/bin/env node
// r26-B3【复现+边界】(r223 改写):reattach/转后台/重开中途,把「已 accepted 但还没落盘」的并入
// 误判成 needs-review。
// 旧场景:steer 已被 server 接纳(accepted),JSONL 落盘有延迟;此时历史刷新对账未命中即翻 needs-review,
// 用户看到一条「其实已经成功并入」的消息被标成待人工复核(且 needs-review 是 barrier,卡死后续队列)。
// r223 起旧的并入对账函数 reconcileSteered 已删除,同一保证改由 INTERFACE 3.9.7 / 3.10 承担:
//   · 旧 accepted 条目加载时转为待核对(delivery.state:'reconcile'),编号不合格才转人工复核,任何条目都不丢;
//   · 核对结论里有 absent / unknown 且会话不安静 → 保持(wait),不转人工复核;
//   · 保持时若命令行 / 后端仍在干活(busyBy cli / backend)不计次数,宽限不是永久豁免(其余情形计次,用尽才复核)。
// 期望:任何一步都不把「可能还在落盘的 accepted 条目」直接翻成 needs-review。
// Run: node tests/acceptance/r26/b3-reconcile-grace.mjs
import assert from 'node:assert/strict';
import { stubLocalStorage, stubWindowNoop } from './lib.mjs';

stubWindowNoop();
stubLocalStorage();

const { stripSteerState } = await import('../../../client/src/utils/steerQueue.js');
const { decideAfterStatus } = await import('../../../client/src/utils/nativeQueue.js');

const NOW = Date.now();
const GOOD = '0f3a9c2e-1b4d-4c6e-8a7f-123456789abc';
const verdicts = (...pairs) => pairs.map(([uuid, verdict]) => ({ uuid, verdict }));
const QUIET = { sessionQuiet: true, busyBy: null };
const busy = (busyBy) => ({ sessionQuiet: false, busyBy });
const brief = (r) => ({ action: r.action, uuid: r.uuid, recheckUuids: r.recheckUuids, countsTowardLimit: r.countsTowardLimit });

// ① 核对结论 absent / unknown 且会话不安静 → 保持(wait),不转人工复核;命令行 / 后端在干活不计次数,其余计次
assert.deepEqual(
  [busy('cli'), busy('backend'), busy('recent-write'), busy('cli-unverified')].map((o) => brief(decideAfterStatus(verdicts(['a', 'absent']), o))),
  [
    { action: 'wait', uuid: undefined, recheckUuids: undefined, countsTowardLimit: false },
    { action: 'wait', uuid: undefined, recheckUuids: undefined, countsTowardLimit: false },
    { action: 'wait', uuid: undefined, recheckUuids: undefined, countsTowardLimit: true },
    { action: 'wait', uuid: undefined, recheckUuids: undefined, countsTowardLimit: true },
  ],
  'B3: absent 且会话不安静必须保持等待(不得转人工复核);busyBy cli / backend 不计次数,recent-write / cli-unverified 计次');

// ② 升级首次加载:编号合格的旧 accepted(含大写)→ 待核对 reconcile 且编号转小写、不丢;编号缺失或不合格 → 人工复核;全部条目都在
{
  const mk = (queueId, extra) => ({ queueId, text: queueId, queuedAt: NOW - 1000, ...extra });
  const out = stripSteerState({ s1: [
    mk('ok-upper', { steerId: GOOD.toUpperCase(), steerState: 'accepted', acceptedAt: NOW - 500, missCount: 2 }),
    mk('bad-id', { steerId: 'not-a-uuid', steerState: 'accepted', acceptedAt: NOW - 500 }),
    mk('no-id', { steerState: 'accepted' }),
  ] }).s1;
  assert.deepEqual(
    out.map((x) => ({ queueId: x.queueId, steerState: x.steerState, steerId: x.steerId, acceptedAt: x.acceptedAt, missCount: x.missCount, delivery: x.delivery, holdReason: x.holdReason })),
    [
      { queueId: 'ok-upper', steerState: undefined, steerId: undefined, acceptedAt: undefined, missCount: undefined, delivery: { uuid: GOOD, prev: [], mode: 'now', pid: null, at: NOW - 500, state: 'reconcile' }, holdReason: undefined },
      { queueId: 'bad-id', steerState: 'needs-review', steerId: undefined, acceptedAt: undefined, missCount: undefined, delivery: undefined, holdReason: { code: 'delivery-unconfirmed' } },
      { queueId: 'no-id', steerState: 'needs-review', steerId: undefined, acceptedAt: undefined, missCount: undefined, delivery: undefined, holdReason: { code: 'delivery-unconfirmed' } },
    ],
    'B3: 旧 accepted 条目加载时:合格编号转待核对(不翻 needs-review、不丢),不合格转人工复核');
}

// ③ 3.9.7 第 1、2、4、5 条各一例(会话安静):已处理 → 移除;排着 → 恢复 queued 带编号;全部取消 → 本地待发;取消 + absent → 带复核标记再核
assert.deepEqual(
  [
    verdicts(['a', 'processed']),
    verdicts(['a', 'absent'], ['b', 'queued']),
    verdicts(['a', 'cancelled'], ['b', 'cancelled']),
    verdicts(['a', 'cancelled'], ['b', 'absent']),
  ].map((v) => brief(decideAfterStatus(v, QUIET))),
  [
    { action: 'remove', uuid: undefined, recheckUuids: undefined, countsTowardLimit: false },
    { action: 'queued', uuid: 'b', recheckUuids: undefined, countsTowardLimit: false },
    { action: 'local', uuid: undefined, recheckUuids: undefined, countsTowardLimit: false },
    { action: 'local-recheck', uuid: undefined, recheckUuids: ['b'], countsTowardLimit: false },
  ],
  'B3: 3.9.7 第 1、2、4、5 条的结论不符');

// ④ 「命中即止」的顺序与 unknown:started 压过 queued(移除);unknown 压过 cancelled(保持,计次);unknown 在安静时同样保持
assert.deepEqual(
  [
    [verdicts(['a', 'started'], ['b', 'queued']), QUIET],
    [verdicts(['a', 'unknown'], ['b', 'cancelled']), QUIET],
    [verdicts(['a', 'unknown']), busy('recent-write')],
  ].map(([v, o]) => brief(decideAfterStatus(v, o))),
  [
    { action: 'remove', uuid: undefined, recheckUuids: undefined, countsTowardLimit: false },
    { action: 'wait', uuid: undefined, recheckUuids: undefined, countsTowardLimit: true },
    { action: 'wait', uuid: undefined, recheckUuids: undefined, countsTowardLimit: true },
  ],
  'B3: 判断顺序不符(started 先于 queued;unknown 先于 cancelled,保持且计次)');

console.log('PASS r26-b3-reconcile-grace');
