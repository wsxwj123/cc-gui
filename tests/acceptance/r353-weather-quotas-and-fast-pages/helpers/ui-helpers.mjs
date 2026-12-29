// r353-weather-quotas-and-fast-pages 反脆弱 Playwright UI 纯黑盒公共助手（兼容 Chromium + WebKit）
import { test as base, expect } from '@playwright/test';

const WEBKIT_NAV_ABORT_NOISE = /due to access control checks|cancelled|aborted/i;

export const MOD_KEY = process.platform === 'darwin' ? 'Meta' : 'Control';

export const EXPECTED_9_IMAGE_PRESETS = [
  'openai-gpt-image',
  'google-gemini-image',
  'google-imagen',
  'mj-apimart',
  'mj-proxy-compat',
  'volc-seedream',
  'zhipu-cogview',
  'siliconflow-image',
  'xai-grok-imagine',
];

const expectedConsoleAllowMap = new WeakMap();

export function allowExpectedConsoleError(page, pattern) {
  let list = expectedConsoleAllowMap.get(page);
  if (!list) {
    list = [];
    expectedConsoleAllowMap.set(page, list);
  }
  list.push(pattern);
}

/** 精确 URL 路径边界匹配（使用 (?:\?|$)）。 */
export function urlMatchesPath(url, pathname) {
  const escaped = pathname.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`${escaped}(?:\\?|$)`).test(String(url || ''));
}

export const test = base.extend({
  page: async ({ page }, use) => {
    const pageErrors = [];
    const consoleErrors = [];
    const unhandledRejections = [];
    const nativeDialogs = [];

    page.on('pageerror', (err) => {
      const msg = String((err && err.message) || err);
      if (WEBKIT_NAV_ABORT_NOISE.test(msg)) return;
      pageErrors.push(msg);
    });
    page.on('console', (msg) => {
      if (msg.type() !== 'error') return;
      const text = msg.text();
      if (WEBKIT_NAV_ABORT_NOISE.test(text)) return;
      const allowed = expectedConsoleAllowMap.get(page) || [];
      if (allowed.some((re) => re.test(text))) return;
      consoleErrors.push(text);
    });
    page.on('dialog', async (dlg) => {
      nativeDialogs.push(`${dlg.type()}: ${dlg.message()}`);
      await dlg.dismiss().catch(() => {});
    });

    await page.addInitScript(() => {
      window.__r353Unhandled = [];
      window.addEventListener('unhandledrejection', (ev) => {
        const msg = String(ev?.reason?.message || ev?.reason || 'unhandledrejection');
        if (/due to access control checks|AbortError|aborted/i.test(msg)) return;
        window.__r353Unhandled.push(msg);
      });
    });

    await use(page);

    try {
      const rej = await page.evaluate(() => window.__r353Unhandled || []);
      unhandledRejections.push(...rej);
    } catch { /* 页面已关闭 */ }

    expect(nativeDialogs, '严禁弹出浏览器原生 alert/confirm/prompt').toEqual([]);
    expect(pageErrors, '页面不得出现未捕获异常 (pageerror)').toEqual([]);
    expect(unhandledRejections, '页面不得出现未处理 Promise 拒绝').toEqual([]);
    expect(consoleErrors, '页面不得出现未预期控制台报错 (console.error)').toEqual([]);
  },
});

export { expect };

let bootSeq = 0;

