#!/usr/bin/env node
// r168 白盒自检(后端):历史读取可在请求方断开时中途停下。
//   - parseJsonl 不传 signal / 传了但没中止:结果与旧行为一致;
//   - 开读前已中止:直接以 AbortError 拒绝;读到一半中止:以 AbortError 拒绝且提前结束
//     (r171:判据改成数实际解析的行数,不比耗时 —— 慢机器 / 高负载下耗时比例会误报)。
import assert from 'node:assert/strict';
import { unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseJsonl } from '../../server/utils/jsonl-parser.js';

const file = join(tmpdir(), `r168-history-${process.pid}-${Date.now()}.jsonl`);
const LINES = 12000;
const pad = 'x'.repeat(4000);
writeFileSync(file, `${Array.from({ length: LINES }, (_, i) => JSON.stringify({ i, pad })).join('\n')}\n`);
try {
  // 不传 signal:逐字旧行为
  const all = await parseJsonl(file);
  assert.equal(all.length, LINES);
  assert.equal(all[LINES - 1].i, LINES - 1);

  // 传了 signal 但没中止:结果相同;limit / skip 仍生效
  const idle = new AbortController();
  assert.equal((await parseJsonl(file, { signal: idle.signal })).length, LINES);
  const head = await parseJsonl(file, { limit: 10, skip: 5, signal: idle.signal });
  assert.deepEqual(head.map((r) => r.i), [5, 6, 7, 8, 9, 10, 11, 12, 13, 14]);

  // 开读前已中止 → 直接拒绝
  const pre = new AbortController();
  pre.abort();
  await assert.rejects(parseJsonl(file, { signal: pre.signal }), { name: 'AbortError' });

  // 读到一半中止 → 以 AbortError 拒绝(不给半截结果),且提前结束:包一层 JSON.parse 数解析行数,
  // 解析到第 ABORT_AT 行时中止;之后最多再派发当前这一块里已缓冲的行(64KB / 每行约 4KB ≈ 16 行),
  // 中止后解析的行数应远少于全量。只观察,不改解析结果。
  const ABORT_AT = 200;
  const realParse = JSON.parse;
  let parsedLines = 0;
  const mid = new AbortController();
  JSON.parse = function countingParse(text, ...rest) {
    parsedLines += 1;
    if (parsedLines === ABORT_AT) mid.abort();
    return realParse.call(this, text, ...rest);
  };
  try {
    await assert.rejects(parseJsonl(file, { signal: mid.signal }), { name: 'AbortError' });
    // 多等几轮事件循环:读取若没真停,行数还会接着涨
    for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
  } finally {
    JSON.parse = realParse;
  }
  assert.ok(parsedLines >= ABORT_AT && parsedLines < ABORT_AT + 200,
    `中止后应提前结束:共解析 ${parsedLines} 行(全量 ${LINES} 行,在第 ${ABORT_AT} 行中止)`);
} finally {
  unlinkSync(file);
}

// ── 单页大小上限(sliceMessagesForPage)─────────────────────────────────────
const { HISTORY_PAGE_MAX_BYTES, sliceMessagesForPage } = await import('../../server/utils/history-pagination.js');
const bytesOf = (m) => Buffer.byteLength(JSON.stringify(m), 'utf8');
const pageBytes = (msgs) => msgs.reduce((sum, m) => sum + bytesOf(m), 0);
assert.ok(HISTORY_PAGE_MAX_BYTES >= 7 * 1024 * 1024 && HISTORY_PAGE_MAX_BYTES <= 9 * 1024 * 1024, '上限约 8MB');

// 普通会话:条数到 limit 为止,窗口与原来一致
const small = Array.from({ length: 300 }, (_, i) => ({ uuid: `s${i}`, text: '短消息'.repeat(50) }));
const sp = sliceMessagesForPage(small, { limit: 120 });
assert.equal(sp.messages.length, 120);
assert.equal(sp.beforeCursor, 180);
assert.equal(sp.hasMore, true);
assert.equal(sp.total, 300);

// 大消息:从最新往前累计,下一条会超限就停;逐页翻完不重不漏,最后一页游标为 0
const big = Array.from({ length: 30 }, (_, i) => ({ uuid: `b${i}`, out: 'y'.repeat(1_000_000) }));
const first = sliceMessagesForPage(big, { limit: 120 });
assert.equal(first.messages.length, 8, '每条约 1MB → 8 条');
assert.ok(pageBytes(first.messages) <= HISTORY_PAGE_MAX_BYTES);
assert.equal(first.messages.at(-1).uuid, 'b29', '含最新一条');
assert.equal(first.beforeCursor, 22);
assert.equal(first.hasMore, true);
assert.equal(first.total, 30);
const seen = [...first.messages];
let cur = first;
while (cur.hasMore) {
  cur = sliceMessagesForPage(big, { limit: 120, before: cur.beforeCursor });
  assert.ok(pageBytes(cur.messages) <= HISTORY_PAGE_MAX_BYTES);
  assert.equal(cur.total, 30);
  seen.unshift(...cur.messages);
}
assert.equal(cur.beforeCursor, 0);
assert.deepEqual(seen.map((m) => m.uuid), big.map((m) => m.uuid), '拼起来等于全量、无重复');

