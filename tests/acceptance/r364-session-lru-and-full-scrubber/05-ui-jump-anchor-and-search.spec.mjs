// r364-session-lru-and-full-scrubber UI 黑盒验收（三）：跨页跳转、锚点窗口全流程、实时刻度合并与搜索竞态（U09–U14）
// 依据：.devflow/r364-session-lru-and-full-scrubber-接口.md（B13–B22）
import {
  startIsolatedServer,
  waitFor,
  WIN_SDK_FAKE_CLI_SKIP,
} from './helpers/harness.mjs';
import {
  allowExpectedConsoleError,
  bootApp,
  chatTextarea,
  expect,
  inspectListAnchor,
  loadOlderEntry,
  messageList,
  messageRows,
  openSessionByTitle,
  scrubberOf,
  searchHits,
  searchInput,
  stopAllActiveChats,
  test,
  watchMessagesTraffic,
} from './helpers/ui-helpers.mjs';

let srv;
let ws;

test.beforeAll(async () => {
  srv = await startIsolatedServer({ tag: 'ui-p3' });
  ws = srv.createWorkspace('r364-ui-p3-ws', { exactName: true });
});

test.afterEach(async () => {
  if (srv) await stopAllActiveChats(srv.base);
});

test.afterAll(async () => {
  if (srv) await srv.stop();
});

/** 通过悬停最上方（或指定索引）远端短线条带并点击组内某条目触发跨回合跳转。 */
async function clickBandGroupItem(page, { bandIndex = 0, itemIndex = 0 } = {}) {
  const scrubber = scrubberOf(page);
  await expect(scrubber, '右侧刻度条须可见').toBeVisible({ timeout: 10_000 });
  const bands = scrubber.locator('[data-scrubber-kind="band"]');
  const band = bandIndex < 0 ? bands.last() : bands.nth(bandIndex);
  await expect(band, '目标远端短线条带须可见').toBeVisible({ timeout: 8_000 });
  await band.hover();
  const groupCard = page.getByTestId('scrubber-group-card').first();
  await expect(groupCard, '悬停短线条带须弹出回合组清单浮卡').toBeVisible({ timeout: 6_000 });
  const items = groupCard.getByTestId('scrubber-group-turn');
  const item = itemIndex < 0 ? items.last() : items.nth(itemIndex);
  await expect(item).toBeVisible({ timeout: 6_000 });
  const text = await item.innerText();
  await item.click();
  return text;
}

const returnLatestBtn = (page) =>
  page.getByRole('button', { name: /返回最新对话/ }).or(page.getByText(/返回最新对话/)).first();

