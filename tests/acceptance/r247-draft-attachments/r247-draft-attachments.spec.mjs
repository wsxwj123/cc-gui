// r247 输入框附件随草稿保存 · 黑盒验收。只依据接口文件(行为清单 1-13 与错误契约),只通过页面、页面发出的 HTTP 请求与对外接口观察。
// T01-T13 对应行为清单 1-13(第 9 条拆成 T09a / T09b 两个分支);T14 补「退出应用后重开」(用关页再开新页代替);T15 对应错误契约第 3 条。
// 标【复现】的用例在改动之前应当因断言不成立而失败;标【回归】的应当通过(T06 在改动前已成立,守住「发送成功后不残留」不被改坏)。
import fs from 'node:fs';
import { test as base, expect } from '@playwright/test';
import { seedTrio, writeScenario, requestAbort, deleteUploaded } from './helpers/fixtures.mjs';
import {
  boot, reload, openSession, sidebarRow, messageList, stopBtn, panes, focusPane, composer, cards, cardInfos, queueItems,
  expectCardsDone, expectCardCount, addFiles, addAndWait, pasteImage, imageFile, textFile, recordChat, sendByEnter,
  gateUploads, failFirstUpload, expectHint, expectNoHint, uniqueTag, basenameOf, sleep,
} from './helpers/ui.mjs';

// 页面出现未捕获错误即失败。
const test = base.extend({
  page: async ({ page }, use) => {
    const errors = [];
    page.on('pageerror', (e) => errors.push(String((e && e.message) || e)));
    await use(page);
    expect(errors, '页面出现未捕获错误(pageerror)').toEqual([]);
  },
});

let currentCtx = null;
test.afterEach(async () => {
  if (!currentCtx) return;
  requestAbort(currentCtx.workspaceName); // 让假命令行把遗留的长回合尽快收尾
  await sleep(300);
  currentCtx = null;
});

async function begin(page, opts) {
  const ctx = seedTrio(uniqueTag());
  currentCtx = ctx;
  writeScenario({ chunkCount: 20, chunkIntervalMs: 50 });
  await boot(page, opts);
  return ctx;
}
/** 打开会话并确认对话区显示的就是它(历史文字里带本会话标记)。 */
async function open(page, ctx, key) {
  await openSession(page, ctx[key].marker);
  await expect(messageList(page).first(), `应切到会话 ${key}`).toContainText(ctx[key].marker, { timeout: 20_000 });
}
/** 收集页面所有 POST /api/upload 应答里的路径(按应答先后)。 */
function trackUploads(page) {
  const bodies = [];
  page.on('response', (r) => { if (r.request().method() === 'POST' && new URL(r.url()).pathname === '/api/upload') bodies.push(r.json().catch(() => null)); });
  const walk = (o, acc) => { if (Array.isArray(o)) o.forEach((x) => walk(x, acc)); else if (o && typeof o === 'object') for (const [k, v] of Object.entries(o)) { if (k === 'path' && typeof v === 'string') acc.push(v); else walk(v, acc); } return acc; };
  return async () => { const acc = []; for (const j of await Promise.all(bodies)) walk(j, acc); return acc; };
}
const noCardsStable = async (scope, what) => {
  await expectCardCount(scope, 0, what);
  await sleep(1_200);
  await expectCardCount(scope, 0, `${what}(再等 1.2 秒仍然没有)`, 3_000);
};
const SIZE_KB = /\d(\.\d+)?\s*KB/i;
const removeBtn = (card) => card.getByRole('button', { name: /移除/ }).or(card.locator('[title*="移除"], [aria-label*="移除"]')).first();
const retryBtn = (card) => card.getByText('重试上传').or(card.locator('[title*="重试上传"], [aria-label*="重试上传"]')).first();

// ───────────────────────── 行为清单 1-3 ─────────────────────────
test('T01 【复现】会话A粘贴图片并写字不发送,切到B再切回A:文字与图片卡片都在,点发送消息带这张图', async ({ page }) => {
  const ctx = await begin(page);
  const uploaded = trackUploads(page);
  await open(page, ctx, 'A');
  await composer(page).fill('看这张图');
  await pasteImage(page, page, imageFile('r247-paste.png'), 1, (d) => test.info().annotations.push({ type: 'paste-route', description: d }));
  await expectCardsDone(page, 1, '粘贴后');
  await open(page, ctx, 'B');
  await open(page, ctx, 'A');
  await expect(composer(page), '切回 A 后文字草稿应在').toHaveValue('看这张图');
  await expectCardsDone(page, 1, '切回 A 后图片卡片应恢复');
  const [p] = await uploaded();
  expect(p, '应读到上传路径').toBeTruthy();
  const chats = recordChat(page);
  expect(await sendByEnter(page, page), '发送应答状态').toBe(200);
  expect(chats.length, '应发出 1 个 /api/chat').toBe(1);
  expect(chats[0], '发出的请求体应带这张图的文件位置').toContain(basenameOf(p));
});

