// r325b-html-replica-ui-and-settings 纯黑盒验收测试（五）：T18–T22
// 覆盖模块 E（B20–B22）：展开/收起态更新按钮宽度防抖动、毛玻璃浮层向上/向下弹出与焦点/确认框 Esc 栈、
// 移动端居中 Portal 单实例、CLI 仅留原生/npm 双按钮与存量渠道冲突复位/报错、全路径统一唤起与聚焦；
// 覆盖模块 F（B23–B26）：设置 7 选项卡与常规/会话精确分组、废弃 tab 回退、搜索跨页定位与 genui 持久化、远程页兼容与移动端零溢出。
import {
  test, expect, EXPECTED_7_SETTINGS_TABS,
  openHome, openMainSession, openSettingsPanel, assertNoHorizontalOverflow,
} from './helpers/ui.mjs';

function buildUpdaterRouteController() {
  return {
    guiHasUpdate: false,
    cliHasUpdate: false,
    cliMethod: 'native',
    cliChannel: 'native',
    cliExplicit: null,
    putChannelStatus: 200,
    putChannelCalls: [],
    streamCalls: 0,
    dlHold: false,
  };
}

async function installUpdaterRoutes(page, state) {
  await page.route('**/api/version-check', (r) => r.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify(state.guiHasUpdate
      ? {
          currentVersion: '0.3.325',
          latestVersion: '9.9.9',
          hasUpdate: true,
          localBuild: false,
          serverPlatform: 'darwin',
          assets: [{ name: 'CC-GUI_9.9.9_aarch64.dmg', url: 'https://example.invalid/cc.dmg', size: 100 * 1048576 }],
        }
      : {
          currentVersion: '0.3.325',
          latestVersion: '0.3.325',
          hasUpdate: false,
          localBuild: false,
          assets: [],
        }),
  }));
  await page.route('**/api/claude-version-check', (r) => r.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({
      currentVersion: '2.1.358',
      latestVersion: state.cliHasUpdate ? '9.8.0' : '2.1.358',
      hasUpdate: state.cliHasUpdate,
      installed: true,
      method: state.cliMethod,
      path: state.cliMethod === 'npm' ? '/usr/local/bin/claude-npm' : '/usr/local/bin/claude',
      updateCommand: state.cliMethod === 'npm' ? 'npm install -g @anthropic-ai/claude-code' : 'claude upgrade',
      updateChannel: state.cliChannel,
      crossChannel: Boolean(state.cliExplicit && state.cliExplicit !== state.cliMethod),
    }),
  }));
  await page.route('**/api/claude-installs', (r) => r.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({
      installs: [
        { method: 'native', path: '/usr/local/bin/claude', version: '2.1.358', active: state.cliMethod === 'native' },
        { method: 'npm', path: '/usr/local/bin/claude-npm', version: '2.1.358', active: state.cliMethod === 'npm' },
      ],
      overridden: false,
      overrideDead: false,
    }),
  }));
  await page.route('**/api/claude-update/status', (r) => r.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ status: 'idle', running: false, log: [] }),
  }));
  await page.route('**/api/claude-update-channel', async (r) => {
    if (r.request().method() === 'PUT') {
      const body = r.request().postDataJSON?.() ?? null;
      state.putChannelCalls.push(body);
      if (state.putChannelStatus !== 200) {
        return r.fulfill({
          status: state.putChannelStatus,
          contentType: 'application/json',
          body: JSON.stringify({ error: '模拟复位更新渠道接口失败 (500)' }),
        });
      }
      state.cliExplicit = body?.channel ?? null;
      state.cliChannel = body?.channel || state.cliMethod;
      return r.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ channel: state.cliChannel, explicit: state.cliExplicit }),
      });
    }
    return r.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ channel: state.cliChannel, explicit: state.cliExplicit }),
    });
  });
  await page.route('**/api/claude-update/stream', (r) => {
    state.streamCalls += 1;
    return r.fulfill({
      status: 200,
      contentType: 'application/x-ndjson',
      body: `${JSON.stringify({ type: 'start', command: 'claude upgrade' })}\n${JSON.stringify({ type: 'done', code: 0, error: '' })}\n`,
    });
  });
}

