// r364-session-lru-and-full-scrubber UI 黑盒验收（一）：全回合刻度、LRU 瞬时切回、外部变更与淘汰预算（U01–U05）
// 依据：.devflow/r364-session-lru-and-full-scrubber-接口.md（B01–B08, B12）
import fs from 'node:fs';
import {
  makeSizedPng,
  startIsolatedServer,
  waitFor,
} from './helpers/harness.mjs';
import {
  allowExpectedConsoleError,
  bootApp,
  expect,
  inspectListAnchor,
  loadOlderEntry,
  measureRowTopInList,
  messageList,
  messageRows,
  observeMessagesUpstream,
  openSessionByTitle,
  scrollListTo,
  scrubberOf,
  selectSplitCount,
  stopAllActiveChats,
  test,
  watchMessagesTraffic,
} from './helpers/ui-helpers.mjs';

let srv;
let ws;

test.beforeAll(async () => {
  srv = await startIsolatedServer({ tag: 'ui-p1' });
  ws = srv.createWorkspace('r364-ui-p1-ws', { exactName: true });
});

test.afterEach(async () => {
  if (srv) await stopAllActiveChats(srv.base);
});

test.afterAll(async () => {
  if (srv) await srv.stop();
});

test('U01 [B01/B12] 长会话首屏全回合刻度（含未加载早期、纯图占位与正文中间标签不误杀）、窄分屏浮卡防溢出及超千轮全局编号', async ({ page }) => {
  const tinyPngB64 = makeSizedPng(16, 16, { rgb: [0x22, 0xc5, 0x5e] }).toString('base64');

  // 1) 80 轮长会话（160+ 条消息 > 首屏 120 条，第 1–20 轮首屏未加载）
  const turns80 = [
    // 第 1 轮：纯图提问（占位文案）
    {
      uUuid: 'u-u01-img-1',
      userContent: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: tinyPngB64 } }],
      a: 'U01第1轮纯图回复摘要内容',
    },
    // 噪声记录：系统标签开头（须排除，不得出现在刻度条浮卡中）
    {
      uUuid: 'u-u01-sys-noise',
      q: '<local-command-caveat>U01_SYS_NOISE_NEVER_SHOW</local-command-caveat>',
      omitAssistant: true,
    },
    // 第 2 轮：正文中间提及系统标签（不可误杀）
    {
      uUuid: 'u-u01-midtag-2',
      q: 'U01人工第2轮排查正文中的 <task-notification> 解析',
      a: 'U01第2轮人工标签排查回复摘要',
    },
  ];
  for (let i = 3; i <= 80; i += 1) {
    turns80.push({
      uUuid: `u-u01-t-${i}`,
      q: `U01长会话提问第${i}轮主题`,
      a: `U01长会话助手第${i}轮详细回复摘要`,
    });
  }
  const s80 = srv.seedSession(ws, { title: 'U01首屏全回合80轮会话', turns: turns80 });

  // 2) 超千轮会话（1050 轮）
  const s1050 = srv.seedLongSession(ws, { title: 'U01超千轮1050会话', turnCount: 1050, prefix: 'U01K' });

  await bootApp(page, srv.base);
  await openSessionByTitle(page, s80.title, { workspaceName: ws.name, waitText: 'U01长会话助手第80轮详细回复摘要' });

  // 首屏仅加载尾页，但右侧刻度条已呈现近焦点圆点 + 远端短线条带，覆盖全部 80 轮
  const scrubber = scrubberOf(page);
  await expect(scrubber, '长会话首屏须展示右侧回合刻度条').toBeVisible({ timeout: 10_000 });
  const dots = scrubber.locator('[data-scrubber-kind="dot"]');
  const bands = scrubber.locator('[data-scrubber-kind="band"]');
  expect(await dots.count(), '近焦点应呈现独立圆点').toBeGreaterThanOrEqual(5);
  expect(await bands.count(), '上方未加载远端早期回合应聚合为短线条带').toBeGreaterThanOrEqual(1);

  // 悬停近焦点末圆点 → 单回合浮卡显示 80/80、提问标题与回复摘要
  await dots.last().hover();
  const dotCard = page.getByTestId('scrubber-preview-card').first();
  await expect(dotCard, '悬停圆点须弹出单回合预览浮卡').toBeVisible({ timeout: 6_000 });
  const dotText = await dotCard.innerText();
  expect(dotText).toContain('U01长会话提问第80轮主题');
  expect(dotText).toContain('U01长会话助手第80轮详细回复摘要');
  expect(dotText, '单回合浮卡须显示全量 80 轮真实计数而非仅已加载页数').toMatch(/80\s*\/\s*80/);

  // 悬停最上方未加载的远端早期短线条带 → 展示第 1 轮（纯图占位文案）与第 2 轮（含中间标签），且不含系统噪声
  await bands.first().hover();
  const groupCard = page.getByTestId('scrubber-group-card').first();
  await expect(groupCard, '悬停上方未加载短线条带须弹出回合组浮卡').toBeVisible({ timeout: 6_000 });
  const groupText = await groupCard.innerText();
  expect(groupText, '未加载早期回合浮卡须含 HH:mm 时间格式').toMatch(/\d{2}:\d{2}/);
  expect(groupText, '正文中间提及系统标签的第 2 轮绝不可被误杀').toContain('U01人工第2轮排查');
  expect(groupText, '协议系统标签开头的合成记录不得混入刻度浮卡').not.toContain('U01_SYS_NOISE_NEVER_SHOW');
  const firstRowText = await groupCard.getByTestId('scrubber-group-turn').first().innerText();
  expect(firstRowText.trim().length, '第 1 轮纯图提问须展示非空占位文案').toBeGreaterThan(0);

  // 窄分屏下悬停刻度条：浮卡自动收缩不溢出窗格/视口
  await selectSplitCount(page, 2);
  const pane0 = page.getByTestId('pane').first();
  const pane0Box = await pane0.boundingBox();
  const pane0Scrubber = scrubberOf(pane0);
  await expect(pane0Scrubber).toBeVisible({ timeout: 8_000 });
  await pane0Scrubber.locator('[data-scrubber-kind="band"]').first().hover();
  const narrowCard = page.getByTestId('scrubber-group-card').first();
  await expect(narrowCard, '窄分屏悬停条带须弹出浮卡').toBeVisible({ timeout: 6_000 });
  const cardBox = await narrowCard.boundingBox();
  expect(cardBox && pane0Box, '窄分屏浮卡与窗格均须返回有效盒模型').toBeTruthy();
  expect(cardBox.x, `窄分屏浮卡左侧不得溢出窗格（card.x=${cardBox.x}, pane.x=${pane0Box.x}）`).toBeGreaterThanOrEqual(Math.max(0, pane0Box.x - 4));
  expect(cardBox.x + cardBox.width, `窄分屏浮卡右侧不得溢出视口（right=${cardBox.x + cardBox.width}）`).toBeLessThanOrEqual(1384);

  // 切回单屏并打开 1050 轮超长会话：末项保持全局真实编号 1050
  await selectSplitCount(page, 1);
  await openSessionByTitle(page, s1050.title, { workspaceName: ws.name, waitText: 'U01K助手第1050轮回复摘要' });
  const s1050Scrubber = scrubberOf(page);
  await expect(s1050Scrubber).toBeVisible({ timeout: 10_000 });
  await s1050Scrubber.locator('[data-scrubber-kind="dot"]').last().hover();
  const kCard = page.getByTestId('scrubber-preview-card').first();
  await expect(kCard).toBeVisible({ timeout: 6_000 });
  expect(await kCard.innerText(), '超千轮会话末项须保留全局真实轮次编号 1050/1050').toMatch(/1050\s*\/\s*1050/);
});

