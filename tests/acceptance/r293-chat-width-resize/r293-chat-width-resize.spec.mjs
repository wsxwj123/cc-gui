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

async function openDemoSession(page) {
  await page.goto('/');
  const projRow = page.locator('[data-cgui="project-row"]').first();
  await expect(projRow).toBeVisible({ timeout: 20_000 });
  await page.waitForTimeout(300);
  await dismissOverlays(page);
  await projRow.click();
  const sessItem = page.locator('aside').getByRole('button', { name: /请帮我验证单窗格消息流宽度拖拽调整功能/ }).first();
  await expect(sessItem).toBeVisible({ timeout: 10_000 });
  await sessItem.click();
  await expect(page.locator('.chat-user-bubble').first()).toBeVisible({ timeout: 15_000 });
}

async function readContentMaxWidthPx(page) {
  return page.evaluate(() => {
    const el = document.querySelector('.chat-user-bubble')?.closest('[class*="max-w-[var(--content-max)]"]')
      || document.querySelector('[class*="max-w-[var(--content-max)]"]');
    return el ? Math.round(el.getBoundingClientRect().width) : 0;
  });
}

test('T1 【复现】单窗格拖动隐形消息左右边界实时收窄与拉宽消息流（含用户消息与 AI 回复），持久化且双击恢复默认', async ({ page }) => {
  await openDemoSession(page);

  const rightHandle = page.locator('[data-testid="chat-width-handle-right"]').first();
  const leftHandle = page.locator('[data-testid="chat-width-handle-left"]').first();
  await expect(rightHandle, '单窗格消息区右侧应有隐形拖柄').toBeVisible({ timeout: 5_000 });
  await expect(leftHandle, '单窗格消息区左侧应有隐形拖柄').toBeVisible({ timeout: 5_000 });

  const initialW = await readContentMaxWidthPx(page);
  expect(initialW).toBeGreaterThan(400);

  // 向左拖动右边界 100px（对称收窄约 200px）
  const rBox = await rightHandle.boundingBox();
  const rx = rBox.x + rBox.width / 2;
  const ry = rBox.y + Math.min(200, rBox.height / 2);
  await page.mouse.move(rx, ry);
  await page.mouse.down();
  await page.mouse.move(rx - 100, ry, { steps: 8 });
  await page.mouse.up();
  await page.waitForTimeout(150);

  const narrowedW = await readContentMaxWidthPx(page);
  expect(initialW - narrowedW, '向左拖动右边界应明显收窄消息内容列宽度').toBeGreaterThanOrEqual(100);

  // 刷新后重新打开该会话，应记住该自定义宽度
  await page.reload();
  const projRow = page.locator('[data-cgui="project-row"]').first();
  await expect(projRow).toBeVisible({ timeout: 20_000 });
  await page.waitForTimeout(300);
  await dismissOverlays(page);
  const sessItem2 = page.locator('aside').getByRole('button', { name: /请帮我验证单窗格消息流宽度拖拽调整功能/ }).first();
  if ((await projRow.getAttribute('aria-expanded')) !== 'true' && !(await sessItem2.isVisible().catch(() => false))) {
    await projRow.click();
  }
  await expect(sessItem2).toBeVisible({ timeout: 10_000 });
  await sessItem2.click();
  await expect(page.locator('.chat-user-bubble').first()).toBeVisible({ timeout: 15_000 });
  const reloadedW = await readContentMaxWidthPx(page);
  expect(Math.abs(reloadedW - narrowedW), '刷新后应保持用户拖定的消息宽度').toBeLessThanOrEqual(4);

  // 双击拖柄恢复默认宽度
  await page.locator('[data-testid="chat-width-handle-right"]').first().dblclick();
  await page.waitForTimeout(150);
  const resetW = await readContentMaxWidthPx(page);
  expect(Math.abs(resetW - initialW), '双击拖柄应恢复默认消息宽度').toBeLessThanOrEqual(6);
});
