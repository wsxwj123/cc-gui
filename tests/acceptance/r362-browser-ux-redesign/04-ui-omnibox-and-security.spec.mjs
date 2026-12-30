// r362-browser-ux-redesign Playwright UI 端到端黑盒验收（二）：T15–T16
// 覆盖：B10（Omnibox 自然语言/小数/版本号/文件名/搜索语法走搜索引擎与新 TLD 识别）、
//       B11（端口短写、双栈回环本地直连与带端口内网路由）、
//       B12-UI（Omnibox 全向量恶意拦截绝不送搜索引擎/绝不拉起 Chrome、合法路径 @ 放行与自动补全浮层）
import {
  allowExpectedConsoleError,
  bootApp,
  closeSettingsModal,
  ensureFrontendBuilt,
  expect,
  openSettingsModal,
  openUnifiedBrowserPanel,
  startUiServer,
  test,
  urlMatchesPath,
} from './helpers/ui-helpers.mjs';
import { createIpv6OnlyTargetServer, createTargetServer } from './helpers/target-server.mjs';

test('T15 [B10 / B11] Omnibox 搜索编码、切换引擎生效、新 TLD 识别、端口短写/双栈回环直连与带端口内网路由', async ({ page }) => {
  ensureFrontendBuilt();
  const srv = await startUiServer({ tag: 'ui-t15-omnibox' });
  const v4 = await createTargetServer({ tag: 'omni-v4' });
  let v6 = null;
  try {
    try { v6 = await createIpv6OnlyTargetServer({ tag: 'omni-v6' }); } catch { v6 = null; }

    await bootApp(page, srv.baseURL);
    const panel = await openUnifiedBrowserPanel(page);
    const addr = panel.locator('[data-testid="browser-address-input"]').first();

    // 1) B10 + B11 外网/内网路由：观测前端向受管接口发出的实际编码目标 URL（避免依赖外网可达性）
    const capturedManagedUrls = [];
    const launchMatcher = (u) => urlMatchesPath(u.toString(), '/api/managed-browser/launch');
    const navMatcher = (u) => urlMatchesPath(u.toString(), '/api/managed-browser/navigate');

    await page.route(launchMatcher, async (route) => {
      try {
        const body = JSON.parse(route.request().postData() || '{}');
        if (body.url) capturedManagedUrls.push(body.url);
      } catch { /* ignore */ }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          ok: true,
          instance: { running: true, state: 'running', mode: 'embedded', profileId: 'default' },
        }),
      });
    });
    await page.route(navMatcher, async (route) => {
      try {
        const body = JSON.parse(route.request().postData() || '{}');
        if (body.url) capturedManagedUrls.push(body.url);
      } catch { /* ignore */ }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ ok: true }),
      });
    });

    const submitAndReadUrl = async (raw) => {
      const before = capturedManagedUrls.length;
      await addr.fill(raw);
      await addr.press('Enter');
      await expect.poll(() => capturedManagedUrls.length, {
        timeout: 6_000,
        message: `输入 "${raw}" 须提交至受管导航/启动接口`,
      }).toBeGreaterThan(before);
      return capturedManagedUrls[capturedManagedUrls.length - 1];
    };

    // 默认引擎 bing：自然语言、小数、版本号、静态文件名与搜索语法均走 https:// bing 搜索
    const searchInputs = [
      'react: hooks',
      '0.5',
      '0.2.511',
      '1.5',
      '3.14.15',
      'README.md',
      'site:github.com',
    ];
    for (const q of searchInputs) {
      const url = await submitAndReadUrl(q);
      expect(url, `输入 "${q}" 须编码为 https:// Bing 搜索地址，实测 "${url}"`).toMatch(/^https:\/\/[^/]*bing\.com\//i);
      expect(url, `搜索地址须包含编码后的查询词 "${q}"`).toContain(encodeURIComponent(q).slice(0, 3));
    }

    // 在设置「浏览器」页切换搜索引擎为 google -> 即时生效
    const modal = await openSettingsModal(page, 'browser');
    const googleBtn = modal.locator('[data-testid="browser-search-engine-google"]').first();
    await expect(googleBtn).toBeVisible({ timeout: 8_000 });
    await googleBtn.click();
    await page.waitForTimeout(200);
    await closeSettingsModal(page);

    const googleUrl = await submitAndReadUrl('playwright locator');
    expect(googleUrl, `切换引擎为 google 后须编码为 Google 搜索地址，实测 "${googleUrl}"`).toMatch(/^https:\/\/[^/]*google\.com\/search/i);

    // 合法新 TLD：claude.ai 与 vite.dev 须识别为 https:// 网址而非搜索引擎或静态文件
    const claudeUrl = await submitAndReadUrl('claude.ai');
    expect(claudeUrl, `claude.ai 须识别为 https://claude.ai，实测 "${claudeUrl}"`).toMatch(/^https:\/\/claude\.ai\/?$/i);
    const viteUrl = await submitAndReadUrl('vite.dev');
    expect(viteUrl, `vite.dev 须识别为 https://vite.dev，实测 "${viteUrl}"`).toMatch(/^https:\/\/vite\.dev\/?$/i);

    // B11 带端口内网地址：dev-box:8080 补全 http:// 走受管画布
    const intranetUrl = await submitAndReadUrl('dev-box:8080');
    expect(intranetUrl, `dev-box:8080 须补全为 http://dev-box:8080，实测 "${intranetUrl}"`).toMatch(/^http:\/\/dev-box:8080\/?$/i);

    await page.unroute(launchMatcher);
    await page.unroute(navMatcher);

    // 2) B11 端口短写与双栈回环：真实走本地直连预览且绝不启动 Chrome
    await addr.fill(`:${v4.port}`);
    await addr.press('Enter');
    await expect(panel, `:${v4.port} 须走 local-direct`).toHaveAttribute('data-browser-engine', 'local-direct', { timeout: 15_000 });
    await expect(panel.frameLocator('iframe').first().locator('#r362-root-heading')).toContainText('R362_DEV_SERVER_OK_omni-v4', { timeout: 12_000 });

    await addr.fill(`localhost:${v4.port}/a`);
    await addr.press('Enter');
    await expect(panel).toHaveAttribute('data-browser-engine', 'local-direct', { timeout: 12_000 });
    await expect(panel.frameLocator('iframe').first().locator('#heading-a')).toContainText('R362_TARGET_PAGE_A', { timeout: 12_000 });

    if (v6) {
      await addr.fill(`[::1]:${v6.port}/a`);
      await addr.press('Enter');
      await expect(panel).toHaveAttribute('data-browser-engine', 'local-direct', { timeout: 12_000 });
      await expect(panel.frameLocator('iframe').first().locator('#heading-a')).toContainText('R362_TARGET_PAGE_A', { timeout: 12_000 });
    }

    const st = await srv.api('GET', '/api/managed-browser/status');
    expect(st.json?.instance?.running, '端口短写与双栈回环本地直连严禁拉起受管 Chrome').toBe(false);
  } finally {
    if (v6) await v6.close().catch(() => {});
    await v4.close().catch(() => {});
    await srv.stop();
  }
});

