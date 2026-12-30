// r338 黑盒验收（五）：Playwright UI — 面板合并、持久化迁移、自动分流、403 不回落、画布交互与模式切换（T18–T23）
// 依据：.devflow/r338-unified-embedded-browser-接口.md（§1.2, §2.4, §4.1–§4.2）
// 支持默认 Chromium 与 R338_BROWSER=webkit。
import {
  MOD_KEY,
  bootApp,
  ensureFrontendBuilt,
  expandExtraPanelsIfCollapsed,
  expect,
  openUnifiedBrowserPanel,
  startUiServer,
  test,
  waitForCanvasRendered,
} from './helpers/ui-helpers.mjs';
import { createTargetServer } from './helpers/target-server.mjs';

test('T18 [UI·右侧面板合并（无独立「网页预览」）、扩大至主区与窄窗浮层互斥、快捷键无回归]（§4.1）', async ({ page }) => {
  ensureFrontendBuilt();
  const srv = await startUiServer({ tag: 'ui-t18-merge' });
  try {
    await bootApp(page, srv);
    await expandExtraPanelsIfCollapsed(page);

    // 1) 右侧工具面板仅保留唯一「浏览器」项，不再存在独立「网页预览」/「预览」面板
    const dockInfo = await page.evaluate(() => {
      const dock = document.querySelector('[data-cgui="panel-dock"]');
      if (!dock) return { hasDock: false, labels: [] };
      const btns = [...dock.querySelectorAll('button')];
      const labels = btns.map((b) => (b.textContent || '').trim()).filter(Boolean);
      return { hasDock: true, labels };
    });
    expect(dockInfo.hasDock, '应渲染右侧面板坞 [data-cgui="panel-dock"]').toBe(true);
    const previewOnlyBtns = dockInfo.labels.filter((t) => /^(网页预览|预览)$/.test(t));
    expect(previewOnlyBtns, `合并后不得再存在独立「网页预览/预览」面板按钮，实测: ${JSON.stringify(dockInfo.labels)}`).toEqual([]);
    const browserBtns = dockInfo.labels.filter((t) => t.includes('浏览器') && !t.includes('文件浏览器'));
    expect(browserBtns.length, `工具栏应恰好存在 1 个「浏览器」入口，实测: ${JSON.stringify(dockInfo.labels)}`).toBe(1);

    // 2) 收起态工具菜单同样无独立「网页预览」且保留「浏览器」
    const sidebarToggle = page.locator('[data-testid="sidebar-toggle"]').first();
    if (await sidebarToggle.isVisible().catch(() => false)) {
      await sidebarToggle.click();
      await page.waitForTimeout(150);
      const toolsBtn = page.locator('[data-testid="collapsed-tools-btn"]').first();
      if (await toolsBtn.isVisible().catch(() => false)) {
        await toolsBtn.click();
        const menu = page.locator('[data-testid="collapsed-tools-menu"]').first();
        await expect(menu).toBeVisible({ timeout: 5_000 });
        const menuText = await menu.innerText();
        expect(menuText).not.toMatch(/(^|\n)\s*网页预览\s*($|\n)/);
        expect(menuText).toMatch(/(^|\n|\s)浏览器(\s|\n|$)/);
        await page.keyboard.press('Escape');
      }
      await sidebarToggle.click();
    }

    // 3) 打开「浏览器」面板并验证扩大至主区与窄窗浮动覆盖层严格互斥
    const panel = await openUnifiedBrowserPanel(page);
    const expandBtn = page.locator('[data-testid="right-panel-shell"]').getByRole('button', { name: /扩大|全屏|展开主区|还原/ }).first();
    await expect(expandBtn, '「浏览器」面板须支持扩大至主区按钮').toBeVisible({ timeout: 8_000 });
    const widthBefore = (await panel.boundingBox())?.width || 0;
    await expandBtn.click();
    await page.waitForTimeout(200);
    const widthExpanded = (await panel.boundingBox())?.width || 0;
    expect(widthExpanded, '点击扩大至主区后浏览器面板宽度应显著增大').toBeGreaterThan(widthBefore + 120);

    // 切至窄视口 860×768 -> 浮动覆盖层与扩大态严格互斥，不得报错且不出现横向溢出
    await page.setViewportSize({ width: 860, height: 768 });
    await page.waitForTimeout(250);
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(overflow, `窄视口 860×768 不得产生横向溢出，实测 ${overflow}px`).toBeLessThanOrEqual(2);

    // 恢复宽视口并验证 Cmd/Ctrl+1 快捷键回归
    await page.setViewportSize({ width: 1360, height: 900 });
    await page.waitForTimeout(150);
    await page.keyboard.press(`${MOD_KEY}+1`);
    await page.waitForTimeout(150);
    await expect(page.locator('[data-testid="right-panel-shell"]').first()).toBeVisible({ timeout: 6_000 });
  } finally {
    await srv.stop();
  }
});

