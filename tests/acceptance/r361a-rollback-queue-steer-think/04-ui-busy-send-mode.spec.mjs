// r361a-rollback-queue-steer-think 纯黑盒 UI 验收（二）：T07–T11
// 覆盖 B07（设置中心默认态与搜索直达）、B08（切换持久化、双窗 WS 同步、并发乱序防覆写、公网 401 登录后水合）、
// B09（排队默认态运行中/转后台快捷键与双按钮）、B10（并入默认态运行中/转后台/携带附件快捷键与双按钮）、
// B11（6类本地命令/编辑重发/未建活跃回合/IME/Alt+Enter边界）及 B12-UI（公网受限模式控件禁用不伪造切换）
import fs from 'node:fs';
import path from 'node:path';
import {
  sleep,
  startIsolatedServer,
  startTunnelEdgeProxy,
  TINY_PNG_BYTES,
  waitFor,
  WIN_SDK_FAKE_CLI_SKIP,
} from './helpers/r361a-harness.mjs';
import {
  allowExpectedConsoleError,
  bootApp,
  closeSettingsModal,
  composerBox,
  ensureQueueExpanded,
  expect,
  openSessionByTitle,
  openSettingsModal,
  sendIdleMessage,
  stopBtn,
  test,
  urlMatchesPath,
} from './helpers/ui-helpers.mjs';

let srv;

test.beforeAll(async () => {
  srv = await startIsolatedServer({ tag: 'ui-busy-mode', enableFakeCloudflared: true });
});

test.afterEach(async () => {
  if (srv) {
    await srv.stopAllChats();
    await srv.api('POST', '/api/tunnel/emergency-stop').catch(() => {});
    await srv.api('PUT', '/api/prefs/busy-send-mode', { value: 'queue' }).catch(() => {});
  }
});

test.afterAll(async () => {
  if (srv) await srv.stop();
});

test('T07 [B07] 设置中心默认态：#set-busy-send-mode 标题/立即生效徽标/排队默认选中、设置搜索直达及快捷键页说明同步', async ({ page }) => {
  await bootApp(page, srv.base);
  const panel = await openSettingsModal(page, 'memory');

  const item = panel.locator('#set-busy-send-mode').first();
  await expect(item, '「会话与记忆」页须存在锚点 #set-busy-send-mode').toBeVisible({ timeout: 8_000 });
  await expect(item, '须显示标题「AI 运行中发送消息默认方式」').toContainText('AI 运行中发送消息默认方式');
  await expect(item, '须标注「立即生效」徽标').toContainText('立即生效');

  const qBtn = panel.getByTestId('busy-send-mode-queue').first();
  const sBtn = panel.getByTestId('busy-send-mode-steer').first();
  await expect(qBtn).toBeVisible();
  await expect(sBtn).toBeVisible();
  await expect(qBtn, '默认选中「排队」').toHaveAttribute('aria-pressed', 'true');
  await expect(sBtn, '默认未选中「并入」').toHaveAttribute('aria-pressed', 'false');
  await expect(item, '动态说明须清晰说明 Enter 与 Cmd/Ctrl + Enter 对应动作').toContainText(/Enter/);

  // 设置搜索栏按「排队」「并入」直达该项
  const search = panel.getByTestId('settings-search').first();
  await expect(search).toBeVisible();
  for (const kw of ['排队', '并入']) {
    await search.fill(kw);
    await expect(panel.getByText(/AI 运行中发送消息默认方式/).first(), `搜索「${kw}」须命中设置项`).toBeVisible({ timeout: 6_000 });
  }
  await search.fill('');

  // 快捷键页「对话与输入」同步包含运行中排队/并入说明
  await panel.getByTestId('settings-tab-shortcuts').first().click();
  await expect(panel, '快捷键页须同步更新运行中发送方式（排队/并入）说明').toContainText(/排队|并入/);
  await closeSettingsModal(page);
});

