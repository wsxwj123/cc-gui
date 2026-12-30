// r362-browser-ux-redesign Playwright UI 端到端黑盒验收（一）：T09–T14
// 覆盖：B01/B02（极简单行顶栏与 3 档窄宽折叠）、B03/B04（溢出菜单与直达设置）、
//       B05-UI/B06（双栈存活探活与本地自定义主页）、B07（受管主页按需静默拉起与外部链接竞态）、
//       B08/B09（零 about:blank 与起始页覆层闭环）、B13（缺核与启动失败紧凑修复入口）
import {
  allowExpectedConsoleError,
  bootApp,
  closeSettingsModal,
  closeUnifiedBrowserPanel,
  ensureFrontendBuilt,
  expect,
  openBrowserMoreMenu,
  openUnifiedBrowserPanel,
  registerTeardown,
  startUiServer,
  test,
  urlMatchesPath,
  waitForCanvasRendered,
} from './helpers/ui-helpers.mjs';
import { createIpv6OnlyTargetServer, createTargetServer } from './helpers/target-server.mjs';

async function measureTopbarMetrics(panel) {
  return panel.evaluate((root) => {
    const addr = root.querySelector('[data-testid="browser-address-input"]');
    const moreBtn = root.querySelector('[data-testid="browser-more-menu-btn"]');
    if (!addr || !moreBtn) return null;
    // 向上找到同时包含地址栏与溢出菜单按钮的最小顶栏容器
    let bar = addr.parentElement;
    while (bar && bar !== root && !bar.contains(moreBtn)) {
      bar = bar.parentElement;
    }
    if (!bar) return null;
    const barRect = bar.getBoundingClientRect();
    const addrRect = addr.getBoundingClientRect();
    const moreRect = moreBtn.getBoundingClientRect();
    const visibleButtons = [...bar.querySelectorAll('button')].filter((b) => {
      const r = b.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    });
    const tops = visibleButtons.map((b) => b.getBoundingClientRect().top);
    const maxTopDelta = tops.length > 1 ? Math.max(...tops) - Math.min(...tops) : 0;
    return {
      panelWidth: root.getBoundingClientRect().width,
      barHeight: barRect.height,
      addrWidth: addrRect.width,
      moreTop: moreRect.top,
      addrTop: addrRect.top,
      maxTopDelta,
      overflowX: document.documentElement.scrollWidth - window.innerWidth,
    };
  });
}

async function setPanelWidthByDragOrStorage(page, panel, targetWidth) {
  await page.evaluate((w) => {
    const cur = JSON.parse(localStorage.getItem('cgui-panel-widths') || '{}');
    cur.browser = w;
    localStorage.setItem('cgui-panel-widths', JSON.stringify(cur));
  }, targetWidth);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(
    page.locator('[data-cgui="panel-dock"], [data-testid="sidebar-quick-panels"], [data-testid="collapsed-tools-btn"], [data-testid="managed-browser-panel"]').first(),
    '刷新后主应用壳层或右侧浏览器面板须完成挂载',
  ).toBeVisible({ timeout: 25_000 });
  await page.waitForTimeout(200);
  await openUnifiedBrowserPanel(page);
  await page.waitForTimeout(220);

  // 若拖拽分割手柄存在且宽度仍有偏差，微调至目标宽度附近
  const curW = (await panel.boundingBox())?.width || 0;
  if (Math.abs(curW - targetWidth) > 25) {
    const shell = page.locator('[data-testid="right-panel-shell"]').first();
    const box = await shell.boundingBox().catch(() => null);
    if (box) {
      const handleX = box.x + 2;
      const handleY = box.y + Math.min(200, box.height / 2);
      const deltaX = curW - targetWidth; // 向右拖变窄，向左拖变宽
      await page.mouse.move(handleX, handleY);
      await page.mouse.down();
      await page.mouse.move(handleX + deltaX, handleY, { steps: 10 });
      await page.mouse.up();
      await page.waitForTimeout(220);
    }
  }
  return (await panel.boundingBox())?.width || 0;
}