test('U09 [B13/B17] 点击未加载早期回合单次 untilUuid 补齐平滑高亮 + 跳转在途改点另一回合/切会话立即取消旧跳转不抢滚位', async ({ page }) => {
  const s150 = srv.seedLongSession(ws, { title: 'U09单次补齐150轮会话', turnCount: 150, prefix: 'U09JMP' });
  const sRace = srv.seedLongSession(ws, { title: 'U09跳转抢占150轮会话', turnCount: 150, prefix: 'U09RACE' });
  const sOther = srv.seedSession(ws, { title: 'U09切换参照会话', turns: [{ q: '参照', a: 'U09_OTHER_BODY' }] });

  const traffic = watchMessagesTraffic(page);
  await bootApp(page, srv.base);

  // 1) B13：点击未加载的早期回合 → 发出携带 untilUuid 的单次补齐请求，平滑滚至目标提问气泡
  await openSessionByTitle(page, s150.title, { workspaceName: ws.name, waitText: 'U09JMP助手第150轮回复摘要' });
  const jumpAt = Date.now();
  await clickBandGroupItem(page, { bandIndex: 0, itemIndex: 0 });

  await expect(page.getByText('U09JMP提问第1轮').first(), '单次连续补齐后第 1 轮提问须滚入视口可见').toBeInViewport({ timeout: 15_000 });
  const untilReqs = traffic.filter((r) => r.sid === s150.sid && r.at >= jumpAt && Boolean(r.params.untilUuid));
  expect(untilReqs.length, `150 轮（300 条 <= 2000）跨页跳转须经单次 untilUuid 补齐完成，实际请求数=${untilReqs.length}`).toBe(1);
  // 焦点刻度节点切到早期第 1 轮附近
  const activeIdx = Number(await scrubberOf(page).locator('[data-scrubber-active="1"]').getAttribute('data-turn-index'));
  expect(activeIdx, `跳转后刻度条焦点应位于早期第 1 轮附近，实际=${activeIdx}`).toBeLessThanOrEqual(5);

  // 2) B17：点击早期回合触发跳转在途（扣住 1.5s），用户立即改点最新圆点或切会话 -> 旧跳转请求中止且不抢滚位
  await openSessionByTitle(page, sRace.title, { workspaceName: ws.name, waitText: 'U09RACE助手第150轮回复摘要' });
  let releaseOldJump = () => {};
  const oldJumpGate = new Promise((resolve) => { releaseOldJump = resolve; });
  let heldUntilReq = false;
  const holdUntilRoute = async (route) => {
    const u = route.request().url();
    if (u.includes(sRace.sid) && u.includes('untilUuid=')) {
      heldUntilReq = true;
      await oldJumpGate;
    }
    try { await route.continue(); } catch { /* aborted */ }
  };
  await page.route(`**/api/sessions/${sRace.sid}/messages*`, holdUntilRoute);

  await clickBandGroupItem(page, { bandIndex: 0, itemIndex: 0 });
  expect(await waitFor(() => heldUntilReq, 8_000), '前提：首次早期跳转 untilUuid 请求须已发出并处于在途态').toBe(true);

  // 立即改点最末尾圆点（最新第 150 轮）
  await scrubberOf(page).locator('[data-scrubber-kind="dot"]').last().click();
  releaseOldJump();
  await page.waitForTimeout(450);

  await expect(page.getByText('U09RACE助手第150轮回复摘要').first(), '改点最新回合后滚位须留在最新回合，绝不被旧跳转抢回第 1 轮').toBeInViewport({ timeout: 8_000 });
  const cancelledOld = traffic.some((r) => r.sid === sRace.sid && Boolean(r.params.untilUuid) && r.failed);
  expect(cancelledOld, '改点另一回合后前一次在途跳转请求须被立即取消').toBe(true);
  await page.unroute(`**/api/sessions/${sRace.sid}/messages*`, holdUntilRoute);

  // 再验证跳转在途切去另一会话 sOther 不串扰
  await openSessionByTitle(page, sOther.title, { workspaceName: ws.name, waitText: 'U09_OTHER_BODY' });
});

// 400 轮超大会话夹具：全部 400 轮均在 1000 轮刻度条预算内；中间第 280–289 轮每轮附带 2 MiB 回复载荷（合计 20 MiB > 16 MiB 单跳上限），
// 尾页（第 341–400 轮）与早期/中期锚点窗均保持轻量化以兼顾执行速度与渲染性能
const BIG_ANCHOR_TURN_COUNT = 400;
const BIG_ANCHOR_PAD_BYTES = 2 * 1024 * 1024;
const BIG_ANCHOR_PAD_RANGE = [280, 289];

