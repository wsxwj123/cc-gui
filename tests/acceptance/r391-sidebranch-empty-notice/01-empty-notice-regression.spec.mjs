// r391-sidebranch-empty-notice 纯黑盒验收：
// 非终态 result（带 parent_tool_use_id 的子代理 result / 去抖转空闲后同进程复活续跑）不得误弹「provider 没有返回任何内容」；
// 真正的终态空回复仍须提示；正常回复不受影响。
import {
  startIsolatedServer,
  waitFor,
} from './helpers/r391-harness.mjs';
import {
  bootApp,
  expect,
  messageList,
  openSessionByTitle,
  sendIdleMessage,
  stopBtn,
  test,
} from './helpers/ui-helpers.mjs';

let srv;

test.beforeAll(async () => {
  srv = await startIsolatedServer({ tag: 'r391-empty-notice', enableFakeCloudflared: false });
});

test.afterEach(async () => {
  if (srv) await srv.stopAllChats();
});

test.afterAll(async () => {
  if (srv) await srv.stop();
});

const NOTICE = '没有返回任何内容';

async function startRound(page, tag, title, scenario) {
  const ws = srv.createWorkspace(`ws-${tag}`);
  const sess = srv.writeSession(ws, { title });
  await bootApp(page, srv.base);
  await openSessionByTitle(page, sess.title, { workspaceName: ws.name, waitText: 'R391_INIT_REPLY' });
  srv.setScenario(ws.name, scenario);
  await sendIdleMessage(page, `R391_${tag}_START`);
  return { ws, sess };
}

async function expectFlag(ws, flag, timeout, label) {
  const ok = await waitFor(() => srv.hasFlag(ws.name, flag), timeout);
  expect(ok, label).toBe(true);
}

test('T01 [行为1] 主回合流内先到带 parent_tool_use_id 的子代理 result 后主回合继续输出：不弹空回复提示、正文正常、用量不被污染', async ({ page }) => {
  test.setTimeout(60_000);
  const { ws } = await startRound(page, 't01', 'R391_T01_子代理result先到', { mode: 'parent-result-first', reviveDelayMs: 4600 });
  await expectFlag(ws, 'parent-result-sent', 15_000, '假命令行应已发出带 parent_tool_use_id 的子代理 result');
  // 结果到达后的一段时间内也不得弹提示（等待本地 done/收尾窗口过去）
  await page.waitForTimeout(1200);
  const earlyText = await page.locator('body').innerText();
  expect(earlyText, '子代理 result 到达后不得立即弹空回复提示').not.toContain(NOTICE);

  const list = messageList(page).first();
  await expect(list, '主回合最终正文应显示').toContainText('R391_PARENT_RESULT_REPLY', { timeout: 25_000 });
  await expect(stopBtn(page)).toHaveCount(0, { timeout: 15_000 });
  await page.waitForTimeout(600);
  const bodyText = await page.locator('body').innerText();
  expect(bodyText, '主回合结束后仍不得出现空回复提示').not.toContain(NOTICE);
  expect(bodyText, '子代理 result 的用量（output_tokens=777）不得污染主回合界面').not.toMatch(/输出\s*777/);
});

test('T02 [行为2] 顶层空 result 转空闲后同进程复活续跑：发送流不得误弹空回复提示，复活后正文正常显示', async ({ page }) => {
  test.setTimeout(60_000);
  const { ws } = await startRound(page, 't02', 'R391_T02_空闲后复活续跑', { mode: 'empty-result-revive', reviveDelayMs: 4600 });
  await expectFlag(ws, 'empty-result-sent', 15_000, '假命令行应已发出顶层空 result');
  await page.waitForTimeout(1200);
  expect(await page.locator('body').innerText(), '非终态 done 到达后不得弹空回复提示').not.toContain(NOTICE);

  const list = messageList(page).first();
  await expect(list, '复活后的正文应显示').toContainText('R391_REVIVE_REPLY', { timeout: 25_000 });
  await expect(stopBtn(page)).toHaveCount(0, { timeout: 15_000 });
  await page.waitForTimeout(600);
  const bodyText = await page.locator('body').innerText();
  expect(bodyText, '复活续跑结束前后都不得出现空回复提示').not.toContain(NOTICE);
});

test('T03 [行为3] 真正的终态空回复（模型正常结束、无任何内容）仍显示空回复提示', async ({ page }) => {
  test.setTimeout(45_000);
  const { ws } = await startRound(page, 't03', 'R391_T03_终态空回复', { mode: 'normal-empty' });
  await expectFlag(ws, 'normal-empty-sent', 15_000, '假命令行应已发出终态空 result');
  await expect.poll(async () => (await page.locator('body').innerText()).includes(NOTICE), { timeout: 12_000, message: '终态空回复应显示「provider 没有返回任何内容」提示' }).toBe(true);
  const bodyText = await page.locator('body').innerText();
  expect(bodyText).toContain('常见原因');
});

test('T04 [行为4] 正常有内容的流式回复不弹提示、正文正常显示', async ({ page }) => {
  test.setTimeout(45_000);
  await startRound(page, 't04', 'R391_T04_正常回复', { mode: 'fast', chunkCount: 3, chunkIntervalMs: 40 });
  const list = messageList(page).first();
  await expect(list).toContainText('片段0003', { timeout: 15_000 });
  await expect(stopBtn(page)).toHaveCount(0, { timeout: 10_000 });
  await page.waitForTimeout(400);
  expect(await page.locator('body').innerText()).not.toContain(NOTICE);
});
