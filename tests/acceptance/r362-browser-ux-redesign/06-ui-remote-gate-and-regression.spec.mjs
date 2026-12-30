// r362-browser-ux-redesign Playwright UI 端到端黑盒验收（四）：T22–T24
// 覆盖：B22-UI（首帧认证未决门禁与公网受限 Fail-Closed 零后端请求）、
//       B24-A（浅/暗双主题及窄窗视觉规范巡检：零 Emoji / 零 <12px / 零原生 select / 零旧品牌 / 零 ResizeObserver 告警）、
//       B24-B（既有核心能力零回归：本地直连 1A 标注回填、受管内嵌↔独立窗口互切与画布可视化标注）
import { startTunnelEdgeProxy } from './helpers/harness.mjs';
import {
  allowExpectedConsoleError,
  bootApp,
  closeSettingsModal,
  ensureFrontendBuilt,
  expect,
  openBrowserMoreMenu,
  openSeededSession,
  openSettingsModal,
  openUnifiedBrowserPanel,
  openVisualToolbar,
  registerTeardown,
  scanVisualHygiene,
  seedSession,
  startUiServer,
  test,
  waitForCanvasRendered,
} from './helpers/ui-helpers.mjs';
import { createTargetServer } from './helpers/target-server.mjs';

test('T22 [B22-UI] 首帧认证未决门禁（零提前探测）与公网隧道受限 Fail-Closed（双侧门禁提示、零受限后端请求）', async ({ page }) => {
  ensureFrontendBuilt();
  allowExpectedConsoleError(page, /401|403|LOCAL_ONLY|TUNNEL/i);
  const srv = await startUiServer({ tag: 'ui-t22-remote-gate', enableFakeCloudflared: true });
  registerTeardown(page, () => srv.stop());

  // 1) 认证未决态首帧门禁：延迟 /api/auth-status 响应，验证 auth-pending 占位与零受限后端探测
  let restrictedBeforeAuth = 0;
  const isRestrictedApi = (url) => (
    /\/api\/prefs\/browser(\?|$)/.test(url)
    || /\/api\/web-preview\/dev-servers(\?|$)/.test(url)
    || /\/api\/managed-browser\//.test(url)
  );
  let authReleased = false;
  page.on('request', (req) => {
    if (!authReleased && isRestrictedApi(req.url())) {
      restrictedBeforeAuth += 1;
    }
  });

  let releaseAuthResolve = null;
  const authGate = new Promise((r) => { releaseAuthResolve = r; });
  await page.route('**/api/auth-status', async (route) => {
    await authGate;
    authReleased = true;
    await route.continue();
  });

  await bootApp(page, srv.baseURL, { waitShell: false });
  // 若浏览器面板/设置在认证未决前渲染，则不得发起受限探测
  await page.waitForTimeout(350);
  expect(restrictedBeforeAuth, '认证状态未决前严禁发起浏览器偏好/开发服务探活/受管接口请求').toBe(0);
  releaseAuthResolve();
  await page.unroute('**/api/auth-status');

  // 2) 公网受限态：经公网托管隧道边缘代理访问，浏览器面板与设置中心浏览器页双侧 Fail-Closed 零请求
  const tun = await srv.startTunnelAndLogin('standard', 'r362-ui-remote', 'R362!UiRemote#2026', '203.0.113.62');
  const edge = await startTunnelEdgeProxy(srv.port, tun.hostname, { cfIp: tun.cfIp, cookie: tun.cookie });
  registerTeardown(page, () => edge.close());

  const remoteRestrictedCalls = [];
  page.on('request', (req) => {
    if (isRestrictedApi(req.url())) {
      remoteRestrictedCalls.push(`${req.method()} ${req.url()}`);
    }
  });

  await bootApp(page, edge.baseURL, { skipDismissApi: true });

  // 打开右侧浏览器面板 -> 展示 browser-panel-restricted-gate
  const panel = await openUnifiedBrowserPanel(page);
  await expect(
    panel.locator('[data-testid="browser-panel-restricted-gate"]').first(),
    '公网受限态浏览器面板须展示 [data-testid="browser-panel-restricted-gate"]',
  ).toBeVisible({ timeout: 10_000 });
  await expect(panel).toContainText(/仅限.*本机|本机使用|本机操作/);

  // 打开设置中心「浏览器」页 -> 展示 browser-settings-restricted-gate
  const modal = await openSettingsModal(page, 'browser');
  await expect(
    modal.locator('[data-testid="browser-settings-restricted-gate"]').first(),
    '公网受限态设置中心「浏览器」页须展示 [data-testid="browser-settings-restricted-gate"]',
  ).toBeVisible({ timeout: 10_000 });
  await expect(modal).toContainText(/仅限.*本机|本机操作/);
  await page.waitForTimeout(400);

  expect(
    remoteRestrictedCalls,
    `公网受限态浏览器面板与设置页必须零受限后端请求，实际发出: ${JSON.stringify(remoteRestrictedCalls)}`,
  ).toEqual([]);

  await closeSettingsModal(page);
});

