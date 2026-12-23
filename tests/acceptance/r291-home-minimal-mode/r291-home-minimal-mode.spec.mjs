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

async function openThemeTab(page, tabName) {
  const themeBtn = page.locator('[data-cgui="topbar"]').getByRole('button', { name: /主题/ }).first();
  await expect(themeBtn).toBeVisible({ timeout: 10_000 });
  await themeBtn.click();
  const tab = page.getByRole('tab', { name: tabName });
  await expect(tab).toBeVisible({ timeout: 10_000 });
  await tab.click();
}

test('T1 【复现】在外观「界面」开启简洁首页后隐藏热力图与用量概览，只保留问候语与输入框，且刷新后持久化、关闭后恢复', async ({ page }) => {
  await page.goto('/');
  await expect(page.locator('[data-cgui="project-row"]').first()).toBeVisible({ timeout: 20_000 });
  await page.waitForTimeout(300);
  await dismissOverlays(page);

  // 默认单屏首页应显示热力图与用量概览容器
  await expect(page.locator('[data-testid="home-usage-slot"]'), '默认首页应显示用量与热力图区').toBeVisible({ timeout: 10_000 });

  // 打开「主题 → 界面」，开启「简洁首页」开关
  await openThemeTab(page, '界面');
  const toggle = page.locator('[data-testid="home-minimal-toggle"]');
  await expect(toggle, '界面设置中应提供「简洁首页」开关').toBeVisible({ timeout: 5_000 });
  await toggle.click();

  // 热力图与用量概览立即隐藏，问候语与首页输入框保持可见
  await expect(page.locator('[data-testid="home-usage-slot"]'), '开启简洁首页后应隐藏热力图与用量概览').toHaveCount(0);
  await expect(page.locator('[data-cgui="home-greeting"]'), '问候语应保持可见').toBeVisible();
  await expect(page.locator('[data-cgui="home"] textarea').first(), '首页输入框应保持可见').toBeVisible();

  // 刷新后仍保持简洁首页
  await page.reload();
  await expect(page.locator('[data-cgui="project-row"]').first()).toBeVisible({ timeout: 20_000 });
  await page.waitForTimeout(300);
  await dismissOverlays(page);
  await expect(page.locator('[data-testid="home-usage-slot"]'), '刷新后仍应保持隐藏热力图').toHaveCount(0);

  // 关闭「简洁首页」后恢复显示热力图
  await openThemeTab(page, '界面');
  await page.locator('[data-testid="home-minimal-toggle"]').click();
  await expect(page.locator('[data-testid="home-usage-slot"]'), '关闭简洁首页后应恢复显示热力图与用量概览').toBeVisible({ timeout: 10_000 });
});
