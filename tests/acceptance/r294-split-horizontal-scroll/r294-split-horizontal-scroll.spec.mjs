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

async function setSplitCount(page, n) {
  await dismissOverlays(page);
  const splitBtn = page.locator('[data-cgui="topbar"]').getByRole('button', { name: /分屏/ }).first();
  await expect(splitBtn).toBeVisible({ timeout: 10_000 });
  await splitBtn.click();
  const dlg = page.getByRole('dialog').filter({ hasText: '分屏数量' }).first();
  await expect(dlg, '分屏数量弹层应可见').toBeVisible({ timeout: 5_000 });
  const opt = dlg.getByRole('button', { name: String(n), exact: true }).first();
  await expect(opt, `分屏菜单应包含 ${n} 选项`).toBeVisible({ timeout: 5_000 });
  await opt.click();
}

test('T1 【复现】6 分屏全部并排渲染可横向滚动查看，不折叠成标题栏标签且不被左右面板遮挡', async ({ page }) => {
  await page.goto('/');
  await expect(page.locator('[data-cgui="project-row"]').first()).toBeVisible({ timeout: 20_000 });
  await page.waitForTimeout(300);
  await dismissOverlays(page);

  await setSplitCount(page, 6);

  // 全部 6 个窗格均在 DOM 中可见（无折叠隐藏，无 folded-pane-tabbar）
  const panes = page.locator('[data-testid="pane"]');
  await expect(panes).toHaveCount(6, { timeout: 10_000 });
  await expect(page.locator('[data-testid="pane"][data-pane-hidden="1"]'), '分屏不应被隐藏折叠').toHaveCount(0);
  await expect(page.locator('[data-testid="narrow-pane-tab-bar"]'), '不应出现窄窗折叠标签栏').toHaveCount(0);

  // 打开右侧快捷面板「文件」，验证右侧面板保持停靠态不覆盖分屏，且 pane-split 在左右面板之间独立横滚
  const filesBtn = page.locator('aside').getByRole('button', { name: '文件', exact: true }).first();
  await filesBtn.click();
  const rightShell = page.locator('[data-testid="right-panel-shell"]');
  await expect(rightShell).toBeVisible({ timeout: 10_000 });
  await expect(rightShell, '6 分屏下打开右侧面板应停靠在右侧，不悬浮盖住分屏').toHaveAttribute('data-panel-mode', 'docked');

  const geom = await page.evaluate(() => {
    const split = document.querySelector('[data-testid="pane-split"]');
    const sidebar = document.querySelector('aside');
    const right = document.querySelector('[data-testid="right-panel-shell"]');
    const sRect = split.getBoundingClientRect();
    const lRect = sidebar.getBoundingClientRect();
    const rRect = right.getBoundingClientRect();
    const scrollMax = split.scrollWidth - split.clientWidth;
    split.scrollLeft = scrollMax;
    const afterScrollLeft = split.scrollLeft;
    const pane6 = document.querySelector('[data-testid="pane"][data-pane-index="5"]');
    const p6Rect = pane6.getBoundingClientRect();
    return {
      scrollWidth: split.scrollWidth,
      clientWidth: split.clientWidth,
      scrollMax,
      afterScrollLeft,
      leftGapOk: sRect.left >= lRect.right - 2,
      rightGapOk: sRect.right <= rRect.left + 2,
      pane6VisibleInSplit: p6Rect.right <= sRect.right + 4 && p6Rect.left >= sRect.left - 4,
    };
  });

  expect(geom.scrollMax, '6 分屏超出中间可视宽时应允许横向滚动').toBeGreaterThan(200);
  expect(geom.afterScrollLeft, '应可顺利横向滚动到最右侧').toBeGreaterThan(150);
  expect(geom.leftGapOk, '横滚区域不得遮挡或重叠左侧栏').toBe(true);
  expect(geom.rightGapOk, '横滚区域不得被右侧面板遮挡或重叠').toBe(true);
  expect(geom.pane6VisibleInSplit, '滚到最右侧后第 6 屏应完整呈现在中间可见区域内').toBe(true);
});
