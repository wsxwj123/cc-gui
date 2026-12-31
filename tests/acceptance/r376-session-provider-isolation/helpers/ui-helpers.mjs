// r376-session-provider-isolation Playwright 双引擎 UI 纯黑盒辅助（零内部模块导入，零内部层 mock）
import fs from 'node:fs';
import path from 'node:path';
import { test as base, expect } from '@playwright/test';
import { WORKTREE, readAppVersion } from './harness.mjs';

export const DIST_INDEX = path.join(WORKTREE, 'client', 'dist', 'index.html');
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

export function ensureFrontendBuilt() {
  expect(
    fs.existsSync(DIST_INDEX),
    `缺少前端静态产物 (${DIST_INDEX})，请经 run.sh 或 cd client && npx vite build 构建`,
  ).toBe(true);
}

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
      window.__r376Unhandled = [];
      window.__r376ResizeLoop = [];
      window.addEventListener('unhandledrejection', (ev) => {
        const msg = String(ev?.reason?.message || ev?.reason || 'unhandledrejection');
        if (/due to access control checks/i.test(msg)) return;
        window.__r376Unhandled.push(msg);
      });
      window.addEventListener('error', (ev) => {
        const msg = String(ev?.message || '');
        if (/ResizeObserver loop/i.test(msg)) window.__r376ResizeLoop.push(msg);
      });
    });

    let assertErr = null;
    try {
      await use(page);
      try {
        const res = await page.evaluate(() => ({
          unhandled: window.__r376Unhandled || [],
          resizeLoop: window.__r376ResizeLoop || [],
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
        for (const p of page.context().pages()) {
          if (!p.isClosed()) await p.close().catch(() => {});
        }
      } catch {
        if (!page.isClosed()) await page.close().catch(() => {});
      }
      const hooks = teardownHooksMap.get(page) || [];
      teardownHooksMap.delete(page);
      for (let i = hooks.length - 1; i >= 0; i -= 1) {
        try { await hooks[i](); } catch { /* 逐项容错 */ }
      }
    }
    if (assertErr) throw assertErr;
  },
});

export { expect };

export async function bootApp(page, baseURL, { cleanStorage = true } = {}) {
  const ver = readAppVersion();
  await page.route('**/api/version-check', (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ currentVersion: ver, latestVersion: ver, hasUpdate: false, localBuild: true, assets: [] }),
  }));
  await page.route('**/api/claude-version-check', (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ currentVersion: '2.1.358', latestVersion: '2.1.358', hasUpdate: false, installed: true }),
  }));
  await page.route('**/api/claude-update/status', (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ status: 'idle', running: false, log: [] }),
  }));

  await page.addInitScript((clean) => {
    try {
      if (clean) localStorage.clear();
      localStorage.setItem('cgui-tour-seen', '1');
      localStorage.setItem('cgui-guide-done', '1');
      localStorage.setItem('cgui_guide_tour_done', '1');
      localStorage.setItem('cgui-onboarding-dismissed', '1');
      localStorage.setItem('cgui-env-dismissed', '1');
    } catch { /* 忽略 */ }
  }, cleanStorage);

  await page.goto(`${baseURL}/`, { waitUntil: 'domcontentloaded' });
  await expect(
    page.locator('[data-cgui="topbar"], [data-cgui="sidebar"]').first(),
    '应用首屏须完成挂载',
  ).toBeVisible({ timeout: 20_000 });
  await page.waitForTimeout(200);
}

export async function dismissOverlays(page) {
  for (let round = 0; round < 3; round += 1) {
    let hit = false;
    for (const label of ['已知晓', '关闭指引', '跳过', '以后再说', '知道了']) {
      const btn = page.getByRole('button', { name: label, exact: true }).first();
      if (await btn.isVisible().catch(() => false)) {
        await btn.click().catch(() => {});
        await page.waitForTimeout(100);
        hit = true;
      }
    }
    if (!hit) break;
  }
}

export async function openSeededSession(page, baseURL, sess) {
  await bootApp(page, baseURL, { cleanStorage: true });
  const projRow = page.locator('[data-cgui="project-row"]').filter({ hasText: sess.wsName }).first();
  await expect(projRow, `工作区树应包含 ${sess.wsName}`).toBeVisible({ timeout: 25_000 });
  await dismissOverlays(page);
  await projRow.scrollIntoViewIfNeeded();
  if ((await projRow.getAttribute('aria-expanded')) !== 'true') {
    await projRow.click();
  }
  const sessRow = page.locator('[data-cgui="session-row"]').filter({ hasText: sess.title }).first();
  await expect(sessRow, `应列出目标会话 ${sess.title}`).toBeVisible({ timeout: 15_000 });
  await sessRow.scrollIntoViewIfNeeded();
  await sessRow.click();
  await page.waitForTimeout(300);
}

// r381 起单会话服务商入口并入输入框左下角模型卡片（服务商 → 模型 → 思考强度）。
// 先收起已打开的卡片（Esc 逐级退回并关闭），再点开 scope 内的模型按钮，返回卡片顶层「服务商」行。
export async function openSessionProviderControl(scope) {
  const page = typeof scope.page === 'function' ? scope.page() : scope;
  const hub = page.locator('[data-testid="model-hub-popover"]');
  for (let i = 0; i < 3 && await hub.first().isVisible().catch(() => false); i += 1) {
    await page.keyboard.press('Escape');
    await page.waitForTimeout(80);
  }
  const modelBtn = scope.locator('[data-cgui="model-selector"] button').first();
  await expect(modelBtn, '输入框模型区须提供模型卡片入口').toBeVisible({ timeout: 10_000 });
  await modelBtn.click();
  const trigger = page.getByTestId('model-provider-row');
  await expect(trigger, '模型卡片须提供「服务商」行（跟随全局 / 指定服务商）').toBeVisible({ timeout: 10_000 });
  return trigger;
}

export function sessionProviderOption(page, name) {
  return page.getByRole('menuitemradio', { name })
    .or(page.getByRole('option', { name }))
    .first();
}

export async function isControlDisabled(locator) {
  return locator.evaluate((el) => (
    el.disabled === true
    || el.readOnly === true
    || el.getAttribute('aria-disabled') === 'true'
    || Boolean(el.closest('fieldset[disabled]'))
  ));
}