test('T09 [B01 / B02] 单行极简顶栏、清爽起始页（零臃肿科普与底栏验签卡）与窄宽 3 档渐进折叠（地址栏宽恒 >= 140px）', async ({ page }) => {
  ensureFrontendBuilt();
  const srv = await startUiServer({ tag: 'ui-t09-shell-narrow' });
  registerTeardown(page, () => srv.stop());

  await page.setViewportSize({ width: 1440, height: 900 });
  await bootApp(page, srv.baseURL, {
    seedStorage: { 'cgui-panel-widths': JSON.stringify({ browser: 480 }) },
  });
  const panel = await openUnifiedBrowserPanel(page);

  // 1) B01：首次打开呈严格单行顶栏（高 <= 48px）与清爽起始页，彻底移除旧臃肿元素
  const mWide = await measureTopbarMetrics(panel);
  expect(mWide, '须能定位到浏览器面板顶栏与地址栏').toBeTruthy();
  expect(mWide.barHeight, `顶栏高度须 <= 48px，实测 ${mWide.barHeight}px`).toBeLessThanOrEqual(48.5);
  expect(mWide.maxTopDelta, `顶栏所有可见按钮须严格单行不换行，实测 top 差 ${mWide.maxTopDelta}px`).toBeLessThanOrEqual(10);
  expect(mWide.addrWidth, `宽屏地址栏宽须 >= 140px，实测 ${mWide.addrWidth}px`).toBeGreaterThanOrEqual(140);

  await expect(panel.locator('[data-testid="browser-start-guide"]').first(), '首次打开须呈清爽起始页 browser-start-guide').toBeVisible({ timeout: 10_000 });
  await expect(panel.locator('[data-testid="browser-address-input"]').first()).toBeVisible();
  await expect(panel.locator('[data-testid="browser-home-btn"]').first()).toBeVisible();
  await expect(panel.locator('[data-testid="browser-annotation-toggle"]').first()).toBeVisible();
  await expect(panel.locator('[data-testid="browser-more-menu-btn"]').first()).toBeVisible();
  await expect(panel.getByRole('button', { name: '后退' }).first()).toBeVisible();
  await expect(panel.getByRole('button', { name: '前进' }).first()).toBeVisible();

  const panelText = await panel.innerText();
  expect(panelText, '正文严禁残留「智能双引擎浏览器」长段技术科普卡片').not.toContain('智能双引擎浏览器');
  await expect(panel.getByRole('tab', { name: /接管已登录浏览器/ }), '严禁残留顶部双 Tab').toHaveCount(0);
  await expect(panel.getByRole('button', { name: /^前往$/ }), '严禁残留顶栏常驻「前往」按钮').toHaveCount(0);
  await expect(panel.getByRole('button', { name: /启动内嵌画布/ }), '严禁残留底部手动「启动内嵌画布」按钮').toHaveCount(0);
  await expect(panel.locator('[data-testid="browser-viewport-desktop"]'), '未展开溢出菜单时 4 档视口不得常驻占整行').toHaveCount(0);

  // 先在宽屏下选非自适应视口（手机 375），验证中窄折叠时隐藏地址栏内视口徽章
  const wideMenu = await openBrowserMoreMenu(page, panel);
  await wideMenu.locator('[data-testid="browser-viewport-mobile"]').first().click();
  await expect(panel.locator('[data-testid="browser-viewport-badge"]').first(), '宽屏选手机视口须展示地址栏内视口徽章').toBeVisible({ timeout: 6_000 });

  // 2) B02 中窄档（320–379px，目标 350px）：折「点选/标注」入 ⋯ 顶部并隐藏视口徽章
  const midW = await setPanelWidthByDragOrStorage(page, panel, 350);
  expect(midW, `中窄实测面板宽须落于 320..379px，实测 ${midW}px`).toBeGreaterThanOrEqual(320);
  expect(midW, `中窄实测面板宽须落于 320..379px，实测 ${midW}px`).toBeLessThanOrEqual(379);

  const mMid = await measureTopbarMetrics(panel);
  expect(mMid.barHeight, `中窄顶栏高须 <= 48px，实测 ${mMid.barHeight}px`).toBeLessThanOrEqual(48.5);
  expect(mMid.maxTopDelta, '中窄顶栏严禁换行').toBeLessThanOrEqual(10);
  expect(mMid.overflowX, '中窄全页无横向溢出').toBeLessThanOrEqual(2);
  expect(mMid.addrWidth, `中窄地址栏可见宽须 >= 140px，实测 ${mMid.addrWidth}px`).toBeGreaterThanOrEqual(140);
  await expect(panel.locator('[data-testid="browser-viewport-badge"]'), '中窄档须隐藏地址栏内视口徽章').toHaveCount(0);
  await expect(panel.locator('[data-testid="browser-annotation-toggle"]'), '中窄档「点选/标注」须从顶栏折入溢出菜单').toHaveCount(0);

  const midMenu = await openBrowserMoreMenu(page, panel);
  await expect(midMenu.locator('[data-testid="browser-annotation-toggle"]').first(), '中窄档 ⋯ 菜单内须保留原 browser-annotation-toggle 锚点').toBeVisible({ timeout: 6_000 });
  // 中窄档切选非自适应视口（手机 375）后，地址栏内视口徽章仍须保持隐藏
  await midMenu.locator('[data-testid="browser-viewport-mobile"]').first().click();
  if (await midMenu.isVisible().catch(() => false)) await page.keyboard.press('Escape');
  await expect(panel.locator('[data-testid="browser-viewport-badge"]'), '中窄档切非自适应视口仍须隐藏地址栏内视口徽章').toHaveCount(0);

  // 3) B02 极窄档（<320px，目标 270px）：再折「前进」「主页」入 ⋯ 顶部，点击后自动关菜单
  const ultraW = await setPanelWidthByDragOrStorage(page, panel, 270);
  expect(ultraW, `极窄实测面板宽须 < 320px，实测 ${ultraW}px`).toBeLessThan(320);

  const mUltra = await measureTopbarMetrics(panel);
  expect(mUltra.barHeight, `极窄顶栏高须 <= 48px，实测 ${mUltra.barHeight}px`).toBeLessThanOrEqual(48.5);
  expect(mUltra.maxTopDelta, '极窄顶栏严禁换行').toBeLessThanOrEqual(10);
  expect(mUltra.overflowX, '极窄全页无横向溢出').toBeLessThanOrEqual(2);
  expect(mUltra.addrWidth, `极窄地址栏可见宽恒 >= 140px，实测 ${mUltra.addrWidth}px`).toBeGreaterThanOrEqual(140);
  await expect(panel.locator('[data-testid="browser-home-btn"]'), '极窄档「主页」须折入 ⋯ 菜单').toHaveCount(0);
  await expect(panel.locator('button[aria-label="前进"]'), '极窄档「前进」须折入 ⋯ 菜单').toHaveCount(0);

  const ultraMenu = await openBrowserMoreMenu(page, panel);
  const foldedHome = ultraMenu.locator('[data-testid="browser-home-btn"]').first();
  await expect(foldedHome, '极窄档 ⋯ 菜单顶部须提供 browser-home-btn').toBeVisible({ timeout: 6_000 });
  await expect(ultraMenu.locator('button[aria-label="前进"], [role="menuitem"]:has-text("前进")').first(), '极窄档 ⋯ 菜单顶部须提供「前进」').toBeVisible();
  await foldedHome.click();
  await expect(ultraMenu, '点击 ⋯ 菜单内折叠项后须自动关闭菜单').toBeHidden({ timeout: 6_000 });
});

