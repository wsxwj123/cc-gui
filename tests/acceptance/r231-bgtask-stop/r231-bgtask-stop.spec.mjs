// r231 "停止后台命令改走命令行的 stop_task" 验收(黑盒)。
// 唯一依据:接口文件 r231-bgtask-stop-接口.md 的第一节(对外行为变化)、第二节(错误契约)、第三节行为清单 1–10 条。
// 只由 run.sh 调起:tests/acceptance/r231-bgtask-stop/run.sh [-g 'D1 ']
// 只通过公开接口 POST /api/bgtask/kill、GET /api/bgtask/output、页面(输入框 / 右侧监控面板 / 回复文字 / 页面收到的会话流)、
// 假命令行的本机控制文件观察;不 import 任何内部模块。
//
// 用例编号 D1…D10 对应行为清单 1…10(D9 把清单第 9 条的三个例子放在同一个用例里逐个断言)。
// 每个用例用一条独立的夹具会话(D4 不需要命令行,用一个没人运行的随机会话编号)。
import { test, expect } from '@playwright/test';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { POOL, outPathOf } from './helpers/fixtures.mjs';
import {
  allStopRequestsSince, boot, finishBgTasks, getOutput, hasNotification, openRightPanel, openSessionBySearch, pidAlive,
  postKill, sendPrompt, setScenario, setStopMode, settleFakeRuns, stopRequests, taskStatus, tapStream, until, waitBodyText,
} from './helpers/ui.mjs';

const CTL = process.env.R231_CTL;
const S = (n) => POOL[n];
const TAG = (t) => t.toLowerCase();

let tap;
test.beforeEach(async ({ page }) => {
  if (!CTL) throw new Error('R231_CTL 没设置:请用 run.sh 运行');
  tap = await tapStream(page);   // 要在页面加载前挂上,才收得到会话流
  await boot(page);
});
test.afterEach(async () => {
  const alive = await settleFakeRuns(CTL);
  expect(alive, '本用例起的假命令行进程收尾时都应已退出').toEqual([]);
});

const bgStep = (tag) => ({
  t: 'bg-bash', toolId: `toolu_R231${tag}`, taskId: `bz${TAG(tag)}x`,
  command: `R231CMD${tag} npm run dev`, description: `R231DESC${tag} 模型用后台方式起的命令`,
});
const agentStep = (tag) => ({
  t: 'agent', toolId: `toolu_R231${tag}A`, taskId: `ag${TAG(tag)}x`,
  description: `R231AGENT${tag} 后台子代理`, subagentType: 'general-purpose',
});
const msgOf = (tag) => `R231${tag}T1 请起一个后台任务然后回复`;

/** 打开夹具会话、发一条消息让假命令行起来并按剧本起后台任务,等这一轮回复出现。 */
async function startTasks(page, A, tag, steps) {
  await openSessionBySearch(page, A.mark);
  setScenario(CTL, A.sid, steps);
  const t1 = msgOf(tag);
  await sendPrompt(page, t1);
  await waitBodyText(page, `R231-REPLY ${t1}`, 25_000).toBe(true);
  await page.waitForTimeout(600);   // 让后端把这一轮的流事件消化完
}

// ============================================================ 1. 命令行在、命令在跑:交给命令行停止 ============================================================