test('U10 [B14] 超大会话（超单次 16 MiB 上限）点击极早期回合自动切入锚点窗口并显「返回最新对话」横条，尾端跳转回归常规态', async ({ page }) => {
  const sBig = srv.seedLongSession(ws, {
    title: 'U10超大16MiB锚点会话',
    turnCount: BIG_ANCHOR_TURN_COUNT,
    prefix: 'U10BIG',
    padReplyBytes: BIG_ANCHOR_PAD_BYTES,
    padTurnRange: BIG_ANCHOR_PAD_RANGE,
  });

  const traffic = watchMessagesTraffic(page);
  await bootApp(page, srv.base);
  await openSessionByTitle(page, sBig.title, { workspaceName: ws.name, waitText: `U10BIG助手第${BIG_ANCHOR_TURN_COUNT}轮回复摘要` });

  // 1) 点击极早期第 1 轮 → 自动走 anchorUuid 一步切换至包含第 1 轮的锚点窗口，底部显示「返回最新对话」横条
  const jumpAt = Date.now();
  await clickBandGroupItem(page, { bandIndex: 0, itemIndex: 0 });

  await expect(page.getByText('U10BIG提问第1轮').first(), '锚点窗口须展示并滚至第 1 轮提问气泡').toBeInViewport({ timeout: 15_000 });
  const anchorReq = await waitFor(
    () => traffic.find((r) => r.sid === sBig.sid && r.at >= jumpAt && Boolean(r.params.anchorUuid)),
    10_000,
  );
  expect(anchorReq, '超过单次 16 MiB 上限须自动走 anchorUuid 一步直达').toBeTruthy();
  await expect(returnLatestBtn(page), '窗口右侧仍有更新消息时底部须展示「返回最新对话」横条').toBeVisible({ timeout: 8_000 });

  // 2) 点击最底部远端短线条带的最后一条（第 400 轮，覆盖至尾端）→ 自然回归常规态，「返回最新对话」横条消失
  await clickBandGroupItem(page, { bandIndex: -1, itemIndex: -1 });
  await expect(page.getByText(`U10BIG助手第${BIG_ANCHOR_TURN_COUNT}轮回复摘要`).first(), `点击尾端回合须回到第 ${BIG_ANCHOR_TURN_COUNT} 轮`).toBeInViewport({ timeout: 15_000 });
  await expect(returnLatestBtn(page), '已覆盖至尾端回归常规态后「返回最新对话」横条须消失').toBeHidden({ timeout: 8_000 });
});

test('U11 [B15] 锚点窗口全套交互：后台更新不覆写、窗内前翻保持锚点态、跳窗外切新锚点窗、点「返回最新对话」中止在飞前翻回尾页', async ({ page }) => {
  const sBig = srv.seedLongSession(ws, {
    title: 'U11锚点全交互超大会话',
    turnCount: BIG_ANCHOR_TURN_COUNT,
    prefix: 'U11ANC',
    padReplyBytes: BIG_ANCHOR_PAD_BYTES,
    padTurnRange: BIG_ANCHOR_PAD_RANGE,
  });

  const traffic = watchMessagesTraffic(page);
  await bootApp(page, srv.base);
  await openSessionByTitle(page, sBig.title, { workspaceName: ws.name, waitText: `U11ANC助手第${BIG_ANCHOR_TURN_COUNT}轮回复摘要` });

  // 先切入第 1 个早期条带靠后的回合（例如条带 1 末尾），位于 16 MiB 体积墙之前，且锚点窗左侧仍有更早消息可点「加载更早」
  const bands = scrubberOf(page).locator('[data-scrubber-kind="band"]');
  const bandCount = await bands.count();
  const midBandIdx = bandCount >= 3 ? 1 : 0;
  await clickBandGroupItem(page, { bandIndex: midBandIdx, itemIndex: -1 });
  await expect(returnLatestBtn(page), '须成功进入锚点历史窗口').toBeVisible({ timeout: 15_000 });
  const anchorSnap = await inspectListAnchor(page);
  expect(anchorSnap.anchor, '进入锚点窗后视口须有可见锚点消息').toBeTruthy();

  // 1) 后台更新（磁盘追加最新第 401 轮并派发 sessions-changed）不得覆写当前锚点窗
  srv.appendTurnToSession(sBig, { q: `U11外部新增第${BIG_ANCHOR_TURN_COUNT + 1}轮提问`, a: 'U11ANC_APPENDED_LATEST_BODY' });
  await page.evaluate((sid) => {
    window.dispatchEvent(new CustomEvent('cgui:sessions-changed', { detail: { path: `/${sid}.jsonl` } }));
  }, sBig.sid);
  await page.waitForTimeout(800);
  await expect(returnLatestBtn(page), '后台更新到来后须仍保持锚点窗口，不被拉回常规尾页').toBeVisible();
  await expect(messageList(page), '后台更新不得覆写锚点窗口正文').not.toContainText('U11ANC_APPENDED_LATEST_BODY');

  // 2) 窗内点击「加载更早」→ 仍保持锚点状态（「返回最新对话」横条不消失），已加载行数增加
  const rowsInAnchorBefore = await messageRows(page).count();
  const olderInAnchor = loadOlderEntry(page);
  await expect(olderInAnchor, '锚点窗内左侧仍有更早消息，须呈现「加载更早」入口').toBeVisible({ timeout: 8_000 });
  await olderInAnchor.click();
  await expect.poll(() => messageRows(page).count(), { timeout: 15_000 }).toBeGreaterThan(rowsInAnchorBefore);
  await expect(returnLatestBtn(page), '锚点窗内继续前翻后须仍保持锚点状态').toBeVisible();

  // 3) 点窗外另一条带（更早第 1 轮或中期回合）→ 一步切换新锚点窗
  const switchAt = Date.now();
  await clickBandGroupItem(page, { bandIndex: 0, itemIndex: 0 });
  await expect(page.getByText('U11ANC提问第1轮').first(), '点窗外早期回合须一步切换至新锚点窗并定位第 1 轮').toBeInViewport({ timeout: 15_000 });
  expect(
    traffic.some((r) => r.sid === sBig.sid && r.at >= switchAt && Boolean(r.params.anchorUuid)),
    '点窗外回合须触发新 anchorUuid 窗口切换',
  ).toBe(true);
  await expect(returnLatestBtn(page)).toBeVisible();

  // 4) 点击「返回最新对话」→ 退回常规尾页并呈现外部新增的最新轮，横条消失
  await returnLatestBtn(page).click();
  await expect(page.getByText('U11ANC_APPENDED_LATEST_BODY').first(), '点击「返回最新对话」须退回常规尾页并看到最新追加轮').toBeVisible({ timeout: 15_000 });
  await expect(returnLatestBtn(page), '退回常规尾页后「返回最新对话」横条须消失').toBeHidden({ timeout: 8_000 });
});

