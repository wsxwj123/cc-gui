// r229 界面操作层:只用页面可见文字、title / aria 与已有套件用过的固定挂点。
import { expect } from '@playwright/test';
import { sleep } from './lib.mjs';

export const TOOLS_PANEL = '工具（MCP 服务器 · 插件）';

export async function boot(page) {
  await page.addInitScript(() => { try { localStorage.setItem('cgui-tour-seen', '1'); } catch { /* 隐私模式 */ } });
  for (const api of ['**/api/version-check', '**/api/claude-version-check']) {
    await page.route(api, (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ hasUpdate: false, localBuild: true }) }));
  }
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await expect(page.locator('[data-cgui="panel-dock"]')).toBeVisible({ timeout: 40_000 });
}
export async function openDock(page) {
  const probe = page.locator('[data-testid="pane-count"]').first();
  if (await probe.isVisible().catch(() => false)) return;
  await page.locator('[data-testid="panel-dock-toggle"]').click();
  await expect(probe, '面板坞应展开').toBeVisible({ timeout: 5_000 });
}
/** 打开「工具」面板并切到页签('MCP 服务器' / '插件')。 */
export async function openToolsTab(page, tabName) {
  const tab = page.getByRole('tab', { name: tabName, exact: true });
  if (!(await tab.isVisible().catch(() => false))) {
    await openDock(page);
    await page.locator(`[data-cgui="panel-dock"] button[title="${TOOLS_PANEL}"]`).first().click();
  }
  await expect(tab, `「工具」面板里应有「${tabName}」页签`).toBeVisible({ timeout: 15_000 });
  await tab.click();
  await expect(tab).toHaveAttribute('aria-selected', 'true');
}
/** 打开面板坞里 title 含 keyword 的面板(子代理面板)。找不到时把全部按钮 title 写进报错,便于定位。 */
export async function openDockPanel(page, keyword) {
  await openDock(page);
  const btns = page.locator('[data-cgui="panel-dock"] button[title]');
  const titles = await btns.evaluateAll((els) => els.map((e) => e.getAttribute('title')));
  const idx = titles.findIndex((t) => t && t.includes(keyword));
  if (idx < 0) throw new Error(`面板坞里没有 title 含「${keyword}」的按钮;现有:${JSON.stringify(titles)}`);
  await btns.nth(idx).click();
}
/**
 * 找到可见文字恰为 text 的最小元素,向上最多 maxUp 层取「行」:遇到其他 others 里的名字就停。
 * 返回 { found, text, buttons:[{title,aria,text}] };buttons 是这一行里的按钮。
 */
export function rowInfo(page, text, others = [], maxUp = 6) {
  return page.evaluate(({ text, others, maxUp }) => {
    const vis = (e) => e.getClientRects().length > 0;
    const leaf = [...document.querySelectorAll('body *')].filter(vis).find((e) => e.children.length === 0 && (e.textContent || '').trim() === text);
    if (!leaf) return { found: false, text: '', buttons: [] };
    let row = leaf;
    for (let i = 0; i < maxUp && row.parentElement; i += 1) {
      const p = row.parentElement;
      const pt = p.innerText || '';
      if (others.some((o) => o !== text && pt.includes(o))) break;
      row = p;
    }
    const buttons = [...row.querySelectorAll('button,[role="button"]')].map((b) => ({ title: b.getAttribute('title') || '', aria: b.getAttribute('aria-label') || '', text: (b.innerText || '').trim() }));
    return { found: true, text: row.innerText || '', buttons };
  }, { text, others, maxUp });
}
export const hasBtn = (info, re) => info.buttons.some((b) => re.test(`${b.title} ${b.aria} ${b.text}`));
export const bodyText = (page) => page.evaluate(() => document.body.innerText || '');

const hitRow = (page, mark) => page.locator('[data-cgui="sidebar"] [data-cgui="search-hit"], [data-cgui="sidebar"] button.sidebar-item').filter({ hasText: mark }).first();
/** 侧栏搜索打开会话(按首条消息里的标记词找)。 */
export async function openSessionBySearch(page, mark) {
  const search = page.getByRole('complementary').getByRole('textbox', { name: /搜索工作区/ });
  await expect(async () => {
    await search.click();
    await search.fill(mark);
    await expect(search).toHaveValue(mark, { timeout: 2_000 });
    await expect(hitRow(page, mark)).toBeVisible({ timeout: 8_000 });
  }).toPass({ timeout: 60_000 });
  await hitRow(page, mark).click();
  try { await expect(search).toHaveValue('', { timeout: 5_000 }); } catch { await search.fill(''); }
}
export const composer = (page) => page.getByPlaceholder(/输入消息|开始一个新会话/).last();
/** 在输入框里输入 text(用 fill 触发输入事件),返回输入框。 */
export async function typeInComposer(page, text) {
  const box = composer(page);
  await expect(box).toBeVisible({ timeout: 20_000 });
  await box.fill(text);
  return box;
}
export { sleep };