test('T10 [B03 / B04] ⋯ 溢出菜单视口预设/徽章复位、后台受管切换入口与一键直达设置中心浏览器/接管区块', async ({ page }) => {
  ensureFrontendBuilt();
  const srv = await startUiServer({ tag: 'ui-t10-menu-settings' });
  registerTeardown(page, () => srv.stop());
  const target = await createTargetServer({ tag: 'menu-nav' });
  registerTeardown(page, () => target.close());

  await bootApp(page, srv.baseURL, {
    seedStorage: { 'cgui-panel-widths': JSON.stringify({ browser: 520 }) },
  });
  const panel = await openUnifiedBrowserPanel(page);

  // 1) B03 宽屏视口切换与地址栏徽章点击复位
  const menu1 = await openBrowserMoreMenu(page, panel);
  for (const id of ['browser-viewport-auto', 'browser-viewport-desktop', 'browser-viewport-tablet', 'browser-viewport-mobile']) {
    await expect(menu1.locator(`[data-testid="${id}"]`).first(), `⋯ 菜单须收纳 ${id}`).toBeVisible();
  }
  await menu1.locator('[data-testid="browser-viewport-mobile"]').first().click();
  await expect(menu1).toBeHidden({ timeout: 5_000 });

  const badge = panel.locator('[data-testid="browser-viewport-badge"]').first();
  await expect(badge, '选手机 375 后宽屏地址栏右侧须展示视口徽章').toBeVisible({ timeout: 6_000 });
  await expect(badge).toContainText(/375|手机/);
  await badge.click();
  await expect(badge, '点击视口徽章须立即复位自适应并隐藏').toBeHidden({ timeout: 6_000 });

  // 2) B04 低频配置直达设置中心「浏览器」页与「接管已登录浏览器」区块
  const menu2 = await openBrowserMoreMenu(page, panel);
  const openSetBtn = menu2.locator('[data-testid="browser-open-settings-btn"]').first();
  await expect(openSetBtn, '⋯ 菜单须提供 browser-open-settings-btn').toBeVisible();
  await openSetBtn.click();

  const modal = page.locator('[data-testid="settings-modal-panel"]').first();
  await expect(modal, '点击「浏览器设置…」须打开居中悬浮设置中心').toBeVisible({ timeout: 10_000 });
  const browserTab = modal.locator('[data-testid="settings-tab-browser"]').first();
  await expect(browserTab).toBeVisible();
  await expect(modal.locator('#set-browser-homepage').first()).toBeVisible({ timeout: 8_000 });
  await closeSettingsModal(page);

  const menu3 = await openBrowserMoreMenu(page, panel);
  const takeoverJump = menu3.locator('button, [role="menuitem"]').filter({ hasText: /接管已登录浏览器/ }).first();
  await expect(takeoverJump, '⋯ 菜单须提供「接管已登录浏览器…」直达入口').toBeVisible();
  await takeoverJump.click();
  await expect(modal).toBeVisible({ timeout: 10_000 });
  await expect(modal.locator('#set-browser-ai-takeover').first(), '点击「接管已登录浏览器…」须直达 #set-browser-ai-takeover').toBeVisible({ timeout: 8_000 });
  await closeSettingsModal(page);

  // 3) B03 后台受管运行态切至本地直连页面后，⋯ 菜单展示「切回后台浏览器网页」与「关闭后台浏览器进程」
  const addrInput = panel.locator('[data-testid="browser-address-input"]').first();
  await addrInput.fill(`${target.appLocalhostURL}/page-a`);
  await addrInput.press('Enter');
  await waitForCanvasRendered(page, panel, 25_000);

  await addrInput.fill(`${target.baseURL}/page-a`);
  await addrInput.press('Enter');
  await expect(panel).toHaveAttribute('data-browser-engine', 'local-direct', { timeout: 15_000 });

  const menu4 = await openBrowserMoreMenu(page, panel);
  await expect(menu4.locator('button, [role="menuitem"]').filter({ hasText: /切回后台浏览器网页/ }).first(), '本地直连且后台有受管进程时须提供「切回后台浏览器网页」').toBeVisible({ timeout: 8_000 });
  await expect(menu4.locator('button, [role="menuitem"]').filter({ hasText: /关闭后台浏览器进程/ }).first(), '本地直连且后台有受管进程时须提供「关闭后台浏览器进程」').toBeVisible({ timeout: 8_000 });
});

