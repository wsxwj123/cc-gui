// r211-checkpoint-restore-stop 验收:回复进行中从「Checkpoint 时间线」回到快照(接口文件第四节 6 条行为,一条一个用例)。
// 只通过页面(文案 / role / title / data-* 锚点)、页面发出的请求、工作区文件与刷新后的页面观测;不 import 产品内部模块。
// 假命令行:r182 套件的 fake-claude(stallAfterChunks 让一轮回复停住、一直在进行,直到被打断)。
import fs from 'node:fs';
import { test, expect } from '@playwright/test';
import { seedSession, writeScenario, requestAbort, readRewindPoint } from './helpers/fixtures.mjs';
import * as ui from './helpers/ui.mjs';

const QUICK = { chunkCount: 2, chunkIntervalMs: 100 };
const STALL = { stallAfterChunks: 2, chunkIntervalMs: 100 };
const STOP_URL = /\/api\/chat\/[^/]+\/stop$/;
const REWIND_URL = /\/api\/sessions\/[^/]+\/rewind-files$/;
// r228:确认框按接口 3.1.2 逐行(回到检查点):标题、提问前 60 字、文件清单(桩给 1 个文件 note.txt,在工作目录内写相对路径)、会话回退行、恒有的 Bash 行、回合在跑时的行。
const L_RUNNING = '当前回合还在进行，确认后会先停止它。';
const L_BASE = (prompt) => ['回到这条消息发送前？', prompt.slice(0, 60), '会被还原的文件（1 个）：', '· note.txt', '会话消息回退到这条消息之前。', '命令行（Bash）和子代理改动的文件不会还原。'];
const NOTICE_STOPPING = '正在停止当前回合，停止后执行回退。';
const NOTICE_BUSY = '回退正在进行，这次操作没有执行。';
// r217(改法乙):旧失败句「文件已还原，但会话消息未能裁剪」随旧顺序(先还原文件、后裁剪)一起作废;新失败句见接口 3.2。
const NOTICE_TRIM_FAILED = '没有回到 checkpoint';
const TRIM_URL = /\/api\/sessions\/[^/]+\/trim$/;

const uniqueTag = () => `${Date.now().toString(36).slice(-5)}${Math.random().toString(36).slice(2, 4)}`;

/**
 * 页面发出的 POST 请求记录(停止 / 还原),另按发生先后记一条 seq:
 * 'file-preview'(文件预演 rewind-files dryRun:true)、'preview'(对话回退预览)、'stop'(停止请求发出)、'restore'(真还原文件 rewind-files dryRun:false)、'commit-ok'(对话回退提交应答 200)。
 * restores 记的是真还原请求的请求体。
 */
function trackRequests(page) {
  const rec = { stops: [], restores: [], seq: [] };
  const dryOf = (r) => { try { return JSON.parse(r.postData() || '{}').dryRun !== false; } catch { return true; } };
  page.on('request', (r) => {
    if (r.method() !== 'POST') return;
    const p = new URL(r.url()).pathname;
    if (STOP_URL.test(p)) { rec.stops.push(p); rec.seq.push('stop'); }
    if (REWIND_URL.test(p)) {
      let b = {}; try { b = JSON.parse(r.postData() || '{}'); } catch { /* 非 JSON */ }
      if (b.dryRun === false) { rec.restores.push(b); rec.seq.push('restore'); } else rec.seq.push('file-preview');
    }
    if (TRIM_URL.test(p) && dryOf(r)) rec.seq.push('preview');
  });
  page.on('response', (resp) => {
    const r = resp.request();
    if (r.method() === 'POST' && TRIM_URL.test(new URL(r.url()).pathname) && !dryOf(r) && resp.status() === 200) rec.seq.push('commit-ok');
  });
  return rec;
}

/** r228:顺序按接口 3.1.2「确认后」——先文件预演(弹框前)与对话预览、回合在跑时再停回合并等停稳、真还原文件,文件成功后才提交对话回退。比的是各请求第一次出现的位置。 */
function expectOrder(rec, expected, what) {
  const idx = expected.map((k) => rec.seq.indexOf(k));
  const missing = expected.filter((k, i) => idx[i] < 0);
  expect(missing, `${what}:这些请求没有发出;实际顺序 ${JSON.stringify(rec.seq)}`).toEqual([]);
  expect(idx, `${what}:顺序应为 ${expected.join(' → ')};实际顺序 ${JSON.stringify(rec.seq)}`).toEqual([...idx].sort((a, b) => a - b));
}

