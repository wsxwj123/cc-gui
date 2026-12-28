// r335b-tray-icon-and-quit 纯黑盒前端 Playwright 验收测试（T08–T13）
// 依据：.devflow/r335b-tray-icon-and-quit-接口.md（§2, §3.1–§3.3, §5）
// 覆盖：普通浏览器模式与 8 关键词搜索直达、桌面桥接模式与 macOS/Windows 平台指引文案、
//       并发点击防乱序与迟到初始 GET 保护、403/500 报错回滚与自动清除、
//       应用内二次确认对话框无障碍/默认聚焦取消/Enter&取消&Esc&遮罩零误退出、
//       确认精确触发 1 次 quit_app / 提交中防连点禁用 / 退出失败恢复与报错展示。
import fs from 'node:fs';
import path from 'node:path';
import { test as base, expect } from '@playwright/test';
import { WORKTREE, startIsolatedServer } from './helpers.mjs';

const DIST_INDEX = path.join(WORKTREE, 'client', 'dist', 'index.html');

const test = base.extend({
  page: async ({ page }, use) => {
    const pageErrors = [];
    const nativeDialogs = [];
    const externalRequests = [];
    page.on('pageerror', (err) => pageErrors.push(String(err?.message || err)));
    page.on('dialog', async (dialog) => {
      nativeDialogs.push(`${dialog.type()}: ${dialog.message()}`);
      await dialog.dismiss().catch(() => {});
    });
    page.on('request', (req) => {
      const url = req.url();
      if (!/^(https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:|\/)|data:|blob:|about:|chrome-extension:)/i.test(url)) {
        externalRequests.push(url);
      }
    });
    await use(page);
    expect(nativeDialogs, '严禁触发浏览器原生 alert/confirm/prompt 弹窗').toEqual([]);
    expect(pageErrors, '页面不应出现未捕获异常 (pageerror)').toEqual([]);
    expect(externalRequests, '本地验收期间不应产生任何外网请求').toEqual([]);
  },
});

test.beforeAll(() => {
  expect(
    fs.existsSync(DIST_INDEX),
    `前端静态产物不存在 (${DIST_INDEX})，请先在工作树运行 cd client && npx vite build`,
  ).toBe(true);
});

const MAC_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';
const WIN_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';

async function installInitScripts(page, { desktopBridge = false, platform = null } = {}) {
  await page.addInitScript(({ enableBridge, plat }) => {
    try {
      localStorage.setItem('cgui-tour-seen', '1');
      localStorage.setItem('cgui-env-dismissed', '1');
    } catch { /* 忽略 */ }

    if (plat === 'mac' || plat === 'win') {
      const targetPlatform = plat === 'mac' ? 'MacIntel' : 'Win32';
      const targetUa = plat === 'mac'
        ? 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36'
        : 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';
      for (const target of [Navigator.prototype, navigator]) {
        try { Object.defineProperty(target, 'platform', { get: () => targetPlatform, configurable: true }); } catch { /* 忽略 */ }
        try { Object.defineProperty(target, 'userAgent', { get: () => targetUa, configurable: true }); } catch { /* 忽略 */ }
      }
    }

    if (enableBridge) {
      const cbs = new Map();
      let seq = 0;
      const calls = [];
      let quitMode = 'resolve'; // 'resolve' | 'reject' | 'pending'
      let quitError = '模拟桌面壳退出失败';
      const pendingResolvers = [];

      window.__r335bQuitCalls = calls;
      window.__r335bSetQuitMode = (mode, errMsg) => {
        quitMode = mode;
        if (errMsg) quitError = errMsg;
      };
      window.__r335bFinishPendingQuit = (shouldReject = false, errMsg = '') => {
        const entry = pendingResolvers.shift();
        if (!entry) return false;
        if (shouldReject) entry.reject(new Error(errMsg || quitError));
        else entry.resolve(null);
        return true;
      };
      window.__r335bPendingQuitCount = () => pendingResolvers.length;

      window.__TAURI_INTERNALS__ = {
        transformCallback(cb) { seq += 1; cbs.set(seq, cb); return seq; },
        unregisterCallback(id) { cbs.delete(id); },
        async invoke(cmd, args) {
          if (cmd === 'quit_app') {
            calls.push({ cmd, args: args ?? null, ts: Date.now() });
            if (quitMode === 'reject') {
              throw new Error(quitError);
            }
            if (quitMode === 'pending') {
              return new Promise((resolve, reject) => {
                pendingResolvers.push({ resolve, reject });
              });
            }
            return null;
          }
          if (cmd === 'plugin:event|listen') return 1;
          return null;
        },
        convertFileSrc: (p) => p,
        metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main' } },
      };
    }
  }, { enableBridge: desktopBridge, plat: platform });
}