test('T02 【复现】会话A选一个PDF上传完成不发送,刷新页面后进入A:卡片在且有文件名与大小,发送后消息带这个文件', async ({ page }) => {
  const ctx = await begin(page);
  await open(page, ctx, 'A');
  await composer(page).fill('看这个PDF');
  const [p] = await addAndWait(page, page, [textFile('r247-doc.pdf', 'application/pdf')], 1, '添加 PDF');
  await reload(page);
  await open(page, ctx, 'A');
  await expectCardsDone(page, 1, '刷新后进入 A');
  const [c] = await cardInfos(page);
  expect(c.text, '卡片应显示原文件名').toContain('r247-doc.pdf');
  expect(c.text, '卡片应显示文件大小(KB)').toMatch(SIZE_KB);
  const chats = recordChat(page);
  expect(await sendByEnter(page, page)).toBe(200);
  expect(chats[0], '发出的请求体应带这个文件的位置').toContain(basenameOf(p));
});

test('T03 【复现】会话A两张图移除一张,切走切回、再刷新进入:两次都只剩未移除的那张', async ({ page }) => {
  const ctx = await begin(page);
  await open(page, ctx, 'A');
  await addAndWait(page, page, [imageFile('r247-a.png'), imageFile('r247-b.png')], 2, '添加两张图');
  const bCard = cards(page).filter({ has: page.locator('img[alt="r247-b.png"]') });
  await expect(bCard, 'b.png 应有自己的卡片').toHaveCount(1);
  await bCard.hover();
  await removeBtn(bCard).click();
  await expectCardCount(page, 1, '移除 b.png 后应剩 1 张');
  const only = async (what) => {
    await expectCardsDone(page, 1, what);
    const infos = await cardInfos(page);
    expect(infos.map((i) => i.alt), `${what}:剩下的应是 a.png`).toEqual(['r247-a.png']);
  };
  await only('移除后');
  await open(page, ctx, 'B');
  await open(page, ctx, 'A');
  await only('切走再切回后');
  await reload(page);
  await open(page, ctx, 'A');
  await only('刷新后进入 A');
});

// ───────────────────────── 行为清单 4-7 ─────────────────────────
test('T04 【复现】分屏左格A挂图、右格B挂文件,左格换到C再换回A:左格恢复图片卡片,右格始终只有b.txt,C里没有附件', async ({ page }) => {
  const ctx = await begin(page, { split: true });
  await expect(panes(page), '应是两格分屏').toHaveCount(2, { timeout: 30_000 });
  const left = panes(page).nth(0);
  const right = panes(page).nth(1);
  await focusPane(page, 0);
  await openSession(page, ctx.A.marker);
  await expect(left, '左格应显示会话 A').toContainText(ctx.A.marker, { timeout: 20_000 });
  await addAndWait(page, left, [imageFile('r247-a.png')], 1, '左格添加 a.png');
  await focusPane(page, 1);
  await openSession(page, ctx.B.marker);
  await expect(right, '右格应显示会话 B').toContainText(ctx.B.marker, { timeout: 20_000 });
  await addAndWait(page, right, [textFile('r247-b.txt')], 1, '右格添加 b.txt');
  await focusPane(page, 0);
  await openSession(page, ctx.C.marker);
  await expect(left, '左格应换成会话 C').toContainText(ctx.C.marker, { timeout: 20_000 });
  await expectCardCount(left, 0, '会话 C 的输入框里不应出现 a.png 或 b.txt');
  let r = await cardInfos(right);
  expect(r.map((i) => i.text.includes('r247-b.txt')), '右格此时只有 b.txt').toEqual([true]);
  await openSession(page, ctx.A.marker);
  await expect(left, '左格应换回会话 A').toContainText(ctx.A.marker, { timeout: 20_000 });
  await expectCardsDone(left, 1, '左格换回 A 后');
  expect((await cardInfos(left)).map((i) => i.alt), '左格应是 a.png').toEqual(['r247-a.png']);
  r = await cardInfos(right);
  expect(r.map((i) => i.text.includes('r247-b.txt')), '右格始终只有 b.txt').toEqual([true]);
});

