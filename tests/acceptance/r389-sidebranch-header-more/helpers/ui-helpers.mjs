// r389-sidebranch-antigravity-ux Playwright UI 纯黑盒公共助手（零内部模块导入）
import { expect } from '@playwright/test';

export async function bootApp(page, { cleanStorage = true, baseURL } = {}) {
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

  const seedTag = `__r365_seeded_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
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
    page.locator('[data-cgui="project-row"], [data-cgui="topbar"], [data-cgui="home-input"], button[aria-label="打开会话列表菜单"]').first(),
    '主界面应完成首屏挂载',
  ).toBeVisible({ timeout: 20_000 });

  const dismissBtn = page.getByRole('button', { name: /跳过引导|不再提示|以后再说|跳过/ }).first();
  try {
    await dismissBtn.waitFor({ state: 'visible', timeout: 400 });
    await dismissBtn.click();
  } catch { /* 无弹窗 */ }
}

export async function ensureProjectExpanded(page, workspaceName) {
  const projRow = workspaceName
    ? page.locator('[data-cgui="project-row"]').filter({ hasText: workspaceName }).first()
    : page.locator('[data-cgui="project-row"]').first();
  await expect(projRow, `工作区行 ${workspaceName || '(首个)'} 须可见`).toBeVisible({ timeout: 15_000 });
  if ((await projRow.getAttribute('aria-expanded')) === 'false') {
    await projRow.click();
  }
  return projRow;
}

export async function openSessionRow(page, titleText, { workspaceName = null, waitText = null } = {}) {
  await ensureProjectExpanded(page, workspaceName);
  const row = page.locator('[data-cgui="session-row"]').filter({ hasText: titleText }).first();
  try {
    await row.waitFor({ state: 'visible', timeout: 3_000 });
  } catch {
    const projRow = workspaceName
      ? page.locator('[data-cgui="project-row"]').filter({ hasText: workspaceName }).first()
      : page.locator('[data-cgui="project-row"]').first();
    await projRow.click();
    await expect(row, `展开工作区后须显示会话「${titleText}」`).toBeVisible({ timeout: 10_000 });
  }
  await row.click();
  await expect(page.locator('[data-cgui="composer"]').first(), '打开会话后输入区须可见').toBeVisible({ timeout: 15_000 });
  if (waitText) {
    await expect(page.getByText(waitText).first(), `会话正文应包含「${waitText}」`).toBeVisible({ timeout: 15_000 });
  }
  return row;
}

export async function openSessionActionMenu(page, rowLocator) {
  await rowLocator.hover();
  const btn = rowLocator.locator('[data-testid="session-actions-btn"]').first();
  await expect(btn, '会话行悬停后须显示操作菜单按钮').toBeVisible({ timeout: 6_000 });
  await btn.click();
  const menu = page.locator('[data-testid="session-actions-menu"]').first();
  await expect(menu, '点击操作按钮须弹出操作菜单').toBeVisible({ timeout: 6_000 });
  return menu;
}

export function composerInput(scope) {
  return scope.locator('[data-cgui="composer-input"], [data-cgui="composer"] textarea').first();
}

export async function openSessionMonitorDrawer(scope) {
  const drawer = scope.locator('[data-testid="session-monitor-drawer"]').first();
  const toggle = scope.locator('[data-testid="session-monitor-toggle"]').first();
  await expect(toggle, '输入框上方须显示会话监控胶囊入口').toBeVisible({ timeout: 10_000 });
  if ((await toggle.getAttribute('aria-expanded')) !== 'true') {
    await toggle.click();
  }
  await expect(drawer, '点击会话监控入口须展开监控抽屉').toBeVisible({ timeout: 8_000 });
  return { toggle, drawer };
}

export async function expandSideBranchesInSidebar(page, parentRow) {
  const sbGroup = page.locator('[data-testid="sidebar-side-branches-group"]').first();
  try {
    await sbGroup.waitFor({ state: 'visible', timeout: 1_200 });
  } catch {
    const expandBtn = parentRow.locator('button[aria-expanded], [aria-label*="展开"], [title*="展开"]').first();
    await expect(expandBtn, '父会话行须显示展开触发按钮').toBeVisible({ timeout: 6_000 });
    await expandBtn.click();
    await expect(sbGroup, '展开父会话后须展示支线分组').toBeVisible({ timeout: 8_000 });
  }
  return sbGroup;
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

export async function readLocalStorageSnapshot(page) {
  return page.evaluate(() => {
    const out = {};
    for (let i = 0; i < localStorage.length; i += 1) {
      const k = localStorage.key(i);
      out[k] = localStorage.getItem(k);
    }
    return out;
  });
}