/** 回退点文件(接口 3.0.6):回到第一条消息之前的快照 = 回退到夹具历史的最后一条回复(a-<会话号>),种类 turn。 */
function expectRewindPointAtHistory(ctx) {
  const p = readRewindPoint(ctx.sid);
  expect(p, '回退点文件应已写下').not.toBeNull();
  expect(p.kind, '回退点种类').toBe('turn');
  expect(p.forkAtUuid, '回退点应是快照之前的最后一条记录(夹具历史的回复)').toBe(`a-${ctx.sid}`);
}

/** 等一轮正常结束:消息区出现第 2 个片段、停止键消失。 */
async function waitTurnDone(page) {
  await expect(ui.messageList(page), '回合应输出 2 个片段').toContainText('片段0002', { timeout: 30_000 });
  await expect(ui.stopBtn(page), '回合应正常结束(停止键消失)').toHaveCount(0, { timeout: 30_000 });
}

/**
 * 造两轮对话:第一轮正常结束(之后工作区 note.txt 改成 v1),第二轮 secondStalls=true 时停住在进行中、false 时正常结束(之后 note.txt 改成 v2)。
 * 「检查点」下拉的两个条目(第一条 / 第二条消息)由桩按接口 3.2.2 提供;文件预演与还原由桩按接口 3.2.1 应答(清单 = note.txt 一个文件),
 * 页面不再自己拍快照,note.txt 的内容不由页面还原(真实的文件还原由 r228-native-checkpoint 套件另测),本套件只验页面发出的请求与顺序。
 */
async function buildTwoTurns(page, ctx, { secondStalls }) {
  await ui.setStallNever();
  const stub = await ui.fileRewindStub(page, { files: [ctx.note] });
  await ui.fileCheckpointsStub(page, ctx);
  const p1 = `${ctx.marker} 第一轮`;
  const p2 = `${ctx.marker} 第二轮`;
  writeScenario(QUICK);
  await ui.sendMessage(page, p1);
  await waitTurnDone(page);
  fs.writeFileSync(ctx.note, 'v1\n');
  writeScenario(secondStalls ? STALL : QUICK);
  await ui.sendMessage(page, p2);
  await expect(ui.messageList(page)).toContainText(p2, { timeout: 15_000 });
  if (secondStalls) {
    await expect(ui.messageList(page), '第二轮应输出片段后停住').toContainText('片段0002', { timeout: 30_000 });
    await expect(ui.stopBtn(page), '第二轮停住时停止键应在').toHaveCount(1, { timeout: 15_000 });
  } else {
    await waitTurnDone(page);
  }
  fs.writeFileSync(ctx.note, 'v2\n');
  return { p1, p2, stub };
}

/** 时间线里这条提问的条目(显示提问前 80 字与时间,不显示快照编号)。 */
async function timelineEntry(page, prompt) {
  const row = page.locator('button').filter({ hasText: prompt }).first();
  await expect(row, `时间线里应有提问「${prompt}」的条目`).toBeVisible({ timeout: 15_000 });
  return { row };
}

/** 确认框文字拆成行(去掉「取消」「确定」两个按钮)。 */
const dialogLines = (text) => text.split('\n').map((s) => s.trim()).filter(Boolean).filter((s) => s !== '取消' && s !== '回到这里');
const confirmBtn = (dlg) => dlg.locator.getByRole('button', { name: /^回到这里$/ });
const cancelBtn = (dlg) => dlg.locator.getByRole('button', { name: /^取消$/ });
const SUCCESS_NOTICE = '工作区文件已还原到这条消息发送前的状态。';   // 接口 3.1.4:对话回退类提交成功后的结束提示沿用现有文件结果句

/** 桌面:打开时间线、点某条提问的条目,返回 { dlg }。 */
async function pickSnapshot(page, prompt, openTimeline = ui.openCheckpointTimeline) {
  await openTimeline(page);
  const { row } = await timelineEntry(page, prompt);
  await row.click({ force: true });
  const dlg = await ui.waitConfirmDialog(page, 10_000);
  expect(dlg, '点条目后应弹出确认框').not.toBeNull();
  return { dlg };
}

/** 刷新页面、重新进入会话,返回消息区文字(先等历史回复出现,保证历史已载入)。 */
async function reloadAndRead(page, ctx) {
  // 刷新后看的是「会话记录已裁剪」,与布局无关;重新打开会话的 ui.openCtxSession 等的是只在桌面布局渲染的面板坞,
  // 手机视口下先切回桌面宽度再读(B4 的手机入口与先停、还原、只发一次还原请求等断言都在这之前,期望不变)。
  const vp = page.viewportSize();
  if (vp && vp.width < 768) await page.setViewportSize({ width: 1280, height: 800 });
  await ui.openCtxSession(page, ctx);
  await page.waitForTimeout(1_500);
  return ui.messageList(page).innerText();
}