test('T19 [UI·历史持久化无损迁移（cgui-pinned-panels preview→browser 去重、cgui-panel-widths 继承/不覆盖与旧活跃面板归一化）]（§4.1）', async ({ page }) => {
  ensureFrontendBuilt();
  const srv = await startUiServer({ tag: 'ui-t19-migrate' });
  try {
    // 子场景 A：仅含 preview 钉选与 preview 宽度 + 旧活跃面板 preview -> 自动映射为 browser 并继承宽度
    await bootApp(page, srv, {
      seedStorage: {
        'cgui-pinned-panels': JSON.stringify(['files', 'preview', 'changes']),
        'cgui-panel-widths': JSON.stringify({ preview: 560 }),
        'cgui-active-right-panel': 'preview',
      },
    });

    const migratedA = await page.evaluate(() => ({
      pinned: JSON.parse(localStorage.getItem('cgui-pinned-panels') || '[]'),
      widths: JSON.parse(localStorage.getItem('cgui-panel-widths') || '{}'),
    }));
    expect(migratedA.pinned, 'preview 钉选须原位迁移为 browser').toEqual(['files', 'browser', 'changes']);
    expect(migratedA.widths.browser, '无 browser 宽度时须继承 preview 宽度 560').toBe(560);

    // 验证旧活跃面板 preview 被归一化打开为统一浏览器面板（或在加载后无 preview 残留）
    const panel = await openUnifiedBrowserPanel(page);
    await expect(panel).toBeVisible();

    // 子场景 B：同时含 preview 与 browser 钉选及宽度 -> 按首次出现顺序去重仅留 1 个 browser，保留 browser 原宽度 640
    await page.evaluate(() => {
      localStorage.setItem('cgui-pinned-panels', JSON.stringify(['preview', 'files', 'browser', 'changes']));
      localStorage.setItem('cgui-panel-widths', JSON.stringify({ preview: 420, browser: 640 }));
    });
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(page.locator('[data-cgui="panel-dock"]').first()).toBeVisible({ timeout: 20_000 });
    await page.waitForTimeout(200);

    const migratedB = await page.evaluate(() => ({
      pinned: JSON.parse(localStorage.getItem('cgui-pinned-panels') || '[]'),
      widths: JSON.parse(localStorage.getItem('cgui-panel-widths') || '{}'),
    }));
    expect(migratedB.pinned, '同时含 preview 与 browser 时应按首次出现顺序去重保留 1 个 browser').toEqual([
      'browser',
      'files',
      'changes',
    ]);
    expect(migratedB.widths.browser, '两者均存在宽度时须保留原 browser 宽度 640，不得被 preview 覆盖').toBe(640);
  } finally {
    await srv.stop();
  }
});

