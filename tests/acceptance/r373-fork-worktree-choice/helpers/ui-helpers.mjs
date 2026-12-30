// r373-fork-worktree-choice Playwright UI 纯黑盒公共助手
import { expect } from '@playwright/test';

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

export async function runTeardowns(page) {
  const list = teardownHooksMap.get(page) || [];
  teardownHooksMap.delete(page);
  for (let i = list.length - 1; i >= 0; i -= 1) {
    await Promise.resolve(list[i]()).catch(() => {});
  }
}

export function attachStrictRuntimeGuards(page) {
  const pageErrors = [];
  const consoleErrors = [];
  const nativeDialogs = [];
  const resizeObserverLoops = [];
  const unhandledRejections = [];

  page.on('pageerror', (err) => pageErrors.push(String(err?.message || err)));
  page.on('console', (msg) => {
    const text = msg.text();
    if (/ResizeObserver loop/i.test(text)) {
      resizeObserverLoops.push(text);
    }
    if (msg.type() === 'error') {
      const allowed = expectedConsoleAllowMap.get(page) || [];
      if (allowed.some((re) => re.test(text))) return;
      consoleErrors.push(text);
    }
  });
  page.on('dialog', async (dialog) => {
    nativeDialogs.push(`${dialog.type()}: ${dialog.message()}`);
    await dialog.dismiss().catch(() => {});
  });

  const installPromise = page.addInitScript(() => {
    window.__r373UnhandledRejections = [];
    window.addEventListener('unhandledrejection', (ev) => {
      window.__r373UnhandledRejections.push(String(ev?.reason?.message || ev?.reason || 'unhandledrejection'));
    });
  });

  return {
    installPromise,
    async assertClean(label = '') {
      const fromWin = await page.evaluate(() => window.__r373UnhandledRejections || []).catch(() => []);
      unhandledRejections.push(...fromWin);
      const prefix = label ? `[${label}] ` : '';
      expect(nativeDialogs, `${prefix}严禁触发浏览器原生 alert/confirm/prompt 弹窗`).toEqual([]);
      expect(pageErrors, `${prefix}不得出现未捕获异常 (pageerror)`).toEqual([]);
      expect(unhandledRejections, `${prefix}不得出现未处理的 Promise 拒绝 (unhandledrejection)`).toEqual([]);
      expect(resizeObserverLoops, `${prefix}不得出现 ResizeObserver loop 告警`).toEqual([]);
      expect(consoleErrors, `${prefix}不得出现 console.error`).toEqual([]);
    },
  };
}