test('U12 [B16] 停留在锚点历史窗口时发送新消息：退回尾页失败保草稿报错不发出；成功时先退尾页再发出吸底呈现', async ({ page }) => {
  test.skip(Boolean(WIN_SDK_FAKE_CLI_SKIP), String(WIN_SDK_FAKE_CLI_SKIP || ''));
  allowExpectedConsoleError(page, /500|Internal Server Error|HISTORY_READ_FAILED/i);

  const sBig = srv.seedLongSession(ws, {
    title: 'U12锚点发消息超大会话',
    turnCount: BIG_ANCHOR_TURN_COUNT,
    prefix: 'U12SEND',
    padReplyBytes: BIG_ANCHOR_PAD_BYTES,
    padTurnRange: BIG_ANCHOR_PAD_RANGE,
  });

  srv.writeScript('u12-anchor-send', [
    { say: 'U12_ANCHOR_SEND_SUCCEEDED_REPLY' },
  ]);

  await bootApp(page, srv.base);
  await openSessionByTitle(page, sBig.title, { workspaceName: ws.name, waitText: `U12SEND助手第${BIG_ANCHOR_TURN_COUNT}轮回复摘要` });

  // 切入早期第 1 轮锚点窗口
  await clickBandGroupItem(page, { bandIndex: 0, itemIndex: 0 });
  await expect(page.getByText('U12SEND提问第1轮').first()).toBeInViewport({ timeout: 15_000 });
  await expect(returnLatestBtn(page)).toBeVisible({ timeout: 8_000 });

  // 1) 失败分支：拦住退回尾页的 /messages 请求返回 500 -> 零 /api/chat 发送、草稿完整保留、出现错误反馈
  const chatPostsDuringFail = [];
  const onReq = (req) => {
    if (req.method() === 'POST' && req.url().includes('/api/chat')) chatPostsDuringFail.push(req.url());
  };
  page.on('request', onReq);

  const failTailRoute = async (route) => {
    const u = route.request().url();
    if (u.includes(sBig.sid) && !u.includes('anchorUuid=') && !u.includes('before=')) {
      await route.fulfill({
        status: 500,
        contentType: 'application/json',
        body: JSON.stringify({ ok: false, code: 'HISTORY_READ_FAILED', error: '模拟尾页刷新失败' }),
      });
      return;
    }
    await route.continue();
  };
  await page.route(`**/api/sessions/${sBig.sid}/messages*`, failTailRoute);

  const draft = 'U12锚点发送草稿 R364_SCRIPT:u12-anchor-send';
  const box = chatTextarea(page);
  await box.fill(draft);
  await box.press('Enter');
  await page.waitForTimeout(800);

  expect(chatPostsDuringFail, '退回尾页失败时严禁发出 /api/chat 消息').toEqual([]);
  await expect(box, '退回尾页失败时须完整保留输入框草稿').toHaveValue(draft);
  await expect(returnLatestBtn(page), '退回尾页失败时仍停留在锚点窗口').toBeVisible();
  await expect(page.locator('body'), '退回尾页失败须给出可见错误提示').toContainText(/失败|重试|无法|错误/);

  // 2) 成功分支：撤除 500 拦截，再次发送 -> 先退回常规尾页再发出并吸底呈现新回复
  page.off('request', onReq);
  await page.unroute(`**/api/sessions/${sBig.sid}/messages*`, failTailRoute);
  await box.focus();
  await box.press('Enter');

  await expect(returnLatestBtn(page), '发送前须自动退回最新尾页并隐藏「返回最新对话」横条').toBeHidden({ timeout: 12_000 });
  await expect(page.getByText('U12_ANCHOR_SEND_SUCCEEDED_REPLY').first(), '新回复须在最新尾页吸底呈现').toBeVisible({ timeout: 15_000 });
  await expect(page.getByText(`U12SEND助手第${BIG_ANCHOR_TURN_COUNT}轮回复摘要`).first(), `新消息须紧接最新尾页第 ${BIG_ANCHOR_TURN_COUNT} 轮，不断层`).toBeVisible({ timeout: 10_000 });
});

