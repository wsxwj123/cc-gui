// r377-control-push-updates Playwright 双引擎 UI 纯黑盒辅助（零内部模块导入，零内部层 mock）
import fs from 'node:fs';
import path from 'node:path';
import { test as base, expect } from '@playwright/test';
import { WORKTREE, readAppVersion } from './harness.mjs';

export const DIST_INDEX = path.join(WORKTREE, 'client', 'dist', 'index.html');
export const MOD_KEY = process.platform === 'darwin' ? 'Meta' : 'Control';

const WEBKIT_NAV_ABORT_NOISE = /due to access control checks/i;
const expectedConsoleAllowMap = new WeakMap();
const teardownHooksMap = new WeakMap();

export function allowExpectedConsoleError(page, pattern) {
  let list = expectedConsoleAllowMap.get(page);
  if (!list) {
    list = [];
    expectedConsoleAllowMap.set(page, list);
  }
  list.push(pattern);
}

export function registerTeardown(page, fn) {
  if (!page || typeof fn !== 'function') return;
  let list = teardownHooksMap.get(page);
  if (!list) {
    list = [];
    teardownHooksMap.set(page, list);
  }
  list.push(fn);
}

export function urlMatchesPath(url, pathname) {
  const escaped = pathname.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`${escaped}(?:\\?|$)`).test(String(url || ''));
}

export function ensureFrontendBuilt() {
  expect(
    fs.existsSync(DIST_INDEX),
    `缺少前端静态产物 (${DIST_INDEX})，请经 run.sh 或 cd client && npx vite build 构建`,
  ).toBe(true);
}

/** 统一扩展测试夹具：断言零 pageerror、零 console.error、零 unhandledrejection、零原生弹窗、零 ResizeObserver 环路 */
export const test = base.extend({
  page: async ({ page }, use) => {
    const pageErrors = [];
    const unhandled = [];
    const nativeDialogs = [];
    const resizeLoopErrors = [];
    const consoleErrors = [];

    page.on('pageerror', (err) => {
      const msg = String(err?.message || err);
      if (WEBKIT_NAV_ABORT_NOISE.test(msg)) return;
      if (/ResizeObserver loop/i.test(msg)) resizeLoopErrors.push(msg);
      pageErrors.push(msg);
    });
    page.on('console', (msg) => {
      if (msg.type() !== 'error') return;
      const text = msg.text();
      if (WEBKIT_NAV_ABORT_NOISE.test(text)) return;
      if (/ResizeObserver loop/i.test(text)) {
        resizeLoopErrors.push(text);
        return;
      }
      const allowed = expectedConsoleAllowMap.get(page) || [];
      if (allowed.some((re) => re.test(text))) return;
      consoleErrors.push(text);
    });
    page.on('dialog', async (dlg) => {
      nativeDialogs.push(`${dlg.type()}: ${dlg.message()}`);
      await dlg.dismiss().catch(() => {});
    });

    await page.addInitScript(() => {
      window.__r377Unhandled = [];
      window.__r377ResizeLoop = [];
      window.addEventListener('unhandledrejection', (ev) => {
        const msg = String(ev?.reason?.message || ev?.reason || 'unhandledrejection');
        if (/due to access control checks/i.test(msg)) return;
        window.__r377Unhandled.push(msg);
      });
      window.addEventListener('error', (ev) => {
        const msg = String(ev?.message || '');
        if (/ResizeObserver loop/i.test(msg)) window.__r377ResizeLoop.push(msg);
      });
    });

    let assertErr = null;
    try {
      await use(page);

      try {
        const res = await page.evaluate(() => ({
          unhandled: window.__r377Unhandled || [],
          resizeLoop: window.__r377ResizeLoop || [],
        }));
        unhandled.push(...res.unhandled);
        resizeLoopErrors.push(...res.resizeLoop);
      } catch { /* 页面已关闭 */ }

      expect(nativeDialogs, '严禁弹出浏览器原生 alert/confirm/prompt').toEqual([]);
      expect(resizeLoopErrors, '严禁出现 ResizeObserver 环路告警').toEqual([]);
      expect(pageErrors, '页面运行期间不得出现未捕获异常 (pageerror)').toEqual([]);
      expect(unhandled, '页面运行期间不得出现未处理 Promise 拒绝').toEqual([]);
      expect(consoleErrors, '页面运行期间不得出现未预期 console.error').toEqual([]);
    } catch (err) {
      assertErr = err;
    } finally {
      try {
        const pages = page.context().pages();
        for (const p of pages) {
          if (!p.isClosed()) await p.close().catch(() => {});
        }
      } catch {
        if (!page.isClosed()) await page.close().catch(() => {});
      }

      const hooks = teardownHooksMap.get(page) || [];
      teardownHooksMap.delete(page);
      for (let i = hooks.length - 1; i >= 0; i -= 1) {
        try {
          await hooks[i]();
        } catch { /* 逐项容错，保证全部回收 */ }
      }
    }

    if (assertErr) throw assertErr;
  },
});

export { expect };

let bootSeq = 0;