async function prepareApp(page, baseURL, opts = {}) {
  // 配合隔离 prefs.json 的 onboardingCompleted:true，再经公开接口关闭首启向导，防止遮挡交互
  await page.request.post(`${baseURL}/api/onboarding/dismiss`, {
    data: { mode: 'dismiss' },
  }).catch(() => {});
  await installInitScripts(page, opts);
  for (const api of ['**/api/version-check', '**/api/claude-version-check']) {
    await page.route(api, (r) => r.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ hasUpdate: false, localBuild: true }),
    }));
  }
  await page.goto(baseURL, { waitUntil: 'domcontentloaded' });
  await expect(
    page.locator('[data-cgui="settings-btn"], [data-cgui="panel-dock"], [data-cgui="topbar"]').first(),
    '页面主入口应完成首屏挂载',
  ).toBeVisible({ timeout: 20_000 });
  for (const label of ['关闭指引', '跳过', '稍后', '知道了', '已知晓']) {
    const btn = page.getByRole('button', { name: label, exact: true }).first();
    if (await btn.isVisible().catch(() => false)) {
      await btn.click().catch(() => {});
      await page.waitForTimeout(100);
    }
  }
}

async function openSettingsGeneral(page) {
  const searchBox = page.getByPlaceholder(/搜索设置/).first();
  if (!(await searchBox.isVisible().catch(() => false))) {
    const settingsBtn = page.locator('[data-cgui="settings-btn"]').first();
    if (await settingsBtn.isVisible().catch(() => false)) {
      await settingsBtn.click();
    } else {
      await page.keyboard.press(process.platform === 'darwin' ? 'Meta+0' : 'Control+0');
    }
    await expect(searchBox, '应成功打开设置面板并显示设置搜索框').toBeVisible({ timeout: 12_000 });
  }
  const section = page.locator('#set-close-behavior');
  await expect(section, '设置面板默认「常规」页签内应可见 #set-close-behavior 区块').toBeVisible({ timeout: 10_000 });
  return { searchBox, section };
}

