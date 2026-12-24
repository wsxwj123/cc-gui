// r308-steer-cutoff-order 轻档黑盒验收:
// S1【复现】直播中发并入消息并落盘后，切到另一会话再切回(快照种回+重拉历史)：
//           并入消息必须留在 AI 第 1 段与第 2 段之间，不得跑到 AI 回复上方，且只出现 1 次；回合结束后顺序保持一致。
// S2【复现】直播中连续发 2 条并入消息并落盘，期间多次切走再切回：
//           两条并入消息必须分别夹在各自 AI 段落之间，绝不扎堆倒挂到 AI 回复顶部。
// S3【回归】自带历史旧轮次并入消息的种子会话发起新回合直播并切走切回：
//           历史旧轮次并入消息与本轮主用户提问均完整保留且顺序正确。
import { test as base, expect } from '@playwright/test';
import { seedWorkspace, release } from './helpers/fixtures.mjs';
import {
  pageErrorLists,
  openNewSession,
  openSeedSession,
  clickSession,
  sendText,
  steerByKey,
  stopBtn,
  messageList,
  waitStage,
  waitStopGone,
  readMarkerOrder,
  uniqueTag,
} from './helpers/runtime.mjs';

const test = base.extend({
  page: async ({ page }, use) => {
    const errors = [];
    pageErrorLists.set(page, errors);
    page.on('pageerror', (e) => errors.push(String((e && e.message) || e)));
    await use(page);
    expect(errors, '页面不应出现未捕获错误(pageerror)').toEqual([]);
  },
});

function assertStrictOrder(res, orderedMarkers, label) {
  const { info, snippet } = res;
  for (const m of orderedMarkers) {
    expect(info[m]?.count, `${label}: 标记 ${m} 应恰出现 1 次,实际 ${JSON.stringify(info)} | ${snippet}`).toBe(1);
    expect(info[m]?.pos, `${label}: 标记 ${m} 应在消息区可见,实际 ${JSON.stringify(info)}`).toBeGreaterThanOrEqual(0);
  }
  for (let i = 0; i < orderedMarkers.length - 1; i += 1) {
    const a = orderedMarkers[i];
    const b = orderedMarkers[i + 1];
    expect(
      info[a].pos,
      `${label}: 顺序错误——「${a}」(pos=${info[a].pos}) 应排在「${b}」(pos=${info[b].pos}) 之前; 实际顺序 ${JSON.stringify(info)}`,
    ).toBeLessThan(info[b].pos);
  }
}

test('S1【复现】直播中发并入落盘后切走切回(种回+重拉历史):并入消息保持在 AI 段落之间不跑到回复上方,结束后无缝一致', async ({ page }) => {
  const ctx = seedWorkspace(uniqueTag('s1'), { mode: 'steer1' });
  const mainMsg = `R308-MAIN-${uniqueTag('m')}`;
  const steer1 = `R308-STEER1-${uniqueTag('st')}`;

  await openNewSession(page, ctx);
  await sendText(page, mainMsg);
  await expect(stopBtn(page), 'S1:发出消息后应看到停止键').toBeVisible({ timeout: 20_000 });
  await waitStage(page, ctx, 'tool1-sent');
  await expect(messageList(page), 'S1:并入前应已看到第一段正文 R308-P0').toContainText('R308-P0', { timeout: 15_000 });

  await steerByKey(page, steer1);
  await waitStage(page, ctx, 'tool2-sent');
  await expect(messageList(page), 'S1:并入吸收后应已看到第二段正文 R308-P1').toContainText('R308-P1', { timeout: 15_000 });

  // 切到种子会话再切回:命中内存快照种回(seeded=true + streamHistCutoff)并重拉含 queued_command 的历史
  await clickSession(page, 'seed', ctx);
  await expect(messageList(page), 'S1:切到种子会话应看到种子历史').toContainText(`${ctx.seed.marker}-P1`, { timeout: 15_000 });
  await page.waitForTimeout(500);
  await clickSession(page, 'fresh', ctx);
  await expect(stopBtn(page), 'S1:切回后回合仍在运行应显示停止键').toBeVisible({ timeout: 20_000 });
  await expect(messageList(page), 'S1:切回后应恢复显示 R308-P1').toContainText('R308-P1', { timeout: 15_000 });
  await page.waitForTimeout(800);

  const mid = await readMarkerOrder(page, [mainMsg, 'R308-P0', steer1, 'R308-P1']);
  assertStrictOrder(mid, [mainMsg, 'R308-P0', steer1, 'R308-P1'], 'S1-切回运行中');

  // 放行收尾
  release(ctx.workspaceName);
  await expect(messageList(page), 'S1:放行后应输出终段 R308-END').toContainText('R308-END', { timeout: 20_000 });
  expect(await waitStopGone(page, 20_000), 'S1:放行后停止键应消失').toBe(true);
  await page.waitForTimeout(600);

  const done = await readMarkerOrder(page, [mainMsg, 'R308-P0', steer1, 'R308-P1', 'R308-END']);
  assertStrictOrder(done, [mainMsg, 'R308-P0', steer1, 'R308-P1', 'R308-END'], 'S1-回合结束后');
});

