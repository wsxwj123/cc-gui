// r363-sdk-thin-shell-sandbox-import Playwright 双引擎 UI 黑盒验收（三）：T11–T13
// 覆盖：§1.2 第 4 节、§2 及行为清单 B05 / B06 / B07 / B08（前端侧栏多选批量归档/恢复、删除确认/部分失败与公网受限禁用）
import fs from 'node:fs';
import {
  WIN_SDK_FAKE_CLI_SKIP,
  startIsolatedServer,
  startTunnelEdgeProxy,
  waitFor,
} from './helpers/harness.mjs';
import {
  allowExpectedConsoleError,
  bootApp,
  ensureFrontendBuilt,
  ensureProjectExpanded,
  expect,
  openSessionByTitle,
  registerTeardown,
  sendMessageInScope,
  switchSidebarArchiveView,
  test,
} from './helpers/ui-helpers.mjs';

function sidebarMultiSelectToggle(page) {
  const sidebar = page.locator('[data-cgui="sidebar"]').first();
  return sidebar.getByTestId('sidebar-batch-delete-toggle').first()
    .or(sidebar.getByRole('button', { name: /多选|批量管理|批量删除|批量/ }).first());
}

test('T11 [B05] 侧栏跨工作区多选批量归档、全选/取消全选与已归档视图批量取消归档', async ({ page }) => {
  ensureFrontendBuilt();
  const srv = await startIsolatedServer({ tag: 'ui-t11-batch-archive' });
  registerTeardown(page, () => srv.stop());

  const wsA = srv.createWorkspace('r363-t11-alpha');
  const wsB = srv.createWorkspace('r363-t11-beta');
  const a1 = srv.seedSession(wsA, { title: 'T11工作区甲会话一', ageMs: 120_000 });
  const a2 = srv.seedSession(wsA, { title: 'T11工作区甲会话二', ageMs: 90_000 });
  const b1 = srv.seedSession(wsB, { title: 'T11工作区乙会话三', ageMs: 60_000 });
  const bKeep = srv.seedSession(wsB, { title: 'T11工作区乙保留活跃', ageMs: 30_000 });

  await bootApp(page, srv.base, { cleanStorage: true });
  await ensureProjectExpanded(page, wsA.name);
  await ensureProjectExpanded(page, wsB.name);

  const sidebar = page.locator('[data-cgui="sidebar"]').first();
  const toggleBtn = sidebarMultiSelectToggle(page);
  await expect(toggleBtn, '侧栏顶栏须提供多选切换入口').toBeVisible({ timeout: 10_000 });
  await toggleBtn.click();

  // 1) 测试可见列表「全选 / 取消全选」
  const selectAllBtn = sidebar.getByRole('button', { name: /^全选|全选可见/ }).first();
  if (await selectAllBtn.isVisible().catch(() => false)) {
    await selectAllBtn.click();
    const archiveBtnAll = sidebar.getByRole('button', { name: /归档所选/ }).first();
    await expect(archiveBtnAll, '全选后「归档所选」按钮须可用').toBeEnabled({ timeout: 6_000 });

    const clearAllBtn = sidebar.getByRole('button', { name: /取消全选|清空所选|全不选/ }).first();
    await expect(clearAllBtn, '全选后须可一键取消全选').toBeVisible({ timeout: 6_000 });
    await clearAllBtn.click();
    await expect(archiveBtnAll, '取消全选后「归档所选」须恢复禁用').toBeDisabled({ timeout: 6_000 });
  }

  // 2) 跨 2 个工作区勾选 3 条活跃会话并点击「归档所选」
  await sidebar.locator('[data-cgui="session-row"]').filter({ hasText: a1.title }).first().click();
  await sidebar.locator('[data-cgui="session-row"]').filter({ hasText: a2.title }).first().click();
  await sidebar.locator('[data-cgui="session-row"]').filter({ hasText: b1.title }).first().click();

  const archiveBtn = sidebar.getByRole('button', { name: /归档所选/ }).first();
  await expect(archiveBtn, '多选工具条须提供可用的「归档所选」按钮').toBeEnabled({ timeout: 6_000 });

  const archReqPromise = page.waitForRequest((req) => (
    req.method() === 'POST' && /\/api\/sessions\/batch-archive(?:\?|$)/.test(req.url())
  ));
  const archResPromise = page.waitForResponse((res) => (
    res.request().method() === 'POST' && /\/api\/sessions\/batch-archive(?:\?|$)/.test(res.url())
  ));

  await archiveBtn.click();
  const archReq = await archReqPromise;
  const archRes = await archResPromise;
  expect(archRes.status(), '批量归档接口须返 200').toBe(200);
  const archBody = archReq.postDataJSON();
  expect(archBody?.archived, '归档所选请求 archived 须为 true').toBe(true);
  expect(archBody?.items?.length, '跨工作区勾选 3 条须一次性批量提交').toBe(3);

  // 活跃列表即时移除 3 条已归档会话，未勾选的 bKeep 保留
  await expect(sidebar.locator('[data-cgui="session-row"]').filter({ hasText: a1.title })).toHaveCount(0, { timeout: 10_000 });
  await expect(sidebar.locator('[data-cgui="session-row"]').filter({ hasText: a2.title })).toHaveCount(0, { timeout: 10_000 });
  await expect(sidebar.locator('[data-cgui="session-row"]').filter({ hasText: b1.title })).toHaveCount(0, { timeout: 10_000 });
  await expect(sidebar.locator('[data-cgui="session-row"]').filter({ hasText: bKeep.title })).toHaveCount(1, { timeout: 10_000 });

  // 刷新后持久化一致
  await page.reload({ waitUntil: 'domcontentloaded' });
  await ensureProjectExpanded(page, wsB.name);
  await expect(sidebar.locator('[data-cgui="session-row"]').filter({ hasText: bKeep.title })).toHaveCount(1, { timeout: 10_000 });
  await expect(sidebar.locator('[data-cgui="session-row"]').filter({ hasText: b1.title })).toHaveCount(0, { timeout: 8_000 });

  // 3) 切换至「仅看已归档」视图，跨工作区多选 2 条点击「取消归档所选」
  await switchSidebarArchiveView(page, 'archived');
  await ensureProjectExpanded(page, wsA.name);
  await ensureProjectExpanded(page, wsB.name);

  await expect(sidebar.locator('[data-cgui="session-row"]').filter({ hasText: a1.title })).toHaveCount(1, { timeout: 10_000 });
  await expect(sidebar.locator('[data-cgui="session-row"]').filter({ hasText: b1.title })).toHaveCount(1, { timeout: 10_000 });

  await sidebarMultiSelectToggle(page).click();
  await sidebar.locator('[data-cgui="session-row"]').filter({ hasText: a1.title }).first().click();
  await sidebar.locator('[data-cgui="session-row"]').filter({ hasText: b1.title }).first().click();

  const unarchiveBtn = sidebar.getByRole('button', { name: /取消归档所选|恢复所选/ }).first();
  await expect(unarchiveBtn, '已归档视图多选工具条须提供可用的「取消归档所选」按钮').toBeEnabled({ timeout: 6_000 });

  const unarchResPromise = page.waitForResponse((res) => (
    res.request().method() === 'POST' && /\/api\/sessions\/batch-archive(?:\?|$)/.test(res.url())
  ));
  await unarchiveBtn.click();
  const unarchRes = await unarchResPromise;
  expect(unarchRes.status(), '批量取消归档接口须返 200').toBe(200);
  const unarchJson = await unarchRes.json();
  expect(unarchJson?.archived).toBe(false);
  expect(unarchJson?.succeeded?.length).toBe(2);

  // 切回活跃视图并刷新，验证 a1 与 b1 均已恢复回原工作区，a2 仍处于已归档
  await page.reload({ waitUntil: 'domcontentloaded' });
  await ensureProjectExpanded(page, wsA.name);
  await ensureProjectExpanded(page, wsB.name);
  await expect(sidebar.locator('[data-cgui="session-row"]').filter({ hasText: a1.title }), '恢复后 a1 须回到活跃列表').toHaveCount(1, { timeout: 10_000 });
  await expect(sidebar.locator('[data-cgui="session-row"]').filter({ hasText: b1.title }), '恢复后 b1 须回到活跃列表').toHaveCount(1, { timeout: 10_000 });
  await expect(sidebar.locator('[data-cgui="session-row"]').filter({ hasText: a2.title }), '未恢复的 a2 须继续保持已归档').toHaveCount(0, { timeout: 8_000 });
});

