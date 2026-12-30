// r241 用例工具:场景搭建、切档位、按脚本让模型发工具调用、读"模型看到的工具结果"、识别界面上的各种卡片。
// 全部只走界面 / HTTP / 文件 / 外部进程记录,不 import 产品代码。
import { expect, test } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { seedSession, mockDir, uniq, homeDir, claudeDir } from './fixtures.mjs';
import { boot, openSession, sendPrompt } from './ui.mjs';

export const API = () => process.env.R241_API_BASE;
export const MOCK_BASE = () => process.env.R241_MOCK_BASE;
export const MODE = { default: '逐步确认', acceptEdits: '接受编辑', plan: '规划', auto: '自动', dontAsk: '不打扰', bypassPermissions: '放任' };
// 接口文件里逗号写的是半角;界面文案可能是全角,两种都认
export const DENY_REASON_DONTASK = /当前为「不打扰」档[:：]未预授权的操作一律拒绝。切换权限档位后重试。/;
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- 假模型脚本与工具结果 ----------
const ctlFile = () => path.join(mockDir(), 'ctl.json');
export function addScript(mark, steps) {
  let ctl = {};
  try { ctl = JSON.parse(fs.readFileSync(ctlFile(), 'utf8')); } catch { ctl = {}; }
  ctl.scripts = { ...(ctl.scripts || {}), [mark]: steps };
  fs.mkdirSync(mockDir(), { recursive: true });
  fs.writeFileSync(ctlFile(), JSON.stringify(ctl));
}
/** t0 之后模型收到的工具结果(按 id 去重,按先后)。 */
export function resultsSince(t0) {
  const seen = new Map();
  let lines = [];
  try { lines = fs.readFileSync(path.join(mockDir(), 'requests.jsonl'), 'utf8').split('\n').filter(Boolean); } catch { /* 还没有 */ }
  for (const l of lines) {
    let r; try { r = JSON.parse(l); } catch { continue; }
    if (r.at < t0) continue;
    for (const t of r.toolResults) if (!seen.has(t.id)) seen.set(t.id, t);
  }
  return [...seen.values()];
}

// ---------- 场景 ----------
/** 建工作区 + 会话,进应用,打开会话,切到指定档位。files:{相对路径:内容};git:true 时在工作区 git init。 */
export async function scene(page, name, { mode, files = {}, git = false } = {}) {
  const s = seedSession(`${name}-${uniq('')}`);
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(s.cwd, rel)), { recursive: true });
    fs.writeFileSync(path.join(s.cwd, rel), content);
  }
  if (git) execFileSync('git', ['init', '-q'], { cwd: s.cwd });
  await boot(page);
  await openSession(page, s);
  if (mode) await setMode(page, mode);
  return { ...s, t0: Date.now(), exists: (rel) => fs.existsSync(path.join(s.cwd, rel)), read: (rel) => fs.readFileSync(path.join(s.cwd, rel), 'utf8') };
}
export const modeButton = (page) => page.locator('[data-testid="permission-mode-selector"]');
export async function setMode(page, mode) {
  await modeButton(page).click();
  await page.locator(`[role="option"][data-mode="${mode}"]`).click();
  await expect(modeButton(page), `档位应切到「${MODE[mode]}」`).toContainText(MODE[mode]);
}
/** 让模型在下一回合按 steps 依次发工具调用,并把提示发出去。 */
export async function startTurn(page, steps) {
  const mark = uniq('R241M');
  addScript(mark, steps);
  await sendPrompt(page, `${mark} 请按约定调用工具`);
  return mark;
}

