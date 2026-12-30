// r364-session-lru-and-full-scrubber UI 黑盒验收（二）：权限域切换清缓存、写操作精准失效与发消息对账（U06–U08）
// 依据：.devflow/r364-session-lru-and-full-scrubber-接口.md（B05-403, B09–B11）
import {
  startIsolatedServer,
  startTunnelEdgeProxy,
  waitFor,
  WIN_SDK_FAKE_CLI_SKIP,
} from './helpers/harness.mjs';
import {
  allowExpectedConsoleError,
  bootApp,
  chatTextarea,
  confirmIfAsked,
  ensureProjectExpanded,
  expect,
  loadOlderEntry,
  messageList,
  messageRows,
  openSessionByTitle,
  pickRollbackItem,
  selectSplitCount,
  sessionRowByTitle,
  stopAllActiveChats,
  test,
  urlMatchesPath,
  watchMessagesTraffic,
} from './helpers/ui-helpers.mjs';

let srv;
let ws;

test.beforeAll(async () => {
  srv = await startIsolatedServer({ tag: 'ui-p2', enableFakeCloudflared: true });
  ws = srv.createWorkspace('r364-ui-p2-ws', { exactName: true });
});

test.afterEach(async () => {
  if (srv) await stopAllActiveChats(srv.base);
});

test.afterAll(async () => {
  if (srv) {
    await srv.api('POST', '/api/tunnel/stop').catch(() => {});
    await srv.stop();
  }
});