test('T12 [B06/B07] 侧栏批量删除二次确认（预览截断/取消零请求/删当前打开在跑会话重置窗格）与部分失败保留合法选中态', async ({ page }) => {
  test.skip(Boolean(WIN_SDK_FAKE_CLI_SKIP), String(WIN_SDK_FAKE_CLI_SKIP || ''));
  ensureFrontendBuilt();

  const srv = await startIsolatedServer({
    tag: 'ui-t12-batch-delete',
    extraEnv: {
      CGUI_BATCH_DELETE_STOP_TIMEOUT_MS: '600',
      CGUI_BATCH_DELETE_BUDGET_MS: '15000',
    },
  });
  registerTeardown(page, () => srv.stop());

  const ws = srv.createWorkspace('r363-t12-ws');
  const sOpenRun = srv.seedSession(ws, { title: 'T12预览01_在跑打开会话', turns: [{ q: 'init', a: 'T12_OPEN_RUN_BODY' }], ageMs: 10_000 });
  const sStaticA = srv.seedSession(ws, { title: 'T12预览02_静态会话甲', ageMs: 20_000 });
  const sStaticB = srv.seedSession(ws, { title: 'T12预览03_静态会话乙', ageMs: 30_000 });
  const sBusy = srv.seedSession(ws, { title: 'T12预览04_拒退部分失败会话', turns: [{ q: 'init', a: 'T12_BUSY_INIT' }], ageMs: 40_000 });
  const sPartialOk = srv.seedSession(ws, { title: 'T12预览05_部分失败同批成功', ageMs: 50_000 });
  const extraPreview = [];
  for (let i = 6; i <= 10; i += 1) {
    extraPreview.push(srv.seedSession(ws, { title: `T12预览${String(i).padStart(2, '0')}_填充会话`, ageMs: i * 10_000 }));
  }

  srv.writeScript('t12-running-normal', {
    steps: [
      { sessionState: 'running' },
      { touchFile: 't12-open-running.flag' },
      { waitFile: 't12-open-never.flag', timeoutMs: 30_000 },
    ],
  });
  srv.writeScript('t12-stubborn-busy', {
    steps: [
      { ignoreTerm: true },
      { sessionState: 'running' },
      { touchFile: 't12-busy-ready.flag' },
      { waitFile: 't12-busy-never.flag', timeoutMs: 30_000 },
    ],
  });

  await bootApp(page, srv.base, { cleanStorage: true });
  await openSessionByTitle(page, sOpenRun.title, { workspaceName: ws.name, waitText: 'T12_OPEN_RUN_BODY' });

  // 让当前打开的 sOpenRun 处于运行态
  await sendMessageInScope(page, '保持运行 R363_SCRIPT:t12-running-normal');
  expect(await waitFor(() => srv.hasCtl('t12-open-running.flag'), 15_000), 'sOpenRun 须进入真实运行态').toBeTruthy();

  let batchDeleteCalls = 0;
  page.on('request', (req) => {
    if (req.method() === 'POST' && /\/api\/sessions\/batch-delete(?:\?|$)/.test(req.url())) {
      batchDeleteCalls += 1;
    }
  });

  const sidebar = page.locator('[data-cgui="sidebar"]').first();
  await ensureProjectExpanded(page, ws.name);
  await sidebarMultiSelectToggle(page).click();

  // 1) 勾选 9 条验证危险确认弹窗：展示总数、最多前 8 条标题预览与不可恢复警告，点「取消」零请求
  const rows = sidebar.locator('[data-cgui="session-row"]');
  for (let i = 0; i < 9; i += 1) {
    await rows.nth(i).click();
  }
  const delBtn = sidebar.getByRole('button', { name: /删除所选/ }).first();
  await expect(delBtn, '「删除所选」按钮须可用').toBeEnabled({ timeout: 6_000 });
  await delBtn.click();

  const confirmModal = page.locator('[data-cgui-confirm], [role="alertdialog"], [role="dialog"]').filter({ hasText: /删除/ }).first();
  await expect(confirmModal, '点击「删除所选」须弹出内置危险确认弹窗').toBeVisible({ timeout: 6_000 });
  await expect(confirmModal, '确认弹窗须显示选中总数 9').toContainText(/9/);
  await expect(confirmModal, '确认弹窗须包含不可恢复警告').toContainText(/不可恢复|无法恢复|永久/);
  const previewHits = await confirmModal.evaluate((el) => {
    const txt = el.textContent || '';
    const matches = txt.match(/T12预览\d{2}_/g) || [];
    return new Set(matches).size;
  });
  expect(previewHits, '确认弹窗最多预览前 8 条标题（不得整批铺满 9 条）').toBeLessThanOrEqual(8);
  expect(previewHits, '确认弹窗须展示标题预览').toBeGreaterThanOrEqual(1);

  await confirmModal.getByRole('button', { name: /取消/ }).first().click();
  await expect(confirmModal, '点击取消后确认弹窗须关闭').toBeHidden({ timeout: 5_000 });
  await page.waitForTimeout(200);
  expect(batchDeleteCalls, '确认弹窗点击取消严禁发出 batch-delete 请求').toBe(0);

  // 2) 退出再进入多选清空勾选，仅勾选 3 条（含当前打开且在跑的 sOpenRun）并确认删除
  await sidebarMultiSelectToggle(page).click();
  await sidebarMultiSelectToggle(page).click();
  await sidebar.locator('[data-cgui="session-row"]').filter({ hasText: sOpenRun.title }).first().click();
  await sidebar.locator('[data-cgui="session-row"]').filter({ hasText: sStaticA.title }).first().click();
  await sidebar.locator('[data-cgui="session-row"]').filter({ hasText: sStaticB.title }).first().click();

  await sidebar.getByRole('button', { name: /删除所选/ }).first().click();
  await expect(confirmModal).toBeVisible({ timeout: 6_000 });
  const delRes1Promise = page.waitForResponse((res) => (
    res.request().method() === 'POST' && /\/api\/sessions\/batch-delete(?:\?|$)/.test(res.url())
  ));
  await confirmModal.getByRole('button', { name: /确认删除|删除/ }).last().click();
  const delRes1 = await delRes1Promise;
  expect(delRes1.status(), '确认批量删除须返 200').toBe(200);

  await expect(sidebar.locator('[data-cgui="session-row"]').filter({ hasText: sOpenRun.title })).toHaveCount(0, { timeout: 12_000 });
  await expect(sidebar.locator('[data-cgui="session-row"]').filter({ hasText: sStaticA.title })).toHaveCount(0, { timeout: 10_000 });
  await expect(sidebar.locator('[data-cgui="session-row"]').filter({ hasText: sStaticB.title })).toHaveCount(0, { timeout: 10_000 });
  await expect(page.getByText('T12_OPEN_RUN_BODY'), '删除当前打开的在跑会话后，该窗格须重置不再停留旧会话正文').toHaveCount(0, { timeout: 10_000 });

  // 3) 部分失败（SESSION_BUSY）：启动拒退进程 sBusy，与 sPartialOk 同批勾选删除 -> 成功项移除、失败项明示原因且保留选中态
  const busyChat = await srv.startChat({ sessionId: sBusy.sid, cwd: ws.cwd, prompt: '启动 R363_SCRIPT:t12-stubborn-busy' });
  registerTeardown(page, () => busyChat.sse.close());
  expect(await waitFor(() => srv.hasCtl('t12-busy-ready.flag'), 15_000), '拒退进程 sBusy 须进入运行态').toBeTruthy();

  // 确保处于多选模式
  if (!(await sidebar.getByRole('button', { name: /删除所选/ }).first().isVisible().catch(() => false))) {
    await sidebarMultiSelectToggle(page).click();
  }
  const busyRow = sidebar.locator('[data-cgui="session-row"]').filter({ hasText: sBusy.title }).first();
  const okRow = sidebar.locator('[data-cgui="session-row"]').filter({ hasText: sPartialOk.title }).first();
  await busyRow.click();
  await okRow.click();

  await sidebar.getByRole('button', { name: /删除所选/ }).first().click();
  await expect(confirmModal).toBeVisible({ timeout: 6_000 });
  const delRes2Promise = page.waitForResponse((res) => (
    res.request().method() === 'POST' && /\/api\/sessions\/batch-delete(?:\?|$)/.test(res.url())
  ));
  await confirmModal.getByRole('button', { name: /确认删除|删除/ }).last().click();
  const delRes2 = await delRes2Promise;
  expect(delRes2.status()).toBe(200);
  const delJson2 = await delRes2.json();
  expect(delJson2?.succeeded?.some((x) => x.sessionId === sPartialOk.sid)).toBe(true);
  expect(delJson2?.failed?.some((x) => x.sessionId === sBusy.sid && x.code === 'SESSION_BUSY')).toBe(true);

  // 成功项 sPartialOk 即时移除，失败项 sBusy 保留在侧栏并明示失败原因且维持选中态便于重试
  await expect(sidebar.locator('[data-cgui="session-row"]').filter({ hasText: sPartialOk.title })).toHaveCount(0, { timeout: 10_000 });
  await expect(busyRow, 'SESSION_BUSY 失败项须保留在侧栏').toBeVisible({ timeout: 8_000 });
  expect(fs.existsSync(sBusy.file), 'SESSION_BUSY 失败项磁盘文件须保持完好').toBe(true);

  await expect(page.locator('body'), '页面须明示部分失败原因（如进程未退出/忙碌/失败提示）').toContainText(/失败|未退出|忙碌|SESSION_BUSY|重试/, { timeout: 8_000 });

  // 合法失败项 sBusy 须保留在选中集中（表现为删除所选/归档所选按钮仍可用且选中计数为 1，或该行仍处于选中态）
  await expect(sidebar.getByRole('button', { name: /删除所选/ }).first(), '部分失败后合法失败项须保留在选中集中以便直接重试').toBeEnabled({ timeout: 8_000 });
  const busyStillSelected = await busyRow.evaluate((el) => {
    const cb = el.querySelector('input[type="checkbox"], [role="checkbox"]');
    if (cb) {
      if (cb.tagName === 'INPUT') return Boolean(cb.checked);
      return cb.getAttribute('aria-checked') === 'true';
    }
    return el.getAttribute('aria-selected') === 'true' || el.getAttribute('data-selected') === 'true' || /selected|checked/i.test(el.className || '');
  });
  expect(busyStillSelected, '合法失败项 sBusy 在部分失败后须保留选中态').toBe(true);
});

