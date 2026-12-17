// r249b 界面操作层:只用页面可见文字、aria / title 与已有套件用过的固定挂点
// (panel-dock、project-selector、pane、pane-count、panel-dock-toggle、搜索工作区框),不导入产品代码。
import { expect } from '@playwright/test';
import { sleep } from './env.mjs';

export const compact = (s) => String(s).replace(/\s+/g, '');
export const TOOLS_PANEL = '工具（MCP 服务器 · 插件）';
export const hintPending = (n) => `工作区 .mcp.json 中有 ${n} 个 MCP 服务器未经批准，未启动。可在 MCP 面板中批准，下一条消息起生效。`;
export const HINT_UNPARSABLE = '工作区 .mcp.json 无法解析，其中的 MCP 服务器未启动。';

export async function boot(page) {
  await page.addInitScript(() => { try { localStorage.setItem('cgui-tour-seen', '1'); } catch { /* 隐私模式 */ } });
  for (const api of ['**/api/version-check', '**/api/claude-version-check']) {
    await page.route(api, (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ hasUpdate: false, localBuild: true }) }));
  }
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await expect(page.locator('[data-cgui="panel-dock"]')).toBeVisible({ timeout: 60_000 });
  await expect(page.locator('[data-testid="project-selector"]')).toBeVisible({ timeout: 30_000 });
}
/** 把目录登记成工作区(夹具前置条件,走已有接口)。 */
export async function addProjects(env, ...dirs) {
  for (const d of dirs) {
    const r = await env.http('PUT', '/api/settings', { _addProject: d });
    if (r.status !== 200) throw new Error(`夹具前置:登记工作区 ${d} 应 200,实际 ${r.status} ${r.text.slice(0, 200)}`);
  }
}
export const pageText = async (page) => compact(await page.evaluate(() => document.body.innerText || ''));

const hitRow = (page, mark) => page.locator('[data-cgui="sidebar"] [data-cgui="search-hit"], [data-cgui="sidebar"] button.sidebar-item').filter({ hasText: mark }).first();
/** 侧栏搜索打开会话(按首条消息里的标记词找)= 选中这个会话所在的工作区;分屏时填入当前格。 */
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

// ---- 分屏(入口照 r146 的写法:面板坞里的 pane-count → pane-count-N;窗格按 [data-testid=pane] 的位置找)----
export const paneAt = (page, i) => page.locator('[data-testid="pane"]').nth(i);
const paneCountNow = (page) => page.locator('[data-testid="pane"]').count();
export async function openDock(page) {
  const probe = page.locator('[data-testid="pane-count"]').first();
  if (await probe.isVisible().catch(() => false)) return;
  await page.locator('[data-testid="panel-dock-toggle"]').click();
  await expect(probe, '面板坞应展开').toBeVisible({ timeout: 5_000 });
}
export async function setPanes(page, n) {
  if ((await paneCountNow(page)) === n) return;
  await openDock(page);
  const opt = page.getByTestId(`pane-count-${n}`).first();
  if (!(await opt.isVisible().catch(() => false))) await page.getByTestId('pane-count').first().click();
  await opt.click();
  await page.keyboard.press('Escape').catch(() => {});
  await expect.poll(() => paneCountNow(page), { message: `应有 ${n} 格`, timeout: 10_000 }).toBe(n);
  await sleep(500);
}
export async function focusPane(page, i) {
  const pane = paneAt(page, i);
  const hint = pane.getByText(/点左侧任一会话填入本分屏/).first();
  if (await hint.isVisible().catch(() => false)) await hint.click();
  else await pane.getByPlaceholder(/输入消息|开始一个新会话/).last().click();
  await sleep(300);
}
export const paneText = async (page, i) => compact(await paneAt(page, i).evaluate((el) => el.innerText || ''));

// ---- MCP 面板(照 r230 的写法)----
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
/** 名字为 name 的服务器行:从该名字的文字元素往上、第一个含「批准 / 拒绝 / 撤销」按钮的祖先。 */
const BTN = '(normalize-space(.)="批准" or normalize-space(.)="拒绝" or normalize-space(.)="撤销")';
export const serverRow = (page, name) => page.locator(`xpath=(//*[normalize-space(text())="${name}"]/ancestor::*[.//button[${BTN}]][1])`).first();
export const rowBtn = (page, name, label) => serverRow(page, name).getByRole('button', { name: label, exact: true });
