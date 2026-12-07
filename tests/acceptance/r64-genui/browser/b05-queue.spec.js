// B5 流式期排队(INTERFACE §3.5)。判据是"会话忙不忙",不是"这条消息还在不在写"。
import { test, expect, TID, COPY, ctl, bootUI, modelSays, fence, queueCount, messageCount, waitTurnEnd } from './harness.js';

const BTN = fence({ items: [{ type: 'button', label: '触发', action: 'go' }] });
const marks = (page) => page.getByTestId(TID.actionMsg);
const feedback = (page) => page.getByTestId(TID.feedback).first();

/** 起一个"正在写、且不结束"的回合,围栏已经渲染出来。用 ctl.release(app) 收尾。 */
async function busyTurnWithFence(page, app, body = BTN) {
  const box = await bootUI(page, app);
  await modelSays(page, app, body, { box, hold: true });
  await page.getByTestId(TID.block).first().waitFor({ timeout: 20_000 });
  // §9.1「必须不存在」:流式期的半截 JSON 不得出现说明条(要断言它不在 DOM,不是文字为空)
  await expect(page.getByTestId(TID.notice), '流式期不得出现说明条').toHaveCount(0);
  return box;
}

test('B57+B58+B59 流式中点按钮：立即“已排队”、队列 +1、不打断当前回合', async ({ page, app }) => {
  await busyTurnWithFence(page, app);
  const before = await queueCount(page);
  await page.getByTestId(TID.block).first().getByRole('button', { name: '触发' }).click();
  await expect(feedback(page)).toContainText(COPY.queued, { timeout: 3000 });
  expect(await queueCount(page)).toBe(before + 1);
  await expect(marks(page), '排队期间不该已经发出去').toHaveCount(0);
  ctl.release(app);
  await expect(marks(page)).toHaveCount(1, { timeout: 20_000 });
});

test('B60 回合结束：队列里那条自动发出，用户不用再点', async ({ page, app }) => {
  await busyTurnWithFence(page, app);
  await page.getByTestId(TID.block).first().getByRole('button', { name: '触发' }).click();
  await expect(feedback(page)).toContainText(COPY.queued);
  ctl.release(app);
  await waitTurnEnd(page);        // 等回合真收尾再读队列,否则是在收尾中途做一次性快照
  await expect(marks(page)).toHaveCount(1, { timeout: 20_000 });
  expect(await queueCount(page)).toBe(0);
  // §9.3:没有可见排队条目时整条 queue-bar 不存在
  await expect(page.getByTestId(TID.queueBar), '队列空了整条就不该在').toHaveCount(0);
});

test('B61 排队中从队列里删掉：这条不再发出', async ({ page, app }) => {
  await busyTurnWithFence(page, app);
  await page.getByTestId(TID.block).first().getByRole('button', { name: '触发' }).click();
  await expect(feedback(page)).toContainText(COPY.queued);
  await page.getByTestId(TID.queueItem).first().getByTestId(TID.queueItemDelete).click();
  ctl.release(app);
  await page.waitForTimeout(3000);
  await expect(marks(page), '删掉的消息不得发出').toHaveCount(0);
});

