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

test('T1 【复现】左侧会话面板提供批量删除入口，可多选勾选多个会话并一次确认删除，刷新后持久化生效', async ({ page }) => {
  await page.goto('/');
  const projRow = page.locator('[data-cgui="project-row"]').first();
  await expect(projRow).toBeVisible({ timeout: 20_000 });
  await page.waitForTimeout(300);
  await dismissOverlays(page);

  // 展开工作区确认有 3 条会话
  await projRow.click();
  const items = page.locator('aside').getByRole('button', { name: /R295 批量删除测试会话/ });
  await expect(items).toHaveCount(3, { timeout: 10_000 });

  // 点击左侧栏顶部「多选 / 批量删除」按钮
  const batchToggle = page.locator('[data-testid="sidebar-batch-delete-toggle"]');
  await expect(batchToggle, '左侧栏顶部应提供批量删除会话入口').toBeVisible({ timeout: 5_000 });
  await batchToggle.click();

  // 勾选前 2 条会话并点击「删除所选」
  await items.nth(0).click();
  await items.nth(1).click();
  const delBtn = page.locator('aside').getByRole('button', { name: /删除所选/ }).first();
  await expect(delBtn, '批量工具条应显示「删除所选」且可点').toBeEnabled({ timeout: 5_000 });
  await delBtn.click();

  // 在确认弹窗中点「删除」
  const confirmModal = page.locator('[data-cgui-confirm]');
  await expect(confirmModal, '批量删除应弹出确认框').toBeVisible({ timeout: 5_000 });
  await confirmModal.getByRole('button', { name: '删除', exact: true }).click();

  // 断言剩余 1 条会话
  await expect(items, '批量删除 2 条后应只剩 1 条会话').toHaveCount(1, { timeout: 15_000 });

  // 刷新后仍只剩 1 条会话
  await page.reload();
  const projRow2 = page.locator('[data-cgui="project-row"]').first();
  await expect(projRow2).toBeVisible({ timeout: 20_000 });
  await page.waitForTimeout(300);
  await dismissOverlays(page);
  if ((await projRow2.getAttribute('aria-expanded')) !== 'true') {
    await projRow2.click();
  }
  await expect(page.locator('aside').getByRole('button', { name: /R295 批量删除测试会话/ }), '刷新后被批量删除的会话不应复活').toHaveCount(1, { timeout: 10_000 });
});