async function installTauriUpdaterShim(page) {
  await page.addInitScript(() => {
    const cbs = new Map();
    let seq = 0;
    window.__r325bHoldDl = true;
    window.__r325bResolveDl = null;
    window.__TAURI_INTERNALS__ = {
      transformCallback(cb) { seq += 1; cbs.set(seq, cb); return seq; },
      unregisterCallback(id) { cbs.delete(id); },
      async invoke(cmd, args) {
        if (cmd === 'plugin:updater|check') {
          return { rid: 401, currentVersion: '0.3.325', version: '9.9.9', date: '', body: '', rawJson: {} };
        }
        if (cmd === 'plugin:updater|download_and_install') {
          const chId = args?.onEvent?.id ?? args?.onEvent;
          const emit = (ev) => {
            const cb = cbs.get(chId);
            if (typeof cb === 'function') cb(ev);
          };
          emit({ event: 'Started', data: { contentLength: 1000 } });
          emit({ event: 'Progress', data: { chunkLength: 420 } });
          if (window.__r325bHoldDl) {
            await new Promise((resolve) => { window.__r325bResolveDl = resolve; });
          }
          emit({ event: 'Finished', data: {} });
          return null;
        }
        if (cmd === 'restart_app') return null;
        return null;
      },
      convertFileSrc: (p) => p,
      metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main' } },
    };
  });
}

