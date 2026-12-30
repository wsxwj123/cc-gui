import { test, expect } from '@playwright/test';
import { startIsolatedServer, bootApp, openSessionByTitle } from './helpers/harness.mjs';

test.describe('r368 任意文件预览统一「打开所在路径」按钮（P1-PREVIEW-REVEAL-01）', () => {
  let srv;
  let ws;
  let sess;

  test.beforeAll(async () => {
    srv = await startIsolatedServer({ tag: 'r368' });
    ws = srv.createWorkspaceWithFiles('ws-reveal-demo');
    sess = srv.writeSession(ws, {
      title: 'R368 预览定位测试会话',
      userText: '帮我生成图片并查看报告',
      assistantText: [
        '已产出图片与报告：',
        `![演示图表](${ws.files.imgFile})`,
        `报告文件位于 \`${ws.files.htmlFile}\`，脚本位于 \`${ws.files.jsFile}\`。`,
      ].join('\n\n'),
    });
  });

  test.afterAll(async () => {
    await srv?.cleanup();
  });

  test('T01 [新行为] 文件浏览器预览代码/Markdown/HTML/图片均显示「打开所在路径」并精准调用 POST /api/files/reveal', async ({ page }) => {
    const revealCalls = [];
    await page.route('**/api/files/reveal', async (route) => {
      const body = route.request().postDataJSON();
      revealCalls.push(body?.path || '');
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) });
    });

    await bootApp(page, srv.base);
    await openSessionByTitle(page, sess.title);

    // 打开右侧文件面板
    const filesBtn = page.locator('[data-cgui="panel-dock"] button').filter({ hasText: /^文件$/ }).first();
    await filesBtn.waitFor({ state: 'visible', timeout: 10_000 });
    await filesBtn.click();

    const rightPanel = page.locator('[data-testid="right-panel-shell"], [data-cgui="right-panel"]').first();
    await expect(rightPanel, '右侧文件面板须展开可见').toBeVisible({ timeout: 10_000 });
    const previewPane = rightPanel.locator('[data-testid="sub-panel-resizer"] + *').first();

    const targets = [
      { name: 'demo.js', fullPath: ws.files.jsFile },
      { name: 'notes.md', fullPath: ws.files.mdFile },
      { name: 'report.html', fullPath: ws.files.htmlFile },
      { name: 'chart.png', fullPath: ws.files.imgFile },
    ];

    for (const item of targets) {
      const row = rightPanel.getByTitle(item.fullPath, { exact: true }).filter({ hasText: item.name }).first();
      await expect(row, `右侧文件树须显示 ${item.name}`).toBeVisible({ timeout: 10_000 });
      await row.click();

      const previewTitle = previewPane.getByTitle(item.fullPath, { exact: true }).first();
      await expect(previewTitle, `右侧文件预览头部须切换为 ${item.name}`).toBeVisible({ timeout: 8_000 });
      await expect(previewTitle).toHaveText(item.name);

      const revealBtn = previewPane.getByTestId('file-preview-reveal-btn').first();
      await expect(revealBtn, `预览 ${item.name} 必须显示「打开所在路径」按钮`).toBeVisible({ timeout: 8_000 });

      const prevCount = revealCalls.length;
      await revealBtn.click();
      await expect.poll(() => revealCalls.length, { timeout: 6_000 }).toBe(prevCount + 1);
      expect(revealCalls.at(-1), `点击 ${item.name} 应精准定位到绝对路径`).toBe(item.fullPath);
    }
  });

  test('T02 [新行为] 内联图片卡片与全屏图片灯箱均提供「打开所在路径」并精准调用 POST /api/files/reveal', async ({ page }) => {
    const revealCalls = [];
    await page.route('**/api/files/reveal', async (route) => {
      const body = route.request().postDataJSON();
      revealCalls.push(body?.path || '');
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) });
    });

    await bootApp(page, srv.base);
    await openSessionByTitle(page, sess.title);

    const inlineImg = page.locator('[data-cgui="message-assistant"] img[alt="演示图表"]').first();
    await expect(inlineImg).toBeVisible({ timeout: 10_000 });

    const cardRevealBtn = page.getByTestId('inline-media-reveal-btn').first();
    await expect(cardRevealBtn, '内联图片卡片必须提供「打开所在路径」按钮').toBeVisible({ timeout: 8_000 });
    await cardRevealBtn.click();
    await expect.poll(() => revealCalls.length, { timeout: 6_000 }).toBe(1);
    expect(revealCalls[0]).toBe(ws.files.imgFile);

    // 点图片进入全屏灯箱
    await inlineImg.click();
    const lbRevealBtn = page.getByTestId('lightbox-reveal-btn').first();
    await expect(lbRevealBtn, '全屏图片灯箱必须提供「打开所在路径」按钮').toBeVisible({ timeout: 8_000 });
    await lbRevealBtn.click();
    await expect.poll(() => revealCalls.length, { timeout: 6_000 }).toBe(2);
    expect(revealCalls[1]).toBe(ws.files.imgFile);
    await page.keyboard.press('Escape');
  });

  test('T03 [新行为+错误反馈] 后端返回定位失败时前端须弹出可读中文提示而非静默无响应', async ({ page }) => {
    await page.route('**/api/files/reveal', async (route) => {
      await route.fulfill({
        status: 403,
        contentType: 'application/json',
        body: JSON.stringify({ ok: false, code: 'FILE_REVEAL_FORBIDDEN', error: '该路径受安全策略保护，禁止定位' }),
      });
    });

    await bootApp(page, srv.base);
    await openSessionByTitle(page, sess.title);

    const inlineImg = page.locator('[data-cgui="message-assistant"] img[alt="演示图表"]').first();
    await expect(inlineImg).toBeVisible({ timeout: 10_000 });
    await inlineImg.click();

    const lbRevealBtn = page.getByTestId('lightbox-reveal-btn').first();
    await expect(lbRevealBtn).toBeVisible({ timeout: 8_000 });
    await lbRevealBtn.click();

    await expect(page.getByText(/该路径受安全策略保护|定位失败|禁止定位/).first()).toBeVisible({ timeout: 6_000 });
  });

  test('T04 [安全回归] 公网受限模式下各预览宿主隐藏「打开所在路径」按钮（Fail-Closed）且「用默认App打开」正常', async ({ page }) => {
    await bootApp(page, srv.base, { mockRestricted: true });
    await openSessionByTitle(page, sess.title);

    const inlineImg = page.locator('[data-cgui="message-assistant"] img[alt="演示图表"]').first();
    await expect(inlineImg).toBeVisible({ timeout: 10_000 });
    await expect(page.getByTestId('inline-media-reveal-btn')).toHaveCount(0);

    await inlineImg.click();
    await expect(page.getByTestId('lightbox-zoom-reset').first()).toBeVisible({ timeout: 8_000 });
    await expect(page.getByTestId('lightbox-reveal-btn')).toHaveCount(0);
    await page.keyboard.press('Escape');

    const filesBtn = page.locator('[data-cgui="panel-dock"] button').filter({ hasText: /^文件$/ }).first();
    await filesBtn.waitFor({ state: 'visible', timeout: 10_000 });
    await filesBtn.click();

    const rightPanel = page.locator('[data-testid="right-panel-shell"], [data-cgui="right-panel"]').first();
    await expect(rightPanel, '右侧文件面板须展开可见').toBeVisible({ timeout: 10_000 });
    const row = rightPanel.getByTitle(ws.files.jsFile, { exact: true }).filter({ hasText: 'demo.js' }).first();
    await expect(row, '右侧文件树须显示 demo.js').toBeVisible({ timeout: 10_000 });
    await row.click();

    const previewPane = rightPanel.locator('[data-testid="sub-panel-resizer"] + *').first();
    const previewTitle = previewPane.getByTitle(ws.files.jsFile, { exact: true }).first();
    await expect(previewTitle, '右侧文件预览头部须切换为 demo.js').toBeVisible({ timeout: 8_000 });
    await expect(previewTitle).toHaveText('demo.js');

    const defaultOpenBtn = previewPane.getByRole('button', { name: /用默认App打开/ }).first();
    await expect(defaultOpenBtn, '公网受限模式下文件预览须保留「用默认App打开」按钮').toBeVisible({ timeout: 8_000 });
    await expect(defaultOpenBtn).toBeEnabled();
    await expect(previewPane.getByTestId('file-preview-reveal-btn')).toHaveCount(0);
    await expect(page.getByTestId('file-preview-reveal-btn')).toHaveCount(0);
  });
});
