// 行为清单 13:页面刷新。工作区路径超长(换算后超过 200 字符):通过「添加工作区」登记、projects 下按 N(P) 放了会话,
// 在页面侧栏选中它,刷新后仍选中(记在页面里的选中工作区目录名还是 N(P))、侧栏里只有这一个工作区行、会话列表照常显示那条会话。
// 在当前代码上应因断言失败而红(复现)。
import fs from 'node:fs';
import path from 'node:path';
import { test, expect } from '@playwright/test';
import { nameOfReal, oldName } from './helpers/nname.mjs';
import { addProject, makeBase, makeLongStem, cleanup, uniqueTag, seedSession, qLabel } from './helpers/env.mjs';

test.describe.configure({ timeout: 240_000 });

async function openApp(page) {
  await page.addInitScript(() => { try { localStorage.setItem('cgui-tour-seen', '1'); } catch { /* 忽略 */ } });
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await expect(page.locator('[data-cgui="panel-dock"]')).toBeVisible({ timeout: 60_000 });
}
const selectedHash = (page) => page.evaluate(() => {
  try { return JSON.parse(localStorage.getItem('cgui-selected-project') || 'null')?.hash ?? null; } catch { return 'unparsable'; }
});

test('T13 页面刷新:选中超长路径的工作区后刷新,仍选中它、侧栏只有这一个工作区、会话列表照常显示那条会话', async ({ page }) => {
  const tag = uniqueTag();
  const base = makeBase(tag);
  const wsName = `r219-ws-${tag}`;
  const P = path.join(makeLongStem(base), wsName);
  fs.mkdirSync(P);
  const hashNew = nameOfReal(P);
  const hashOld = oldName(P);
  try {
    expect(hashOld.length, '夹具自检:换算后超过 200 字符').toBeGreaterThan(200);
    const add = await addProject(P);
    expect(add.status, `添加工作区应 200(实际 ${add.status}:${add.text.slice(0, 200)})`).toBe(200);
    seedSession(hashNew, P, tag);

    await openApp(page);
    const rows = page.locator('[data-cgui="project-row"]').filter({ hasText: wsName });
    await expect(rows.first(), '侧栏里应有这个工作区').toBeVisible({ timeout: 30_000 });
    expect(await rows.count(), '侧栏里这个工作区应只有 1 行').toBe(1);
    if ((await rows.first().getAttribute('aria-expanded')) !== 'true') await rows.first().click();
    const sessionRow = page.locator('[data-cgui="session-row"]').filter({ hasText: qLabel(tag) });
    await expect(sessionRow, '展开后应列出那条会话').toHaveCount(1, { timeout: 15_000 });
    await sessionRow.first().click();
    await expect(page.locator('[data-cgui="message-list"]'), '点开会话后应显示它的历史').toContainText(qLabel(tag), { timeout: 30_000 });
    expect(await selectedHash(page), '刷新前选中的工作区目录名应是 N(P)').toBe(hashNew);

    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(page.locator('[data-cgui="panel-dock"]')).toBeVisible({ timeout: 60_000 });
    await expect(rows.first(), '刷新后侧栏里仍应有这个工作区').toBeVisible({ timeout: 30_000 });
    await page.waitForTimeout(2_000);
    expect(await rows.count(), '刷新后侧栏里这个工作区仍只有 1 行').toBe(1);
    expect(await selectedHash(page), '刷新后选中的工作区目录名不应被改成别的').toBe(hashNew);
    if ((await rows.first().getAttribute('aria-expanded')) !== 'true') await rows.first().click();
    await expect(page.locator('[data-cgui="session-row"]').filter({ hasText: qLabel(tag) }), '刷新后会话列表仍应显示那条会话').toHaveCount(1, { timeout: 15_000 });
  } finally {
    cleanup(base, [hashNew, hashOld]);
  }
});