// ---------- 卡片 ----------
export const normalCard = (page) => page.locator('div').filter({ hasText: /Claude 想使用/ }).filter({ has: page.getByRole('button', { name: /^允许/ }) }).last();
export const outsideCard = (page) => page.locator('div').filter({ hasText: /Claude 想访问工作目录之外的路径/ }).filter({ has: page.getByRole('button', { name: /^授权此目录/ }) }).last();
export const askCard = (page) => page.locator('div').filter({ hasText: /Claude 需要你的选择/ }).filter({ has: page.getByRole('button', { name: /^提交/ }) }).last();
/** 当前可见的是哪种卡:'normal' | 'outside' | 'ask' | null。 */
export async function cardKind(page) {
  if (await normalCard(page).isVisible().catch(() => false)) return 'normal';
  if (await outsideCard(page).isVisible().catch(() => false)) return 'outside';
  if (await askCard(page).isVisible().catch(() => false)) return 'ask';
  return null;
}
/** 等任意一种卡出现(最多 ms 毫秒),返回种类;超时返回 null。 */
export async function waitCard(page, ms = 45_000) {
  const t = Date.now();
  while (Date.now() - t < ms) { const k = await cardKind(page); if (k) return k; await sleep(300); }
  return null;
}
/** 等普通确认卡;出现的是别种卡或超时都让用例失败,并说清实际出现了什么。 */
export async function expectNormalCard(page, what, ms = 45_000) {
  const k = await waitCard(page, ms);
  expect(k, `${what}:期望出现普通确认卡(有「记住」下拉与「允许」按钮),实际出现:${k === null ? '没有任何卡' : k === 'outside' ? '工作区外路径卡' : '提问卡'}`).toBe('normal');
  return normalCard(page);
}
/** 当前可见的卡:{ kind, loc }(没有卡时 loc 为 null)。 */
export async function currentCard(page) {
  const kind = await cardKind(page);
  const loc = kind === 'normal' ? normalCard(page) : kind === 'outside' ? outsideCard(page) : kind === 'ask' ? askCard(page) : null;
  return { kind, loc };
}
/** 等一张确认卡(普通卡或工作区外路径卡均可);没有卡或出现的是提问卡都让用例失败。 */
export async function expectAnyCard(page, what, ms = 45_000) {
  const k = await waitCard(page, ms);
  expect(k === 'normal' || k === 'outside', `${what}:期望弹出确认卡,实际:${k === null ? '没有任何卡(调用可能已直接执行)' : '提问卡'}`).toBe(true);
  return currentCard(page);
}
export async function denyCurrent(page) { const { loc } = await currentCard(page); await loc.getByRole('button', { name: '拒绝', exact: true }).click(); }
export async function allowCurrent(page) {
  const { kind, loc } = await currentCard(page);
  await (kind === 'outside' ? loc.getByRole('button', { name: /^仅本次允许/ }) : loc.getByRole('button', { name: /^允许/ })).click();
}
export async function cardText(page) { const { loc } = await currentCard(page); return loc ? (await loc.innerText().catch(() => '')) : ''; }
/** 等当前卡上出现某段文字(用来区分连续几张卡)。 */
export async function waitCardWith(page, frag, ms = 60_000) {
  const t = Date.now();
  while (Date.now() - t < ms) { if ((await cardText(page)).includes(frag)) return true; await sleep(300); }
  return false;
}
export async function waitCardWithout(page, frag, ms = 30_000) {
  const t = Date.now();
  while (Date.now() - t < ms) { if (!(await cardText(page)).includes(frag)) return true; await sleep(300); }
  return false;
}
import { UI_SELECT_SELECTOR, readUiSelectOptions } from '../../ui-select-helper.mjs';

export const rememberOptions = async (card) => {
  const sel = card.locator(UI_SELECT_SELECTOR).first();
  const opts = await readUiSelectOptions(card.page(), sel);
  return opts.map((o) => o.text);
};
export const clickDeny = (card) => card.getByRole('button', { name: '拒绝', exact: true }).click();
export const clickAllow = (card) => card.getByRole('button', { name: /^允许/ }).click();

/**
 * 等本场景里模型收到至少 n 个工具结果。等的过程中盯着界面:一旦出现卡片就记下种类(stopOnCard 为真时立即返回)。
 * 返回 { results, cards:[出现过的卡种类] }。
 */