test('U02 [B02/B03] LRU 瞬时切回保留多页历史与精确阅读位置（零白屏）+ 后台静默对账 304 零抖动', async ({ page }) => {
  const sA = srv.seedLongSession(ws, { title: 'U02长缓存主会话A', turnCount: 150, prefix: 'U02A' });
  const sB = srv.seedSession(ws, {
    title: 'U02切换对照会话B',
    turns: [{ q: 'U02B提问', a: 'U02B_BODY_READY' }],
  });

  await bootApp(page, srv.base);
  await openSessionByTitle(page, sA.title, { workspaceName: ws.name, waitText: 'U02A助手第150轮回复摘要' });

  // 先翻一页「加载更早」，使已加载数增至 ~240 条
  const rowsBeforeLoad = await messageRows(page).count();
  const olderBtn = loadOlderEntry(page);
  await expect(olderBtn, '300 条长会话首屏应有「加载更早」入口').toBeVisible({ timeout: 8_000 });
  await olderBtn.click();
  await expect.poll(() => messageRows(page).count(), { timeout: 15_000 }).toBeGreaterThan(rowsBeforeLoad + 40);
  await page.waitForTimeout(250);

  // 滚到历史中段并锁定一条精确锚点消息
  const m0 = await inspectListAnchor(page);
  await scrollListTo(page, Math.floor((m0.scrollHeight - m0.clientHeight) * 0.45));
  await page.waitForTimeout(250);
  const beforeSwitch = await inspectListAnchor(page);
  expect(beforeSwitch.anchor, '滚至中段后视口内须有清晰锚点消息').toBeTruthy();
  const anchorUuid = beforeSwitch.anchor.uuid;
  const anchorTopBefore = beforeSwitch.anchor.topOffset;
  const rowsLoadedBefore = beforeSwitch.rowCount;

  // 切至会话 B
  await openSessionByTitle(page, sB.title, { workspaceName: ws.name, waitText: 'U02B_BODY_READY' });

  // 扣住切回 A 后的后台静默对账请求：验证网络返回前首帧已瞬间还原多页历史与精确滚位，并通过 route.fetch() 观测服务端真实 304
  let releaseReconcile = () => {};
  const reconcileHeld = new Promise((resolve) => { releaseReconcile = resolve; });
  let sawBackRequest = false;
  let sentIfNoneMatch = null;
  const upstreamObs = await observeMessagesUpstream(page, {
    pattern: `**/api/sessions/${sA.sid}/messages*`,
    async beforeFetch(req) {
      sawBackRequest = true;
      sentIfNoneMatch = req.headers()['if-none-match'] || null;
      await reconcileHeld;
    },
  });

  try {
    const backAt = Date.now();
    await openSessionByTitle(page, sA.title, { workspaceName: ws.name });

    // 后台对账尚在挂起时，首帧已瞬间呈现原先锚点与已加载多页（零白屏、无加载阻塞）
    const instantPos = await measureRowTopInList(page, anchorUuid);
    expect(instantPos, '切回已缓存会话 A 时，在对账响应返回前须首帧瞬时还原原锚点消息').toBeTruthy();
    expect(Math.abs(instantPos.topOffset - anchorTopBefore), `首帧还原阅读位置偏差过大: before=${anchorTopBefore}, instant=${instantPos.topOffset}`).toBeLessThanOrEqual(8);
    expect(await messageRows(page).count(), '首帧须保留原先已翻页数量').toBeGreaterThanOrEqual(rowsLoadedBefore - 2);
    await expect(scrubberOf(page), '首帧须同时呈现完整回合刻度条').toBeVisible();

    // 放行对账请求并确认携带 If-None-Match 且服务端真实返回 304、位置零抖动
    expect(await waitFor(() => sawBackRequest, 8_000), '切回缓存会话须触发后台静默对账请求').toBe(true);
    expect(sentIfNoneMatch, '后台静默对账请求须携带 If-None-Match 请求头').toBeTruthy();
    releaseReconcile();

    const backRec = await waitFor(
      () => upstreamObs.records.find((r) => r.sid === sA.sid && r.at >= backAt && r.status !== null),
      10_000,
    );
    expect(backRec?.status, `未变化会话切回后台对账须收到服务端真实 304，实际=${backRec?.status}`).toBe(304);
    await page.waitForTimeout(250);

    const after304Pos = await measureRowTopInList(page, anchorUuid);
    expect(after304Pos, '304 落地后原锚点消息须仍在视口原位').toBeTruthy();
    expect(Math.abs(after304Pos.topOffset - instantPos.topOffset), `304 落地后滚动位置须零抖动: instant=${instantPos.topOffset}, after=${after304Pos.topOffset}`).toBeLessThanOrEqual(4);
  } finally {
    releaseReconcile();
    await upstreamObs.stop();
  }
});

