import { test, expect } from '@playwright/test';

async function openSessionAndReviewPanel(page, sessionKeyword) {
  await page.goto('/');
  const firstRow = page.locator('[data-cgui="session-row"]').first();
  if (!(await firstRow.isVisible().catch(() => false))) {
    const wsBtn = page.getByText('r329-demo-workspace').first();
    await expect(wsBtn).toBeVisible();
    await wsBtn.click();
  }
  const targetRow = page.locator('[data-cgui="session-row"]').filter({ hasText: sessionKeyword }).first();
  await expect(targetRow).toBeVisible();
  await targetRow.click();

  // 若文件审查面板尚未打开，通过侧栏「更多」菜单打开「审查 / 文件审查」
  const reviewedStat = page.getByText(/\/\d+\s*已审查/);
  if (!(await reviewedStat.isVisible().catch(() => false))) {
    await page.getByTestId('quick-panels-more').click();
    await page.getByRole('button', { name: /审查/ }).first().click();
  }
  await expect(reviewedStat).toBeVisible();
}

async function expandChangeFile(page, fileName) {
  const itemHeader = page.locator('[role="button"]').filter({ hasText: fileName }).first();
  await expect(itemHeader).toBeVisible();
  if ((await page.locator('[data-diff-line]').count()) === 0) {
    await itemHeader.click();
  }
  await expect(page.locator('[data-diff-line]').first()).toBeVisible();
}

function chatTextarea(page) {
  return page.locator('textarea').last();
}

test('T01 框选多行 diff 代码添加行内批注并一键汇总回填到聊天输入框', async ({ page }) => {
  await openSessionAndReviewPanel(page, 'R329_SESSION_A');
  await expandChangeFile(page, 'demo.js');

  const lines = page.locator('[data-diff-line]');
  await expect(lines.nth(3)).toBeVisible();

  // 点击第 4 行，再 Shift+点击第 6 行框选连续多行
  await lines.nth(3).click();
  await lines.nth(5).click({ modifiers: ['Shift'] });

  const input = page.getByPlaceholder(/批注/);
  await expect(input).toBeVisible();
  await input.fill('这里要处理 item.qty 缺失或为负数的情况');
  await input.press('Enter');

  await expect(input).toBeHidden();
  await expect(page.getByText('这里要处理 item.qty 缺失或为负数的情况')).toBeVisible();
  await expect(page.getByText(/1\s*条批注/)).toBeVisible();

  const fillBtn = page.getByRole('button', { name: /回填到输入框/ });
  await expect(fillBtn).toBeVisible();
  await fillBtn.click();

  const ta = chatTextarea(page);
  await expect(ta).toHaveValue(/demo\.js/);
  await expect(ta).toHaveValue(/这里要处理 item\.qty 缺失或为负数的情况/);
  await expect(ta).toHaveValue(/item\.price \* item\.qty/);
});

test('T02 多条批注删改、输入法 229 Enter 不误提交与 Esc 取消', async ({ page }) => {
  await openSessionAndReviewPanel(page, 'R329_SESSION_A');
  await expandChangeFile(page, 'demo.js');

  const lines = page.locator('[data-diff-line]');
  await lines.nth(1).click();
  const input = page.getByPlaceholder(/批注/);
  await expect(input).toBeVisible();
  await input.fill('第一条批注');

  // 输入法组字 keyCode 229 Enter 不应提交关闭
  await input.evaluate((el) => {
    const ev = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
    Object.defineProperty(ev, 'keyCode', { value: 229 });
    el.dispatchEvent(ev);
  });
  await expect(input).toBeVisible();
  await input.press('Enter');
  await expect(page.getByText('第一条批注')).toBeVisible();

  // 取消用例：点击第 2 行填内容按 Esc 不新增
  await lines.nth(2).click();
  const input2 = page.getByPlaceholder(/批注/);
  await expect(input2).toBeVisible();
  await input2.fill('不该保存的草稿');
  await input2.press('Escape');
  await expect(input2).toBeHidden();
  await expect(page.getByText('不该保存的草稿')).toHaveCount(0);

  // 添加第二条后删除第一条
  await lines.nth(4).click();
  const input3 = page.getByPlaceholder(/批注/);
  await expect(input3).toBeVisible();
  await input3.fill('第二条保留批注');
  await input3.press('Enter');
  await expect(page.getByText(/2\s*条批注/)).toBeVisible();

  // 删除第一条批注
  const firstNoteCard = page.locator('[data-diff-annotation]').filter({ hasText: '第一条批注' }).first();
  await expect(firstNoteCard).toBeVisible();
  await firstNoteCard.getByRole('button', { name: /删除/ }).click();
  await expect(page.getByText('第一条批注')).toHaveCount(0);
  await expect(page.getByText(/1\s*条批注/)).toBeVisible();

  await page.getByRole('button', { name: /回填到输入框/ }).click();
  const ta = chatTextarea(page);
  await expect(ta).toHaveValue(/第二条保留批注/);
  const val = await ta.inputValue();
  expect(val).not.toContain('第一条批注');
});

test('T03 跨会话批注隔离与清空批注', async ({ page }) => {
  await openSessionAndReviewPanel(page, 'R329_SESSION_A');
  await expandChangeFile(page, 'demo.js');

  await page.locator('[data-diff-line]').nth(2).click();
  const input = page.getByPlaceholder(/批注/);
  await expect(input).toBeVisible();
  await input.fill('仅属于会话A的批注');
  await input.press('Enter');
  await expect(page.getByText(/1\s*条批注/)).toBeVisible();

  // 切到会话 B，不应串出会话 A 的批注
  await page.locator('[data-cgui="session-row"]').filter({ hasText: 'R329_SESSION_B' }).first().click();
  await expect(page.getByText('仅属于会话A的批注')).toHaveCount(0);
  await expect(page.getByText(/条批注/)).toHaveCount(0);

  // 切回会话 A，批注仍在；点击清空归零
  await page.locator('[data-cgui="session-row"]').filter({ hasText: 'R329_SESSION_A' }).first().click();
  await expect(page.getByText(/1\s*条批注/)).toBeVisible();
  await page.getByRole('button', { name: /清空批注/ }).click();
  await expect(page.getByText(/条批注/)).toHaveCount(0);
});

test('T04 相邻回归：文件审查既有已审查切换、完成审查与 Diff 渲染保持正常', async ({ page }) => {
  await openSessionAndReviewPanel(page, 'R329_SESSION_A');
  await expect(page.getByText('0/1 已审查')).toBeVisible();
  await expandChangeFile(page, 'demo.js');
  await expect(page.locator('[data-diff-line="add"]').first()).toBeVisible();
  await expect(page.locator('[data-diff-line="del"]').first()).toBeVisible();

  await page.getByRole('button', { name: '完成审查' }).click();
  await expect(page.getByText('1/1 已审查')).toBeVisible();
});
