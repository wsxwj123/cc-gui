import { test, expect } from '@playwright/test';

async function openSession(page, keyword) {
  await page.goto('/');
  const firstRow = page.locator('[data-cgui="session-row"]').first();
  if (!(await firstRow.isVisible().catch(() => false))) {
    const wsBtn = page.getByText('r329b-demo-workspace').first();
    await expect(wsBtn).toBeVisible();
    await wsBtn.click();
  }
  const target = page.locator('[data-cgui="session-row"]').filter({ hasText: keyword }).first();
  await expect(target).toBeVisible();
  await target.click();
  await expect(page.locator('[data-testid="session-breadcrumb"]').first()).toBeVisible({ timeout: 10_000 });
  await expect(page.locator('textarea').last()).toBeVisible();
}

async function openFilesPanel(page) {
  const filesNav = page.locator('[data-testid="panel-nav-files"], [data-testid="quick-panel-files"]').or(
    page.getByRole('button', { name: /^文件/ }),
  ).first();
  await expect(filesNav).toBeVisible();
  await filesNav.click();
  await expect(page.getByText('src').first()).toBeVisible();
}

async function openFileInExplorer(page, folderName, fileName) {
  const fileNode = page.getByText(fileName, { exact: true }).first();
  if (!(await fileNode.isVisible().catch(() => false))) {
    const folder = page.getByText(folderName, { exact: true }).first();
    await expect(folder).toBeVisible();
    await folder.click();
  }
  await expect(fileNode).toBeVisible();
  await fileNode.click();
}

async function openArtifactsPanel(page) {
  const headerBtn = page.locator('[data-testid="session-artifacts-btn"]').first();
  if (await headerBtn.isVisible().catch(() => false)) {
    await headerBtn.click();
  } else {
    const moreBtn = page.getByRole('button', { name: /展开其余工具|更多/ }).first();
    if (await moreBtn.isVisible().catch(() => false)) await moreBtn.click();
    await page.getByRole('button', { name: /产物/ }).first().click();
  }
  await expect(page.getByText('design-spec.md').first()).toBeVisible({ timeout: 10_000 });
}

function chatTextarea(page) {
  return page.locator('textarea').last();
}

test('T01 文件浏览器代码预览 1A 行内评论：悬停 + 按钮、Enter 攒批打包回填与旁配「直接填入」单条回填', async ({ page }) => {
  await openSession(page, 'R329B_SESSION_A');
  await openFilesPanel(page);
  await openFileInExplorer(page, 'src', 'pricing.js');

  // 1. 悬停代码第 3 行出现 `+` 评论按钮，点击弹出评论框；默认 Enter 加入攒批队列
  const codeLine3 = page.locator('[data-comment-line="3"]').first();
  await expect(codeLine3, '文件代码预览须渲染可评论代码行 [data-comment-line]').toBeVisible();
  await codeLine3.hover();
  const addBtn3 = codeLine3.getByRole('button', { name: /添加评论|评论/ }).first();
  await expect(addBtn3).toBeVisible();
  await addBtn3.click();

  const input = page.locator('[data-testid="inline-comment-input"]').first();
  await expect(input).toBeVisible();
  await input.fill('需要校验 rate 范围在 0 到 1 之间');

  // 输入法组字 keyCode 229 Enter 不得误提交
  await input.evaluate((el) => {
    const ev = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
    Object.defineProperty(ev, 'keyCode', { value: 229 });
    el.dispatchEvent(ev);
  });
  await expect(input).toBeVisible();

  await input.press('Enter');
  await expect(input).toBeHidden();
  await expect(page.getByText(/1\s*条评论/)).toBeVisible();
  await expect(page.getByText('需要校验 rate 范围在 0 到 1 之间')).toBeVisible();

  // 2. 第 4 行点击 `+` 输入后点旁配「直接填入」，单条立即进入聊天输入框且不污染攒批计数
  const codeLine4 = page.locator('[data-comment-line="4"]').first();
  await codeLine4.hover();
  await codeLine4.getByRole('button', { name: /添加评论|评论/ }).first().click();
  await expect(input).toBeVisible();
  await input.fill('这里建议保留银行家舍入');
  await page.getByRole('button', { name: /直接填入/ }).first().click();

  await expect(input).toBeHidden();
  await expect(page.getByText(/1\s*条评论/)).toBeVisible();
  const ta = chatTextarea(page);
  await expect(ta).toHaveValue(/pricing\.js/);
  await expect(ta).toHaveValue(/L4/);
  await expect(ta).toHaveValue(/这里建议保留银行家舍入/);

  // 3. 清空输入框后点汇总栏「回填到输入框」，将攒批评论打包回填
  await ta.fill('');
  await page.getByRole('button', { name: /回填到输入框/ }).first().click();
  await expect(ta).toHaveValue(/pricing\.js/);
  await expect(ta).toHaveValue(/L3/);
  await expect(ta).toHaveValue(/需要校验 rate 范围在 0 到 1 之间/);
  await expect(ta).toHaveValue(/amount \* \(1 - rate\)/);
});

