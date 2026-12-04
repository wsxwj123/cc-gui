#!/usr/bin/env node
// r207 自检(前端):回合结束核对带 limit 只取最后一页之后,判定与原来拉整份时相同。
//   ① persistedTurnCount:各种「发送开头那份 / 这一页」组合下,「整份回合数 > 发送前回合数」的结论与拿整份算的逐一相同
//      (短会话、发送前已加载到头、发送前只加载了最后一页、这一轮新增超过一页、回合还没落盘);
//   ② (r223 删)窗口证据:回合收尾的并入对账(reconcileSteered / steerWindowJudge)已删,PLAN 1.4 第 2 条;
//   ③ 接线哨兵:peek 请求带 limit;roundLanded 用 persistedTurnCount。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const { persistedTurnCount, pagingHasOlder, HISTORY_PAGE_SIZE } = await import('../../client/src/utils/historyPaging.js');

let passed = 0;
const eq = (a, b, msg) => { assert.deepEqual(a, b, msg); passed += 1; };

// ── ① 回合数换算 ──────────────────────────────────────────────────────
const T0 = Date.parse('2026-11-21T10:00:00.000Z');
let seq = 0;
const msg = (type) => { seq += 1; return { type, uuid: `${type}-${seq}`, timestamp: new Date(T0 + seq * 1000).toISOString(), ...(type === 'turn' ? { text: [`答${seq}`] } : { text: `问${seq}` }) }; };
const history = (pairs) => Array.from({ length: pairs }, () => [msg('user'), msg('turn')]).flat();
const turns = (list) => list.filter((m) => m.type === 'turn').length;
const pageOf = (full, size = HISTORY_PAGE_SIZE) => ({ page: full.slice(-size), pageHasMore: full.length > size });

function check(name, { sendFull, loaded, added, pageSize = HISTORY_PAGE_SIZE }) {
  const origin = sendFull.slice(-loaded);                // 发送开头那份 = 已加载的最后 loaded 条
  const originHasOlder = loaded < sendFull.length;
  const turnsBefore = turns(origin);
  const now = [...sendFull, ...added];
  const oldLanded = turns(now) > turnsBefore;            // 原来:拉整份
  const { page, pageHasMore } = pageOf(now, pageSize);
  const newLanded = persistedTurnCount({ page, pageHasMore, origin, originHasOlder }) > turnsBefore;
  eq(newLanded, oldLanded, `${name}:带 limit 的结论(${newLanded})与拉整份(${oldLanded})相同`);
}
for (const landed of [true, false]) {
  const tail = () => (landed ? [msg('user'), msg('turn')] : [msg('user')]);
  const tag = landed ? '回合已落盘' : '回合还没落盘';
  { const f = history(20); check(`短会话全加载 / ${tag}`, { sendFull: f, loaded: f.length, added: tail() }); }
  { const f = history(70); check(`发送前已加载到头(140 条)/ ${tag}`, { sendFull: f, loaded: f.length, added: tail() }); }
  { const f = history(200); check(`发送前只加载了最后 120 条 / ${tag}`, { sendFull: f, loaded: 120, added: tail() }); }
  { const f = history(70); check(`发送前已加载到头,这一轮新增 130 条 / ${tag}`, { sendFull: f, loaded: f.length,
    added: [msg('user'), ...Array.from({ length: 64 }, () => [msg('user'), msg('turn')]).flat(), ...(landed ? [msg('turn')] : [msg('user')])] }); }
  { const f = history(70); check(`最后一个回合超过 8MB(一页只有 1 条)/ ${tag}`, { sendFull: f, loaded: f.length, added: tail(), pageSize: 1 }); }
}
eq(persistedTurnCount({ page: [], pageHasMore: false, origin: history(3), originHasOlder: false }), 0, 'peek 失败(空页):0 回合 = 不算落盘');
eq(pagingHasOlder({ sessionId: 's', hasMore: true }, 's'), true, '分页账属于本会话:按 hasMore');
eq(pagingHasOlder({ sessionId: 'x', hasMore: true }, 's'), false, '分页账不属于本会话:按没有更早的算');
eq(pagingHasOlder(null, 's'), false, '没有分页账');

// ── ③ 接线哨兵 ────────────────────────────────────────────────────────
{
  const app = readFileSync(join(root, 'client/src/App.jsx'), 'utf8');
  eq(app.includes('/messages?projectHash=${encodeURIComponent(finalizePh)}&limit=${HISTORY_PAGE_SIZE}`'), true, '回合结束 peek 带 limit');
  eq(/\/messages\?projectHash=\$\{encodeURIComponent\(finalizePh\)\}`/.test(app), false, '没有不带 limit 的 peek');
  eq(app.includes('if (!reattachPid && persistedTurnCount({'), true, 'roundLanded 按换算后的回合数比');
}

console.log(`check-r207-peek-window: OK (${passed} assertions)`);