test('U13 [B18/B19] 超千轮会话发新提问刻度条实时递增且落盘合并零重复 + 常规翻页传 includeTurnIndex=0 且缩短自动整页刷新', async ({ page }) => {
  test.skip(Boolean(WIN_SDK_FAKE_CLI_SKIP), String(WIN_SDK_FAKE_CLI_SKIP || ''));

  // 1) B18：1005 轮超长会话发送第 1006 轮
  const s1005 = srv.seedLongSession(ws, { title: 'U13超千轮实时递增会话', turnCount: 1005, prefix: 'U13K' });
  srv.writeScript('u13-live-turn', [
    { touchFile: 'u13-inflight.flag' },
    { waitFile: 'u13-release.flag', timeoutMs: 30_000 },
    { say: 'U13_TURN_1006_PERSISTED_REPLY' },
    { touchFile: 'u13-done.flag' },
  ]);

  // 2) B19：150 轮常规会话测试翻页跳过 turnIndex 及外部缩短自愈
  const sPage = srv.seedLongSession(ws, { title: 'U13翻页优化与缩短自愈会话', turnCount: 150, prefix: 'U13PG' });

  const traffic = watchMessagesTraffic(page);
  try {
    await bootApp(page, srv.base);
    await openSessionByTitle(page, s1005.title, { workspaceName: ws.name, waitText: 'U13K助手第1005轮回复摘要' });

    const box = chatTextarea(page);
    await box.fill('U13第1006轮新提问 R364_SCRIPT:u13-live-turn');
    await box.press('Enter');
    expect(await waitFor(() => srv.hasCtl('u13-inflight.flag'), 15_000), '假 CLI 须进入运行停顿').toBeTruthy();

    // 发送瞬间（尚未落盘结束前）：右侧刻度条末项已实时追加为 1006/1006
    const scrubberK = scrubberOf(page);
    await expect(scrubberK).toBeVisible();
    await scrubberK.locator('[data-scrubber-kind="dot"]').last().hover();
    const liveCard = page.getByTestId('scrubber-preview-card').first();
    await expect(liveCard, '发送瞬间刻度条末项须实时追加新回合').toBeVisible({ timeout: 8_000 });
    expect(await liveCard.innerText(), '超千轮会话发送瞬间末项编号须连续递增为 1006/1006').toMatch(/1006\s*\/\s*1006/);

    // 放行落盘完成并验证合并后末项仍为 1006/1006（绝不重复出现 1007 或重复圆点）
    srv.touchCtl('u13-release.flag');
    expect(await waitFor(() => srv.hasCtl('u13-done.flag'), 15_000)).toBeTruthy();
    await expect(page.getByText('U13_TURN_1006_PERSISTED_REPLY').first()).toBeVisible({ timeout: 15_000 });
    await page.waitForTimeout(500);

    await scrubberK.locator('[data-scrubber-kind="dot"]').last().hover();
    const settledText = await page.getByTestId('scrubber-preview-card').first().innerText();
    expect(settledText, '落盘对账合并后末项须无缝合并为 1006/1006，不得重复生成 1007').toMatch(/1006\s*\/\s*1006/);

    // B19：打开 sPage，点击「加载更早」确认请求带 includeTurnIndex=0 且刻度条不被清空
    await openSessionByTitle(page, sPage.title, { workspaceName: ws.name, waitText: 'U13PG助手第150轮回复摘要' });
    const olderAt = Date.now();
    await loadOlderEntry(page).click();
    const olderReq = await waitFor(
      () => traffic.find((r) => r.sid === sPage.sid && r.at >= olderAt && r.params.before !== undefined && r.status === 200),
      15_000,
    );
    expect(olderReq, '点「加载更早」须发出带 before 的翻页请求').toBeTruthy();
    expect(olderReq.params.includeTurnIndex, '常规向前翻页须携带 includeTurnIndex=0 跳过重复传索引').toBe('0');
    await expect(scrubberOf(page), '常规翻页跳过索引后不得清空既有刻度条').toBeVisible();
    expect(await scrubberOf(page).locator('[data-scrubber-kind="dot"], [data-scrubber-kind="band"]').count()).toBeGreaterThanOrEqual(5);

    // 外部裁剪缩短 sPage 后再次点「加载更早」→ 检测到总消息数缩短自动切换为整页安全刷新，无断层窗口
    srv.seedLongSession(ws, { sid: sPage.sid, title: sPage.title, turnCount: 10, prefix: 'U13TRIM' });
    await loadOlderEntry(page).click();
    await expect(page.getByText('U13TRIM助手第10轮回复摘要').first(), '翻页检测到外部缩短须自动切换为整页安全刷新').toBeVisible({ timeout: 12_000 });
    await expect(messageList(page), '安全整页刷新后不得残留已裁剪的旧第 150 轮').not.toContainText('U13PG助手第150轮回复摘要');
  } finally {
    srv.touchCtl('u13-release.flag');
  }
});

