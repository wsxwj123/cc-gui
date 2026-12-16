// r246 验收套件的运行时守卫、导航与页面观测。只连本套件自己的隔离实例;只通过页面(文案 / role / data-* 锚点 / title)与公开 HTTP 接口(页面侧拦截)观测。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { expect } from '@playwright/test';
import { manifestPath, homeDir, encodeProjectDir, seedWorkspace } from './fixtures.mjs';

export const BACKEND_PORT = 7821;
export const PAGE_PORT = 7822;
const RESERVED = [6677, 6689, 6710, 8788, 8789, 8798, 8799];
export class EnvironmentBlocked extends Error { constructor(m) { super(`ENVIRONMENT_BLOCKED: ${m}`); this.name = 'EnvironmentBlocked'; } }

export function getRuntime() {
  const baseURL = process.env.BASE_URL;
  if (!baseURL) throw new EnvironmentBlocked('set BASE_URL to the isolated test instance (use run.sh)');
  const url = new URL(baseURL);
  if (!['127.0.0.1', 'localhost', '::1'].includes(url.hostname)) throw new EnvironmentBlocked('BASE_URL must be loopback');
  const port = Number(url.port || 80);
  if (RESERVED.includes(port)) throw new EnvironmentBlocked(`port ${port} is reserved`);
  if (port !== PAGE_PORT) throw new EnvironmentBlocked(`port ${port} is not this suite's page port ${PAGE_PORT}`);
  return { baseURL: url.toString().replace(/\/$/, ''), port, backend: `http://127.0.0.1:${BACKEND_PORT}` };
}
export function fixtureManifest() {
  if (!fs.existsSync(manifestPath())) throw new EnvironmentBlocked(`missing ${manifestPath()}; run.sh creates it`);
  return JSON.parse(fs.readFileSync(manifestPath(), 'utf8'));
}
export const uniq = (p = '') => `${p}${Date.now().toString(36)}${crypto.randomBytes(2).toString('hex')}`;
export const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim();
export const occurrences = (text, sub) => (sub ? String(text).split(sub).length - 1 : 0);

// ───────── 文案(接口文件原文) ─────────
export const TXT = {
  interrupted: '已打断 · 请发送接下来要做的事',
  firstLine: '这是会话的第一条提问：回退后会新建会话，原会话保留在侧栏，内容不变。',
  doneRewind: '已回到会话开头：已新建会话，原会话保留在侧栏，内容不变。要回到原会话，在侧栏点开它。',
  doneResend: '已新建会话并发送这条消息。原会话保留在侧栏，内容不变。要回到原会话，在侧栏点开它。',
  doneCheckpoint: '已回到检查点：这是会话的第一条提问，已新建会话。原会话保留在侧栏，内容不变。要回到原会话，在侧栏点开它。',
  cleared: '✅ 会话已清空，请发送新的消息。',
  compacted: '✅ 上下文已压缩，可继续对话。',
  emptyNote: '没有返回任何内容',
  errNeedle: 'ede_diagnostic',
  fileDialogFixed: '命令行（Bash）和子代理改动的文件不会还原。',
};

// ───────── 导航 ─────────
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
export const stopBtn = (page) => page.locator('[data-cgui="stop-btn"]');
export const messageList = (page) => page.locator('[data-cgui="message-list"]');
export const userCards = (page) => page.locator('[data-cgui="message-list"] [data-cgui="message-user"]');
const projectRow = (page, ctx) => page.locator('[data-cgui="project-row"]').filter({ hasText: ctx.workspaceName });
export const sessionRows = (page) => page.locator('[data-cgui="session-row"]');
export const composerBox = (page) => page.getByPlaceholder(/输入消息|开始一个新会话|发消息|问点什么/).or(page.locator('textarea'));

