// A1 A3 A4 A5 A6 A7:接口类。先把会话记录写进隔离家目录,再对隔离后端直连发 GET /api/sessions/:sid/messages 断言。
// 行为清单编号对应接口文件 .devflow/r218-bigturn-page-align-接口.md 的 1 3 4 5 6 7(2 是页面类,在 p-page.spec.mjs)。
// A1 A3 在当前代码上应因断言失败而红(复现);A4 A5 A6 A7 应当是绿(边界与相邻回归)。
import crypto from 'node:crypto';
import { test, expect } from '@playwright/test';
import { MB, seedSession, dropSession, uniqueTag, labelOf, qLabel, aLabel } from './helpers/fixtures.mjs';
import { getMessages } from './helpers/runtime.mjs';
import { roundsSpec, readFullAndCheck, expectedLabels, ABOUT_9MB, OVER_50MB } from './helpers/sizing.mjs';

test.describe.configure({ timeout: 300_000 });

const sha = (m) => crypto.createHash('sha1').update(JSON.stringify(m)).digest('hex');
const pageOf = (r) => ({ status: r.status, labels: r.body.messages.map(labelOf), types: r.body.messages.map((m) => m.type), shas: r.body.messages.map(sha), beforeCursor: r.body.beforeCursor, hasMore: r.body.hasMore, total: r.body.total });

/** 从第一页起用 before=<上一页的 beforeCursor> 逐页往前翻到 hasMore=false;最多翻 40 页,游标不前进就停(防死循环)。 */
async function walk(ctx, limit) {
  const pages = [];
  let before;
  for (let i = 0; i < 40; i += 1) {
    const r = await getMessages(ctx, { limit, before });
    expect(r.status, `第 ${i + 1} 页应为 200`).toBe(200);
    const p = pageOf(r);
    pages.push(p);
    if (!p.hasMore) break;
    if (before !== undefined && p.beforeCursor >= before) break;
    before = p.beforeCursor;
  }
  return pages;
}

test('A1 最新一轮回复约9MB:limit=120 的第一页含这轮的小提问,且紧挨在那条回复之前', async () => {
  const tag = uniqueTag();
  const ctx = seedSession(tag, await roundsSpec(2, { 1: 9 * MB }));
  try {
    await readFullAndCheck(ctx, 2, { index: 1, ...ABOUT_9MB });
    const r = await getMessages(ctx, { limit: 120 });
    expect(r.status).toBe(200);
    const p = pageOf(r);
    expect(p.labels, '第一页应是 [第1轮提问, 第1轮回复],不含第 0 轮').toEqual([qLabel(tag, 1), aLabel(tag, 1)]);
    expect(p.types, '提问是用户消息,紧挨着的是回复').toEqual(['user', 'turn']);
    expect(p.beforeCursor, '这一页第一条在全量里的下标是 2').toBe(2);
    expect(p.hasMore, '左边还有第 0 轮的两条,hasMore 应为 true').toBe(true);
    expect(p.total, 'total 不变').toBe(4);
  } finally { dropSession(ctx); }
});

test('A3 中间某一轮回复约9MB:往前翻时含那一轮的页从这一轮的提问开始,所有页拼起来与全量逐条相同', async () => {
  const tag = uniqueTag();
  const count = 17;
  const bigRound = 10;
  const ctx = seedSession(tag, await roundsSpec(count, { [bigRound]: 9 * MB }));
  try {
    const full = await readFullAndCheck(ctx, count, { index: bigRound, ...ABOUT_9MB });
    const pages = await walk(ctx, 120);
    const bigPage = pages.find((p) => p.labels.includes(aLabel(tag, bigRound)));
    expect(bigPage, '翻页结果里应有含第 10 轮回复的页').toBeTruthy();
    expect(bigPage.labels[0], `含第 ${bigRound} 轮回复的那一页应从这一轮的提问开始(各页开头:${pages.map((p) => p.labels[0]).join(' | ')})`).toBe(qLabel(tag, bigRound));
    expect(bigPage.types[0], '这一页第一条应是用户消息').toBe('user');
    // 逐页拼回全量:越往后翻页越靠前,所以倒着接。
    const joinedLabels = pages.slice().reverse().flatMap((p) => p.labels);
    const joinedShas = pages.slice().reverse().flatMap((p) => p.shas);
    expect(joinedLabels, '所有页拼起来的消息顺序应与全量相同、不重不漏').toEqual(expectedLabels(tag, count));
    expect(joinedShas, '所有页拼起来逐条内容应与全量相同').toEqual(full.map(sha));
    expect(pages[pages.length - 1].hasMore, '翻到头 hasMore 应为 false').toBe(false);
    expect(pages[pages.length - 1].beforeCursor, '翻到头 beforeCursor 应为 0').toBe(0);
  } finally { dropSession(ctx); }
});

