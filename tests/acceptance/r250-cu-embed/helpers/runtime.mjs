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
/** 打开坞 rail →「工具」→ 页签「MCP 服务器」,停在电脑操控卡片。 */
export async function openMcpPanel(page) {
  await openApp(page);
  const toggle = page.locator('[data-cgui="panel-dock"] [data-testid="panel-dock-toggle"]').first();
  if (!(await page.locator('span.cgui-dock-rail').first().isVisible().catch(() => false))) {
    await toggle.click({ timeout: 10_000 }).catch(() => {});
  }
  const rail = page.locator('span.cgui-dock-rail').first();
  await expect(rail, '面板坞 rail 应展开').toBeVisible({ timeout: 15_000 });
  const btn = rail.getByRole('button', { name: /^工具$/ }).first();
  await expect(btn, 'rail 里应有「工具」按钮').toBeVisible({ timeout: 15_000 });
  await btn.click();
  const tab = page.getByRole('tab', { name: 'MCP 服务器' });
  await expect(tab, '工具面板应显示「MCP 服务器」页签').toBeVisible({ timeout: 20_000 });
  if ((await tab.getAttribute('aria-selected')) !== 'true') await tab.click();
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
  await expect(stopBtn(page), '发出消息后应看到停止键').toBeVisible({ timeout: 20_000 });
  await expect(stopBtn(page), '回合应结束').toHaveCount(0, { timeout: 60_000 });
  await expect(page.locator('[data-cgui="message-list"]').first()).toContainText('R250OK', { timeout: 20_000 });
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