test('T18 [B20] 展开/收起更新按钮防抖动 + 双向毛玻璃浮层 + 焦点/IME/确认框 Esc 栈 + 移动端居中 Portal 单实例', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const state = buildUpdaterRouteController();
  await installUpdaterRoutes(page, state);
  await installTauriUpdaterShim(page);

  // 1) 展开左栏空闲态：位于 [data-testid="sidebar-footer"] 右侧，采集空闲态宽度
  await openHome(page, { cleanStorage: true, skipStubUpdates: true });
  const btn = page.locator('[data-testid="version-update-btn"]').first();
  await expect(btn, '展开左栏应显示更新触发按钮').toBeVisible({ timeout: 10_000 });
  const inFooter = await page.evaluate(() => {
    const f = document.querySelector('[data-testid="sidebar-footer"]');
    const b = document.querySelector('[data-testid="version-update-btn"]');
    if (!f || !b) return { ok: false };
    const fr = f.getBoundingClientRect();
    const br = b.getBoundingClientRect();
    return { ok: f.contains(b), onRightHalf: br.left + br.width / 2 >= fr.left + fr.width / 2 - 20 };
  });
  expect(inFooter.ok, '展开态更新按钮应位于 [data-testid="sidebar-footer"] 内').toBe(true);
  expect(inFooter.onRightHalf, '展开态更新按钮应位于底栏右侧').toBe(true);
  const wIdle = (await btn.boundingBox()).width;

  // 2) 切换为有更新态并重查：测量宽度差 <= 1px
  state.guiHasUpdate = true;
  state.cliHasUpdate = true;
  await page.evaluate(() => window.dispatchEvent(new Event('cgui:recheck-updates')));
  await expect(btn).toContainText('有更新', { timeout: 10_000 });
  const laterBtn = page.getByRole('button', { name: '稍后', exact: true }).first();
  if (await laterBtn.isVisible().catch(() => false)) await laterBtn.click();
  const wHasUpdate = (await btn.boundingBox()).width;
  expect(Math.abs(wHasUpdate - wIdle), `展开态「版本号 -> 有更新」宽度变化应 <=1px (${wIdle} vs ${wHasUpdate})`).toBeLessThanOrEqual(1.2);

  // 3) 点击打开浮层：验证向上弹出、毛玻璃 backdropFilter 含 blur(、焦点移入浮层
  await btn.click();
  const pop = page.locator('[data-testid="version-update-popover"]').first();
  await expect(pop, '点击更新按钮应弹出毛玻璃浮层').toBeVisible({ timeout: 5_000 });
  expect(await page.locator('[data-testid="version-update-popover"]').count(), '全页任意时刻至多 1 个更新浮层').toBe(1);

  const popUpAudit = await page.evaluate(() => {
    const b = document.querySelector('[data-testid="version-update-btn"]');
    const p = document.querySelector('[data-testid="version-update-popover"]');
    const br = b.getBoundingClientRect();
    const pr = p.getBoundingClientRect();
    const cs = getComputedStyle(p);
    return {
      aboveBtn: pr.bottom <= br.top + 8,
      blur: cs.backdropFilter || cs.webkitBackdropFilter || '',
      focusInside: Boolean(document.activeElement && p.contains(document.activeElement)),
    };
  });
  expect(popUpAudit.aboveBtn, '展开左栏时浮层应向上弹出（位于触发按钮上方）').toBe(true);
  expect(popUpAudit.blur, '更新浮层必须启用毛玻璃效果 backdrop-filter: blur(...)').toContain('blur(');
  expect(popUpAudit.focusInside, '打开浮层后焦点应自动移入浮层内').toBe(true);

  // 4) IME 组字态 Escape (keyCode 229 / Process) 不误关浮层
  await page.evaluate(() => {
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Process', code: 'Escape', keyCode: 229, bubbles: true, cancelable: true }));
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', keyCode: 229, bubbles: true, cancelable: true }));
  });
  await page.waitForTimeout(120);
  await expect(pop, 'IME 组字态 Escape 严禁误关更新浮层').toBeVisible();

  // 5) 在浮层上方触发二次确认框 [data-cgui-confirm]：按 Escape 仅关闭确认框，底层浮层保持打开
  const cliAction = pop.locator('[data-testid="update-card-cli"]').getByRole('button', { name: /一键更新|立即更新|更新/ }).first();
  if (await cliAction.isVisible().catch(() => false)) {
    await cliAction.click();
    const confirmDlg = page.locator('[data-cgui-confirm]').first();
    if (await confirmDlg.isVisible({ timeout: 2_500 }).catch(() => false)) {
      await page.keyboard.press('Escape');
      await expect(confirmDlg, '按 Escape 应关闭顶层确认框').toBeHidden({ timeout: 5_000 });
      await expect(pop, '关闭顶层确认框后底层更新浮层必须保持打开（Esc 不穿透）').toBeVisible();
    }
  }

  // 6) 触发 GUI 下载进入「下载中」态，测量按钮宽度差 <=1px；按非 IME Escape 关闭浮层，焦点归还且下载不中断
  const guiAction = pop.locator('[data-testid="update-card-gui"]').getByRole('button', { name: /自动更新|立即更新|一键下载|下载/ }).first();
  await expect(guiAction).toBeVisible({ timeout: 5_000 });
  await guiAction.click();
  await expect(btn).toContainText(/下载|更新中|%/, { timeout: 10_000 });
  const wDownloading = (await btn.boundingBox()).width;
  expect(Math.abs(wDownloading - wHasUpdate), `展开态「有更新 -> 下载中」宽度变化应 <=1px (${wHasUpdate} vs ${wDownloading})`).toBeLessThanOrEqual(1.2);

  await page.keyboard.press('Escape');
  await expect(pop, '按非 IME Escape 应关闭更新浮层').toBeHidden({ timeout: 5_000 });
  const returnedFocus = await page.evaluate(() => document.activeElement?.getAttribute('data-testid') === 'version-update-btn');
  expect(returnedFocus, '关闭浮层后焦点应归还触发器 [data-testid="version-update-btn"]').toBe(true);
  await expect(btn, '关闭浮层后后台下载进度不得中断').toContainText(/下载|更新中|%/);

  // 7) 收起左栏：顶栏左端更新按钮（下载中态宽 <=84px），点击浮层向下弹出且完整落在视口内
  await page.locator('[data-testid="sidebar-toggle"]').first().click();
  await page.waitForTimeout(160);
  const collapsedBtn = page.locator('header[data-cgui="topbar"] [data-testid="version-update-btn"]').first();
  await expect(collapsedBtn, '收起左栏后更新按钮应位于顶栏左端').toBeVisible({ timeout: 5_000 });
  const wCollapsedDl = (await collapsedBtn.boundingBox()).width;
  expect(wCollapsedDl, `收起态非空闲按钮宽应 <=84px，实测 ${wCollapsedDl}`).toBeLessThanOrEqual(84);

  await collapsedBtn.click();
  await expect(pop).toBeVisible({ timeout: 5_000 });
  const popDownAudit = await page.evaluate(() => {
    const b = document.querySelector('header[data-cgui="topbar"] [data-testid="version-update-btn"]');
    const p = document.querySelector('[data-testid="version-update-popover"]');
    const br = b.getBoundingClientRect();
    const pr = p.getBoundingClientRect();
    return {
      belowBtn: pr.top >= br.bottom - 4,
      inViewport: pr.left >= 0 && pr.right <= window.innerWidth + 1 && pr.bottom <= window.innerHeight + 1,
    };
  });
  expect(popDownAudit.belowBtn, '收起左栏顶栏态更新浮层应向下弹出').toBe(true);
  expect(popDownAudit.inViewport, '收起态向下弹出浮层应完整落在视口内不裁切').toBe(true);
  await page.keyboard.press('Escape');

  // 8) 放行下载完成进入「待重启」态：验证收起态非空闲宽度稳定且展开态四态防抖动
  await page.evaluate(() => {
    window.__r325bHoldDl = false;
    if (typeof window.__r325bResolveDl === 'function') window.__r325bResolveDl();
  });
  await expect(collapsedBtn).toContainText('待重启', { timeout: 10_000 });
  const wCollapsedReady = (await collapsedBtn.boundingBox()).width;
  expect(Math.abs(wCollapsedReady - wCollapsedDl), `收起态非空闲三态间宽度差应 <=1px (${wCollapsedDl} vs ${wCollapsedReady})`).toBeLessThanOrEqual(1.2);

  await page.locator('[data-testid="sidebar-toggle"]').first().click();
  await page.waitForTimeout(160);
  const wReady = (await page.locator('[data-testid="version-update-btn"]').first().boundingBox()).width;
  expect(Math.abs(wReady - wIdle), `展开态「版本号 -> 待重启」四态宽度差应 <=1px (${wIdle} vs ${wReady})`).toBeLessThanOrEqual(1.2);

  // 9) 移动端 390×844 抽屉关闭态：经设置搜索唤起更新浮层，通过 body Portal 居中模态呈现且全页最多 1 个浮层、零横向溢出
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(200);
  const mobileMenu = page.getByRole('button', { name: '打开会话列表菜单' }).first();
  await mobileMenu.click();
  await page.getByRole('button', { name: /设置/ }).first().click();
  const mSearch = page.locator('input[data-testid="settings-search"], [data-testid="settings-search"] input').first();
  await expect(mSearch).toBeVisible({ timeout: 8_000 });
  await mSearch.fill('更新');
  const hit = page.locator('[data-testid="settings-search-results"] button, [role="listbox"] button, [role="option"]').first()
    .or(page.getByRole('button', { name: /软件更新|检查更新|更新/ }).first());
  await expect(hit).toBeVisible({ timeout: 5_000 });
  await hit.click();

  await expect(pop, '移动端抽屉关闭态仍应通过 body Portal 弹出更新模态层').toBeVisible({ timeout: 5_000 });
  expect(await page.locator('[data-testid="version-update-popover"]').count(), '移动端全页至多 1 个更新浮层（无双监听双模态）').toBe(1);
  const mobPopRect = await pop.boundingBox();
  expect(mobPopRect.x, '移动端更新模态层左缘应在视口内').toBeGreaterThanOrEqual(0);
  expect(mobPopRect.x + mobPopRect.width, '移动端更新模态层右缘不得溢出 390px').toBeLessThanOrEqual(391);
  await assertNoHorizontalOverflow(page, '移动端居中更新模态');
});