test('A4 最后一轮回复超过50MB:第一页照旧只给最新一条回复,不为补提问超过50MB,hasMore 为真', async () => {
  const tag = uniqueTag();
  const ctx = seedSession(tag, await roundsSpec(2, { 1: 56 * MB }));
  try {
    await readFullAndCheck(ctx, 2, { index: 1, ...OVER_50MB });
    const r = await getMessages(ctx, { limit: 120 });
    expect(r.status).toBe(200);
    const p = pageOf(r);
    expect(p.labels, '第一页应只有最新一条(第 1 轮回复)').toEqual([aLabel(tag, 1)]);
    expect(p.types).toEqual(['turn']);
    expect(p.beforeCursor, '这一页第一条的下标是 3').toBe(3);
    expect(p.hasMore, '左边还有更早的消息,hasMore 应为 true').toBe(true);
    expect(p.total).toBe(4);
  } finally { dropSession(ctx); }
});

test('A5 最后一轮回复约9MB但提问不在最新 limit 条之内(limit=1):第一页照旧只给最新一条', async () => {
  const tag = uniqueTag();
  const ctx = seedSession(tag, await roundsSpec(2, { 1: 9 * MB }));
  try {
    await readFullAndCheck(ctx, 2, { index: 1, ...ABOUT_9MB });
    const r = await getMessages(ctx, { limit: 1 });
    expect(r.status).toBe(200);
    const p = pageOf(r);
    expect(p.labels, 'limit=1 时只能给 1 条:最新那条回复').toEqual([aLabel(tag, 1)]);
    expect(p.beforeCursor, '这一页第一条的下标是 3').toBe(3);
    expect(p.hasMore).toBe(true);
    expect(p.total).toBe(4);
  } finally { dropSession(ctx); }
});

test('A6 普通会话300条都很小:limit=120 给最新120条,before=180 再给第60-179条,与改动前相同', async () => {
  const tag = uniqueTag();
  const ctx = seedSession(tag, await roundsSpec(150));
  try {
    const full = await readFullAndCheck(ctx, 150, null);
    const labels = expectedLabels(tag, 150);
    const first = pageOf(await getMessages(ctx, { limit: 120 }));
    expect(first.labels, '第一页应是全量的第 180-299 条').toEqual(labels.slice(180));
    expect(first.shas, '第一页逐条内容应与全量相同').toEqual(full.slice(180).map(sha));
    expect(first.beforeCursor).toBe(180);
    expect(first.hasMore).toBe(true);
    expect(first.total).toBe(300);
    const second = pageOf(await getMessages(ctx, { limit: 120, before: 180 }));
    expect(second.labels, '第二页应是全量的第 60-179 条').toEqual(labels.slice(60, 180));
    expect(second.shas, '第二页逐条内容应与全量相同').toEqual(full.slice(60, 180).map(sha));
    expect(second.beforeCursor).toBe(60);
    expect(second.hasMore).toBe(true);
    expect(second.total).toBe(300);
  } finally { dropSession(ctx); }
});

test('A7 最后一轮很小、更早某一轮回复约9MB:第一页从最后几轮里最早那条完整的提问开始,不为更早那一轮多补内容', async () => {
  const tag = uniqueTag();
  const ctx = seedSession(tag, await roundsSpec(4, { 1: 9 * MB }));
  try {
    await readFullAndCheck(ctx, 4, { index: 1, ...ABOUT_9MB });
    const r = await getMessages(ctx, { limit: 120 });
    expect(r.status).toBe(200);
    const p = pageOf(r);
    expect(p.labels, '第一页应是第 2、3 轮(提问 + 回复),不含第 1 轮的大回复与它的提问').toEqual([qLabel(tag, 2), aLabel(tag, 2), qLabel(tag, 3), aLabel(tag, 3)]);
    expect(p.types).toEqual(['user', 'turn', 'user', 'turn']);
    expect(p.beforeCursor, '这一页第一条的下标是 4').toBe(4);
    expect(p.hasMore).toBe(true);
    expect(p.total).toBe(8);
  } finally { dropSession(ctx); }
});
