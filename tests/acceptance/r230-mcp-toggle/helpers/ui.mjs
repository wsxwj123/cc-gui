// r230 界面操作层:只用页面可见文字、title / aria、接口文件列出的 data-testid 与已有套件用过的固定挂点。
import { expect } from '@playwright/test';
import { sleep } from './lib.mjs';

export const TOOLS_PANEL = '工具（MCP 服务器 · 插件）';
export const NO_WS_HINT = '选择一个工作区后可在该工作区停用或启用';

export async function boot(page) {
  await page.addInitScript(() => { try { localStorage.setItem('cgui-tour-seen', '1'); } catch { /* 隐私模式 */ } });
  for (const api of ['**/api/version-check', '**/api/claude-version-check']) {
    await page.route(api, (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ hasUpdate: false, localBuild: true }) }));
  }
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await expect(page.locator('[data-cgui="panel-dock"]')).toBeVisible({ timeout: 40_000 });
}
async function openDock(page) {
  const probe = page.locator('[data-testid="pane-count"]').first();
  if (await probe.isVisible().catch(() => false)) return;
  await page.locator('[data-testid="panel-dock-toggle"]').click();
  await expect(probe, '面板坞应展开').toBeVisible({ timeout: 5_000 });
}
export async function openToolsTab(page, tabName = 'MCP 服务器') {
  const tab = page.getByRole('tab', { name: tabName, exact: true });
  if (!(await tab.isVisible().catch(() => false))) {
    await openDock(page);
    await page.locator(`[data-cgui="panel-dock"] button[title="${TOOLS_PANEL}"]`).first().click();
  }
  await expect(tab, `「工具」面板里应有「${tabName}」页签`).toBeVisible({ timeout: 15_000 });
  await tab.click();
  await expect(tab).toHaveAttribute('aria-selected', 'true');
}
const hitRow = (page, mark) => page.locator('[data-cgui="sidebar"] [data-cgui="search-hit"], [data-cgui="sidebar"] button.sidebar-item').filter({ hasText: mark }).first();
/** 侧栏搜索打开会话(按首条消息里的标记词找)= 选中这个会话所在的工作区。 */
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
/** 选中工作区并打开 MCP 页签。 */
export async function openPanel(page, mark) {
  await boot(page);
  await openSessionBySearch(page, mark);
  await openToolsTab(page, 'MCP 服务器');
}
/** 名字等于(或含)name 的服务器卡片:含工作区开关或「恢复」按钮、且只含一个的最外层祖先。 */
export const cardOf = (page, name, { contains = false } = {}) => {
  const t = contains ? `contains(normalize-space(text()),"${name}")` : `normalize-space(text())="${name}"`;
  return page.locator(`xpath=(//*[${t}]/ancestor::*[count(.//*[@data-testid="mcp-ws-toggle" or @data-testid="mcp-restore"])=1])[1]`);
};
export const toggleOf = (page, name, opt) => cardOf(page, name, opt).getByTestId('mcp-ws-toggle');
/** 点「刷新」直到插件带的服务器卡片出现(它要等后台健康检查结束才补进列表)。 */
export async function waitPluginCard(page, short = 'plug-stdio') {
  const card = cardOf(page, short, { contains: true });
  for (let i = 0; i < 12; i += 1) {
    if (await card.count()) return card;
    const btn = page.getByRole('button', { name: '刷新', exact: true }).first();
    if (await btn.isVisible().catch(() => false)) await btn.click();
    await sleep(5000);
  }
  return card;
}
/** 打开编辑表单并点「查看工具」。 */
export async function openEditAndViewTools(page, name) {
  const card = cardOf(page, name);
  const edit = card.locator('button[title="编辑"], button[aria-label*="编辑"]').first();
  if (await edit.count()) await edit.click(); else await page.getByText(name, { exact: true }).first().click();
  const viewBtn = page.getByRole('button', { name: /查看工具/ }).first();
  await expect(viewBtn, '编辑表单里应有含「查看工具」字样的按钮').toBeVisible({ timeout: 15_000 });
  await viewBtn.click();
}
export const bodyText = (page) => page.evaluate(() => document.body.innerText || '');
