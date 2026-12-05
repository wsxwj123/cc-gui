// r226-subagent-preview 验收用例:子代理视图里,子代理调用的工具若返回图片,工具卡片要像主对话一样显示图片(不刷新)。
// 对应接口文件 B1~B7,一条行为一个用例。只通过页面(data-* 锚点 / role / 文案)观测,假命令行只说 stream-json。
// B1 / B2 / B3 是复现用例(修复前应红),B4~B7 是守卫(修复前后都应绿)。每个用例的第一个失败断言会带上读到的实际值。
import { test, expect } from '@playwright/test';
import { seedWorkspace, writeScenario } from './helpers/fixtures.mjs';
import { makeBigPng } from './helpers/png.mjs';
import { reloadApp, openWorkspaceGroup, clickSession, openNewSession, sendText, stopBtn, uniqueTag } from './helpers/runtime.mjs';

const OPEN_VIEW_TITLE = '在子代理会话窗口打开';
const TOOL_IMG = 'img[data-testid="tool-result-image"]';

/** 新建会话、发一条消息,等回合结束(停止键出现后消失)。 */
async function runTurn(page, form) {
  const ctx = seedWorkspace(uniqueTag('t'));
  writeScenario(ctx.workspaceName, { form });
  await openNewSession(page, ctx);
  await sendText(page, `你好 ${uniqueTag('M')}`);
  await expect(stopBtn(page), '发送后应出现停止键').toBeVisible({ timeout: 20_000 });
  await expect(stopBtn(page), '回合应结束(停止键消失)').toHaveCount(0, { timeout: 60_000 });
  return ctx;
}

/** 点开范围内所有折叠组。 */
async function expandGroups(scope) {
  const heads = scope.locator('[data-work-group-head]');
  for (let i = 0; i < await heads.count(); i += 1) {
    const h = heads.nth(i);
    if ((await h.getAttribute('aria-expanded')) !== 'true') await h.click().catch(() => {});
  }
}

/** 打开主对话里子代理卡片的子代理视图,等正文出现,返回视图定位器。 */
async function openSubagentView(page) {
  const head = page.locator('[data-work-group-head]').first();
  await expect(head, '回合结束后工具调用应收在折叠组里').toBeVisible({ timeout: 20_000 });
  if ((await head.getAttribute('aria-expanded')) !== 'true') await head.click();
  const card = page.locator('[data-entry-state]').filter({ has: page.locator(`[title="${OPEN_VIEW_TITLE}"]`) }).first();
  await expect(card, '主对话里应有子代理卡片').toBeVisible({ timeout: 15_000 });
  await card.hover();
  await card.locator(`[title="${OPEN_VIEW_TITLE}"]`).first().click({ timeout: 10_000 });
  const view = page.locator('[data-cgui="subagent-view"]').first();
  await expect(view, '应出现子代理视图').toBeVisible({ timeout: 15_000 });
  await expect(view, '子代理视图里应有子代理正文').toContainText('R226-TEXT', { timeout: 15_000 });
  await expandGroups(view);
  return view;
}

/** 取范围内某名字的工具卡(恰一张),并保证展开。 */
async function toolCard(scope, name) {
  const cards = scope.locator(`[data-tool-card][data-tool-name="${name}"]`);
  await expect(cards, `范围内应恰有 1 张 ${name} 卡`).toHaveCount(1, { timeout: 15_000 });
  const card = cards.first();
  const head = card.locator('[data-tool-card-head]');
  if ((await head.getAttribute('aria-expanded')) !== 'true') await head.click();
  await expect(head, `${name} 卡头应已展开`).toHaveAttribute('aria-expanded', 'true');
  return card;
}

/** 卡头右侧信息(不展开也能读)。 */
const metaOf = (card) => card.locator('[data-tool-card-meta]');

/** 一组 img 元素各自是否加载成功(complete 且 naturalWidth > 0)。 */
const loadedFlags = (loc) => loc.evaluateAll((els) => els.map((e) => e.complete && e.naturalWidth > 0));

/** 读数断言:卡头右侧 / 展开后图片个数 / 图片加载;读数写进断言信息。 */
async function expectImageCard(card, { meta, count }) {
  await expect.soft(metaOf(card), `卡头右侧应为「${meta}」`).toHaveText(meta, { timeout: 10_000 });
  await expect.soft(card.locator(TOOL_IMG), `展开后卡里工具结果图片应恰有 ${count} 个`).toHaveCount(count, { timeout: 10_000 });
}

test('B1【复现】子代理 Read 读图片:不刷新打开子代理视图,卡头「图片 1 张」、展开后 1 张图、可点开放大层', async ({ page }) => {
  await runTurn(page, 'sub-img');
  const view = await openSubagentView(page);
  const card = await toolCard(view, 'Read');
  await expectImageCard(card, { meta: '图片 1 张', count: 1 });
  const imgs = card.locator(TOOL_IMG);
  if ((await imgs.count()) === 1) {
    await expect.poll(() => loadedFlags(imgs), { message: '工具结果图片应加载成功(naturalWidth > 0)', timeout: 10_000 }).toEqual([true]);
    await imgs.first().click();
    await expect.soft(page.getByRole('dialog', { name: /^图片预览/ }), '点图片后应出现名称以「图片预览」开头的放大层').toBeVisible({ timeout: 10_000 });
  }
});

