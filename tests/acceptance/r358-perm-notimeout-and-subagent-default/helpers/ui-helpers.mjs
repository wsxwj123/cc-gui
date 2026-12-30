// r358 Playwright UI 纯黑盒公共助手（零内部模块导入，仅使用公开接口、公开 data-testid / ARIA 与既有公开页面锚点）
import fs from 'node:fs';
import path from 'node:path';
import { test as base, expect } from '@playwright/test';
import { WORKTREE } from './harness.mjs';

export const DIST_INDEX = path.join(WORKTREE, 'client', 'dist', 'index.html');
const WEBKIT_NAV_ABORT_NOISE = /due to access control checks/i;

// 桌面定稿居中设置中心 6 组 17 项分类
export const ALL_17_SETTINGS_LABELS = [
  '常规', '外观', '通知', '快捷键',
  'Provider', '用量', '会话与记忆', '自定义 Agent',
  '扩展', '电脑操控', '自动化与远程',
  '权限', 'Hooks 与 Git', '环境与进程',
  '数据与归档', '项目配置',
  '关于',
];

export const test = base.extend({
  page: async ({ page }, use) => {
    const pageErrors = [];
    const nativeDialogs = [];
    page.on('pageerror', (err) => {
      const msg = String(err?.message || err);
      if (WEBKIT_NAV_ABORT_NOISE.test(msg)) return;
      pageErrors.push(msg);
    });
    page.on('dialog', async (dialog) => {
      nativeDialogs.push(`${dialog.type()}: ${dialog.message()}`);
      await dialog.dismiss().catch(() => {});
    });
    await use(page);
    expect(nativeDialogs, '严禁触发浏览器原生 alert/confirm/prompt 弹窗').toEqual([]);
    expect(pageErrors, '页面不应出现未捕获异常 (pageerror)').toEqual([]);
  },
});

export { expect };

export function assertDistBuilt() {
  expect(
    fs.existsSync(DIST_INDEX),
    `前端静态产物不存在 (${DIST_INDEX})，请先在工作树运行 cd client && npx vite build`,
  ).toBe(true);
}

/** 通过公开接口关闭首启向导并打开主页面。 */
export async function bootApp(page, baseURL, { skipDismiss = false, cleanStorage = true } = {}) {
  if (!skipDismiss) {
    await page.request.post(`${baseURL}/api/onboarding/dismiss`, {
      data: { mode: 'dismiss' },
    }).catch(() => {});
  }
  await page.addInitScript((doClean) => {
    try {
      if (doClean && !sessionStorage.getItem('__r358_booted')) {
        sessionStorage.setItem('__r358_booted', '1');
        localStorage.clear();
      }
      localStorage.setItem('cgui-tour-seen', '1');
      localStorage.setItem('cgui-guide-done', '1');
      localStorage.setItem('cgui_guide_tour_done', '1');
      localStorage.setItem('cgui-onboarding-dismissed', '1');
      localStorage.setItem('cgui-env-dismissed', '1');
    } catch { /* 忽略 */ }
  }, cleanStorage);

  for (const api of ['**/api/version-check', '**/api/claude-version-check', '**/api/claude-update/status']) {
    await page.route(api, (r) => r.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ hasUpdate: false, localBuild: true, status: 'idle', running: false, log: [] }),
    }));
  }

  await page.goto(baseURL, { waitUntil: 'domcontentloaded' });
  await expect(
    page.locator('[data-cgui="topbar"], [data-testid="home-focus-shell"], [data-cgui="project-row"], [data-cgui="panel-dock"], button[aria-label="打开会话列表菜单"]').first(),
    '应用首屏须完成挂载',
  ).toBeVisible({ timeout: 25_000 });
}

/** 打开居中悬浮设置中心，可选切到指定分类。 */
export async function openSettingsModal(page, categoryLabel = null) {
  const panel = page.getByTestId('settings-modal-panel').first();
  if (!(await panel.isVisible().catch(() => false))) {
    const footer = page.getByTestId('sidebar-footer').first();
    await expect(footer, '左下角侧栏底栏 [data-testid="sidebar-footer"] 须可见').toBeVisible({ timeout: 15_000 });
    const btn = footer.getByRole('button', { name: /设置/ }).first();
    await expect(btn, '左下角「设置」按钮须可见').toBeVisible({ timeout: 8_000 });
    await btn.click();
    await expect(panel, '居中悬浮设置中心 [data-testid="settings-modal-panel"] 须可见').toBeVisible({ timeout: 12_000 });
  }
  if (categoryLabel) {
    await openSettingsCategory(panel, categoryLabel);
  }
  return panel;
}

export async function openSettingsCategory(panel, labelOrTabId) {
  const byTestId = panel.getByTestId(`settings-tab-${labelOrTabId}`).first();
  if ((await byTestId.count()) > 0 && (await byTestId.isVisible().catch(() => false))) {
    await byTestId.click();
    return byTestId;
  }
  const byText = panel.locator('[data-testid^="settings-tab-"], nav button, aside button')
    .filter({ hasText: new RegExp(`^\\s*${labelOrTabId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*$`) })
    .first();
  await expect(byText, `设置左侧导航须包含分类「${labelOrTabId}」`).toBeVisible({ timeout: 8_000 });
  await byText.click();
  return byText;
}

export async function openSettingsSubagentSection(page) {
  const panel = await openSettingsModal(page, '会话与记忆');
  const section = panel.getByTestId('subagent-spawn-approval-section').first();
  await expect(section, '「设置 → 会话与记忆」须展示 subagent-spawn-approval-section').toBeVisible({ timeout: 12_000 });
  return { panel, section };
}

export async function closeSettingsModal(page) {
  const panel = page.getByTestId('settings-modal-panel').first();
  if (!(await panel.isVisible().catch(() => false))) return;
  const closeBtn = panel.getByTestId('settings-close-btn').first();
  if (await closeBtn.isVisible().catch(() => false)) {
    await closeBtn.click();
  } else {
    await page.keyboard.press('Escape');
  }
  await expect(panel).toBeHidden({ timeout: 8_000 });
}

export async function openSeededSession(page, sessionTitle, { workspaceName = 'r358-project' } = {}) {
  const targetRow = page.locator('[data-cgui="session-row"]').filter({ hasText: sessionTitle }).first();
  if (!(await targetRow.isVisible().catch(() => false))) {
    const mobileMenuBtn = page.locator('button[aria-label="打开会话列表菜单"]').first();
    if (await mobileMenuBtn.isVisible().catch(() => false)) {
      await mobileMenuBtn.click();
      await page.waitForTimeout(200);
    }
    const projRow = page.locator('[data-cgui="project-row"]').filter({ hasText: workspaceName }).first();
    await expect(projRow, `侧栏须存在工作区 ${workspaceName}`).toBeVisible({ timeout: 20_000 });
    if ((await projRow.getAttribute('aria-expanded').catch(() => '')) === 'false') {
      await projRow.click();
    }
  }
  await expect(targetRow, `侧栏须展示会话「${sessionTitle}」`).toBeVisible({ timeout: 20_000 });
  await targetRow.click();
  await expect(page.locator('[data-cgui="composer"]').first()).toBeVisible({ timeout: 15_000 });
}

export async function sendChatMessage(page, text) {
  const box = page.locator('[data-cgui="composer-input"], [data-cgui="composer"] textarea').or(page.locator('textarea')).first();
  await expect(box, '对话输入框须可见').toBeVisible({ timeout: 15_000 });
  await box.fill(text);
  await box.press('Enter');
}
