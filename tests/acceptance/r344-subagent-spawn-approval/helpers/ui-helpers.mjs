// r344 Playwright UI 纯黑盒公共助手（零内部模块导入，仅使用公开接口、公开 data-testid / ARIA 与既有公开页面锚点）
import fs from 'node:fs';
import path from 'node:path';
import { test as base, expect } from '@playwright/test';
import { WORKTREE } from './harness.mjs';

export const DIST_INDEX = path.join(WORKTREE, 'client', 'dist', 'index.html');

export const test = base.extend({
  page: async ({ page }, use) => {
    const pageErrors = [];
    const nativeDialogs = [];
    page.on('pageerror', (err) => pageErrors.push(String(err?.message || err)));
    page.on('dialog', async (dialog) => {
      nativeDialogs.push(`${dialog.type()}: ${dialog.message()}`);
      await dialog.dismiss().catch(() => {});
    });
    await use(page);
    expect(nativeDialogs, '严禁触发浏览器原生 alert/confirm/prompt 弹窗').toEqual([]);
    // WebKit 页面刷新中断在途 fetch 可能产生一次性 access control checks 噪声，过滤该已知浏览器机制
    const realErrors = pageErrors.filter((m) => !/due to access control checks/i.test(m));
    expect(realErrors, '页面不应出现未捕获异常 (pageerror)').toEqual([]);
  },
});

export { expect };

export function assertDistBuilt() {
  expect(
    fs.existsSync(DIST_INDEX),
    `前端静态产物不存在 (${DIST_INDEX})，请先在工作树运行 cd client && npx vite build`,
  ).toBe(true);
}

/** 通过公开接口关闭首启开箱向导并打开主页面。 */
export async function prepareApp(page, baseURL, { skipDismiss = false } = {}) {
  if (!skipDismiss) {
    await page.request.post(`${baseURL}/api/onboarding/dismiss`, {
      data: { mode: 'dismiss' },
    }).catch(() => {});
  }
  await page.addInitScript(() => {
    try {
      localStorage.setItem('cgui-tour-seen', '1');
      localStorage.setItem('cgui-env-dismissed', '1');
    } catch { /* 忽略 */ }
  });
  for (const api of ['**/api/version-check', '**/api/claude-version-check']) {
    await page.route(api, (r) => r.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ hasUpdate: false, localBuild: true }),
    }));
  }
  await page.goto(baseURL, { waitUntil: 'domcontentloaded' });
  await expect(page.locator('[data-cgui="panel-dock"]').first()).toBeVisible({ timeout: 25_000 });
  await dismissKnownOverlays(page);
}

export async function dismissKnownOverlays(page) {
  for (let round = 0; round < 3; round += 1) {
    let clicked = false;
    for (const label of ['关闭指引', '跳过', '稍后', '知道了', '已知晓']) {
      const btn = page.getByRole('button', { name: label, exact: true }).first();
      if (await btn.isVisible().catch(() => false)) {
        await btn.click().catch(() => {});
        await page.waitForTimeout(100);
        clicked = true;
      }
    }
    if (!clicked) break;
  }
}

/** 打开居中悬浮设置中心「设置 → 会话与记忆」并定位到子代理审批开关区块。 */
export async function openSettingsSessionTab(page) {
  const existing = page.getByTestId('subagent-spawn-approval-section').first();
  if (await existing.isVisible().catch(() => false)) return existing;

  const panel = page.getByTestId('settings-modal-panel').first();
  if (!(await panel.isVisible().catch(() => false))) {
    const footer = page.getByTestId('sidebar-footer').first();
    await expect(footer, '左下角侧栏底栏 [data-testid="sidebar-footer"] 须可见').toBeVisible({ timeout: 15_000 });
    const settingsBtn = footer.getByRole('button', { name: /设置/ }).first();
    await expect(settingsBtn, '左下角「设置」按钮须可见').toBeVisible({ timeout: 8_000 });
    await settingsBtn.click();
    await expect(panel, '居中悬浮设置中心 [data-testid="settings-modal-panel"] 须可见').toBeVisible({ timeout: 12_000 });
  }

  const sessTab = panel.locator('[data-testid^="settings-tab-"], nav button, aside button')
    .filter({ hasText: /^\s*会话与记忆\s*$/ })
    .first();
  await expect(sessTab, '设置左侧导航须包含分类「会话与记忆」').toBeVisible({ timeout: 8_000 });
  await sessTab.click();

  const section = panel.getByTestId('subagent-spawn-approval-section').first();
  await expect(section, '「设置 → 会话与记忆」须展示 subagent-spawn-approval-section 区块').toBeVisible({ timeout: 12_000 });
  return section;
}