test('T11 [B05-UI / B06] 起始页双栈活跃服务点击零 Chrome 秒开、自定义本地主页重开自动打开与主页按钮直达', async ({ page }) => {
  ensureFrontendBuilt();
  const srv = await startUiServer({ tag: 'ui-t11-dev-home' });
  registerTeardown(page, () => srv.stop());
  const v4 = await createTargetServer({ tag: 'ui-v4' });
  registerTeardown(page, () => v4.close());
  let v6 = null;
  try { v6 = await createIpv6OnlyTargetServer({ tag: 'ui-v6' }); } catch { v6 = null; }
  if (v6) registerTeardown(page, () => v6.close());

  // 1) B05-UI：配置双栈监听端口到 quickPorts -> 起始页 browser-running-dev-servers 呈现并点击零 Chrome 打开
  const ports = [{ label: 'LiveV4App', port: v4.port }];
  if (v6) ports.push({ label: 'LiveV6App', port: v6.port });
  const putQp = await srv.api('PUT', '/api/prefs/browser', { quickPorts: ports });
  expect(putQp.status).toBe(200);

  await bootApp(page, srv.baseURL);
  const panel = await openUnifiedBrowserPanel(page);
  const runningSec = panel.locator('[data-testid="browser-running-dev-servers"]').first();
  await expect(runningSec, '存在存活开发服务时起始页须展示 browser-running-dev-servers').toBeVisible({ timeout: 12_000 });
  await expect(runningSec).toContainText('LiveV4App');
  if (v6) await expect(runningSec).toContainText('LiveV6App');

  await runningSec.locator('button').filter({ hasText: 'LiveV4App' }).first().click();
  await expect(panel).toHaveAttribute('data-browser-engine', 'local-direct', { timeout: 15_000 });
  await expect(panel.frameLocator('iframe').first().locator('#r362-root-heading')).toContainText('R362_DEV_SERVER_OK_ui-v4', { timeout: 12_000 });
  const stAfterClick = await srv.api('GET', '/api/managed-browser/status');
  expect(stAfterClick.json?.instance?.running, '点击起始页活跃本地服务严禁拉起 Chrome').toBe(false);

  // 2) B06：设置自定义本地主页 /home -> 关面板再重开自动加载 /home（零 about:blank）-> 导航 /other 点主页直达 /home
  const putHome = await srv.api('PUT', '/api/prefs/browser', {
    homepageMode: 'custom-url',
    customHomepageUrl: `${v4.baseURL}/home`,
  });
  expect(putHome.status).toBe(200);

  await closeUnifiedBrowserPanel(page);
  const panelReopen = await openUnifiedBrowserPanel(page);
  await expect(panelReopen).toHaveAttribute('data-browser-engine', 'local-direct', { timeout: 15_000 });
  await expect(panelReopen.frameLocator('iframe').first().locator('#r362-home-heading'), '重开面板须自动加载自定义本地主页 /home').toContainText('R362_CUSTOM_HOME_READY', { timeout: 15_000 });
  const addr = panelReopen.locator('[data-testid="browser-address-input"]').first();
  expect(await addr.inputValue()).not.toContain('about:blank');

  // 导航至 /other，再点击顶栏主页按钮直接返回 /home
  await addr.fill(`${v4.baseURL}/other`);
  await addr.press('Enter');
  await expect(panelReopen.frameLocator('iframe').first().locator('#r362-other-heading')).toContainText('R362_OTHER_PAGE_READY', { timeout: 12_000 });

  await panelReopen.locator('[data-testid="browser-home-btn"]').first().click();
  await expect(panelReopen.frameLocator('iframe').first().locator('#r362-home-heading'), '点击主页按钮须直达自定义主页 /home').toContainText('R362_CUSTOM_HOME_READY', { timeout: 12_000 });
});