test('D1 命令行在、后台命令在跑 → 停止接口返回 native 且 killed 为空;命令行恰好收到 1 次 stop_task(task_id 为该任务);会话流里出现 stopped 的结束通知', async ({ page }) => {
  const A = S(0); const step = bgStep('D1'); const outPath = outPathOf(A.sid, step.taskId);
  await startTasks(page, A, 'D1', [step]);
  expect(taskStatus(CTL, A.sid, step.taskId), '前提:后台命令在跑').toBe('running');
  expect(fs.existsSync(outPath), '前提:输出文件存在').toBe(true);

  const r = await postKill(outPath);
  expect(r.status, 'HTTP 状态码').toBe(200);
  expect(r.body, '应答体').toEqual({ ok: true, located: true, killed: [], via: 'native' });

  const stops = stopRequests(CTL, A.sid);
  expect(stops.length, '命令行收到 stop_task 的次数').toBe(1);
  expect(stops[0].task_id, 'stop_task 的 task_id').toBe(step.taskId);
  expect(taskStatus(CTL, A.sid, step.taskId), '命令行里这条任务应已停止').toBe('stopped');
  await until(() => hasNotification(tap, step.taskId, 'stopped'), { timeout: 8_000, message: '页面收到的会话流里应出现这条任务 status 为 stopped 的 task_notification' });
});

// ============================================================ 2. 监控面板点「停止」 ============================================================

test('D2 在右侧监控面板的后台命令卡片上点「停止」→ 卡片标为已停止,页面不出现「未定位到进程」', async ({ page }) => {
  const A = S(1); const step = bgStep('D2');
  await startTasks(page, A, 'D2', [step]);
  await openRightPanel(page, 'Subagent 监控');
  await waitBodyText(page, step.description, 15_000).toBe(true);

  const row = page.locator('div', { has: page.getByText(step.description) })
    .filter({ has: page.locator('[role="button"]', { hasText: '停止' }) }).last();
  const stopBtn = row.locator('[role="button"]', { hasText: '停止' }).first();
  await expect(stopBtn, '监控面板里这条后台命令那一行应有「停止」').toBeVisible({ timeout: 10_000 });
  const [res] = await Promise.all([
    page.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === '/api/bgtask/kill', { timeout: 10_000 }),
    stopBtn.click(),
  ]);
  expect(res.status(), '页面发出的停止请求的状态码').toBe(200);

  await expect.poll(async () => page.locator('div', { has: page.getByText(step.description) }).filter({ hasText: '已停止' }).count(),
    { timeout: 10_000, message: '含该命令描述的卡片上应出现「已停止」' }).toBeGreaterThan(0);
  expect(await page.evaluate(() => document.body.innerText.includes('未定位到进程')), '页面不应出现「未定位到进程」').toBe(false);
  expect(stopRequests(CTL, A.sid).length, '命令行收到 stop_task 的次数').toBe(1);
});

// ============================================================ 3. 命令已结束:不再发 stop_task ============================================================

test('D3 命令行在、命令已结束(已发过 completed 的结束通知)、无进程持有输出文件 → 命令行收不到 stop_task,返回 process 且 located 为 false', async ({ page }) => {
  const A = S(2); const step = bgStep('D3'); const outPath = outPathOf(A.sid, step.taskId);
  await startTasks(page, A, 'D3', [step]);
  finishBgTasks(CTL, A.sid);
  await until(() => taskStatus(CTL, A.sid, step.taskId) === 'completed', { timeout: 8_000, message: '假命令行应已让命令跑完' });
  await until(() => hasNotification(tap, step.taskId, 'completed'), { timeout: 8_000, message: '页面应已收到 completed 的结束通知' });
  await page.waitForTimeout(500);

  const r = await postKill(outPath);
  expect(r.status, 'HTTP 状态码').toBe(200);
  expect(r.body, '应答体').toEqual({ ok: true, located: false, killed: [], via: 'process' });
  expect(stopRequests(CTL, A.sid).length, '已结束的命令不应再向命令行发 stop_task').toBe(0);
});

// ============================================================ 4. 没有命令行进程:按进程结束 ============================================================

