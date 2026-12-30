// r372-input-ai-predict Playwright UI 双引擎纯黑盒辅助（零内部模块导入，零内部层 Mock）
import fs from 'node:fs';
import path from 'node:path';
import { test as base, expect } from '@playwright/test';
import { WORKTREE } from './harness.mjs';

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
      window.__r372Unhandled = [];
      window.__r372ResizeLoop = [];
      window.addEventListener('unhandledrejection', (ev) => {
        const msg = String(ev?.reason?.message || ev?.reason || 'unhandledrejection');
        if (/due to access control checks/i.test(msg)) return;
        window.__r372Unhandled.push(msg);
      });
      window.addEventListener('error', (ev) => {
        const msg = String(ev?.message || '');
        if (/ResizeObserver loop/i.test(msg)) window.__r372ResizeLoop.push(msg);
      });
    });

    let assertErr = null;
    try {
      await use(page);

      try {
        const res = await page.evaluate(() => ({
          unhandled: window.__r372Unhandled || [],
          resizeLoop: window.__r372ResizeLoop || [],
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

export async function bootApp(page, baseURL, { cleanStorage = true, waitShell = true, localStorageEntries = null } = {}) {
  await page.route((url) => urlMatchesPath(url.toString(), '/api/version-check'), (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ currentVersion: '0.3.372', latestVersion: '0.3.372', hasUpdate: false, localBuild: true, assets: [] }),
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

  bootSeq += 1;
  const seedTag = `__r372_seed_${bootSeq}_${Date.now()}`;
  await page.addInitScript(({ clean, tag, entries }) => {
    try {
      if (!sessionStorage.getItem(tag)) {
        sessionStorage.setItem(tag, '1');
        if (clean) localStorage.clear();
        localStorage.setItem('cgui-tour-seen', '1');
        localStorage.setItem('cgui-guide-done', '1');
        localStorage.setItem('cgui_guide_tour_done', '1');
        localStorage.setItem('cgui-onboarding-dismissed', '1');
        localStorage.setItem('cgui-env-dismissed', '1');
        if (entries && typeof entries === 'object') {
          for (const [k, v] of Object.entries(entries)) {
            localStorage.setItem(k, String(v));
          }
        }
      }
    } catch { /* 忽略 */ }
  }, { clean: cleanStorage, tag: seedTag, entries: localStorageEntries });

  await page.goto(`${baseURL}/`, { waitUntil: 'domcontentloaded' });
  if (waitShell) {
    await expect(
      page.locator('[data-cgui="topbar"], [data-cgui="sidebar"], [data-cgui="project-row"]').first(),
      '应用首屏须完成挂载',
    ).toBeVisible({ timeout: 20_000 });
    await page.waitForTimeout(200);
  }
}

export function composerInputOf(scope) {
  return scope.locator('[data-cgui="composer-input"], [data-cgui="composer"] textarea, [data-cgui="chat-input"] textarea').first();
}

export function suggestionPillOf(scope, suggestionText) {
  return scope.locator('button, [role="button"]')
    .filter({ hasText: suggestionText })
    .first();
}

export async function ensureProjectExpanded(page, workspaceName = null) {
  const projRow = workspaceName
    ? page.locator('[data-cgui="project-row"]').filter({ hasText: workspaceName }).first()
    : page.locator('[data-cgui="project-row"]').first();
  await expect(projRow, `侧栏须显示工作区 ${workspaceName || '(首个)'}`).toBeVisible({ timeout: 15_000 });
  if ((await projRow.getAttribute('aria-expanded')) !== 'true') {
    await projRow.click();
    await page.waitForTimeout(120);
  }
  return projRow;
}

export async function openSessionByTitle(page, titleText, { workspaceName = null, waitText = null } = {}) {
  await ensureProjectExpanded(page, workspaceName);
  const row = page.locator('[data-cgui="session-row"]').filter({ hasText: titleText }).first();
  await expect(row, `展开工作区后须显示会话「${titleText}」`).toBeVisible({ timeout: 15_000 });
  await row.click();
  await expect(composerInputOf(page), '打开会话后输入区须可见').toBeVisible({ timeout: 15_000 });
  if (waitText) {
    await expect(page.getByText(waitText).first(), `会话正文须包含「${waitText}」`).toBeVisible({ timeout: 15_000 });
  }
  return row;
}

export async function openSettingsModal(page) {
  const modal = page.locator('[data-testid="settings-modal-panel"]').first();
  if (!(await modal.isVisible().catch(() => false))) {
    await page.keyboard.press(`${MOD_KEY}+,`);
    if (!(await modal.isVisible().catch(() => false))) {
      const btn = page.getByRole('button', { name: /^设置$|打开设置/ }).first();
      if (await btn.isVisible().catch(() => false)) await btn.click();
    }
    await expect(modal, '设置中心 [data-testid="settings-modal-panel"] 须可见').toBeVisible({ timeout: 10_000 });
  }
  return modal;
}

/** 遍历设置中心可见页签，定位包含「输入预测增强」配置区的面板 */
export async function openInputPredictSettingsSection(page) {
  const modal = await openSettingsModal(page);
  const sectionPattern = /输入预测增强/;
  if (await modal.getByText(sectionPattern).first().isVisible().catch(() => false)) {
    return modal;
  }
  const tabs = modal.locator('[data-testid^="settings-tab-"], [role="tab"]');
  const count = await tabs.count();
  for (let i = 0; i < count; i += 1) {
    const tab = tabs.nth(i);
    if (!(await tab.isVisible().catch(() => false))) continue;
    await tab.click();
    await page.waitForTimeout(120);
    if (await modal.getByText(sectionPattern).first().isVisible().catch(() => false)) {
      return modal;
    }
  }
  await expect(modal.getByText(sectionPattern).first(), '设置中心须提供「输入预测增强」配置区块').toBeVisible({ timeout: 8_000 });
  return modal;
}

export async function selectSplitCount(page, n) {
  const splitBtn = page.locator('[data-cgui="topbar"]').getByRole('button', { name: /分屏/ }).first();
  await expect(splitBtn, '顶栏「分屏」按钮须可见').toBeVisible({ timeout: 10_000 });
  await splitBtn.click();
  const opt = page.locator(`[data-testid="pane-count-${n}"]`).first();
  if ((await opt.count()) > 0 && (await opt.isVisible().catch(() => false))) {
    await opt.click();
  } else {
    const dlg = page.getByRole('dialog').filter({ hasText: /分屏/ }).first();
    await expect(dlg).toBeVisible({ timeout: 6_000 });
    await dlg.getByRole('button', { name: String(n), exact: true }).first().click();
  }
  await expect(page.getByTestId('pane'), `分屏窗格数须为 ${n}`).toHaveCount(n, { timeout: 10_000 });
  return page.getByTestId('pane');
}