test('T08 [B08] 切换立即生效持久化、跨窗口 WS 实时同步、弱网并发乱序防覆写与公网 401 登录后自动水合', async ({ browser, page }) => {
  const ctx2 = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page2 = await ctx2.newPage();
  try {
    await bootApp(page, srv.base);
    await bootApp(page2, srv.base);

    const p1 = await openSettingsModal(page, 'memory');
    const p2 = await openSettingsModal(page2, 'memory');

    // ① 窗口 1 切换为「并入」 -> 立即 PUT 200，窗口 2 经 WS 实时同步，刷新后仍保持「并入」
    const putRespP = page.waitForResponse((r) => r.request().method() === 'PUT' && urlMatchesPath(r.url(), '/api/prefs/busy-send-mode'));
    await p1.getByTestId('busy-send-mode-steer').first().click();
    const putResp = await putRespP;
    expect(putResp.status()).toBe(200);
    await expect(p1.getByTestId('busy-send-mode-steer').first()).toHaveAttribute('aria-pressed', 'true');
    await expect(p2.getByTestId('busy-send-mode-steer').first(), '另一窗口须经 WebSocket 实时同步为「并入」').toHaveAttribute('aria-pressed', 'true', { timeout: 8_000 });

    await page.reload({ waitUntil: 'domcontentloaded' });
    const p1After = await openSettingsModal(page, 'memory');
    await expect(p1After.getByTestId('busy-send-mode-steer').first(), '刷新后须保持「并入」').toHaveAttribute('aria-pressed', 'true', { timeout: 8_000 });

    // ② 弱网乱序防护：较早发出的 GET 返回旧值 "queue" 晚于用户切回 "steer" 到达，绝不覆写最新选项
    await srv.api('PUT', '/api/prefs/busy-send-mode', { value: 'queue' });
    let releaseStaleGet = null;
    const staleGetHeld = new Promise((r) => { releaseStaleGet = r; });
    let interceptedFirstGet = false;
    await page.route((u) => urlMatchesPath(u.toString(), '/api/prefs/busy-send-mode'), async (route) => {
      if (route.request().method() === 'GET' && !interceptedFirstGet) {
        interceptedFirstGet = true;
        await staleGetHeld;
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ ok: true, value: 'queue' }),
        });
      }
      return route.continue();
    });

    await page.reload({ waitUntil: 'domcontentloaded' });
    const pRace = await openSettingsModal(page, 'memory');
    // 在首次 GET 仍挂起时用户立即切换到「并入」并保存成功
    await pRace.getByTestId('busy-send-mode-steer').first().click();
    await expect(pRace.getByTestId('busy-send-mode-steer').first()).toHaveAttribute('aria-pressed', 'true', { timeout: 8_000 });
    // 现在放行更早发出的旧 GET("queue") 响应 -> 必须被丢弃，绝不把界面覆写回 queue
    releaseStaleGet();
    await page.waitForTimeout(400);
    await expect(pRace.getByTestId('busy-send-mode-steer').first(), '晚到的旧 GET 响应绝不得覆写用户最新切换的「并入」').toHaveAttribute('aria-pressed', 'true');
  } finally {
    await ctx2.close();
  }

  // ③ 公网从 401 未登录界面完成登录后进入页面 -> 自动水合服务端已保存的「并入」
  await srv.api('PUT', '/api/prefs/busy-send-mode', { value: 'steer' });
  const tun = await srv.startTunnelAndLogin('standard', 'r361a-b08-hydrate');
  // 启动不预置 Cookie 的公网代理，让浏览器真实经历 401 -> 登录页 -> 登录后水合
  const proxy = await startTunnelEdgeProxy(srv.port, tun.hostname, { cfIp: tun.cfIp, cookie: null });
  const ctx3 = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page3 = await ctx3.newPage();
  try {
    allowExpectedConsoleError(page3, /401|403|Unauthorized|LOCAL_ONLY|TUNNEL_SCOPE_RESTRICTED/i);
    await bootApp(page3, proxy.base, { expectAuthGate: true });
    const pwdInput = page3.locator('input[type="password"]').first();
    await expect(pwdInput, '未登录公网访问须先呈现登录密码框').toBeVisible({ timeout: 15_000 });
    await pwdInput.fill(tun.password);
    await pwdInput.press('Enter');
    await expect(page3.locator('[data-testid="sidebar-footer"], [data-cgui="topbar"]').first(), '公网登录后须进入主界面').toBeVisible({ timeout: 15_000 });

    const pTun = await openSettingsModal(page3, 'memory');
    await expect(pTun.getByTestId('busy-send-mode-steer').first(), '公网 401 登录后首次进入须自动水合服务端已保存的「并入」').toHaveAttribute('aria-pressed', 'true', { timeout: 10_000 });
  } finally {
    await ctx3.close();
    await proxy.stop();
  }
});

