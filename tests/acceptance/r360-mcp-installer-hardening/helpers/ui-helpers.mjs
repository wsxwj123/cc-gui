// r360-mcp-installer-hardening 纯黑盒 Playwright UI 公共助手（零内部模块导入，零内部层 Mock）
import { test as base, expect } from '@playwright/test';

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
      window.__r360Unhandled = [];
      window.addEventListener('unhandledrejection', (ev) => {
        const msg = String(ev?.reason?.message || ev?.reason || 'unhandledrejection');
        if (/due to access control checks/i.test(msg)) return;
        window.__r360Unhandled.push(msg);
      });
    });

    await use(page);

    try {
      const rej = await page.evaluate(() => window.__r360Unhandled || []);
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

export async function bootApp(page, baseURL, { cleanStorage = true, skipDismissApi = false } = {}) {
  if (!skipDismissApi) {
    await fetch(`${baseURL}/api/onboarding/dismiss`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'dismiss' }),
      signal: AbortSignal.timeout(4_000),
    }).catch(() => {});
  }

  // 屏蔽与本套件无关的远端版本更新外联请求，保持纯离线稳定
  await page.route((url) => urlMatchesPath(url.toString(), '/api/version-check'), (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ currentVersion: '0.3.360', latestVersion: '0.3.360', hasUpdate: false, localBuild: false, assets: [] }),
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

  bootSeq += 1;
  const seedTag = `__r360_seed_${bootSeq}_${Date.now()}`;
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
    } catch { /* ignore */ }
  }, { clean: cleanStorage, tag: seedTag });

  await page.goto(`${baseURL}/`, { waitUntil: 'domcontentloaded' });
  await expect(
    page.locator('[data-cgui="topbar"], [data-testid="home-focus-shell"], [data-cgui="project-row"], [data-testid="sidebar-footer"]').first(),
    '应用首屏须完成挂载',
  ).toBeVisible({ timeout: 20_000 });
}

export async function openMcpSettingsTab(page) {
  const panel = page.getByTestId('settings-modal-panel').first();
  const alreadyOpen = (await panel.count()) > 0 && await panel.isVisible();
  if (!alreadyOpen) {
    const footer = page.getByTestId('sidebar-footer').first();
    await expect(footer, '左下角底栏须可见').toBeVisible({ timeout: 10_000 });
    const btn = footer.getByRole('button', { name: /设置/ }).first();
    await expect(btn, '左下角「设置」按钮须可见').toBeVisible({ timeout: 8_000 });
    await btn.click();
    await expect(panel, '居中设置弹窗须可见').toBeVisible({ timeout: 12_000 });
  }

  // 进入「扩展」分类
  const extNav = panel.locator('[data-testid^="settings-tab-"], nav button, aside button')
    .filter({ hasText: /^\s*扩展\s*$/ })
    .first();
  await expect(extNav, '设置导航须包含「扩展」').toBeVisible({ timeout: 8_000 });
  await extNav.click();

  // 切到「MCP」子页签
  const mcpTab = panel.getByRole('tab', { name: 'MCP', exact: true }).first()
    .or(panel.getByRole('button', { name: 'MCP', exact: true }).first());
  await expect(mcpTab, '「扩展」页须展示「MCP」子页签').toBeVisible({ timeout: 8_000 });
  await mcpTab.click();
  await page.waitForTimeout(150);
  return panel;
}

export async function openAddMcpModal(page, panel) {
  const headerAddBtn = panel.locator('h3, h4, header, div')
    .filter({ hasText: /MCP\s*服务器/ })
    .getByRole('button', { name: /^添加$|\+\s*添加|添加\s*MCP|添加服务器/i })
    .first();
  const fallbackAddBtn = panel.getByRole('button', { name: /^添加$|添加\s*MCP|添加服务器|\+\s*添加/i }).first();
  const addBtn = headerAddBtn.or(fallbackAddBtn).first();
  await expect(addBtn, 'MCP 页须展示添加服务器按钮').toBeVisible({ timeout: 8_000 });
  await addBtn.click();

  // 添加表单可能渲染为独立覆层或设置面板外侧浮层，按「添加 MCP 服务器」标题向上定位表单根容器
  const headingText = page.getByText(/添加\s*MCP\s*服务器/).last();
  await expect(headingText, '点击添加后须打开「添加 MCP 服务器」表单').toBeVisible({ timeout: 8_000 });
  const formRoot = page.locator('div, section, form, [role="dialog"]')
    .filter({ hasText: /添加\s*MCP\s*服务器/ })
    .filter({ has: page.getByRole('button', { name: /^取消$/ }) })
    .last();
  if ((await formRoot.count()) > 0 && await formRoot.isVisible().catch(() => false)) {
    return formRoot;
  }
  return page.locator('body');
}

export async function selectBuiltinTemplate(container, templateLabelRe) {
  // 1) 兼容原生 <select> 快速模板下拉框（扫描其中 <option> 文本匹配目标模板）
  const selects = container.locator('select');
  const selCount = await selects.count();
  for (let i = 0; i < selCount; i += 1) {
    const sel = selects.nth(i);
    if (!(await sel.isVisible().catch(() => false))) continue;
    const matchedValue = await sel.evaluate((el, patSrc) => {
      const re = new RegExp(patSrc.source, patSrc.flags);
      for (const opt of el.options) {
        if (re.test(opt.textContent || '') || re.test(opt.value || '')) return opt.value;
      }
      return null;
    }, { source: templateLabelRe.source, flags: templateLabelRe.flags });
    if (matchedValue !== null) {
      await sel.selectOption(matchedValue);
      await container.page().waitForTimeout(180);
      return sel;
    }
  }

  // 2) 兼容卡片/按钮/自定义选项列表形态
  const btn = container.getByRole('button', { name: templateLabelRe }).first()
    .or(container.locator('[role="option"], [data-template-id], button, div[role="button"]').filter({ hasText: templateLabelRe }).first());
  await expect(btn, `添加表单须展示内置模板 ${templateLabelRe}`).toBeVisible({ timeout: 8_000 });
  await btn.click();
  await container.page().waitForTimeout(180);
  return btn;
}