test('T20 [UI·智能分流：本地回环明文走 local-direct（零 Chrome 启动）、非直连走 managed-canvas 实时画布与地址栏 IME/Esc 守卫]（§4.2）', async ({ page }) => {
  ensureFrontendBuilt();
  const srv = await startUiServer({ tag: 'ui-t20-routing' });
  const target = await createTargetServer();

  try {
    await bootApp(page, srv);
    const panel = await openUnifiedBrowserPanel(page);
    const addrInput = panel.locator('[data-testid="browser-address-input"]').first();
    await expect(addrInput, '统一浏览器面板须提供 [data-testid="browser-address-input"]').toBeVisible({ timeout: 10_000 });

    // 1) 输入本地明文开发地址 http://127.0.0.1:<port>/page-a -> 自动走 local-direct 且绝不启动受管 Chrome
    await addrInput.fill(`${target.baseURL}/page-a`);
    await addrInput.press('Enter');

    await expect(panel, '本地明文开发地址须自动切至 data-browser-engine="local-direct"').toHaveAttribute(
      'data-browser-engine',
      'local-direct',
      { timeout: 15_000 },
    );
    const iframe = panel.locator('iframe').first();
    await expect(iframe, 'local-direct 模式须渲染隔离预览 iframe').toBeVisible({ timeout: 15_000 });

    const stAfterLocal = await srv.api('GET', '/api/managed-browser/status');
    expect(stAfterLocal.json?.instance?.running, '本地直连模式不得拉起受管 Chrome').toBe(false);

    // 2) 地址栏 IME 组字 Enter 保护与非组字 Esc 还原地址且不关闭右侧面板
    const loadedVal = await addrInput.inputValue();
    await addrInput.fill(`${target.baseURL}/page-b`);
    await addrInput.evaluate((el) => {
      const ev = new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true, cancelable: true });
      Object.defineProperty(ev, 'keyCode', { value: 229 });
      el.dispatchEvent(ev);
    });
    await page.waitForTimeout(250);
    // 仍停留在 page-a（组字 Enter 不触发导航）
    const iframeSrcAfterIme = String((await iframe.getAttribute('src')) || '');
    expect(iframeSrcAfterIme, 'IME 组字态 Enter 不得触发导航至 /page-b').not.toContain('/page-b');

    await addrInput.press('Escape');
    await page.waitForTimeout(150);
    await expect(panel, '地址栏按非组字 Esc 不得关闭右侧浏览器面板').toBeVisible();
    await expect(addrInput, '地址栏按 Esc 须还原为已加载地址').toHaveValue(loadedVal);

    // 3) 输入裸写 localhost:<port>/page-b -> 仍自动识别为本地直连模式
    await addrInput.fill(`localhost:${target.port}/page-b`);
    await addrInput.press('Enter');
    await expect(panel).toHaveAttribute('data-browser-engine', 'local-direct', { timeout: 12_000 });
    await expect.poll(async () => String((await iframe.getAttribute('src')) || ''), { timeout: 12_000 }).toContain('/page-b');

    // 4) 输入非本地直连合法地址 http://app.localhost:<port>/page-a -> 自动切换至 managed-canvas 无窗口实时画布
    await addrInput.fill(`${target.appLocalhostURL}/page-a`);
    await addrInput.press('Enter');

    await expect(panel, '非本地直连合法地址须自动切至 data-browser-engine="managed-canvas"').toHaveAttribute(
      'data-browser-engine',
      'managed-canvas',
      { timeout: 25_000 },
    );
    await waitForCanvasRendered(page, panel, 25_000);

    const stAfterManaged = await srv.api('GET', '/api/managed-browser/status');
    expect(stAfterManaged.json?.instance?.state).toBe('running');
    expect(stAfterManaged.json?.instance?.mode).toBe('embedded');
  } finally {
    await target.close();
    await srv.stop();
  }
});

test('T21 [UI·非法协议、受保护端口、回环特权端口与后端 403 拦截当场报错绝不回落至另一引擎]（§1.2, §4.2）', async ({ page }) => {
  ensureFrontendBuilt();
  const srv = await startUiServer({ tag: 'ui-t21-block' });
  const target = await createTargetServer();

  try {
    await bootApp(page, srv);
    const panel = await openUnifiedBrowserPanel(page);
    const addrInput = panel.locator('[data-testid="browser-address-input"]').first();
    await expect(addrInput).toBeVisible({ timeout: 10_000 });

    let managedApiCalls = 0;
    page.on('request', (req) => {
      if (req.method() === 'POST' && /\/api\/managed-browser\/(launch|navigate|tabs\/new)/.test(req.url())) {
        managedApiCalls += 1;
      }
    });

    // 1) 非白名单协议、受保护应用端口、未指定地址与回环特权端口 -> 全部当场拦截且绝不触发受管启动/导航
    const blockedUrls = [
      'file:///etc/passwd',
      'javascript:alert(1)',
      'chrome://settings',
      `http://127.0.0.1:${srv.port}/`,
      `http://0.0.0.0:${target.port}/`,
      'http://localhost:22/',
      'http://127.0.0.2:443/',
    ];
    for (const u of blockedUrls) {
      await addrInput.fill(u);
      await addrInput.press('Enter');
      await page.waitForTimeout(250);
      await expect(panel, `拦截 ${u} 后应在面板展示明确错误提示`).toContainText(/拦截|禁止|不允许|受保护|不支持|错误|失败/i);
    }
    expect(managedApiCalls, '前端拦截非法协议/受保护端口/特权端口时严禁回落发起受管浏览器 launch/navigate').toBe(0);

    // 2) 后端 /api/web-preview/session 返回 403（如动态受保护端口拦截）-> 当场报错，绝不回落至受管画布
    await page.route('**/api/web-preview/session', (route) => {
      if (route.request().method() === 'POST') {
        return route.fulfill({
          status: 403,
          contentType: 'application/json',
          headers: { 'Cache-Control': 'no-store' },
          body: JSON.stringify({
            ok: false,
            code: 'PREVIEW_TARGET_FORBIDDEN',
            error: '目标端口受保护，禁止访问',
          }),
        });
      }
      return route.continue();
    });

    await addrInput.fill(`${target.baseURL}/page-a`);
    await addrInput.press('Enter');
    await page.waitForTimeout(450);

    await expect(panel, '后端 web-preview 403 须当场展示错误提示').toContainText(/受保护|禁止|403|拦截/i);
    expect(managedApiCalls, '后端返回 403 时严禁自动回落至受管浏览器 launch/navigate').toBe(0);
    const st = await srv.api('GET', '/api/managed-browser/status');
    expect(st.json?.instance?.running, '403 拦截后受管浏览器必须保持未运行').toBe(false);
  } finally {
    await target.close();
    await srv.stop();
  }
});

