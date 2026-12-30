// r363-sdk-thin-shell-sandbox-import Playwright UI 双引擎纯黑盒辅助（零内部模块导入，零内部层 Mock）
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

/**
 * 注册页面级资源清理钩子（如 srv.stop / proxy.close）。
 * 严格在测试主体与全部页面错误断言完成并关闭页面后按 LIFO 顺序执行，
 * 避免提前停服导致页面活跃 /ws 断开污染 console.error。
 */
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

/** 统一扩展测试夹具：严格断言零 pageerror、零 console.error、零 unhandledrejection、零原生弹窗、零 ResizeObserver 环路 */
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
      window.__r363Unhandled = [];
      window.__r363ResizeLoop = [];
      window.addEventListener('unhandledrejection', (ev) => {
        const msg = String(ev?.reason?.message || ev?.reason || 'unhandledrejection');
        if (/due to access control checks/i.test(msg)) return;
        window.__r363Unhandled.push(msg);
      });
      window.addEventListener('error', (ev) => {
        const msg = String(ev?.message || '');
        if (/ResizeObserver loop/i.test(msg)) window.__r363ResizeLoop.push(msg);
      });
    });

    let assertErr = null;
    try {
      await use(page);

      try {
        const res = await page.evaluate(() => ({
          unhandled: window.__r363Unhandled || [],
          resizeLoop: window.__r363ResizeLoop || [],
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
      // 先关闭页面切断活跃 /ws 与后台轮询，再按 LIFO 顺序停止代理与后端服务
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

export async function bootApp(page, baseURL, {
  cleanStorage = true,
  initStorage = null,
  skipDismissApi = false,
  waitShell = true,
} = {}) {
  if (!skipDismissApi) {
    await fetch(`${baseURL}/api/onboarding/dismiss`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'dismiss' }),
      signal: AbortSignal.timeout(4_000),
    }).catch(() => {});
  }

  await page.route((url) => urlMatchesPath(url.toString(), '/api/version-check'), (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ currentVersion: '0.3.363', latestVersion: '0.3.363', hasUpdate: false, localBuild: true, assets: [] }),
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
  const seedTag = `__r363_seed_${bootSeq}_${Date.now()}`;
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
            else localStorage.setItem(k, typeof v === 'string' ? v : JSON.stringify(v));
          }
        }
      }
    } catch { /* 忽略 */ }
  }, { clean: cleanStorage, init: initStorage, tag: seedTag });

  await page.goto(`${baseURL}/`, { waitUntil: 'domcontentloaded' });
  if (waitShell) {
    await expect(
      page.locator('[data-cgui="topbar"], [data-cgui="sidebar"], [data-cgui="project-row"]').first(),
      '应用首屏须完成挂载',
    ).toBeVisible({ timeout: 20_000 });
    await page.waitForTimeout(200);
  }
}

export async function ensureProjectExpanded(page, workspaceName = null) {
  const projRow = workspaceName
    ? page.locator('[data-cgui="project-row"]').filter({ hasText: workspaceName }).first()
    : page.locator('[data-cgui="project-row"]').first();
  await expect(projRow, `侧栏须显示工作区 ${workspaceName || '(首个)'}`).toBeVisible({ timeout: 15_000 });
  const expanded = await projRow.getAttribute('aria-expanded');
  if (expanded !== 'true') {
    await projRow.click();
    await page.waitForTimeout(120);
  }
  return projRow;
}

export async function ensureProjectCollapsed(page, workspaceName) {
  const projRow = page.locator('[data-cgui="project-row"]').filter({ hasText: workspaceName }).first();
  await expect(projRow, `侧栏须显示工作区 ${workspaceName}`).toBeVisible({ timeout: 15_000 });
  const expanded = await projRow.getAttribute('aria-expanded');
  if (expanded === 'true') {
    await projRow.click();
    await page.waitForTimeout(120);
  }
  await expect(projRow, `工作区 ${workspaceName} 须处于折叠态`).toHaveAttribute('aria-expanded', 'false', { timeout: 6_000 });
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

export function composerInputOf(scope) {
  return scope.locator('[data-cgui="composer-input"], [data-cgui="composer"] textarea, [data-cgui="chat-input"] textarea').first();
}

export async function sendMessageInScope(scope, text) {
  const input = composerInputOf(scope);
  await expect(input, '目标窗格输入框须可见').toBeVisible({ timeout: 12_000 });
  await input.click();
  await input.fill(text);
  await input.press('Enter');
  return input;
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

export async function switchSidebarArchiveView(page, mode = 'archived') {
  const sidebar = page.locator('[data-cgui="sidebar"]').first();
  const exactViewBtn = sidebar.getByTestId('sidebar-view-menu-btn').first();
  const viewBtn = (await exactViewBtn.count()) > 0
    ? exactViewBtn
    : sidebar.getByRole('button', { name: /筛选|视图|排序/ }).first();
  await expect(viewBtn, '侧栏须提供筛选/视图菜单按钮').toBeVisible({ timeout: 8_000 });
  await viewBtn.click();

  const anyMenu = page.locator('[data-testid="sidebar-view-menu-popover"], [role="menu"]').first();
  await expect(anyMenu, '点击视图菜单按钮后须展开筛选菜单弹层').toBeVisible({ timeout: 6_000 });
  const exactPopover = page.locator('[data-testid="sidebar-view-menu-popover"]').first();
  const menuPopover = (await exactPopover.isVisible().catch(() => false))
    ? exactPopover
    : page.locator('[role="menu"]').first();

  const targetLabel = mode === 'archived' ? /仅看已归档|已归档/ : /仅看活跃|全部活跃|活跃会话|默认/;
  const opt = menuPopover
    .locator('[role="menuitem"], [role="menuitemradio"], button')
    .filter({ hasText: targetLabel })
    .first();
  await expect(opt, `筛选菜单弹层须提供「${mode === 'archived' ? '仅看已归档' : '活跃会话'}」选项`).toBeVisible({ timeout: 6_000 });
  await opt.click();
  await page.keyboard.press('Escape').catch(() => {});
  await page.waitForTimeout(150);
}

export async function dispatchImeTab(locator) {
  await locator.evaluate((el) => {
    const ev1 = new KeyboardEvent('keydown', { key: 'Tab', code: 'Tab', isComposing: true, bubbles: true, cancelable: true });
    Object.defineProperty(ev1, 'keyCode', { value: 229 });
    el.dispatchEvent(ev1);
    const ev2 = new KeyboardEvent('keydown', { key: 'Process', code: 'Tab', isComposing: true, bubbles: true, cancelable: true });
    Object.defineProperty(ev2, 'keyCode', { value: 229 });
    el.dispatchEvent(ev2);
  });
}

export async function stopAllActiveChats(baseURL) {
  const r = await fetch(`${baseURL}/api/agents/active`).then((res) => res.json()).catch(() => null);
  const agents = Array.isArray(r?.agents) ? r.agents : [];
  for (const a of agents) {
    if (a?.kind === 'chat-process' && a.pid !== undefined && a.pid !== null) {
      await fetch(`${baseURL}/api/chat/${encodeURIComponent(String(a.pid))}/stop`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ hard: true, allTasks: true }),
      }).catch(() => {});
    }
  }
}