test('T19 [B21] 更新浮层双卡并列、CLI 仅留原生/npm 双按钮且彻底无「更新渠道」单选排 + 存量冲突渠道自动复位与 500 显式报错', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const state = buildUpdaterRouteController();
  state.cliHasUpdate = true;
  state.cliMethod = 'native';
  state.cliChannel = 'npm';
  state.cliExplicit = 'npm'; // 预置存量显式渠道冲突

  await installUpdaterRoutes(page, state);
  await openHome(page, { cleanStorage: true, skipStubUpdates: true });

  const btn = page.locator('[data-testid="version-update-btn"]').first();
  await expect(btn).toBeVisible({ timeout: 10_000 });
  await btn.click();

  const pop = page.locator('[data-testid="version-update-popover"]').first();
  await expect(pop).toBeVisible({ timeout: 5_000 });

  const guiCard = pop.locator('[data-testid="update-card-gui"]');
  const cliCard = pop.locator('[data-testid="update-card-cli"]');
  await expect(guiCard, '更新浮层应呈现 GUI 更新卡片 [data-testid="update-card-gui"]').toBeVisible();
  await expect(cliCard, '更新浮层应呈现 CLI 更新卡片 [data-testid="update-card-cli"]').toBeVisible();

  // CLI 卡片内仅保留原生版与 npm 版双按钮，彻底无「更新渠道」「跟随安装方式(推荐)」单选排
  await expect(cliCard.locator('[data-testid="cli-method-native"]'), 'CLI 卡片应提供原生版按钮').toBeVisible();
  await expect(cliCard.locator('[data-testid="cli-method-npm"]'), 'CLI 卡片应提供 npm 版按钮').toBeVisible();
  const popText = await pop.innerText();
  expect(popText, '浮层中彻底不得残留「更新渠道」冗余单选排').not.toContain('更新渠道');
  expect(popText, '浮层中彻底不得残留「跟随安装方式(推荐)」文案').not.toContain('跟随安装方式(推荐)');

  // 场景 A：存量显式渠道冲突时，打开浮层或发起切换/更新应自动调用 PUT /api/claude-update-channel 复位为跟随安装方式
  if (state.putChannelCalls.length === 0) {
    const cliUpdBtn = cliCard.getByRole('button', { name: /一键更新|立即更新|更新/ }).first();
    if (await cliUpdBtn.isVisible().catch(() => false)) {
      await cliUpdBtn.click();
      const cfm = page.locator('[data-cgui-confirm] button').filter({ hasText: /确定|确认|更新/ }).first();
      if (await cfm.isVisible({ timeout: 1_500 }).catch(() => false)) await cfm.click();
    }
  }
  await expect.poll(() => state.putChannelCalls.length, {
    timeout: 6_000,
    message: '存在存量冲突 updateChannel 时必须自动调用 PUT /api/claude-update-channel 复位跟随安装方式',
  }).toBeGreaterThanOrEqual(1);
  expect(
    state.putChannelCalls[0]?.channel === null || state.putChannelCalls[0]?.channel === '' || state.putChannelCalls[0]?.channel === undefined,
    `复位请求应清空显式渠道（channel: null），实测：${JSON.stringify(state.putChannelCalls[0])}`,
  ).toBe(true);

  // 场景 B：复位接口返回 500 失败时，必须在 CLI 卡片内显式展示错误信息与重试入口，绝不静默吞错或误装旧渠道
  state.cliMethod = 'native';
  state.cliChannel = 'npm';
  state.cliExplicit = 'npm';
  state.putChannelStatus = 500;
  state.putChannelCalls = [];
  state.streamCalls = 0;

  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(btn).toBeVisible({ timeout: 15_000 });
  const later = page.getByRole('button', { name: '稍后', exact: true }).first();
  if (await later.isVisible().catch(() => false)) await later.click();

  await btn.click();
  await expect(cliCard).toBeVisible({ timeout: 5_000 });
  if (state.putChannelCalls.length === 0) {
    const cliUpdBtn = cliCard.getByRole('button', { name: /一键更新|立即更新|更新/ }).first();
    if (await cliUpdBtn.isVisible().catch(() => false)) {
      await cliUpdBtn.click();
      const cfm = page.locator('[data-cgui-confirm] button').filter({ hasText: /确定|确认|更新/ }).first();
      if (await cfm.isVisible({ timeout: 1_500 }).catch(() => false)) await cfm.click();
    }
  }

  await expect.poll(() => state.putChannelCalls.length, { timeout: 6_000 }).toBeGreaterThanOrEqual(1);
  await expect(cliCard, '复位渠道接口失败时 CLI 卡片内必须显式报错').toContainText(/失败|错误|无法|500|复位/, { timeout: 6_000 });
  await expect(cliCard.getByRole('button', { name: /重试/ }).first(), '复位失败时 CLI 卡片内应提供重试入口').toBeVisible({ timeout: 5_000 });
  expect(state.streamCalls, '渠道复位失败时严禁静默继续发起旧渠道安装流').toBe(0);
});

