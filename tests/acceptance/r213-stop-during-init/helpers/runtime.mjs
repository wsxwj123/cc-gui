// r213-stop-during-init 验收套件的运行时守卫、导航与页面观测。
// 铁规:只连 127.0.0.1 上本套件自己的隔离实例;只通过页面(文案 / role / data-* 锚点)与网络请求观测,不读源码、不读应用内部状态。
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
  if (port !== 6912) throw new EnvironmentBlocked(`port ${port} is not this suite's page port (6912)`);
  return { baseURL: url.toString().replace(/\/$/, ''), port };
}

export function fixtureManifest() {
  const file = manifestPath();
  if (!fs.existsSync(file)) throw new EnvironmentBlocked(`missing ${file}; run-isolated.sh creates it`);
  return JSON.parse(fs.readFileSync(file, 'utf8'));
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

export function composerBox(page) {
  return page.getByPlaceholder(/输入消息|开始一个新会话|发消息|问点什么/).or(page.locator('textarea'));
}

/** 展开本用例工作区在侧栏里的分组(已展开就不动)。 */
export async function openWorkspaceGroup(page, ctx) {
  const pr = projectRow(page, ctx).first();
  await expect(pr, `侧栏里应有本用例的工作区 ${ctx.workspaceName}`).toBeVisible({ timeout: 30_000 });
  if ((await pr.getAttribute('aria-expanded')) !== 'true') await pr.click();
  await expect(sessionRows(page).first(), '展开工作区后应出现会话行').toBeVisible({ timeout: 15_000 });
}

/** 点侧栏会话行(甲 = 带甲标记的那行)。 */
export async function clickJia(page, ctx, { timeout = 20_000 } = {}) {
  const rows = sessionRows(page);
  const deadline = Date.now() + timeout;
  let texts = [];
  for (;;) {
    texts = await rows.allInnerTexts();
    const idx = texts.findIndex((t) => t.includes(ctx.jia.marker));
    if (idx >= 0) { await rows.nth(idx).click({ timeout: 5_000 }); return; }
    if (Date.now() > deadline) throw new Error(`侧栏里 ${timeout}ms 内找不到甲会话行(标记 ${ctx.jia.marker});当前各行 = ${JSON.stringify(texts)}`);
    await page.waitForTimeout(150);
  }
}

/** 已有会话:打开应用、展开本用例工作区、点开甲,等甲的历史回复显示出来(此时甲没有常驻进程)。 */
export async function openJia(page, ctx) {
  await openApp(page);
  await openWorkspaceGroup(page, ctx);
  await clickJia(page, ctx);
  await expect(page.locator('[data-cgui="message-list"]'), '甲的历史回复应显示').toContainText('R213 历史回复', { timeout: 20_000 });
}

/** 新会话:打开应用,点本用例工作区行上的「新建会话」,进入首页(输入框出现)。 */
export async function openNewSessionHome(page, ctx) {
  await openApp(page);
  const pr = projectRow(page, ctx).first();
  await expect(pr, `侧栏里应有本用例的工作区 ${ctx.workspaceName}`).toBeVisible({ timeout: 30_000 });
  await pr.hover();
  // 「新建会话」按钮与工作区行按钮是兄弟节点:取离工作区行最近的、内含该按钮的祖先,再在里面找。
  const holder = pr.locator('xpath=ancestor::*[.//*[@aria-label="新建会话" or @title="新建会话"]][1]');
  const btn = holder.locator('[aria-label="新建会话"], [title="新建会话"]').first();
  await expect(btn, '本用例工作区行旁应有「新建会话」按钮(aria-label 或 title)').toHaveCount(1, { timeout: 10_000 });
  await btn.click({ force: true, timeout: 10_000 });
  await expect(composerBox(page).last(), '点「新建会话」后应出现首页输入框').toBeVisible({ timeout: 15_000 });
}

/** 在当前输入框发一条消息;等到页面真的向后端发出「发起对话」的请求(POST /api/chat)。 */
export async function sendMessage(page, text) {
  const isChatStart = (r) => r.method() === 'POST' && new URL(r.url()).pathname === '/api/chat';
  const posted = page.waitForRequest(isChatStart, { timeout: 15_000 }).catch(() => null);
  const box = composerBox(page).last();
  await expect(box).toBeVisible({ timeout: 15_000 });
  await box.fill(text);
  await box.press('Enter');
  const req = await posted;
  expect(req, `发送「${text}」后 15 秒内应看到 POST /api/chat`).not.toBeNull();
}

/** 点停止之前调用:在页面里记录停止键文字的每次变化(回复已开始时命令行几十毫秒就收尾,「停止中」可能只存在一瞬,轮询读不到)。 */
export async function armStopLabelWatch(page) {
  await page.evaluate(() => {
    window.__r213StopLabels = [];
    const rec = () => {
      const b = document.querySelector('[data-cgui="stop-btn"]');
      if (!b) return;
      const t = b.innerText.trim();
      const l = window.__r213StopLabels;
      if (l[l.length - 1] !== t) l.push(t);
    };
    rec();
    if (window.__r213StopObs) window.__r213StopObs.disconnect();
    window.__r213StopObs = new MutationObserver(rec);
    window.__r213StopObs.observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true });
  });
}
export const stopLabelsSeen = (page) => page.evaluate(() => window.__r213StopLabels || []);