test('T12 [B07] 自定义受管主页按需静默拉起（后退不回 about:blank）与面板关闭态外部链接打开优先不覆写竞态', async ({ page }) => {
  ensureFrontendBuilt();
  const srv = await startUiServer({ tag: 'ui-t12-managed-home' });
  registerTeardown(page, () => srv.stop());
  const target = await createTargetServer({ tag: 'managed-home' });
  registerTeardown(page, () => target.close());

  // 1) 无运行中受管实例时配置非直连受管自定义主页 -> 打开面板自动静默拉起画布并停在 /home，点后退不退回 about:blank
  const putHome = await srv.api('PUT', '/api/prefs/browser', {
    homepageMode: 'custom-url',
    customHomepageUrl: `${target.appLocalhostURL}/home`,
  });
  expect(putHome.status).toBe(200);

  await bootApp(page, srv.baseURL);
  const panel = await openUnifiedBrowserPanel(page);
  await expect(panel).toHaveAttribute('data-browser-engine', 'managed-canvas', { timeout: 25_000 });
  await waitForCanvasRendered(page, panel, 25_000);

  await expect.poll(async () => {
    const tabs = (await srv.api('GET', '/api/managed-browser/tabs?profileId=default')).json?.tabs || [];
    return tabs.some((t) => t.active && String(t.url || '').includes('/home'));
  }, { timeout: 15_000, message: '受管自定义主页须静默拉起并加载 /home' }).toBe(true);

  const backBtn = panel.getByRole('button', { name: '后退' }).first();
  if (await backBtn.isEnabled().catch(() => false)) {
    await backBtn.click();
    await page.waitForTimeout(400);
  }
  const tabsAfterBack = (await srv.api('GET', '/api/managed-browser/tabs?profileId=default')).json?.tabs || [];
  const activeAfterBack = tabsAfterBack.find((t) => t.active);
  expect(String(activeAfterBack?.url || ''), '受管自定义主页点击后退严禁退回 about:blank').toContain('/home');

  // 2) 关闭受管实例与面板（保持自定义主页配置），在面板关闭态直接派发外部打开另一目标 /page-b -> 不被自动主页覆写
  await srv.api('POST', '/api/managed-browser/close', { profileId: 'default' });
  await closeUnifiedBrowserPanel(page);

  await page.evaluate((url) => {
    window.dispatchEvent(new CustomEvent('cgui:open-in-browser', {
      detail: { url, mode: 'managed', source: 'chat' },
    }));
  }, `${target.appLocalhostURL}/page-b`);

  const reopened = page.locator('[data-testid="managed-browser-panel"]').first();
  await expect(reopened).toBeVisible({ timeout: 15_000 });
  await expect(reopened).toHaveAttribute('data-browser-engine', 'managed-canvas', { timeout: 25_000 });
  await waitForCanvasRendered(page, reopened, 25_000);

  // 稳定等待 1.5s 确认用户目标 /page-b 没被迟到的自动主页 /home 覆写
  await page.waitForTimeout(1500);
  const tabsFinal = (await srv.api('GET', '/api/managed-browser/tabs?profileId=default')).json?.tabs || [];
  const activeFinal = tabsFinal.find((t) => t.active);
  expect(String(activeFinal?.url || ''), '外部打开链接必须优先且不得被迟到自定义主页覆写').toContain('/page-b');
});