test('T20 [B22] 全路径统一唤起并高亮聚焦更新浮层（新版本弹窗前往更新 + 设置搜索更新/cli + 待聚焦状态消费不残留）', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const state = buildUpdaterRouteController();
  state.guiHasUpdate = true;
  state.cliHasUpdate = true;
  await installUpdaterRoutes(page, state);
  await openHome(page, { cleanStorage: true, skipStubUpdates: true });

  const pop = page.locator('[data-testid="version-update-popover"]').first();

  // 1) 若弹出发现新版本提醒弹窗，点击「前往更新」直接打开更新浮层而非废弃设置更新页
  const goUpdateBtn = page.getByRole('button', { name: /前往更新/ }).first();
  if (await goUpdateBtn.isVisible({ timeout: 6_000 }).catch(() => false)) {
    await goUpdateBtn.click();
    await expect(pop, '点击「前往更新」应直接弹出统一更新浮层').toBeVisible({ timeout: 5_000 });
    expect(await page.locator('[data-testid="settings-tab-updates"]').count(), '不得跳转至已废弃的设置更新页').toBe(0);
    await page.keyboard.press('Escape');
    await expect(pop).toBeHidden({ timeout: 5_000 });
  }

  // 2) 在设置搜索框输入「更新」并点击命中项 → 直接弹出更新浮层
  const search = await openSettingsPanel(page);
  await search.fill('更新');
  const updateHit = page.locator('[data-testid="settings-search-results"] button, [role="listbox"] button, [role="option"]').first()
    .or(page.getByRole('button', { name: /软件更新|检查更新|更新/ }).first());
  await expect(updateHit, '设置搜索「更新」应有命中结果').toBeVisible({ timeout: 5_000 });
  await updateHit.click();
  await expect(pop, '点击设置搜索「更新」命中项应直接弹出更新浮层').toBeVisible({ timeout: 5_000 });
  await page.keyboard.press('Escape');
  await expect(pop).toBeHidden({ timeout: 5_000 });

  // 3) 在设置搜索框输入「cli」点击更新命中项 → 打开浮层并聚焦高亮 update-card-cli
  await search.fill('cli');
  const cliHit = page.locator('[data-testid="settings-search-results"] button, [role="listbox"] button, [role="option"]')
    .filter({ hasText: /CLI|更新|安装/i }).first()
    .or(page.getByRole('button', { name: /Claude Code CLI|CLI 更新/i }).first());
  await expect(cliHit, '设置搜索「cli」应命中 CLI 更新/安装项').toBeVisible({ timeout: 5_000 });
  await cliHit.click();
  await expect(pop, '点击 CLI 更新搜索命中项应弹出更新浮层').toBeVisible({ timeout: 5_000 });
  await expect(pop.locator('[data-testid="update-card-cli"]')).toBeVisible();

  // 关闭后再手动点击触发按钮，确认此前待聚焦状态已被消费清空不残留
  await page.keyboard.press('Escape');
  await expect(pop).toBeHidden({ timeout: 5_000 });
  await page.locator('[data-testid="version-update-btn"]').first().click();
  await expect(pop).toBeVisible({ timeout: 5_000 });
  const staleFocus = await pop.locator('[data-testid="update-card-cli"]').evaluate((el) => el.getAttribute('data-focused') || el.getAttribute('data-highlight') || '');
  expect(staleFocus, '手动重开浮层后不得残留上次聚焦高亮标记').toBe('');
});