export async function awaitResults(page, t0, n, { ms = 100_000, stopOnCard = false } = {}) {
  const cards = [];
  const t = Date.now();
  for (;;) {
    const results = resultsSince(t0);
    const k = await cardKind(page);
    if (k) { cards.push(k); if (stopOnCard) return { results, cards: [...new Set(cards)] }; }
    if (results.length >= n) { await sleep(600); const k2 = await cardKind(page); if (k2) cards.push(k2); return { results, cards: [...new Set(cards)] }; }
    if (Date.now() - t > ms) return { results, cards: [...new Set(cards)] };
    await sleep(400);
  }
}

// ---------- 权限接口 ----------
export async function pendingItems() {
  const r = await fetch(`${API()}/api/permissions/pending`);
  const j = await r.json();
  return Array.isArray(j) ? j : (j.items || []);
}
export async function respondRaw(item, body) {
  const r = await fetch(`${API()}/api/permissions/respond/${item.id}`, { method: 'POST', headers: { 'content-type': 'application/json', 'X-CGUI-Nonce': item.nonce }, body: JSON.stringify(body) });
  return { status: r.status, text: await r.text() };
}
/** 用例收尾:把遗留的待处理卡全部拒绝,免得挂着影响后面的用例。 */
export async function clearPending() {
  for (let i = 0; i < 6; i += 1) {
    let items = [];
    try { items = await pendingItems(); } catch { return; }
    if (!items.length) return;
    for (const it of items) await respondRaw(it, { decision: 'deny', userConfirmed: true }).catch(() => {});
    await sleep(500);
  }
}
// ---------- 后台代理 ----------
export const bgCard = (page) => page.locator('div').filter({ hasText: /后台代理/ }).filter({ has: page.getByRole('button', { name: /^允许/ }) }).last();
export async function waitBgCard(page, ms = 90_000) {
  const t = Date.now();
  while (Date.now() - t < ms) { if (await bgCard(page).isVisible().catch(() => false)) return bgCard(page); await sleep(400); }
  return null;
}
export async function dispatch(body, base = API()) {
  const r = await fetch(`${base}/api/agents/background/dispatch`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const text = await r.text();
  let json = null; try { json = JSON.parse(text); } catch { /* */ }
  return { status: r.status, text, json };
}
export async function pendingOn(base) {
  const r = await fetch(`${base}/api/permissions/pending`); const j = await r.json();
  return Array.isArray(j) ? j : (j.items || []);
}
export async function respondOn(base, item, body) {
  const r = await fetch(`${base}/api/permissions/respond/${item.id}`, { method: 'POST', headers: { 'content-type': 'application/json', 'X-CGUI-Nonce': item.nonce }, body: JSON.stringify(body) });
  return { status: r.status, text: await r.text() };
}
/** 等 resultsSince(t0) 至少 n 个结果(不看界面)。 */
export async function waitResults(t0, n, ms = 120_000) {
  const t = Date.now();
  while (Date.now() - t < ms) { const r = resultsSince(t0); if (r.length >= n) return r; await sleep(500); }
  return resultsSince(t0);
}
export function useCleanup() { test.afterEach(async () => { await clearPending(); }); }

// ---------- 临时家目录里的设置(改完必须还原) ----------
export async function withHomeFiles(patches, fn) {
  const saved = patches.map((p) => ({ file: p.file, old: fs.existsSync(p.file) ? fs.readFileSync(p.file, 'utf8') : null }));
  try {
    for (const p of patches) { fs.mkdirSync(path.dirname(p.file), { recursive: true }); fs.writeFileSync(p.file, p.content); }
    return await fn();
  } finally {
    for (const s of saved) { if (s.old === null) fs.rmSync(s.file, { force: true }); else fs.writeFileSync(s.file, s.old); }
  }
}
export const settingsFile = () => path.join(claudeDir(), 'settings.json');
export const homeSettings = (obj) => ({ file: settingsFile(), content: JSON.stringify({ env: {}, ...obj }, null, 2) });
export { homeDir };