test('T08 [UI·普通浏览器模式与 8 关键词搜索直达] 3 选项切换持久化、8 个关键词均命中定位、无退出按钮（含托管后端普通浏览器态）', async ({ page }) => {
  const srv = await startIsolatedServer({ tag: 'ui-t08-browser' });
  const managedSrv = await startIsolatedServer({ tag: 'ui-t08-managed-backend', managedByShell: true });
  try {
    await prepareApp(page, srv.baseURL, { desktopBridge: false });
    const { searchBox, section } = await openSettingsGeneral(page);

    // 1) 公开测试锚点：3 枚原生 <button>、准确文案与初始 aria-pressed="true"（ask）
    const optAsk = section.locator('[data-testid="close-behavior-option-ask"]');
    const optMin = section.locator('[data-testid="close-behavior-option-minimize"]');
    const optQuit = section.locator('[data-testid="close-behavior-option-quit"]');
    await expect(optAsk).toBeVisible();
    await expect(optMin).toBeVisible();
    await expect(optQuit).toBeVisible();

    for (const [loc, expectedLabel] of [
      [optAsk, '每次询问'],
      [optMin, '最小化到托盘'],
      [optQuit, '完全退出'],
    ]) {
      expect(await loc.evaluate((el) => el.tagName)).toBe('BUTTON');
      await expect(loc).toContainText(expectedLabel);
    }

    await expect(optAsk).toHaveAttribute('aria-pressed', 'true');
    await expect(optMin).toHaveAttribute('aria-pressed', 'false');
    await expect(optQuit).toHaveAttribute('aria-pressed', 'false');

    // 2) 普通网页浏览器下绝不渲染「完全退出应用」按钮，且说明涵盖后台服务及其全部子进程
    await expect(page.locator('[data-testid="close-behavior-quit-now"]')).toHaveCount(0);
    const descText = await section.innerText();
    expect(descText, '说明文案须明确告知「完全退出」会结束后台服务及其全部子进程').toMatch(/后台服务/);
    expect(descText, '说明文案须提及全部子进程').toMatch(/子进程/);

    // 3) 设置搜索框全部 8 个契约关键词均可命中并定位到 #set-close-behavior
    const keywords = ['关闭', '最小化', '退出', '窗口', '托盘', 'tray', '通知区', '菜单栏'];
    const otherTab = page.getByRole('tab', { name: /^网络$/ })
      .or(page.getByRole('button', { name: '网络', exact: true }))
      .first();

    for (const kw of keywords) {
      if (await otherTab.isVisible().catch(() => false)) {
        await otherTab.click();
        await expect(section).toBeHidden({ timeout: 5_000 });
      }
      await searchBox.fill(kw);
      const hit = page.getByRole('button', { name: /关闭窗口行为|关闭窗口/ }).first();
      await expect(hit, `设置搜索「${kw}」必须命中「关闭窗口行为」条目`).toBeVisible({ timeout: 6_000 });
      await hit.click();
      await expect(section, `点击搜索关键词「${kw}」命中项后应定位到 #set-close-behavior`).toBeVisible({ timeout: 6_000 });
    }
    await searchBox.fill('');

    // 4) 切换 minimize → quit → 刷新持久化校验
    await optMin.click();
    await expect(optMin).toHaveAttribute('aria-pressed', 'true');
    await expect(optAsk).toHaveAttribute('aria-pressed', 'false');
    expect((await srv.api('GET', '/api/prefs/close-behavior')).json).toEqual({ behavior: 'minimize' });

    await optQuit.click();
    await expect(optQuit).toHaveAttribute('aria-pressed', 'true');
    expect((await srv.api('GET', '/api/prefs/close-behavior')).json).toEqual({ behavior: 'quit' });

    await page.reload({ waitUntil: 'domcontentloaded' });
    await openSettingsGeneral(page);
    await expect(page.locator('[data-testid="close-behavior-option-quit"]')).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('[data-testid="close-behavior-quit-now"]')).toHaveCount(0);

    // 5) 即便后台由桌面壳托管启动（managedByShell=true），从普通浏览器访问仍绝不渲染退出按钮
    await prepareApp(page, managedSrv.baseURL, { desktopBridge: false });
    await openSettingsGeneral(page);
    await expect(page.locator('[data-testid="close-behavior-quit-now"]')).toHaveCount(0);
  } finally {
    await srv.stop();
    await managedSrv.stop();
  }
});