test('T21 [B23+B24] 设置面板恰好 7 选项卡按序排列 + 废弃 updates/未知 tab 回退常规 + 常规/会话与其余 5 页分组精确归属', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await openMainSession(page, { cleanStorage: true });

  await openSettingsPanel(page);

  // 1) B23: 恰好 7 选项卡且精确顺序与文案一致、默认激活「常规」、无「更新」选项卡与重复更新卡
  const tabsInfo = await page.evaluate(() => {
    const tabs = [...document.querySelectorAll('[data-testid^="settings-tab-"]')];
    return tabs.map((t) => ({
      id: t.getAttribute('data-testid'),
      text: (t.innerText || '').trim(),
      active: t.getAttribute('aria-selected') === 'true' || t.getAttribute('data-active') === 'true' || t.getAttribute('aria-pressed') === 'true',
    }));
  });
  expect(tabsInfo.length, `设置面板必须恰好有 7 个选项卡，实测：${JSON.stringify(tabsInfo)}`).toBe(7);
  expect(tabsInfo.map((t) => t.id), '7 选项卡 testid 顺序必须精确匹配').toEqual(
    EXPECTED_7_SETTINGS_TABS.map((t) => `settings-tab-${t.key}`),
  );
  expect(tabsInfo.map((t) => t.text), '7 选项卡展示文案必须精确匹配').toEqual(
    EXPECTED_7_SETTINGS_TABS.map((t) => t.label),
  );
  expect(tabsInfo[0].active, '默认打开设置必须激活「常规」选项卡').toBe(true);
  expect(await page.locator('[data-testid="settings-tab-updates"]').count(), '不得存在已移除的「更新」选项卡').toBe(0);
  expect(await page.locator('[data-testid="right-panel-shell"] [data-testid="update-card-gui"]').count(), '设置面板内不得保留重复 GUI 更新卡片').toBe(0);

  // 2) B24: 「常规」页精确包含个人与窗口、系统集成、桌面增强（称呼/关闭窗口/通知/截图热键/完全磁盘访问/同步歌词 lrclib.net）
  const rightPanel = page.locator('[data-testid="right-panel-shell"]').first();
  const generalText = await rightPanel.innerText();
  expect(generalText, '常规页应包含称呼设置').toMatch(/称呼|怎么称呼|昵称/);
  expect(generalText, '常规页应包含关闭窗口行为设置').toMatch(/关闭窗口/);
  expect(generalText, '常规页应包含桌面通知设置').toMatch(/通知/);
  expect(generalText, '常规页应包含全局截图热键设置').toMatch(/截图/);
  expect(generalText, '常规页应包含同步歌词 / lrclib.net 设置').toMatch(/歌词|lrclib\.net/i);
  // 对话头像与生成式界面应迁至「会话」页，不在「常规」页
  expect(await rightPanel.locator('[data-testid="settings-show-chat-avatar-toggle"]').count(), '显示对话头像应迁至「会话」页而非「常规」页').toBe(0);
  expect(await rightPanel.locator('[data-testid="genui-render-toggle"]').count(), '生成式界面开关应迁至「会话」页而非「常规」页').toBe(0);

  // 3) B24: 「会话」页精确包含对话显示与交互（头像、genui、恢复上次会话、worktree、输入预测、图片、跨会话）+ 上下文与引擎
  await page.locator('[data-testid="settings-tab-session"]').click();
  await page.waitForTimeout(150);
  await expect(rightPanel.locator('[data-testid="settings-show-chat-avatar-toggle"]'), '「会话」页应承载显示对话头像开关').toBeVisible();
  await expect(rightPanel.locator('[data-testid="genui-render-toggle"]'), '「会话」页应承载生成式界面开关').toBeVisible();
  const sessionText = await rightPanel.innerText();
  for (const kw of [/恢复上次会话|启动时恢复/, /worktree/i, /输入预测|预测/, /图片/, /跨会话/, /压缩/, /花费/, /快速模型|轻量/, /常驻/, /静默超时|超时/, /缓存/]) {
    expect(sessionText, `「会话」页应包含设置项 ${kw}`).toMatch(kw);
  }

  // 4) 其余 5 页均可正常切换渲染无白屏（「高级」页含回滚点 #set-checkpoints 与原始 settings.json）
  for (const tab of ['permissions', 'hooks', 'network', 'env', 'advanced']) {
    await page.locator(`[data-testid="settings-tab-${tab}"]`).click();
    await page.waitForTimeout(120);
    const bodyLen = (await rightPanel.innerText()).trim().length;
    expect(bodyLen, `设置「${tab}」页不应白屏`).toBeGreaterThan(20);
  }
  await expect(rightPanel.locator('#set-checkpoints'), '「高级」页应承载回滚点占用 #set-checkpoints').toBeAttached();
  const advText = await rightPanel.innerText();
  expect(advText, '「高级」页应包含环境变量/进程/备份/settings.json 等高级项').toMatch(/settings\.json|环境变量|备份|回滚/);

  // 5) 废弃 tab key（updates）与任意未知 key 自动回退「常规」不白屏
  for (const obsoleteKey of ['updates', 'unknown_legacy_tab_999']) {
    await openHome(page, {
      cleanStorage: true,
      initStorage: { 'cgui-settings-tab': obsoleteKey },
    });
    await openSettingsPanel(page);
    const genTab = page.locator('[data-testid="settings-tab-general"]');
    const isGeneralActive = await genTab.evaluate((t) => (
      t.getAttribute('aria-selected') === 'true' || t.getAttribute('data-active') === 'true' || t.getAttribute('aria-pressed') === 'true'
    ));
    expect(isGeneralActive, `废弃或未知 tab key (${obsoleteKey}) 应自动安全回退激活「常规」`).toBe(true);
    expect((await page.locator('[data-testid="right-panel-shell"]').first().innerText()).trim().length).toBeGreaterThan(20);
  }
});

