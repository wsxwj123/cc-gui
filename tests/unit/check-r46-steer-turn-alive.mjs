#!/usr/bin/env node
// R46 复现:「并入被误判为失败」—— 在途(accepted,UUID 还没进 jsonl)的并入被确认环节判死。
//
// 缺陷:确认只等固定 RECONCILE_GRACE_MS(20s),而并入的落盘时点由 CLI 的下一个
// tool_result 边界决定(诊断报告在隔离实例实测 3.3 / 6.0 / 9.6 / 11.5 / **148** 秒)——
// 「我点了多久」和「什么时候写盘」毫无关系。只要落盘晚于 20s,两条用户命中的路径
// 都会把「还没落盘」当成「结果未知」:
//   A 页面/webview 重载 —— stripSteerState 在模块加载时无条件翻 needs-review(一秒不等);
//   B 切走再切回 / 转后台 —— reattach 每 1.5s 拉一次历史触发对账,20s 一到就翻。
// needs-review 是队列 barrier(firstDrainableIndex/firstSteerableIndex 都跳不过它),
// 所以用户体感不是"一条消息没并入",而是"整个队列哑了"。
//
// 两类哨兵:
//   [修前应红] 在途条目在 A/B 两条路径下都不得被判失败(修前必红 = 真的咬住了缺陷);
//   [修前应绿] **红线:兜底不能删** —— 回合真结束(turnActive=false)且 UUID 仍缺席 →
//              必须翻 needs-review;UUID 正向命中 → 任何情形都出队;
//              不传 turnActive 的旧调用点 → 原 20s 宽限口径不变。
// Run: node tests/unit/check-r46-steer-turn-alive.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

const storage = new Map();
globalThis.localStorage = {
  getItem: (key) => storage.get(key) ?? null,
  setItem: (key, value) => { storage.set(key, String(value)); },
  removeItem: (key) => { storage.delete(key); },
};

const {
  stripSteerState,
} = await import('../../client/src/utils/steerQueue.js');
const { useStore } = await import('../../client/src/stores/sessionStore.js');

let PASS = 0; let FAILS = 0; const failed = [];
const check = (name, fn) => {
  try {
    fn();
    PASS++; console.log(`  ✓ ${name}`);
  } catch (e) {
    FAILS++; failed.push(name);
    console.log(`  ✗ ${name}\n      ${String((e && e.message) || e).split('\n')[0]}`);
  }
};

const NOW = Date.now();
const NO_KEYS = new Set();
// 「在途」样本:已被 server 接纳、jsonl 里还没有它,且早已超出 20s 宽限。
const inflight = (over = {}) => ({
  queueId: 'b1', text: '并入中', steerId: 'steer-b1', steerState: 'accepted',
  queuedAt: NOW - 300_000, acceptedAt: NOW - 300_000, ...over,
});

console.log('— A 路径:页面重载后的状态复位(stripSteerState 是重载唯一复位入口) —');

// r223(接口 3.10 ②)改写本条:重载时 accepted 不再原样保留,编号合格的转为已交付待核对(按命令行记录核对后才定,
// 仍不判死),编号不合格的转人工复核(一个不合格编号会让整批核对返回 400)。
check('[r223 3.10] A 重载:accepted(在途)不判死 —— 合格编号转已交付待核对,不合格转人工复核', () => {
  const steerId = 'ABCDEF01-2345-4678-9ABC-DEF012345678';
  const out = stripSteerState({ 'sess-a': [
    inflight({ queueId: 'a1', steerId, acceptedAt: NOW - 2000, queuedAt: NOW - 2000 }),
    inflight({ queueId: 'a1b', steerId: 'steer-a1b', acceptedAt: NOW - 2000, queuedAt: NOW - 2000 }),
  ] });
  const [good, bad] = out['sess-a'];
  assert.notEqual(good.steerState, 'needs-review', '重载把在途并入判死 = 用户命中的入口 1(落盘在工具边界,重载几乎必然落在窗口内)');
  assert.deepEqual(good.delivery, { uuid: steerId.toLowerCase(), prev: [], mode: 'now', pid: null, at: NOW - 2000, state: 'reconcile' },
    '编号转小写记进 delivery,按命令行记录核对');
  assert.equal(good.steerId, undefined, '旧字段去掉');
  assert.equal(bad.steerState, 'needs-review');
  assert.deepEqual(bad.holdReason, { code: 'delivery-unconfirmed' });
});

check('[修前应绿] A 重载:unknown 残留照旧复位(不因放宽而漏)', () => {
  const out = stripSteerState({ 'sess-a2': [{ queueId: 'a2', text: 'x', steerId: 'steer-a2', steerState: 'unknown', queuedAt: NOW }] });
  assert.equal(out['sess-a2'][0].steerState, 'needs-review');
  assert.equal(out['sess-a2'][0].attemptWasAmbiguous, true);
});

check('[修前应绿] A 重载:kept(用户已决定保留不发)不复活', () => {
  const out = stripSteerState({ 'sess-a3': [{ queueId: 'a3', text: 'x', steerId: 'steer-a3', steerState: 'kept', attemptWasAmbiguous: false }] });
  assert.equal(out['sess-a3'][0].steerState, 'kept');
});

check('[修前应绿] A 重载:claiming 残留照旧复位为可见 needs-review', () => {
  const out = stripSteerState({
    'sess-a4': [{
      queueId: 'a4', text: '被顶掉的', steerId: 'steer-a4', steerState: 'claiming',
      claimId: 'c1', targetPaneId: 'p1', claimDraft: { queueText: '原文', sourceQueueId: 'a4' },
    }],
  });
  const it = out['sess-a4'][0];
  assert.equal(it.steerState, 'needs-review');
  assert.equal(it.claimId, undefined);
  assert.equal(it.text, '原文');
});

// r223:B(reattach 对账)/ 红线(终局对账)/ C(横幅判据)/ D(App.jsx 三处对账接线)测的是回合收尾对账
// reconcileSteered、宽限 RECONCILE_GRACE_MS、steerStillInFlight —— PLAN 1.4 第 2 条已删,并入结局改由命令行推送决定。

console.log(`\n${PASS} 绿 / ${FAILS} 红`);
if (FAILS) { for (const f of failed) console.log(`  红: ${f}`); process.exit(1); }
console.log('PASS check-r46-steer-turn-alive');