export async function bootApp(page, { baseURL, cleanStorage = true } = {}) {
  await page.route('**/api/version-check', (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ hasUpdate: false, localBuild: true }),
  }));
  await page.route('**/api/claude-version-check', (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ hasUpdate: false, localBuild: true }),
  }));

  const seedTag = `__r373_seeded_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  await page.addInitScript(({ clean, tag }) => {
    try {
      if (!sessionStorage.getItem(tag)) {
        sessionStorage.setItem(tag, '1');
        if (clean) localStorage.clear();
        localStorage.setItem('cgui-tour-seen', '1');
        localStorage.setItem('cgui-env-dismissed', '1');
        localStorage.setItem('cgui-guide-done', '1');
        localStorage.setItem('cgui_guide_tour_done', '1');
        localStorage.setItem('cgui-onboarding-dismissed', '1');
      }
    } catch { /* 忽略 */ }
  }, { clean: cleanStorage, tag: seedTag });

  await page.goto(`${baseURL}/`, { waitUntil: 'domcontentloaded' });
  await expect(
    page.locator('[data-cgui="project-row"], [data-cgui="topbar"], [data-cgui="home-input"], [data-cgui="panel-dock"]').first(),
    '主界面应完成首屏挂载',
  ).toBeVisible({ timeout: 25_000 });

  for (let round = 0; round < 3; round += 1) {
    let hit = false;
    for (const label of ['跳过引导', '不再提示', '以后再说', '跳过', '关闭指引', '知道了', '已知晓']) {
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

export async function ensureProjectExpanded(page, workspaceName) {
  const projRow = page.locator('[data-cgui="project-row"]').filter({ hasText: workspaceName }).first();
  await expect(projRow, `工作区行「${workspaceName}」须可见`).toBeVisible({ timeout: 15_000 });
  const expanded = await projRow.getAttribute('aria-expanded');
  if (expanded === 'false') {
    await projRow.click();
    await expect(projRow, `工作区行「${workspaceName}」点击后应展开`).toHaveAttribute('aria-expanded', 'true', { timeout: 8_000 });
  }
  return projRow;
}

export async function openSessionRow(page, workspaceName, titleText) {
  await ensureProjectExpanded(page, workspaceName);
  const row = page.locator('[data-cgui="session-row"]').filter({ hasText: titleText }).first();
  await expect(row, `侧栏应展示会话「${titleText}」`).toBeVisible({ timeout: 15_000 });
  await row.click();
  await expect(page.locator('[data-cgui="composer"]').first(), '打开会话后输入区须可见').toBeVisible({ timeout: 15_000 });
  return row;
}

export async function openSidebarForkMenuItem(page, workspaceName, titleText) {
  await ensureProjectExpanded(page, workspaceName);
  const row = page.locator('[data-cgui="session-row"]').filter({ hasText: titleText }).first();
  await expect(row, `侧栏应展示会话「${titleText}」`).toBeVisible({ timeout: 15_000 });
  await row.hover();
  const moreBtn = row.locator('button[aria-label*="操作"], button[aria-label*="更多"], button[title*="操作"], button[title*="更多"]').last();
  await expect(moreBtn, '悬停会话行应显示竖向三点操作按钮').toBeVisible({ timeout: 8_000 });
  await moreBtn.click();
  const menu = page.locator('[data-testid="session-actions-menu"]').first();
  await expect(menu, '操作菜单应展开').toBeVisible({ timeout: 8_000 });
  const forkItem = menu.locator('[data-testid="session-actions-fork"]').first();
  await expect(forkItem, '菜单须包含「分支会话」入口').toBeVisible({ timeout: 8_000 });
  return { row, menu, forkItem };
}

export function messageForkButton(page) {
  return page.locator('[data-testid="turn-actions"] button[aria-label*="分叉"], [data-testid="turn-actions"] button[title*="分叉"]').first();
}

export function forkChoiceDialog(page) {
  return page.getByRole('dialog').filter({ hasText: /选择分叉方式|分叉到独立分支/ }).first();
}

export async function enableShowWorktreeProjects(page) {
  const settingsDlg = page.getByRole('dialog', { name: /设置中心/ }).first();
  if (!(await settingsDlg.isVisible().catch(() => false))) {
    const settingsBtn = page.locator('[data-cgui="settings-btn"]').first();
    if (await settingsBtn.isVisible().catch(() => false)) {
      await settingsBtn.click();
    } else {
      await page.keyboard.press(process.platform === 'darwin' ? 'Meta+0' : 'Control+0');
    }
    await expect(settingsDlg, '设置中心对话框应可见').toBeVisible({ timeout: 12_000 });
  }
  const gitTab = settingsDlg.getByRole('tab', { name: /Hooks\s*与\s*Git/i }).first();
  await expect(gitTab, '设置中心应包含「Hooks 与 Git」页签').toBeVisible({ timeout: 10_000 });
  await gitTab.click();
  const toggle = settingsDlg.getByRole('switch', { name: /在工作区列表显示.*(?:隔离工作树目录|worktree\s*工作区)/i }).first();
  await expect(toggle, '设置「Hooks 与 Git」应包含「在工作区列表显示隔离工作树目录」开关').toBeVisible({ timeout: 10_000 });
  if ((await toggle.getAttribute('aria-checked')) !== 'true') {
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-checked', 'true', { timeout: 8_000 });
  }
  await page.keyboard.press('Escape');
  await expect(settingsDlg).toBeHidden({ timeout: 8_000 });
}

export function composerInput(scope) {
  return scope.locator('[data-cgui="composer-input"], [data-cgui="composer"] textarea').first();
}