test('T09 [UI·桌面客户端模式与平台说明文案] 桌面桥接下渲染「完全退出应用」按钮并分别校验 macOS 与 Windows 平台指引文案', async ({ browser }) => {
  const srv = await startIsolatedServer({ tag: 'ui-t09-platform', managedByShell: true });
  const macCtx = await browser.newContext({ viewport: { width: 1360, height: 900 }, userAgent: MAC_UA });
  const winCtx = await browser.newContext({ viewport: { width: 1360, height: 900 }, userAgent: WIN_UA });
  try {
    // 1) macOS 桌面模式
    const macPage = await macCtx.newPage();
    const macErrors = [];
    macPage.on('pageerror', (e) => macErrors.push(String(e?.message || e)));
    await prepareApp(macPage, srv.baseURL, { desktopBridge: true, platform: 'mac' });
    const { section: macSection } = await openSettingsGeneral(macPage);

    const macQuitBtn = macSection.locator('[data-testid="close-behavior-quit-now"]');
    await expect(macQuitBtn, '桌面模式下必须渲染「完全退出应用」按钮').toBeVisible();
    expect(await macQuitBtn.evaluate((el) => el.tagName)).toBe('BUTTON');
    await expect(macQuitBtn).toHaveText(/完全退出应用/);
    await expect(macQuitBtn).toBeEnabled();

    const macText = await macSection.innerText();
    expect(macText, 'macOS 区块说明须指引顶部菜单栏图标').toMatch(/顶部菜单栏/);
    expect(macText, 'macOS 区块说明须提及 Dock 与 ⌘Q').toMatch(/Dock/i);
    expect(macText, 'macOS 区块说明须包含 ⌘Q').toMatch(/⌘\s*Q/);
    expect(macText, 'macOS 区块说明须告知退出会结束后台服务及其全部子进程').toMatch(/后台服务/);
    expect(macText).toMatch(/子进程/);
    expect(macErrors).toEqual([]);

    // 2) Windows 桌面模式
    const winPage = await winCtx.newPage();
    const winErrors = [];
    winPage.on('pageerror', (e) => winErrors.push(String(e?.message || e)));
    await prepareApp(winPage, srv.baseURL, { desktopBridge: true, platform: 'win' });
    const { section: winSection } = await openSettingsGeneral(winPage);

    const winQuitBtn = winSection.locator('[data-testid="close-behavior-quit-now"]');
    await expect(winQuitBtn, 'Windows 桌面模式下必须渲染「完全退出应用」按钮').toBeVisible();
    await expect(winQuitBtn).toHaveText(/完全退出应用/);

    const winText = await winSection.innerText();
    expect(winText, 'Windows 区块说明须指引系统托盘图标').toMatch(/系统托盘/);
    expect(winText, 'Windows 区块说明须包含右键「完全退出 CC-GUI」').toMatch(/完全退出 CC-GUI/);
    expect(winText, 'Windows 区块说明须说明任务栏右键「关闭窗口」与点击窗口关闭按钮等效').toMatch(/任务栏/);
    expect(winText).toMatch(/关闭窗口/);
    expect(winText, 'Windows 区块说明须告知退出会结束后台服务及其全部子进程').toMatch(/后台服务/);
    expect(winText).toMatch(/子进程/);
    expect(winErrors).toEqual([]);
  } finally {
    await macCtx.close();
    await winCtx.close();
    await srv.stop();
  }
});

test('T10 [UI·并发切换防乱序与迟到初始 GET 保护] 过期成功/失败响应不覆盖最新选择，迟到初始 GET 不覆盖用户切换', async ({ page }) => {
  const srv = await startIsolatedServer({ tag: 'ui-t10-race' });
  try {
    // ── 子场景 A：初始 GET 晚于用户手动切换返回，不得覆盖用户刚选的新模式 ──
    let releaseInitialGet = null;
    let initialGetIntercepted = false;
    let putMode = 'passthrough'; // 'passthrough' | 'delay-first-ok' | 'delay-first-500'
    let pendingStalePut = null;
    let delayedPutSeen = 0;

    await page.route('**/api/prefs/close-behavior', async (route) => {
      const req = route.request();
      if (req.method() === 'GET' && !initialGetIntercepted) {
        initialGetIntercepted = true;
        await new Promise((resolve) => { releaseInitialGet = resolve; });
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          headers: { 'Cache-Control': 'no-store, no-cache, must-revalidate', Pragma: 'no-cache' },
          body: JSON.stringify({ behavior: 'ask' }),
        });
        return;
      }
      if (req.method() === 'PUT' && putMode === 'delay-first-ok' && delayedPutSeen === 0) {
        delayedPutSeen += 1;
        const body = req.postDataJSON();
        await new Promise((resolve) => { pendingStalePut = resolve; });
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ ok: true, behavior: body.behavior }),
        });
        return;
      }
      if (req.method() === 'PUT' && putMode === 'delay-first-500' && delayedPutSeen === 0) {
        delayedPutSeen += 1;
        await new Promise((resolve) => { pendingStalePut = resolve; });
        await route.fulfill({
          status: 500,
          contentType: 'application/json',
          body: JSON.stringify({ error: '过期请求模拟写盘失败' }),
        });
        return;
      }
      await route.continue();
    });

    await prepareApp(page, srv.baseURL, { desktopBridge: false });
    const { section } = await openSettingsGeneral(page);
    const optAsk = section.locator('[data-testid="close-behavior-option-ask"]');
    const optMin = section.locator('[data-testid="close-behavior-option-minimize"]');
    const optQuit = section.locator('[data-testid="close-behavior-option-quit"]');
    const errBox = section.locator('[data-testid="close-behavior-error"]');

    // 等待初始 GET 确实已经发出并被挂起，用户在它返回前点击 minimize
    await expect.poll(() => Boolean(releaseInitialGet), { timeout: 8_000 }).toBe(true);
    await optMin.click();
    await expect(optMin).toHaveAttribute('aria-pressed', 'true');
    // 此时再放行迟到的初始 GET（带旧值 ask）
    releaseInitialGet();
    await page.waitForTimeout(300);
    await expect(optMin, '迟到的初始 GET(ask) 绝不可覆盖用户已选中的 minimize').toHaveAttribute('aria-pressed', 'true');
    await expect(optAsk).toHaveAttribute('aria-pressed', 'false');

    // ── 子场景 B：早发 PUT(ask) 晚于新 PUT(quit) 返回 200，过期响应须被忽略 ──
    putMode = 'delay-first-ok';
    delayedPutSeen = 0;
    pendingStalePut = null;
    await optAsk.click();
    await expect.poll(() => Boolean(pendingStalePut), { timeout: 6_000 }).toBe(true);
    await optQuit.click();
    await expect(optQuit).toHaveAttribute('aria-pressed', 'true');
    // 放行早发的 ask 成功响应
    pendingStalePut();
    await page.waitForTimeout(300);
    await expect(optQuit, '迟到的旧 PUT(ask) 成功响应绝不可覆盖最新选择 quit').toHaveAttribute('aria-pressed', 'true');
    await expect(optAsk).toHaveAttribute('aria-pressed', 'false');
    await expect(errBox).toBeHidden();

    // ── 子场景 C：早发 PUT(minimize) 晚于新 PUT(ask) 返回 500 失败，既不回滚也不误显错误 ──
    putMode = 'delay-first-500';
    delayedPutSeen = 0;
    pendingStalePut = null;
    await optMin.click();
    await expect.poll(() => Boolean(pendingStalePut), { timeout: 6_000 }).toBe(true);
    await optAsk.click();
    await expect(optAsk).toHaveAttribute('aria-pressed', 'true');
    // 放行早发的 minimize 500 错误响应
    pendingStalePut();
    await page.waitForTimeout(300);
    await expect(optAsk, '迟到的旧 PUT(minimize) 失败响应绝不可回滚最新选择 ask').toHaveAttribute('aria-pressed', 'true');
    await expect(errBox, '过期失败响应绝不可误触发错误提示').toBeHidden();
  } finally {
    await srv.stop();
  }
});