export async function openWorkspaceGroup(page, ctx) {
  const pr = projectRow(page, ctx).first();
  await expect(pr, `侧栏里应有本用例的工作区 ${ctx.workspaceName}`).toBeVisible({ timeout: 30_000 });
  if ((await pr.getAttribute('aria-expanded')) !== 'true') await pr.click();
  await expect(sessionRows(page).first(), '展开工作区后应出现会话行').toBeVisible({ timeout: 15_000 });
}
/** who = 'seed' | 'fresh'(本工作区里不含种子标记的第 idx 行) */
export async function clickSession(page, who, ctx, { idx = 0, timeout = 20_000 } = {}) {
  const rows = sessionRows(page);
  const deadline = Date.now() + timeout;
  let texts = [];
  for (;;) {
    texts = await rows.allInnerTexts();
    const hit = texts.map((t, i) => ({ t, i })).filter(({ t }) => (who === 'seed' ? t.includes(ctx.seed.marker) : !t.includes(ctx.seed.marker)));
    if (hit[idx]) { await rows.nth(hit[idx].i).click({ timeout: 5_000 }); return; }
    if (Date.now() > deadline) throw new Error(`侧栏里 ${timeout}ms 内找不到「${who}」#${idx} 会话行;当前各行 = ${JSON.stringify(texts)}`);
    await page.waitForTimeout(150);
  }
}
export const freshRowCount = async (page, ctx) => (await sessionRows(page).allInnerTexts()).filter((t) => !t.includes(ctx.seed.marker)).length;

/** 新建工作区 → 开应用 → 点开种子会话 →「新建会话」,停在全新空会话上。seen:true 时装「页面出现过的文字」记录器。 */
export async function startSession(page, tagPrefix, { seen = false } = {}) {
  const ctx = seedWorkspace(uniq(tagPrefix));
  if (seen) await installSeen(page);
  await openApp(page);
  await openWorkspaceGroup(page, ctx);
  await clickSession(page, 'seed', ctx);
  await expect(messageList(page), '种子会话的历史回复应显示').toContainText('R246 历史回复', { timeout: 20_000 });
  const btn = page.getByRole('button', { name: '新建会话' }).first();
  await expect(btn, '应有「新建会话」按钮').toBeVisible({ timeout: 15_000 });
  await btn.click();
  await expect(composerBox(page).last(), '点「新建会话」后应出现输入框').toBeVisible({ timeout: 15_000 });
  await expect(messageList(page).filter({ hasText: 'R246 历史回复' }), '新会话里不应留着种子会话的历史回复').toHaveCount(0, { timeout: 10_000 });
  return ctx;
}
export async function sendText(page, text) {
  const box = composerBox(page).last();
  await expect(box).toBeVisible({ timeout: 15_000 });
  await box.fill(text);
  await box.press('Enter');
}
/** 发一条消息并等这一轮结束(停止键先出现再消失)。 */
export async function sendAndWait(page, text) {
  await sendText(page, text);
  await expect(stopBtn(page), '发出消息后应先看到停止键').toBeVisible({ timeout: 20_000 });
  await expect(stopBtn(page), '回合应结束(停止键消失)').toHaveCount(0, { timeout: 60_000 });
}
export async function clickStopAndWait(page) {
  await expect(stopBtn(page)).toBeVisible({ timeout: 20_000 });
  await stopBtn(page).click();
  await expect(stopBtn(page), '点停止后停止键应消失').toHaveCount(0, { timeout: 40_000 });
}
export const listText = async (page) => (await messageList(page).first().innerText()).replace(/\s+/g, ' ');

// ───────── 页面上出现过的文字(一闪而过的完成提示用) ─────────
export async function installSeen(page) {
  await page.addInitScript(() => {
    window.__seen = [];
    const take = (n) => { try { const t = (n.nodeType === 1 ? n.innerText || n.textContent : n.textContent) || ''; if (t.trim()) window.__seen.push(t.replace(/\s+/g, ' ')); } catch { /* */ } };
    const start = () => new MutationObserver((ms) => { for (const m of ms) { m.addedNodes.forEach(take); if (m.type === 'characterData') take(m.target); } }).observe(document, { childList: true, subtree: true, characterData: true });
    if (document.documentElement) start(); else document.addEventListener('DOMContentLoaded', start);
  });
}
export const seenText = (page) => page.evaluate(() => (window.__seen || []).join('\n')).catch(() => '');
export const expectSeen = (page, frag, what, timeout = 30_000) =>
  expect.poll(async () => (await seenText(page)).includes(norm(frag)), { message: `${what}:页面应出现过「${frag}」`, timeout, intervals: [200, 300, 500] }).toBe(true);

