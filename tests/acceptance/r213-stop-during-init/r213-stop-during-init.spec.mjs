// r213-stop-during-init 黑盒验收:消息发出后、命令行初始化完成前点停止。
// 只依据接口文件第四节的 6 条行为清单(B1–B6,一条对一条);只通过页面(文案 / data-* 锚点)与网络请求(只数 POST /api/chat/<进程号>/stop)观测;
// 假命令行见 helpers/fake-claude.mjs(剧本项 startDelayMs 让命令行收到消息后先等这么久才吐初始化事件)。
// 标【复现】的用例在改动之前应当因断言不成立而失败;标【回归】的应当通过。
import { test as base, expect } from '@playwright/test';
import { seedPair, writeScenario, resetStatus, readStatus, requestAbort } from './helpers/fixtures.mjs';
import {
  openApp, openWorkspaceGroup, openJia, openNewSessionHome, sendMessage, stopBtn, composerBox, waitView, observe, trackStopRequests, uniqueTag, armStopLabelWatch, stopLabelsSeen,
} from './helpers/runtime.mjs';

// 监听页面的未捕获错误(pageerror),出现即失败。
const test = base.extend({
  page: async ({ page }, use) => {
    const errors = [];
    page.on('pageerror', (e) => errors.push(String((e && e.message) || e)));
    await use(page);
    expect(errors, '页面出现未捕获错误(pageerror)').toEqual([]);
  },
});

const LAST = '片段0020'; // 剧本最后一段正文
const SLOW_INIT = { startDelayMs: 8000, chunkCount: 20, chunkIntervalMs: 250 }; // 初始化拖约 8 秒,之后 20 段正文约 5 秒流完

let currentCtx = null;
/** 每个用例现建一对全新的会话甲 / 乙(各自独有标记、独立工作区)+ 清状态文件。 */
function prepare() {
  const ctx = seedPair(uniqueTag('t'));
  currentCtx = ctx;
  resetStatus(ctx.workspaceName);
  return ctx;
}

