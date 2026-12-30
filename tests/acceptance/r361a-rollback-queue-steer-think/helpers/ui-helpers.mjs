// r361a-rollback-queue-steer-think 纯黑盒 Playwright UI 公共助手（零内部模块导入，零内部层 Mock）
import { test as base, expect } from '@playwright/test';

const WEBKIT_NAV_ABORT_NOISE = /due to access control checks/i;
export const MOD_KEY = process.platform === 'darwin' ? 'Meta' : 'Control';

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
      window.__r361aUnhandled = [];
      window.addEventListener('unhandledrejection', (ev) => {
        const msg = String(ev?.reason?.message || ev?.reason || 'unhandledrejection');
        if (/due to access control checks/i.test(msg)) return;
        window.__r361aUnhandled.push(msg);
      });
    });

    await use(page);

    try {
      const rej = await page.evaluate(() => window.__r361aUnhandled || []);
      unhandledRejections.push(...rej);
    } catch { /* closed */ }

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
  skipDismissApi = false,
  expectAuthGate = false,
} = {}) {
  if (!skipDismissApi && !expectAuthGate) {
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
    body: JSON.stringify({ currentVersion: '0.3.361', latestVersion: '0.3.361', hasUpdate: false, localBuild: false, assets: [] }),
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
  const seedTag = `__r361a_seed_${bootSeq}_${Date.now()}`;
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
    } catch { /* ignore */ }
  }, { clean: cleanStorage, init: initStorage, tag: seedTag });

  await page.goto(`${baseURL}/`, { waitUntil: 'domcontentloaded' });
  if (!expectAuthGate) {
    await expect(
      page.locator('[data-cgui="topbar"], [data-testid="home-focus-shell"], [data-cgui="project-row"], [data-testid="sidebar-footer"], button[aria-label="打开会话列表菜单"]').first(),
      '应用首屏须完成挂载',
    ).toBeVisible({ timeout: 20_000 });
  }
}

export async function ensureProjectExpanded(page, workspaceName = null) {
  const projRow = workspaceName
    ? page.locator('[data-cgui="project-row"]').filter({ hasText: workspaceName }).first()
    : page.locator('[data-cgui="project-row"]').first();
  await expect(projRow, `侧栏须显示工作区 ${workspaceName || '(首个)'}`).toBeVisible({ timeout: 15_000 });
  const expanded = await projRow.getAttribute('aria-expanded');
  if (expanded === 'false') {
    await projRow.click();
  }
  return projRow;
}

export async function openSessionByTitle(page, titleText, { workspaceName = null, waitText = null } = {}) {
  await ensureProjectExpanded(page, workspaceName);
  const row = page.locator('[data-cgui="session-row"]').filter({ hasText: titleText }).first();
  await expect(row, `展开工作区后须显示会话「${titleText}」`).toBeVisible({ timeout: 15_000 });
  await row.click();
  await expect(page.locator('[data-cgui="composer"]').first(), '打开会话后输入区须可见').toBeVisible({ timeout: 15_000 });
  if (waitText) {
    await expect(page.locator('[data-cgui="message-list"]').first(), `会话消息区须包含「${waitText}」`).toContainText(waitText, { timeout: 15_000 });
  }
  return row;
}

export async function openSettingsModal(page, tabId = null) {
  const panel = page.getByTestId('settings-modal-panel').first();
  const alreadyOpen = (await panel.count()) > 0 && await panel.isVisible();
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
    await page.waitForTimeout(100);
  }
  return panel;
}

export async function closeSettingsModal(page) {
  const panel = page.getByTestId('settings-modal-panel').first();
  if ((await panel.count()) > 0 && await panel.isVisible().catch(() => false)) {
    const closeBtn = panel.getByTestId('settings-close-btn').first();
    if (await closeBtn.isVisible().catch(() => false)) await closeBtn.click();
    else await page.keyboard.press('Escape');
    await expect(panel).toBeHidden({ timeout: 8_000 });
  }
}

export const messageList = (page) => page.locator('[data-cgui="message-list"]');
export const userCards = (page) => messageList(page).locator('[data-cgui="message-user"]');
export const stopBtn = (page) => page.locator('[data-cgui="stop-btn"]');
export const composerBox = (page) => page.locator('[data-cgui="composer"] textarea').last();

export async function sendIdleMessage(page, text, { waitChatPost = true } = {}) {
  const box = composerBox(page);
  await expect(box, '输入框须可见').toBeVisible({ timeout: 12_000 });
  const reqP = waitChatPost
    ? page.waitForRequest((r) => r.method() === 'POST' && urlMatchesPath(r.url(), '/api/chat'), { timeout: 20_000 })
    : null;
  await box.fill(text);
  await box.press('Enter');
  return reqP ? await reqP : null;
}

export async function openRollbackMenu(page, promptText, { nth = -1 } = {}) {
  const cards = userCards(page).filter({ hasText: promptText });
  const card = nth < 0 ? cards.last() : cards.nth(nth);
  await expect(card, `须显示包含「${promptText}」的用户气泡`).toBeVisible({ timeout: 15_000 });
  const deadline = Date.now() + 10_000;
  let lastErr = '';
  while (Date.now() < deadline) {
    try {
      await card.hover({ timeout: 1500 });
      const trigger = card.getByTitle('回滚 / 重新编辑').first();
      await trigger.click({ timeout: 1500 });
      const menuBtn = page.getByRole('button', { name: /仅回退消息/ }).and(page.locator('button')).first();
      await menuBtn.waitFor({ state: 'visible', timeout: 1500 });
      return card;
    } catch (e) {
      lastErr = String(e?.message || e).split('\n')[0];
      await page.waitForTimeout(150);
    }
  }
  throw new Error(`未打开「${promptText}」的回滚菜单: ${lastErr}`);
}

export async function pickRollbackItem(page, promptText, itemRe, { nth = -1 } = {}) {
  await openRollbackMenu(page, promptText, { nth });
  const btn = page.getByRole('button', { name: itemRe }).and(page.locator('button')).first();
  await expect(btn, `回滚菜单须展示 ${itemRe}`).toBeVisible({ timeout: 5_000 });
  await btn.click();
}

export async function measureBox(locator, label = 'element') {
  const box = await locator.boundingBox();
  expect(box, `${label} 须具备可见布局尺寸`).not.toBeNull();
  return box;
}

/** r349+ 排队条目默认折叠在「排队」胶囊抽屉内：如尚未展开则点击胶囊展开后返回条目定位器。 */
export async function ensureQueueExpanded(page) {
  const items = page.locator('[data-testid="queue-item"]');
  if ((await items.count()) > 0 && await items.first().isVisible().catch(() => false)) {
    return items;
  }
  const capsule = page.locator('[data-cgui="composer"]').getByRole('button', { name: /排队/ }).first();
  if (await capsule.isVisible({ timeout: 6_000 }).catch(() => false)) {
    await capsule.click();
    await page.waitForTimeout(150);
  }
  return items;
}