// ───────── 用户消息卡、菜单、确认框 ─────────
export const MENU = { msgOnly: /仅回退消息/, both: /回退消息和文件/, edit: /编辑后重发/ };
export async function pickMenu(page, frag, item) {
  const card = userCards(page).filter({ hasText: frag }).last();
  await expect(card, `应有含「${frag}」的用户消息卡`).toBeVisible({ timeout: 15_000 });
  const t0 = Date.now(); let err = '';
  while (Date.now() - t0 < 12_000) {
    try {
      await card.hover({ timeout: 1_500 });
      await card.getByTitle('回滚 / 重新编辑').click({ timeout: 1_500 });
      await page.getByRole('button', { name: item }).and(page.locator('button')).first().click({ timeout: 1_500 });
      return;
    } catch (e) { err = String(e && e.message ? e.message : e).split('\n')[0]; await page.waitForTimeout(150); }
  }
  throw new Error(`没点到菜单项 ${item}:${err}`);
}
/** 卡上悬停后能点到的所有按钮标签(title|文字|aria-label)。 */
export async function cardButtonLabels(card) {
  await card.hover({ timeout: 3_000 });
  await card.page().waitForTimeout(300);
  return await card.evaluate((root) => [...root.querySelectorAll('button,[role="button"]')].map((b) => `${b.getAttribute('title') || ''}|${(b.textContent || '').trim()}|${b.getAttribute('aria-label') || ''}`).sort());
}
export const dialogLoc = (page) => page.locator('[role="dialog"], [role="alertdialog"], dialog[open]').last();
export async function waitDialog(page, what, timeout = 20_000) {
  const d = dialogLoc(page);
  await expect(d, `${what}:应弹出确认框`).toBeVisible({ timeout });
  return d;
}
export const linesOf = async (d) => (await d.innerText()).split('\n').map((s) => s.trim()).filter(Boolean);
export const clickBtn = (d, name) => d.getByRole('button', { name, exact: true }).click({ timeout: 8_000 });
export async function dialogCount(page) { return await page.locator('[role="dialog"], [role="alertdialog"], dialog[open]').count(); }

/** 找到「完成提示行」周围(往上最多 2 层、不跨过用户消息卡)的按钮标签;找不到文字返回 null。 */
export async function buttonsNear(page, needle) {
  return await page.evaluate((needleText) => {
    const list = document.querySelector('[data-cgui="message-list"]');
    if (!list) return null;
    const leaves = [...list.querySelectorAll('*')].filter((e) => !e.querySelector('*') && (e.textContent || '').replace(/\s+/g, ' ').includes(needleText));
    if (!leaves.length) return null;
    let cur = leaves[leaves.length - 1];
    const labels = [];
    for (let i = 0; i < 3 && cur && cur !== list; i += 1, cur = cur.parentElement) {
      if (cur.querySelector('[data-cgui="message-user"]')) break;
      cur.querySelectorAll('button,[role="button"]').forEach((b) => labels.push(`${b.getAttribute('title') || ''}|${(b.textContent || '').trim()}|${b.getAttribute('aria-label') || ''}`));
    }
    return labels;
  }, norm(needle));
}