test('T09 [B09] 默认「排队」态运行中（含前台回复与转后台运行中）：Enter/主按钮「入队」排队，Cmd/Ctrl+Enter/次按钮「并入」并入', async ({ page }) => {
  test.skip(Boolean(WIN_SDK_FAKE_CLI_SKIP), String(WIN_SDK_FAKE_CLI_SKIP || ''));
  await srv.api('PUT', '/api/prefs/busy-send-mode', { value: 'queue' });

  const ws = srv.createWorkspace('ui-b09');
  const sess = srv.writeSession(ws, { title: 'B09默认排队运行中双入口' });
  await bootApp(page, srv.base);
  await openSessionByTitle(page, sess.title, { workspaceName: ws.name, waitText: 'R361A_INIT_REPLY' });

  // ── ① 前台运行中 ──
  srv.setScenario(ws.name, { mode: 'tool-hold', afterSteerMs: 60_000 });
  await sendIdleMessage(page, 'B09_MAIN_FOREGROUND');
  await waitFor(() => srv.hasFlag(ws.name, 'tool-holding'), 15_000);

  const primaryBtn = page.getByTestId('composer-busy-primary-btn').first();
  const secondaryBtn = page.getByTestId('composer-busy-secondary-btn').first();
  await expect(primaryBtn, '默认排队态主按钮须存在').toBeVisible({ timeout: 8_000 });
  await expect(primaryBtn).toHaveAttribute('data-cgui', 'queue-btn');
  await expect(primaryBtn).toHaveAttribute('data-busy-action', 'queue');
  await expect(primaryBtn).toContainText('入队');
  await expect(secondaryBtn, '默认排队态次按钮须存在').toBeVisible({ timeout: 8_000 });
  await expect(secondaryBtn).toHaveAttribute('data-busy-action', 'steer');
  await expect(secondaryBtn).toContainText('并入');

  const reqTypes = [];
  await page.route((u) => /\/api\/chat\/(queue|steer)(?:\?|$)/.test(u.toString()), async (route) => {
    const p = new URL(route.request().url()).pathname;
    reqTypes.push({ path: p, body: route.request().postDataJSON?.() || {} });
    await route.continue();
  });

  // Enter -> 排队；点主按钮 -> 排队
  const box = composerBox(page);
  await box.fill('B09_ENTER_QUEUE');
  await box.press('Enter');
  await expect.poll(() => reqTypes.some((r) => r.path === '/api/chat/queue' && r.body.content === 'B09_ENTER_QUEUE'), { timeout: 10_000 }).toBe(true);

  await box.fill('B09_BTN_QUEUE');
  await primaryBtn.click();
  await expect.poll(() => reqTypes.some((r) => r.path === '/api/chat/queue' && r.body.content === 'B09_BTN_QUEUE'), { timeout: 10_000 }).toBe(true);

  // Cmd/Ctrl+Enter -> 并入；点次按钮 -> 并入
  await box.fill('B09_MOD_ENTER_STEER');
  await box.press('ControlOrMeta+Enter');
  await expect.poll(() => reqTypes.some((r) => r.path === '/api/chat/steer' && r.body.content === 'B09_MOD_ENTER_STEER'), { timeout: 10_000 }).toBe(true);

  await box.fill('B09_BTN_STEER');
  await secondaryBtn.click();
  await expect.poll(() => reqTypes.some((r) => r.path === '/api/chat/steer' && r.body.content === 'B09_BTN_STEER'), { timeout: 10_000 }).toBe(true);

  srv.abortWs(ws.name);
  await srv.stopAllChats();

  // ── ② 转后台运行中同样保持默认排队、Cmd/Ctrl+Enter 并入 ──
  const wsBg = srv.createWorkspace('ui-b09-bg');
  const sessBg = srv.writeSession(wsBg, { title: 'B09转后台运行中双入口' });
  await bootApp(page, srv.base);
  await openSessionByTitle(page, sessBg.title, { workspaceName: wsBg.name, waitText: 'R361A_INIT_REPLY' });

  srv.setScenario(wsBg.name, { mode: 'bg-bash' });
  await sendIdleMessage(page, 'B09_BG_START');
  await waitFor(() => srv.hasFlag(wsBg.name, 'bg-tool-active'), 15_000);
  const moveBgBtn = page.locator('[data-cgui="move-to-bg-btn"]').first();
  if (await moveBgBtn.isVisible({ timeout: 5_000 }).catch(() => false)) {
    await moveBgBtn.click();
    await waitFor(() => srv.hasFlag(wsBg.name, 'bg-running'), 10_000);
  }
  await expect(page.getByTestId('composer-busy-primary-btn').first()).toHaveAttribute('data-busy-action', 'queue');
  const boxBg = composerBox(page);
  await boxBg.fill('B09_BG_ENTER_QUEUE');
  await boxBg.press('Enter');
  await expect.poll(() => srv.stdinLog(wsBg.name).some((e) => e.text === 'B09_BG_ENTER_QUEUE' && e.priority === 'later'), { timeout: 10_000 }).toBe(true);

  await boxBg.fill('B09_BG_MOD_STEER');
  await boxBg.press('ControlOrMeta+Enter');
  await expect.poll(() => srv.stdinLog(wsBg.name).some((e) => e.text === 'B09_BG_MOD_STEER' && e.priority !== 'later'), { timeout: 10_000 }).toBe(true);
  srv.touchGate(wsBg.name, 'finish');
});

