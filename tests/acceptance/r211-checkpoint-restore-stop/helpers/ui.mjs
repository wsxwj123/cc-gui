// r211 验收套件的运行时守卫、导航与页面操作。
// 铁规:只连 127.0.0.1 上本套件自己的隔离实例;只通过页面(文案 / role / title / data-* 锚点)与公开 HTTP 接口观测,不读源码、不读应用内部状态。
// 页面操作的写法参照 r120-checkpoint/helpers/ui.mjs 与 r182-stop-keep-partial/helpers/runtime.mjs。
import fs from 'node:fs';
import { expect } from '@playwright/test';
import { manifestPath } from './fixtures.mjs';

export class EnvironmentBlocked extends Error {
  constructor(message) {
    super(`ENVIRONMENT_BLOCKED: ${message}`);
    this.name = 'EnvironmentBlocked';
  }
}

export function getRuntime() {
  const baseURL = process.env.BASE_URL;
  if (!baseURL) throw new EnvironmentBlocked('set BASE_URL to the isolated test instance (use run-isolated.sh)');
  const url = new URL(baseURL);
  if (!['127.0.0.1', 'localhost', '::1'].includes(url.hostname)) throw new EnvironmentBlocked('BASE_URL must be loopback');
  const port = Number(url.port || 80);
  if ([6677, 6689, 6710, 8788, 8789, 8798, 8799].includes(port)) throw new EnvironmentBlocked(`port ${port} is reserved`);
  if (port !== 6908) throw new EnvironmentBlocked(`port ${port} is not this suite's page port (6908)`);
  return { baseURL: url.toString().replace(/\/$/, ''), port };
}

export function fixtureManifest() {
  const file = manifestPath();
  if (!fs.existsSync(file)) throw new EnvironmentBlocked(`missing ${file}; run-isolated.sh creates it`);
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

/** 准备步骤:静默超时设成 'never'(停住的那一轮不能被后端当成静默超时收掉)。只对本套件自己的隔离实例。 */
export async function setStallNever() {
  const { baseURL } = getRuntime();
  const res = await fetch(`${baseURL}/api/prefs/stall-timeout`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ value: 'never' }),
  });
  if (!res.ok) throw new EnvironmentBlocked(`PUT /api/prefs/stall-timeout 返回 HTTP ${res.status}`);
}

// ───────────────────────── 导航 ─────────────────────────
const OVERLAY_DISMISS = ['关闭指引', '跳过', '稍后', '知道了'];

export async function dismissOverlays(page) {
  for (const name of OVERLAY_DISMISS) {
    const b = page.getByRole('button', { name, exact: true });
    if ((await b.count()) && (await b.first().isVisible().catch(() => false))) {
      await b.first().click().catch(() => {});
      await page.waitForTimeout(150);
    }
  }
}

export async function openApp(page) {
  await page.addInitScript(() => { try { localStorage.setItem('cgui-tour-seen', '1'); } catch { /* 忽略 */ } });
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await dismissOverlays(page);
  await expect(page.locator('[data-cgui="panel-dock"]')).toBeVisible({ timeout: 60_000 });
}

export const stopBtn = (page) => page.locator('[data-cgui="stop-btn"]');
const projectRow = (page, ctx) => page.locator('[data-cgui="project-row"]').filter({ hasText: ctx.workspaceName });
const sessionRows = (page) => page.locator('[data-cgui="session-row"]');

/** 展开本用例工作区在侧栏里的分组并点开会话,等历史回复显示出来。 */
export async function openSession(page, ctx) {
  const pr = projectRow(page, ctx).first();
  await expect(pr, `侧栏里应有本用例的工作区 ${ctx.workspaceName}`).toBeVisible({ timeout: 30_000 });
  if ((await pr.getAttribute('aria-expanded')) !== 'true') await pr.click();
  await expect(sessionRows(page).first(), '展开工作区后应出现会话行').toBeVisible({ timeout: 15_000 });
  await sessionRows(page).first().click({ timeout: 5_000 });
  await expect(page.locator('[data-cgui="message-list"]'), '历史回复应显示').toContainText('R211 历史回复', { timeout: 20_000 });
}

/** 打开应用并进入本用例会话。 */
export async function openCtxSession(page, ctx) {
  await openApp(page);
  await openSession(page, ctx);
}

export function composerBox(page) {
  return page.getByPlaceholder(/输入消息|开始一个新会话|发消息|问点什么/).or(page.locator('textarea'));
}

/** 在当前会话发一条消息;等到页面真的向后端发出「发起对话」的请求。 */
export async function sendMessage(page, text) {
  const isChatStart = (r) => r.method() === 'POST' && new URL(r.url()).pathname === '/api/chat';
  const posted = page.waitForRequest(isChatStart, { timeout: 15_000 });
  const box = composerBox(page).last();
  await expect(box).toBeVisible({ timeout: 15_000 });
  await box.fill(text);
  await box.press('Enter');
  await posted;
}

export const messageList = (page) => page.locator('[data-cgui="message-list"]');

// ───────────────────────── Checkpoint 时间线 ─────────────────────────
/** 桌面入口:会话头部「更多会话操作」→「检查点」。幂等:按当前状态点(弹层已开不动;「更多」已开只点「检查点」)。返回时间线是否已打开。 */
export async function openCheckpointTimeline(page) {
  if (await page.getByRole('button', { name: /新快照|快照中/ }).first().isVisible().catch(() => false)) return true;
  const item = page.getByRole('button', { name: /^检查点$/ }).first();
  if (!(await item.isVisible().catch(() => false))) {
    const more = page.getByTitle(/更多会话操作/).first();
    await more.waitFor({ state: 'visible', timeout: 30_000 });
    await more.click({ force: true });
    await item.waitFor({ state: 'visible', timeout: 8_000 });
  }
  await item.click({ force: true });
  await page.getByRole('button', { name: /新快照|快照中/ }).first().waitFor({ state: 'visible', timeout: 10_000 });
  return true;
}

/** 等确认框出现;找不到返回 null。 */
export async function waitConfirmDialog(page, timeout = 12_000) {
  const dialog = page.locator('[role="dialog"], [role="alertdialog"], dialog[open]').last();
  try { await dialog.waitFor({ state: 'visible', timeout }); } catch { return null; }
  return { locator: dialog, text: await dialog.innerText().catch(() => '') };
}