test('T13 [B08 / B09] 新建空白标签/关末页保活/首次导航后退全程零 about:blank，起始页覆层后退与点击本地端口无孤儿页', async ({ page }) => {
  ensureFrontendBuilt();
  const srv = await startUiServer({ tag: 'ui-t13-tabs-overlay' });
  registerTeardown(page, () => srv.stop());
  const target = await createTargetServer({ tag: 'tabs-flow' });
  registerTeardown(page, () => target.close());

  // 预设快捷端口指向本地 target.port，供空白新标签点击本地端口验证
  await srv.api('PUT', '/api/prefs/browser', {
    homepageMode: 'start-page',
    quickPorts: [{ label: 'TargetLocalPort', port: target.port }],
  });

  await bootApp(page, srv.baseURL, {
    seedStorage: { 'cgui-panel-widths': JSON.stringify({ browser: 520 }) },
  });
  const panel = await openUnifiedBrowserPanel(page);
  const addr = panel.locator('[data-testid="browser-address-input"]').first();

  // 1) 在受管画布打开 /page-a
  await addr.fill(`${target.appLocalhostURL}/page-a`);
  await addr.press('Enter');
  await expect(panel).toHaveAttribute('data-browser-engine', 'managed-canvas', { timeout: 25_000 });
  await waitForCanvasRendered(page, panel, 25_000);

  // 2) B08-①：点击 [+] 新建空白标签 -> 标签标题与 title 均显示「新标签页」而非 about:blank，舞台呈清爽起始页且地址栏为空
  const newTabBtn = panel.locator('[data-testid="mb-new-tab-btn"]').first();
  await expect(newTabBtn, '受管运行态须显示新建标签按钮 mb-new-tab-btn').toBeVisible({ timeout: 8_000 });
  await newTabBtn.click();

  await expect(panel.locator('[data-testid="browser-start-guide"]').first(), '新建空白标签舞台须显示清爽起始页').toBeVisible({ timeout: 10_000 });
  await expect(addr, '新建空白标签地址栏须为空').toHaveValue('');

  const tabItems = panel.locator('[data-testid="mb-tab-item"]');
  const tabCount = await tabItems.count();
  expect(tabCount).toBeGreaterThanOrEqual(2);
  const lastTab = tabItems.nth(tabCount - 1);
  const lastTabText = (await lastTab.innerText()).trim();
  const lastTabTitle = String((await lastTab.getAttribute('title')) || '');
  expect(lastTabText, '空白标签文本须显示「新标签页」').toContain('新标签页');
  expect(lastTabText, '空白标签文本严禁显示 about:blank').not.toContain('about:blank');
  expect(lastTabTitle, '空白标签 title 提示严禁显示 about:blank').not.toContain('about:blank');

  // 3) B08-②：在空白新标签首次导航至 /page-b 后点后退 -> 不退回 about:blank
  await addr.fill(`${target.appLocalhostURL}/page-b`);
  await addr.press('Enter');
  await waitForCanvasRendered(page, panel, 20_000);
  await expect.poll(async () => {
    const tabs = (await srv.api('GET', '/api/managed-browser/tabs?profileId=default')).json?.tabs || [];
    return tabs.some((t) => t.active && String(t.url || '').includes('/page-b'));
  }, { timeout: 12_000 }).toBe(true);

  const backBtn = panel.getByRole('button', { name: '后退' }).first();
  if (await backBtn.isEnabled().catch(() => false)) {
    await backBtn.click();
    await page.waitForTimeout(350);
  }
  const tabsCheck = (await srv.api('GET', '/api/managed-browser/tabs?profileId=default')).json?.tabs || [];
  const curActive = tabsCheck.find((t) => t.active);
  expect(String(curActive?.url || ''), '首次导航后点击后退严禁退回 about:blank').not.toContain('about:blank');

  // 4) B09-①：从已加载页点击「主页」回到起始页覆层 -> 点「后退」返回原网页画布
  await panel.locator('[data-testid="browser-home-btn"]').first().click();
  await expect(panel.locator('[data-testid="browser-start-guide"]').first(), '点击主页须展示起始页覆层').toBeVisible({ timeout: 8_000 });
  await expect(backBtn).toBeEnabled({ timeout: 6_000 });
  await backBtn.click();
  await expect(panel.locator('[data-testid="browser-start-guide"]'), '从起始页覆层点后退须返回原网页画布').toBeHidden({ timeout: 8_000 });
  await expect(panel.locator('[data-testid="mb-live-canvas"]').first()).toBeVisible({ timeout: 8_000 });

  // 5) B09-②：打开空白新标签后点击起始页中本地快捷端口 -> 自动切本地直连预览且不残留多余空白标签
  const tabsBeforePort = (await srv.api('GET', '/api/managed-browser/tabs?profileId=default')).json?.tabs || [];
  await newTabBtn.click();
  await expect(panel.locator('[data-testid="browser-start-guide"]').first()).toBeVisible({ timeout: 8_000 });
  const portBtn = panel.locator('[data-testid="browser-start-guide"] button').filter({ hasText: /TargetLocalPort/ }).first();
  await expect(portBtn, '起始页须展示已配置的 TargetLocalPort 快捷端口').toBeVisible({ timeout: 8_000 });
  await portBtn.click();
  await expect(panel).toHaveAttribute('data-browser-engine', 'local-direct', { timeout: 15_000 });

  const tabsAfterPort = (await srv.api('GET', '/api/managed-browser/tabs?profileId=default')).json?.tabs || [];
  expect(
    tabsAfterPort.length,
    `点击本地快捷端口切本地直连后不得残留多余空白标签（原 ${tabsBeforePort.length} 个，现 ${tabsAfterPort.length} 个）`,
  ).toBeLessThanOrEqual(tabsBeforePort.length);

  // 6) B08-③：切回后台受管标签并关闭全部非空标签触发末页保活 -> 呈现清爽起始页与「新标签页」标签
  const menuBack = await openBrowserMoreMenu(page, panel);
  await menuBack.locator('button, [role="menuitem"]').filter({ hasText: /切回后台浏览器网页/ }).first().click();
  await expect(panel).toHaveAttribute('data-browser-engine', 'managed-canvas', { timeout: 12_000 });

  // 逐一关闭所有非空标签触发末页保活
  for (let guard = 0; guard < 6; guard += 1) {
    const tabsNow = (await srv.api('GET', '/api/managed-browser/tabs?profileId=default')).json?.tabs || [];
    const nonBlank = tabsNow.find((t) => t.url && !String(t.url).startsWith('about:blank'));
    if (!nonBlank) break;
    expect(typeof nonBlank.tabId === 'string' && nonBlank.tabId.length > 0, 'GET /api/managed-browser/tabs 标签项须包含非空 tabId').toBe(true);
    const closeRes = await srv.api('POST', '/api/managed-browser/tabs/close', { profileId: 'default', tabId: nonBlank.tabId });
    expect(closeRes.status, `关闭非空标签 ${nonBlank.tabId} 须返回 2xx，实际 ${closeRes.status}: ${closeRes.text}`).toBeGreaterThanOrEqual(200);
    expect(closeRes.status, `关闭非空标签 ${nonBlank.tabId} 须返回 2xx，实际 ${closeRes.status}: ${closeRes.text}`).toBeLessThan(300);
    await page.waitForTimeout(250);
  }
  await expect(panel.locator('[data-testid="browser-start-guide"]').first(), '关末页保活后须呈现清爽起始页').toBeVisible({ timeout: 12_000 });
  const keptTabText = (await panel.locator('[data-testid="mb-tab-item"]').first().innerText()).trim();
  expect(keptTabText, '保活标签标题须显示「新标签页」').toContain('新标签页');
  expect(keptTabText, '保活标签严禁暴露 about:blank').not.toContain('about:blank');
});

