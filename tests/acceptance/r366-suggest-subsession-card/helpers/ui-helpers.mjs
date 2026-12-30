// r366-suggest-subsession-card Playwright UI 纯黑盒公共助手（复用共享 ui-select-helper.mjs）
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

  const seedTag = `__r366_seeded_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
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

export function composerInput(scope) {
  return scope.locator('[data-cgui="composer-input"], [data-cgui="composer"] textarea').first();
}

/** 定位指定标题的提案卡片（纯语义/文本定位，不依赖私有 CSS 类）。 */
export function proposalCardByTitle(scope, title) {
  return scope.locator('[data-testid="subsession-proposal-card"], [data-cgui="subsession-proposal-card"], article, section, [role="region"]')
    .filter({ hasText: title })
    .filter({ hasText: /后台启动|已启动|在此处理|重新填入|已忽略|忽略|桌面客户端运行中/ })
    .first();
}
