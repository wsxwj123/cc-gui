// r363-sdk-thin-shell-sandbox-import Playwright 双引擎 UI 黑盒验收（四）：T14–T15
// 覆盖：§1.2 第 3–4 节及行为清单 B09 / B10 / B11（顶部「待处理」收拢条按需浮现/未展开工作区兜底/优先级排序/一键直达、崩溃复位与 WS 重连防倒灌/防 idle 复活）
import {
  WIN_SDK_FAKE_CLI_SKIP,
  sleep,
  startControllableProxy,
  startIsolatedServer,
  waitFor,
} from './helpers/harness.mjs';
import {
  allowExpectedConsoleError,
  bootApp,
  ensureFrontendBuilt,
  ensureProjectCollapsed,
  expect,
  openSessionByTitle,
  registerTeardown,
  test,
} from './helpers/ui-helpers.mjs';

function pendingBarOf(page) {
  const sidebar = page.locator('[data-cgui="sidebar"]').first();
  return sidebar.locator('button, [role="button"], summary')
    .filter({ hasText: /待处理/ })
    .first();
}

/** 仅在展开的「待处理」列表容器内定位条目，绝不落入下方工作区树 */
function pendingItemOf(page, title, workspaceName = null) {
  const sidebar = page.locator('[data-cgui="sidebar"]').first();
  const listScoped = sidebar.locator(
    '[data-testid="sidebar-pending-list"] [data-testid="sidebar-pending-item"], [data-testid="sidebar-pending-list"] button, [data-testid="sidebar-pending-list"] [role="button"]',
  );
  const siblingFallback = pendingBarOf(page).locator(
    'xpath=following-sibling::*[1]//button[not(.//button)] | following-sibling::*[1]//*[@role="button"][not(.//*[@role="button"])]',
  );
  let loc = listScoped.or(siblingFallback).filter({ hasText: title });
  if (workspaceName) loc = loc.filter({ hasText: workspaceName });
  return loc.first();
}