/** 只数 POST /api/chat/<进程号>/stop。返回的数组随请求增长。 */
export function trackStopRequests(page) {
  const seen = [];
  page.on('request', (r) => {
    if (r.method() !== 'POST') return;
    const p = new URL(r.url()).pathname;
    if (/^\/api\/chat\/[^/]+\/stop$/.test(p)) seen.push({ t: Date.now(), path: p });
  });
  return seen;
}

// ───────────────────────── 页面观测 ─────────────────────────
const FRAG = /片段\d{4}/g;

/** 读一次页面:消息区文字、停止键是否在、各轮提示词之后到下一条提示词之前的片段编号统计。 */
export async function readView(page, prompts) {
  const raw = await page.evaluate(() => {
    const ml = document.querySelector('[data-cgui="message-list"]');
    return { text: ml ? ml.innerText : '', stop: Boolean(document.querySelector('[data-cgui="stop-btn"]')) };
  });
  const turns = prompts.map((p, i) => {
    const s = raw.text.indexOf(p);
    if (s < 0) return { present: false, n: 0, ids: {}, seg: '' };
    const start = s + p.length;
    let end = raw.text.length;
    for (let j = i + 1; j < prompts.length; j += 1) {
      const e = raw.text.indexOf(prompts[j], start);
      if (e >= 0) { end = e; break; }
    }
    const seg = raw.text.slice(start, end);
    const m = seg.match(FRAG) || [];
    const ids = {};
    for (const x of m) ids[x] = (ids[x] || 0) + 1;
    return { present: true, n: m.length, ids, seg };
  });
  return { t: Date.now(), text: raw.text, stop: raw.stop, turns };
}

/** 反复读页面直到 pred(view) 成立或超时。返回 { ok, v(最后一次读数) }。 */
export async function waitView(page, prompts, pred, timeoutMs, stepMs = 150) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = await readView(page, prompts);
    if (pred(v)) return { ok: true, v };
    if (Date.now() >= end) return { ok: false, v };
    await page.waitForTimeout(stepMs);
  }
}

/** 观察 ms 毫秒,每 250 毫秒读一次页面;读数带 dt(距起点毫秒)。 */
export async function observe(page, prompts, ms) {
  const t0 = Date.now();
  const out = [];
  for (;;) {
    const v = await readView(page, prompts);
    v.dt = v.t - t0;
    out.push(v);
    if (Date.now() - t0 >= ms) return out;
    await page.waitForTimeout(250);
  }
}

export function uniqueTag(prefix = '') { return `${prefix}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`; }
