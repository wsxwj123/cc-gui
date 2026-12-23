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

async function openApp(page) {
  await page.goto('/');
  await expect(page.locator('[data-cgui="project-row"]').first(), '侧栏应加载工作区').toBeVisible({ timeout: 20_000 });
  await page.waitForTimeout(300);
  await dismissOverlays(page);
}

async function openQuickPanel(page, label) {
  await dismissOverlays(page);
  const sidebar = page.locator('aside');
  const btn = sidebar.getByRole('button', { name: label, exact: true }).first();
  await expect(btn, `侧栏快捷面板按钮「${label}」应可见`).toBeVisible({ timeout: 10_000 });
  await btn.click();
  await expect(page.locator('[data-testid="right-panel-shell"]'), `打开「${label}」后面板应可见`).toBeVisible({ timeout: 10_000 });
}

async function getRightPanelWidth(page) {
  const w = await page.locator('[data-testid="right-panel-shell"]').evaluate((el) => {
    const parsed = parseFloat(getComputedStyle(el).width);
    return Number.isFinite(parsed) ? Math.round(parsed) : 0;
  });
  expect(w, '右侧面板应有有效逻辑宽度').toBeGreaterThan(0);
  return w;
}

async function getRightSplitter(page) {
  const shell = page.locator('[data-testid="right-panel-shell"]');
  await expect(shell).toBeVisible();
  // 找到位于 right-panel-shell 左侧或左边缘紧邻的垂直分隔条
  const resizers = page.locator('[data-cgui-resizer="x"]');
  const count = await resizers.count();
  const shellBox = await shell.boundingBox();
  let bestIdx = -1;
  let bestDist = Infinity;
  for (let i = 0; i < count; i += 1) {
    const b = await resizers.nth(i).boundingBox();
    if (!b) continue;
    const dist = Math.abs((b.x + b.width / 2) - shellBox.x);
    if (dist < bestDist) {
      bestDist = dist;
      bestIdx = i;
    }
  }
  expect(bestIdx, '右侧面板左侧应存在垂直调宽分隔条').toBeGreaterThanOrEqual(0);
  expect(bestDist, '分隔条应紧贴右侧面板左边缘').toBeLessThan(20);
  return resizers.nth(bestIdx);
}

async function dragRightSplitterBy(page, deltaX) {
  const splitter = await getRightSplitter(page);
  const box = await splitter.boundingBox();
  const startX = box.x + box.width / 2;
  const startY = box.y + Math.min(200, box.height / 2);
  await page.mouse.move(startX, startY);
  await page.mouse.down();
  await page.mouse.move(startX + deltaX, startY, { steps: 10 });
  await page.mouse.up();
  await page.waitForTimeout(150);
}

test('T1 【复现】调宽右侧快捷面板后，切换不同快捷面板与刷新后应保持同一用户宽度', async ({ page }) => {
  await openApp(page);
  await openQuickPanel(page, '文件');

  const initialW = await getRightPanelWidth(page);
  // 向左拖动 180px 使面板明显变宽
  await dragRightSplitterBy(page, -180);
  const resizedW = await getRightPanelWidth(page);
  expect(resizedW, '向左拖动后右侧面板宽度应明显增大').toBeGreaterThanOrEqual(initialW + 140);

  // 依次切换多个不同的快捷面板（用量 / 工具 / 技能 / 设置）
  for (const label of ['用量', '工具', '技能', '设置']) {
    await openQuickPanel(page, label);
    const w = await getRightPanelWidth(page);
    expect(Math.abs(w - resizedW), `切换到「${label}」后应保持用户调好的宽度 ${resizedW}px，实际 ${w}px`).toBeLessThanOrEqual(2);
  }

  // 刷新页面后再打开不同面板，仍记住同一宽度
  await page.reload();
  await expect(page.locator('[data-cgui="project-row"]').first()).toBeVisible({ timeout: 20_000 });
  await dismissOverlays(page);
  await openQuickPanel(page, '工具');
  const reloadedW = await getRightPanelWidth(page);
  expect(Math.abs(reloadedW - resizedW), `刷新后打开「工具」应保持 ${resizedW}px，实际 ${reloadedW}px`).toBeLessThanOrEqual(2);
});

test('T2 【边界】支持超过旧 620px 上限的宽屏拉宽、双击恢复统一默认宽，且窄窗浮动层仍可拖动调宽', async ({ page }) => {
  await openApp(page);
  await openQuickPanel(page, '文件');

  // 向左大幅拖动，验证可突破旧 620px 硬上限
  await dragRightSplitterBy(page, -420);
  const wideW = await getRightPanelWidth(page);
  expect(wideW, '宽屏下应支持突破旧 620px 上限').toBeGreaterThanOrEqual(660);

  // 双击分隔条恢复默认宽度，切到其他面板也同步为默认宽度
  const splitter = await getRightSplitter(page);
  await splitter.dblclick();
  await page.waitForTimeout(150);
  const resetW = await getRightPanelWidth(page);
  expect(resetW, '双击应恢复至舒适默认宽（约 340-400px）').toBeGreaterThanOrEqual(320);
  expect(resetW, '双击应恢复至舒适默认宽（约 340-400px）').toBeLessThanOrEqual(420);

  await openQuickPanel(page, '用量');
  const usageAfterReset = await getRightPanelWidth(page);
  expect(Math.abs(usageAfterReset - resetW), '双击重置后切换其他面板也应保持统一默认宽度').toBeLessThanOrEqual(2);

  // 先把面板调到 460px，再缩小窗口触发浮动覆盖态（overlay），验证仍可拖动调宽
  await dragRightSplitterBy(page, -100);
  await page.setViewportSize({ width: 780, height: 720 });
  await expect(page.locator('[data-testid="right-panel-shell"]')).toHaveAttribute('data-panel-mode', 'overlay', { timeout: 5_000 });
  const beforeOverlayW = await getRightPanelWidth(page);
  await dragRightSplitterBy(page, 80);
  const afterOverlayW = await getRightPanelWidth(page);
  expect(beforeOverlayW - afterOverlayW, '浮动覆盖层左边缘分隔条应可拖动缩小宽度').toBeGreaterThanOrEqual(40);
});