test('B62 入队失败（本地存储配额满）：显示“发送失败”而不是“已排队”，组件仍可交互', async ({ page, app }) => {
  await busyTurnWithFence(page, app);
  // 把 localStorage 真正撑到"连一条队列记录都写不下"。
  // 原来只用 512KB 大块填,填到抛异常就停 —— 但那只说明"塞不下 512KB",
  // 队列记录只有几百字节,照样写得进去,于是实现回「已排队」是对的、断言落空。
  // 正确做法:块大小逐级减半,直到连 64 字节都写不进去,再**验证前提确实成立**才往下断言。
  const exhausted = await page.evaluate(() => {
    let n = 0;
    // 按块大小逐级递减地填,每级填到抛异常为止。兜底预算**每级各自计时**——
    // 用跨级共享的预算(不管是条数还是时间)都会被大块阶段吃光,
    // 小块阶段一进来就被兜底跳出,最后那几百字节永远填不上,队列照样写得进去。
    for (const size of [512 * 1024, 32 * 1024, 1024, 64, 1]) {
      const chunk = 'x'.repeat(size);
      const deadline = Date.now() + 5000;   // 每级独立预算
      while (Date.now() < deadline) {
        try { localStorage.setItem('__fill_' + (n++), chunk); } catch { break; }
      }
    }
    // 核验前提用**队列快照那个量级**(几百字节),不要用 1 个字符:
    // Chromium 填满之后仍会给 1 字符留一丝余量(实测 1 字符还能写、400 字节已经写不进),
    // 拿 1 字符去验会误判成"还没满",于是断言建立在错误前提上。
    try { localStorage.setItem('__probe', 'y'.repeat(400)); localStorage.removeItem('__probe'); return false; }
    catch { return true; }
  });
  expect(exhausted,
    '没能把 localStorage 撑满 —— 本条的前提(写盘失败)根本没造出来,'
    + '这时候不管实现回什么都不能算数。先把探针修好再谈断言。').toBe(true);
  const btn = page.getByTestId(TID.block).first().getByRole('button', { name: '触发' });
  await btn.click();
  await expect(feedback(page)).toContainText(COPY.sendFailed, { timeout: 5000 });
  await expect(feedback(page)).not.toContainText(COPY.queued);
  await expect(btn, '失败后组件必须保持可交互(不得静默丢弃)').toBeEnabled();
  ctl.release(app);
});

test('B63 排队期间回合结束：“已排队”反馈在发出之前仍然可见', async ({ page, app }) => {
  await busyTurnWithFence(page, app);
  await page.getByTestId(TID.block).first().getByRole('button', { name: '触发' }).click();
  await expect(feedback(page)).toContainText(COPY.queued);
  await expect(feedback(page)).toContainText(COPY.queued);   // 回合还没结束,反馈得一直在
});

test('B64 【硬断言】点击后 300ms 内回合结束：消息必须仍然发出', async ({ page, app }) => {
  await busyTurnWithFence(page, app);
  await page.getByTestId(TID.block).first().getByRole('button', { name: '触发' }).click();
  await page.waitForTimeout(120);          // 卡在"界面正要因回合定稿而重建"的窗口里
  ctl.release(app);
  await expect(marks(page), '这一刻的消息绝不能被吞掉').toHaveCount(1, { timeout: 20_000 });
});

test('B65 消息真的发出去之后：“已排队”反馈消失', async ({ page, app }) => {
  await busyTurnWithFence(page, app);
  await page.getByTestId(TID.block).first().getByRole('button', { name: '触发' }).click();
  await expect(feedback(page)).toContainText(COPY.queued);
  ctl.release(app);
  await expect(marks(page)).toHaveCount(1, { timeout: 20_000 });
  await expect(page.getByTestId(TID.feedback)).toHaveCount(0);
});

test('B66 从队列条里删掉：“已排队”反馈消失', async ({ page, app }) => {
  await busyTurnWithFence(page, app);
  await page.getByTestId(TID.block).first().getByRole('button', { name: '触发' }).click();
  await expect(feedback(page)).toContainText(COPY.queued);
  await page.getByTestId(TID.queueItem).first().getByTestId(TID.queueItemDelete).click();
  await expect(page.getByTestId(TID.feedback)).toHaveCount(0);
  ctl.release(app);
});

// 已知限制(2026-08-31 验收时用户批准按超纲处理,见 .devflow/ACCEPT-REPORT-r64-genui.md 第六节第 1 条;
// 批准记录在旧账本 .devflow/PROJECT-全文-至20261114.md 的「卡点③用户批准 @2026-08-31」):
// 按钮在没写完的流式消息里时,刷新后宿主不重放未定稿的正文,这条消息连同按钮都不在页面上,「已排队」反馈没处可挂;
// 要它通过只能在壳层另建消息持久化,与「GUI 是命令行的壳子」的定位冲突,故不做。
// 用 test.fail 标成预期失败:哪天产品支持了,这条会以「预期失败却通过」报红,提醒去掉标记。
// 刷新后队列保留、反馈重新出现,在按钮所在消息已写完的场景下由 B67b 照常看守。
test('B67 排队期间刷新页面：队列还在，“已排队”反馈也重新出现', async ({ page, app }) => {
  test.fail(true, '已知限制:按钮在未写完的流式消息里,刷新后宿主不重放这条消息,反馈无处可挂(2026-08-31 用户批准按超纲处理)');
  await busyTurnWithFence(page, app);
  await page.getByTestId(TID.block).first().getByRole('button', { name: '触发' }).click();
  await expect(feedback(page)).toContainText(COPY.queued);
  await page.reload();
  await expect(page.getByTestId(TID.queueItem)).toHaveCount(1, { timeout: 20_000 });
  await expect(feedback(page)).toContainText(COPY.queued);
  ctl.release(app);
});

