// r250 页面导航与公共观测(只走 data-testid / role / 公开文案)。
import { expect } from '@playwright/test';
import { PAGE_PORT } from './backend.mjs';

export const PAGE_PORT_EXPECTED = PAGE_PORT;
export function getRuntime() {
  const baseURL = process.env.BASE_URL;
  if (!baseURL) throw new Error('ENVIRONMENT_BLOCKED: 需要 BASE_URL(用 run.sh 起隔离实例)');
  const u = new URL(baseURL);
  if (!['127.0.0.1', 'localhost', '::1'].includes(u.hostname)) throw new Error('ENVIRONMENT_BLOCKED: BASE_URL 必须是回环地址');
  if (Number(u.port) !== PAGE_PORT) throw new Error(`ENVIRONMENT_BLOCKED: 页面端口应为 ${PAGE_PORT},实际 ${u.port}`);
  return { baseURL: u.toString().replace(/\/$/, ''), port: PAGE_PORT, backend: `http://127.0.0.1:7841` };
}

const OVERLAY_DISMISS = ['关闭指引', '跳过', '稍后', '知道了'];
export async function dismissOverlays(page) {
  for (const name of OVERLAY_DISMISS) {
    const b = page.getByRole('button', { name, exact: true });
    if ((await b.count()) && (await b.first().isVisible().catch(() => false))) { await b.first().click().catch(() => {}); await page.waitForTimeout(150); }
  }
}
export async function openApp(page) {
  await page.addInitScript(() => { try { localStorage.setItem('cgui-tour-seen', '1'); } catch { /* 忽略 */ } });
  for (const api of ['**/api/version-check', '**/api/claude-version-check']) {
    await page.route(api, (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ hasUpdate: false, localBuild: true }) }));
  }
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await dismissOverlays(page);
  await expect(page.locator('[data-cgui="panel-dock"]')).toBeVisible({ timeout: 60_000 });
}
export async function reloadApp(page) {
  await page.reload({ waitUntil: 'domcontentloaded' });
  await dismissOverlays(page);
  await expect(page.locator('[data-cgui="panel-dock"]')).toBeVisible({ timeout: 60_000 });
}
/** 打开居中设置中心 → 独立「电脑操控」选项卡（r352 起电脑操控已彻底移出 MCP，独立归口至设置「电脑操控」）。 */
export async function openMcpPanel(page) {
  await openApp(page);
  const panel = page.getByTestId('settings-modal-panel').first();
  if (!(await panel.isVisible().catch(() => false))) {
    const settingsBtn = page.getByTestId('sidebar-footer').getByRole('button', { name: /设置/ }).first()
      .or(page.locator('[data-cgui="settings-btn"]').first());
    if (await settingsBtn.isVisible().catch(() => false)) {
      await settingsBtn.click();
    } else {
      await page.keyboard.press(process.platform === 'darwin' ? 'Meta+,' : 'Control+,');
    }
    await expect(panel, '居中悬浮设置中心应可见').toBeVisible({ timeout: 15_000 });
  }
  const cuTab = panel.getByTestId('settings-tab-computer').first()
    .or(panel.locator('[data-testid^="settings-tab-"], button').filter({ hasText: /^电脑操控$/ }).first());
  await expect(cuTab, '设置中心应包含独立的「电脑操控」选项卡').toBeVisible({ timeout: 15_000 });
  await cuTab.click();
  await page.waitForTimeout(300);
}
export const TESTID = (id) => `[data-testid="${id}"]`;
export const dialogLoc = (page) => page.locator('[role="dialog"], [role="alertdialog"], dialog[open]').last();
export const yesBtn = (d) => d.getByRole('button', { name: /确认|确定|安装|卸载|开启|允许|继续/ }).first();
export const cancelBtn = (d) => d.getByRole('button', { name: /取消|关闭/ }).first();
export const stopBtn = (page) => page.locator('[data-cgui="stop-btn"]');
export const composerBox = (page) => page.getByPlaceholder(/输入消息|开始一个新会话|发消息|问点什么/).or(page.locator('textarea'));
export const sessionRows = (page) => page.locator('[data-cgui="session-row"]');

// ───────── 会话:打开工作区→种子会话→新建会话→发一条消息(起假命令行) ─────────
export async function openFreshSession(page, ctx) {
  await openApp(page);
  const pr = page.locator('[data-cgui="project-row"]').filter({ hasText: ctx.workspaceName }).first();
  await expect(pr, `侧栏里应有本用例的工作区 ${ctx.workspaceName}`).toBeVisible({ timeout: 30_000 });
  if ((await pr.getAttribute('aria-expanded')) !== 'true') await pr.click();
  const rows = sessionRows(page);
  await expect(rows.first(), '展开工作区后应出现会话行').toBeVisible({ timeout: 15_000 });
  const deadline = Date.now() + 20_000;
  for (;;) {
    const texts = await rows.allInnerTexts();
    const i = texts.findIndex((t) => t.includes(ctx.seed.marker));
    if (i >= 0) { await rows.nth(i).click({ timeout: 5_000 }); break; }
    if (Date.now() > deadline) throw new Error('找不到种子会话行');
    await page.waitForTimeout(150);
  }
  await expect(page.locator('[data-cgui="message-list"]').first()).toContainText('R250 历史回复', { timeout: 20_000 });
  const btn = page.getByRole('button', { name: '新建会话' }).first();
  await expect(btn, '应有「新建会话」按钮').toBeVisible({ timeout: 15_000 });
  await btn.click();
  const box = composerBox(page).last();
  await expect(box, '新会话输入框应出现').toBeVisible({ timeout: 15_000 });
  await box.fill('R250 你好 开始会话');
  await box.press('Enter');
  // 假命令行应答很快:停止键可能来不及出现在画面上就已结束,不强制它出现;以最终回复到达且无停止键为回合结束。
  await expect(page.locator('[data-cgui="message-list"]').first()).toContainText('R250OK', { timeout: 60_000 });
  await expect(stopBtn(page), '回合应结束').toHaveCount(0, { timeout: 60_000 });
}
/** 当前工作区最近的会话启动记录。 */
export async function waitSpawnForCwd(root, cwd, ms = 15_000) {
  const { spawnRecords, sleep } = await import('./backend.mjs');
  const t0 = Date.now();
  for (;;) {
    const rec = spawnRecords(root).filter((r) => r.kind === 'session' && r.cwd === cwd && r.sid).pop();
    if (rec) return rec;
    if (Date.now() - t0 > ms) return null;
    await sleep(200);
  }
}
