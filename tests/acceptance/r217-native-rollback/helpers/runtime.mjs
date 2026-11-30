// r217 验收套件的运行时守卫、页面时钟偏差、导航与页面操作。
// 铁规:只连 127.0.0.1 上本套件自己的隔离实例;只通过页面(文案 / role / title / data-* 锚点)与公开 HTTP 接口观测,不读产品源码。
import fs from 'node:fs';
import { expect } from '@playwright/test';
import { manifestPath } from './fixtures.mjs';

export class EnvironmentBlocked extends Error {
  constructor(message) { super(`ENVIRONMENT_BLOCKED: ${message}`); this.name = 'EnvironmentBlocked'; }
}
export const PAGE_PORT = 6928;
export const BACKEND_PORT = 6927;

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

// ───────────────────────── 页面时钟偏差 ─────────────────────────
// 把页面里的 Date.now() 与不带参数的 new Date() 整体平移 offsetMs;时间照常流逝,setTimeout 等计时器不受影响;后端与假命令行不受影响。
export const SKEWS = [
  { name: '无偏差', ms: 0 },
  { name: '慢5秒', ms: -5_000 },
  { name: '慢2分钟', ms: -120_000 },
  { name: '快1秒', ms: 1_000 },
  { name: '快2分钟', ms: 120_000 },
];
export async function installClockSkew(page, offsetMs) {
  await page.addInitScript((offset) => {
    const RealDate = Date;
    const realNow = RealDate.now.bind(RealDate);
    window.Date = new Proxy(RealDate, {
      construct(target, args) { return args.length === 0 ? new target(realNow() + offset) : new target(...args); },
      apply() { return new RealDate(realNow() + offset).toString(); },
      get(target, prop) { return prop === 'now' ? () => realNow() + offset : Reflect.get(target, prop, target); },
    });
  }, offsetMs);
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

/**
 * 展开本用例工作区在侧栏里的分组并点开会话,等历史回复显示出来。
 * 默认点分组里的第一行;给了 rowTitle(会话行的 title 属性,形如「模型 · N 条消息 · 1 天前」)时,按它挑那一行,
 * 用于「回退后工作区里多出新会话、第一行不再是原会话」的场景。返回被点开的那一行的 title 属性。
 */
export async function openSession(page, ctx, { rowTitle } = {}) {
  const pr = projectRow(page, ctx).first();
  await expect(pr, `侧栏里应有本用例的工作区 ${ctx.workspaceName}`).toBeVisible({ timeout: 30_000 });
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
  await expect(messageList(page), '历史回复应显示').toContainText('R217 历史回复', { timeout: 20_000 });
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

// ───────────────────────── 回退菜单 ─────────────────────────
export const TRIM_FAILED = '会话记录裁剪失败';
export const TRIM_FAILED_FULL = '会话记录裁剪失败，会话记录没有改动，原定的重发没有发出。';
export const REASON_NOT_FOUND = '原因：会话记录里找不到这条消息。';
/** 对第 nth 条(默认最后一条)含 prompt 的用户消息卡:悬停 →「回滚 / 重新编辑」→ 点菜单项(itemName 为正则)。整组重试,点到为止。 */
export async function pickRollbackItem(page, prompt, itemName, { nth = -1, what = '回退' } = {}) {
  const cards = userCards(page).filter({ hasText: prompt });
  const card = nth < 0 ? cards.last() : cards.nth(nth);
  await expect(card, `${what}:应有含「${prompt}」的用户消息卡`).toBeVisible({ timeout: 15_000 });
  const STEP = 1_500; const TOTAL = 10_000; const t0 = Date.now(); let err = '';
  while (Date.now() - t0 < TOTAL) {
    try {
      await card.hover({ timeout: STEP });
      await card.getByTitle('回滚 / 重新编辑').click({ timeout: STEP });
      // 只认真正的 <button>:侧栏会话行是 div[role=button],名字可能恰好含菜单项的字。
      await page.getByRole('button', { name: itemName }).and(page.locator('button')).first().click({ timeout: STEP });
      return;
    } catch (e) { err = String(e && e.message ? e.message : e).split('\n')[0]; await page.waitForTimeout(150); }
  }
  throw new Error(`${what}:${TOTAL}ms 内没点到菜单项 ${itemName}:${err}`);
}
export const ROLLBACK_MESSAGE = /仅回退消息/;
export const ROLLBACK_BOTH = /回退消息和文件/;
export const ROLLBACK_EDIT = /编辑后重发/;

/** 页面上若弹出确认框(回退文件类入口可能有),点「确定」;没有就什么都不做。 */
export async function confirmIfAsked(page, timeout = 2_500) {
  const dlg = page.locator('[role="dialog"], [role="alertdialog"], dialog[open]').last();
  try { await dlg.waitFor({ state: 'visible', timeout }); } catch { return false; }
  await dlg.getByRole('button', { name: /^(确定|确认)$/ }).click({ timeout: 3_000 }).catch(() => {});
  return true;
}
export const bodyText = (page) => page.locator('body').innerText();
/** 超大目录的询问(首次遇到超阈值时「要不要保存快照」的那个弹窗;同 r120 的认法)。 */
export const snapshotPrompt = (page) => page.locator('[role="dialog"],[role="alertdialog"]').filter({ hasText: /是否为这个会话保存快照|保存快照/ }).last();
/** 等询问弹出并选「保存」(锚定开头,别点到「不保存」)。 */
export async function answerSnapshotPromptSave(page, timeout = 20_000) {
  const dlg = snapshotPrompt(page);
  await expect(dlg, '大目录首次发送应弹出「要不要保存快照」的询问').toBeVisible({ timeout });
  await dlg.getByRole('button', { name: /^保存/ }).first().click({ timeout: 5_000 });
  await expect(dlg, '选「保存」后询问应关闭').toHaveCount(0, { timeout: 10_000 });
}

// ───────────────────────── Checkpoint 时间线 ─────────────────────────
/** 桌面入口:会话头部「更多会话操作」→「检查点」。幂等。 */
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
/** 时间线里「before: <提示词>」那一行(同文字多条时取 nth,默认最后一条 = 最新)。返回 { row, sha }。 */
export async function snapshotRow(page, prompt, nth = -1) {
  const rows = page.locator('button').filter({ hasText: `before: ${prompt}` });
  await expect(rows.first(), `时间线里应有快照「before: ${prompt}」`).toBeVisible({ timeout: 15_000 });
  const row = nth < 0 ? rows.last() : rows.nth(nth);
  const m = (await row.innerText()).match(/^([0-9a-f]{7}) ·/m);
  expect(m, '快照行里应显示 7 位编号').not.toBeNull();
  return { row, sha: m[1] };
}
export async function waitConfirmDialog(page, timeout = 12_000) {
  const dialog = page.locator('[role="dialog"], [role="alertdialog"], dialog[open]').last();
  try { await dialog.waitFor({ state: 'visible', timeout }); } catch { return null; }
  return { locator: dialog, text: await dialog.innerText().catch(() => '') };
}
/** 打开时间线、点某条快照、确认框点「确定」。返回 sha。 */
export async function restoreCheckpoint(page, prompt, nth = -1) {
  await openCheckpointTimeline(page);
  const { row, sha } = await snapshotRow(page, prompt, nth);
  await row.click({ force: true });
  const dlg = await waitConfirmDialog(page, 10_000);
  expect(dlg, '点快照后应弹出确认框').not.toBeNull();
  await dlg.locator.getByRole('button', { name: /^确定$/ }).click();
  return sha;
}
export const successNotice = (sha) => `已回到 checkpoint ${sha}：文件已还原，会话已裁剪到该时刻`;
export const absentNotice = (sha) => `已回到 checkpoint ${sha}：文件已还原；会话记录里没有这条消息，记录保持原样`;
export const failNotice = (sha) => `已回到 checkpoint ${sha}：文件已还原，但会话消息未能裁剪（记录保持原样）。`;
