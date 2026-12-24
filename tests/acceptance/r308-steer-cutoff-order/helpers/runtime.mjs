import fs from 'node:fs';
import { expect } from '@playwright/test';
import { manifestPath, readStage } from './fixtures.mjs';

export class EnvironmentBlocked extends Error {
  constructor(message) {
    super(`ENVIRONMENT_BLOCKED: ${message}`);
    this.name = 'EnvironmentBlocked';
  }
}

export function getRuntime() {
  const baseURL = process.env.BASE_URL;
  if (!baseURL) throw new EnvironmentBlocked('set BASE_URL to the isolated test instance (use run.sh)');
  const url = new URL(baseURL);
  if (!['127.0.0.1', 'localhost', '::1'].includes(url.hostname)) throw new EnvironmentBlocked('BASE_URL must be loopback');
  const port = Number(url.port || 80);
  if ([6677, 6689, 6710, 8788, 8789, 8798, 8799].includes(port)) throw new EnvironmentBlocked(`port ${port} is reserved`);
  if (port < 6700 || port > 6999) throw new EnvironmentBlocked(`port ${port} is outside the reserved test range (6700-6999)`);
  return { baseURL: url.toString().replace(/\/$/, ''), port };
}

export function fixtureManifest() {
  const file = manifestPath();
  if (!fs.existsSync(file)) throw new EnvironmentBlocked(`missing ${file}; run.sh creates it`);
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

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

export const pageErrorLists = new WeakMap();
export const stopBtn = (page) => page.locator('[data-cgui="stop-btn"]');
export const messageList = (page) => page.locator('[data-cgui="message-list"]');
const projectRow = (page, ctx) => page.locator('[data-cgui="project-row"]').filter({ hasText: ctx.workspaceName });
const sessionRows = (page) => page.locator('[data-cgui="session-row"]');

export async function openWorkspaceGroup(page, ctx) {
  const pr = projectRow(page, ctx).first();
  await expect(pr, `侧栏里应有本用例的工作区 ${ctx.workspaceName}`).toBeVisible({ timeout: 30_000 });
  if ((await pr.getAttribute('aria-expanded')) !== 'true') await pr.click();
  await expect(sessionRows(page).first(), '展开工作区后应出现会话行').toBeVisible({ timeout: 15_000 });
}

/** who = 'seed' | 'other' | 'fresh' */
export async function clickSession(page, who, ctx, { timeout = 20_000 } = {}) {
  const rows = sessionRows(page);
  const deadline = Date.now() + timeout;
  let texts = [];
  for (;;) {
    texts = await rows.allInnerTexts();
    const idx = who === 'seed'
      ? texts.findIndex((t) => t.includes(ctx.seed.marker))
      : who === 'other'
        ? texts.findIndex((t) => t.includes(ctx.other.marker))
        : texts.findIndex((t) => !t.includes(ctx.seed.marker) && !t.includes(ctx.other.marker));
    if (idx >= 0) {
      await rows.nth(idx).click({ timeout: 5_000 });
      return;
    }
    if (Date.now() > deadline) throw new Error(`侧栏里 ${timeout}ms 内找不到「${who}」会话行;当前各行 = ${JSON.stringify(texts)}`);
    await page.waitForTimeout(150);
  }
}

export function composerBox(page) {
  return page.getByPlaceholder(/输入消息|开始一个新会话|发消息|问点什么/).or(page.locator('textarea'));
}

export async function sendText(page, text) {
  const box = composerBox(page).last();
  await expect(box).toBeVisible({ timeout: 15_000 });
  await box.fill(text);
  await box.press('Enter');
}

export async function steerByKey(page, text) {
  const box = composerBox(page).last();
  await expect(box).toBeVisible({ timeout: 15_000 });
  await box.fill(text);
  await box.press('ControlOrMeta+Enter');
}

export async function openSeedSession(page, ctx) {
  await openApp(page);
  await openWorkspaceGroup(page, ctx);
  await clickSession(page, 'seed', ctx);
  await expect(messageList(page), '种子会话的历史回复应显示').toContainText(`${ctx.seed.marker}-P1 历史回合收尾`, { timeout: 20_000 });
}

export async function openNewSession(page, ctx) {
  await openSeedSession(page, ctx);
  const btn = page.getByRole('button', { name: '新建会话' }).first();
  await expect(btn, '应有「新建会话」按钮').toBeVisible({ timeout: 15_000 });
  await btn.click();
  await expect(composerBox(page).last(), '点「新建会话」后应出现输入框').toBeVisible({ timeout: 15_000 });
  await expect(messageList(page).filter({ hasText: `${ctx.seed.marker}-P1 历史回合收尾` }), '新会话里不应留着种子会话历史').toHaveCount(0, { timeout: 10_000 });
}

export async function waitStage(page, ctx, stage, timeoutMs = 30_000) {
  const end = Date.now() + timeoutMs;
  let last = null;
  for (;;) {
    last = readStage(ctx.workspaceName);
    if (last === stage) return;
    if (Date.now() >= end) throw new Error(`假命令行 ${timeoutMs}ms 内没进入阶段 ${stage};最后阶段 = ${last}`);
    await page.waitForTimeout(80);
  }
}

export async function waitStopGone(page, timeoutMs = 20_000) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    if ((await stopBtn(page).count()) === 0) return true;
    if (Date.now() >= end) return false;
    await page.waitForTimeout(100);
  }
}

/** 读取消息列表可见文本中各标记的出现次数与首次字符偏移，用于精确断言文档先后顺序。 */
export async function readMarkerOrder(page, markers) {
  return await page.evaluate((list) => {
    const ml = document.querySelector('[data-cgui="message-list"]');
    const text = ml ? (ml.innerText || '') : '';
    const info = {};
    for (const m of list) {
      let count = 0;
      let pos = -1;
      let from = 0;
      for (;;) {
        const hit = text.indexOf(m, from);
        if (hit < 0) break;
        if (pos < 0) pos = hit;
        count += 1;
        from = hit + m.length;
      }
      info[m] = { count, pos };
    }
    return { info, snippet: text.slice(0, 600) };
  }, markers);
}

export function uniqueTag(prefix = '') { return `${prefix}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`; }