export async function bootApp(page, baseURL, {
  cleanStorage = true,
  initStorage = null,
  stubUpdates = true,
  skipDismissApi = false,
} = {}) {
  if (!skipDismissApi) {
    await fetch(`${baseURL}/api/onboarding/dismiss`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'dismiss' }),
      signal: AbortSignal.timeout(4_000),
    }).catch(() => {});
  }

  if (stubUpdates) {
    await page.route((url) => urlMatchesPath(url.toString(), '/api/version-check'), (route) => route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ currentVersion: '0.2.509', latestVersion: '0.2.509', hasUpdate: false, localBuild: false, assets: [] }),
    }));
    await page.route((url) => urlMatchesPath(url.toString(), '/api/claude-version-check'), (route) => route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        currentVersion: '2.1.358',
        latestVersion: '2.1.358',
        hasUpdate: false,
        installed: true,
        method: 'native',
        path: '/usr/local/bin/claude',
        updateCommand: 'claude upgrade',
        updateChannel: 'native',
        crossChannel: false,
      }),
    }));
    await page.route((url) => urlMatchesPath(url.toString(), '/api/claude-update/status'), (route) => route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ status: 'idle', running: false, log: [] }),
    }));
  }

  bootSeq += 1;
  const seedTag = `__r353_seed_${bootSeq}_${Date.now()}`;
  await page.addInitScript(({ clean, init, tag }) => {
    try {
      if (!sessionStorage.getItem(tag)) {
        sessionStorage.setItem(tag, '1');
        if (clean) localStorage.clear();
        localStorage.setItem('cgui-tour-seen', '1');
        localStorage.setItem('cgui-guide-done', '1');
        localStorage.setItem('cgui_guide_tour_done', '1');
        localStorage.setItem('cgui-onboarding-dismissed', '1');
        localStorage.setItem('cgui-env-dismissed', '1');
        if (init && typeof init === 'object') {
          for (const [k, v] of Object.entries(init)) {
            if (v === null || v === undefined) localStorage.removeItem(k);
            else localStorage.setItem(k, String(v));
          }
        }
      }
    } catch { /* 忽略 */ }
  }, { clean: cleanStorage, init: initStorage, tag: seedTag });

  await page.goto(`${baseURL}/`, { waitUntil: 'domcontentloaded' });
  await expect(
    page.locator('[data-cgui="topbar"], [data-testid="home-focus-shell"], [data-cgui="project-row"]').first(),
    '应用首屏须完成挂载',
  ).toBeVisible({ timeout: 20_000 });
}

export async function openNewChatHome(page) {
  const shell = page.getByTestId('home-focus-shell').first();
  if (await shell.count() > 0 && await shell.isVisible()) return shell;
  const newChatBtn = page.locator('[data-cgui="sidebar"]').getByRole('button', { name: /新建对话/ }).first();
  await expect(newChatBtn, '左侧栏须存在「新建对话」按钮').toBeVisible({ timeout: 10_000 });
  await newChatBtn.click();
  await expect(shell, '点击新建对话须进入新建对话首页 [data-testid="home-focus-shell"]').toBeVisible({ timeout: 12_000 });
  return shell;
}

export async function openSettingsModal(page, tabId = null) {
  const panel = page.getByTestId('settings-modal-panel').first();
  const alreadyOpen = await panel.count() > 0 && await panel.isVisible();
  if (!alreadyOpen) {
    const footer = page.getByTestId('sidebar-footer').first();
    await expect(footer, '左下角底栏须可见').toBeVisible({ timeout: 10_000 });
    const btn = footer.getByRole('button', { name: /设置/ }).first();
    await expect(btn, '左下角「设置」按钮须可见').toBeVisible({ timeout: 8_000 });
    await btn.click();
    await expect(panel, '居中悬浮设置面板 [data-testid="settings-modal-panel"] 须可见').toBeVisible({ timeout: 12_000 });
  }
  if (tabId) {
    const tabBtn = panel.getByTestId(`settings-tab-${tabId}`).first();
    await expect(tabBtn, `设置导航项 settings-tab-${tabId} 须可见`).toBeVisible({ timeout: 8_000 });
    await tabBtn.click();
  }
  return panel;
}

export async function closeSettingsModal(page) {
  const panel = page.getByTestId('settings-modal-panel').first();
  if (await panel.count() === 0 || !(await panel.isVisible())) return;
  const closeBtn = panel.getByTestId('settings-close-btn').first();
  await expect(closeBtn, '设置右上关闭按钮须可见').toBeVisible({ timeout: 8_000 });
  await closeBtn.click();
  await expect(panel, '设置面板关闭后须卸载/隐藏').toBeHidden({ timeout: 8_000 });
}

export async function openImageCanvas(page) {
  const quickImg = page.getByTestId('quick-panel-image').first();
  if (await quickImg.count() > 0 && await quickImg.isVisible()) {
    await quickImg.click();
  } else {
    const moreToggle = page.getByTestId('quick-panels-more').first();
    await expect(moreToggle, '左栏须含展开其余画布按钮 quick-panels-more').toBeVisible({ timeout: 10_000 });
    const moreImg = page.getByTestId('more-panel-image').first();
    if (await moreImg.count() === 0 || !(await moreImg.isVisible())) {
      await moreToggle.click();
    }
    await expect(moreImg, '展开区须含「生图」入口 more-panel-image').toBeVisible({ timeout: 8_000 });
    await moreImg.click();
  }
  const addBtn = page.locator('button[title="新增生图 provider"], button:has-text("新增生图"), button:has-text("新增配置")').first();
  await expect(addBtn, '打开生图画布后须展示新增生图配置入口').toBeVisible({ timeout: 12_000 });
  return addBtn;
}