test('U03 [B04/B05] 离开期间外部增量合入（中段锁锚/贴底跟底）、外部缩短重写安全替换及 404 外部删除立即清空旧缓存', async ({ page }) => {
  allowExpectedConsoleError(page, /404|Not Found|SESSION_NOT_FOUND/i);

  const sMid = srv.seedLongSession(ws, { title: 'U03中段增量会话', turnCount: 150, prefix: 'U03MID' });
  const sBottom = srv.seedLongSession(ws, { title: 'U03贴底增量会话', turnCount: 25, prefix: 'U03BOT' });
  const sRewrite = srv.seedLongSession(ws, { title: 'U03外部缩短会话', turnCount: 18, prefix: 'U03RW' });
  const sDeleted = srv.seedSession(ws, {
    title: 'U03外部删除会话',
    turns: [{ q: 'U03将被删除的问题', a: 'U03_DELETED_OLD_BODY_MUST_VANISH' }],
  });
  const sRef = srv.seedSession(ws, {
    title: 'U03中转会话',
    turns: [{ q: '中转', a: 'U03_REF_READY' }],
  });

  await bootApp(page, srv.base);

  // (1) 中段锁锚 + 保留已加载旧前缀 + 外部追加主回复与子代理用量
  await openSessionByTitle(page, sMid.title, { workspaceName: ws.name, waitText: 'U03MID助手第150轮回复摘要' });
  const baseRows = await messageRows(page).count();
  await loadOlderEntry(page).click();
  await expect.poll(() => messageRows(page).count(), { timeout: 15_000 }).toBeGreaterThan(baseRows + 40);
  await page.waitForTimeout(200);
  const midMetrics = await inspectListAnchor(page);
  await scrollListTo(page, Math.floor((midMetrics.scrollHeight - midMetrics.clientHeight) * 0.4));
  await page.waitForTimeout(200);
  const midBefore = await inspectListAnchor(page);
  const midAnchorUuid = midBefore.anchor.uuid;
  const midAnchorTop = midBefore.anchor.topOffset;
  const midLoadedRows = midBefore.rowCount;

  await openSessionByTitle(page, sRef.title, { workspaceName: ws.name, waitText: 'U03_REF_READY' });
  srv.appendTurnToSession(sMid, { q: 'U03中段外部新增提问', a: 'U03MID_APPENDED_NEW_REPLY' });
  srv.writeSubagent(ws, sMid.sid, 'agent-u03-usage', { finalText: 'U03_SUB_DONE', usage: { input_tokens: 999, output_tokens: 333 } });

  await openSessionByTitle(page, sMid.title, { workspaceName: ws.name });
  await expect.poll(() => messageRows(page).count(), { timeout: 12_000 }).toBeGreaterThanOrEqual(midLoadedRows + 2);
  await page.waitForTimeout(250);
  const midAfter = await measureRowTopInList(page, midAnchorUuid);
  expect(midAfter, '合入增量后原中段锚点仍须保留').toBeTruthy();
  expect(Math.abs(midAfter.topOffset - midAnchorTop), `合入增量后中段锚点不得跳动: before=${midAnchorTop}, after=${midAfter.topOffset}`).toBeLessThanOrEqual(8);

  // (2) 贴底自动跟底：停在最底部切走，外部追加新回复后切回自动跟底可见新回复
  await openSessionByTitle(page, sBottom.title, { workspaceName: ws.name, waitText: 'U03BOT助手第25轮回复摘要' });
  const botM = await inspectListAnchor(page);
  await scrollListTo(page, botM.scrollHeight);
  await page.waitForTimeout(150);
  await openSessionByTitle(page, sRef.title, { workspaceName: ws.name, waitText: 'U03_REF_READY' });
  srv.appendTurnToSession(sBottom, { q: 'U03贴底外部新问', a: 'U03BOT_APPENDED_LATEST_VISIBLE' });
  await openSessionByTitle(page, sBottom.title, { workspaceName: ws.name, waitText: 'U03BOT_APPENDED_LATEST_VISIBLE' });
  await expect(page.getByText('U03BOT_APPENDED_LATEST_VISIBLE').first(), '此前贴底切回合入新增须自动跟底可见').toBeInViewport({ timeout: 8_000 });

  // (3) 外部缩短/重写：安全替换历史，不再残留被裁旧记录
  await openSessionByTitle(page, sRewrite.title, { workspaceName: ws.name, waitText: 'U03RW助手第18轮回复摘要' });
  await openSessionByTitle(page, sRef.title, { workspaceName: ws.name, waitText: 'U03_REF_READY' });
  srv.seedSession(ws, {
    sid: sRewrite.sid,
    title: sRewrite.title,
    turns: [
      { q: 'U03重写后第1问', a: 'U03RW_REWRITTEN_ONLY_BODY_1' },
      { q: 'U03重写后第2问', a: 'U03RW_REWRITTEN_ONLY_BODY_2' },
    ],
  });
  await openSessionByTitle(page, sRewrite.title, { workspaceName: ws.name, waitText: 'U03RW_REWRITTEN_ONLY_BODY_2' });
  await expect(messageList(page), '外部缩短重写后不得残留旧第 18 轮内容').not.toContainText('U03RW助手第18轮回复摘要');

  // (4) 外部删除（404）：切回后对账收到 404 立即清除旧缓存与旧展示消息
  await openSessionByTitle(page, sDeleted.title, { workspaceName: ws.name, waitText: 'U03_DELETED_OLD_BODY_MUST_VANISH' });
  await openSessionByTitle(page, sRef.title, { workspaceName: ws.name, waitText: 'U03_REF_READY' });
  fs.unlinkSync(sDeleted.file);

  // 点击侧栏仍残留的旧会话行触发切回与后台 404 对账
  await openSessionByTitle(page, sDeleted.title, { workspaceName: ws.name });
  await expect(page.locator('main'), '外部删除收到 404 后须立即清空旧缓存与旧消息').not.toContainText('U03_DELETED_OLD_BODY_MUST_VANISH', { timeout: 10_000 });
});