test('T05 【复现】卡片显示「上传中…」时切到B:B里没有这张卡;上传完成后切回A:卡片显示文件名与大小并可发送', async ({ page }) => {
  const ctx = await begin(page);
  await open(page, ctx, 'A');
  const gate = await gateUploads(page);
  const h = await addFiles(page, page, [textFile('r247-big.txt')]);
  await expect.poll(async () => (await cardInfos(page)).map((i) => /上传中/.test(i.text)), { message: '上传被拦住时卡片应显示「上传中…」', timeout: 15_000 }).toEqual([true]);
  await open(page, ctx, 'B');
  await noCardsStable(page, 'B 的输入框里不应出现 A 的上传中卡片');
  gate.release();
  const [p] = await h.paths(1);
  await sleep(800);
  await open(page, ctx, 'A');
  await expectCardsDone(page, 1, '上传完成后切回 A');
  const [c] = await cardInfos(page);
  expect(c.text, '卡片应显示文件名').toContain('r247-big.txt');
  expect(c.text, '卡片应显示大小').toMatch(SIZE_KB);
  await composer(page).fill('发这个');
  const chats = recordChat(page);
  expect(await sendByEnter(page, page)).toBe(200);
  expect(chats[0], '发出的请求体应带这个文件的位置').toContain(basenameOf(p));
});

test('T06 【回归】会话A挂附件发送成功后:切走再切回、刷新后进入A,输入框里都没有附件卡片', async ({ page }) => {
  const ctx = await begin(page);
  writeScenario({ chunkCount: 30, chunkIntervalMs: 100 });
  await open(page, ctx, 'A');
  await composer(page).fill('发一张图');
  await addAndWait(page, page, [imageFile('r247-sent.png')], 1, '添加图片');
  expect(await sendByEnter(page, page), '发送应成功').toBe(200);
  await noCardsStable(page, '发送成功后输入框应无卡片');
  await expect(stopBtn(page), '这一轮应结束').toHaveCount(0, { timeout: 60_000 });
  await open(page, ctx, 'B');
  await open(page, ctx, 'A');
  await noCardsStable(page, '切走再切回 A');
  await reload(page);
  await open(page, ctx, 'A');
  await noCardsStable(page, '刷新后进入 A');
});

test('T07 【复现】新建会话回复进行中写「第二条」并挂图,这一轮结束后切走再切回、刷新后进入:两次都有文字和图', async ({ page }) => {
  const ctx = await begin(page);
  writeScenario({ chunkCount: 60, chunkIntervalMs: 100 });
  await open(page, ctx, 'A');
  const btn = page.getByRole('button', { name: '新建会话' }).first();
  await expect(btn, '应有「新建会话」按钮').toBeVisible({ timeout: 15_000 });
  await btn.click();
  const FIRST = `R247FIRST${ctx.tag}`;
  await expect(composer(page)).toBeVisible({ timeout: 15_000 });
  await composer(page).fill(FIRST);
  await composer(page).press('Enter');
  await expect(stopBtn(page), '第一条发出后应进入回复中').toBeVisible({ timeout: 30_000 });
  await composer(page).fill('第二条');
  await addAndWait(page, page, [imageFile('r247-second.png')], 1, '回复进行中挂图');
  await expect(stopBtn(page), '这一轮应结束').toHaveCount(0, { timeout: 90_000 });
  const pattern = new RegExp(`${FIRST}|短标题`);
  await expect(sidebarRow(page, pattern), '会话应出现在侧栏').toBeVisible({ timeout: 30_000 });
  const check = async (what) => {
    await expect(composer(page), `${what}:应有「第二条」`).toHaveValue('第二条');
    await expectCardsDone(page, 1, `${what}:图片卡片应在`);
  };
  await open(page, ctx, 'B');
  await openSession(page, FIRST, { rowPattern: pattern });
  await check('切走再切回');
  await reload(page);
  await openSession(page, FIRST, { rowPattern: pattern });
  await check('刷新后进入');
});

// ───────────────────────── 行为清单 8-11 ─────────────────────────
test('T08 【复现】附件上传完成后上传目录里的文件被删,刷新后进入A:卡片不恢复,出现「1 个附件未能恢复」提示,文字草稿在、发送按钮可用', async ({ page }) => {
  const ctx = await begin(page);
  await open(page, ctx, 'A');
  await composer(page).fill('草稿文字不丢');
  const [p] = await addAndWait(page, page, [textFile('r247-gone.txt')], 1, '添加文件');
  await sleep(800);
  deleteUploaded(p);
  await reload(page);
  await open(page, ctx, 'A');
  await expectHint(page, 1, '刷新后进入 A');
  await noCardsStable(page, '文件已被清理,卡片不应恢复');
  await expect(composer(page), '文字草稿照常恢复').toHaveValue('草稿文字不丢');
  await expect(page.locator('[data-cgui="composer"]').getByRole('button', { name: /发送/ }).first(), '发送按钮不因此禁用').toBeEnabled();
});

