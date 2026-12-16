// r249a 界面操作层:只用页面可见文字、aria / title 与已有套件用过的固定挂点(project-row、new-session-btn、project-selector、add-project-btn)。
import { expect } from '@playwright/test';
import { sleep } from './env.mjs';

export const TRUST_TITLE = '信任此工作区？';
export const UNTRUSTED_HINT = '此工作区未信任，发送前需确认。';
export const compact = (s) => String(s).replace(/\s+/g, '');

export async function boot(page) {
  await page.addInitScript(() => { try { localStorage.setItem('cgui-tour-seen', '1'); } catch { /* 隐私模式 */ } });
  for (const api of ['**/api/version-check', '**/api/claude-version-check']) {
    await page.route(api, (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ hasUpdate: false, localBuild: true }) }));
  }
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await expect(page.locator('[data-cgui="panel-dock"]')).toBeVisible({ timeout: 60_000 });
  await expect(page.locator('[data-testid="project-selector"]')).toBeVisible({ timeout: 30_000 });
}
/** 把目录登记成工作区(夹具前置条件,走已有接口)。顺序 = 登记先后,最后登记的会成为首页默认选中。 */
export async function addProjects(env, ...dirs) {
  for (const d of dirs) {
    const r = await env.http('PUT', '/api/settings', { _addProject: d });
    if (r.status !== 200) throw new Error(`夹具前置:登记工作区 ${d} 应 200,实际 ${r.status} ${r.text.slice(0, 200)}`);
  }
}
export const rowOf = (page, dir) => page.locator(`[data-cgui="project-row"][title="${dir}"]`);
export const newBtn = (page, dir) => rowOf(page, dir).locator('xpath=..').locator('[data-cgui="new-session-btn"]');
export const selector = (page) => page.locator('[data-testid="project-selector"]');
export const selectorTitle = (page) => selector(page).getAttribute('title');
export const dlgTitle = (page) => page.getByText(TRUST_TITLE, { exact: true }).first();
export const dlgBtn = (page, name) => page.getByRole('button', { name, exact: true }).last();
export const pageText = async (page) => compact(await page.evaluate(() => document.body.innerText || ''));
export async function clickNewSession(page, dir) {
  await expect(rowOf(page, dir), `侧栏应有工作区 ${dir}`).toBeVisible({ timeout: 30_000 });
  await newBtn(page, dir).click();
}
export async function expectDialog(page, msg = '应弹出「信任此工作区？」框') {
  await expect(dlgTitle(page), msg).toBeVisible({ timeout: 10_000 });
}
/** 不弹框的判据:等「新建会话」生效(首页选择器指向该工作区)之后,框仍然不存在。 */
export async function expectNoDialogAndOpened(page, dir) {
  await expect.poll(() => selectorTitle(page), { timeout: 15_000, message: `点「新建会话」后首页选择应指向 ${dir}` }).toBe(dir);
  await sleep(500);
  await expect(page.getByText(TRUST_TITLE, { exact: true }), '已信任的工作区不应弹框').toHaveCount(0);
}
export async function expectDialogGone(page) {
  await expect(page.getByText(TRUST_TITLE, { exact: true }), '框应已关闭').toHaveCount(0, { timeout: 10_000 });
}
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