// 中文按 UTF-8 字节算(每字 3 字节):每条约 3MB → 2 条;按字符数算会给到 8 条
const zh = Array.from({ length: 10 }, (_, i) => ({ uuid: `z${i}`, text: '中'.repeat(1_000_000) }));
assert.equal(sliceMessagesForPage(zh, { limit: 120 }).messages.length, 2);

// 最新一条自己就超限:至少给这 1 条;limit 仍是条数上限
const huge = [...small.slice(0, 5), { uuid: 'h', out: 'z'.repeat(HISTORY_PAGE_MAX_BYTES + 10) }];
const hp = sliceMessagesForPage(huge, { limit: 120 });
assert.deepEqual(hp.messages.map((m) => m.uuid), ['h']);
assert.equal(hp.beforeCursor, 5);
assert.equal(hp.hasMore, true);
assert.equal(sliceMessagesForPage(big, { limit: 3 }).messages.length, 3);

// 不带 limit:全量,不受大小上限影响
const fullPage = sliceMessagesForPage(big, {});
assert.equal(fullPage.messages.length, 30);
assert.equal(fullPage.hasMore, false);
assert.equal(fullPage.beforeCursor, 0);

// before=0 / 空列表:空窗口语义不变
assert.deepEqual(sliceMessagesForPage(big, { limit: 120, before: 0 }), { messages: [], hasMore: false, beforeCursor: null, total: 30 });
assert.deepEqual(sliceMessagesForPage([], { limit: 120 }), { messages: [], hasMore: false, beforeCursor: null, total: 0 });

// ── r218:按大小截断落在一轮中间时,往前补到这一轮的提问(整页不超过 50MB)────────────────
// 上面的夹具不带消息类型 → 找不到提问 → 行为与 r168 相同(那几条断言照旧成立就是证明)。
const { HISTORY_PAGE_ROUND_MAX_BYTES } = await import('../../server/utils/history-pagination.js');
assert.equal(HISTORY_PAGE_ROUND_MAX_BYTES, 50 * 1024 * 1024, '补提问时整页上限 50MB');
const MB = 1024 * 1024;
const ask = (id, extra = {}) => ({ type: 'user', uuid: `q${id}`, text: `问${id}`, timestamp: '2026-11-30T00:00:00.000Z', ...extra });
const reply = (id, bytes = 0) => ({ type: 'turn', uuid: `a${id}`, text: ['答'], out: 'y'.repeat(bytes) });
const notice = (id) => ({ type: 'task-notice', uuid: `n${id}`, text: '后台任务结束' });
const uuidsOf = (page) => page.messages.map((m) => m.uuid);

// 行为 1:最新一轮回复约 9MB → 第一页是 [这一轮的提问, 回复],游标 / hasMore / total 照实给
const lastBig = [ask(0), reply(0), ask(1), reply(1, 9 * MB)];
const lb = sliceMessagesForPage(lastBig, { limit: 120 });
assert.deepEqual(uuidsOf(lb), ['q1', 'a1'], '截断落在一轮中间:补到这一轮的提问');
assert.equal(lb.beforeCursor, 2);
assert.equal(lb.hasMore, true);
assert.equal(lb.total, 4);
assert.ok(pageBytes(lb.messages) > HISTORY_PAGE_MAX_BYTES, '为补提问,这一页可以超过 8MB');

// 行为 4:补成的页恰好 50MB 照补;多 1 字节就照旧只给最新一条
{
  const fill = HISTORY_PAGE_ROUND_MAX_BYTES - bytesOf(ask(1)) - bytesOf(reply(1, 0));
  const exact = [ask(0), reply(0), ask(1), reply(1, fill)];
  assert.equal(pageBytes(exact.slice(2)), HISTORY_PAGE_ROUND_MAX_BYTES, '夹具自检:后两条恰好 50MB');
  assert.deepEqual(uuidsOf(sliceMessagesForPage(exact, { limit: 120 })), ['q1', 'a1'], '恰好 50MB:补');
}
{
  const fill = HISTORY_PAGE_ROUND_MAX_BYTES - bytesOf(ask(1)) - bytesOf(reply(1, 0)) + 1;
  const over = sliceMessagesForPage([ask(0), reply(0), ask(1), reply(1, fill)], { limit: 120 });
  assert.deepEqual(uuidsOf(over), ['a1'], '补到提问会超过 50MB:照旧只给最新一条');
  assert.equal(over.beforeCursor, 3);
  assert.equal(over.hasMore, true);
}

// 行为 5:条数上限仍然作数;条数上限之内找不到提问 → 照旧
const lim1 = sliceMessagesForPage(lastBig, { limit: 1 });
assert.deepEqual(uuidsOf(lim1), ['a1'], 'limit=1:只给最新一条');
assert.equal(lim1.beforeCursor, 3);
assert.equal(lim1.hasMore, true);
const noted = [ask(0), reply(0), ask(1), notice(1), reply(1, 9 * MB)];
assert.deepEqual(uuidsOf(sliceMessagesForPage(noted, { limit: 2 })), ['a1'], '条数上限之内只有不是提问的条目:照旧');
assert.deepEqual(uuidsOf(sliceMessagesForPage(noted, { limit: 3 })), ['q1', 'n1', 'a1'], '提问刚好在条数上限之内:补到提问');

