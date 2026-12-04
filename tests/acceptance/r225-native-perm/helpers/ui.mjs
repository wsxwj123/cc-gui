// r225 界面操作层(进应用、侧栏搜索打开会话、发消息)。入口写法照搬 r151b 的 helpers/ui.mjs(都是界面上的既有入口)。
import { expect } from '@playwright/test';

export async function boot(page, localInit = {}) {
  await page.addInitScript((init) => {
    try {
      localStorage.setItem('cgui-tour-seen', '1');
      for (const [k, v] of Object.entries(init)) localStorage.setItem(k, v);
    } catch { /* 隐私模式 */ }
  }, localInit);
  for (const api of ['**/api/version-check', '**/api/claude-version-check']) {
    await page.route(api, (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ hasUpdate: false, localBuild: true }) }));
  }
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await expect(page.locator('[data-cgui="panel-dock"]')).toBeVisible({ timeout: 40_000 });
}

const hitRow = (page, mark) =>
  page.locator('[data-cgui="sidebar"] [data-cgui="search-hit"], [data-cgui="sidebar"] button.sidebar-item').filter({ hasText: mark }).first();

/** 打开一条历史会话(走侧栏搜索)。s = seedSession 的返回值。 */
export async function openSession(page, s) {
  const search = page.getByRole('complementary').getByRole('textbox', { name: /搜索工作区/ });
  await expect(async () => {
    await search.click();
    await search.fill(s.title);
    await expect(search).toHaveValue(s.title, { timeout: 2_000 });
    await expect(hitRow(page, s.title)).toBeVisible({ timeout: 8_000 });
  }).toPass({ timeout: 60_000 });
  await hitRow(page, s.title).click();
  try { await expect(search).toHaveValue('', { timeout: 5_000 }); } catch { await search.fill(''); }
  await expect(page.getByText(s.reply).first(), '历史会话应已打开').toBeVisible({ timeout: 20_000 });
}

export const composer = (page) => page.getByPlaceholder(/输入消息|开始一个新会话/).last();
export async function sendPrompt(page, text) {
  const box = composer(page);
  await expect(box).toBeVisible({ timeout: 15_000 });
  await box.fill(text);
  await box.press('Enter');
}
