// r211 验收套件的运行时守卫、导航与页面操作。
// 铁规:只连 127.0.0.1 上本套件自己的隔离实例;只通过页面(文案 / role / title / data-* 锚点)与公开 HTTP 接口观测,不读源码、不读应用内部状态。
// 页面操作的写法参照 r120-checkpoint/helpers/ui.mjs 与 r182-stop-keep-partial/helpers/runtime.mjs。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { expect } from '@playwright/test';
import { manifestPath, projectDir } from './fixtures.mjs';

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
export const TIMELINE_NOTE = '只还原写文件、改文件工具改过的文件；命令行和子代理改的文件不会还原。';
export async function openCheckpointTimeline(page) {
  const opened = page.getByText(TIMELINE_NOTE).first();   // 接口 3.1.5:列表下方恒有这一行
  if (await opened.isVisible().catch(() => false)) return true;
  const item = page.getByRole('button', { name: /^检查点$/ }).first();
  if (!(await item.isVisible().catch(() => false))) {
    const more = page.getByTitle(/更多会话操作/).first();
    await more.waitFor({ state: 'visible', timeout: 30_000 });
    await more.click({ force: true });
    await item.waitFor({ state: 'visible', timeout: 8_000 });
  }
  await item.click({ force: true });
  await opened.waitFor({ state: 'visible', timeout: 10_000 });
  return true;
}
export async function waitConfirmDialog(page, timeout = 12_000) {
  const dialog = page.locator('[role="dialog"], [role="alertdialog"], dialog[open]').last();
  try { await dialog.waitFor({ state: 'visible', timeout }); } catch { return null; }
  return { locator: dialog, text: await dialog.innerText().catch(() => '') };
}

// ───────────────────────── r228:文件还原接口桩(接口 3.1.2 / 3.2.1) ─────────────────────────
// 本套件用假命令行,不做文件备份;页面发出的 POST /api/sessions/:id/rewind-files 由 Playwright 按接口约定的形态应答
// (预演 → 200 canRewind;还原 → 核对 expectedHash 后 200)。真实的文件预演与还原由 r228-native-checkpoint 套件用真命令行另测。
// holdRestore:true 时,真还原(dryRun:false)的请求被挂住,release() 后才应答。files 为空时页面按约定不应调用真还原。
const previewHashOf = (files) => crypto.createHash('sha256').update([...files].sort().join('\n')).digest('hex').slice(0, 16);
export async function fileRewindStub(page, { files = [], holdRestore = false } = {}) {
  const rec = { previews: [], restores: [], seq: [] };
  let open;
  const gate = new Promise((r) => { open = r; });
  const reply = (route, status, body) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
  await page.route('**/api/sessions/*/rewind-files', async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    const b = route.request().postDataJSON() || {};
    if (b.dryRun === true) {
      rec.previews.push(b); rec.seq.push('file-preview');
      return reply(route, 200, { ok: true, canRewind: true, files, previewHash: previewHashOf(files), insertions: files.length, deletions: 0 });
    }
    rec.restores.push(b); rec.seq.push('file-restore');
    if (holdRestore) await gate;
    if (b.expectedHash !== previewHashOf(files)) return reply(route, 409, { ok: false, code: 'FILE_REWIND_CHANGED', error: '要还原的文件在确认之后有变化，请重新确认', files, previewHash: previewHashOf(files) });
    if (!files.length) return reply(route, 200, { ok: true, restored: false, files: [] });
    return reply(route, 200, { ok: true, restored: true, files, skippedLinks: 0 });
  });
  return { rec, release: () => open(), previewHash: previewHashOf(files) };
}
/** 文件还原确认框(接口 3.1.2:恒有「命令行(Bash)和子代理改动的文件不会还原。」一行):等它出现,点名为 buttonName 的按钮。 */
export const FILE_DIALOG_FIXED_LINE = '命令行（Bash）和子代理改动的文件不会还原。';
export async function confirmFileRewindDialog(page, buttonName, timeout = 15_000) {
  const dlg = page.locator('[role="dialog"], [role="alertdialog"], dialog[open]').filter({ hasText: FILE_DIALOG_FIXED_LINE }).last();
  await expect(dlg, `应弹出文件还原确认框(含「${FILE_DIALOG_FIXED_LINE}」)`).toBeVisible({ timeout });
  await dlg.getByRole('button', { name: buttonName, exact: true }).click({ timeout: 5_000 });
  return dlg;
}

/** 本用例会话记录里的用户提问行(正文为字符串且含本用例标记),按文件顺序。 */
export function userRowsOf(ctx) {
  const file = path.join(projectDir(ctx.tag), `${ctx.sid}.jsonl`);
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } })
    .filter((r) => r && r.type === 'user' && r.message && typeof r.message.content === 'string' && r.message.content.includes(ctx.marker));
}
export const userUuidOf = (ctx, text) => { const r = userRowsOf(ctx).find((x) => x.message.content === text); return r ? r.uuid : null; };
/** 「检查点」下拉的条目桩(接口 3.2.2):假命令行不写 file-history-snapshot,按会话记录里的用户提问造条目;最新在前,label 取压掉连续空白后的前 80 字。 */
export async function fileCheckpointsStub(page, ctx) {
  await page.route('**/api/sessions/*/file-checkpoints*', async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    const seen = new Set();
    const entries = userRowsOf(ctx).filter((r) => (seen.has(r.uuid) ? false : seen.add(r.uuid)))
      .map((r) => ({ messageUuid: r.uuid, ts: Date.parse(r.timestamp), label: r.message.content.replace(/\s+/g, ' ').trim().slice(0, 80) })).reverse().slice(0, 100);
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, entries }) });
  });
}