test('T09a 【复现】上传返回500后卡片显示「上传失败」:切到B再切回A,失败卡片仍在,点「重试上传」可重新上传', async ({ page }) => {
  const ctx = await begin(page);
  await open(page, ctx, 'A');
  await failFirstUpload(page);
  await addFiles(page, page, [textFile('r247-fail.txt')]);
  await expect.poll(async () => (await cardInfos(page)).map((i) => /上传失败/.test(i.text)), { message: '上传返回 500 后卡片应显示「上传失败」', timeout: 20_000 }).toEqual([true]);
  await open(page, ctx, 'B');
  await open(page, ctx, 'A');
  await expect.poll(async () => (await cardInfos(page)).map((i) => /上传失败/.test(i.text)), { message: '切回 A 后失败卡片仍应在', timeout: 15_000 }).toEqual([true]);
  await retryBtn(cards(page).first()).click();
  await expectCardsDone(page, 1, '点重试上传后');
  expect((await cardInfos(page))[0].text, '重试后卡片仍是这个文件').toContain('r247-fail.txt');
});

test('T09b 【复现】上传返回500的失败卡片,刷新后进入A:不显示该卡片,出现「1 个附件未能恢复」提示', async ({ page }) => {
  const ctx = await begin(page);
  await open(page, ctx, 'A');
  await failFirstUpload(page);
  await addFiles(page, page, [textFile('r247-fail2.txt')]);
  await expect.poll(async () => (await cardInfos(page)).map((i) => /上传失败/.test(i.text)), { message: '卡片应显示「上传失败」', timeout: 20_000 }).toEqual([true]);
  await reload(page);
  await open(page, ctx, 'A');
  await expectHint(page, 1, '刷新后进入 A');
  await noCardsStable(page, '失败的卡片刷新后不恢复');
});

test('T10 【复现】会话A挂20MB的PNG上传完成不发送,刷新后进入A:卡片在且缩略图能显示,本地存储里的附件记录不含图片内容且不超过1KB', async ({ page }) => {
  const ctx = await begin(page);
  await open(page, ctx, 'A');
  await addAndWait(page, page, [imageFile('r247-huge.png', 2600, 2600, 0)], 1, '添加 20MB 图片');
  await reload(page);
  await open(page, ctx, 'A');
  await expectCardsDone(page, 1, '刷新后进入 A');
  await expect.poll(async () => (await cardInfos(page)).map((i) => i.loaded), { message: '缩略图应按文件位置重新读取并显示', timeout: 30_000 }).toEqual([true]);
  const recs = await page.evaluate(() => {
    const out = [];
    for (let i = 0; i < localStorage.length; i += 1) {
      const k = localStorage.key(i); const v = localStorage.getItem(k) || '';
      if (v.includes('r247-huge')) out.push({ k, len: v.length, hasImageData: /data:image|[A-Za-z0-9+/=]{300,}/.test(v) });
    }
    return out;
  });
  expect(recs.length, '本地存储里应有这份附件的记录').toBeGreaterThan(0);
  for (const r of recs) {
    expect(r.hasImageData, `记录 ${r.k} 不应含图片内容`).toBe(false);
    expect(r.len, `记录 ${r.k} 的长度`).toBeLessThanOrEqual(1024);
  }
});

test('T11 【复现】会话A一次选30个小文本文件上传完成,刷新后进入A:30张卡片都在,顺序与添加时一致', async ({ page }) => {
  const ctx = await begin(page);
  await open(page, ctx, 'A');
  const names = Array.from({ length: 30 }, (_, i) => `r247-f${String(i + 1).padStart(2, '0')}.txt`);
  await addAndWait(page, page, names.map((n) => textFile(n)), 30, '一次添加 30 个文件');
  const order = async () => (await cardInfos(page)).map((i) => (i.text.match(/r247-f\d\d\.txt/) || ['?'])[0]);
  expect(await order(), '刷新前 30 张卡片的顺序应与添加时一致').toEqual(names);
  await reload(page);
  await open(page, ctx, 'A');
  await expectCardsDone(page, 30, '刷新后进入 A', 60_000);
  expect(await order(), '刷新后 30 张卡片的顺序应与添加时一致').toEqual(names);
});