// 用例收场:让假命令行把遗留的回合尽快正常收尾(最多等 10 秒),免得占着后端拖慢下一个用例。
test.afterEach(async () => {
  if (!currentCtx) return;
  const name = currentCtx.workspaceName;
  requestAbort(name);
  for (let i = 0; i < 100; i += 1) {
    const st = readStatus(name);
    if (!st || st.openedAt == null || st.ended) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  currentCtx = null;
});

const promptOf = (k) => `R213-${k}-${uniqueTag()}`;

/** 发消息(初始化拖约 8 秒),约 2 秒后点停止。点之前确认:假命令行还没开始初始化输出、停止键在且文字还不是「停止中」。 */
async function sendThenClickStopDuringInit(page, ctx, prompt) {
  writeScenario(SLOW_INIT);
  await sendMessage(page, prompt);
  await page.waitForTimeout(2000);
  const st = readStatus(ctx.workspaceName);
  expect(st && st.openedAt, '点停止时假命令行应仍在初始化(状态里 openedAt 为 null)').toBeNull();
  await expect(stopBtn(page), '发出约 2 秒后停止键应已出现').toBeVisible({ timeout: 3_000 });
  const label = (await stopBtn(page).innerText()).trim();
  expect(label, '点之前停止键文字应是「停止」').toContain('停止');
  expect(label, '点之前停止键文字不应已是「停止中」').not.toContain('停止中');
  await stopBtn(page).click();
}

/** 输入框回到可发送状态:可见、可用、可编辑,能填进字。 */
async function expectComposerSendable(page, what) {
  const box = composerBox(page).last();
  await expect(box, `${what}:输入框应可见`).toBeVisible({ timeout: 10_000 });
  await expect(box, `${what}:输入框应可用`).toBeEnabled({ timeout: 10_000 });
  await expect(box, `${what}:输入框应可编辑`).toBeEditable({ timeout: 10_000 });
  await box.fill('R213-ready');
  await expect(box, `${what}:输入框应能填进字`).toHaveValue('R213-ready');
  await box.fill('');
}

/** B2 / B3 共用的「这一轮以停止收尾」断言:服务端回应后发出恰好 1 次停止请求;命令行收到停止;最后一段正文不出现;停止键消失;输入框可发送。 */
async function expectStoppedAfterInit(page, ctx, prompts, stops, what) {
  await expect.poll(() => stops.length, {
    timeout: 25_000,
    intervals: [200],
    message: `${what}:点停止后 25 秒内(服务端回应约在发出后 8 秒到达)应发出 POST /api/chat/<进程号>/stop 共 1 次;实际 ${stops.length} 次`,
  }).toBe(1);
  await expect.poll(() => { const s = readStatus(ctx.workspaceName); return s ? s.interruptedAtChunks : undefined; }, {
    timeout: 10_000,
    intervals: [200],
    message: `${what}:假命令行应收到停止(状态里 interruptedAtChunks 为数字,不为 null);当前状态 ${JSON.stringify(readStatus(ctx.workspaceName))}`,
  }).toEqual(expect.any(Number));
  const gone = await waitView(page, prompts, (v) => !v.stop, 15_000);
  expect(gone.ok, `${what}:停止请求发出后 15 秒内停止键应消失`).toBe(true);
  const samples = await observe(page, prompts, 6000);
  expect(samples.every((s) => !s.stop), `${what}:观察期内停止键应一直不在`).toBe(true);
  expect(samples.some((s) => s.text.includes(LAST)), `${what}:这一轮剧本里最后一段正文「${LAST}」不应出现在页面上;最后一次读到片段数 ${samples[samples.length - 1].turns[0].n}`).toBe(false);
  expect(samples[samples.length - 1].turns[0].present, `${what}:这一轮的用户消息应在页面上`).toBe(true);
  expect(stops.length, `${what}:停止请求总数应恰好 1 次`).toBe(1);
  await expectComposerSendable(page, what);
}

// ───────────────────────── B1 ─────────────────────────
test('B1 【复现】新会话第一条消息、初始化拖约 8 秒、发出约 2 秒后点停止:1 秒内停止键文字变成「停止中」', async ({ page }) => {
  const ctx = prepare();
  await openNewSessionHome(page, ctx);
  await sendThenClickStopDuringInit(page, ctx, promptOf('B1'));
  await expect(stopBtn(page), 'B1:点停止后 1 秒内停止键文字应变成「停止中」(此时服务端尚未回应)').toContainText('停止中', { timeout: 1_000 });
});

// ───────────────────────── B2 ─────────────────────────
test('B2 【复现】新会话第一条消息、初始化拖约 8 秒、期间点停止:回应到达后发出停止请求,这一轮被停止、最后一段正文不出现、停止键消失、输入框可再发送', async ({ page }) => {
  const ctx = prepare();
  const stops = trackStopRequests(page);
  await openNewSessionHome(page, ctx);
  const prompt = promptOf('B2');
  await sendThenClickStopDuringInit(page, ctx, prompt);
  await expectStoppedAfterInit(page, ctx, [prompt], stops, 'B2');
});

// ───────────────────────── B3 ─────────────────────────
test('B3 【复现】已有会话(当时没有常驻进程)发消息、初始化拖约 8 秒、期间点停止:结果同 B2', async ({ page }) => {
  const ctx = prepare();
  const stops = trackStopRequests(page);
  await openJia(page, ctx);
  const prompt = promptOf('B3');
  await sendThenClickStopDuringInit(page, ctx, prompt);
  await expectStoppedAfterInit(page, ctx, [prompt], stops, 'B3');
});

// ───────────────────────── B4 ─────────────────────────
test('B4 【回归】初始化拖约 8 秒、期间不点停止:回复照常完整出现(最后一段正文出现、共 20 段各 1 次),回复结束后停止键消失,没有停止请求', async ({ page }) => {
  const ctx = prepare();
  const stops = trackStopRequests(page);
  await openJia(page, ctx);
  const prompts = [promptOf('B4')];
  writeScenario(SLOW_INIT);
  await sendMessage(page, prompts[0]);
  const full = await waitView(page, prompts, (v) => v.text.includes(LAST), 45_000);
  expect(full.ok, `B4:45 秒内最后一段正文「${LAST}」应出现;最后一次读到片段数 ${full.v.turns[0].n}`).toBe(true);
  const done = await waitView(page, prompts, (v) => !v.stop, 15_000);
  expect(done.ok, 'B4:回复结束后 15 秒内停止键应消失').toBe(true);
  const ids = done.v.turns[0].ids;
  expect(Object.keys(ids).length, `B4:应有 20 个不同片段编号;实际 ${JSON.stringify(ids)}`).toBe(20);
  expect(Math.max(...Object.values(ids)), `B4:每个片段编号恰好出现 1 次;实际 ${JSON.stringify(ids)}`).toBe(1);
  expect(stops.length, 'B4:没点停止,不应有任何停止请求').toBe(0);
  const st = readStatus(ctx.workspaceName);
  expect(st && st.interruptedAtChunks, 'B4:假命令行不应被停止(interruptedAtChunks 为 null)').toBeNull();
});

// ───────────────────────── B5 ─────────────────────────
test('B5 【回归】回复已开始显示后点停止:停止键立即变成「停止中」,随后这一轮停下(命令行收到停止、片段数不再增加、最后一段正文不出现、停止键消失)', async ({ page }) => {
  const ctx = prepare();
  const stops = trackStopRequests(page);
  await openJia(page, ctx);
  const prompts = [promptOf('B5')];
  writeScenario({ chunkCount: 200, chunkIntervalMs: 100 });
  await sendMessage(page, prompts[0]);
  const run = await waitView(page, prompts, (v) => v.stop && v.turns[0].n >= 5, 40_000);
  expect(run.ok, `B5:40 秒内应到 5 个片段且停止键在;最后一次读到 ${run.v.turns[0].n} 个(停止键${run.v.stop ? '在' : '不在'})`).toBe(true);
  await armStopLabelWatch(page);
  await stopBtn(page).click();
  // 回复已开始时命令行几十毫秒就收尾,停止键随即消失,所以看「点之后 1 秒内停止键文字出现过『停止中』」而不是某一刻的快照。
  const deadline = Date.now() + 1_000;
  let labels = await stopLabelsSeen(page);
  while (!labels.some((t) => t.includes('停止中')) && Date.now() < deadline) {
    await page.waitForTimeout(50);
    labels = await stopLabelsSeen(page);
  }
  expect(labels.some((t) => t.includes('停止中')), `B5:点停止后 1 秒内停止键文字应出现过「停止中」;页面记录到的停止键文字变化 = ${JSON.stringify(labels)}`).toBe(true);
  await expect.poll(() => { const s = readStatus(ctx.workspaceName); return s ? s.interruptedAtChunks : undefined; }, {
    timeout: 15_000,
    intervals: [200],
    message: `B5:假命令行应收到停止(interruptedAtChunks 为数字);当前状态 ${JSON.stringify(readStatus(ctx.workspaceName))}`,
  }).toEqual(expect.any(Number));
  const gone = await waitView(page, prompts, (v) => !v.stop, 15_000);
  expect(gone.ok, 'B5:停止后 15 秒内停止键应消失').toBe(true);
  const samples = await observe(page, prompts, 4000);
  const counts = samples.map((s) => s.turns[0].n);
  // 停止刚收尾的头 0.5 秒消息区可能在重排(读数偶尔为 0),所以只要求 0.5 秒之后的读数彼此相等且不少于停止前读数。
  const settled = samples.filter((s) => s.dt >= 500).map((s) => s.turns[0].n);
  expect(settled.length, 'B5:应有 0.5 秒之后的读数').toBeGreaterThan(0);
  expect(new Set(settled).size, `B5:停下之后(0.5 秒起)片段数应保持不变;各次读数 = ${counts.join(',')}`).toBe(1);
  expect(settled[0], `B5:停下之后的片段数不应少于停止前读到的 ${run.v.turns[0].n};各次读数 = ${counts.join(',')}`).toBeGreaterThanOrEqual(run.v.turns[0].n);
  expect(samples.some((s) => s.text.includes('片段0200')), 'B5:剧本最后一段正文「片段0200」不应出现').toBe(false);
  expect(stops.length, 'B5:停止请求总数应恰好 1 次').toBe(1);
});

// ───────────────────────── B6 ─────────────────────────
test('B6 【回归】新会话第一条在初始化期间被停下、这一轮收尾后,在同一窗格再发一条(不拖初始化):照常得到完整回复(7 段各 1 次),没有新的停止请求,仍在同一会话(第一条用户消息与新回复同屏),侧栏里本工作区只多出 1 个会话', async ({ page }) => {
  const ctx = prepare();
  const stops = trackStopRequests(page);
  // 开始前先数一次侧栏会话行数(其他工作区默认收起、数量不变,差值只反映本用例)。
  await openApp(page);
  await openWorkspaceGroup(page, ctx);
  const rowsBefore = await page.locator('[data-cgui="session-row"]').count();
  // 与 B2 相同的流程:新建会话进首页,初始化拖约 8 秒,发出后点停止,等这一轮收尾。
  await openNewSessionHome(page, ctx);
  const first = promptOf('B6a');
  const second = promptOf('B6b');
  const prompts = [first, second];
  await sendThenClickStopDuringInit(page, ctx, first);
  const idle = await waitView(page, [first], (v) => !v.stop, 40_000);
  expect(idle.ok, 'B6:点停止后 40 秒内第一轮应收尾(停止键消失)').toBe(true);
  const stopsBefore = stops.length;
  // 同一窗格再发一条(不拖初始化)。
  writeScenario({ chunkCount: 7, chunkIntervalMs: 100 });
  await sendMessage(page, second);
  const full = await waitView(page, prompts, (v) => v.turns[1].n === 7 && !v.stop, 30_000);
  expect(full.ok, `B6:30 秒内第二轮应得到 7 个片段且停止键消失;最后一次读到 ${full.v.turns[1].n} 个(停止键${full.v.stop ? '在' : '不在'})`).toBe(true);
  const ids = full.v.turns[1].ids;
  expect(Object.keys(ids).length, `B6:第二轮应有 7 个不同片段编号;实际 ${JSON.stringify(ids)}`).toBe(7);
  expect(Math.max(...Object.values(ids)), `B6:第二轮每个片段编号恰好 1 次;实际 ${JSON.stringify(ids)}`).toBe(1);
  expect(full.v.turns[1].seg.includes(LAST), `B6:第二轮不应出现第一轮剧本的最后一段正文「${LAST}」`).toBe(false);
  await expect.poll(() => { const s = readStatus(ctx.workspaceName); return s ? s.ended : undefined; }, {
    timeout: 10_000,
    intervals: [200],
    message: 'B6:第二轮假命令行应自然收尾(ended 为 true)',
  }).toBe(true);
  const st = readStatus(ctx.workspaceName);
  expect(st.interruptedAtChunks, `B6:第二轮不应被停止(interruptedAtChunks 为 null);当前状态 ${JSON.stringify(st)}`).toBeNull();
  expect(st.chunksEmitted, 'B6:第二轮假命令行应输出 7 个片段').toBe(7);
  expect(stops.length, 'B6:发第二条之后不应再有停止请求').toBe(stopsBefore);
  // 仍在同一个会话:窗格消息区里同时有第一条(被停下的)用户消息与第二条的回复。
  expect(full.v.turns[0].present, `B6:窗格消息区里应仍能看到第一条(被停下的)用户消息「${first}」`).toBe(true);
  expect(full.v.turns[1].present, `B6:窗格消息区里应能看到第二条用户消息「${second}」`).toBe(true);
  // 侧栏:本工作区因这一整个用例只多出一个会话。
  await openWorkspaceGroup(page, ctx);
  await expect.poll(() => page.locator('[data-cgui="session-row"]').count(), {
    timeout: 15_000,
    intervals: [250],
    message: `B6:侧栏会话行数应比开始前(${rowsBefore})多 1`,
  }).toBe(rowsBefore + 1);
  await page.waitForTimeout(1500);
  expect(await page.locator('[data-cgui="session-row"]').count(), `B6:稳定 1.5 秒后侧栏会话行数仍应比开始前(${rowsBefore})多 1`).toBe(rowsBefore + 1);
});
