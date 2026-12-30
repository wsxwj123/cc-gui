// r373-fork-worktree-choice Playwright UI 纯黑盒公共助手
import { expect } from '@playwright/test';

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
  if ((await projRow.getAttribute('aria-expanded')) === 'false') {
    await projRow.click();
  }
  return projRow;
}

export async function openSessionRow(page, workspaceName, titleText) {
  await ensureProjectExpanded(page, workspaceName);
  const row = page.locator('[data-cgui="session-row"]').filter({ hasText: titleText }).first();
  if (!(await row.isVisible().catch(() => false))) {
    const projRow = page.locator('[data-cgui="project-row"]').filter({ hasText: workspaceName }).first();
    await projRow.click();
  }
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
  return page.locator('button[title^="从这条消息分叉"], button[title^="从这条回复分叉"], button[aria-label*="分叉"]').first();
}

export function forkChoiceDialog(page) {
  return page.getByRole('dialog').filter({ hasText: /选择分叉方式|分叉到独立分支/ }).first();
}

export async function enableShowWorktreeProjects(page) {
  const searchBox = page.getByPlaceholder(/搜索设置/).first();
  if (!(await searchBox.isVisible().catch(() => false))) {
    const settingsBtn = page.locator('[data-cgui="settings-btn"]').first();
    if (await settingsBtn.isVisible().catch(() => false)) {
      await settingsBtn.click();
    } else {
      await page.keyboard.press(process.platform === 'darwin' ? 'Meta+0' : 'Control+0');
    }
    await expect(searchBox).toBeVisible({ timeout: 12_000 });
  }
  const sessTab = page.getByRole('tab', { name: /^会话$/ })
    .or(page.getByRole('button', { name: '会话', exact: true }))
    .first();
  await expect(sessTab, '设置面板应包含「会话」页签').toBeVisible({ timeout: 10_000 });
  await sessTab.click();
  const stateRe = /^已(开启|关闭)$/;
  const row = page.locator('body *').filter({ hasText: /在工作区列表显示\s*worktree\s*工作区/i })
    .filter({ has: page.getByRole('button', { name: stateRe }) }).last();
  const toggle = row.getByRole('button', { name: stateRe });
  await expect(toggle, '设置「会话」应包含「在工作区列表显示 worktree 工作区」开关').toBeVisible({ timeout: 10_000 });
  if ((await row.getByRole('button', { name: '已关闭', exact: true }).count()) > 0) {
    await toggle.click();
    await expect(row.getByRole('button', { name: '已开启', exact: true })).toBeVisible({ timeout: 8_000 });
  }
  await page.keyboard.press('Escape');
  await expect(searchBox).toBeHidden({ timeout: 8_000 });
}

export function composerInput(scope) {
  return scope.locator('[data-cgui="composer-input"], [data-cgui="composer"] textarea').first();
}
