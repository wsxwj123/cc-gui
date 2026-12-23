import { test as base, expect } from '@playwright/test';

const test = base.extend({
  page: async ({ page }, use) => {
    const errors = [];
    page.on('pageerror', (e) => errors.push(String((e && e.message) || e)));
    await use(page);
    expect(errors, '页面出现未捕获错误(pageerror)').toEqual([]);
  },
});

async function dismissOverlays(page) {
  for (let round = 0; round < 3; round += 1) {
    let clicked = false;
    for (const label of ['已知晓', '关闭指引', '跳过']) {
      const btn = page.getByRole('button', { name: label }).first();
      if (await btn.isVisible().catch(() => false)) {
        await btn.click().catch(() => {});
        await page.waitForTimeout(150);
        clicked = true;
      }
    }
    if (!clicked) break;
  }
}

async function openCuPanel(page) {
  await page.goto('/');
  await expect(page.locator('[data-cgui="project-row"]').first()).toBeVisible({ timeout: 20_000 });
  await page.waitForTimeout(300);
  await dismissOverlays(page);
  const toolsBtn = page.locator('aside').getByRole('button', { name: '工具', exact: true }).first();
  await expect(toolsBtn, '侧栏「工具」快捷按钮应可见').toBeVisible({ timeout: 10_000 });
  await toolsBtn.click();
  const grants = page.locator('[data-testid="cu-grants"]');
  await expect(grants, '桌面操控授权区块应可见').toBeVisible({ timeout: 15_000 });
  return grants;
}

test('T1 【复现】桌面操控提供「禁用内置浏览器工具」开关，开启后禁用已登录浏览器授权并持久化，关闭后恢复', async ({ page }) => {
  const grants = await openCuPanel(page);

  const disableBtn = grants.locator('[data-testid="cu-disable-browser-tools-toggle"]');
  const browserProfileBtn = grants.locator('[data-testid="cu-browser-profile-toggle"]');
  await expect(disableBtn, '应提供「禁用内置浏览器工具」开关').toBeVisible({ timeout: 5_000 });
  await expect(disableBtn, '默认应为关闭态').toHaveAttribute('aria-checked', 'false');
  await expect(browserProfileBtn, '默认状态下「允许使用已登录的浏览器」可交互').toBeEnabled();

  // 开启「禁用内置浏览器工具」无需危险确认弹窗，直接生效并置灰「允许使用已登录的浏览器」
  await disableBtn.click();
  await expect(disableBtn, '点击后应切换为开启态').toHaveAttribute('aria-checked', 'true', { timeout: 10_000 });
  await expect(browserProfileBtn, '禁用内置浏览器工具后，「允许使用已登录的浏览器」开关应置灰禁用').toBeDisabled();

  // 刷新页面重新打开工具面板，状态应持久化保持
  const grants2 = await openCuPanel(page);
  const disableBtn2 = grants2.locator('[data-testid="cu-disable-browser-tools-toggle"]');
  const browserProfileBtn2 = grants2.locator('[data-testid="cu-browser-profile-toggle"]');
  await expect(disableBtn2, '刷新后仍应保持开启态').toHaveAttribute('aria-checked', 'true', { timeout: 10_000 });
  await expect(browserProfileBtn2, '刷新后「允许使用已登录的浏览器」仍应保持禁用态').toBeDisabled();

  // 再次点击关闭，恢复默认态与「允许使用已登录的浏览器」可交互态
  await disableBtn2.click();
  await expect(disableBtn2, '再次点击应关闭').toHaveAttribute('aria-checked', 'false', { timeout: 10_000 });
  await expect(browserProfileBtn2, '关闭后「允许使用已登录的浏览器」应恢复可交互').toBeEnabled();
});
