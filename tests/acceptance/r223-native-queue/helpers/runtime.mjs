// r223 验收套件的运行时守卫、页面时钟偏差、导航与页面操作。
// 铁规:只连 127.0.0.1 上本套件自己的隔离实例;只通过页面(文案 / role / title / data-* 锚点)与公开 HTTP 接口观测,不读产品源码。
import fs from 'node:fs';
import { expect } from '@playwright/test';
import { manifestPath } from './fixtures.mjs';

export class EnvironmentBlocked extends Error {
  constructor(message) { super(`ENVIRONMENT_BLOCKED: ${message}`); this.name = 'EnvironmentBlocked'; }
}
export const PAGE_PORT = 6990;
export const BACKEND_PORT = 6989;

export function getRuntime() {
  const baseURL = process.env.BASE_URL;
  if (!baseURL) throw new EnvironmentBlocked('set BASE_URL to the isolated test instance (use run.sh)');
  const url = new URL(baseURL);
  if (!['127.0.0.1', 'localhost', '::1'].includes(url.hostname)) throw new EnvironmentBlocked('BASE_URL must be loopback');
  const port = Number(url.port || 80);
  if ([6677, 6689, 6710, 8788, 8789, 8798, 8799].includes(port)) throw new EnvironmentBlocked(`port ${port} is reserved`);
  if (port !== PAGE_PORT) throw new EnvironmentBlocked(`port ${port} is not this suite's page port (${PAGE_PORT})`);
  return { baseURL: url.toString().replace(/\/$/, ''), port };
}
export function fixtureManifest() {
  const file = manifestPath();
  if (!fs.existsSync(file)) throw new EnvironmentBlocked(`missing ${file}; run.sh creates it`);
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

/** 调本套件隔离后端的接口(经开发服务器代理)。返回 { status, json, text }。 */
export async function api(method, urlPath, body) {
  const { baseURL } = getRuntime();
  const init = { method, headers: {} };
  if (body !== undefined) { init.headers['content-type'] = 'application/json'; init.body = JSON.stringify(body); }
  const res = await fetch(`${baseURL}${urlPath}`, init);
  const text = await res.text();
  let json = null; try { json = JSON.parse(text); } catch { /* 非 JSON */ }
  return { status: res.status, json, text };
}
export async function setStallNever() {
  const r = await api('PUT', '/api/prefs/stall-timeout', { value: 'never' });
  if (r.status >= 300) throw new EnvironmentBlocked(`PUT /api/prefs/stall-timeout 返回 HTTP ${r.status}`);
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
/** 打开应用首页。页面加载卡住(goto 超时或首页没画出来)时不直接判失败:先回 about:blank 再重来一次。总共最多 2 次尝试(第 1 次 30 秒、第 2 次 60 秒),仍失败就抛出最后一次的错误。 */
export const OPEN_APP_MAX_ATTEMPTS = 2;
export async function openApp(page) {
  await page.addInitScript(() => { try { localStorage.setItem('cgui-tour-seen', '1'); } catch { /* 忽略 */ } });
  let lastErr = null;
  for (let attempt = 1; attempt <= OPEN_APP_MAX_ATTEMPTS; attempt += 1) {
    const ms = attempt === 1 ? 30_000 : 60_000;
    try {
      await page.goto('/', { waitUntil: 'domcontentloaded', timeout: ms });
      await dismissOverlays(page);
      await expect(page.locator('[data-cgui="panel-dock"]')).toBeVisible({ timeout: ms });
      return;
    } catch (e) {
      lastErr = e;
      await page.goto('about:blank').catch(() => {});
    }
  }
  throw lastErr;
}
export const stopBtn = (page) => page.locator('[data-cgui="stop-btn"]');
export const messageList = (page) => page.locator('[data-cgui="message-list"]');
export const userCards = (page) => messageList(page).locator('[data-cgui="message-user"]');
const projectRow = (page, ctx) => page.locator('[data-cgui="project-row"]').filter({ hasText: ctx.workspaceName });
const sessionRows = (page) => page.locator('[data-cgui="session-row"]');

/**
 * 展开本用例工作区在侧栏里的分组并点开会话,等历史回复显示出来。
 * 默认点分组里的第一行;给了 rowTitle(会话行的 title 属性,形如「模型 · N 条消息 · 1 天前」)时,按它挑那一行,
 * 用于「回退后工作区里多出新会话、第一行不再是原会话」的场景。返回被点开的那一行的 title 属性。
 */
export async function openSession(page, ctx, { rowTitle } = {}) {
  const pr = projectRow(page, ctx).first();
  await expect(pr, `侧栏里应有本用例的工作区 ${ctx.workspaceName}`).toBeVisible({ timeout: 30_000 });
  const others = page.locator('[data-cgui="project-row"][aria-expanded="true"]').filter({ hasNotText: ctx.workspaceName });
  for (let i = await others.count(); i > 0; i -= 1) await others.first().click();
  if ((await pr.getAttribute('aria-expanded')) !== 'true') await pr.click();
  await expect(sessionRows(page).first(), '展开工作区后应出现会话行').toBeVisible({ timeout: 15_000 });
  let row = sessionRows(page).first();
  if (rowTitle !== undefined) {
    // 会话行的 title 属性含消息条数,原会话与新会话的不同;按它筛出原会话那一行。
    await expect.poll(async () => (await sessionRows(page).evaluateAll((els, t) => els.filter((e) => e.getAttribute('title') === t).length, rowTitle)),
      { message: `侧栏里应有 title 为「${rowTitle}」的原会话行`, timeout: 15_000 }).toBe(1);
    const idx = await sessionRows(page).evaluateAll((els, t) => els.findIndex((e) => e.getAttribute('title') === t), rowTitle);
    row = sessionRows(page).nth(idx);
  }
  const title = await row.getAttribute('title');
  await row.click({ timeout: 5_000 });
  await expect(messageList(page), '历史回复应显示').toContainText('R223 历史回复', { timeout: 20_000 });
  return title;
}
export async function openCtxSession(page, ctx, opt) { await openApp(page); return await openSession(page, ctx, opt); }

export function composerBox(page) {
  return page.getByPlaceholder(/输入消息|开始一个新会话|发消息|问点什么/).or(page.locator('textarea'));
}
const isChatStart = (r) => r.method() === 'POST' && new URL(r.url()).pathname === '/api/chat';
/** 在当前会话发一条消息;等到页面真的向后端发出 POST /api/chat(从请求真的发出算起)。返回该请求。 */
export async function sendMessage(page, text, { waitPost = true } = {}) {
  const posted = waitPost ? page.waitForRequest(isChatStart, { timeout: 30_000 }) : null;
  const box = composerBox(page).last();
  await expect(box).toBeVisible({ timeout: 15_000 });
  await box.fill(text);
  await box.press('Enter');
  return posted ? await posted : null;
}
/** 页面消息区里「片段0003」(每轮最后一个片段)出现的次数。 */
export const roundsDone = async (page) => ((await messageList(page).innerText()).match(/片段0003/g) || []).length;
/** 等第 n 轮(默认 3 个片段的快回合)正常结束:消息区里「片段0003」累计 n 次、停止键消失。 */
export async function waitRoundDone(page, n) {
  await expect.poll(() => roundsDone(page), { message: `第 ${n} 轮应输出到片段0003`, timeout: 30_000 }).toBeGreaterThanOrEqual(n);
  await expect(stopBtn(page), `第 ${n} 轮应正常结束(停止键消失)`).toHaveCount(0, { timeout: 30_000 });
}

export const bodyText = (page) => page.locator('body').innerText();
