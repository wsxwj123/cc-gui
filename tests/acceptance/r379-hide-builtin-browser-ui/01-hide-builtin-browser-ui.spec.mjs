import { test, expect } from '@playwright/test';
import { startIsolatedServer, bootApp, openSessionByTitle } from './helpers/harness.mjs';

test.describe('r379 隐藏内置浏览器前端 UI 入口并保持本地 HTML 预览可用', () => {
  let srv;
  let ws;
  let linkSession;

  const DEMO_HTML = [
    '<!doctype html>',
    '<html lang="zh-CN">',
    '<head><meta charset="utf-8"><title>R379 HTML Preview Demo</title></head>',
    '<body><main><h1 id="demo-heading">R379 本地网页预览正常</h1><p>独立沙箱渲染不依赖内置浏览器入口。</p></main></body>',
    '</html>',
  ].join('\n');

  test.beforeAll(async () => {
    srv = await startIsolatedServer({ tag: 'r379' });
    ws = srv.createWorkspace('ws-r379-demo', {
      'demo.html': DEMO_HTML,
      'README.md': '# R379 Demo\n',
    });
    linkSession = srv.writeSession(ws, {
      title: 'R379 外链测试会话',
      userText: '发一个外链给我测试',
      assistantText: '点击测试外链：[Example 文档](https://example.com)\n',
    });
  });

  test.afterAll(async () => {
    await srv?.cleanup();
  });

  test('T01 [新行为] 左栏常驻/更多/自定义/收起态与历史 localStorage 残留均不展示或唤起内置浏览器', async ({ page }) => {
    await bootApp(page, srv.base, {
      'cgui-pinned-panels': JSON.stringify(['files', 'browser', 'automations']),
      'cgui-active-right-panel': 'browser',
    });

    // 1. 常驻区不得出现 browser 按钮，且 localStorage 应已自愈过滤
    await expect(page.getByTestId('quick-panel-files')).toBeVisible();
    await expect(page.getByTestId('quick-panel-automations')).toBeVisible();
    await expect(page.getByTestId('quick-panel-browser')).toHaveCount(0);

    const cleanedPinned = await page.evaluate(() => JSON.parse(localStorage.getItem('cgui-pinned-panels') || '[]'));
    expect(cleanedPinned, 'cgui-pinned-panels 应自动剔除残留的 browser').not.toContain('browser');

    // 2. 启动时残留的 cgui-active-right-panel="browser" 不得拉起内置浏览器面板
    await expect(page.locator('[data-testid="managed-browser-panel"], [data-panel-id="browser"]')).toHaveCount(0);
    await expect(page.getByRole('button', { name: '启动内嵌画布' })).toHaveCount(0);

    // 3. 展开「更多」网格：不得出现 more-panel-browser
    await page.getByTestId('quick-panels-more').click();
    await expect(page.getByTestId('quick-panels-more-grid')).toBeVisible();
    await expect(page.getByTestId('more-panel-browser')).toHaveCount(0);
    await expect(page.getByTestId('more-panel-term')).toBeVisible();

    // 4. 切换「自定义」：候选列表与已固定行均不得出现 browser
    await page.getByTestId('quick-panels-customize-toggle').click();
    await expect(page.getByTestId('quick-panels-customize-add-list')).toBeVisible();
    await expect(page.getByTestId('customize-panel-browser')).toHaveCount(0);
    await expect(page.getByTestId('pinned-panel-row-browser')).toHaveCount(0);
    await page.getByTestId('quick-panels-customize-toggle').click();

    // 5. 收起侧栏后打开顶部工具菜单：不得出现 collapsed-tool-item-browser
    const sidebarToggle = page.getByTestId('sidebar-toggle').first();
    await sidebarToggle.click();
    await page.getByTestId('collapsed-tools-btn').click();
    await expect(page.getByTestId('collapsed-tools-menu')).toBeVisible();
    await expect(page.getByTestId('collapsed-tool-item-browser')).toHaveCount(0);
    await expect(page.getByTestId('collapsed-tool-item-files')).toBeVisible();
  });

  test('T02 [新行为] 设置中心精确为 6 组 17 项：无浏览器选项卡/无搜索命中/无网页链接选择器，tab=browser 回退常规页', async ({ page }) => {
    await bootApp(page, srv.base);

    // 1. 打开设置中心
    await page.locator('[data-cgui="settings-btn"]').first().click();
    const tabs = page.locator('[data-testid^="settings-tab-"]');
    await expect(tabs.first()).toBeVisible({ timeout: 8_000 });
    await expect(tabs).toHaveCount(17);
    await expect(page.getByTestId('settings-tab-browser')).toHaveCount(0);
    await expect(page.getByTestId('settings-tab-computer')).toBeVisible();

    // 2. 常规页不得包含「消息中网页链接打开方式」选择器
    await page.getByTestId('settings-tab-general').click();
    await expect(page.locator('#set-display-name')).toBeVisible();
    await expect(page.locator('#set-chat-web-link-mode')).toHaveCount(0);

    // 3. 搜索框占位与搜索「浏览器」：不得命中内置浏览器配置项或链接选择器
    const searchInput = page.getByTestId('settings-search');
    const placeholder = (await searchInput.getAttribute('placeholder')) || '';
    expect(placeholder, '搜索框占位应体现 17 项设置而非 18 项').toContain('17');
    await searchInput.fill('浏览器');
    await expect(page.getByText('浏览器 · 主页、搜索引擎与网页链接')).toHaveCount(0);
    await expect(page.getByText('消息中网页链接打开方式')).toHaveCount(0);
    await searchInput.fill('');

    // 4. 派发历史事件 cgui:open-settings { tab: 'browser' } 须安全回退至常规页
    await page.evaluate(() => {
      window.dispatchEvent(new CustomEvent('cgui:open-settings', { detail: { tab: 'browser' } }));
    });
    await expect(page.getByTestId('settings-tab-general')).toHaveAttribute('aria-selected', 'true');
    await expect(page.locator('#set-display-name')).toBeVisible();
  });

  test('T03 [新行为] 消息中点击网页外链（含历史 builtin/ask 偏好）直接外开系统浏览器，不弹气泡也不拉起内置浏览器', async ({ page }) => {
    const openUrlCalls = [];
    await page.route('**/api/open-url', async (route) => {
      const body = route.request().postDataJSON?.() || {};
      openUrlCalls.push(body.url);
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) });
    });

    await bootApp(page, srv.base, {
      'cgui-chat-web-link-mode': 'builtin',
    });
    await openSessionByTitle(page, linkSession.title);

    const link = page.locator('a[href="https://example.com"]').first();
    await link.click();

    await expect.poll(() => openUrlCalls.length, { timeout: 5_000 }).toBe(1);
    expect(openUrlCalls[0]).toBe('https://example.com');
    await expect(page.getByTestId('chat-link-popover')).toHaveCount(0);
    await expect(page.locator('[data-testid="managed-browser-panel"], [data-panel-id="browser"]')).toHaveCount(0);

    // 再切为历史 ask 偏好后二次点击，同样直接外开不弹二选一气泡
    await page.evaluate(() => localStorage.setItem('cgui-chat-web-link-mode', 'ask'));
    await link.click();
    await expect.poll(() => openUrlCalls.length, { timeout: 5_000 }).toBe(2);
    expect(openUrlCalls[1]).toBe('https://example.com');
    await expect(page.getByTestId('chat-link-popover')).toHaveCount(0);
  });

  test('T04 [新行为] 派发 cgui:open-in-browser / cgui:open-panel(browser) 不打开内置浏览器，且 HTML 预览无「在浏览器中打开」按钮', async ({ page }) => {
    await bootApp(page, srv.base);
    await openSessionByTitle(page, linkSession.title);

    // 1. 派发跨面板事件均不得打开内置浏览器画布
    await page.evaluate(() => {
      window.dispatchEvent(new CustomEvent('cgui:open-in-browser', {
        detail: { url: 'https://example.com', mode: 'managed', newTab: true },
      }));
      window.dispatchEvent(new CustomEvent('cgui:open-panel', {
        detail: { id: 'browser', forceOpen: true },
      }));
    });
    await page.waitForTimeout(300);
    await expect(page.locator('[data-testid="managed-browser-panel"], [data-panel-id="browser"]')).toHaveCount(0);
    await expect(page.getByRole('button', { name: '启动内嵌画布' })).toHaveCount(0);

    // 2. 打开文件面板并点开 demo.html，工具栏不得出现「在浏览器中打开」按钮
    await page.getByTestId('quick-panel-files').click();
    const htmlEntry = page.getByText('demo.html', { exact: true }).first();
    await expect(htmlEntry).toBeVisible({ timeout: 10_000 });
    await htmlEntry.click();

    await expect(page.locator('iframe[sandbox]').first()).toBeVisible({ timeout: 10_000 });
    await expect(page.getByTestId('html-open-in-browser-btn')).toHaveCount(0);
  });

  test('T05 [相邻回归] 本地 HTML 网页文件沙箱预览、打开所在路径、文件/自动化画布与电脑操控设置均正常工作', async ({ page }) => {
    await bootApp(page, srv.base);
    await openSessionByTitle(page, linkSession.title);

    // 1. 文件浏览器预览 demo.html：沙箱 iframe 正常渲染 HTML 内容，且保留「打开所在路径」与代码切换
    await page.getByTestId('quick-panel-files').click();
    const htmlEntry = page.getByText('demo.html', { exact: true }).first();
    await expect(htmlEntry).toBeVisible({ timeout: 10_000 });
    await htmlEntry.click();

    const frameEl = page.locator('iframe[sandbox]').first();
    await expect(frameEl).toBeVisible({ timeout: 10_000 });
    const srcDoc = (await frameEl.getAttribute('srcdoc')) || '';
    expect(srcDoc, '本地 HTML 预览 iframe 必须渲染真实网页内容').toContain('R379 本地网页预览正常');
    await expect(page.locator('[data-testid="file-preview-reveal-btn"], [data-testid="artifact-preview-reveal-btn"]').first()).toBeVisible();

    // 2. 切换自动化画布正常打开
    await page.getByTestId('quick-panel-automations').click();
    await expect(page.getByTestId('quick-panel-automations')).toBeVisible();

    // 3. 设置中心「电脑操控」选项卡正常进入
    await page.locator('[data-cgui="settings-btn"]').first().click();
    await page.getByTestId('settings-tab-computer').click();
    await expect(page.getByTestId('settings-tab-computer')).toHaveAttribute('aria-selected', 'true');
    await expect(page.locator('#set-computer')).toBeVisible({ timeout: 8_000 });
  });
});