test('T23 [B24-A] 浅色/深色双主题与窄窗下浏览器面板及设置页视觉规范巡检（零 Emoji / 零 <12px / 零 select / 零旧品牌）', async ({ page }) => {
  ensureFrontendBuilt();
  const srv = await startUiServer({ tag: 'ui-t23-visual' });
  registerTeardown(page, () => srv.stop());

  await bootApp(page, srv.baseURL);

  for (const themeMode of ['light', 'dark']) {
    await page.evaluate((mode) => {
      localStorage.setItem('cgui-theme-mode', mode);
      document.documentElement.dataset.theme = mode;
      document.documentElement.classList.toggle('dark', mode === 'dark');
    }, themeMode);
    await page.waitForTimeout(150);

    // 1) 浏览器面板与 ⋯ 菜单视觉巡检
    await page.setViewportSize({ width: 1440, height: 900 });
    const panel = await openUnifiedBrowserPanel(page);
    const panelAudit = await scanVisualHygiene(page, '[data-testid="managed-browser-panel"]');
    expect(panelAudit.found).toBe(true);
    expect(panelAudit.emojis, `${themeMode} 主题浏览器面板严禁含 UI Emoji`).toEqual([]);
    expect(panelAudit.sub12, `${themeMode} 主题浏览器面板严禁含 <12px 费眼微字`).toEqual([]);
    expect(panelAudit.selects, `${themeMode} 主题浏览器面板严禁含原生 <select>`).toBe(0);
    expect(panelAudit.oldBrands, `${themeMode} 主题浏览器面板严禁硬编码旧品牌名`).toEqual([]);

    await openBrowserMoreMenu(page, panel);
    const menuAudit = await scanVisualHygiene(page, '[data-testid="browser-more-menu"]');
    expect(menuAudit.emojis, `${themeMode} 主题 ⋯ 菜单严禁含 UI Emoji`).toEqual([]);
    expect(menuAudit.sub12, `${themeMode} 主题 ⋯ 菜单严禁含 <12px 微字`).toEqual([]);
    await page.keyboard.press('Escape');

    // 2) 窄窗 960×768 布局检查（含触发 ResizeObserver，由夹具断言零 ResizeObserver loop）
    await page.setViewportSize({ width: 960, height: 768 });
    await page.waitForTimeout(200);
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(overflow, `${themeMode} 主题窄窗 960×768 不得横向溢出`).toBeLessThanOrEqual(2);

    // 3) 设置中心「浏览器」页 5 卡片视觉巡检
    await page.setViewportSize({ width: 1440, height: 900 });
    await openSettingsModal(page, 'browser');
    const setAudit = await scanVisualHygiene(page, '[data-testid="settings-modal-panel"]');
    expect(setAudit.found).toBe(true);
    expect(setAudit.emojis, `${themeMode} 主题设置「浏览器」页严禁含 UI Emoji`).toEqual([]);
    expect(setAudit.sub12, `${themeMode} 主题设置「浏览器」页严禁含 <12px 费眼微字`).toEqual([]);
    expect(setAudit.selects, `${themeMode} 主题设置「浏览器」页严禁含原生 <select>`).toBe(0);
    expect(setAudit.oldBrands, `${themeMode} 主题设置「浏览器」页严禁硬编码旧品牌名`).toEqual([]);
    await closeSettingsModal(page);
  }
});

