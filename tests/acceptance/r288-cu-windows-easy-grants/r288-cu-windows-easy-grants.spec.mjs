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

test('T1 【复现】一键配置常用权限只需勾选一次、弹一次确认框即可生效，且允许全部普通应用开关可随时独立关闭', async ({ page }) => {
  const grants = await openCuPanel(page);

  // 1) 「允许使用已登录的浏览器」下方应有关于 Windows 窗口可能弹出前台的明确提示
  await expect(grants, '应有 Windows 已登录浏览器可能激活前台的提示').toContainText(/前台|独立隔离浏览器/);

  // 2) 点击「一键配置」，展开向导并勾选多项权限，仅通过一次确认弹窗全部开启
  const quickBtn = grants.locator('[data-testid="cu-quick-setup-btn"]');
  await expect(quickBtn, '应提供「一键配置」快捷入口').toBeVisible();
  await quickBtn.click();

  const quickPanel = grants.locator('[data-testid="cu-quick-setup-panel"]');
  await expect(quickPanel, '一键配置勾选面板应展开').toBeVisible();

  await quickPanel.locator('[data-testid="cu-quick-opt-allApps"]').check();
  await quickPanel.locator('[data-testid="cu-quick-opt-screenScope"]').check();
  await quickPanel.locator('[data-testid="cu-quick-opt-clipboard"]').check();
  await quickPanel.locator('[data-testid="cu-quick-setup-apply"]').click();

  // 仅需确认一次弹窗
  const confirmModal = page.locator('[data-testid="cu-quick-setup-confirm"]');
  await expect(confirmModal, '一键配置应弹出单次汇总确认框').toBeVisible({ timeout: 5_000 });
  await confirmModal.getByRole('button', { name: /确认|开启|应用/ }).last().click();

  // 验证三个开关全部生效
  await expect(grants.locator('[data-testid="cu-all-apps-toggle"]')).toHaveAttribute('aria-checked', 'true', { timeout: 10_000 });
  await expect(grants.locator('[data-testid="cu-screen-scope-toggle"]')).toHaveAttribute('aria-checked', 'true');
  await expect(grants.locator('[data-testid="cu-clipboard-toggle"]')).toHaveAttribute('aria-checked', 'true');

  // 关闭「允许全部普通桌面应用」不需额外确认，立即关闭
  await grants.locator('[data-testid="cu-all-apps-toggle"]').click();
  await expect(grants.locator('[data-testid="cu-all-apps-toggle"]')).toHaveAttribute('aria-checked', 'false', { timeout: 10_000 });
});

test('T2 【复现】添加应用提供「从电脑选择程序」傻瓜按钮、支持多选批量授权、刷新带 refresh=1 且手动输入路径收进高级选项', async ({ page }) => {
  let sawRefreshParam = false;
  await page.route('**/api/computer-use/apps*', async (route) => {
    const url = route.request().url();
    if (url.includes('refresh=1')) sawRefreshParam = true;
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        ok: true,
        apps: [
          { bundleId: 'com.apple.TextEdit', name: 'TextEdit', granted: false },
          { bundleId: 'com.apple.Notes', name: 'Notes', granted: false },
        ],
      }),
    });
  });

  const grants = await openCuPanel(page);
  await grants.locator('[data-testid="cu-grant-add"]').click();

  // 应提供原生「从电脑选择程序」按钮，不必手输路径
  await expect(grants.locator('[data-testid="cu-pick-app"]'), '应提供「从电脑选择程序」按钮').toBeVisible();

  // 手动输入路径默认折叠在高级选项里
  await expect(grants.locator('[data-testid="cu-manual-toggle"]'), '手动输入路径应折叠在高级选项中').toBeVisible();

  // 点「重新拉取」必须携带 refresh=1 跳过缓存
  await grants.locator('[data-testid="cu-apps-refresh"]').click();
  await expect.poll(() => sawRefreshParam, { message: '点重新拉取必须传 refresh=1 跳过缓存', timeout: 5_000 }).toBe(true);

  // 多选勾选两个应用，一次点「一键授权选中」全部授权
  const opts = grants.locator('[data-testid="cu-app-option"]');
  await expect(opts).toHaveCount(2);
  await opts.nth(0).locator('input[type="checkbox"]').check();
  await opts.nth(1).locator('input[type="checkbox"]').check();
  await grants.locator('[data-testid="cu-batch-grant"]').click();

  // 两个应用同时出现在已授权列表
  const grantedRows = grants.locator('[data-testid="cu-grant-row"]');
  await expect(grantedRows).toHaveCount(2, { timeout: 10_000 });
});