/**
 * 引导应用首屏。
 * - versionCheckResponse: 覆盖浏览器访问 /api/version-check 的返回值（默认无更新）
 * - controlFeedHandler: 可选覆盖浏览器 GET /api/control-feed 的响应，便于确定性验证 §4 前端渲染
 */
export async function bootApp(page, baseURL, {
  cleanStorage = true,
  waitShell = true,
  versionCheckResponse = null,
  controlFeedHandler = null,
} = {}) {
  const ver = readAppVersion();
  const verPayload = versionCheckResponse || {
    currentVersion: ver,
    latestVersion: ver,
    hasUpdate: false,
    localBuild: true,
    assets: [],
  };

  await page.route((url) => urlMatchesPath(url.toString(), '/api/version-check'), (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    headers: { 'cache-control': 'no-store' },
    body: JSON.stringify(verPayload),
  }));
  await page.route((url) => urlMatchesPath(url.toString(), '/api/claude-version-check'), (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ currentVersion: '2.1.358', latestVersion: '2.1.358', hasUpdate: false, installed: true }),
  }));
  await page.route((url) => urlMatchesPath(url.toString(), '/api/claude-update/status'), (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ status: 'idle', running: false, log: [] }),
  }));

  if (typeof controlFeedHandler === 'function') {
    await page.route((url) => urlMatchesPath(url.toString(), '/api/control-feed'), async (route) => {
      if (route.request().method() !== 'GET') {
        await route.continue();
        return;
      }
      await controlFeedHandler(route);
    });
  }

  bootSeq += 1;
  const seedTag = `__r377_seed_${bootSeq}_${Date.now()}`;
  await page.addInitScript(({ clean, tag }) => {
    try {
      if (!sessionStorage.getItem(tag)) {
        sessionStorage.setItem(tag, '1');
        if (clean) localStorage.clear();
        localStorage.setItem('cgui-tour-seen', '1');
        localStorage.setItem('cgui-guide-done', '1');
        localStorage.setItem('cgui_guide_tour_done', '1');
        localStorage.setItem('cgui-onboarding-dismissed', '1');
        localStorage.setItem('cgui-env-dismissed', '1');
      }
    } catch { /* 忽略 */ }
  }, { clean: cleanStorage, tag: seedTag });

  await page.goto(`${baseURL}/`, { waitUntil: 'domcontentloaded' });
  if (waitShell) {
    await expect(
      page.locator('[data-cgui="topbar"], [data-cgui="sidebar"]').first(),
      '应用首屏须完成挂载',
    ).toBeVisible({ timeout: 20_000 });
    await page.waitForTimeout(200);
  }
}

export async function openSettingsModal(page) {
  const modal = page.locator('[data-testid="settings-modal-panel"]').first();
  if (!(await modal.isVisible().catch(() => false))) {
    await page.keyboard.press(`${MOD_KEY}+,`);
    if (!(await modal.isVisible().catch(() => false))) {
      const btn = page.getByRole('button', { name: /^设置$|打开设置/ }).first();
      await expect(btn, '顶部/侧栏须有打开设置按钮').toBeVisible({ timeout: 10_000 });
      await btn.click();
    }
    await expect(modal, '设置中心 [data-testid="settings-modal-panel"] 须可见').toBeVisible({ timeout: 10_000 });
  }
  return modal;
}

/** 打开设置中心「通知」页并定位推送更新配置区 */
export async function openNotificationsSettingsTab(page) {
  const modal = await openSettingsModal(page);
  const notifTab = modal.locator('[data-testid^="settings-tab-"], [role="tab"], button').filter({ hasText: /^通知$/ }).first();
  await expect(notifTab, '设置中心须包含「通知」页签').toBeVisible({ timeout: 10_000 });
  await notifTab.click();
  await expect(
    modal.getByRole('switch').first(),
    '「通知」页须展示推送总开关',
  ).toBeVisible({ timeout: 10_000 });
  return modal;
}

export function buildFeedSnapshot(overrides = {}) {
  return {
    ok: true,
    enabled: true,
    configured: true,
    sourceKind: 'custom',
    status: 'ok',
    lastFetchedAt: Date.now(),
    errorCode: null,
    motd: null,
    announcement: null,
    release: null,
    dismissed: { motd: [], announcement: [], release: [] },
    ...overrides,
  };
}

export async function fulfillControlFeed(route, snapshot) {
  await route.fulfill({
    status: 200,
    contentType: 'application/json',
    headers: { 'cache-control': 'no-store' },
    body: JSON.stringify(snapshot),
  });
}

export async function isControlDisabled(locator) {
  return locator.evaluate((el) => (
    el.disabled === true
    || el.readOnly === true
    || el.getAttribute('aria-disabled') === 'true'
    || Boolean(el.closest('fieldset[disabled]'))
  ));
}

export async function isSwitchChecked(locator) {
  return locator.evaluate((el) => (
    el.getAttribute('aria-checked') === 'true' || el.checked === true
  ));
}

/** 根据日期偏移生成 YYYY-MM-DD（本机时区） */
export function localDateIso(offsetDays = 0) {
  const d = new Date();
  d.setDate(d.getDate() + offsetDays);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}