test('U04 [B06/B07] 快速连切 A→B→C 取消在途请求零串扰 + 分屏双窗格同开会话独立还原阅读位置', async ({ page }) => {
  const sA = srv.seedSession(ws, { title: 'U04快切甲A', turns: [{ q: 'A问', a: 'U04_ONLY_SESSION_A_BODY' }] });
  const sB = srv.seedSession(ws, { title: 'U04快切乙B', turns: [{ q: 'B问', a: 'U04_ONLY_SESSION_B_BODY' }] });
  const sC = srv.seedSession(ws, { title: 'U04快切丙C', turns: [{ q: 'C问', a: 'U04_ONLY_SESSION_C_BODY' }] });
  const sShared = srv.seedLongSession(ws, { title: 'U04分屏共享长会话', turnCount: 40, prefix: 'U04SPLIT' });

  const traffic = watchMessagesTraffic(page);
  await bootApp(page, srv.base);

  // 1) A 与 B 慢响应 1.2s，C 立即返回 → 快速连切 A → B → C
  const slowRoute = async (route) => {
    const u = route.request().url();
    if (u.includes(sA.sid) || u.includes(sB.sid)) {
      await new Promise((r) => setTimeout(r, 1200));
    }
    try { await route.continue(); } catch { /* aborted */ }
  };
  await page.route('**/api/sessions/*/messages*', slowRoute);

  await openSessionByTitle(page, sA.title, { workspaceName: ws.name });
  await openSessionByTitle(page, sB.title, { workspaceName: ws.name });
  await openSessionByTitle(page, sC.title, { workspaceName: ws.name, waitText: 'U04_ONLY_SESSION_C_BODY' });
  await page.waitForTimeout(1400);

  await expect(messageList(page), '最终应稳定展示会话 C').toContainText('U04_ONLY_SESSION_C_BODY');
  await expect(messageList(page), '绝不得混入会话 A 内容').not.toContainText('U04_ONLY_SESSION_A_BODY');
  await expect(messageList(page), '绝不得混入会话 B 内容').not.toContainText('U04_ONLY_SESSION_B_BODY');
  const abAborted = traffic.some((r) => (r.sid === sA.sid || r.sid === sB.sid) && r.failed);
  expect(abAborted, '快速连切 A→B→C 时旧在途请求应被中止').toBe(true);
  await page.unroute('**/api/sessions/*/messages*', slowRoute);

  // 2) 分屏双窗格同开会话 sShared，停在不同滚动位置并先后切换返回，各自独立还原互不覆盖
  await selectSplitCount(page, 2);
  const pane0 = page.getByTestId('pane').nth(0);
  const pane1 = page.getByTestId('pane').nth(1);

  await pane0.click();
  await openSessionByTitle(page, sShared.title, { workspaceName: ws.name });
  await expect(pane0.getByText('U04SPLIT助手第40轮回复摘要').first()).toBeVisible({ timeout: 12_000 });
  await scrollListTo(pane0, 40);
  await page.waitForTimeout(200);
  const p0Before = await inspectListAnchor(pane0);

  await pane1.click();
  await openSessionByTitle(page, sShared.title, { workspaceName: ws.name });
  await expect(pane1.getByText('U04SPLIT助手第40轮回复摘要').first()).toBeVisible({ timeout: 12_000 });
  const p1Raw = await inspectListAnchor(pane1);
  await scrollListTo(pane1, p1Raw.scrollHeight);
  await page.waitForTimeout(200);
  const p1Before = await inspectListAnchor(pane1);
  expect(p1Before.scrollTop - p0Before.scrollTop, '前置：两窗格须停在明显不同的滚动位置').toBeGreaterThan(200);

  // 窗格 0 切去 B 再切回 sShared
  await pane0.click();
  await openSessionByTitle(page, sB.title, { workspaceName: ws.name });
  await expect(pane0.getByText('U04_ONLY_SESSION_B_BODY').first()).toBeVisible({ timeout: 10_000 });
  await openSessionByTitle(page, sShared.title, { workspaceName: ws.name });
  await page.waitForTimeout(300);

  // 窗格 1 切去 C 再切回 sShared
  await pane1.click();
  await openSessionByTitle(page, sC.title, { workspaceName: ws.name });
  await expect(pane1.getByText('U04_ONLY_SESSION_C_BODY').first()).toBeVisible({ timeout: 10_000 });
  await openSessionByTitle(page, sShared.title, { workspaceName: ws.name });
  await page.waitForTimeout(300);

  const p0After = await inspectListAnchor(pane0);
  const p1After = await inspectListAnchor(pane1);
  expect(Math.abs(p0After.scrollTop - p0Before.scrollTop), `窗格 0 应独立还原在顶部附近: before=${p0Before.scrollTop}, after=${p0After.scrollTop}`).toBeLessThanOrEqual(40);
  expect(p1After.distToBottom, `窗格 1 应独立保持贴底: distToBottom=${p1After.distToBottom}`).toBeLessThanOrEqual(40);
  expect(p1After.scrollTop - p0After.scrollTop, '双窗格各自滚位须保持独立互不覆盖').toBeGreaterThan(200);
});