test('T14 [B09/B10] 顶部「待处理」收拢条按需浮现、未展开工作区纯 WS 兜底、优先级排序（待审批 > 运行中 > 未读）与一键直达及自动隐藏', async ({ page }) => {
  test.skip(Boolean(WIN_SDK_FAKE_CLI_SKIP), String(WIN_SDK_FAKE_CLI_SKIP || ''));
  ensureFrontendBuilt();

  const srv = await startIsolatedServer({ tag: 'ui-t14-pending-triage' });
  registerTeardown(page, () => srv.stop());

  const ws1 = srv.createWorkspace('r363-t14-ws1');
  const ws2 = srv.createWorkspace('r363-t14-ws2');
  const ws3 = srv.createWorkspace('r363-t14-ws3');

  const sReq = srv.seedSession(ws1, { title: 'T14甲_待审批未展开会话', turns: [{ q: 'init A', a: 'T14_A_INIT' }] });
  const sRun = srv.seedSession(ws2, { title: 'T14乙_运行中会话', turns: [{ q: 'init B', a: 'T14_B_INIT' }] });
  const sAnchor = srv.seedSession(ws2, { title: 'T14锚定空闲会话', turns: [{ q: 'anchor', a: 'T14_ANCHOR_READY' }] });
  const sUnread = srv.seedSession(ws3, { title: 'T14丙_已完成未读会话', turns: [{ q: 'init C', a: 'T14_C_INIT' }] });

  srv.writeScript('t14-req', {
    steps: [
      { sessionState: 'requires_action' },
      { touchFile: 't14-req-active.flag' },
      { waitFile: 't14-req-release.flag', timeoutMs: 30_000 },
      { sessionState: 'idle' },
      { say: 'T14_A_DONE' },
    ],
  });
  srv.writeScript('t14-run', {
    steps: [
      { sessionState: 'running' },
      { touchFile: 't14-run-active.flag' },
      { waitFile: 't14-run-release.flag', timeoutMs: 30_000 },
      { sessionState: 'idle' },
      { say: 'T14_B_DONE' },
    ],
  });
  srv.writeScript('t14-unread', {
    steps: [
      { sessionState: 'running' },
      { sleep: 150 },
      { say: 'T14_C_UNREAD_FINAL_BODY' },
      { sessionState: 'idle' },
    ],
  });

  await bootApp(page, srv.base, { cleanStorage: true });
  // 打开锚定空闲会话，并显式确保 ws1 与 ws3 均处于折叠未展开态
  await openSessionByTitle(page, sAnchor.title, { workspaceName: ws2.name, waitText: 'T14_ANCHOR_READY' });
  await ensureProjectCollapsed(page, ws1.name);
  await ensureProjectCollapsed(page, ws3.name);

  // ① 初始无任何待处理会话 -> 侧栏顶部不渲染「待处理」收拢条
  await expect(pendingBarOf(page), '初始无待处理会话时不得渲染「待处理」收拢条').toHaveCount(0);

  // ② 未展开工作区 ws1 内的会话 sReq 仅经纯实时 WS session-state 收到 requires_action -> 搜索框下方立即浮现「待处理 · 1」
  const chatReq = await srv.startChat({ sessionId: sReq.sid, cwd: ws1.cwd, prompt: '触发审批 R363_SCRIPT:t14-req' });
  registerTeardown(page, () => chatReq.sse.close());
  expect(await waitFor(() => srv.hasCtl('t14-req-active.flag'), 15_000), 'sReq 须发出 requires_action').toBeTruthy();

  const bar = pendingBarOf(page);
  await expect(bar, '未展开工作区收到 requires_action 后须立即浮现「待处理」收拢条').toBeVisible({ timeout: 12_000 });
  await expect(bar, '单条待审批时收拢条须展示总计 1').toContainText(/1/);

  // 确认「待处理」收拢条位于侧栏搜索框下方
  const searchInput = page.locator('[data-cgui="sidebar"] input[type="search"], [data-cgui="sidebar"] input[placeholder*="搜索"]').first();
  const [searchBox, barBox] = await Promise.all([searchInput.boundingBox(), bar.boundingBox()]);
  expect(searchBox && barBox, '搜索框与待处理条均须有有效布局矩形').toBeTruthy();
  expect(barBox.y, '「待处理」收拢条须位于搜索框下方').toBeGreaterThanOrEqual(searchBox.y + searchBox.height - 2);

  // ③ 再触发 sRun (running) 与 sUnread (后台完成后成为未读完成) -> 总计升为 3
  const chatRun = await srv.startChat({ sessionId: sRun.sid, cwd: ws2.cwd, prompt: '运行中 R363_SCRIPT:t14-run' });
  registerTeardown(page, () => chatRun.sse.close());
  expect(await waitFor(() => srv.hasCtl('t14-run-active.flag'), 15_000), 'sRun 须进入 running').toBeTruthy();

  const chatUnread = await srv.startChat({ sessionId: sUnread.sid, cwd: ws3.cwd, prompt: '快速完成 R363_SCRIPT:t14-unread' });
  registerTeardown(page, () => chatUnread.sse.close());
  await chatUnread.sse.donePromise;

  await expect(bar, '3 类待处理齐聚时收拢条须展示总计 3').toContainText(/3/, { timeout: 12_000 });

  // ④ 点击展开「待处理」收拢条，验证严格按 A(待审批) > B(运行中) > C(未读) 排序及工作区/状态标签
  await bar.click();
  const itemA = pendingItemOf(page, sReq.title, ws1.name);
  const itemB = pendingItemOf(page, sRun.title, ws2.name);
  const itemC = pendingItemOf(page, sUnread.title, ws3.name);

  await expect(itemA, '展开列表须列出未展开工作区 ws1 的待审批会话 A 及所属工作区名').toBeVisible({ timeout: 8_000 });
  await expect(itemB, '展开列表须列出运行中会话 B 及所属工作区名').toBeVisible({ timeout: 8_000 });
  await expect(itemC, '展开列表须列出未读完成会话 C 及所属工作区名').toBeVisible({ timeout: 8_000 });

  await expect(itemA, '条目 A 须展示待审批/待操作语义标签').toContainText(/待审批|待操作|审批|等待/);
  await expect(itemB, '条目 B 须展示运行中语义标签').toContainText(/运行中|生成中|处理中/);
  await expect(itemC, '条目 C 须展示未读/完成语义标签').toContainText(/未读|完成|新回复/);

  const [boxA, boxB, boxC] = await Promise.all([itemA.boundingBox(), itemB.boundingBox(), itemC.boundingBox()]);
  expect(boxA && boxB && boxC, '3 个待处理条目均须具有可见布局坐标').toBeTruthy();
  expect(boxA.y, '待审批 A 必须排在运行中 B 之前').toBeLessThan(boxB.y);
  expect(boxB.y, '运行中 B 必须排在未读完成 C 之前').toBeLessThan(boxC.y);

  // ⑤ 点击条目 C -> 一键直达打开会话 C 并清除其未读态
  await itemC.click();
  await expect(page.getByText('T14_C_UNREAD_FINAL_BODY').first(), '点击待处理条目 C 须一键直达打开会话 C 展示正文').toBeVisible({ timeout: 12_000 });
  await expect(bar, '打开 C 清未读后待处理总数须降为 2').toContainText(/2/, { timeout: 10_000 });

  // ⑥ 全部释放并读清 -> 收拢条自动隐藏不占位
  srv.touchCtl('t14-req-release.flag');
  srv.touchCtl('t14-run-release.flag');
  await chatReq.sse.donePromise;
  await chatRun.sse.donePromise;

  // 先等待前端收到 A/B 结束与 session-state: idle 推送（退出待审批与运行态）
  await expect.poll(
    async () => ((await bar.isVisible().catch(() => false)) ? (await bar.innerText().catch(() => '')) : ''),
    { timeout: 10_000, message: '释放 A/B 后待处理条不得再残留待审批或运行中状态' },
  ).not.toMatch(/待审批|运行/);

  // 若结束产生未读完成，确保列表处于展开态并依次点开清未读直至清零（避免列表已展开时误点 bar 将其收起）
  const pendingList = page.locator('[data-cgui="sidebar"] [data-testid="sidebar-pending-list"]').first();
  for (const [title, wsName] of [[sReq.title, ws1.name], [sRun.title, ws2.name]]) {
    if (!(await bar.isVisible().catch(() => false))) break;
    const targetItem = pendingItemOf(page, title, wsName);
    const listOpen = (await pendingList.isVisible().catch(() => false))
      || (await bar.getAttribute('aria-expanded').catch(() => '')) === 'true';
    if (!listOpen && !(await targetItem.isVisible().catch(() => false))) {
      await bar.click().catch(() => {});
      await page.waitForTimeout(150);
    }
    if (await targetItem.isVisible().catch(() => false)) {
      await targetItem.click();
      await expect(targetItem, `点开未读会话「${title}」后该项须从待处理列表移除`).toHaveCount(0, { timeout: 8_000 });
    }
  }
  await expect(pendingBarOf(page), '全部待处理清零后「待处理」收拢条须自动隐藏不占位').toHaveCount(0, { timeout: 12_000 });
});