// 「提问」的口径:并入消息(steered)与打断标记都不算,补到这一轮开头的那条提问
const steeredRound = [ask(0), reply(0), ask(1), reply('1a', 1000), ask('s', { steered: true }), reply('1b', 9 * MB)];
assert.deepEqual(uuidsOf(sliceMessagesForPage(steeredRound, { limit: 120 })), ['q1', 'a1a', 'qs', 'a1b'], '并入消息不是一轮的提问');
const stoppedRound = [ask(0), reply(0), ask(1), reply(1, 9 * MB), { type: 'user', uuid: 'i1', text: '[Request interrupted by user]' }];
assert.deepEqual(uuidsOf(sliceMessagesForPage(stoppedRound, { limit: 120 })), ['q1', 'a1', 'i1'], '打断标记不是提问');

// 行为 7:截断处正好在提问前(最后几轮都小、更早一轮约 9MB)→ 与改动前相同,不为更早那一轮多补
const earlierBig = [ask(0), reply(0), ask(1), reply(1, 9 * MB), ask(2), reply(2), ask(3), reply(3)];
const eb = sliceMessagesForPage(earlierBig, { limit: 120 });
assert.deepEqual(uuidsOf(eb), ['q2', 'a2', 'q3', 'a3']);
assert.equal(eb.beforeCursor, 4);
assert.equal(eb.hasMore, true);

// 行为 6:带类型的普通会话(300 条都小)→ 没按大小截断,逐条与改动前相同
const typedSmall = Array.from({ length: 150 }, (_, i) => [ask(i), reply(i, 100)]).flat();
const ts1 = sliceMessagesForPage(typedSmall, { limit: 120 });
assert.equal(ts1.messages.length, 120);
assert.equal(ts1.messages[0], typedSmall[180]);
assert.equal(ts1.beforeCursor, 180);
const ts2 = sliceMessagesForPage(typedSmall, { limit: 120, before: 180 });
assert.equal(ts2.messages[0], typedSmall[60]);
assert.equal(ts2.messages.length, 120);
assert.equal(ts2.beforeCursor, 60);
assert.equal(ts2.hasMore, true);

// 行为 3:混合大小的会话逐页往前翻 —— 拼起来与全量逐条相同、不重不漏;每页不超过条数上限;
// 超过 8MB 的页要么只有一条,要么从提问开始且不超过 50MB。第 2 轮约 9MB;第 4 轮被通知切成两段共约 12MB;
// 第 6 轮超过 50MB;第 8–10 轮各 3MB。
const mixed = [];
[0, 0, 9 * MB, 0, 'split', 0, 55 * MB, 0, 3 * MB, 3 * MB, 3 * MB, 0].forEach((size, i) => {
  mixed.push(ask(i));
  if (size === 'split') mixed.push(reply(`${i}x`, 6 * MB), notice(i), reply(i, 6 * MB));
  else mixed.push(reply(i, size));
});
for (const limit of [120, 5]) {
  const pages = [];
  let page = sliceMessagesForPage(mixed, { limit });
  pages.push(page);
  while (page.hasMore) {
    const prevCursor = page.beforeCursor;
    page = sliceMessagesForPage(mixed, { limit, before: prevCursor });
    assert.ok(page.beforeCursor < prevCursor, `limit=${limit}:游标逐页往前`);
    assert.equal(page.total, mixed.length);
    pages.push(page);
  }
  assert.equal(page.beforeCursor, 0, `limit=${limit}:翻到头游标为 0`);
  const joined = pages.slice().reverse().flatMap((p) => p.messages);
  assert.equal(joined.length, mixed.length, `limit=${limit}:拼起来条数与全量相同`);
  joined.forEach((m, i) => assert.equal(m, mixed[i], `limit=${limit}:第 ${i} 条与全量相同`));
  for (const p of pages) {
    const b = pageBytes(p.messages);
    assert.ok(p.messages.length <= limit, `limit=${limit}:条数上限作数`);
    assert.ok(b <= HISTORY_PAGE_MAX_BYTES || p.messages.length === 1
      || (p.messages[0].type === 'user' && b <= HISTORY_PAGE_ROUND_MAX_BYTES), `limit=${limit}:页大小 ${b} 越界`);
  }
  const pageWith = (uuid) => pages.find((p) => p.messages.some((m) => m.uuid === uuid));
  assert.equal(pageWith('a2').messages[0].uuid, 'q2', `limit=${limit}:约 9MB 那一轮所在页从这一轮的提问开始`);
  assert.deepEqual(uuidsOf(pageWith('a6')), ['a6'], `limit=${limit}:超过 50MB 的一轮照旧只给那一条`);
  if (limit === 120) assert.equal(pageWith('a4x').messages[0].uuid, 'q4', '被通知切成两段的一轮,所在页从这一轮的提问开始');
}

console.log('check-r168-history-server: OK');