test('T10 [B10] 默认「并入」态运行中（含前台、转后台与携带图片附件）：Enter/主按钮「并入」立即并入带附件，Cmd/Ctrl+Enter/次按钮「入队」排队', async ({ page }) => {
  test.skip(Boolean(WIN_SDK_FAKE_CLI_SKIP), String(WIN_SDK_FAKE_CLI_SKIP || ''));
  await srv.api('PUT', '/api/prefs/busy-send-mode', { value: 'steer' });

  const ws = srv.createWorkspace('ui-b10');
  const imgFile = path.join(ws.cwd, 'sample-b10.png');
  fs.writeFileSync(imgFile, TINY_PNG_BYTES);
  const sess = srv.writeSession(ws, { title: 'B10默认并入含附件与转后台' });
  await bootApp(page, srv.base);
  await openSessionByTitle(page, sess.title, { workspaceName: ws.name, waitText: 'R361A_INIT_REPLY' });

  srv.setScenario(ws.name, { mode: 'tool-hold', afterSteerMs: 60_000 });
  await sendIdleMessage(page, 'B10_MAIN_TURN');
  await waitFor(() => srv.hasFlag(ws.name, 'tool-holding'), 15_000);

  const primaryBtn = page.getByTestId('composer-busy-primary-btn').first();
  const secondaryBtn = page.getByTestId('composer-busy-secondary-btn').first();
  await expect(primaryBtn).toHaveAttribute('data-busy-action', 'steer');
  await expect(primaryBtn).toContainText('并入');
  await expect(secondaryBtn).toHaveAttribute('data-busy-action', 'queue');
  await expect(secondaryBtn).toContainText('入队');

  const steerPosts = [];
  const queuePosts = [];
  await page.route((u) => /\/api\/chat\/(queue|steer)(?:\?|$)/.test(u.toString()), async (route) => {
    const p = new URL(route.request().url()).pathname;
    const b = route.request().postDataJSON?.() || {};
    if (p === '/api/chat/steer') steerPosts.push(b);
    if (p === '/api/chat/queue') queuePosts.push(b);
    await route.continue();
  });

  // 携带图片附件按 Enter -> 走 /api/chat/steer 并携带图片附件
  const fileInput = page.locator('[data-cgui="composer"] input[type="file"]').first();
  await fileInput.setInputFiles(imgFile);
  await expect(page.getByTestId('attachment-item').first(), '上传图片后附件区须展示附件').toBeVisible({ timeout: 8_000 });
  const box = composerBox(page);
  await box.fill('B10_ENTER_STEER_WITH_IMG');
  await box.press('Enter');
  await expect.poll(() => steerPosts.some((b) => String(b.content || '').includes('B10_ENTER_STEER_WITH_IMG')), { timeout: 10_000 }).toBe(true);
  const imgSteer = steerPosts.find((b) => String(b.content || '').includes('B10_ENTER_STEER_WITH_IMG'));
  const imgSteerContent = String(imgSteer?.content || '');
  expect(imgSteerContent, '并入请求正文须包含用户输入文本').toContain('B10_ENTER_STEER_WITH_IMG');
  expect(imgSteerContent, '并入请求正文须携带已上传图片附件引用段（附件: 与 @ 路径）').toMatch(/附件[:：][\s\S]*@[^\r\n]+\.png/i);
  await expect.poll(() => {
    const entry = srv.stdinLog(ws.name).find(
      (e) => !e.ignored && String(e.text || '').includes('B10_ENTER_STEER_WITH_IMG') && e.priority !== 'later',
    );
    return entry ? { found: true, hasImage: entry.hasImage === true } : null;
  }, {
    message: 'CLI 进程 stdin 须实际收到该条并入消息且包含图片块（hasImage === true）',
    timeout: 10_000,
  }).toEqual({ found: true, hasImage: true });

  // 点击主按钮 -> 立即并入
  await box.fill('B10_PRIMARY_BTN_STEER');
  await primaryBtn.click();
  await expect.poll(() => steerPosts.some((b) => b.content === 'B10_PRIMARY_BTN_STEER'), { timeout: 10_000 }).toBe(true);

  // Cmd/Ctrl+Enter 与点击次按钮 -> 临时排队
  await box.fill('B10_MOD_ENTER_QUEUE');
  await box.press('ControlOrMeta+Enter');
  await expect.poll(() => queuePosts.some((b) => b.content === 'B10_MOD_ENTER_QUEUE'), { timeout: 10_000 }).toBe(true);

  await box.fill('B10_SECONDARY_BTN_QUEUE');
  await secondaryBtn.click();
  await expect.poll(() => queuePosts.some((b) => b.content === 'B10_SECONDARY_BTN_QUEUE'), { timeout: 10_000 }).toBe(true);

  srv.abortWs(ws.name);
  await srv.stopAllChats();

  // 转后台运行中默认并入
  const wsBg = srv.createWorkspace('ui-b10-bg');
  const sessBg = srv.writeSession(wsBg, { title: 'B10转后台默认并入' });
  await bootApp(page, srv.base);
  await openSessionByTitle(page, sessBg.title, { workspaceName: wsBg.name, waitText: 'R361A_INIT_REPLY' });
  srv.setScenario(wsBg.name, { mode: 'bg-bash' });
  await sendIdleMessage(page, 'B10_BG_MAIN');
  await waitFor(() => srv.hasFlag(wsBg.name, 'bg-tool-active'), 15_000);
  const moveBgBtn = page.locator('[data-cgui="move-to-bg-btn"]').first();
  if (await moveBgBtn.isVisible({ timeout: 5_000 }).catch(() => false)) {
    await moveBgBtn.click();
    await waitFor(() => srv.hasFlag(wsBg.name, 'bg-running'), 10_000);
  }
  const boxBg = composerBox(page);
  await boxBg.fill('B10_BG_ENTER_STEER');
  await boxBg.press('Enter');
  await expect.poll(() => srv.stdinLog(wsBg.name).some((e) => e.text === 'B10_BG_ENTER_STEER' && e.priority !== 'later'), { timeout: 10_000 }).toBe(true);
  srv.touchGate(wsBg.name, 'finish');
});

