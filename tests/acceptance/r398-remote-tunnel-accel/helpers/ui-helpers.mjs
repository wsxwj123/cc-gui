// r398-remote-tunnel-accel 纯黑盒 Playwright UI 助手（零内部源码导入）
import { test as base, expect } from '@playwright/test';
import { PROTECTED_PORTS } from './harness.mjs';

const WEBKIT_NAV_ABORT_NOISE = /due to access control checks/i;
const expectedConsoleAllowMap = new WeakMap();

export function allowExpectedConsoleError(page, pattern) {
  let list = expectedConsoleAllowMap.get(page);
  if (!list) {
    list = [];
    expectedConsoleAllowMap.set(page, list);
  }
  list.push(pattern);
}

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
    const protectedHits = [];
    const unexpectedExternal = [];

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
    page.on('request', (req) => {
      const url = req.url();
      if (!/^https?:\/\//i.test(url)) return;
      try {
        const parsed = new URL(url);
        const host = parsed.hostname.toLowerCase();
        const port = Number(parsed.port || (parsed.protocol === 'https:' ? 443 : 80));
        if (['127.0.0.1', 'localhost', '::1', '[::1]'].includes(host)) {
          if (PROTECTED_PORTS.has(port)) protectedHits.push(`${req.method()} ${url}`);
          return;
        }
        unexpectedExternal.push(`${req.method()} ${url}`);
      } catch { /* ignore */ }
    });

    await page.addInitScript(() => {
      window.__r398Unhandled = [];
      window.addEventListener('unhandledrejection', (ev) => {
        const msg = String(ev?.reason?.message || ev?.reason || 'unhandledrejection');
        if (/due to access control checks/i.test(msg)) return;
        window.__r398Unhandled.push(msg);
      });
    });

    await use(page);

    try {
      const rej = await page.evaluate(() => window.__r398Unhandled || []);
      unhandledRejections.push(...rej);
    } catch { /* page closed */ }

    expect(nativeDialogs, '严禁触发浏览器原生 alert/confirm/prompt 弹窗').toEqual([]);
    expect(pageErrors, '页面不得出现未捕获异常 (pageerror)').toEqual([]);
    expect(unhandledRejections, '页面不得出现未处理 Promise 拒绝').toEqual([]);
    expect(protectedHits, '严禁触碰受保护本地端口（含 6677）').toEqual([]);
    expect(unexpectedExternal, '验收期间严禁发起任何外网请求').toEqual([]);
    expect(consoleErrors, '页面不得出现未预期控制台报错').toEqual([]);
  },
});

export { expect };

let seedSeq = 0;

export async function seedClientCleanStorage(page, { clean = true } = {}) {
  seedSeq += 1;
  const tag = `__r398_seed_${seedSeq}_${Date.now()}`;
  await page.addInitScript(({ doClean, t }) => {
    try {
      if (!sessionStorage.getItem(t)) {
        sessionStorage.setItem(t, '1');
        if (doClean) localStorage.clear();
        localStorage.setItem('cgui-tour-seen', '1');
        localStorage.setItem('cgui-guide-done', '1');
        localStorage.setItem('cgui_guide_tour_done', '1');
        localStorage.setItem('cgui-onboarding-dismissed', '1');
        localStorage.setItem('cgui-env-dismissed', '1');
      }
    } catch { /* ignore */ }
  }, { doClean: clean, t: tag });
}

export async function bootWorkbench(page, baseURL, { cleanStorage = true, mockVersionCheck = true } = {}) {
  if (mockVersionCheck) {
    for (const api of ['/api/version-check', '/api/claude-version-check', '/api/claude-update/status']) {
      await page.route((u) => urlMatchesPath(u.toString(), api), (route) => route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ hasUpdate: false, localBuild: true, status: 'idle', running: false, log: [] }),
      }));
    }
  }
  await seedClientCleanStorage(page, { clean: cleanStorage });
  await page.goto(`${baseURL}/`, { waitUntil: 'domcontentloaded' });
  await expect(
    page.locator('[data-cgui="topbar"], [data-testid="home-focus-shell"], [data-cgui="project-row"]').first(),
    '工作台首屏须完成挂载',
  ).toBeVisible({ timeout: 20_000 });
}

export async function ensureProjectExpanded(page, workspaceName) {
  const projRow = workspaceName
    ? page.locator('[data-cgui="project-row"]').filter({ hasText: workspaceName }).first()
    : page.locator('[data-cgui="project-row"]').first();
  await expect(projRow, `侧栏须展示工作区 ${workspaceName || ''}`).toBeVisible({ timeout: 15_000 });
  if ((await projRow.getAttribute('aria-expanded')) === 'false') {
    await projRow.click();
    await page.waitForTimeout(120);
  }
  return projRow;
}

export async function openSessionByTitle(page, titleText, { workspaceName = null, waitText = null } = {}) {
  await ensureProjectExpanded(page, workspaceName);
  const row = page.locator('[data-cgui="session-row"]').filter({ hasText: titleText }).first();
  await expect(row, `侧栏须可见会话「${titleText}」`).toBeVisible({ timeout: 15_000 });
  await row.click();
  if (waitText) {
    await expect(page.getByText(waitText).first(), `会话内容须呈现「${waitText}」`).toBeVisible({ timeout: 15_000 });
  }
  return row;
}

export async function waitImgDecoded(imgLocator, label, timeout = 12_000) {
  await expect(imgLocator, `${label} 须可见`).toBeVisible({ timeout });
  await expect.poll(
    () => imgLocator.evaluate((el) => Boolean(el.complete && el.naturalWidth > 0)),
    { timeout, message: `${label} 须成功解码 (naturalWidth > 0)` },
  ).toBe(true);
}