test('U05 [B08] 连续访问超过 15 个会话按 LRU 淘汰最早未访问项 + 刷新后浏览器持久存储零会话消息快照残留', async ({ page }) => {
  const wsLru = srv.createWorkspace('r364-ui-lru18-ws', { exactName: true });
  const sessions = [];
  const baseMs = Date.now() - 200_000;
  for (let i = 1; i <= 18; i += 1) {
    const tag = String(i).padStart(2, '0');
    const s = srv.seedSession(wsLru, {
      title: `U05缓存批次_${tag}`,
      turns: [{ q: `U05提问_${tag}`, a: `U05_SECRET_BODY_TOKEN_${tag}` }],
      mtimeMs: baseMs + i * 1000,
    });
    sessions.push({ tag, ...s });
  }

  await bootApp(page, srv.base);

  // 依次访问全部 18 个会话（01 最早被访问，18 最新）
  for (const s of sessions) {
    await openSessionByTitle(page, s.title, { workspaceName: wsLru.name, waitText: `U05_SECRET_BODY_TOKEN_${s.tag}` });
  }

  // 挂载真实上游观测路由（绕过 WebKit Inspector 对 304 的缓存重组上报）
  const upstreamObs = await observeMessagesUpstream(page);
  try {
    // 切回倒数第 2 个（17，仍在 15 条容量预算内）→ 命中缓存，发送 If-None-Match 且服务端真实返回 304
    const t17 = Date.now();
    await openSessionByTitle(page, sessions[16].title, { workspaceName: wsLru.name });
    const r17 = await waitFor(
      () => upstreamObs.records.find((r) => r.sid === sessions[16].sid && r.at >= t17 && r.status !== null),
      10_000,
    );
    expect(r17?.headers?.['if-none-match'], '最近 15 个会话内的 S17 切回须命中缓存并发 If-None-Match').toBeTruthy();
    expect(r17?.status, `S17 后台对账须收到服务端真实 304，实际=${r17?.status}`).toBe(304);

    // 切回最早访问的 01（已被 15 条 LRU 预算淘汰）→ 必须冷拉取（无 If-None-Match 且服务端真实返 200）
    const t01 = Date.now();
    await openSessionByTitle(page, sessions[0].title, { workspaceName: wsLru.name, waitText: 'U05_SECRET_BODY_TOKEN_01' });
    const r01 = await waitFor(
      () => upstreamObs.records.find((r) => r.sid === sessions[0].sid && r.at >= t01 && r.status !== null),
      10_000,
    );
    expect(r01?.headers?.['if-none-match'] || null, '超出 15 条预算被淘汰的最早会话 S01 切回不应携带旧 If-None-Match').toBeNull();
    expect(r01?.status, `S01 冷加载须收到服务端真实 200，实际=${r01?.status}`).toBe(200);
  } finally {
    await upstreamObs.stop();
  }

  // 校验浏览器本地持久存储（localStorage / sessionStorage）中零会话消息快照残留，刷新后再次校验
  const checkZeroPersistedMessages = async (stage) => {
    const dump = await page.evaluate(() => {
      const readAll = (st) => {
        const out = [];
        for (let i = 0; i < st.length; i += 1) {
          const k = st.key(i);
          out.push(`${k}=${st.getItem(k)}`);
        }
        return out.join('\n');
      };
      return `${readAll(localStorage)}\n${readAll(sessionStorage)}`;
    });
    expect(dump.includes('U05_SECRET_BODY_TOKEN_'), `${stage}: 浏览器本地存储严禁残留任何会话消息快照`).toBe(false);
  };

  await checkZeroPersistedMessages('刷新前');
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(page.locator('[data-cgui="topbar"], [data-cgui="project-row"]').first()).toBeVisible({ timeout: 20_000 });
  await checkZeroPersistedMessages('刷新后');
});
