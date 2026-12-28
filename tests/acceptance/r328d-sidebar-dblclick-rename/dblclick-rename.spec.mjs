import { test, expect } from '@playwright/test';

const RENAME_PLACEHOLDER = '自定义标题（清空恢复默认）';

async function openAndWaitSessions(page) {
  await page.goto('/');
  // 展开可能折叠的演示工作区，或直接等待会话行出现
  const firstRow = page.locator('[data-cgui="session-row"]').first();
  if (!(await firstRow.isVisible().catch(() => false))) {
    const wsBtn = page.getByText('r328d-demo-workspace').first();
    await expect(wsBtn).toBeVisible();
    await wsBtn.click();
  }
  await expect(page.locator('[data-cgui="session-row"]').first()).toBeVisible();
}

test('T01 双击左侧会话标题进入内联改名，回车保存且刷新持久保留', async ({ page }) => {
  await openAndWaitSessions(page);
  const row = page.locator('[data-cgui="session-row"]').filter({ hasText: 'R328D_SESSION_ONE' }).first();
  await expect(row).toBeVisible();

  await row.dblclick();

  const input = page.getByPlaceholder(RENAME_PLACEHOLDER);
  await expect(input).toBeVisible();
  await expect(input).toBeFocused();
  await expect(input).toHaveValue(/R328D_SESSION_ONE/);

  const putDone = page.waitForResponse((res) => res.url().includes('/api/prefs/custom-titles') && res.request().method() === 'PUT' && res.status() === 200);
  await input.fill('双击改名后的新标题');
  await input.press('Enter');
  await putDone;

  await expect(input).toBeHidden();
  await expect(page.locator('[data-cgui="session-row"]').filter({ hasText: '双击改名后的新标题' }).first()).toBeVisible();

  // 刷新页面确认服务端持久化生效
  await page.reload();
  await openAndWaitSessions(page);
  await expect(page.locator('[data-cgui="session-row"]').filter({ hasText: '双击改名后的新标题' }).first()).toBeVisible();
});

test('T02 双击进入改名后按 Esc 取消不误保存，再次双击清空并回车恢复默认标题', async ({ page }) => {
  await openAndWaitSessions(page);
  const row = page.locator('[data-cgui="session-row"]').filter({ hasText: 'R328D_SESSION_TWO' }).first();
  await expect(row).toBeVisible();

  await row.dblclick();
  const input = page.getByPlaceholder(RENAME_PLACEHOLDER);
  await expect(input).toBeVisible();

  await input.fill('不该保存的草稿标题');
  await input.press('Escape');

  await expect(input).toBeHidden();
  await expect(page.locator('[data-cgui="session-row"]').filter({ hasText: 'R328D_SESSION_TWO' }).first()).toBeVisible();
  await expect(page.locator('[data-cgui="session-row"]').filter({ hasText: '不该保存的草稿标题' })).toHaveCount(0);

  // 对会话二双击改名后再双击清空恢复默认标题（不依赖其他用例顺序）
  const rowAgain = page.locator('[data-cgui="session-row"]').filter({ hasText: 'R328D_SESSION_TWO' }).first();
  await rowAgain.dblclick();
  const renameInput = page.getByPlaceholder(RENAME_PLACEHOLDER);
  await expect(renameInput).toBeVisible();
  const setDone = page.waitForResponse((res) => res.url().includes('/api/prefs/custom-titles') && res.request().method() === 'PUT' && res.status() === 200);
  await renameInput.fill('临时标题待清空');
  await renameInput.press('Enter');
  await setDone;

  const renamedRow = page.locator('[data-cgui="session-row"]').filter({ hasText: '临时标题待清空' }).first();
  await expect(renamedRow).toBeVisible();
  await renamedRow.dblclick();
  const clearInput = page.getByPlaceholder(RENAME_PLACEHOLDER);
  await expect(clearInput).toBeVisible();

  const clearDone = page.waitForResponse((res) => res.url().includes('/api/prefs/custom-titles') && res.request().method() === 'PUT' && res.status() === 200);
  await clearInput.fill('');
  await clearInput.press('Enter');
  await clearDone;

  await expect(page.locator('[data-cgui="session-row"]').filter({ hasText: 'R328D_SESSION_TWO' }).first()).toBeVisible();
});

test('T03 多选模式下双击会话行不弹出重命名输入框', async ({ page }) => {
  await openAndWaitSessions(page);
  const batchToggle = page.getByTestId('sidebar-batch-delete-toggle');
  await expect(batchToggle).toBeVisible();
  await batchToggle.click();
  await expect(batchToggle).toHaveAttribute('aria-pressed', 'true');

  const row = page.locator('[data-cgui="session-row"]').filter({ hasText: 'R328D_SESSION_TWO' }).first();
  await row.dblclick();
  await expect(page.getByPlaceholder(RENAME_PLACEHOLDER)).toHaveCount(0);

  await batchToggle.click();
});

test('T04 相邻回归：单击正常打开会话、⋯ 菜单重命名可用且输入法 229 Enter 不误提交', async ({ page }) => {
  await openAndWaitSessions(page);
  const rowTwo = page.locator('[data-cgui="session-row"]').filter({ hasText: 'R328D_SESSION_TWO' }).first();
  await rowTwo.click();
  await expect(page.getByText('REPLY_TWO 正文内容')).toBeVisible();

  // 通过原行尾 ⋯ 菜单触发重命名
  await rowTwo.hover();
  const wrapper = rowTwo.locator('..');
  await wrapper.getByTestId('session-actions-btn').click();
  await page.getByTestId('session-actions-rename').click();

  const input = page.getByPlaceholder(RENAME_PLACEHOLDER);
  await expect(input).toBeVisible();
  await input.fill('输入法测试草稿');

  // 模拟 WebKit 输入法上屏 Enter (keyCode: 229)，输入框必须保持打开
  await input.evaluate((el) => {
    const ev = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
    Object.defineProperty(ev, 'keyCode', { value: 229 });
    el.dispatchEvent(ev);
  });
  await expect(input).toBeVisible();

  // 正常回车确认保存
  const putDone = page.waitForResponse((res) => res.url().includes('/api/prefs/custom-titles') && res.request().method() === 'PUT' && res.status() === 200);
  await input.fill('菜单重命名生效');
  await input.press('Enter');
  await putDone;

  await expect(page.locator('[data-cgui="session-row"]').filter({ hasText: '菜单重命名生效' }).first()).toBeVisible();
});