const readNote = (ctx) => fs.readFileSync(ctx.note, 'utf8');

/** 每个用例一个全新工作区与会话;收场时让假命令行把遗留回合收尾。 */
function caseTest(title, fn, { viewport } = {}) {
  test(title, async ({ page }) => {
    const ctx = seedSession(uniqueTag());
    try {
      if (viewport) await page.setViewportSize(viewport);
      await fn(page, ctx);
    } finally {
      requestAbort(ctx.workspaceName);
    }
  });
}

/** 通用的「回合在跑时点确认」后的结果断言(行为 2 / 4 共用)。 */
async function expectStopThenRestoreDone(page, ctx, rec, { p1, p2, stub }) {
  await expect(page.getByText(NOTICE_STOPPING).first(), `确认后应出现提示「${NOTICE_STOPPING}」`).toBeVisible({ timeout: 10_000 });
  expect(rec.stops.length, '确认后应发出停止请求 POST /api/chat/<进程号>/stop').toBeGreaterThanOrEqual(1);
  await expect(ui.stopBtn(page), '回合应停下(停止键消失)').toHaveCount(0, { timeout: 20_000 });
  await expect(page.getByText(SUCCESS_NOTICE).first(), `应弹出「${SUCCESS_NOTICE}」`).toBeVisible({ timeout: 20_000 });
  await expect(page.getByText(NOTICE_TRIM_FAILED), `不应出现「${NOTICE_TRIM_FAILED}」`).toHaveCount(0);
  expect(rec.restores.length, '只应发出一次还原请求').toBe(1);
  expect(rec.restores[0], '真还原请求应针对第一条消息(回到它发送前),带预演返回的 previewHash').toMatchObject({ messageUuid: ui.userUuidOf(ctx, p1), dryRun: false, expectedHash: stub.previewHash });
  expectOrder(rec, ['file-preview', 'preview', 'stop', 'restore', 'commit-ok'], '回合在跑时回到检查点');
  expectRewindPointAtHistory(ctx);
  const text = await reloadAndRead(page, ctx);
  expect(text, '刷新后会话里应已没有第一条消息').not.toContain(p1);
  expect(text, '刷新后会话里应已没有第二条消息').not.toContain(p2);
  expect(text, '刷新后快照之前的历史回复应仍在').toContain('R211 历史回复');
}