// ───────── 回退相关桩(与 r211 / r228 同一手法:假命令行不做文件备份,页面发出的接口由 Playwright 按约定应答) ─────────
const previewHashOf = (files) => crypto.createHash('sha256').update([...files].sort().join('\n')).digest('hex').slice(0, 16);
export async function fileRewindStub(page, { files = ['note.txt'] } = {}) {
  const reply = (route, status, body) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
  await page.route('**/api/sessions/*/rewind-files', async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    const b = route.request().postDataJSON() || {};
    if (b.dryRun === true) return reply(route, 200, { ok: true, canRewind: true, files, previewHash: previewHashOf(files), insertions: files.length, deletions: 0 });
    if (b.expectedHash !== previewHashOf(files)) return reply(route, 409, { ok: false, code: 'FILE_REWIND_CHANGED', error: '要还原的文件在确认之后有变化，请重新确认', files, previewHash: previewHashOf(files) });
    if (!files.length) return reply(route, 200, { ok: true, restored: false, files: [] });
    return reply(route, 200, { ok: true, restored: true, files, skippedLinks: 0 });
  });
}
/** 「检查点」下拉的条目桩:按会话记录里的用户提问造条目(最新在前)。 */
export async function checkpointsStub(page, ctx) {
  await page.route('**/api/sessions/*/file-checkpoints*', async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    const sid = new URL(route.request().url()).pathname.split('/').filter(Boolean)[2];
    const file = path.join(homeDir(), '.claude', 'projects', encodeProjectDir(ctx.cwd), `${sid}.jsonl`);
    let rows = [];
    try { rows = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter((r) => r && r.type === 'user' && !r.isMeta && typeof (r.message && r.message.content) === 'string'); } catch { /* 没有文件 = 空列表 */ }
    const seen = new Set();
    const entries = rows.filter((r) => (seen.has(r.uuid) ? false : seen.add(r.uuid)))
      .map((r) => ({ messageUuid: r.uuid, ts: Date.parse(r.timestamp), label: r.message.content.replace(/\s+/g, ' ').trim().slice(0, 80) })).reverse();
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, entries }) });
  });
}
export async function openCheckpointList(page) {
  await page.getByTitle(/更多会话操作/).first().click();
  await page.getByRole('button', { name: /^检查点$/ }).first().click();
  await expect(page.getByText('只还原写文件、改文件工具改过的文件').first(), '检查点列表下方的说明行').toBeVisible({ timeout: 15_000 });
}
/** 在侧栏里把「非种子」的会话行逐个点开,找到内容含 frag 的那一条;返回其整页文字(找不到返回 null)。 */
export async function openRowContaining(page, ctx, frag) {
  const n = await freshRowCount(page, ctx);
  for (let i = 0; i < n; i += 1) {
    await clickSession(page, 'fresh', ctx, { idx: i });
    try { await expect(messageList(page).first()).toContainText(frag, { timeout: 6_000 }); return await listText(page); } catch { /* 下一行 */ }
  }
  return null;
}

// ───────── 分屏 ─────────
export const panes = (page) => page.locator('[data-testid="pane"]');
export async function openSplit(page, n = 2) {
  let split = page.getByRole('button', { name: '分屏', exact: true }).first();
  if (!(await split.count())) { await page.locator('[data-testid="panel-dock-toggle"]').first().click().catch(() => {}); await page.waitForTimeout(400); split = page.getByRole('button', { name: '分屏', exact: true }).first(); }
  await split.click({ timeout: 8_000 });
  await page.getByRole('button', { name: String(n), exact: true }).first().click({ timeout: 8_000 });
  await page.keyboard.press('Escape').catch(() => {});
  await expect(panes(page), `分屏数应为 ${n}`).toHaveCount(n, { timeout: 10_000 });
}
export async function activatePane(page, i) {
  const pane = panes(page).nth(i);
  const hint = pane.getByText(/点左侧任一会话填入本分屏/);
  if (await hint.count()) await hint.first().click(); else await pane.locator('textarea').first().click();
  await page.waitForTimeout(400);
}
export const paneText = async (page, i) => norm(await panes(page).nth(i).innerText());
export async function sendInPane(page, i, text) {
  const box = panes(page).nth(i).locator('textarea').first();
  await expect(box).toBeVisible({ timeout: 15_000 });
  await box.fill(text);
  await box.press('Enter');
}

/** 发斜杠命令(/clear、/compact):输入框的命令面板可能吞掉第一下回车,所以回车后若输入框仍有字再按一次;并确认页面真的向后端发出了含该命令的 /api/chat 请求。 */
export async function sendSlash(page, cmd) {
  const box = composerBox(page).last();
  const isPost = (r) => r.method() === 'POST' && /\/api\/chat$/.test(new URL(r.url()).pathname) && (r.postData() || '').includes(cmd);
  const posted = page.waitForRequest(isPost, { timeout: 25_000 });
  await box.fill(cmd);
  await box.press('Enter');
  await page.waitForTimeout(1200);
  if ((await box.inputValue().catch(() => '')).trim()) await box.press('Enter');
  await posted;
}