test('U06 [B09/B05-403] 本机冷启权限确认门禁、跨安全域/远程受限态切换及权限撤销 403 瞬间清空全部缓存并中止在途请求', async ({ page, afterPageCleanup }) => {
  allowExpectedConsoleError(page, /401|403|Forbidden|LOCAL_ONLY|TUNNEL_SCOPE_RESTRICTED|Unauthorized/i);

  const sLocal = srv.seedSession(ws, {
    title: 'U06本机敏感缓存会话',
    turns: [{ q: 'U06本机问题', a: 'U06_LOCAL_DOMAIN_SECRET_BODY' }],
  });
  const sOpenB = srv.seedSession(ws, {
    title: 'U06本机当前窗格会话B',
    turns: [{ q: 'U06当前窗格B问', a: 'U06_LOCAL_OPEN_B_BODY' }],
  });
  const sSlow = srv.seedSession(ws, {
    title: 'U06慢加载中断会话',
    turns: [{ q: 'U06慢问', a: 'U06_SLOW_SHOULD_ABORT_BODY' }],
  });

  // 1) 冷启权限确认：延迟 /api/auth-status 450ms，确认权限未落定前不会过早把会话缓存写乱，确认后首屏正常落地
  let authConfirmed = false;
  const authDelayRoute = async (route) => {
    if (!authConfirmed) {
      await new Promise((r) => setTimeout(r, 450));
      authConfirmed = true;
    }
    await route.continue();
  };
  await page.route((u) => urlMatchesPath(u.toString(), '/api/auth-status'), authDelayRoute);

  const authRespPromise = page.waitForResponse(
    (res) => urlMatchesPath(res.url(), '/api/auth-status') && res.status() === 200,
    { timeout: 10_000 },
  );
  await bootApp(page, srv.base);
  await expect.poll(() => authConfirmed, {
    timeout: 5_000,
    message: '冷启须经 /api/auth-status 完成权限确认',
  }).toBe(true);
  await authRespPromise;
  await page.unroute((u) => urlMatchesPath(u.toString(), '/api/auth-status'), authDelayRoute);

  // 2) 单页应用（SPA）生命周期内跨安全域切换（不刷新页面）：
  //    先将 sLocal（会话 A）入内存缓存并核验缓存已生效（带 If-None-Match），再在双分屏下令 pane0 展示会话 B（sOpenB）、
  //    pane1 切向挂起的 sSlow 使其处于真实在途状态；随后在同一页面通过公开 /api/auth-status 契约切换为受限安全域并触发认证对账 ->
  //    须立即中止 sSlow 在途请求、瞬间清空全部窗格（含 pane0 正展示的会话 B）与全部内存缓存，且零旧域数据回流
  await openSessionByTitle(page, sLocal.title, { workspaceName: ws.name, waitText: 'U06_LOCAL_DOMAIN_SECRET_BODY' });
  await openSessionByTitle(page, sOpenB.title, { workspaceName: ws.name, waitText: 'U06_LOCAL_OPEN_B_BODY' });

  const traffic = watchMessagesTraffic(page);

  // 前置对照：确认切域前 sLocal 确实位于本机内存缓存中（切回时携带 If-None-Match）
  const preSwitchCheckAt = Date.now();
  await openSessionByTitle(page, sLocal.title, { workspaceName: ws.name, waitText: 'U06_LOCAL_DOMAIN_SECRET_BODY' });
  await expect.poll(
    () => traffic.some((r) => r.sid === sLocal.sid && r.at >= preSwitchCheckAt && Boolean(r.headers?.['if-none-match'])),
    { timeout: 8_000, message: '前置：切域前切回已缓存会话 A 须携带 If-None-Match 命中缓存' },
  ).toBe(true);

  // 开启 2 分屏：pane0 展示会话 B（切域前明确可见），pane1 切向挂起的 sSlow
  await selectSplitCount(page, 2);
  const spaPane0 = page.getByTestId('pane').nth(0);
  const spaPane1 = page.getByTestId('pane').nth(1);
  await spaPane0.click();
  await openSessionByTitle(page, sOpenB.title, { workspaceName: ws.name });
  await expect(spaPane0.getByText('U06_LOCAL_OPEN_B_BODY').first(), '前置：切域前 pane0 须明确展示会话 B 正文').toBeVisible({ timeout: 10_000 });

  const slowHoldResolvers = [];
  const releaseSlowHold = () => {
    while (slowHoldResolvers.length > 0) {
      const fn = slowHoldResolvers.shift();
      try { fn(); } catch { /* ignore */ }
    }
  };
  let slowReqCaptured = 0;
  const holdSlowSpa = async (route) => {
    if (route.request().url().includes(sSlow.sid)) {
      slowReqCaptured += 1;
      await new Promise((resolve) => {
        slowHoldResolvers.push(resolve);
        setTimeout(resolve, 6_000);
      });
    }
    try { await route.continue(); } catch { /* aborted */ }
  };

  const AUTH_RESTRICTED_BODY = JSON.stringify({
    required: true,
    authed: true,
    isLocal: false,
    viaTunnel: true,
    accessProfile: 'standard',
  });
  let restrictedAuthCount = 0;
  const spaAuthRestrictedRoute = async (route) => {
    try {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: AUTH_RESTRICTED_BODY,
      });
      restrictedAuthCount += 1;
    } catch { /* ignore */ }
  };

  const coldLocalReqs = [];
  const coldCheckLocalRoute = async (route) => {
    const req = route.request();
    if (req.url().includes(sLocal.sid)) {
      coldLocalReqs.push({
        at: Date.now(),
        ifNoneMatch: req.headers()['if-none-match'] || null,
      });
      await new Promise((r) => setTimeout(r, 450));
    }
    try { await route.continue(); } catch { /* aborted */ }
  };

  const authMatcher = (u) => urlMatchesPath(u.toString(), '/api/auth-status');
  await page.route(`**/api/sessions/${sSlow.sid}/messages*`, holdSlowSpa);

  try {
    // 2a) 在 pane1 切向 sSlow 使其 /api/sessions/:id/messages 请求处于真实在途状态，同时确认 pane0 仍清晰展示会话 B
    await spaPane1.click();
    const slowClickAt = Date.now();
    await ensureProjectExpanded(page, ws.name);
    await sessionRowByTitle(page, sSlow.title).click();
    await expect.poll(
      () => slowReqCaptured > 0 && traffic.some((r) => r.sid === sSlow.sid && r.at >= slowClickAt),
      { timeout: 6_000, message: '切向 sSlow 须发出在途 /api/sessions/:id/messages 请求' },
    ).toBe(true);
    await expect(spaPane0, '前置：发起 sSlow 在途请求期间 pane0 须仍展示会话 B').toContainText('U06_LOCAL_OPEN_B_BODY');

    // 2b) 同一 SPA 页面内切换 /api/auth-status 为公网受限安全域，并通过前台恢复事件触发认证对账
    await page.route(authMatcher, spaAuthRestrictedRoute);
    await expect.poll(async () => {
      if (restrictedAuthCount > 0) return true;
      await page.evaluate(() => {
        window.dispatchEvent(new Event('blur'));
        try {
          Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
          Object.defineProperty(document, 'hidden', { value: true, configurable: true });
          document.dispatchEvent(new Event('visibilitychange'));
        } catch {
          /* 部分引擎不允许覆写只读属性，忽略并继续派发恢复前台事件 */
        } finally {
          try { delete document.visibilityState; } catch { /* ignore */ }
          try { delete document.hidden; } catch { /* ignore */ }
        }
        window.dispatchEvent(new Event('focus'));
        document.dispatchEvent(new Event('visibilitychange'));
        window.dispatchEvent(new Event('pageshow'));
        window.dispatchEvent(new Event('online'));
      });
      await page.waitForTimeout(80);
      return restrictedAuthCount > 0;
    }, {
      timeout: 12_000,
      intervals: [150, 300, 500, 1000],
      message: '单页切回前台须触发 /api/auth-status 认证对账以切换安全域',
    }).toBe(true);

    // 2c) 断言 sSlow 在途请求被立即中止（requestfailed）、pane0 旧敏感消息瞬间清空且零旧域数据回流
    await expect.poll(
      () => traffic.some((r) => r.sid === sSlow.sid && r.at >= slowClickAt && Boolean(r.failed)),
      { timeout: 6_000, message: '单页跨安全域切换须立即中止 sSlow 的在途请求（触发 requestfailed）' },
    ).toBe(true);
    await expect(spaPane0, '单页跨安全域切换须瞬间清空 pane0 正在展示的旧域敏感消息').not.toContainText('U06_LOCAL_OPEN_B_BODY', { timeout: 6_000 });

    // 放行挂起路由后进一步核验零旧域迟到数据回流
    releaseSlowHold();
    await page.waitForTimeout(250);
    await expect(page.locator('main'), '切域后全部窗格须清空会话 B 旧敏感消息').not.toContainText('U06_LOCAL_OPEN_B_BODY');
    await expect(page.locator('main'), '切域后全部窗格不得残留会话 A 旧敏感消息').not.toContainText('U06_LOCAL_DOMAIN_SECRET_BODY');
    await expect(page.locator('main'), '被中止的 sSlow 在途请求绝不得回流渲染到页面').not.toContainText('U06_SLOW_SHOULD_ABORT_BODY');

    // 2d) 同一 SPA 页面（不刷新）再次点开先前已缓存的会话 A（sLocal）：
    //     绝不可从旧安全域内存缓存首帧瞬开，必须重新发起不带旧 If-None-Match 的真实网络冷拉取
    await page.unroute(`**/api/sessions/${sSlow.sid}/messages*`, holdSlowSpa);
    await page.route(`**/api/sessions/${sLocal.sid}/messages*`, coldCheckLocalRoute);

    await spaPane0.click();
    await ensureProjectExpanded(page, ws.name);
    await sessionRowByTitle(page, sLocal.title).click();

    let flashedOldDomainCache = false;
    for (let i = 0; i < 4; i += 1) {
      const txt = await page.locator('main').innerText().catch(() => '');
      if (txt.includes('U06_LOCAL_DOMAIN_SECRET_BODY')) flashedOldDomainCache = true;
      await page.waitForTimeout(70);
    }
    expect(flashedOldDomainCache, '单页跨安全域切换后重开先前已缓存的会话 A，绝不可从旧内存缓存首帧瞬开').toBe(false);
    await expect.poll(() => coldLocalReqs.length, {
      timeout: 6_000,
      message: '单页切域清缓存后重开会话 A 须重新发起真实网络请求',
    }).toBeGreaterThanOrEqual(1);
    expect(coldLocalReqs[0].ifNoneMatch, '单页切域清空缓存后重开会话 A 须冷拉取，不得携带旧安全域 If-None-Match').toBeNull();
    await expect(spaPane0.getByText('U06_LOCAL_DOMAIN_SECRET_BODY').first(), '新安全域冷拉取完成后会话 A 须正常渲染').toBeVisible({ timeout: 10_000 });
  } finally {
    releaseSlowHold();
    await page.unroute(authMatcher, spaAuthRestrictedRoute).catch(() => {});
    await page.unroute(`**/api/sessions/${sSlow.sid}/messages*`, holdSlowSpa).catch(() => {});
    await page.unroute(`**/api/sessions/${sLocal.sid}/messages*`, coldCheckLocalRoute).catch(() => {});
  }

  // 3) 真实公网受限隧道跨 origin 接入 + 分屏双窗格场景下 403 权限撤销清空当前窗格与全部已缓存会话
  const tun = await srv.startTunnelAndLogin('standard', 'r364-u06-tun', 'R364!U06#2026', '203.0.113.66');
  const edge = await startTunnelEdgeProxy(srv.port, tun.hostname, { cfIp: tun.cfIp, cookie: tun.cookie });
  afterPageCleanup(async () => {
    await edge.close();
    await srv.api('POST', '/api/tunnel/stop').catch(() => {});
  });

  // 切入公网受限域页面并打开会话 -> 确认公网受限域会话工作正常，并将 sLocal 与 sSlow 均装入内存缓存
  await bootApp(page, edge.base, { cleanStorage: true, skipDismissApi: true });
  await openSessionByTitle(page, sLocal.title, { workspaceName: ws.name, waitText: 'U06_LOCAL_DOMAIN_SECRET_BODY' });
  await openSessionByTitle(page, sSlow.title, { workspaceName: ws.name, waitText: 'U06_SLOW_SHOULD_ABORT_BODY' });

  // 打开 2 分屏：pane0 展示会话 B（sOpenB），pane1 切回 sSlow（核验 403 前 sSlow 确实命中缓存带 If-None-Match）
  await selectSplitCount(page, 2);
  const pane0 = page.getByTestId('pane').nth(0);
  const pane1 = page.getByTestId('pane').nth(1);
  await pane0.click();
  await openSessionByTitle(page, sOpenB.title, { workspaceName: ws.name });
  await expect(pane0.getByText('U06_LOCAL_OPEN_B_BODY').first()).toBeVisible({ timeout: 10_000 });

  const pre403SlowAt = Date.now();
  await pane1.click();
  await openSessionByTitle(page, sSlow.title, { workspaceName: ws.name });
  await expect(pane1.getByText('U06_SLOW_SHOULD_ABORT_BODY').first()).toBeVisible({ timeout: 10_000 });
  await expect.poll(
    () => traffic.some((r) => r.sid === sSlow.sid && r.at >= pre403SlowAt && Boolean(r.headers?.['if-none-match'])),
    { timeout: 8_000, message: '前置：403 之前 sSlow 须已入内存缓存并携带 If-None-Match' },
  ).toBe(true);

  // 在 pane1 切回已缓存会话 sLocal 时后台对账收到 403 权限撤销 -> 不仅当前窗格清空，先前缓存的其他会话（如 sSlow）也须一并清空
  let revoke403Hits = 0;
  const revokeRoute = async (route) => {
    if (route.request().url().includes(sLocal.sid)) {
      revoke403Hits += 1;
      await route.fulfill({
        status: 403,
        contentType: 'application/json',
        headers: { 'Cache-Control': 'no-store' },
        body: JSON.stringify({ ok: false, code: 'TUNNEL_SCOPE_RESTRICTED', error: '远程受限模式无权访问' }),
      });
      return;
    }
    await route.continue();
  };
  await page.route(`**/api/sessions/${sLocal.sid}/messages*`, revokeRoute);

  try {
    await pane1.click();
    await openSessionByTitle(page, sLocal.title, { workspaceName: ws.name });
    await expect.poll(() => revoke403Hits, {
      timeout: 8_000,
      message: '切回 sLocal 须真实触发并收到 403 权限撤销响应',
    }).toBeGreaterThanOrEqual(1);
    await expect(pane1, '后台对账收到 403 权限撤销后当前窗格须立即清空旧消息').not.toContainText('U06_LOCAL_DOMAIN_SECRET_BODY', { timeout: 10_000 });
    await expect(pane1, '当前窗格不得残留切回前的旧会话消息').not.toContainText('U06_SLOW_SHOULD_ABORT_BODY');
    await expect(page.locator('main'), '后台对账收到 403 权限撤销后须立即清空旧缓存与旧消息').not.toContainText('U06_LOCAL_DOMAIN_SECRET_BODY', { timeout: 10_000 });
  } finally {
    await page.unroute(`**/api/sessions/${sLocal.sid}/messages*`, revokeRoute).catch(() => {});
  }

  // 验证先前已缓存的其他会话（sSlow）同样被一并清空：延迟网络返回 450ms，重开 sSlow 首帧绝不闪现旧缓存且不带旧 If-None-Match
  const slowAfter403Reqs = [];
  const delaySlowAfter403 = async (route) => {
    const req = route.request();
    if (req.url().includes(sSlow.sid)) {
      slowAfter403Reqs.push({
        at: Date.now(),
        ifNoneMatch: req.headers()['if-none-match'] || null,
      });
      await new Promise((r) => setTimeout(r, 450));
    }
    try { await route.continue(); } catch { /* aborted */ }
  };
  await page.route(`**/api/sessions/${sSlow.sid}/messages*`, delaySlowAfter403);
  try {
    await pane1.click();
    await ensureProjectExpanded(page, ws.name);
    await sessionRowByTitle(page, sSlow.title).click();

    let flashedOtherCached = false;
    for (let i = 0; i < 4; i += 1) {
      const txt = await pane1.innerText().catch(() => '');
      if (txt.includes('U06_SLOW_SHOULD_ABORT_BODY')) flashedOtherCached = true;
      await page.waitForTimeout(70);
    }
    expect(flashedOtherCached, '触发 403 权限撤销后先前缓存的其他会话须一并清空，重开首帧绝不可闪现旧缓存').toBe(false);
    await expect.poll(() => slowAfter403Reqs.length, {
      timeout: 6_000,
      message: '403 清空全缓存后重开其他会话须重新发真实网络请求',
    }).toBeGreaterThanOrEqual(1);
    expect(slowAfter403Reqs[0].ifNoneMatch, '403 清空全缓存后重开其他会话不得携带旧 If-None-Match').toBeNull();
    await expect(pane1.getByText('U06_SLOW_SHOULD_ABORT_BODY').first(), '放行响应后其他会话须正常加载').toBeVisible({ timeout: 10_000 });
  } finally {
    await page.unroute(`**/api/sessions/${sSlow.sid}/messages*`, delaySlowAfter403).catch(() => {});
  }
});