test.describe('r211 回复进行中回到 checkpoint', () => {
  caseTest('B1 回合在跑时点更早的快照:确认框多一行「当前回合还在进行,确认后会先停止它」', async (page, ctx) => {
    await ui.openCtxSession(page, ctx);
    const { p1 } = await buildTwoTurns(page, ctx, { secondStalls: true });
    const { dlg } = await pickSnapshot(page, p1);
    expect(dialogLines(dlg.text), '确认框逐行文字(最后一行为回合在跑的提示)').toEqual([...L_BASE(p1), L_RUNNING]);
    await cancelBtn(dlg).click();
  });

  caseTest('B2 回合在跑时点确认:先预览、再停止、真还原文件成功后才提交对话回退,刷新后仍在回退后的状态,之后可照常发消息', async (page, ctx) => {
    await ui.openCtxSession(page, ctx);
    const rec = trackRequests(page);
    const { p1, p2, stub } = await buildTwoTurns(page, ctx, { secondStalls: true });
    const { dlg } = await pickSnapshot(page, p1);
    await confirmBtn(dlg).click();
    await expectStopThenRestoreDone(page, ctx, rec, { p1, p2, stub });
    // 之后可以照常发消息
    writeScenario(QUICK);
    await ui.sendMessage(page, `${ctx.marker} 回退后新消息`);
    await expect(ui.messageList(page), '回退后发新消息应得到回复').toContainText('片段0002', { timeout: 30_000 });
    await expect(ui.stopBtn(page)).toHaveCount(0, { timeout: 30_000 });
  });

  caseTest('B3 停止请求延后 3 秒期间再做一次回到 checkpoint:第二次不执行,只发一次还原请求,会话裁剪到第一次所选快照', async (page, ctx) => {
    await ui.openCtxSession(page, ctx);
    const rec = trackRequests(page);
    await page.route(STOP_URL, async (route) => {
      if (route.request().method() === 'POST') await new Promise((r) => setTimeout(r, 3_000));
      await route.continue();
    });
    const { p1, p2, stub } = await buildTwoTurns(page, ctx, { secondStalls: true });
    // 第一次:回到第一条消息之前的快照 S1
    const first = await pickSnapshot(page, p1);
    await confirmBtn(first.dlg).click();
    // 停止请求被延后的这段时间里,第二次:回到 S2(第二条消息之前的快照)
    const second = await pickSnapshot(page, p2);
    await confirmBtn(second.dlg).click();
    await expect(page.getByText(NOTICE_BUSY).first(), `第二次确认后应提示「${NOTICE_BUSY}」`).toBeVisible({ timeout: 10_000 });
    // 第一次照常完成
    await expect(page.getByText(SUCCESS_NOTICE).first(), `第一次应完成并弹出「${SUCCESS_NOTICE}」`).toBeVisible({ timeout: 25_000 });
    await page.waitForTimeout(2_000);
    expect(rec.restores.length, '整个过程只应发出一次还原请求').toBe(1);
    expect(rec.stops.length, '停止请求只应发出一次').toBe(1);
    expectOrder(rec, ['file-preview', 'preview', 'stop', 'restore', 'commit-ok'], 'B3');
    expectRewindPointAtHistory(ctx);
    expect(rec.restores[0], '真还原请求应针对第一次所选的第一条消息(不是第二次点的第二条),带预演返回的 previewHash').toMatchObject({ messageUuid: ui.userUuidOf(ctx, p1), dryRun: false, expectedHash: stub.previewHash });

    const text = await reloadAndRead(page, ctx);
    expect(text, '会话应裁剪到 S1:第一条消息已不在').not.toContain(p1);
    expect(text, '会话应裁剪到 S1:第二条消息已不在').not.toContain(p2);
  });

  caseTest('B4 手机布局:回合在跑时从右上角菜单打开时间线回到更早的快照,先预览、再停、真还原文件成功后才提交对话回退', async (page, ctx) => {
    await openAppMobile(page, ctx);
    const rec = trackRequests(page);
    const { p1, p2, stub } = await buildTwoTurns(page, ctx, { secondStalls: true });
    const { dlg } = await pickSnapshot(page, p1, openTimelineMobile);
    expect(dialogLines(dlg.text).at(-1), '手机布局的确认框最后一行也应提示回合在跑').toBe(L_RUNNING);
    await confirmBtn(dlg).click();
    await expectStopThenRestoreDone(page, ctx, rec, { p1, p2, stub });
  }, { viewport: { width: 390, height: 844 } });

  caseTest('B5 没有回合在跑时点快照:确认框与原来相同,不发停止请求,文件还原、会话裁剪、结果弹窗照旧', async (page, ctx) => {
    await ui.openCtxSession(page, ctx);
    const rec = trackRequests(page);
    const { p1, p2, stub } = await buildTwoTurns(page, ctx, { secondStalls: false });
    const { dlg } = await pickSnapshot(page, p1);
    expect(dialogLines(dlg.text), '确认框逐行文字应与改动前相同(没有回合在跑的那一行)').toEqual(L_BASE(p1));
    expect(dlg.text, '确认框里不应出现「当前回合还在进行」').not.toContain('当前回合还在进行');
    await confirmBtn(dlg).click();
    await expect(page.getByText(SUCCESS_NOTICE).first(), `应弹出「${SUCCESS_NOTICE}」`).toBeVisible({ timeout: 20_000 });
    await expect(page.getByText(NOTICE_TRIM_FAILED)).toHaveCount(0);
    expect(rec.stops, '没有回合在跑时不应发停止请求').toEqual([]);
    expect(rec.restores.length, '应发出一次还原请求').toBe(1);
    expect(rec.restores[0], '真还原请求应针对第一条消息(回到它发送前),带预演返回的 previewHash').toMatchObject({ messageUuid: ui.userUuidOf(ctx, p1), dryRun: false, expectedHash: stub.previewHash });
    expectOrder(rec, ['file-preview', 'preview', 'restore', 'commit-ok'], 'B5 没有回合在跑');
    expectRewindPointAtHistory(ctx);
    await expect(page.getByText(NOTICE_STOPPING), '不应出现「正在停止当前回合」').toHaveCount(0);
    const text = await reloadAndRead(page, ctx);
    expect(text, '刷新后第一条消息已不在').not.toContain(p1);
    expect(text, '刷新后第二条消息已不在').not.toContain(p2);
    expect(text).toContain('R211 历史回复');
  });

  caseTest('B6 回合在跑时点快照后在确认框点取消:不发停止与还原请求,回合继续,文件与消息不变', async (page, ctx) => {
    await ui.openCtxSession(page, ctx);
    const rec = trackRequests(page);
    const { p1, p2, stub } = await buildTwoTurns(page, ctx, { secondStalls: true });
    const { dlg } = await pickSnapshot(page, p1);
    await cancelBtn(dlg).click();
    await expect(dlg.locator, '点取消后确认框应关闭').toBeHidden({ timeout: 5_000 });
    await page.waitForTimeout(2_000);
    expect(rec.stops, '取消后不应发停止请求').toEqual([]);
    expect(rec.restores, '取消后不应发还原请求').toEqual([]);
    await expect(ui.stopBtn(page), '回合继续,停止键应还在').toHaveCount(1);
    expect(readNote(ctx), '工作区文件不变').toBe('v2\n');
    const text = await ui.messageList(page).innerText();
    expect(text, '消息不变:第一条仍在').toContain(p1);
    expect(text, '消息不变:第二条仍在').toContain(p2);
  });
});