// ───────────────────────── 行为清单 12-13(相邻回归) ─────────────────────────
test('T12 【回归】会话A只写文字不发送:切到B再切回、刷新后进入A,两次文字都在;B的输入框始终为空', async ({ page }) => {
  const ctx = await begin(page);
  await open(page, ctx, 'A');
  await composer(page).fill('草稿文字');
  await open(page, ctx, 'B');
  await expect(composer(page), 'B 的输入框应为空').toHaveValue('');
  await open(page, ctx, 'A');
  await expect(composer(page), '切回 A 后文字应在').toHaveValue('草稿文字');
  await reload(page);
  await open(page, ctx, 'A');
  await expect(composer(page), '刷新后进入 A,文字应在').toHaveValue('草稿文字');
  await open(page, ctx, 'B');
  await expect(composer(page), '刷新后 B 的输入框仍应为空').toHaveValue('');
});

test('T13 【回归】回复进行中挂图发送进入待发列表,点「取出到输入框重新编辑」:文字与图片卡片回到输入框,再发送重新进入待发列表且输入框清空', async ({ page }) => {
  const ctx = await begin(page);
  writeScenario({ chunkCount: 1200, chunkIntervalMs: 50 });
  await open(page, ctx, 'A');
  await composer(page).fill(`R247-open-${ctx.tag}`);
  await composer(page).press('Enter');
  await expect(stopBtn(page), '开场消息发出后应进入回复中').toBeVisible({ timeout: 30_000 });
  await composer(page).fill('排队的文字');
  await addAndWait(page, page, [imageFile('r247-q.png')], 1, '回复进行中挂图');
  await composer(page).focus();
  await composer(page).press('Enter');
  await expect(queueItems(page), '应进入待发列表').toHaveCount(1, { timeout: 15_000 });
  await expect(composer(page), '入列后输入框应清空').toHaveValue('');
  await expectCardCount(page, 0, '入列后卡片应清空');
  await queueItems(page).first().locator('button[title="取出到输入框重新编辑"]').click();
  await expect(composer(page), '取出后输入框应显示原文字').toHaveValue('排队的文字', { timeout: 15_000 });
  await expectCardsDone(page, 1, '取出后应有这张图片的卡片');
  expect((await cardInfos(page))[0].alt, '取出的是 q.png').toBe('r247-q.png');
  await composer(page).focus();
  await composer(page).press('Enter');
  await expect(queueItems(page), '再发送应重新进入待发列表').toHaveCount(1, { timeout: 15_000 });
  await expect(composer(page), '再发送后输入框应清空').toHaveValue('');
  await expectCardCount(page, 0, '再发送后卡片应清空');
});

// ───────────────────────── 补充:退出重开、存在性检查失败 ─────────────────────────
test('T14 【复现】退出应用后重开(浏览器里关页再开新页代替):进入A,附件卡片在,文字在', async ({ page }) => {
  const ctx = await begin(page);
  await open(page, ctx, 'A');
  await composer(page).fill('重开后还在');
  await addAndWait(page, page, [textFile('r247-reopen.pdf', 'application/pdf')], 1, '添加 PDF');
  await sleep(800);
  const context = page.context();
  await page.close();
  const p2 = await context.newPage();
  try {
    await boot(p2);
    await open(p2, ctx, 'A');
    await expect(composer(p2), '重开后文字应在').toHaveValue('重开后还在');
    await expectCardsDone(p2, 1, '重开后进入 A');
    expect((await cardInfos(p2))[0].text, '卡片应显示原文件名').toContain('r247-reopen.pdf');
  } finally {
    await p2.close();
  }
});

test('T15 【复现】存在性检查接口返回500:刷新后进入A,附件按保存时的样子恢复,且不提示', async ({ page }) => {
  const ctx = await begin(page);
  await open(page, ctx, 'A');
  const checks = [];
  await page.route((u) => u.pathname === '/api/upload/check', (route) => { checks.push(route.request().method()); return route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'r247 injected' }) }); });
  await addAndWait(page, page, [textFile('r247-keep.txt')], 1, '添加文件');
  await reload(page);
  await open(page, ctx, 'A');
  await expectCardsDone(page, 1, '检查失败时附件仍应恢复');
  expect((await cardInfos(page))[0].text).toContain('r247-keep.txt');
  expect(checks, '恢复时应调用过 POST /api/upload/check').toContain('POST');
  await expectNoHint(page, '检查请求失败时');
});