test('T22 [UI·内嵌实时画布键鼠点击、滚轮、中文输入、四档视口预设与多标签/历史导航]（§3.4, §4.2）', async ({ page }) => {
  ensureFrontendBuilt();
  const srv = await startUiServer({ tag: 'ui-t22-canvas-io' });
  const target = await createTargetServer();

  try {
    await bootApp(page, srv, {
      seedStorage: { 'cgui-panel-widths': JSON.stringify({ browser: 560 }) },
    });
    const panel = await openUnifiedBrowserPanel(page);
    const addrInput = panel.locator('[data-testid="browser-address-input"]').first();

    // 加载交互页至受管内嵌画布
    await addrInput.fill(`${target.appLocalhostURL}/interactive`);
    await addrInput.press('Enter');
    await expect(panel).toHaveAttribute('data-browser-engine', 'managed-canvas', { timeout: 25_000 });
    const canvas = await waitForCanvasRendered(page, panel, 25_000);
    await page.waitForTimeout(400);

    const box = await canvas.boundingBox();
    expect(box && box.width >= 260 && box.height >= 260, `画布可见尺寸须足够交互，实测 ${JSON.stringify(box)}`).toBe(true);

    // 1) 在画布上点击 #counter-btn (页面 left:24, top:32, 200×48 -> 偏移约 100, 56)
    await page.mouse.click(box.x + 100, box.y + 56);
    await expect.poll(
      () => target.interactions.some((e) => e.kind === 'click' && e.count >= 1),
      { timeout: 8_000, message: '点击实时画布按钮须转发至受管页面触发 click' },
    ).toBe(true);

    // 2) 点击画布内 #text-input (left:24, top:100, 240×42 -> 偏移约 120, 121) 并输入中文文本
    await page.mouse.click(box.x + 120, box.y + 121);
    await page.waitForTimeout(150);
    await page.keyboard.insertText('中文画布输入');
    await expect.poll(
      () => {
        const inputs = target.interactions.filter((e) => e.kind === 'input');
        return inputs.length ? inputs[inputs.length - 1].value : '';
      },
      { timeout: 8_000, message: '画布中文输入须单通道上屏且绝不双输' },
    ).toBe('中文画布输入');

    // 3) 滚轮滚动
    await page.mouse.move(box.x + 150, box.y + 180);
    await page.mouse.wheel(0, 420);
    await expect.poll(
      () => target.interactions.some((e) => e.kind === 'scroll' && e.scrollY > 0),
      { timeout: 8_000, message: '画布滚轮事件须触发页面滚动' },
    ).toBe(true);

    // 4) 四档视口预设（自适应 / 桌面 1280 / 平板 768 / 手机 375；r362 收纳进 ⋯ 溢出菜单）
    for (const [testId, presetPattern] of [
      ['browser-viewport-desktop', /1280|桌面/],
      ['browser-viewport-tablet', /768|平板/],
      ['browser-viewport-mobile', /375|手机/],
      ['browser-viewport-auto', /自适应/],
    ]) {
      let btn = panel.locator(`[data-testid="${testId}"]`).or(panel.getByRole('button', { name: presetPattern })).first();
      if (!(await btn.isVisible().catch(() => false))) {
        const moreBtn = panel.locator('[data-testid="browser-more-menu-btn"]').first();
        await expect(moreBtn, '须提供溢出菜单按钮 browser-more-menu-btn').toBeVisible({ timeout: 6_000 });
        await moreBtn.click();
        const menu = page.locator('[data-testid="browser-more-menu"]').first();
        await expect(menu).toBeVisible({ timeout: 6_000 });
        btn = menu.locator(`[data-testid="${testId}"]`).or(menu.getByRole('button', { name: presetPattern })).first();
      }
      await expect(btn, `视口预设 ${presetPattern} 须可见`).toBeVisible({ timeout: 6_000 });
      await btn.click();
      await page.waitForTimeout(200);
    }

    // 5) 多标签与前进/后退/刷新
    await addrInput.fill(`${target.appLocalhostURL}/page-b`);
    await addrInput.press('Enter');
    await expect.poll(
      async () => ((await srv.api('GET', '/api/managed-browser/tabs?profileId=default')).json?.tabs || []).some((t) => t.url.includes('/page-b')),
      { timeout: 10_000 },
    ).toBe(true);

    const backBtn = panel.getByRole('button', { name: /后退/ }).first();
    await expect(backBtn).toBeVisible({ timeout: 6_000 });
    await backBtn.click();
    await expect.poll(
      async () => ((await srv.api('GET', '/api/managed-browser/tabs?profileId=default')).json?.tabs || []).some((t) => t.active && t.url.includes('/interactive')),
      { timeout: 10_000 },
    ).toBe(true);
  } finally {
    await target.close();
    await srv.stop();
  }
});

