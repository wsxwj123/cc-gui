// r214 "会话常驻进程关闭时,回复结束、只剩后台命令在跑" 验收(黑盒)。
// 唯一依据:接口文件第一节(对外行为变化)与第四节行为清单 1–4 条。
// 只由 run.sh 调起:tests/acceptance/r214-bg-only-stopbtn/run.sh [-g 'B1 ']
// 只通过页面(输入框 / 排队栏 / 停止键 / 回复文字)、公开接口 GET /api/agents/active、假命令行的本机控制文件观察。
//
// 用例编号 B1…B4 对应行为清单 1…4。B1、B2 为【复现】(改动前应红),B3、B4 为【守卫】(改动前后都应绿)。
// 每个用例用一条独立的夹具会话;全部在「会话常驻进程」关闭(localStorage cgui-persistent-chat = 0)的前提下进行。
import { test, expect } from '@playwright/test';
import { POOL } from './helpers/fixtures.mjs';
import {
  anyStopVisible, boot, chatProcs, finishBgTasks, openSessionBySearch, pidAlive, queueItem, releaseAllRuns, runPid,
  sendPrompt, setScenario, taskStatus, unfinishedProcs, until, waitBodyText, waitStopGone,
} from './helpers/ui.mjs';

const CTL = process.env.R214_CTL;
const S = (n) => POOL[n];

test.beforeEach(async ({ page }) => {
  if (!CTL) throw new Error('R214_CTL 没设置:请用 run.sh 运行');
  // 关闭「会话常驻进程」:必须在页面加载前写入
  await page.addInitScript(() => { try { localStorage.setItem('cgui-persistent-chat', '0'); } catch {} });
  await boot(page);
  expect(await page.evaluate(() => localStorage.getItem('cgui-persistent-chat')), '前提:本地设置 cgui-persistent-chat 应为 0').toBe('0');
});
test.afterEach(async () => { releaseAllRuns(CTL); });   // 让每个假命令行退出,别晾着进程

const modelBg = (tag) => ({
  t: 'bash-modelbg', toolId: `toolu_R214${tag}M`, taskId: `bbz${tag.toLowerCase()}m`,
  command: `R214CMD${tag} npm run dev`, description: `R214DESC${tag} 模型用后台方式起的命令`,
});
const pre = (tag) => ({ t: 'text', text: `R214-PRE-${tag} 我先把服务在后台起起来` });
const msgOf = (tag, w) => `R214${tag}${w} 这是${tag}的${w}消息请照常处理`;

/**
 * 第 1 条的现场:打开夹具会话、发 T1、这一轮里模型用后台方式起了一条命令后回复结束。
 * 返回回复出现的时刻与命令步骤;此时停止键、进程状态由各用例自己断言。
 */
async function startThenBgOnly(page, A, tag) {
  const bgStep = modelBg(tag); const t1 = msgOf(tag, 'T1');
  await openSessionBySearch(page, A.mark);
  setScenario(CTL, A.sid, [pre(tag), bgStep]);
  await sendPrompt(page, t1);
  await waitBodyText(page, `R214-REPLY ${t1}`, 25_000).toBe(true);
  return { repliedAt: Date.now(), bgStep, t1 };
}

// ============================================================ 1. 回复结束后停止键消失、进程 idle、后台命令仍在跑 ============================================================

test('B1【复现】常驻关:模型用后台方式起命令、这一轮结束 → 回复出现后 8 秒内停止键消失、进程状态为 idle、后台命令仍是 running', async ({ page }) => {
  const A = S(0); const tag = 'B1';
  const { repliedAt, bgStep } = await startThenBgOnly(page, A, tag);

  await waitStopGone(page, Math.max(1_000, 8_000 - (Date.now() - repliedAt)), '回复出现后 8 秒内');
  expect(Date.now() - repliedAt, '停止键应在回复出现后 8 秒内消失').toBeLessThanOrEqual(8_500);
  expect(await anyStopVisible(page), '停止键消失后页面上不应再有「停止」按钮').toBe(false);

  const statuses = async () => (await chatProcs(page, A.sid)).map((p) => p.status);
  await until(async () => { const s = await statuses(); return s.length === 1 && s[0] === 'idle'; }, { timeout: 3_000, message: 'x' }).catch(() => {});
  expect(await statuses(), '回复结束后进程列表里本会话的 chat-process 应恰有一条且状态为 idle').toEqual(['idle']);
  expect(taskStatus(CTL, A.sid, bgStep.taskId), '后台命令仍在运行(没被杀)').toBe('running');
});

// ============================================================ 2. 此时发新消息:直接发出、进程不变 ============================================================