test('T11 [UI·服务端报错回滚与错误自动清除] PUT 返回 403 / 500 回滚上次确认值并显示错误，后续成功自动清除', async ({ page }) => {
  const srv = await startIsolatedServer({ tag: 'ui-t11-rollback' });
  try {
    await srv.api('PUT', '/api/prefs/close-behavior', { behavior: 'quit' });

    let nextFail = null;
    await page.route('**/api/prefs/close-behavior', async (route) => {
      if (route.request().method() === 'PUT' && nextFail) {
        const cfg = nextFail;
        nextFail = null;
        await route.fulfill({
          status: cfg.status,
          contentType: 'application/json',
          body: JSON.stringify(cfg.body),
        });
        return;
      }
      await route.continue();
    });

    await prepareApp(page, srv.baseURL, { desktopBridge: false });
    const { section } = await openSettingsGeneral(page);
    const optAsk = section.locator('[data-testid="close-behavior-option-ask"]');
    const optMin = section.locator('[data-testid="close-behavior-option-minimize"]');
    const optQuit = section.locator('[data-testid="close-behavior-option-quit"]');
    const errBox = section.locator('[data-testid="close-behavior-error"]');

    await expect(optQuit).toHaveAttribute('aria-pressed', 'true');
    await expect(errBox).toBeHidden();

    // 1) 403 TUNNEL_SCOPE_RESTRICTED 回滚至 quit 并展示错误提示
    nextFail = {
      status: 403,
      body: { ok: false, code: 'TUNNEL_SCOPE_RESTRICTED', error: '当前公网权限档禁止修改关闭窗口行为' },
    };
    await optMin.click();
    await expect(errBox, 'PUT 返回 403 时应展示 [data-testid="close-behavior-error"]').toBeVisible();
    expect((await errBox.innerText()).trim().length).toBeGreaterThan(0);
    await expect(optQuit, 'PUT 403 失败后选中态必须回滚为上次确认值 quit').toHaveAttribute('aria-pressed', 'true');
    await expect(optMin).toHaveAttribute('aria-pressed', 'false');

    // 2) 500 写盘失败同样回滚至 quit 并保留错误提示
    nextFail = {
      status: 500,
      body: { error: '磁盘写入失败' },
    };
    await optAsk.click();
    await expect(errBox, 'PUT 返回 500 时应展示内联错误提示').toBeVisible();
    await expect(optQuit, 'PUT 500 失败后选中态必须回滚为 quit').toHaveAttribute('aria-pressed', 'true');
    await expect(optAsk).toHaveAttribute('aria-pressed', 'false');

    // 3) 恢复正常后点击 minimize 成功，错误提示自动清除且真实落盘
    await optMin.click();
    await expect(optMin).toHaveAttribute('aria-pressed', 'true');
    await expect(optQuit).toHaveAttribute('aria-pressed', 'false');
    await expect(errBox, '下一次有效操作成功后错误提示须自动清除').toBeHidden();
    expect((await srv.api('GET', '/api/prefs/close-behavior')).json).toEqual({ behavior: 'minimize' });
  } finally {
    await srv.stop();
  }
});