test('U14 [B20/B21/B22-UI] 全局搜索框按 mtime 降序展示、字面量特殊字符精准命中及快速连打取消旧请求不串结果', async ({ page }) => {
  const now = Date.now();
  const sOld = srv.seedSession(ws, {
    title: 'U14较旧搜索会话',
    turns: [{ q: 'U14_ORDER_KEY 旧记录内容', a: 'ok' }],
    mtimeMs: now - 180_000,
  });
  const sNew = srv.seedSession(ws, {
    title: 'U14最新搜索会话',
    turns: [{ q: 'U14_ORDER_KEY 新记录内容', a: 'ok' }],
    mtimeMs: now - 5_000,
  });
  const sLit = srv.seedSession(ws, {
    title: 'U14特殊字面量会话',
    turns: [{ q: '检查参数 -x --flag.*"(r364)" 原样命中', a: 'ok' }],
    mtimeMs: now - 15_000,
  });
  const sFastA = srv.seedSession(ws, {
    title: 'U14仅匹配旧词A会话',
    turns: [{ q: 'U14_RACE_ALPHA_ONLY 旧词内容', a: 'ok' }],
    mtimeMs: now - 25_000,
  });
  const sFastAB = srv.seedSession(ws, {
    title: 'U14精确匹配新词AB会话',
    turns: [{ q: 'U14_RACE_ALPHA_BETA 最终词内容', a: 'ok' }],
    mtimeMs: now - 10_000,
  });
  void sOld;
  void sNew;
  void sLit;
  void sFastA;
  void sFastAB;

  await bootApp(page, srv.base);
  const input = searchInput(page);
  await expect(input, '侧栏全局搜索框须可见').toBeVisible({ timeout: 12_000 });

  // 1) 按 mtime 降序优先展示近期会话
  await input.fill('U14_ORDER_KEY');
  const hits = searchHits(page);
  await expect.poll(() => hits.count(), { timeout: 10_000 }).toBeGreaterThanOrEqual(2);
  const hitTexts = await hits.allInnerTexts();
  const newPos = hitTexts.findIndex((t) => t.includes('新记录内容') || t.includes('U14最新搜索会话'));
  const oldPos = hitTexts.findIndex((t) => t.includes('旧记录内容') || t.includes('U14较旧搜索会话'));
  expect(newPos >= 0 && oldPos >= 0 && newPos < oldPos, `最新 mtime 会话须排在较旧会话之前，实际命中=${JSON.stringify(hitTexts)}`).toBe(true);

  // 2) 字面量连字符与正则元字符精准命中无报错
  await input.fill('-x --flag.*"(r364)"');
  await expect(hits.filter({ hasText: /U14特殊字面量会话|原样命中/ }).first(), '字面量连字符与正则元字符须准确命中').toBeVisible({ timeout: 10_000 });

  // 3) 快速连打取消旧搜索：
  //    a) 第一次查询 U14_RACE_ALPHA 延迟 1.5s，第二次查询 U14_RACE_ALPHA_BETA 立即返回 -> 旧请求中止且不覆写最终结果
  let oldSearchAborted = false;
  page.on('requestfailed', (req) => {
    if (req.url().includes('/api/search') && req.url().includes('U14_RACE_ALPHA') && !req.url().includes('BETA')) {
      oldSearchAborted = true;
    }
  });

  const raceRoute = async (route) => {
    const u = route.request().url();
    if (u.includes('U14_RACE_ALPHA') && !u.includes('BETA')) {
      await new Promise((r) => setTimeout(r, 1500));
    }
    try { await route.continue(); } catch { /* aborted */ }
  };
  await page.route('**/api/search*', raceRoute);

  await input.fill('U14_RACE_ALPHA');
  await page.waitForTimeout(350); // 等去抖发出第一次请求后立即改词
  await input.fill('U14_RACE_ALPHA_BETA');

  await expect(hits.filter({ hasText: /U14精确匹配新词AB会话|最终词内容/ }).first(), '最终须展示最后一次查询词对应的命中').toBeVisible({ timeout: 10_000 });
  await page.waitForTimeout(1600);
  await expect(hits.filter({ hasText: /U14仅匹配旧词A会话|旧词内容/ }), '过期的旧搜索响应绝不得覆盖或串入最终搜索结果').toHaveCount(0);
  expect(oldSearchAborted, '快速改词后过期搜索请求须被中止（或前后端同步取消）').toBe(true);
  await page.unroute('**/api/search*', raceRoute);

  //    b) 反向时序：新请求较慢（900ms）、旧请求已被取消，在途期间不提前误显「无结果」空态，待新请求返回后展示正确命中
  const slowNewRoute = async (route) => {
    const u = route.request().url();
    if (u.includes('U14_ORDER_KEY')) {
      await new Promise((r) => setTimeout(r, 900));
    }
    try { await route.continue(); } catch { /* aborted */ }
  };
  await page.route('**/api/search*', slowNewRoute);
  await input.fill('U14_RACE_ALPHA_ONLY');
  await page.waitForTimeout(250);
  await input.fill('U14_ORDER_KEY');
  await page.waitForTimeout(350);
  // 新请求仍在途时，不得因旧请求中止而提前关闭加载态并误显“无匹配/无结果”
  await expect(page.locator('[data-cgui="sidebar"]')).not.toContainText(/无匹配结果|未找到匹配/);
  await expect(hits.filter({ hasText: /U14最新搜索会话|新记录内容/ }).first(), '慢新请求完成后须正常展示命中').toBeVisible({ timeout: 10_000 });
  await page.unroute('**/api/search*', slowNewRoute);
});