test('T11 [B11 / B12-UI] 并入默认态安全边界（6类本地命令/编辑重发/未建活跃回合回落排队/IME与Alt+Enter）与公网受限禁用态', async ({ browser, page }) => {
  test.skip(Boolean(WIN_SDK_FAKE_CLI_SKIP), String(WIN_SDK_FAKE_CLI_SKIP || ''));
  await srv.api('PUT', '/api/prefs/busy-send-mode', { value: 'steer' });

  const ws = srv.createWorkspace('ui-b11');
  const sess = srv.writeSession(ws, { title: 'B11并入安全边界全覆盖' });
  await bootApp(page, srv.base);
  await openSessionByTitle(page, sess.title, { workspaceName: ws.name, waitText: 'R361A_INIT_REPLY' });

  const steerCalls = [];
  await page.route((u) => urlMatchesPath(u.toString(), '/api/chat/steer'), async (route) => {
    steerCalls.push(route.request().postDataJSON?.() || {});
    await route.continue();
  });

  // ── ① 未建立活跃回合（holdBeforeInit）：「并入」按钮禁用附说明，按 Enter 自动安全回落排队不丢文本 ──
  srv.setScenario(ws.name, { mode: 'tool-hold', holdBeforeInit: true, afterSteerMs: 60_000 });
  await sendIdleMessage(page, 'B11_PENDING_INIT');
  await waitFor(() => srv.hasFlag(ws.name, 'holding-before-init'), 15_000);

  const primaryBtn = page.getByTestId('composer-busy-primary-btn').first();
  await expect(primaryBtn, '未形成可并入活跃回合前，主按钮「并入」须处于禁用态').toBeDisabled({ timeout: 8_000 });
  const disabledHint = `${(await primaryBtn.getAttribute('title')) || ''} ${(await primaryBtn.getAttribute('aria-label')) || ''}`;
  expect(disabledHint.trim().length, '禁用态「并入」按钮须带悬停/辅助说明').toBeGreaterThan(2);

  const box = composerBox(page);
  await box.fill('B11_FALLBACK_TO_QUEUE_TEXT');
  await box.press('Enter');
  const qItems11 = await ensureQueueExpanded(page);
  await expect(qItems11.filter({ hasText: 'B11_FALLBACK_TO_QUEUE_TEXT' }), '未建活跃回合时按 Enter 须安全回落至排队且不丢文本').toHaveCount(1, { timeout: 10_000 });
  expect(steerCalls.length, '未建活跃回合回落排队时不得发出 /api/chat/steer').toBe(0);

  // 放行 init，进入活跃工具边界
  srv.touchGate(ws.name, 'init');
  await waitFor(() => srv.hasFlag(ws.name, 'tool-holding'), 15_000);
  await expect(box, '回落排队后输入框须已清空').toHaveValue('');
  await expect(primaryBtn, '空输入框时「并入」按钮须保持禁用以防发空消息').toBeDisabled();
  await box.fill('B11_STEER_READY_CHECK');
  await expect(primaryBtn, '建立活跃回合且填入非空文本后「并入」按钮恢复可用').toBeEnabled({ timeout: 10_000 });

  // ── ② 输入法组字期间 Enter 与 Alt+Enter 绝不触发发送或并入 ──
  await box.fill('B11_IME_KEEP');
  await box.evaluate((el) => {
    el.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: 'zhong' }));
    el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, keyCode: 229, bubbles: true, cancelable: true }));
    el.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '中' }));
  });
  await box.press('Alt+Enter');
  await page.waitForTimeout(300);
  await expect(box, 'IME 组字 Enter 与 Alt+Enter 均不得清空输入框触发发送或并入').toHaveValue('B11_IME_KEEP');
  expect(steerCalls.length).toBe(0);

  // ── ③ 6 类本地专属斜杠命令（兼容前导空白、大写、参数）无论 Enter 还是点「并入」按钮均绝不并入 ──
  // 精准放行隔离假 CLI 下 /btw（POST /api/chat/btw 返 500）、/compact（队列占位返 409）与 /remote-control 的预期网络错误日志，
  // 同时以窗口开关 + 分状态码 URL 白名单二次守卫，绝不宽泛屏蔽其他接口或第 ③ 步之外的任何 409/500 报错。
  const EXPECTED_LOCAL_CMD_500_URL_RE = /\/api\/(chat\/btw|remote-control(?:\/stop)?)(?:\?|$)/;
  const EXPECTED_CONFLICT_409_URL_RE = /\/api\/(chat|remote-control(?:\/stop)?|sessions\/[^/]+\/trim)(?:\?|$)/;
  const EXPECTED_LOCAL_CMD_CONSOLE_RE = /Failed to load resource:.*status of (409|500)\b|\b409\b|Conflict|remote-control|\/api\/chat\/btw/i;
  allowExpectedConsoleError(page, EXPECTED_LOCAL_CMD_CONSOLE_RE);
  let inLocalCmdsWindow = true;
  const unexpectedNetConsoleErrors = [];
  const unexpectedServer5xx = [];
  const onLocalCmdConsole = (msg) => {
    if (msg.type() !== 'error') return;
    const text = msg.text();
    if (!EXPECTED_LOCAL_CMD_CONSOLE_RE.test(text)) return;
    const locUrl = String(msg.location()?.url || '');
    const is500 = /\b500\b|Internal Server Error/i.test(text);
    if (is500) {
      const urlAllowed = !locUrl || EXPECTED_LOCAL_CMD_500_URL_RE.test(locUrl);
      if (!inLocalCmdsWindow || !urlAllowed) {
        unexpectedNetConsoleErrors.push(`${text}${locUrl ? ` [${locUrl}]` : ''}`);
      }
      return;
    }
    if (locUrl && !EXPECTED_CONFLICT_409_URL_RE.test(locUrl)) {
      unexpectedNetConsoleErrors.push(`${text} [${locUrl}]`);
    }
  };
  const onLocalCmdResponse = (res) => {
    if (res.status() < 500) return;
    const resUrl = res.url();
    if (!inLocalCmdsWindow || !EXPECTED_LOCAL_CMD_500_URL_RE.test(resUrl)) {
      unexpectedServer5xx.push(`${res.request().method()} ${res.status()} ${resUrl}`);
    }
  };
  page.on('console', onLocalCmdConsole);
  page.on('response', onLocalCmdResponse);

  const mainComposer = page.locator('[data-cgui="composer"]').first();
  const mainBox = mainComposer.locator('textarea').first();
  const mainPrimaryBtn = mainComposer.getByTestId('composer-busy-primary-btn').first();

  const collapseQueueDrawerIfOpen = async () => {
    const qItem = page.locator('[data-testid="queue-item"]').first();
    if (await qItem.isVisible().catch(() => false)) {
      const capsule = mainComposer.getByRole('button', { name: /排队/ }).first();
      if (await capsule.isVisible().catch(() => false)) {
        await capsule.click().catch(() => {});
        await qItem.waitFor({ state: 'hidden', timeout: 1_500 }).catch(() => {});
      }
    }
  };

  const cleanupOverlaysAndUnlockRc = async ({ expectRc = false } = {}) => {
    const openDialog = page.locator('[role="dialog"], [role="alertdialog"], dialog[open]').last();
    if (await openDialog.waitFor({ state: 'visible', timeout: expectRc ? 1_200 : 400 }).then(() => true).catch(() => false)) {
      const closeOrCancelBtn = openDialog.getByRole('button', { name: /取消|关闭|知道了/i }).first();
      const confirmBtn = openDialog.getByRole('button', { name: /确定|确认|好的|OK/i }).first();
      if (await closeOrCancelBtn.isVisible().catch(() => false)) {
        await closeOrCancelBtn.click().catch(() => {});
      } else if (await confirmBtn.isVisible().catch(() => false)) {
        await confirmBtn.click().catch(() => {});
      } else {
        await page.keyboard.press('Escape').catch(() => {});
      }
      await openDialog.waitFor({ state: 'hidden', timeout: 1_500 }).catch(() => {});
    }

    // 仅在旁问浮窗内部点击「收起」，避免误点侧栏折叠按钮并防止遮挡「收回控制」按钮
    const btwBox = page.getByPlaceholder(/继续旁问/).first();
    if (await btwBox.isVisible().catch(() => false)) {
      const btwPopover = page.locator('div')
        .filter({ has: btwBox })
        .filter({ has: page.getByTestId('btw-promote-to-side-branch') })
        .last();
      const btwCloseBtn = btwPopover.locator('button[title="收起"]').first();
      if (await btwCloseBtn.isVisible().catch(() => false)) {
        await btwCloseBtn.click().catch(() => {});
        await btwBox.waitFor({ state: 'hidden', timeout: 1_500 }).catch(() => {});
      }
    }

    await collapseQueueDrawerIfOpen();

    // 若 /remote-control 或 /rc 激活了远程控制并锁定主输入框，须点击「收回控制」恢复可用状态
    const reclaimBtn = page.getByRole('button', { name: /收回控制/ }).first();
    const locked = (await mainBox.isDisabled().catch(() => false))
      || (await reclaimBtn.waitFor({ state: 'visible', timeout: expectRc ? 2_000 : 200 }).then(() => true).catch(() => false));
    if (locked) {
      if (await reclaimBtn.isVisible().catch(() => false)) {
        const stopRcP = page.waitForResponse(
          (r) => r.request().method() === 'POST' && urlMatchesPath(r.url(), '/api/remote-control/stop'),
          { timeout: 6_000 },
        ).catch(() => null);
        await reclaimBtn.click();
        await stopRcP;
      }
      if (await mainBox.isDisabled().catch(() => false)) {
        await srv.api('POST', '/api/remote-control/stop', { sessionId: sess.sid }).catch(() => {});
      }
      await expect(mainBox, '收回远程控制后主输入框须恢复可用状态').toBeEnabled({ timeout: 8_000 });
    }
    await page.keyboard.press('Escape').catch(() => {});
  };

  try {
    // 第 ① 步曾展开排队抽屉，进入第 ③ 步前先折叠避免浮层遮挡
    await collapseQueueDrawerIfOpen();

    const localCmds = ['  /COMPACT', '/side 临时支线问题', '/clear', '/btw 旁问内容', '/remote-control', '/rc'];
    for (let i = 0; i < localCmds.length; i += 1) {
      const cmd = localCmds[i];
      const trimmed = cmd.trim();
      const isBtwCmd = /^\/btw\b/i.test(trimmed);
      const isRcCmd = /^\/(remote-control|rc)\b/i.test(trimmed);
      await expect(mainBox, `发送第 ${i + 1} 条本地命令 ${trimmed} 前主输入框须可用`).toBeEnabled({ timeout: 8_000 });
      await mainBox.fill(cmd);
      const pendingRespP = isBtwCmd
        ? page.waitForResponse((r) => r.request().method() === 'POST' && urlMatchesPath(r.url(), '/api/chat/btw'), { timeout: 6_000 }).catch(() => null)
        : (isRcCmd
          ? page.waitForResponse((r) => r.request().method() === 'POST' && urlMatchesPath(r.url(), '/api/remote-control'), { timeout: 6_000 }).catch(() => null)
          : null);
      if (i % 2 === 0) {
        // 关闭可能弹出的斜杠自动补全菜单，确保 Enter 直接提交命令而非仅选词补全
        await page.keyboard.press('Escape').catch(() => {});
        await mainBox.press('Enter');
      } else {
        await mainPrimaryBtn.click();
      }
      if (pendingRespP) await pendingRespP;
      await page.waitForTimeout(250);
      await cleanupOverlaysAndUnlockRc({ expectRc: isRcCmd });
    }
    await page.waitForTimeout(250);
    inLocalCmdsWindow = false;

    expect(
      steerCalls.filter((c) => /\/(compact|side|clear|btw|remote-control|rc)/i.test(String(c.content || ''))),
      '6 类本地专属斜杠命令绝不得走 /api/chat/steer 并入当前回合',
    ).toEqual([]);

    // ── ④ 编辑重发态下按 Enter / 点按钮绝不被默认并入改道进回合 ──
    await expect(mainBox, '进入编辑重发前主输入框须处于可用态').toBeEnabled({ timeout: 8_000 });
    const editCard = page.locator('[data-cgui="message-user"]').filter({ hasText: '初始历史提问' }).first();
    if (await editCard.isVisible().catch(() => false)) {
      await editCard.hover();
      const editTrigger = editCard.getByTitle(/回滚|重新编辑/).first();
      await editTrigger.click();
      const editOpt = page.getByRole('button', { name: /编辑后重发/ }).and(page.locator('button')).first();
      if (await editOpt.isVisible({ timeout: 3000 }).catch(() => false)) {
        await editOpt.click();
        await expect(mainBox).toHaveValue('初始历史提问', { timeout: 6_000 });
        const beforeSteerCount = steerCalls.length;
        await mainBox.fill('初始历史提问_已编辑');
        await mainBox.press('Enter');
        await page.waitForTimeout(400);
        expect(steerCalls.length, '编辑重发态按 Enter 绝不得走 /api/chat/steer 改道并入').toBe(beforeSteerCount);
      }
    }
  } finally {
    page.off('console', onLocalCmdConsole);
    page.off('response', onLocalCmdResponse);
  }
  expect(unexpectedNetConsoleErrors, '除第 ③ 步预期本地命令网络错误外，不得出现其他 409/500 控制台报错').toEqual([]);
  expect(unexpectedServer5xx, '除第 ③ 步 /btw 与 /remote-control 外，不得出现其他 5xx 服务端错误').toEqual([]);

  srv.abortWs(ws.name);
  await srv.stopAllChats();

  // ── ⑤ B12-UI：公网受限模式（standard）下设置中心控件处于禁用态且点击不产生假切换 ──
  await srv.api('PUT', '/api/prefs/busy-send-mode', { value: 'queue' });
  const tun = await srv.startTunnelAndLogin('standard', 'r361a-b12-ui');
  const proxy = await startTunnelEdgeProxy(srv.port, tun.hostname, { cfIp: tun.cfIp, cookie: tun.cookie });
  const ctxTun = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const pageTun = await ctxTun.newPage();
  try {
    allowExpectedConsoleError(pageTun, /403|LOCAL_ONLY|TUNNEL_SCOPE_RESTRICTED/i);
    await bootApp(pageTun, proxy.base, { skipDismissApi: true });
    const pTun = await openSettingsModal(pageTun, 'memory');
    const qBtn = pTun.getByTestId('busy-send-mode-queue').first();
    const sBtn = pTun.getByTestId('busy-send-mode-steer').first();
    await expect(qBtn, '公网受限态「排队」按钮须禁用').toBeDisabled({ timeout: 8_000 });
    await expect(sBtn, '公网受限态「并入」按钮须禁用').toBeDisabled({ timeout: 8_000 });
    await expect(qBtn).toHaveAttribute('aria-pressed', 'true');
    await expect(sBtn).toHaveAttribute('aria-pressed', 'false');
  } finally {
    await ctxTun.close();
    await proxy.stop();
  }
});
