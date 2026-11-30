// P2:页面类(行为清单 2)。打开已有若干轮的会话 → 在输入框发一条消息 → 假命令行这一轮写下约 9MB 的回复并结束
// → 等页面回合结束、历史刷新后,这条消息显示在它自己那轮回复之上、同文字的用户消息只有一条;重新打开会话后顺序与条数不变。
// 当前代码上应因断言失败而红(复现)。
import { test, expect } from '@playwright/test';
import { MB, seedSession, dropSession, uniqueTag, writeScenario, requestAbort, aLabel, qLabel, sizeOf } from './helpers/fixtures.mjs';
import { getMessages, openApp, openSession, sendMessage, userCards, stopBtn } from './helpers/runtime.mjs';
import { roundsSpec, charsFor, ABOUT_9MB } from './helpers/sizing.mjs';

test.describe.configure({ timeout: 360_000 });

const REPLY_MARK = 'R218NEWREPLY';

/** 在页面里按文档顺序量:发出的那条用户消息有几张卡、它与「新回复」「上一轮历史回复」的先后。 */
async function readLayout(page, sendText, prevMark) {
  const cards = await userCards(page).filter({ hasText: sendText }).count();
  const order = await page.evaluate(({ send, reply, prev, listSel, cardSel }) => {
    const list = document.querySelector(listSel);
    if (!list) return { error: 'no list' };
    const cardsHit = Array.from(list.querySelectorAll(cardSel)).filter((c) => (c.textContent || '').includes(send));
    const findText = (needle, inside) => {
      const w = document.createTreeWalker(list, NodeFilter.SHOW_TEXT);
      let n = w.nextNode();
      while (n) {
        if ((n.nodeValue || '').includes(needle) && !(inside && cardsHit.some((c) => c.contains(n)))) return n;
        n = w.nextNode();
      }
      return null;
    };
    const replyNode = findText(reply, true);
    const prevNode = findText(prev, true);
    const card = cardsHit[0] || null;
    const after = (a, b) => Boolean(a && b && (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING));
    return {
      hasReply: Boolean(replyNode), hasPrev: Boolean(prevNode), hasCard: Boolean(card),
      cardBeforeReply: card && replyNode ? after(card, replyNode) : null,
      prevBeforeCard: card && prevNode ? after(prevNode, card) : null,
    };
  }, { send: sendText, reply: REPLY_MARK, prev: prevMark, listSel: '[data-cgui="message-list"]', cardSel: '[data-cgui="message-user"]' });
  return { cards, ...order };
}

// checkPrev=false 用于重新打开会话:最新一轮回复约 9MB 时第一页只有这一轮的提问与回复(行为清单 1),
// 上一轮回复在左边更早的一页里、页面不会自动加载,所以重新打开时不查「上一轮回复在它之前」。
function assertLayout(stage, lay, { checkPrev = true } = {}) {
  expect(lay.hasReply, `${stage}:页面上应显示这一轮的新回复(${REPLY_MARK})`).toBe(true);
  expect(lay.cards, `${stage}:页面上含这条消息文字的用户消息应恰好 1 条`).toBe(1);
  expect(lay.cardBeforeReply, `${stage}:这条消息应显示在它自己那轮回复之上(用户消息卡在新回复之前)`).toBe(true);
  if (checkPrev) expect(lay.prevBeforeCard, `${stage}:这条消息应紧接在上一轮历史回复之后(上一轮回复在它之前)`).toBe(true);
}

test('P2 最新一轮回复约9MB:刚发出的消息在这一轮结束后显示在它自己那轮回复上面且只显示一次,重新打开会话后不变', async ({ page }) => {
  const tag = uniqueTag();
  const ctx = seedSession(tag, await roundsSpec(3));
  const sendText = `R218SEND${tag}`;
  const prevMark = aLabel(tag, 2);
  writeScenario({ chunkCount: 3, chunkIntervalMs: 100, textPrefix: `${REPLY_MARK} `, bigReplyBytes: await charsFor(9 * MB) });
  try {
    await openApp(page);
    await openSession(page, ctx, prevMark);
    // 对照:选择器认得出历史里的用户消息卡(第 2 轮的提问)。
    await expect(userCards(page).filter({ hasText: qLabel(tag, 2) }), '对照:历史里第 2 轮的提问应显示为 1 张用户消息卡').toHaveCount(1);
    await sendMessage(page, sendText);
    const shownAtOnce = await userCards(page).filter({ hasText: sendText }).first().waitFor({ state: 'attached', timeout: 5_000 }).then(() => true, () => false);
    test.info().annotations.push({ type: 'shownAtOnce', description: `发出后 5 秒内页面是否已有这条用户消息卡:${shownAtOnce}` });
    await expect(page.getByText(REPLY_MARK).first(), '这一轮的新回复应显示出来').toBeVisible({ timeout: 90_000 });
    await expect(stopBtn(page), '这一轮应结束(停止键消失)').toHaveCount(0, { timeout: 90_000 });
    await page.waitForTimeout(5_000); // 给回合结束后的历史刷新留时间

    // 夹具自检:假命令行确实写下了约 9MB 的回复,且这条提问在会话记录里只有一条(读不带 limit 的全量)。
    const full = await getMessages(ctx);
    expect(full.status, '夹具自检:读全量应为 200').toBe(200);
    const msgs = full.body.messages;
    expect(msgs.filter((m) => m.type === 'user' && m.text === sendText).length, '夹具自检:会话记录里这条提问应恰好 1 条').toBe(1);
    const lastSize = sizeOf(msgs[msgs.length - 1]);
    expect(msgs[msgs.length - 1].type, '夹具自检:最后一条应是回复').toBe('turn');
    expect(lastSize, `夹具自检:新回复应约 9MB,实测 ${(lastSize / MB).toFixed(2)}MB`).toBeGreaterThanOrEqual(ABOUT_9MB.lo);
    expect(lastSize, `夹具自检:新回复应约 9MB,实测 ${(lastSize / MB).toFixed(2)}MB`).toBeLessThanOrEqual(ABOUT_9MB.hi);

    assertLayout(`回合结束后(发出后5秒内已显示=${shownAtOnce})`, await readLayout(page, sendText, prevMark));

    // 重新打开会话(整页重新加载 → 再点开同一会话)。
    await openApp(page);
    await openSession(page, ctx, sendText); // 第一页里确实有的内容:刚发的那句话(上一轮回复在更早的一页,不在页面上)
    await expect(page.getByText(REPLY_MARK).first(), '重新打开后新回复应显示').toBeVisible({ timeout: 60_000 });
    await page.waitForTimeout(2_000);
    assertLayout('重新打开后', await readLayout(page, sendText, prevMark), { checkPrev: false });
  } finally {
    requestAbort(ctx.workspaceName);
    writeScenario({});
    dropSession(ctx);
  }
});