test('T15 [B11] 进程异常崩溃自动清除「待处理」幽灵项与 WebSocket 重连单调序号防倒灌/防 idle 复活', async ({ page }) => {
  test.skip(Boolean(WIN_SDK_FAKE_CLI_SKIP), String(WIN_SDK_FAKE_CLI_SKIP || ''));
  ensureFrontendBuilt();

  const srv = await startIsolatedServer({ tag: 'ui-t15-crash-and-reconcile' });
  registerTeardown(page, () => srv.stop());

  const proxy = await startControllableProxy(srv.port);
  registerTeardown(page, () => proxy.close());

  const ws = srv.createWorkspace('r363-t15-ws');
  const sCrash = srv.seedSession(ws, { title: 'T15崩溃复位会话', turns: [{ q: 'init', a: 'T15_CRASH_INIT' }] });
  const sReconcile = srv.seedSession(ws, { title: 'T15重连防倒灌会话', turns: [{ q: 'init', a: 'T15_RECONCILE_INIT' }] });

  srv.writeScript('t15-crash-script', {
    steps: [
      { sessionState: 'requires_action' },
      { touchFile: 't15-crash-req.flag' },
      { waitFile: 't15-crash-now.flag', timeoutMs: 25_000 },
      { crashExit: { code: 1, delayMs: 40 } },
    ],
  });
  srv.writeScript('t15-reconcile-script', {
    steps: [
      { sessionState: 'running' },
      { touchFile: 't15-rec-running1.flag' },
      { waitFile: 't15-rec-to-req.flag', timeoutMs: 25_000 },
      { sessionState: 'requires_action' },
      { touchFile: 't15-rec-req.flag' },
      { waitFile: 't15-rec-running2.flag', timeoutMs: 25_000 },
      { sessionState: 'running' },
      { touchFile: 't15-rec-running2-sent.flag' },
      { waitFile: 't15-rec-to-idle.flag', timeoutMs: 25_000 },
      { sessionState: 'idle' },
      { touchFile: 't15-rec-idle.flag' },
      { waitFile: 't15-rec-end.flag', timeoutMs: 25_000 },
      { say: 'T15_RECONCILE_DONE' },
    ],
  });

  await bootApp(page, proxy.baseURL, { cleanStorage: true });
  // 打开 sReconcile 作为当前会话，防止最后转 idle 时产生额外未读干扰防复活断言
  await openSessionByTitle(page, sReconcile.title, { workspaceName: ws.name, waitText: 'T15_RECONCILE_INIT' });

  // ── 阶段 ①：待审批会话底层进程异常崩溃退出 -> 服务端补发 idle，侧栏「待处理」条立即清除无幽灵残留 ──
  const chatCrash = await srv.startChat({ sessionId: sCrash.sid, cwd: ws.cwd, prompt: '运行 R363_SCRIPT:t15-crash-script' });
  registerTeardown(page, () => chatCrash.sse.close());
  expect(await waitFor(() => srv.hasCtl('t15-crash-req.flag'), 15_000)).toBeTruthy();

  const bar = pendingBarOf(page);
  await expect(bar, '前置：崩溃会话进入 requires_action 后须浮现「待处理」条').toBeVisible({ timeout: 12_000 });

  srv.touchCtl('t15-crash-now.flag');
  await expect(bar, '底层进程异常崩溃退出后，侧栏「待处理」条须立即自动清除无幽灵残留').toHaveCount(0, { timeout: 12_000 });

  // ── 阶段 ②：WS 重连防倒灌（在途 HTTP 旧 running 回包绝不覆写期间新到的 requires_action） ──
  const chatRec = await srv.startChat({ sessionId: sReconcile.sid, cwd: ws.cwd, prompt: '运行 R363_SCRIPT:t15-reconcile-script' });
  registerTeardown(page, () => chatRec.sse.close());
  expect(await waitFor(() => srv.hasCtl('t15-rec-running1.flag'), 15_000)).toBeTruthy();

  await expect(bar, 'sReconcile 进入 running 后须浮现「待处理」条').toBeVisible({ timeout: 12_000 });
  await bar.click();
  const recItem = () => pendingItemOf(page, sReconcile.title, ws.name);
  await expect(recItem(), '展开待处理后 sReconcile 须初始显示为运行中').toContainText(/运行中|生成中|处理中/, { timeout: 8_000 });

  // 准备拦截重连后的第一次 GET /api/agents/active：先从真实后端拿到 running 快照并挂起，等待新 WS 收到 requires_action 后再放行
  let releaseStaleHttp1 = null;
  let staleHttp1Captured = false;
  const staleGate1 = new Promise((r) => { releaseStaleHttp1 = r; });

  const routeHandler1 = async (route) => {
    if (staleHttp1Captured) return route.continue();
    staleHttp1Captured = true;
    const realRes = await route.fetch();
    const bodyText = await realRes.text();
    const headers = realRes.headers();
    await staleGate1;
    await route.fulfill({ status: realRes.status(), headers, body: bodyText });
  };
  await page.route('**/api/agents/active', routeHandler1);

  // 主动在传输层切断 /ws 触发 WebKit 原生断连报错属预期行为，仅精确放行本机 /ws 断连日志
  allowExpectedConsoleError(page, /WebSocket connection to ['"]?ws:\/\/127\.0\.0\.1:\d+\/ws['"]? failed/i);

  // 在传输层真实断开浏览器 /ws，触发前端重连并自动发起 /api/agents/active 对账
  expect(proxy.dropWsConnections(), '须成功断开当前活跃的前端 /ws 连接').toBeGreaterThanOrEqual(1);
  expect(await waitFor(() => staleHttp1Captured, 15_000), 'WS 断线重连后前端须自动发起 /api/agents/active 对账').toBeTruthy();
  expect(await waitFor(() => proxy.wsCount() >= 1, 10_000), '前端 /ws 须完成自动重连').toBeTruthy();

  // 在旧 HTTP 回包在途期间，通过真实假 CLI 经新 /ws 抢先推送 requires_action
  srv.touchCtl('t15-rec-to-req.flag');
  expect(await waitFor(() => srv.hasCtl('t15-rec-req.flag'), 10_000)).toBeTruthy();
  await expect(recItem(), '新 WS 收到 requires_action 后须立即更新为待审批/待操作标签').toContainText(/待审批|待操作|审批|等待/, { timeout: 10_000 });

  // 放行晚到的旧 running HTTP 回包 -> 绝不可将页面倒灌覆写回运行中！
  releaseStaleHttp1();
  await page.unroute('**/api/agents/active', routeHandler1);
  await sleep(450);
  await expect(recItem(), '晚到的旧 running HTTP 对账回包绝不可覆写期间新到的 requires_action').toContainText(/待审批|待操作|审批|等待/, { timeout: 5_000 });

  // ── 阶段 ③：WS 重连防 idle 复活（在途 HTTP 旧 running 回包绝不将期间已转 idle 的会话重新复活） ──
  srv.touchCtl('t15-rec-running2.flag');
  expect(await waitFor(() => srv.hasCtl('t15-rec-running2-sent.flag'), 10_000)).toBeTruthy();
  await expect(recItem(), '切回 running 后待处理标签须为运行中').toContainText(/运行中|生成中|处理中/, { timeout: 10_000 });

  let releaseStaleHttp2 = null;
  let staleHttp2Captured = false;
  const staleGate2 = new Promise((r) => { releaseStaleHttp2 = r; });

  const routeHandler2 = async (route) => {
    if (staleHttp2Captured) return route.continue();
    staleHttp2Captured = true;
    const realRes = await route.fetch();
    const bodyText = await realRes.text();
    const headers = realRes.headers();
    await staleGate2;
    await route.fulfill({ status: realRes.status(), headers, body: bodyText });
  };
  await page.route('**/api/agents/active', routeHandler2);

  // 再次真实断开 /ws 触发重连并挂起携带旧 running 的对账回包
  expect(proxy.dropWsConnections(), '第二轮重连须断开活跃 /ws 连接').toBeGreaterThanOrEqual(1);
  expect(await waitFor(() => staleHttp2Captured, 15_000), '第二轮 WS 重连须发起 /api/agents/active 对账').toBeTruthy();
  expect(await waitFor(() => proxy.wsCount() >= 1, 10_000), '第二轮 /ws 须完成自动重连').toBeTruthy();

  // 在旧 running 回包在途期间，通过真实假 CLI 经新 /ws 抢先推送 idle
  srv.touchCtl('t15-rec-to-idle.flag');
  expect(await waitFor(() => srv.hasCtl('t15-rec-idle.flag'), 10_000)).toBeTruthy();
  await expect(bar, '期间收到最新 session-state: idle 后「待处理」收拢条须清零隐藏').toHaveCount(0, { timeout: 10_000 });

  // 放行晚到的旧 running HTTP 对账回包 -> 绝不可将已转 idle 的会话重新复活！
  releaseStaleHttp2();
  await page.unroute('**/api/agents/active', routeHandler2);
  await sleep(500);
  await expect(bar, '晚到的旧 running HTTP 对账回包绝不可将已转 idle 的会话复活为待处理幽灵条').toHaveCount(0, { timeout: 5_000 });

  srv.touchCtl('t15-rec-end.flag');
  await chatRec.sse.donePromise;
});