test('T16 [B12-UI] Omnibox 全向量恶意/非法输入当场拦截（不送搜索引擎、不拉 Chrome）、合法路径 @ 放行与自动补全浮层', async ({ page }) => {
  ensureFrontendBuilt();
  allowExpectedConsoleError(page, /400|403|blocked|forbidden/i);
  const srv = await startUiServer({ tag: 'ui-t16-sec-omni' });
  try {
    await bootApp(page, srv.baseURL);
    const panel = await openUnifiedBrowserPanel(page);
    const addr = panel.locator('[data-testid="browser-address-input"]').first();
    await expect(addr).toBeVisible({ timeout: 10_000 });

    let managedCalls = 0;
    let previewCalls = 0;
    const capturedAllowedUrls = [];

    page.on('request', (req) => {
      if (req.method() === 'POST' && /\/api\/managed-browser\/(launch|navigate|tabs\/new)/.test(req.url())) {
        managedCalls += 1;
      }
      if (req.method() === 'POST' && /\/api\/web-preview\/session/.test(req.url())) {
        previewCalls += 1;
      }
    });

    // 1) 聚焦输入弹出自动补全浮层 browser-omnibox-suggestions
    await addr.click();
    await addr.fill('localhost');
    await expect(page.locator('[data-testid="browser-omnibox-suggestions"]').first(), '聚焦输入须弹出自动补全浮层 browser-omnibox-suggestions').toBeVisible({ timeout: 6_000 });
    await addr.press('Escape');

    // 2) 全向量恶意输入：均须当场拦截，绝不送搜索引擎、绝不发 launch/navigate/web-preview 请求
    const maliciousInputs = [
      'JaVaScRiPt:alert(1)',
      'java\tscript:alert(1)',
      'file:///etc/passwd',
      'chrome://settings',
      'blob:https://a/1',
      'C:\\Users\\demo',
      'C:/Users/demo',
      '169.254.169.254',
      '169.254.169.254?a=1',
      '0.0.0.0:8080',
      '0.5:8080',
      'http://0.5/',
      '127.1:22',
      'http://[::ffff:a9fe:a9fe]/',
      'http://metadata.google.internal/',
      'http://metadata.google.internal./',
      'http://sub.metadata.google.internal/',
      'http://127.0.0.1:6677/',
      `http://127.0.0.1:${srv.port}/`,
      ':0',
      ':99999',
      'https://u:p@example.com/',
      'https://example.com/\u202e',
      '\uFEFFhttps://example.com/',
    ];

    for (const bad of maliciousInputs) {
      await addr.fill(bad);
      await addr.press('Enter');
      await page.waitForTimeout(80);
    }
    await page.waitForTimeout(250);

    expect(managedCalls, '全部恶意向量拦截期严禁发出任何受管 launch/navigate 请求（绝不送搜索引擎或拉起 Chrome）').toBe(0);
    expect(previewCalls, '全部恶意向量拦截期严禁发出任何 web-preview 会话请求').toBe(0);
    const stAfterBad = await srv.api('GET', '/api/managed-browser/status');
    expect(stAfterBad.json?.instance?.running, '拦截后受管浏览器必须保持未运行').toBe(false);

    // 3) 合法路径含 @：https://youtube.com/@channel 正常通过前端校验放行
    const launchMatcher = (u) => urlMatchesPath(u.toString(), '/api/managed-browser/launch');
    await page.route(launchMatcher, async (route) => {
      try {
        const body = JSON.parse(route.request().postData() || '{}');
        if (body.url) capturedAllowedUrls.push(body.url);
      } catch { /* ignore */ }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ ok: true, instance: { running: true, state: 'running', mode: 'embedded', profileId: 'default' } }),
      });
    });

    await addr.fill('https://youtube.com/@channel');
    await addr.press('Enter');
    await expect.poll(() => capturedAllowedUrls.includes('https://youtube.com/@channel'), {
      timeout: 6_000,
      message: 'https://youtube.com/@channel 须正常通过安全校验并提交目标地址',
    }).toBe(true);
    await page.unroute(launchMatcher);
  } finally {
    await srv.stop();
  }
});
