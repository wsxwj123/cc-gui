// r218 验收套件的运行时守卫、接口调用与页面操作(从 r216 的同名文件裁出,只留本套件用得到的部分)。
// 铁规:只连 127.0.0.1 上本套件自己的隔离实例;只通过页面(文案 / role / title / data-* 锚点)与公开 HTTP 接口观测,不读产品源码。
import fs from 'node:fs';
import { expect } from '@playwright/test';
import { manifestPath } from './fixtures.mjs';

export class EnvironmentBlocked extends Error {
  constructor(message) { super(`ENVIRONMENT_BLOCKED: ${message}`); this.name = 'EnvironmentBlocked'; }
}
export const PAGE_PORT = 6988;
export const BACKEND_PORT = 6987;
const DENY = [6677, 6689, 6710, 8788, 8789, 8798, 8799];

export function getRuntime() {
  const baseURL = process.env.BASE_URL;
  if (!baseURL) throw new EnvironmentBlocked('set BASE_URL to the isolated test instance (use run.sh)');
  const url = new URL(baseURL);
  if (!['127.0.0.1', 'localhost', '::1'].includes(url.hostname)) throw new EnvironmentBlocked('BASE_URL must be loopback');
  const port = Number(url.port || 80);
  if (DENY.includes(port)) throw new EnvironmentBlocked(`port ${port} is reserved`);
  if (port !== PAGE_PORT) throw new EnvironmentBlocked(`port ${port} is not this suite's page port (${PAGE_PORT})`);
  return { baseURL: url.toString().replace(/\/$/, ''), port };
}
export function fixtureManifest() {
  const file = manifestPath();
  if (!fs.existsSync(file)) throw new EnvironmentBlocked(`missing ${file}; run.sh creates it`);
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}
function backendBase() {
  const port = Number(process.env.R218_BACKEND_PORT || BACKEND_PORT);
  if (port !== BACKEND_PORT) throw new EnvironmentBlocked(`R218_BACKEND_PORT=${port} 不是本套件的后端端口 ${BACKEND_PORT}`);
  return `http://127.0.0.1:${port}`;
}

/** 直连本套件隔离后端读历史:GET /api/sessions/:sid/messages?projectHash=…[&limit=…][&before=…]。返回 { status, body, text }。 */
export async function getMessages(ctx, { limit, before } = {}) {
  let q = `projectHash=${encodeURIComponent(ctx.hash)}`;
  if (limit !== undefined) q += `&limit=${limit}`;
  if (before !== undefined) q += `&before=${before}`;
  const res = await fetch(`${backendBase()}/api/sessions/${ctx.sid}/messages?${q}`);
  const text = await res.text();
  let body = null; try { body = JSON.parse(text); } catch { /* 非 JSON */ }
  return { status: res.status, body, text };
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
export const messageList = (page) => page.locator('[data-cgui="message-list"]');
export const userCards = (page) => messageList(page).locator('[data-cgui="message-user"]');
const projectRow = (page, ctx) => page.locator('[data-cgui="project-row"]').filter({ hasText: ctx.workspaceName });
const sessionRows = (page) => page.locator('[data-cgui="session-row"]');

/** 展开本用例工作区在侧栏里的分组并点开会话,等 waitText(已有历史里的一句话)显示出来。 */
export async function openSession(page, ctx, waitText) {
  const pr = projectRow(page, ctx).first();
  await expect(pr, `侧栏里应有本用例的工作区 ${ctx.workspaceName}`).toBeVisible({ timeout: 30_000 });
  if ((await pr.getAttribute('aria-expanded')) !== 'true') await pr.click();
  await expect(sessionRows(page).first(), '展开工作区后应出现会话行').toBeVisible({ timeout: 15_000 });
  await sessionRows(page).first().click({ timeout: 5_000 });
  await expect(messageList(page), `历史里的「${waitText}」应显示`).toContainText(waitText, { timeout: 30_000 });
}

export function composerBox(page) {
  return page.getByPlaceholder(/输入消息|开始一个新会话|发消息|问点什么/).or(page.locator('textarea'));
}
const isChatStart = (r) => r.method() === 'POST' && new URL(r.url()).pathname === '/api/chat';
/** 在当前会话发一条消息;等到页面真的向后端发出 POST /api/chat。 */
export async function sendMessage(page, text) {
  const posted = page.waitForRequest(isChatStart, { timeout: 30_000 });
  const box = composerBox(page).last();
  await expect(box).toBeVisible({ timeout: 15_000 });
  await box.fill(text);
  await box.press('Enter');
  return posted;
}