/** 展开预置工作区并点击指定标题的种子会话。 */
export async function openSeededSession(page, sessionTitle, { workspaceName = 'r344-project' } = {}) {
  const targetRow = page.locator('[data-cgui="session-row"]').filter({ hasText: sessionTitle }).first();
  if (!(await targetRow.isVisible().catch(() => false))) {
    const projRow = page.locator('[data-cgui="project-row"]').filter({ hasText: workspaceName }).first();
    await expect(projRow, `侧栏应存在工作区 ${workspaceName}`).toBeVisible({ timeout: 20_000 });
    if ((await projRow.getAttribute('aria-expanded').catch(() => '')) !== 'true') {
      await projRow.click();
    }
  }
  await expect(targetRow, `侧栏应展示会话「${sessionTitle}」`).toBeVisible({ timeout: 20_000 });
  await targetRow.click();
  await expect(page.locator('[data-cgui="message-list"]').first()).toBeVisible({ timeout: 15_000 });
}

export function composerBox(page) {
  return page.getByPlaceholder(/输入消息|开始一个新会话|发消息|问点什么/).or(page.locator('textarea')).last();
}

export async function sendChatMessage(page, text) {
  const box = composerBox(page);
  await expect(box, '对话输入框应可见').toBeVisible({ timeout: 15_000 });
  await box.fill(text);
  await box.press('Enter');
}

export async function setSplitCount(page, count) {
  await dismissKnownOverlays(page);
  const splitBtn = page.locator('[data-cgui="topbar"]').getByRole('button', { name: /分屏/ }).first();
  await expect(splitBtn, '顶栏应有分屏切换按钮').toBeVisible({ timeout: 10_000 });
  await splitBtn.click();
  const dlg = page.getByRole('dialog').filter({ hasText: /分屏/ }).first();
  await expect(dlg, '分屏选择弹层应可见').toBeVisible({ timeout: 8_000 });
  await dlg.getByRole('button', { name: String(count), exact: true }).first().click();
  await expect(page.locator('[data-testid="pane"]')).toHaveCount(count, { timeout: 10_000 });
}

import { readUiSelectOptions, selectUiOption } from '../../ui-select-helper.mjs';

/** 选中 model-select 中的「跟随默认」选项（匹配 value === "" 或包含「跟随默认」文本的 option）。 */
export async function selectFollowDefaultOption(selectLocator) {
  const page = selectLocator.page();
  const opts = await readUiSelectOptions(page, selectLocator);
  const byText = opts.find((o) => /跟随默认|默认/.test(o.text || ''));
  const byEmpty = opts.find((o) => o.value === '' || o.value === 'default');
  const optVal = byText ? byText.value : (byEmpty ? byEmpty.value : '');
  await selectUiOption(page, selectLocator, { value: optVal });
}

/** 选中 model-select 中对应档位（opus / sonnet / haiku / fable）。 */
export async function selectTierOption(selectLocator, tier) {
  const page = selectLocator.page();
  const opts = await readUiSelectOptions(page, selectLocator);
  const exact = opts.find((o) => String(o.value).toLowerCase() === tier.toLowerCase());
  const byText = opts.find((o) => new RegExp(targetOrText(tier), 'i').test(o.text || ''));
  const optVal = exact ? exact.value : (byText ? byText.value : tier);
  await selectUiOption(page, selectLocator, { value: optVal });
}
const targetOrText = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
