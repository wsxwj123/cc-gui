#!/usr/bin/env node
// r223(接口 3.10 ②、方案 1.5):升级后首次加载,凡旧 accepted 条目都要转换 —— 编号合格的转已交付待核对,
// 编号缺失或不合格的转人工复核(delivery-unconfirmed)。旧的对账已删,没有 steerId 的 accepted 若原样留下,
// 会永远挡在队首(⚡ 灰、没有说明也没有处理按钮),后面的消息都发不出去。
// 先测纯函数 stripSteerState,再真 import client/src/stores/sessionStore.js 走一遍加载路径(本地存储预置旧条目)。
// node tests/unit/check-r223-accepted-migration.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const storage = new Map();
globalThis.localStorage = {
  getItem: (k) => storage.get(k) ?? null,
  setItem: (k, v) => { storage.set(k, String(v)); },
  removeItem: (k) => { storage.delete(k); },
  key: (i) => [...storage.keys()][i] ?? null,
  get length() { return storage.size; },
};
globalThis.fetch = async () => { throw new TypeError('本单测不发请求'); };

const SQ = await import('../../client/src/utils/steerQueue.js');

let checks = 0;
const eq = (a, b, m) => { assert.deepEqual(a, b, m); checks++; };
const U1 = 'abcdef01-2345-4678-9abc-def012345678';
const REVIEW = { steerState: 'needs-review', holdReason: { code: 'delivery-unconfirmed' } };
const legacy = (queueId, extra = {}) => ({ queueId, text: queueId, queuedAt: 10, steerState: 'accepted', acceptedAt: 20, missCount: 1, ...extra });

// ── A 纯函数:各种编号形态的旧 accepted ───────────────────────────────────────────────
{
  const noId = legacy('no-id');
  const emptyId = legacy('empty-id', { steerId: '' });
  const nullId = legacy('null-id', { steerId: null });
  const numId = legacy('num-id', { steerId: 12345 });
  const good = legacy('good', { steerId: U1.toUpperCase() });
  const plain = { queueId: 'plain', text: 'plain', queuedAt: 30 };
  const out = SQ.stripSteerState({ S: [noId, emptyId, nullId, numId, good, plain] }).S;
  eq(out.map((it) => it.queueId), ['no-id', 'empty-id', 'null-id', 'num-id', 'good', 'plain'], 'A:任何条目都不删,顺序不变');
  eq(out.filter((it) => it.steerState === 'accepted').length, 0, 'A:加载后不再有 accepted 条目');
  for (const [i, id] of ['no-id', 'empty-id', 'null-id', 'num-id'].entries()) {
    eq(out[i], { queueId: id, text: id, queuedAt: 10, ...REVIEW }, `A ${id}:编号缺失或不是字符串 → 人工复核,去掉四个旧字段`);
  }
  eq(out[4], { queueId: 'good', text: 'good', queuedAt: 10, delivery: { uuid: U1, prev: [], mode: 'now', pid: null, at: 20, state: 'reconcile' } },
    'A 编号合格:照旧转已交付待核对(转小写,at 取 acceptedAt)');
  eq(out[5], plain, 'A 本地待发:原样');
}

// ── B 转换之后队首不再死锁:有说明、有处理入口,用户「保留不发」之后后面的消息排得出去 ─────────────────
{
  const [head, next] = SQ.stripSteerState({ S: [legacy('stuck'), { queueId: 'after', text: 'after', queuedAt: 40 }] }).S;
  eq(SQ.steerBlockReason([head, next]), 'review', 'B:队首挡住 ⚡ 的原因是「待人工复核」(排队栏给出取回 / 保留 / 删除入口),不再是没有说明的 none');
  eq(SQ.firstDrainableIndex([head, next]), -1, 'B:复核条目照旧挡住排空(不越过它先发后面的)');
  eq(SQ.firstDrainableIndex([{ ...head, steerState: 'kept' }, next]), 1, 'B:用户选「保留不发」后,后面的本地待发条目排得出去');
}

// ── C 真加载路径:本地存储里的旧条目在状态库加载时转换,并写回本地存储 ─────────────────────────────
{
  storage.set('cgui-message-queue', JSON.stringify({ 'sess-legacy': [legacy('stuck'), { queueId: 'after', text: 'after', queuedAt: 40 }] }));
  const { useStore } = await import('../../client/src/stores/sessionStore.js');
  const loaded = useStore.getState().messageQueue['sess-legacy'] || [];
  eq(loaded.map((it) => it.queueId), ['stuck', 'after'], 'C:两条都在');
  eq(loaded[0], { queueId: 'stuck', text: 'stuck', queuedAt: 10, ...REVIEW }, 'C:没有 steerId 的旧 accepted 加载后是人工复核');
  const persisted = JSON.parse(storage.get('cgui-message-queue') || '{}')['sess-legacy'] || [];
  eq(persisted[0]?.steerState, 'needs-review', 'C:转换结果写回本地存储(下次加载不再是 accepted)');
}

// ── D 不可达的分支已删:排队栏不再有 accepted 原因码与 unknown 状态行 ─────────────────────────────
{
  const input = readFileSync(new URL('../../client/src/components/ChatInput.jsx', import.meta.url), 'utf8');
  assert.doesNotMatch(input, /case 'accepted'/, 'D:⚡ 说明里没有 accepted 分支'); checks++;
  assert.doesNotMatch(input, /q\.steerState === 'unknown'/, 'D:排队栏没有 unknown 状态行'); checks++;
}

console.log(`check-r223-accepted-migration: ${checks} 项全部通过`);