test('T13 [B08] 公网受限隧道模式下 /api/auth-status 确认受限态且侧栏多选批量操作禁用', async ({ page }) => {
  ensureFrontendBuilt();
  allowExpectedConsoleError(page, /401|403|LOCAL_ONLY|TUNNEL/i);

  const srv = await startIsolatedServer({ tag: 'ui-t13-remote-sidebar', enableFakeCloudflared: true });
  registerTeardown(page, () => srv.stop());

  const ws = srv.createWorkspace('r363-t13-remote');
  const s1 = srv.seedSession(ws, { title: 'T13公网受限保护会话1' });
  const s2 = srv.seedSession(ws, { title: 'T13公网受限保护会话2' });

  const tun = await srv.startTunnelAndLogin('standard', 'r363-ui-remote', 'R363!UiRemote#2026', '203.0.113.63');
  const edge = await startTunnelEdgeProxy(srv.port, tun.hostname, { cfIp: tun.cfIp, cookie: tun.cookie });
  registerTeardown(page, () => edge.close());

  const batchWriteRequests = [];
  page.on('request', (req) => {
    if (req.method() === 'POST' && /\/api\/sessions\/batch-(archive|delete)(?:\?|$)/.test(req.url())) {
      batchWriteRequests.push(`${req.method()} ${req.url()}`);
    }
  });

  await bootApp(page, edge.baseURL, { cleanStorage: true, skipDismissApi: true });
  await ensureProjectExpanded(page, ws.name);
  await expect(page.locator('[data-cgui="session-row"]').filter({ hasText: s1.title })).toBeVisible({ timeout: 12_000 });
  await expect(page.locator('[data-cgui="session-row"]').filter({ hasText: s2.title })).toBeVisible({ timeout: 12_000 });

  // 经公开 /api/auth-status 核实当前会话处于公网受限态
  const authStatus = await page.evaluate(async () => {
    const r = await fetch('/api/auth-status');
    return r.json();
  });
  expect(authStatus?.isLocal, '公网边缘代理下 /api/auth-status 须返回非本机受限态').toBe(false);

  // 公网受限模式下侧栏多选批量入口须禁用（或隐藏不可操作，且无法触发任何批量归档/删除请求）
  const sidebar = page.locator('[data-cgui="sidebar"]').first();
  const toggleBtn = sidebarMultiSelectToggle(page);
  const toggleCount = await toggleBtn.count();
  if (toggleCount > 0 && (await toggleBtn.isVisible().catch(() => false))) {
    const isDisabled = await toggleBtn.isDisabled().catch(() => false);
    if (!isDisabled) {
      await toggleBtn.click();
      const archBtn = sidebar.getByRole('button', { name: /归档所选/ }).first();
      const delBtn = sidebar.getByRole('button', { name: /删除所选/ }).first();
      if (await archBtn.isVisible().catch(() => false)) {
        await expect(archBtn, '公网受限模式下「归档所选」必须禁用').toBeDisabled();
      }
      if (await delBtn.isVisible().catch(() => false)) {
        await expect(delBtn, '公网受限模式下「删除所选」必须禁用').toBeDisabled();
      }
    } else {
      await expect(toggleBtn, '公网受限模式下侧栏多选按钮须处于禁用态').toBeDisabled();
    }
  } else {
    // 隐藏态：亦不得出现任何可用的批量操作按钮
    await expect(sidebar.getByRole('button', { name: /归档所选|删除所选/ })).toHaveCount(0);
  }

  expect(batchWriteRequests, '公网受限模式下严禁发出批量归档或批量删除写请求').toEqual([]);
  expect(fs.existsSync(s1.file) && fs.existsSync(s2.file), '公网受限模式下会话磁盘文件必须完好无损').toBe(true);
});