test('D4 后端没有运行这个会话的命令行、有系统进程持有输出文件 → 不发 stop_task,该进程被结束,返回 process、located 为 true、killed 含该进程号', async () => {
  const sid = crypto.randomUUID();   // 没有任何会话用这个编号,后端不会为它运行命令行
  const taskId = 'bzd4x';
  const outPath = outPathOf(sid, taskId);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  const fd = fs.openSync(outPath, 'a');
  const holder = spawn('/bin/sleep', ['600'], { stdio: ['ignore', fd, 'ignore'] });   // 标准输出写进输出文件 = 持有它
  fs.closeSync(fd);   // 本进程自己不能再持有该文件,否则也会被当成持有者
  let exited = false; holder.on('exit', () => { exited = true; });
  try {
    expect(holder.pid, '前提:持有者进程已启动').toEqual(expect.any(Number));
    await new Promise((r) => setTimeout(r, 400));
    const t0 = Date.now();
    const r = await postKill(outPath);
    expect(r.status, 'HTTP 状态码').toBe(200);
    expect(r.body.ok, 'ok').toBe(true);
    expect(r.body.located, 'located').toBe(true);
    expect(r.body.killed, 'killed 应含持有者的进程号').toContain(holder.pid);
    await until(() => exited, { timeout: 5_000, message: '持有输出文件的进程应已被结束' });
    expect(pidAlive(holder.pid), '持有者进程应已不存在').toBe(false);
    expect(allStopRequestsSince(CTL, t0 - 1_000).length, '没有任何命令行进程应收到 stop_task').toBe(0);
    expect(r.body.via, 'via').toBe('process');   // 放在最后:前面各项验证了测试夹具本身有效,这一项才是本次新增的契约
  } finally {
    if (!exited) { try { holder.kill('SIGKILL'); } catch { /* 已退出 */ } }
  }
});

// ============================================================ 5. 命令行不回应:约 5 秒后改走按进程 ============================================================

test('D5 命令行收到 stop_task 后既不回错误也不发结束通知 → 4 到 8 秒内返回 process;stop_task 恰好 1 次', async ({ page }) => {
  const A = S(3); const step = bgStep('D5'); const outPath = outPathOf(A.sid, step.taskId);
  await startTasks(page, A, 'D5', [step]);
  setStopMode(CTL, A.sid, 'silent');

  const r = await postKill(outPath);
  expect(r.status, 'HTTP 状态码').toBe(200);
  expect(r.body, '应答体(没有进程持有该文件)').toEqual({ ok: true, located: false, killed: [], via: 'process' });
  expect(r.ms, '从发出请求到收到响应的毫秒数应不少于 4000').toBeGreaterThanOrEqual(4_000);
  expect(r.ms, '从发出请求到收到响应的毫秒数应不超过 8000').toBeLessThanOrEqual(8_000);
  expect(stopRequests(CTL, A.sid).length, '命令行收到 stop_task 的次数').toBe(1);
});

// ============================================================ 6. 命令行回错误:不等满 5 秒 ============================================================

test('D6 命令行对 stop_task 回错误应答 → 不超过 3 秒返回 process;stop_task 恰好 1 次', async ({ page }) => {
  const A = S(4); const step = bgStep('D6'); const outPath = outPathOf(A.sid, step.taskId);
  await startTasks(page, A, 'D6', [step]);
  setStopMode(CTL, A.sid, 'error:R231 模拟命令行拒绝停止');

  const r = await postKill(outPath);
  expect(r.status, 'HTTP 状态码').toBe(200);
  expect(r.body, '应答体(没有进程持有该文件)').toEqual({ ok: true, located: false, killed: [], via: 'process' });
  expect(r.ms, '从发出请求到收到响应的毫秒数应不超过 3000').toBeLessThanOrEqual(3_000);
  expect(stopRequests(CTL, A.sid).length, '命令行收到 stop_task 的次数').toBe(1);
});

// ============================================================ 7. 路径里的会话编号与运行这条任务的会话不一致 ============================================================