test('T14 [B13] 按需静默拉起失败（launch 500）与内核缺失均呈现紧凑修复入口（不白屏、不卡死加载态）', async ({ page }) => {
  ensureFrontendBuilt();
  allowExpectedConsoleError(page, /500|LAUNCH_FAILED|managed-browser|chrome/i);

  // 子场景 A：受管 launch 返回 500 -> 展示错误提示与「重试」「返回起始页」按钮
  const srv = await startUiServer({ tag: 'ui-t14-fail' });
  registerTeardown(page, () => srv.stop());
  await bootApp(page, srv.baseURL);
  const panel = await openUnifiedBrowserPanel(page);
  const launchMatcher = (u) => urlMatchesPath(u.toString(), '/api/managed-browser/launch');
  await page.route(launchMatcher, (route) => route.fulfill({
    status: 500,
    contentType: 'application/json',
    body: JSON.stringify({ ok: false, code: 'MB_LAUNCH_FAILED', error: 'R362_SIMULATED_LAUNCH_500' }),
  }));

  const addr = panel.locator('[data-testid="browser-address-input"]').first();
  await addr.fill('https://example.com');
  await addr.press('Enter');

  await expect(panel, 'launch 500 后须立即展示错误提示不白屏').toContainText(/失败|错误|R362_SIMULATED_LAUNCH_500|重试/, { timeout: 10_000 });
  await expect(panel.getByRole('button', { name: /重试/ }).first(), '错误修复区须提供「重试」按钮').toBeVisible({ timeout: 6_000 });
  const backStartBtn = panel.getByRole('button', { name: /返回起始页/ }).first();
  await expect(backStartBtn, '错误修复区须提供「返回起始页」按钮').toBeVisible({ timeout: 6_000 });
  await backStartBtn.click();
  await expect(panel.locator('[data-testid="browser-start-guide"]').first(), '点击返回起始页须稳定恢复起始页').toBeVisible({ timeout: 6_000 });
  await page.unroute(launchMatcher);

  // 子场景 B：内核缺失（macOS 真实沙箱隐藏系统浏览器；非 macOS 经公开 status 响应观测缺核态）
  const srvNoKernel = await startUiServer({
    tag: 'ui-t14-nokernel',
    hideSystemBrowsers: process.platform === 'darwin',
  });
  registerTeardown(page, () => srvNoKernel.stop());
  if (process.platform !== 'darwin') {
    await page.route((u) => urlMatchesPath(u.toString(), '/api/managed-browser/status'), (route) => route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        ok: true,
        chrome: { found: false },
        instance: { running: false, state: 'idle' },
        tabs: [],
      }),
    }));
  }
  await bootApp(page, srvNoKernel.baseURL);
  const panelNoKernel = await openUnifiedBrowserPanel(page);
  const addrNoKernel = panelNoKernel.locator('[data-testid="browser-address-input"]').first();
  await addrNoKernel.fill('https://example.com');
  await addrNoKernel.press('Enter');

  await expect(panelNoKernel, '内核缺失时须浮现紧凑修复入口（下载或前往内核设置）').toContainText(/下载|免\s*VPN|内核|安装|设置/, { timeout: 10_000 });
  const fixBtn = panelNoKernel.getByRole('button', { name: /下载|内核设置|浏览器设置|前往/ }).first();
  await expect(fixBtn, '内核缺失须提供可执行修复按钮').toBeVisible({ timeout: 6_000 });
});