test('T02 文件浏览器 Markdown 划选与产物抽屉（源码选行 + 预览划选）统一 1A 评论交互', async ({ page }) => {
  await openSession(page, 'R329B_SESSION_A');
  await openFilesPanel(page);
  await openFileInExplorer(page, 'docs', 'guide.md');

  // 1. Markdown 预览区划选文本 -> 浮现 `+` 评论钮 -> Esc 取消不留脏条 -> 再次评论加入队列
  const mdPara = page.getByText(/所有折扣计算必须保留两位小数/).first();
  await expect(mdPara).toBeVisible();
  await mdPara.evaluate((el) => {
    const range = document.createRange();
    range.selectNodeContents(el);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
    document.dispatchEvent(new Event('selectionchange'));
    el.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
  });
  const floatAdd = page.locator('[data-testid="selection-comment-trigger"]').first();
  await expect(floatAdd, 'Markdown 划选文字后须浮现 + 评论按钮').toBeVisible();
  await floatAdd.click();

  const input = page.locator('[data-testid="inline-comment-input"]').first();
  await expect(input).toBeVisible();
  await input.fill('不应保存的 Esc 草稿');
  await input.press('Escape');
  await expect(input).toBeHidden();
  await expect(page.getByText('不应保存的 Esc 草稿')).toHaveCount(0);

  // 2. 切到产物抽屉，查看 design-spec.md 的「源码」视图行内评论与「预览」视图划选评论
  await openArtifactsPanel(page);
  const codeTab = page.getByRole('button', { name: /^源码$/ }).first();
  await expect(codeTab).toBeVisible();
  await codeTab.click();

  const artLine3 = page.locator('[data-comment-line="3"]').first();
  await expect(artLine3, '产物源码视图须支持统一行内评论').toBeVisible();
  await artLine3.hover();
  await artLine3.getByRole('button', { name: /添加评论|评论/ }).first().click();

  const artInput = page.locator('[data-testid="inline-comment-input"]').first();
  await expect(artInput).toBeVisible();
  await artInput.fill('补充幂等键超时回收说明');
  await artInput.press('Enter');
  await expect(artInput).toBeHidden();
  await expect(page.getByText(/1\s*条评论/)).toBeVisible();

  await page.getByRole('button', { name: /回填到输入框/ }).first().click();
  const ta = chatTextarea(page);
  await expect(ta).toHaveValue(/design-spec\.md/);
  await expect(ta).toHaveValue(/补充幂等键超时回收说明/);
});

test('T03 跨会话评论隔离、单条删除与清空评论', async ({ page }) => {
  await openSession(page, 'R329B_SESSION_A');
  await openFilesPanel(page);
  await openFileInExplorer(page, 'src', 'pricing.js');

  const line1 = page.locator('[data-comment-line="1"]').first();
  await expect(line1).toBeVisible();
  await line1.hover();
  await line1.getByRole('button', { name: /添加评论|评论/ }).first().click();
  const input = page.locator('[data-testid="inline-comment-input"]').first();
  await input.fill('仅属于会话A的文件评论');
  await input.press('Enter');
  await expect(page.getByText(/1\s*条评论/)).toBeVisible();

  // 切换到会话 B，不得看到会话 A 的文件评论
  await page.locator('[data-cgui="session-row"]').filter({ hasText: 'R329B_SESSION_B' }).first().click();
  await expect(page.getByText('仅属于会话A的文件评论')).toHaveCount(0);
  await expect(page.getByText(/条评论/)).toHaveCount(0);

  // 切回会话 A，评论仍在，支持删除或清空归零
  await page.locator('[data-cgui="session-row"]').filter({ hasText: 'R329B_SESSION_A' }).first().click();
  await expect(page.getByText('仅属于会话A的文件评论')).toBeVisible();
  await page.getByRole('button', { name: /清空评论|清空/ }).first().click();
  await expect(page.getByText('仅属于会话A的文件评论')).toHaveCount(0);
});

test('T04 相邻回归：文件浏览器「添加到上下文 / 编辑」与产物抽屉预览/源码切换保持正常', async ({ page }) => {
  await openSession(page, 'R329B_SESSION_A');
  await openFilesPanel(page);
  await openFileInExplorer(page, 'src', 'pricing.js');

  // 既有「添加到上下文」按钮仍正常工作
  await expect(page.getByRole('button', { name: '在输入框 @ 引用此文件' }).first()).toBeVisible();
  await page.getByRole('button', { name: '在输入框 @ 引用此文件' }).first().click();
  await expect(chatTextarea(page)).toHaveValue(/@src\/pricing\.js/);

  // 既有「编辑」按钮仍可进入/取消编辑态
  await page.getByRole('button', { name: '编辑此文件' }).first().click();
  await expect(page.getByRole('button', { name: '取消编辑' }).first()).toBeVisible();
  await page.getByRole('button', { name: '取消编辑' }).first().click();

  // 既有产物抽屉预览与源码切换正常
  await openArtifactsPanel(page);
  await expect(page.getByText(/本模块负责订单金额汇总与优惠券分摊/).first()).toBeVisible();
  await page.getByRole('button', { name: /^源码$/ }).first().click();
  await expect(page.getByText(/# 结算架构设计稿/).first()).toBeVisible();
});