test('T12 [UI·「完全退出应用」确认框无障碍与取消路径] 模态框默认聚焦取消钮防误按 Enter，取消/Esc/遮罩均不触发 quit_app', async ({ page }) => {
  const srv = await startIsolatedServer({ tag: 'ui-t12-dialog-cancel', managedByShell: true });
  try {
    await prepareApp(page, srv.baseURL, { desktopBridge: true, platform: 'mac' });
    const { section } = await openSettingsGeneral(page);

    const quitNowBtn = section.locator('[data-testid="close-behavior-quit-now"]');
    const confirmRoot = page.locator('[data-cgui-confirm="1"]').first();
    const quitDialog = page.locator('[data-testid="close-behavior-quit-dialog"]').first();
    const dialogRoleNode = page.locator('[data-testid="close-behavior-quit-dialog"][role="dialog"], [data-cgui-confirm="1"][role="dialog"]').first();
    const cancelBtn = page.locator('[data-testid="close-behavior-quit-dialog-cancel"]');
    const confirmBtn = page.locator('[data-testid="close-behavior-quit-dialog-confirm"]');

    // 1) 点击「完全退出应用」→ 按钮立即禁用 + 弹出应用内模态对话框 + 默认聚焦取消钮
    await quitNowBtn.click();
    await expect(quitNowBtn, '弹窗打开后「完全退出应用」按钮应立即进入禁用防连点态').toBeDisabled();
    await expect(confirmRoot, '应渲染 [data-cgui-confirm="1"] 确认对话框').toBeVisible();
    await expect(quitDialog, '应渲染 [data-testid="close-behavior-quit-dialog"]').toBeVisible();
    await expect(dialogRoleNode, '模态确认框须具备 role="dialog"').toBeVisible();
    await expect(dialogRoleNode).toHaveAttribute('aria-modal', 'true');

    const dlgText = await quitDialog.innerText();
    expect(dlgText, '确认框须明确告知退出会结束后台服务及其全部子进程').toMatch(/后台服务/);
    expect(dlgText).toMatch(/子进程/);

    await expect(cancelBtn).toBeVisible();
    await expect(confirmBtn).toBeVisible();
    expect(await cancelBtn.evaluate((el) => el.tagName)).toBe('BUTTON');
    expect(await confirmBtn.evaluate((el) => el.tagName)).toBe('BUTTON');
    await expect(cancelBtn).toHaveText('取消');
    await expect(confirmBtn).toHaveText('完全退出');
    await expect(cancelBtn, '默认焦点必须位于「取消」按钮以防误按 Enter 退出').toBeFocused();

    // 路径①：直接按 Enter（因聚焦在「取消」钮）→ 关闭对话框、恢复可用、零次 quit_app
    await page.keyboard.press('Enter');
    await expect(quitDialog).toBeHidden();
    await expect(quitNowBtn).toBeEnabled();
    expect(await page.evaluate(() => window.__r335bQuitCalls.length)).toBe(0);

    // 路径②：再次打开后点击「取消」按钮 → 关闭对话框、恢复可用、零次 quit_app
    await quitNowBtn.click();
    await expect(quitDialog).toBeVisible();
    await expect(quitNowBtn).toBeDisabled();
    await cancelBtn.click();
    await expect(quitDialog).toBeHidden();
    await expect(quitNowBtn).toBeEnabled();
    expect(await page.evaluate(() => window.__r335bQuitCalls.length)).toBe(0);

    // 路径③：再次打开后按 Esc → 关闭对话框、恢复可用、零次 quit_app
    await quitNowBtn.click();
    await expect(quitDialog).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(quitDialog).toBeHidden();
    await expect(quitNowBtn).toBeEnabled();
    expect(await page.evaluate(() => window.__r335bQuitCalls.length)).toBe(0);

    // 路径④：再次打开后点击遮罩背景 → 关闭对话框、恢复可用、零次 quit_app
    await quitNowBtn.click();
    await expect(quitDialog).toBeVisible();
    const box = await quitDialog.boundingBox();
    const vp = page.viewportSize() || { width: 1360, height: 900 };
    expect(box, '确认框应具有有效几何尺寸').not.toBeNull();
    const maskX = box.x > 20 ? 12 : Math.min(vp.width - 12, box.x + box.width + 20);
    const maskY = box.y > 20 ? 12 : Math.min(vp.height - 12, box.y + box.height + 20);
    await page.mouse.click(maskX, maskY);
    await expect(quitDialog).toBeHidden();
    await expect(quitNowBtn).toBeEnabled();
    expect(await page.evaluate(() => window.__r335bQuitCalls.length)).toBe(0);
  } finally {
    await srv.stop();
  }
});