test('D7 路径里 tasks 上一级是另一个会话编号(文件名仍是这条任务的编号)→ 命令行收不到 stop_task,返回 process,这条任务仍在跑', async ({ page }) => {
  const A = S(5); const step = bgStep('D7');
  await startTasks(page, A, 'D7', [step]);
  const otherPath = outPathOf(crypto.randomUUID(), step.taskId);
  fs.mkdirSync(path.dirname(otherPath), { recursive: true });
  fs.writeFileSync(otherPath, 'R231-OTHER-SESSION-OUT\n');

  const r = await postKill(otherPath);
  expect(r.status, 'HTTP 状态码').toBe(200);
  expect(r.body, '应答体').toEqual({ ok: true, located: false, killed: [], via: 'process' });
  expect(stopRequests(CTL, A.sid).length, '命令行不应收到 stop_task').toBe(0);
  expect(taskStatus(CTL, A.sid, step.taskId), '这条任务不应被停止').toBe('running');
});

// ============================================================ 8. 同编号的在跑任务是子代理 ============================================================

test('D8 与文件名同编号的在跑任务是子代理(task_type 为 local_agent)→ 命令行收不到 stop_task,子代理不被停止,返回 process', async ({ page }) => {
  const A = S(6); const step = agentStep('D8'); const outPath = outPathOf(A.sid, step.taskId);
  await startTasks(page, A, 'D8', [step]);
  expect(taskStatus(CTL, A.sid, step.taskId), '前提:子代理任务在跑').toBe('running');
  expect(fs.existsSync(outPath), '前提:子代理输出文件存在').toBe(true);

  const r = await postKill(outPath);
  expect(r.status, 'HTTP 状态码').toBe(200);
  expect(r.body, '应答体').toEqual({ ok: true, located: false, killed: [], via: 'process' });
  expect(stopRequests(CTL, A.sid).length, '命令行不应收到 stop_task').toBe(0);
  expect(taskStatus(CTL, A.sid, step.taskId), '子代理不应被停止').toBe('running');
});

// ============================================================ 9. 路径不合形态 ============================================================

test('D9 路径不合形态(不在 tasks 目录下 / 文件名不以 .output 结尾 / 含 ..)→ 400 invalid bgtask output path,命令行收不到 stop_task', async ({ page }) => {
  const A = S(7); const step = bgStep('D9'); const good = outPathOf(A.sid, step.taskId);
  await startTasks(page, A, 'D9', [step]);
  const cases = [
    ['不在 tasks 目录下', path.join(path.dirname(path.dirname(good)), `${step.taskId}.output`)],
    ['文件名不以 .output 结尾', good.replace(/\.output$/, '.txt')],
    ['含 ..', `${path.dirname(good)}/../tasks/${step.taskId}.output`],
  ];
  for (const [label, p] of cases) {
    const r = await postKill(p);
    expect(r.status, `${label}:HTTP 状态码`).toBe(400);
    expect(r.body, `${label}:应答体`).toEqual({ error: 'invalid bgtask output path' });
  }
  expect(stopRequests(CTL, A.sid).length, '路径不合形态时命令行不应收到 stop_task').toBe(0);
  expect(taskStatus(CTL, A.sid, step.taskId), '这条任务不应被停止').toBe('running');
});

// ============================================================ 10. 停止之后输出接口照常 ============================================================

test('D10 停止之后 GET /api/bgtask/output 照常返回 → exists 为 true 且带文件内容', async ({ page }) => {
  const A = S(8); const step = bgStep('D10'); const outPath = outPathOf(A.sid, step.taskId);
  await startTasks(page, A, 'D10', [step]);

  const k = await postKill(outPath);
  expect(k.status, '前提:停止接口返回 200').toBe(200);
  expect(k.body.ok, '前提:停止接口 ok 为 true').toBe(true);

  const r = await getOutput(outPath, 0);
  expect(r.status, 'HTTP 状态码').toBe(200);
  expect(r.body.exists, 'exists').toBe(true);
  expect(JSON.stringify(r.body), '应答里应带输出文件的内容').toContain(`R231-OUT-${step.taskId}`);
});