test('T22 [B25+B26] 设置搜索跨页定位（genui→会话/持久化、回滚→高级、更新→浮层）+ 远程页兼容 + 移动端 390×844 零溢出', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await openMainSession(page, { cleanStorage: true });

  const search = await openSettingsPanel(page);

  // 1) 搜索 genui → 自动切「会话」页并高亮 #set-genui → 切换 genui-render-toggle 持久化
  await search.fill('genui');
  const genuiHit = page.locator('[data-testid="settings-search-results"] button, [role="listbox"] button, [role="option"]').first()
    .or(page.getByRole('button', { name: /生成式界面|genui/i }).first());
  await expect(genuiHit, '设置搜索 genui 应出现命中结果').toBeVisible({ timeout: 5_000 });
  await genuiHit.click();

  const sessionTab = page.locator('[data-testid="settings-tab-session"]');
  const sessTabActive = await sessionTab.evaluate((t) => (
    t.getAttribute('aria-selected') === 'true' || t.getAttribute('data-active') === 'true' || t.getAttribute('aria-pressed') === 'true'
  ));
  expect(sessTabActive, '点击 genui 搜索结果应自动切换至「会话」页').toBe(true);
  await expect(page.locator('#set-genui'), '应定位并显示 #set-genui 区块').toBeVisible({ timeout: 5_000 });

  const genuiToggle = page.locator('[data-testid="genui-render-toggle"]').first();
  await expect(genuiToggle).toBeVisible();
  const beforeChecked = await genuiToggle.isChecked();
  await genuiToggle.click();
  await expect.poll(() => genuiToggle.isChecked()).toBe(!beforeChecked);

  // 刷新后验证 genui 开关持久化
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(page.locator('[data-cgui="topbar"]').first()).toBeVisible({ timeout: 15_000 });
  const searchAfter = await openSettingsPanel(page);
  await page.locator('[data-testid="settings-tab-session"]').click();
  await expect(page.locator('[data-testid="genui-render-toggle"]').first(), '刷新后生成式界面开关状态应持久化').toBeChecked({ checked: !beforeChecked });
  // 还原开关
  await page.locator('[data-testid="genui-render-toggle"]').first().click();

  // 2) 搜索「回滚」→ 自动切「高级」页并定位 #set-checkpoints
  await searchAfter.fill('回滚');
  const rollbackHit = page.locator('[data-testid="settings-search-results"] button, [role="listbox"] button, [role="option"]').first()
    .or(page.getByRole('button', { name: /回滚/ }).first());
  await expect(rollbackHit, '设置搜索「回滚」应有命中结果').toBeVisible({ timeout: 5_000 });
  await rollbackHit.click();
  const advTabActive = await page.locator('[data-testid="settings-tab-advanced"]').evaluate((t) => (
    t.getAttribute('aria-selected') === 'true' || t.getAttribute('data-active') === 'true' || t.getAttribute('aria-pressed') === 'true'
  ));
  expect(advTabActive, '点击「回滚」搜索结果应自动切换至「高级」页').toBe(true);
  await expect(page.locator('#set-checkpoints'), '应定位并显示 #set-checkpoints 区块').toBeVisible({ timeout: 5_000 });

  // 3) 搜索「更新」→ 直接弹出统一软件更新浮层
  await searchAfter.fill('更新');
  const updHit = page.locator('[data-testid="settings-search-results"] button, [role="listbox"] button, [role="option"]').first()
    .or(page.getByRole('button', { name: /软件更新|检查更新|更新/ }).first());
  await expect(updHit).toBeVisible({ timeout: 5_000 });
  await updHit.click();
  await expect(page.locator('[data-testid="version-update-popover"]').first(), '点击「更新」搜索结果应直接弹出更新浮层').toBeVisible({ timeout: 5_000 });
  await page.keyboard.press('Escape');

  // 4) B26: 「远程」页正常读取局域网访问与端口配置
  await page.locator('[data-testid="settings-tab-network"]').click();
  await page.waitForTimeout(150);
  const netText = await page.locator('[data-testid="right-panel-shell"]').first().innerText();
  expect(netText, '「远程」页应正常呈现局域网访问与端口相关配置').toMatch(/局域网|端口|远程|隧道|LAN/i);

  // 5) B26: 移动端 390×844 抽屉菜单、顶栏标题、设置全屏页与居中更新模态零溢出
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(200);
  await assertNoHorizontalOverflow(page, '移动端主界面');

  const mobileMenu = page.getByRole('button', { name: '打开会话列表菜单' }).first();
  await expect(mobileMenu).toBeVisible({ timeout: 8_000 });
  await mobileMenu.click();
  await page.waitForTimeout(180);
  await assertNoHorizontalOverflow(page, '移动端抽屉菜单');

  await page.getByRole('button', { name: /设置/ }).first().click();
  await expect(page.locator('[data-testid="settings-tab-network"]').first(), '移动端设置全屏页应可切换全部 7 选项卡').toBeVisible({ timeout: 8_000 });
  await page.locator('[data-testid="settings-tab-network"]').first().click();
  await page.waitForTimeout(150);
  await assertNoHorizontalOverflow(page, '移动端设置远程页');
});