test('T13 [UI·「完全退出应用」确认触发、提交防连点与失败恢复] 确认精确调用 1 次 quit_app，异常解除禁用并展示错误，重试成功清除错误', async ({ page }) => {
  const srv = await startIsolatedServer({ tag: 'ui-t13-quit-confirm', managedByShell: true });
  try {
    await prepareApp(page, srv.baseURL, { desktopBridge: true, platform: 'mac' });
    const { section } = await openSettingsGeneral(page);

    const quitNowBtn = section.locator('[data-testid="close-behavior-quit-now"]');
    const errBox = section.locator('[data-testid="close-behavior-error"]');
    const quitDialog = page.locator('[data-testid="close-behavior-quit-dialog"]').first();
    const confirmBtn = page.locator('[data-testid="close-behavior-quit-dialog-confirm"]');

    // 1) 配置 quit_app 为挂起态以观测提交中防连点禁用，随后返回异常验证恢复
    await page.evaluate(() => window.__r335bSetQuitMode('pending', '桌面退出权限被拒绝'));
    await quitNowBtn.click();
    await expect(quitDialog).toBeVisible();
    await confirmBtn.click();

    await expect(quitDialog, '点击「完全退出」后应关闭对话框').toBeHidden();
    await expect.poll(() => page.evaluate(() => window.__r335bQuitCalls.length), { timeout: 6_000 }).toBe(1);
    const firstCall = await page.evaluate(() => window.__r335bQuitCalls[0]);
    expect(firstCall.cmd).toBe('quit_app');
    // 提交中按钮保持禁用防连点
    await expect(quitNowBtn, 'quit_app 进行中「完全退出应用」按钮须保持禁用防连点').toBeDisabled();

    // 触发首次 quit_app 失败：须解除禁用态并经 close-behavior-error 展示失败提示
    await page.evaluate(() => window.__r335bFinishPendingQuit(true, '桌面退出失败(测试)'));
    await expect(quitNowBtn, 'quit_app 返回异常后必须解除按钮禁用态').toBeEnabled({ timeout: 6_000 });
    await expect(errBox, 'quit_app 返回异常后必须展示 [data-testid="close-behavior-error"]').toBeVisible();
    expect((await errBox.innerText()).trim().length).toBeGreaterThan(0);

    // 2) 重试并让 quit_app 成功：精确再触发 1 次（总计 2 次），并清除内联错误提示
    await page.evaluate(() => window.__r335bSetQuitMode('resolve'));
    await quitNowBtn.click();
    await expect(quitDialog).toBeVisible();
    await confirmBtn.click();
    await expect(quitDialog).toBeHidden();
    await expect.poll(() => page.evaluate(() => window.__r335bQuitCalls.length), { timeout: 6_000 }).toBe(2);
    await expect(errBox, '有效退出操作成功后内联错误提示应清除').toBeHidden();
  } finally {
    await srv.stop();
  }
});