test('S2【复现】直播中连续发 2 条并入消息并落盘、多次切走切回:两条并入均夹在对应 AI 段落间,绝不堆到回复上方', async ({ page }) => {
  const ctx = seedWorkspace(uniqueTag('s2'), { mode: 'steer2' });
  const mainMsg = `R308-MAIN-${uniqueTag('m')}`;
  const steer1 = `R308-STEER1-${uniqueTag('a')}`;
  const steer2 = `R308-STEER2-${uniqueTag('b')}`;

  await openNewSession(page, ctx);
  await sendText(page, mainMsg);
  await expect(stopBtn(page)).toBeVisible({ timeout: 20_000 });
  await waitStage(page, ctx, 'tool1-sent');
  await expect(messageList(page)).toContainText('R308-P0', { timeout: 15_000 });

  await steerByKey(page, steer1);
  await waitStage(page, ctx, 'tool2-sent');
  await expect(messageList(page)).toContainText('R308-P1', { timeout: 15_000 });

  // 第 1 次切走再切回
  await clickSession(page, 'seed', ctx);
  await expect(messageList(page)).toContainText(`${ctx.seed.marker}-P1`, { timeout: 15_000 });
  await page.waitForTimeout(400);
  await clickSession(page, 'fresh', ctx);
  await expect(stopBtn(page)).toBeVisible({ timeout: 20_000 });
  await expect(messageList(page)).toContainText('R308-P1', { timeout: 15_000 });

  // 再并入第 2 条，落盘后再次切走切回
  await steerByKey(page, steer2);
  await waitStage(page, ctx, 'tool3-sent');
  await expect(messageList(page)).toContainText('R308-P2', { timeout: 15_000 });

  await clickSession(page, 'seed', ctx);
  await expect(messageList(page)).toContainText(`${ctx.seed.marker}-P1`, { timeout: 15_000 });
  await page.waitForTimeout(400);
  await clickSession(page, 'fresh', ctx);
  await expect(stopBtn(page)).toBeVisible({ timeout: 20_000 });
  await expect(messageList(page)).toContainText('R308-P2', { timeout: 15_000 });
  await page.waitForTimeout(800);

  const mid = await readMarkerOrder(page, [mainMsg, 'R308-P0', steer1, 'R308-P1', steer2, 'R308-P2']);
  assertStrictOrder(mid, [mainMsg, 'R308-P0', steer1, 'R308-P1', steer2, 'R308-P2'], 'S2-二次切回运行中');

  release(ctx.workspaceName);
  await expect(messageList(page)).toContainText('R308-END', { timeout: 20_000 });
  expect(await waitStopGone(page, 20_000)).toBe(true);
  await page.waitForTimeout(600);

  const done = await readMarkerOrder(page, [mainMsg, 'R308-P0', steer1, 'R308-P1', steer2, 'R308-P2', 'R308-END']);
  assertStrictOrder(done, [mainMsg, 'R308-P0', steer1, 'R308-P1', steer2, 'R308-P2', 'R308-END'], 'S2-回合结束后');
});

test('S3【回归】含历史旧并入消息的种子会话发起新回合直播并切走切回:旧并入消息与本轮主提问均完整保留且顺序正确', async ({ page }) => {
  const ctx = seedWorkspace(uniqueTag('s3'), { mode: 'hold-tool1' });
  const newMain = `R308-NEWMAIN-${uniqueTag('m')}`;
  const seedP0 = `${ctx.seed.marker}-P0`;
  const seedSteer = `${ctx.seed.marker}-STEER`;
  const seedP1 = `${ctx.seed.marker}-P1`;

  await openSeedSession(page, ctx);
  await sendText(page, newMain);
  await expect(stopBtn(page)).toBeVisible({ timeout: 20_000 });
  await waitStage(page, ctx, 'tool1-sent');
  await expect(messageList(page)).toContainText('R308-P0', { timeout: 15_000 });

  // 切到 other 会话再切回 seed 会话(种回 + 本地 chatMessages 已清,本轮主提问必须靠历史放行保留)
  await clickSession(page, 'other', ctx);
  await expect(messageList(page)).toContainText(`${ctx.other.marker}-P1`, { timeout: 15_000 });
  await page.waitForTimeout(400);
  await clickSession(page, 'seed', ctx);
  await expect(stopBtn(page)).toBeVisible({ timeout: 20_000 });
  await expect(messageList(page)).toContainText('R308-P0', { timeout: 15_000 });
  await page.waitForTimeout(800);

  const mid = await readMarkerOrder(page, [seedP0, seedSteer, seedP1, newMain, 'R308-P0']);
  assertStrictOrder(mid, [seedP0, seedSteer, seedP1, newMain, 'R308-P0'], 'S3-旧并入与新主提问切回回归');

  release(ctx.workspaceName);
  await expect(messageList(page)).toContainText('R308-END', { timeout: 20_000 });
  expect(await waitStopGone(page, 20_000)).toBe(true);
});
