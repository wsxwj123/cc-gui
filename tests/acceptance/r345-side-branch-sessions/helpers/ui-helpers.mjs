// r345-side-branch-sessions Playwright UI 纯黑盒公共助手（零内部模块导入）
import { expect } from '@playwright/test';

export const BASE_URL = process.env.R345_BASE_URL || 'http://127.0.0.1:6711';

export async function api(method, pathname, body = undefined, { headers = {} } = {}) {
  const reqHeaders = { ...headers };
  if (body !== undefined && !Object.keys(reqHeaders).some((k) => k.toLowerCase() === 'content-type')) {
    reqHeaders['content-type'] = 'application/json';
  }
  const res = await fetch(`${BASE_URL}${pathname}`, {
    method,
    headers: reqHeaders,
    body: body !== undefined ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined,
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* 非 JSON */ }
  return { status: res.status, json, text };
}

/** 启动并等待前端主界面就绪（自动跳过首启向导与更新弹窗，拦截未捕获异常）。 */
export async function bootApp(page, { cleanStorage = true, baseURL = BASE_URL } = {}) {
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

  const seedTag = `__r345_seeded_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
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

  // 若仍存在首启引导关闭按钮则一并消除
  const dismissBtn = page.getByRole('button', { name: /跳过引导|不再提示|以后再说|跳过/ }).first();
  try {
    await dismissBtn.waitFor({ state: 'visible', timeout: 400 });
    await dismissBtn.click();
  } catch { /* 无弹窗 */ }
}

/** 展开指定工作区并定位目标父会话行。 */
export async function ensureProjectExpanded(page, workspaceName) {
  const projRow = workspaceName
    ? page.locator('[data-cgui="project-row"]').filter({ hasText: workspaceName }).first()
    : page.locator('[data-cgui="project-row"]').first();
  await expect(projRow, `工作区行 ${workspaceName || '(首个)'} 须可见`).toBeVisible({ timeout: 15_000 });
  const expanded = await projRow.getAttribute('aria-expanded');
  if (expanded === 'false') {
    await projRow.click();
  }
  return projRow;
}

/** 点击左侧栏会话行并等待对话内容或输入区可见。 */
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

/** 打开父会话行尾三点操作菜单并返回菜单定位器。 */
export async function openSessionActionMenu(page, rowLocator) {
  await rowLocator.hover();
  const btn = rowLocator.locator('[data-testid="session-actions-btn"]').first();
  await expect(btn, '会话行悬停后须显示操作菜单按钮').toBeVisible({ timeout: 6_000 });
  await btn.click();
  const menu = page.locator('[data-testid="session-actions-menu"]').first();
  await expect(menu, '点击操作按钮须弹出操作菜单').toBeVisible({ timeout: 6_000 });
  return menu;
}

/** 定位当前激活窗格或主区域的输入框。 */
export function composerInput(scope) {
  return scope.locator('[data-cgui="composer-input"], [data-cgui="composer"] textarea').first();
}

/** 打开输入框上方「会话监控」抽屉（若已打开则直接返回抽屉）。 */
export async function openSessionMonitorDrawer(scope) {
  const drawer = scope.locator('[data-testid="session-monitor-drawer"]').first();
  const toggle = scope.locator('[data-testid="session-monitor-toggle"]').first();
  await expect(toggle, '输入框上方须显示会话监控胶囊入口').toBeVisible({ timeout: 10_000 });
  const expanded = await toggle.getAttribute('aria-expanded');
  if (expanded !== 'true') {
    await toggle.click();
  }
  await expect(drawer, '点击会话监控入口须展开监控抽屉').toBeVisible({ timeout: 8_000 });
  return { toggle, drawer };
}

/** 打开右侧全局「监控」面板。 */
export async function openGlobalMonitorPanel(page) {
  const panel = page.locator('[data-cgui="agent-monitor"]').first();
  try {
    await panel.waitFor({ state: 'visible', timeout: 500 });
    return panel;
  } catch { /* 未展开 */ }
  const quickBtn = page.getByTestId('quick-panel-monitor').first();
  try {
    await quickBtn.waitFor({ state: 'visible', timeout: 1_500 });
    await quickBtn.click();
  } catch {
    await page.getByTestId('quick-panels-more').first().click();
    await page.getByTestId('more-panel-monitor').first().click();
  }
  await expect(panel, '右侧全局监控面板须可见').toBeVisible({ timeout: 10_000 });
  return panel;
}

/** 通过公开接口清理正在运行的对话进程，避免用例间残余占用。 */
export async function stopAllActiveChats(baseURL = BASE_URL) {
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