test('U07 [B10] 对已缓存会话执行回滚、归档与删除后切走切回：精准清除缓存，绝不闪现被裁删旧记录', async ({ page }) => {
  const sRollback = srv.seedSession(ws, {
    title: 'U07回滚失活会话',
    turns: [
      { uUuid: 'u-u07-rb-1', q: 'U07保留第1轮提问', a: 'U07_KEEP_TURN_1_BODY' },
      { uUuid: 'u-u07-rb-2', q: 'U07待回滚第2轮提问', a: 'U07_ROLLBACK_TURN_2_MUST_VANISH' },
    ],
  });
  const sArchive = srv.seedSession(ws, {
    title: 'U07归档失活会话',
    turns: [{ q: 'U07归档问', a: 'U07_ARCHIVED_OLD_BODY' }],
  });
  const sDelete = srv.seedSession(ws, {
    title: 'U07删除失活会话',
    turns: [{ q: 'U07删除问', a: 'U07_DELETED_OLD_BODY' }],
  });
  const sOther = srv.seedSession(ws, {
    title: 'U07对照稳定会话',
    turns: [{ q: 'U07稳定问', a: 'U07_OTHER_STABLE_BODY' }],
  });

  await bootApp(page, srv.base);

  // 1) 回滚已缓存会话 sRollback：先入缓存，再对第 2 轮执行「仅回退消息」，切至 sOther 后再切回（延迟网络验证首帧也不闪旧缓存）
  await openSessionByTitle(page, sRollback.title, { workspaceName: ws.name, waitText: 'U07_ROLLBACK_TURN_2_MUST_VANISH' });
  await pickRollbackItem(page, 'U07待回滚第2轮提问', /仅回退消息/);
  await confirmIfAsked(page, 2500);
  await expect(messageList(page), '回滚完成后第 2 轮须立即从当前视图消失').not.toContainText('U07_ROLLBACK_TURN_2_MUST_VANISH', { timeout: 12_000 });
  await expect(messageList(page)).toContainText('U07_KEEP_TURN_1_BODY');

  await openSessionByTitle(page, sOther.title, { workspaceName: ws.name, waitText: 'U07_OTHER_STABLE_BODY' });

  let flashedStale = false;
  const delayRb = async (route) => {
    await new Promise((r) => setTimeout(r, 450));
    await route.continue();
  };
  await page.route(`**/api/sessions/${sRollback.sid}/messages*`, delayRb);
  await sessionRowByTitle(page, sRollback.title).click();
  // 在切回后的前 300ms（对账尚未返回）检查绝不可从旧缓存闪现已被回滚的第 2 轮
  for (let i = 0; i < 4; i += 1) {
    const txt = await page.locator('main').innerText().catch(() => '');
    if (txt.includes('U07_ROLLBACK_TURN_2_MUST_VANISH')) flashedStale = true;
    await page.waitForTimeout(70);
  }
  expect(flashedStale, '回滚后切走再切回，首帧绝不可闪现已被裁删的旧记录').toBe(false);
  await expect(page.getByText('U07_KEEP_TURN_1_BODY').first()).toBeVisible({ timeout: 10_000 });
  await expect(messageList(page)).not.toContainText('U07_ROLLBACK_TURN_2_MUST_VANISH');
  await page.unroute(`**/api/sessions/${sRollback.sid}/messages*`, delayRb);

  // 2) 归档已缓存会话 sArchive
  await openSessionByTitle(page, sArchive.title, { workspaceName: ws.name, waitText: 'U07_ARCHIVED_OLD_BODY' });
  const rowArc = sessionRowByTitle(page, sArchive.title);
  await rowArc.hover();
  const quickArc = rowArc.locator('[data-testid="session-quick-archive-btn"]').first();
  await expect(quickArc, '桌面悬停须呈现快捷归档按钮').toBeVisible({ timeout: 6_000 });
  await quickArc.click();
  await confirmIfAsked(page, 1500);
  await expect(sessionRowByTitle(page, sArchive.title), '归档后会话须离开活跃列表').toHaveCount(0, { timeout: 10_000 });
  await expect(page.locator('main'), '归档当前已缓存会话后不得残留其旧消息').not.toContainText('U07_ARCHIVED_OLD_BODY', { timeout: 8_000 });

  // 3) 删除已缓存会话 sDelete
  await openSessionByTitle(page, sDelete.title, { workspaceName: ws.name, waitText: 'U07_DELETED_OLD_BODY' });
  const rowDel = sessionRowByTitle(page, sDelete.title);
  await rowDel.hover();
  const quickDel = rowDel.locator('[data-testid="session-quick-delete-btn"]').first();
  await expect(quickDel, '桌面悬停须呈现快捷删除按钮').toBeVisible({ timeout: 6_000 });
  await quickDel.click();
  await confirmIfAsked(page, 4000);
  await expect(sessionRowByTitle(page, sDelete.title), '删除后会话行须消失').toHaveCount(0, { timeout: 10_000 });
  await expect(page.locator('main'), '删除当前已缓存会话后不得残留其旧消息').not.toContainText('U07_DELETED_OLD_BODY', { timeout: 8_000 });
});

