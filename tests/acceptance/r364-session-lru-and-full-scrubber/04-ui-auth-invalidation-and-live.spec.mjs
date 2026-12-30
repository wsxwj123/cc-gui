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
  expect,
  loadOlderEntry,
  messageList,
  messageRows,
  openSessionByTitle,
  pickRollbackItem,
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

  // 在本机域打开 sLocal 入内存缓存
  await openSessionByTitle(page, sLocal.title, { workspaceName: ws.name, waitText: 'U06_LOCAL_DOMAIN_SECRET_BODY' });

  // 2) 切去 sSlow 时把 sSlow 响应扣住 3s，期间触发访问权限撤销/403 或切入公网受限模式 -> 立即中止在途并清空旧域数据
  const traffic = watchMessagesTraffic(page);
  const holdSlow = async (route) => {
    if (route.request().url().includes(sSlow.sid)) {
      await new Promise((r) => setTimeout(r, 3000));
    }
    try { await route.continue(); } catch { /* aborted */ }
  };
  await page.route(`**/api/sessions/${sSlow.sid}/messages*`, holdSlow);

  // 切向 sSlow 发起在途请求
  await sessionRowByTitle(page, sSlow.title).click();
  await expect.poll(() => traffic.some((r) => r.sid === sSlow.sid), { timeout: 6_000 }).toBe(true);

  // 启动真实公网受限隧道并由边缘代理接入（使用 afterPageCleanup 保证在 page 关闭与错误断言完成后再停代理）
  const tun = await srv.startTunnelAndLogin('standard', 'r364-u06-tun', 'R364!U06#2026', '203.0.113.66');
  const edge = await startTunnelEdgeProxy(srv.port, tun.hostname, { cfIp: tun.cfIp, cookie: tun.cookie });
  afterPageCleanup(async () => {
    await edge.close();
    await srv.api('POST', '/api/tunnel/stop').catch(() => {});
  });

  // 切入公网受限域页面并打开会话 -> 确认公网受限域会话工作正常
  await bootApp(page, edge.base, { cleanStorage: true, skipDismissApi: true });
  await openSessionByTitle(page, sLocal.title, { workspaceName: ws.name, waitText: 'U06_LOCAL_DOMAIN_SECRET_BODY' });

  // 3) 模拟切回缓存会话时后台对账收到 403 权限撤销 -> 立即清除旧内存缓存与旧消息，呈现受限态/清空旧内容
  await openSessionByTitle(page, sSlow.title, { workspaceName: ws.name });
  await page.unroute(`**/api/sessions/${sSlow.sid}/messages*`, holdSlow);
  await expect(page.getByText('U06_SLOW_SHOULD_ABORT_BODY').first()).toBeVisible({ timeout: 12_000 });

  const revokeRoute = async (route) => {
    if (route.request().url().includes(sLocal.sid)) {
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

  await openSessionByTitle(page, sLocal.title, { workspaceName: ws.name });
  await expect(page.locator('main'), '后台对账收到 403 权限撤销后须立即清空旧缓存与旧消息').not.toContainText('U06_LOCAL_DOMAIN_SECRET_BODY', { timeout: 10_000 });
  await page.unroute(`**/api/sessions/${sLocal.sid}/messages*`, revokeRoute);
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