test('B2【复现】常驻关、只剩后台命令时发新消息 → 不进排队栏、8 秒内得到这一轮回复、未结束的进程始终只有一个且进程号不变', async ({ page }) => {
  const A = S(1); const tag = 'B2'; const t2 = msgOf(tag, 'T2');
  const { bgStep } = await startThenBgOnly(page, A, tag);
  // 这一步的停止键状态属第 1 条的断言;这里只等页面进入可发新消息的状态,最多等 20 秒
  await waitStopGone(page, 20_000, 'T1 回复后 ').catch(() => {});

  const before = await unfinishedProcs(page, A.sid);
  expect(before.length, '发 T2 之前,本会话未结束的进程应恰有一个').toBe(1);
  const pidBefore = before[0].pid;
  expect(pidBefore, '进程列表里本会话条目应带 pid').toBeTruthy();   // 列表里的 pid 是进程标识(形如 sdk-2),不一定是操作系统进程号
  const osPidBefore = runPid(CTL, A.sid);
  expect(osPidBefore, '前提:假命令行已启动').toEqual(expect.any(Number));

  await sendPrompt(page, t2);
  const t0 = Date.now();
  // 发出之后的整个等待期间,T2 都不应出现在排队栏
  let everQueued = 0;
  await until(async () => {
    everQueued = Math.max(everQueued, await queueItem(page, t2).count());
    return (await page.locator('body').innerText()).includes(`R214-REPLY ${t2}`);
  }, { timeout: 8_000, every: 100, message: 'T2 发出后 8 秒内页面应出现这一轮的回复' }).catch(() => {});
  expect(everQueued, 'T2 不应进入排队栏').toBe(0);
  const gotReply = (await page.locator('body').innerText()).includes(`R214-REPLY ${t2}`);
  expect(gotReply, 'T2 发出后 8 秒内页面应出现这一轮的回复').toBe(true);
  expect(Date.now() - t0, 'T2 的回复应在 8 秒内出现').toBeLessThanOrEqual(8_500);

  const after = await unfinishedProcs(page, A.sid);
  expect(after.length, 'T2 回复之后,本会话未结束的进程应仍恰有一个').toBe(1);
  expect(after[0].pid, '进程号应与 T2 之前相同').toBe(pidBefore);
  expect(runPid(CTL, A.sid), '假命令行最后一次启动的操作系统进程号应仍是同一个(没有重起进程)').toBe(osPidBefore);
  expect(taskStatus(CTL, A.sid, bgStep.taskId), '后台命令仍在运行').toBe('running');
});

// ============================================================ 3. 后台命令跑完:通知那一轮显示回复,之后进程结束 ============================================================

test('B3【守卫】常驻关、后台命令跑完 → 通知那一轮的回复照常显示、之后 15 秒内本会话进程结束', async ({ page }) => {
  const A = S(2); const tag = 'B3';
  const { bgStep } = await startThenBgOnly(page, A, tag);
  const pid = runPid(CTL, A.sid);
  expect(pid, '前提:假命令行已启动').toEqual(expect.any(Number));

  finishBgTasks(CTL, A.sid);
  await waitBodyText(page, `R214-NOTIFY-REPLY ${bgStep.taskId}`, 25_000).toBe(true);
  const notifiedAt = Date.now();
  expect(taskStatus(CTL, A.sid, bgStep.taskId), '后台命令应已跑完').toBe('completed');

  await until(async () => (await unfinishedProcs(page, A.sid)).length === 0, {
    timeout: 15_000, message: '通知那一轮回复出现后 15 秒内,本会话的进程应结束(状态 done / error 或不再列出)',
  });
  expect(Date.now() - notifiedAt, '进程应在 15 秒内结束').toBeLessThanOrEqual(15_500);
  await until(() => !pidAlive(pid), { timeout: 5_000, message: '假命令行进程应已退出' });
  expect((await unfinishedProcs(page, A.sid)).length, '进程结束后未结束条目数').toBe(0);
});

// ============================================================ 4. 没起后台命令:回复结束后进程结束 ============================================================

test('B4【守卫】常驻关、这一轮没起后台命令 → 回复结束后 15 秒内本会话进程结束', async ({ page }) => {
  const A = S(3); const tag = 'B4'; const t1 = msgOf(tag, 'T1');
  await openSessionBySearch(page, A.mark);
  setScenario(CTL, A.sid, [{ t: 'text', text: `R214-PRE-${tag} 这一轮不起后台命令` }]);
  await sendPrompt(page, t1);
  await waitBodyText(page, `R214-REPLY ${t1}`, 25_000).toBe(true);
  const repliedAt = Date.now();
  const pid = runPid(CTL, A.sid);
  expect(pid, '前提:假命令行已启动').toEqual(expect.any(Number));

  await until(async () => (await unfinishedProcs(page, A.sid)).length === 0, {
    timeout: 15_000, message: '回复出现后 15 秒内,本会话的进程应结束(状态 done / error 或不再列出)',
  });
  expect(Date.now() - repliedAt, '进程应在 15 秒内结束').toBeLessThanOrEqual(15_500);
  await until(() => !pidAlive(pid), { timeout: 5_000, message: '假命令行进程应已退出' });
  await waitStopGone(page, 5_000, '进程结束后 ');
});