test('T24 [B24-B] 既有核心能力零回归：本地直连隔离预览与标注回填、受管内嵌画布↔独立窗口互切与画布可视化标注', async ({ page }) => {
  ensureFrontendBuilt();
  const srv = await startUiServer({ tag: 'ui-t24-regression' });
  registerTeardown(page, () => srv.stop());
  const target = await createTargetServer({ tag: 'regress' });
  registerTeardown(page, () => target.close());

  const seeded = await seedSession(srv, 'R362_T24_REGRESSION');
  await bootApp(page, srv.baseURL, {
    seedStorage: { 'cgui-panel-widths': JSON.stringify({ browser: 560 }) },
  });

  let chatPostCount = 0;
  page.on('request', (req) => {
    if (req.method() === 'POST' && /\/api\/chat(\b|\/)/.test(req.url())) chatPostCount += 1;
  });

  const chatBox = await openSeededSession(page, seeded.title, seeded.wsName);
  const panel = await openUnifiedBrowserPanel(page);
  const addr = panel.locator('[data-testid="browser-address-input"]').first();

  // 1) 本地直连隔离预览 + 可视化标注回填输入框上下文（遵循 r347 公开工具条/气泡/芯片契约，绝不自动发送）
  await addr.fill(`${target.baseURL}/page-a`);
  await addr.press('Enter');
  await expect(panel).toHaveAttribute('data-browser-engine', 'local-direct', { timeout: 15_000 });
  const frame = panel.frameLocator('iframe').first();
  await expect(frame.locator('#btn-a')).toBeVisible({ timeout: 12_000 });

  const directToolbar = await openVisualToolbar(panel);
  await directToolbar.locator('[data-testid="visual-anno-tool-select"]').first().click();
  await frame.locator('#btn-a').click();

  const bubble = page.locator('[data-testid="visual-anno-bubble"]').first();
  await expect(bubble, '本地直连激活选元素工具点击元素须弹出 [data-testid="visual-anno-bubble"]').toBeVisible({ timeout: 8_000 });
  await bubble.locator('[data-testid="visual-anno-bubble-input"]').first().fill('R362_LOCAL_REGRESSION_OK');
  await bubble.locator('[data-testid="visual-anno-bubble-confirm"]').first().click();
  await expect(bubble, '提交批注后就地批注气泡须关闭').toBeHidden({ timeout: 6_000 });

  const elementChips = page.locator('[data-testid="composer-context-chip"][data-chip-kind="element"]');
  await expect(elementChips, '提交本地直连元素标注须在输入框上下文轨生成 1 张 element 芯片').toHaveCount(1, { timeout: 8_000 });
  await elementChips.first().click();
  const chipPop = page.locator('[data-testid="composer-chip-popover"]').first();
  await expect(chipPop, '点击回填芯片须展示上下文浮层').toBeVisible({ timeout: 6_000 });
  await expect(chipPop.locator('[data-testid="composer-chip-note-input"]').first(), '回填芯片须完整保留提交的批注文本').toHaveValue('R362_LOCAL_REGRESSION_OK');
  await page.keyboard.press('Escape');
  await expect(chipPop).toBeHidden({ timeout: 5_000 });

  await expect(chatBox, '芯片化回填严禁向输入框文本区塞入机器代码').toHaveValue('');
  expect(chatPostCount, '标注回填严禁自动触发 POST /api/chat').toBe(0);

  await directToolbar.locator('[data-testid="visual-anno-close-btn"]').first().click();
  await expect(directToolbar).toBeHidden({ timeout: 5_000 });

  // 2) 受管内嵌画布 -> 经 ⋯ 菜单切出独立窗口 -> 收回内嵌画布恢复实时帧
  await addr.fill(`${target.appLocalhostURL}/interactive`);
  await addr.press('Enter');
  await expect(panel).toHaveAttribute('data-browser-engine', 'managed-canvas', { timeout: 25_000 });
  const canvas = await waitForCanvasRendered(page, panel, 25_000);

  const menuPop = await openBrowserMoreMenu(page, panel);
  const popoutBtn = menuPop.locator('[data-testid="mb-popout-window-btn"]').first();
  await expect(popoutBtn, '内嵌运行态 ⋯ 菜单须提供 mb-popout-window-btn').toBeVisible({ timeout: 8_000 });
  await popoutBtn.click();

  await expect.poll(
    async () => (await srv.api('GET', '/api/managed-browser/status')).json?.instance?.mode,
    { timeout: 20_000, message: '切出独立窗口后状态须为 window' },
  ).toBe('window');

  let embedBtn = panel.locator('[data-testid="mb-embed-canvas-btn"]').first();
  if (!(await embedBtn.isVisible().catch(() => false))) {
    const menuEmb = await openBrowserMoreMenu(page, panel);
    embedBtn = menuEmb.locator('[data-testid="mb-embed-canvas-btn"]').first();
  }
  await expect(embedBtn, '独立窗口态须提供收回内嵌画布按钮 mb-embed-canvas-btn').toBeVisible({ timeout: 12_000 });
  await embedBtn.click();

  await waitForCanvasRendered(page, panel, 25_000);
  expect((await srv.api('GET', '/api/managed-browser/status')).json?.instance?.mode).toBe('embedded');

  // 3) 受管画布可视化标注（遵循 r347 公开工具条/选元素/气泡/芯片契约）
  const chipsBeforeCanvas = await elementChips.count();
  const canvasToolbar = await openVisualToolbar(panel);
  await canvasToolbar.locator('[data-testid="visual-anno-tool-select"]').first().click();

  const box = await canvas.boundingBox();
  expect(box && box.width >= 200 && box.height >= 200).toBe(true);
  await page.mouse.click(box.x + 100, box.y + 56);

  await expect(bubble, '受管画布激活选元素工具点击按钮须弹出 [data-testid="visual-anno-bubble"]').toBeVisible({ timeout: 8_000 });
  await bubble.locator('[data-testid="visual-anno-bubble-input"]').first().fill('R362_CANVAS_REGRESSION_OK');
  await bubble.locator('[data-testid="visual-anno-bubble-confirm"]').first().click();
  await expect(bubble).toBeHidden({ timeout: 6_000 });

  await expect(panel.locator('[data-testid="visual-anno-item-box"]').first(), '受管画布标注后须渲染高亮元素框').toBeVisible({ timeout: 8_000 });
  await expect(elementChips, '受管画布提交标注须新增 1 张 element 上下文芯片').toHaveCount(chipsBeforeCanvas + 1, { timeout: 8_000 });
  expect(chatPostCount, '受管画布标注提交同样严禁自动触发 POST /api/chat').toBe(0);
});