// ───────────────────────── 手机布局(宽度 <= 767px)的进入与入口 ─────────────────────────
async function openAppMobile(page, ctx) {
  await page.addInitScript(() => { try { localStorage.setItem('cgui-tour-seen', '1'); } catch { /* 忽略 */ } });
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await ui.dismissOverlays(page);
  const sessionsBtn = page.getByRole('banner').getByRole('button', { name: '会话', exact: true });
  await expect(sessionsBtn, '手机布局顶栏应有「会话」按钮').toBeVisible({ timeout: 60_000 });
  await sessionsBtn.click();
  // 抽屉里「会话与工作区」是折叠区,点开后才有工作区行。
  const sessionsSection = page.getByRole('complementary').getByRole('button', { name: '会话与工作区', exact: true });
  await expect(sessionsSection, '手机布局抽屉里应有「会话与工作区」').toBeVisible({ timeout: 10_000 });
  if (!(await page.locator('[data-cgui="project-row"]').first().isVisible().catch(() => false))) await sessionsSection.click();
  await ui.openSession(page, ctx);
}

/** 手机布局:右上角菜单 → 同名入口(悬停文字 Checkpoint 时间线)。幂等。找不到时报出页面上所有可见按钮名,方便定位。 */
async function openTimelineMobile(page) {
  const timelineOpen = () => page.getByText(ui.TIMELINE_NOTE).first().isVisible().catch(() => false);
  if (await timelineOpen()) return true;
  const entry = page.getByRole('button', { name: /^检查点$|Checkpoint 时间线/ }).or(page.getByTitle('Checkpoint 时间线')).first();
  const entryVisible = () => entry.isVisible().catch(() => false);
  if (!(await entryVisible())) {
    // 候选菜单键:带「更多」字样的按钮(右上角 ⋮)
    const more = page.getByTitle(/更多会话操作|更多|菜单/).or(page.getByRole('button', { name: /更多|菜单/ })).first();
    if (await more.isVisible().catch(() => false)) await more.click({ force: true });
    await entry.waitFor({ state: 'visible', timeout: 6_000 }).catch(() => {});
  }
  if (!(await entryVisible())) {
    // 手机布局的顶栏只有「会话」(抽屉)与「新建会话」两个按钮:抽屉就是那个菜单,入口若在其中(可能在「当前会话」折叠区)就点开。
    await page.getByRole('banner').getByRole('button', { name: '会话', exact: true }).click({ force: true });
    const section = page.getByRole('complementary').getByRole('button', { name: /^当前会话$/ });
    if (!(await entryVisible()) && (await section.isVisible().catch(() => false))) await section.click({ force: true });
    await entry.waitFor({ state: 'visible', timeout: 6_000 }).catch(() => {});
  }
  if (!(await entryVisible())) {
    const all = await page.evaluate(() => [...document.querySelectorAll('button,[role=button]')].filter((e) => e.getClientRects().length)
      .map((e) => `${(e.getAttribute('title') || '').slice(0, 24)}|${(e.getAttribute('aria-label') || '').slice(0, 24)}|${(e.innerText || '').trim().slice(0, 12)}`));
    expect(false, `没找到「检查点 / Checkpoint 时间线」入口;页面可见按钮 = ${JSON.stringify(all)}`).toBe(true);
  }
  await entry.click({ force: true });
  await page.getByText(ui.TIMELINE_NOTE).first().waitFor({ state: 'visible', timeout: 10_000 });
  return true;
}