test('B2【复现】子代理调 MCP 截图工具(文字块 + 图片块):不刷新打开子代理视图,卡里有文字且恰 1 张图', async ({ page }) => {
  await runTurn(page, 'sub-mcp');
  const view = await openSubagentView(page);
  const card = await toolCard(view, 'mcp__demo__screenshot');
  await expect.soft(card, '工具卡里应能看到文字「截图完成 R226MCP」').toContainText('截图完成 R226MCP', { timeout: 10_000 });
  await expect.soft(card.locator(TOOL_IMG), '工具卡里工具结果图片应恰有 1 个').toHaveCount(1, { timeout: 10_000 });
});

test('B3【复现】子代理 Bash 结果带 data URL 图片:不刷新打开子代理视图,展开后恰 1 张图且不露出 base64', async ({ page }) => {
  await runTurn(page, 'sub-bash');
  const view = await openSubagentView(page);
  const card = await toolCard(view, 'Bash');
  await expect.soft(card.locator(TOOL_IMG), '展开 Bash 卡后工具结果图片应恰有 1 个').toHaveCount(1, { timeout: 10_000 });
  const prefix = makeBigPng().slice(0, 40);
  const text = await card.innerText();
  expect.soft(text.includes(prefix), `卡片文字里不应出现 base64 的前 40 个字符(${prefix})`).toBe(false);
});

test('B4【守卫】子代理 Read 读图片:回合结束后刷新页面再打开子代理视图(读记录文件),卡头「图片 1 张」、展开后 1 张图且加载成功', async ({ page }) => {
  const ctx = await runTurn(page, 'sub-img');
  await reloadApp(page);
  await openWorkspaceGroup(page, ctx);
  await clickSession(page, 'fresh', ctx);
  await expect(page.locator('[data-cgui="message-list"]'), '刷新重开会话后应显示主代理收尾文字').toContainText('R226-MAIN-DONE', { timeout: 20_000 });
  const view = await openSubagentView(page);
  const card = await toolCard(view, 'Read');
  await expectImageCard(card, { meta: '图片 1 张', count: 1 });
  await expect.poll(() => loadedFlags(card.locator(TOOL_IMG)), { message: '工具结果图片应加载成功(naturalWidth > 0)', timeout: 10_000 }).toEqual([true]);
});

test('B5【守卫】子代理正文写图片路径与 markdown 图片:不刷新打开子代理视图,正文图片恰 2 张且都加载成功', async ({ page }) => {
  await runTurn(page, 'sub-img');
  const view = await openSubagentView(page);
  const bodyImgs = view.locator('.markdown-content img');
  await expect.poll(() => loadedFlags(bodyImgs), { message: '子代理视图正文里应恰有 2 张图片且都加载成功', timeout: 15_000 }).toEqual([true, true]);
});

test('B6【守卫】主对话自己 Read 读图片:卡头「图片 1 张」、展开后 1 张图加载成功,正文图片恰 2 张且都加载成功', async ({ page }) => {
  await runTurn(page, 'main-img');
  const list = page.locator('[data-cgui="message-list"]');
  await expect(list, '主对话里应有主代理正文').toContainText('R226-TEXT', { timeout: 20_000 });
  await expandGroups(list);
  const card = await toolCard(list, 'Read');
  await expectImageCard(card, { meta: '图片 1 张', count: 1 });
  await expect.poll(() => loadedFlags(card.locator(TOOL_IMG)), { message: '主对话 Read 卡的工具结果图片应加载成功', timeout: 10_000 }).toEqual([true]);
  await expect.poll(() => loadedFlags(list.locator('.markdown-content img')), { message: '主对话那一轮正文图片应恰有 2 张且都加载成功', timeout: 15_000 }).toEqual([true, true]);
});

test('B7【守卫】子代理 Read 读 3 行文本:不刷新打开子代理视图,卡头「3 行」、展开后见三行文字、没有工具结果图片', async ({ page }) => {
  await runTurn(page, 'sub-text');
  const view = await openSubagentView(page);
  const card = await toolCard(view, 'Read');
  await expect.soft(metaOf(card), '卡头右侧应为「3 行」').toHaveText('3 行', { timeout: 10_000 });
  for (const line of ['第一行R226', '第二行R226', '第三行R226']) {
    await expect.soft(card, `展开后应能看到「${line}」`).toContainText(line, { timeout: 10_000 });
  }
  await expect.soft(card.locator(TOOL_IMG), '文本结果的卡片里不应有工具结果图片').toHaveCount(0);
});
