// r307-reattach-hide-usage 轻档黑盒验收:
// U1【复现】默认视图 reattach 运行中隐藏当前回合的用量/速率/重做按钮，放行结束后恢复显示。
// U2【复现】聊天模式 reattach 运行中（折叠头不承载状态行）同样隐藏当前回合的用量/速率/重做按钮，点停止后恢复显示。
// U3【回归】多轮种子会话 reattach 运行中，上一轮已完成历史回合的用量行与重做按钮保持可见不被误伤。
import { test as base, expect } from '@playwright/test';
import { seedWorkspace, release } from './helpers/fixtures.mjs';
import {
  pageErrorLists,
  reloadApp,
  openWorkspaceGroup,
  clickSession,
  openNewSession,
  openSeedSession,
  sendText,
  stopBtn,
  waitStage,
  waitStopGone,
  toggleChatModeViaUI,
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

async function liveInfo(page) {
  return await page.evaluate(() => {
    const lines = [...document.querySelectorAll('[data-live-line]')];
    const inHead = lines.filter((l) => !!l.closest('[data-work-group-head]'));
    return {
      lines: lines.length,
      inHead: inHead.length,
      outHead: lines.length - inHead.length,
    };
  });
}

async function settledLive(page, settleMs = 1500) {
  await expect.poll(
    async () => (await liveInfo(page)).lines,
    { timeout: 20_000, message: '页面上应出现带实时状态的行([data-live-line])' },
  ).toBeGreaterThanOrEqual(1);
  await page.waitForTimeout(settleMs);
  return await liveInfo(page);
}

async function inspectTurn(page, { matchText = null } = {}) {
  return await page.evaluate((needle) => {
    const turns = [...document.querySelectorAll('[data-turn-uuid][data-turn-role="turn"]')];
    const el = needle
      ? turns.find((t) => (t.innerText || '').includes(needle))
      : turns[turns.length - 1];
    if (!el) return { found: false, turnCount: turns.length };
    const usageLines = [...el.querySelectorAll('[data-cgui="usage-line"]')];
    const tokRates = [...el.querySelectorAll('[data-testid="usage-tok-rate"]')];
    const buttons = [...el.querySelectorAll('button')];
    const retryBtns = buttons.filter((b) => (b.getAttribute('title') || '').includes('回滚到这条 AI 回复之前'));
    const bottomRetryBtns = buttons.filter((b) => (b.textContent || '').includes('重做这条回复'));
    return {
      found: true,
      turnCount: turns.length,
      uuid: el.getAttribute('data-turn-uuid'),
      usageLines: usageLines.length,
      usageText: usageLines[0] ? (usageLines[0].innerText || '') : '',
      tokRates: tokRates.length,
      retryBtns: retryBtns.length,
      bottomRetryBtns: bottomRetryBtns.length,
    };
  }, matchText);
}

async function startToolRound(page, ctx, { inSeed = false, enableChatMode = false } = {}) {
  if (inSeed) {
    await openSeedSession(page, ctx);
  } else {
    await openNewSession(page, ctx);
  }
  if (enableChatMode) {
    await toggleChatModeViaUI(page);
  }
  await sendText(page, `请跑工具 ${uniqueTag('M')}`);
  await expect(stopBtn(page), '发出消息后应看到停止键').toBeVisible({ timeout: 20_000 });
  await waitStage(page, ctx, 'tool3-sent');
}

async function refreshReopen(page, ctx, who = 'fresh') {
  await reloadApp(page);
  await openWorkspaceGroup(page, ctx);
  await clickSession(page, who, ctx);
  await expect(stopBtn(page), '刷新重开后应再次出现停止键(回合仍在跑)').toBeVisible({ timeout: 20_000 });
}

test('U1【复现】默认视图工具轮刷新重开:运行中隐藏用量/速率与重做按钮,放行结束后恢复显示', async ({ page }) => {
  const ctx = seedWorkspace(uniqueTag('u1'));
  await startToolRound(page, ctx);
  await refreshReopen(page, ctx, 'fresh');
  const live = await settledLive(page);
  expect.soft(live.lines, `U1:应恰有 1 个状态行,实际 ${JSON.stringify(live)}`).toBe(1);
  expect.soft(live.inHead, `U1:默认视图下状态行应在折叠头内,实际 ${JSON.stringify(live)}`).toBe(1);

  const during = await inspectTurn(page, { matchText: 'R307TOOL-' });
  expect(during.found, `U1:应能定位正在运行的回合容器,实际 ${JSON.stringify(during)}`).toBe(true);
  expect.soft(during.usageLines, `U1:运行中不应显示 [data-cgui="usage-line"],实际 ${JSON.stringify(during)}`).toBe(0);
  expect.soft(during.tokRates, `U1:运行中不应显示 [data-testid="usage-tok-rate"],实际 ${JSON.stringify(during)}`).toBe(0);
  expect.soft(during.retryBtns, `U1:运行中不应显示顶部/底部重做按钮,实际 ${JSON.stringify(during)}`).toBe(0);
  expect.soft(during.bottomRetryBtns, `U1:运行中不应显示「重做这条回复」按钮,实际 ${JSON.stringify(during)}`).toBe(0);

  release(ctx.workspaceName);
  await expect(page.locator('[data-cgui="message-list"]'), 'U1:放行后应输出 R307DONE').toContainText('R307DONE', { timeout: 20_000 });
  expect(await waitStopGone(page, 20_000), 'U1:放行后停止键应消失').toBe(true);

  await expect.poll(async () => {
    const after = await inspectTurn(page, { matchText: 'R307DONE' });
    return {
      found: after.found,
      usageLines: after.usageLines,
      tokRates: after.tokRates,
      bottomRetryBtns: after.bottomRetryBtns,
      hasInOut: after.found && after.usageText.includes('输入') && after.usageText.includes('输出'),
    };
  }, { timeout: 10_000, message: 'U1:回合结束后应恢复显示用量行、tok/s 速率与「重做这条回复」按钮' }).toEqual({
    found: true,
    usageLines: 1,
    tokRates: 1,
    bottomRetryBtns: 1,
    hasInOut: true,
  });
});

test('U2【复现】聊天模式工具轮刷新重开:无折叠头承载时同样隐藏用量/速率与重做按钮,点停止后恢复显示', async ({ page }) => {
  const ctx = seedWorkspace(uniqueTag('u2'));
  await startToolRound(page, ctx, { enableChatMode: true });
  await refreshReopen(page, ctx, 'fresh');
  const live = await settledLive(page);
  expect.soft(live.lines, `U2:应恰有 1 个状态行,实际 ${JSON.stringify(live)}`).toBe(1);
  expect.soft(live.inHead, `U2:聊天模式下状态行不应在折叠头内,实际 ${JSON.stringify(live)}`).toBe(0);
  expect.soft(live.outHead, `U2:聊天模式下状态行应在页面底部(折叠头外),实际 ${JSON.stringify(live)}`).toBe(1);

  const during = await inspectTurn(page);
  expect(during.found, `U2:应能定位聊天模式下的运行中回合容器,实际 ${JSON.stringify(during)}`).toBe(true);
  expect.soft(during.usageLines, `U2:聊天模式运行中不应显示 [data-cgui="usage-line"],实际 ${JSON.stringify(during)}`).toBe(0);
  expect.soft(during.tokRates, `U2:聊天模式运行中不应显示 [data-testid="usage-tok-rate"],实际 ${JSON.stringify(during)}`).toBe(0);
  expect.soft(during.retryBtns, `U2:聊天模式运行中不应显示重做按钮,实际 ${JSON.stringify(during)}`).toBe(0);
  expect.soft(during.bottomRetryBtns, `U2:聊天模式运行中不应显示「重做这条回复」按钮,实际 ${JSON.stringify(during)}`).toBe(0);

  await stopBtn(page).first().click({ timeout: 10_000 });
  expect(await waitStopGone(page, 15_000), 'U2:点击停止后停止键应消失').toBe(true);
  await expect.poll(async () => (await liveInfo(page)).lines, { timeout: 5_000, message: 'U2:停止后状态行应归 0' }).toBe(0);

  await expect.poll(async () => {
    const after = await inspectTurn(page);
    return {
      found: after.found,
      usageLines: after.usageLines,
      bottomRetryBtns: after.bottomRetryBtns,
      hasInOut: after.found && after.usageText.includes('输入') && after.usageText.includes('输出'),
    };
  }, { timeout: 10_000, message: 'U2:停止收尾后已落盘回合应恢复显示用量行与「重做这条回复」按钮' }).toEqual({
    found: true,
    usageLines: 1,
    bottomRetryBtns: 1,
    hasInOut: true,
  });
});

test('U3【回归】多轮种子会话工具轮刷新重开:上一轮已完成历史回合的用量行与重做按钮不受误伤', async ({ page }) => {
  const ctx = seedWorkspace(uniqueTag('u3'));
  await startToolRound(page, ctx, { inSeed: true });
  await refreshReopen(page, ctx, 'seed');
  await settledLive(page);

  const seedTurn = await inspectTurn(page, { matchText: 'R307SEED-' });
  expect(seedTurn.found, `U3:应能定位含 R307SEED- 的种子历史回合,实际 ${JSON.stringify(seedTurn)}`).toBe(true);
  expect(seedTurn.usageLines, `U3:种子历史回合的 [data-cgui="usage-line"] 应保持为 1,实际 ${JSON.stringify(seedTurn)}`).toBe(1);
  expect(seedTurn.usageText, 'U3:种子历史回合用量行应含「输入」与「输出」').toContain('输入');
  expect(seedTurn.usageText, 'U3:种子历史回合用量行应含「输入」与「输出」').toContain('输出');
  expect(seedTurn.bottomRetryBtns, `U3:种子历史回合的「重做这条回复」按钮应保持为 1,实际 ${JSON.stringify(seedTurn)}`).toBe(1);

  await stopBtn(page).first().click({ timeout: 10_000 });
  expect(await waitStopGone(page, 15_000), 'U3:收尾点击停止后停止键应消失').toBe(true);
});