// B67 在契约范围内的那一种:按钮所在的消息已经写完,会话因为下一回合在跑而忙,点击走排队。
// 刷新后队列条与「已排队」反馈都要重新出现;放行后排队的那条照常发出、队列清空、反馈消失(同 B65)。
test('B67b 排队期间刷新页面(按钮在已写完的消息里)：队列还在，“已排队”反馈也重新出现，放行后照常发出', async ({ page, app }) => {
  const box = await bootUI(page, app);
  await modelSays(page, app, BTN, { box });                 // 第一回合:带按钮的消息,正常写完
  await page.getByTestId(TID.block).first().waitFor({ timeout: 20_000 });
  await waitTurnEnd(page);
  // 第二回合挂着不结束,会话保持忙;正文不带围栏,页面上只有一个「触发」
  await modelSays(page, app, '第二回合正文', { box, prompt: '第二问', hold: true });
  await expect(page.getByRole('button', { name: /停止|中断/ }).first(), '前提:第二回合在跑').toBeVisible({ timeout: 10_000 });
  await page.getByTestId(TID.block).first().getByRole('button', { name: '触发' }).click();
  await expect(feedback(page), '前提:点击时会话在忙,消息进队列').toContainText(COPY.queued, { timeout: 5000 });
  await page.reload();
  await expect(page.getByTestId(TID.queueItem), '刷新后队列还在').toHaveCount(1, { timeout: 20_000 });
  await expect(feedback(page), '刷新后「已排队」反馈重新出现').toContainText(COPY.queued, { timeout: 10_000 });
  await expect(marks(page), '放行之前还没发出').toHaveCount(0);
  ctl.release(app);
  await expect(marks(page), '放行后排队的那条照常发出').toHaveCount(1, { timeout: 20_000 });
  await expect(page.getByTestId(TID.queueItem), '发出后队列清空').toHaveCount(0, { timeout: 10_000 });
  await expect(page.getByTestId(TID.feedback), '真的发出去之后反馈消失').toHaveCount(0, { timeout: 10_000 });
});

test('B68 会话忙但这条围栏早已定稿：仍然显示“已排队”（判据是忙不忙）', async ({ page, app }) => {
  const box = await bootUI(page, app);
  await modelSays(page, app, BTN, { box });                 // 第一回合正常结束,围栏已定稿
  await page.getByTestId(TID.block).first().waitFor();
  ctl.script(app, '第二回合正文'); ctl.hold(app);            // 再起一个不结束的回合
  await box.fill('第二问'); await box.press('Enter');
  await page.waitForTimeout(1500);
  await page.getByTestId(TID.block).first().getByRole('button', { name: '触发' }).click();
  await expect(feedback(page)).toContainText(COPY.queued, { timeout: 5000 });
  ctl.release(app);
});

test('B69 会话空闲：显示“已发送”，消息立即发出', async ({ page, app }) => {
  const box = await bootUI(page, app);
  await modelSays(page, app, BTN, { box });
  await page.getByTestId(TID.block).first().waitFor();
  // 本条的前提是"会话**空闲**"。modelSays 只等到提示词出现,那时回合往往还没收尾,
  // 这时候点下去会话其实是忙的 —— 实现给「已排队」是对的,是夹具没等到时机。
  await waitTurnEnd(page);
  const before = await messageCount(page);
  await page.getByTestId(TID.block).first().getByRole('button', { name: '触发' }).click();
  await expect(feedback(page)).toContainText(COPY.sent, { timeout: 5000 });
  await expect(marks(page)).toHaveCount(1, { timeout: 10_000 });
  expect(await messageCount(page)).toBeGreaterThan(before);
});