test('U08 [B11] 向已缓存长会话发送新消息后迅速切走再切回：不跳过内容对账、保留原已加载前缀并呈现最新回复', async ({ page }) => {
  test.skip(Boolean(WIN_SDK_FAKE_CLI_SKIP), String(WIN_SDK_FAKE_CLI_SKIP || ''));

  const sLong = srv.seedLongSession(ws, { title: 'U08发消息切回保前缀会话', turnCount: 150, prefix: 'U08LIVE' });
  const sOther = srv.seedSession(ws, {
    title: 'U08切换参照会话',
    turns: [{ q: '参照', a: 'U08_OTHER_READY' }],
  });

  srv.writeScript('u08-send-and-switch', [
    { touchFile: 'u08-started.flag' },
    { waitFile: 'u08-finish.flag', timeoutMs: 30_000 },
    { say: 'U08_FRESH_PERSISTED_REPLY_DONE' },
    { touchFile: 'u08-done.flag' },
  ]);

  try {
    await bootApp(page, srv.base);
    await openSessionByTitle(page, sLong.title, { workspaceName: ws.name, waitText: 'U08LIVE助手第150轮回复摘要' });

    // 先加载一页更早历史，确认早期前缀（如第 50 轮附近）已加载进缓存
    const initCount = await messageRows(page).count();
    await loadOlderEntry(page).click();
    await expect.poll(() => messageRows(page).count(), { timeout: 15_000 }).toBeGreaterThan(initCount + 40);
    const loadedCountBeforeSend = await messageRows(page).count();

    // 发送新消息并迅速切走至参照会话
    const box = chatTextarea(page);
    await box.fill('U08新提问内容 R364_SCRIPT:u08-send-and-switch');
    await box.press('Enter');
    expect(await waitFor(() => srv.hasCtl('u08-started.flag'), 15_000), '假 CLI 须启动本轮运行').toBeTruthy();

    // 迅速切走，放行假 CLI 写盘完成后再切回
    await openSessionByTitle(page, sOther.title, { workspaceName: ws.name, waitText: 'U08_OTHER_READY' });
    srv.touchCtl('u08-finish.flag');
    expect(await waitFor(() => srv.hasCtl('u08-done.flag'), 15_000), '假 CLI 须完成落盘').toBeTruthy();
    await page.waitForTimeout(300);

    await openSessionByTitle(page, sLong.title, { workspaceName: ws.name, waitText: 'U08_FRESH_PERSISTED_REPLY_DONE' });
    // 验证不仅展示了最新对话状态，且原有已加载前缀（> initCount）被完整保留
    await expect.poll(() => messageRows(page).count(), { timeout: 10_000 }).toBeGreaterThanOrEqual(loadedCountBeforeSend);
  } finally {
    srv.touchCtl('u08-finish.flag');
  }
});