test('T23 [UI·内嵌画布 ↔ 独立可见窗口双向 switch-mode 切换（保留多标签、窗口状态卡与收回恢复实时画布）]（§2.4, §4.2）', async ({ page }) => {
  ensureFrontendBuilt();
  const srv = await startUiServer({ tag: 'ui-t23-popout' });
  const target = await createTargetServer();

  try {
    await bootApp(page, srv);
    const panel = await openUnifiedBrowserPanel(page);
    const addrInput = panel.locator('[data-testid="browser-address-input"]').first();

    // 在内嵌画布加载 Page A，并经公开 API 打开第 2 个标签页 Page B
    await addrInput.fill(`${target.appLocalhostURL}/page-a`);
    await addrInput.press('Enter');
    await waitForCanvasRendered(page, panel, 25_000);

    const nt = await srv.api('POST', '/api/managed-browser/tabs/new', {
      profileId: 'default',
      url: `${target.appLocalhostURL}/page-b`,
    });
    expect(nt.status).toBe(200);

    // 1) 点击「切出独立窗口」[data-testid="mb-popout-window-btn"]（r362 收纳进 ⋯ 溢出菜单）
    let popoutBtn = panel.locator('[data-testid="mb-popout-window-btn"]').first();
    if (!(await popoutBtn.isVisible().catch(() => false))) {
      await panel.locator('[data-testid="browser-more-menu-btn"]').first().click();
      const menu = page.locator('[data-testid="browser-more-menu"]').first();
      await expect(menu).toBeVisible({ timeout: 6_000 });
      popoutBtn = menu.locator('[data-testid="mb-popout-window-btn"]').first();
    }
    await expect(popoutBtn, '内嵌运行态须提供 [data-testid="mb-popout-window-btn"]').toBeVisible({ timeout: 10_000 });
    await popoutBtn.click();

    // 切出后展示独立窗口状态卡与「收回内嵌画布」「聚焦窗口」按钮，且后台状态为 window + 2 个标签保留
    const embedBtn = panel.locator('[data-testid="mb-embed-canvas-btn"]').first();
    await expect(embedBtn, '独立窗口态须提供「收回内嵌画布」[data-testid="mb-embed-canvas-btn"]').toBeVisible({ timeout: 20_000 });
    await expect(panel.getByRole('button', { name: /聚焦窗口|聚焦/ }).first()).toBeVisible({ timeout: 8_000 });

    const stWin = await srv.api('GET', '/api/managed-browser/status');
    expect(stWin.json?.instance?.mode).toBe('window');
    const tabsWin = (await srv.api('GET', '/api/managed-browser/tabs?profileId=default')).json.tabs;
    expect(tabsWin.length, '切出独立窗口后 2 个标签页须完整保留').toBe(2);

    // 2) 点击「收回内嵌画布」-> 切回 embedded 并自动恢复实时画布推流
    await embedBtn.click();
    await waitForCanvasRendered(page, panel, 25_000);
    let popoutAfter = panel.locator('[data-testid="mb-popout-window-btn"]').first();
    if (!(await popoutAfter.isVisible().catch(() => false))) {
      await panel.locator('[data-testid="browser-more-menu-btn"]').first().click();
      popoutAfter = page.locator('[data-testid="browser-more-menu"] [data-testid="mb-popout-window-btn"]').first();
    }
    await expect(popoutAfter).toBeVisible({ timeout: 12_000 });
    await page.keyboard.press('Escape');

    const stEmb = await srv.api('GET', '/api/managed-browser/status');
    expect(stEmb.json?.instance?.mode).toBe('embedded');
    const tabsEmb = (await srv.api('GET', '/api/managed-browser/tabs?profileId=default')).json.tabs;
    expect(tabsEmb.length, '收回内嵌画布后 2 个标签页仍须完整保留').toBe(2);
  } finally {
    await target.close();
    await srv.stop();
  }
});
