// r398-remote-tunnel-accel 黑盒 UI 验收（F 组）：首屏拆包、零 401、无刷新登录/登出、远程历史按需展开、缩略图/灯箱与 WS 轮询门控
// 覆盖：T21–T26（BH-09、BH-13、BH-14、BH-15、BH-21、BH-28、BH-32）
// 依据：.devflow/INTERFACE-r398-remote-tunnel-accel.md §6 & §8
import fs from 'node:fs';
import path from 'node:path';
import {
  ensureClientDistBuilt,
  makeNoisyPng,
  makeSafeSvg,
  newUuid,
  startIsolatedServer,
  startTunnelEdgeProxy,
  writeFileEnsure,
} from './helpers/harness.mjs';
import {
  allowExpectedConsoleError,
  bootWorkbench,
  expect,
  openSessionByTitle,
  seedClientCleanStorage,
  test,
  urlMatchesPath,
  waitImgDecoded,
} from './helpers/ui-helpers.mjs';

let srv;
let ws;

test.beforeAll(async () => {
  ensureClientDistBuilt();
  srv = await startIsolatedServer({ tag: 'r398-ui', enableFakeCloudflared: true });
  ws = srv.createWorkspace('r398-ui-ws', { exactName: true });
});

test.afterAll(async () => {
  if (srv) await srv.stop();
});

// ===========================================================================
// T21 [BH-09] 首屏按需拆包懒加载与数学公式误判防护
// ===========================================================================
test('T21 [BH-09] 首屏不加载终端/数学/设置/生图重包，$HOME/$20 不误触发数学引擎，成对公式按需渲染 .katex', async ({ page }) => {
  const loadedAssetUrls = [];
  page.on('request', (req) => {
    const u = req.url();
    if (/\/assets\/.+\.(js|css)(?:\?|$)/i.test(u)) loadedAssetUrls.push(u.toLowerCase());
  });

  const plainSess = srv.seedSession(ws, {
    title: 'T21普通文本与美元符号会话',
    turns: [
      {
        q: '输出环境变量和价格示例',
        a: 'T21_PLAIN_READY 路径在 $HOME/bin 和 $PATH 下，模板 ${foo}，价格 $20 and $30 均不是数学公式。',
      },
    ],
  });

  const mathSess = srv.seedSession(ws, {
    title: 'T21数学公式会话',
    turns: [
      {
        q: '展示质能方程与行内公式',
        a: 'T21_MATH_READY\n\n$$E = mc^2$$\n\n以及行内公式 \\(a + b\\) 与 $x + y$。',
      },
    ],
  });

  await bootWorkbench(page, srv.base);
  await openSessionByTitle(page, plainSess.title, { workspaceName: ws.name, waitText: 'T21_PLAIN_READY' });
  await page.waitForTimeout(800);

  // 首屏及纯文本会话绝不得加载重型懒加载模块
  const forbiddenInitialChunks = [/xterm/i, /katex/i, /settings-?center|settings-?modal/i, /image-?gen/i];
  for (const re of forbiddenInitialChunks) {
    const hit = loadedAssetUrls.filter((u) => re.test(u));
    expect(hit, `首屏与普通纯文本对话不应提前加载 ${re} 模块，实际命中=${JSON.stringify(hit)}`).toEqual([]);
  }
  await expect(page.locator('.katex'), '$HOME/$PATH/${foo}/$20 and $30 不得误渲染 .katex 节点').toHaveCount(0);

  // 切换至含成对公式的会话 -> 自动按需加载数学排版引擎并原地渲染 .katex
  await openSessionByTitle(page, mathSess.title, { workspaceName: ws.name, waitText: 'T21_MATH_READY' });
  await expect
    .poll(() => page.locator('.katex').count(), { timeout: 15_000, message: '成对数学公式须按需加载引擎并渲染出 >=2 个 .katex 节点' })
    .toBeGreaterThanOrEqual(2);
  expect(loadedAssetUrls.some((u) => /katex/i.test(u)), '渲染数学公式后网络记录中须按需加载 katex 资源').toBe(true);
});

// ===========================================================================
// T22 [BH-13] 远程未登录零 401 抢跑、零 WS 握手、bootstrap 503 重试错误屏与 windowRestricted 引导
// ===========================================================================
test('T22 [BH-13] 远程未登录零 401 与零 WS 握手；bootstrap 503 有限重试呈错误屏可重试；windowRestricted 展示引导', async ({ page }) => {
  allowExpectedConsoleError(page, /503|bootstrap|Service Unavailable|Failed to load resource/i);
  const tun = await srv.startTunnel({ accessProfile: 'standard', slug: 'r398-t22-anon', password: 'R398!T22Pass#2026' });
  const edge = await startTunnelEdgeProxy(srv.port, tun.hostname, { cfIp: '203.0.113.122', injectCookie: null });

  try {
    // 1) 正常未登录远程访问：仅 1 次 GET /api/bootstrap (200)，0 次 401，0 次 /ws 握手
    const statuses401 = [];
    const bootstrapReqs = [];
    const wsUrls = [];
    const onResp = (res) => {
      if (res.status() === 401) statuses401.push(`${res.request().method()} ${res.url()}`);
      if (urlMatchesPath(res.url(), '/api/bootstrap')) bootstrapReqs.push(res.status());
    };
    const onWs = (w) => { if (w.url().includes('/ws')) wsUrls.push(w.url()); };
    page.on('response', onResp);
    page.on('websocket', onWs);

    await seedClientCleanStorage(page, { clean: true });
    await page.goto(`${edge.base}/`, { waitUntil: 'domcontentloaded' });
    await expect(page.locator('input[type="password"]').first(), '未登录远程首页须呈现密码登录页').toBeVisible({ timeout: 15_000 });
    await page.waitForTimeout(800);

    expect(bootstrapReqs, '登录页呈现前须恰好发出 1 次 GET /api/bootstrap (200)').toEqual([200]);
    expect(statuses401, '未登录远程访问 HTTP 401 业务请求数必须为 0').toEqual([]);
    expect(wsUrls, '未登录远程访问不得发起 /ws 握手').toEqual([]);

    page.off('response', onResp);
    page.off('websocket', onWs);

    // 2) 拦截 GET /api/bootstrap 持续返回 503 -> 有限重试 (<=4 次) 后呈现带「重试」按钮的错误界面，恢复后点击重试进入登录页
    let boot503Count = 0;
    let block503 = true;
    await page.route((u) => urlMatchesPath(u.toString(), '/api/bootstrap'), async (route) => {
      if (block503) {
        boot503Count += 1;
        await route.fulfill({
          status: 503,
          contentType: 'application/json',
          headers: { 'cache-control': 'no-store' },
          body: JSON.stringify({ ok: false, error: 'temporary unavailable' }),
        });
        return;
      }
      await route.continue();
    });

    await page.goto(`${edge.base}/`, { waitUntil: 'domcontentloaded' });
    const retryBtn = page.getByRole('button', { name: /重试|Retry/i }).first();
    await expect(retryBtn, 'bootstrap 持续 503 后须展示含「重试」按钮的错误界面（不得永久空白）').toBeVisible({ timeout: 20_000 });
    expect(boot503Count, '自动有限重试总次数应在 2–4 次（首帧 + 最多 3 次）').toBeGreaterThanOrEqual(2);
    expect(boot503Count, '自动重试次数不得无限循环（须 <= 4）').toBeLessThanOrEqual(4);

    // 取消 503 拦截并点击重试 -> 成功呈现登录页
    block503 = false;
    await retryBtn.click();
    await expect(page.locator('input[type="password"]').first(), '点击重试恢复后须正常进入登录页').toBeVisible({ timeout: 15_000 });
    await page.unroute((u) => urlMatchesPath(u.toString(), '/api/bootstrap'));

    // 3) 模拟桌面宿主本机浏览器返回 windowRestricted: true -> 展示窗口受限引导且 0 个 401 与 0 次 /ws
    const wr401 = [];
    const wrWs = [];
    const onWrResp = (res) => { if (res.status() === 401) wr401.push(res.url()); };
    const onWrWs = (w) => { if (w.url().includes('/ws')) wrWs.push(w.url()); };
    page.on('response', onWrResp);
    page.on('websocket', onWrWs);

    await page.route((u) => urlMatchesPath(u.toString(), '/api/bootstrap'), (route) => route.fulfill({
      status: 200,
      contentType: 'application/json',
      headers: { 'cache-control': 'no-store' },
      body: JSON.stringify({
        ok: true,
        authed: false,
        windowRestricted: true,
        auth: { required: true, authed: false, isLocal: true, viaTunnel: false },
        health: { ok: true, version: '0.2.525', localBuild: false, serverEpoch: 'r398-wr-epoch' },
      }),
    }));

    await page.goto(`${edge.base}/`, { waitUntil: 'domcontentloaded' });
    await expect(
      page.locator('body'),
      'windowRestricted: true 时须展示桌面应用窗口受限引导提示',
    ).toContainText(/桌面|窗口|应用|Desktop|restricted/i, { timeout: 15_000 });
    await page.waitForTimeout(600);
    expect(wr401, 'windowRestricted 态 HTTP 401 业务请求数须为 0').toEqual([]);
    expect(wrWs, 'windowRestricted 态不得发起 /ws 握手').toEqual([]);

    page.off('response', onWrResp);
    page.off('websocket', onWrWs);
    await page.unroute((u) => urlMatchesPath(u.toString(), '/api/bootstrap'));
  } finally {
    await page.goto('about:blank', { timeout: 5_000 }).catch(() => {});
    await edge.close();
    await srv.api('POST', '/api/tunnel/stop').catch(() => {});
  }
});

// ===========================================================================
// T23 [BH-14 / BH-15] 远程登录零 reload()、跳过 5 项本机探测、登出清缓存清内存防残余
// ===========================================================================
test('T23 [BH-14/15] 远程表单登录零整页 reload()、跳过 5 项本机探测、登出清缓存清内存回登录页且再登无残余', async ({ page }) => {
  const password = 'R398!T23Login#2026';
  const tun = await srv.startTunnel({ accessProfile: 'standard', slug: 'r398-t23-login', password });
  const edge = await startTunnelEdgeProxy(srv.port, tun.hostname, { cfIp: '203.0.113.123', injectCookie: null });

  const sess = srv.seedSession(ws, {
    title: 'T23登录登出隔离会话',
    turns: [{ q: '验证数据清理', a: 'T23_REMOTE_SENSITIVE_MARKER' }],
  });

  try {
    const reqUrlsAfterLogin = [];
    const wsOpened = [];
    let mainFrameNavs = 0;
    let trackingAfterLogin = false;

    page.on('request', (req) => {
      if (trackingAfterLogin) reqUrlsAfterLogin.push(req.url());
    });
    page.on('websocket', (w) => {
      if (w.url().includes('/ws')) wsOpened.push(w.url());
    });
    page.on('framenavigated', (frame) => {
      if (frame === page.mainFrame()) mainFrameNavs += 1;
    });

    await seedClientCleanStorage(page, { clean: true });
    await page.goto(`${edge.base}/`, { waitUntil: 'domcontentloaded' });
    const pwInput = page.locator('input[type="password"]').first();
    await expect(pwInput, '须停留在远程登录页').toBeVisible({ timeout: 15_000 });

    // 打上无刷新哨兵并记录当前主 frame 导航计数
    await page.evaluate(() => { window.__r398NoReloadSentinel = 'alive-v1'; });
    const navsBeforeLogin = mainFrameNavs;
    trackingAfterLogin = true;

    const loginRespPromise = page.waitForResponse((r) => urlMatchesPath(r.url(), '/api/login') && r.request().method() === 'POST', { timeout: 15_000 });
    const bootRespPromise = page.waitForResponse((r) => urlMatchesPath(r.url(), '/api/bootstrap') && r.request().method() === 'GET', { timeout: 15_000 });

    await pwInput.fill(password);
    const submitBtn = page.locator('button[type="submit"]').first().or(page.getByRole('button', { name: /登录|Sign in|Log in/i }).first());
    await submitBtn.click();

    const [loginResp, bootResp] = await Promise.all([loginRespPromise, bootRespPromise]);
    expect(loginResp.status(), 'POST /api/login 须返 200').toBe(200);
    expect(bootResp.status(), '登录后须请求 GET /api/bootstrap (200)').toBe(200);

    await expect(page.locator('[data-cgui="project-row"]').filter({ hasText: ws.name }).first(), '登录后须原地进入主工作台并展示工作区').toBeVisible({ timeout: 15_000 });
    expect(await page.evaluate(() => window.__r398NoReloadSentinel), '登录进入工作台绝不得触发整页 reload()').toBe('alive-v1');
    expect(mainFrameNavs, '登录过程中主 frame 导航次数须为 0').toBe(navsBeforeLogin);
    await expect.poll(() => wsOpened.length, { timeout: 10_000, message: '登录成功后须建立 /ws 连接' }).toBeGreaterThanOrEqual(1);

    // 停留 >= 5 秒，确认后台未发起 5 项仅本机探测请求
    await openSessionByTitle(page, sess.title, { workspaceName: ws.name, waitText: 'T23_REMOTE_SENSITIVE_MARKER' });
    await page.waitForTimeout(5_200);

    const forbiddenLocalProbes = [
      '/api/mcp',
      '/api/version-check',
      '/api/remote-control',
      '/api/agents/builtin',
      '/api/onboarding/status',
    ];
    for (const ep of forbiddenLocalProbes) {
      const hits = reqUrlsAfterLogin.filter((u) => urlMatchesPath(u, ep));
      expect(hits, `远程已登录态绝不得发起仅本机探测请求 ${ep}，实际命中=${JSON.stringify(hits)}`).toEqual([]);
    }

    // 触发登出（优先精确匹配真实 <button> 登出控件，排除侧栏会话行 [data-cgui="session-row"]；若收在设置中心则先打开设置）
    const topbarLogoutBtn = page.locator('button[data-testid="topbar-logout-btn"]');
    const realButtonScope = page.locator('button:not([data-cgui="session-row"]):not([data-cgui="session-row"] *)');
    const exactLogoutBtn = realButtonScope.and(
      page.getByRole('button', { name: /^(退出登录|登出|Log\s*out|Sign\s*out)$/i }),
    );
    const fuzzyLogoutBtn = realButtonScope.and(
      page.getByRole('button', { name: /退出登录|登出|Log\s*out|Sign\s*out/i }),
    );
    const pickVisibleLogoutBtn = async () => {
      for (const candidate of [topbarLogoutBtn, exactLogoutBtn, fuzzyLogoutBtn]) {
        const visibleBtn = candidate.filter({ visible: true }).first();
        if (await visibleBtn.isVisible().catch(() => false)) return visibleBtn;
      }
      return null;
    };

    let logoutBtn = await pickVisibleLogoutBtn();
    if (!logoutBtn) {
      const settingsBtn = page.locator('[data-testid="quick-panel-settings"], [data-cgui="settings-btn"], button[title*="设置"]').first()
        .or(page.getByRole('button', { name: /设置|Settings/i }).first());
      if (await settingsBtn.isVisible().catch(() => false)) {
        await settingsBtn.click();
        await page.waitForTimeout(300);
      }
      logoutBtn = (await pickVisibleLogoutBtn())
        || topbarLogoutBtn.or(exactLogoutBtn).or(fuzzyLogoutBtn).filter({ visible: true }).first();
    }
    await expect(logoutBtn, '已登录远程界面须提供可点击的登出按钮').toBeVisible({ timeout: 10_000 });

    const logoutRespPromise = page.waitForResponse((r) => urlMatchesPath(r.url(), '/api/logout') && r.request().method() === 'POST', { timeout: 15_000 });
    await logoutBtn.click();
    const logoutResp = await logoutRespPromise;
    expect(logoutResp.status(), 'POST /api/logout 须返 200').toBe(200);
    const logoutAllHeaders = await logoutResp.allHeaders();
    expect(String(logoutAllHeaders['clear-site-data'] || ''), 'POST /api/logout 响应须含 Clear-Site-Data: "cache"').toMatch(/"cache"/i);

    // 登出后立即回退登录页且旧工作区/会话正文彻底清空
    await expect(page.locator('input[type="password"]').first(), '登出后须切回密码登录页').toBeVisible({ timeout: 12_000 });
    await expect(page.locator('body'), '登出后页面内存中的旧会话内容须立即清空').not.toContainText('T23_REMOTE_SENSITIVE_MARKER');
    await expect(page.locator('[data-cgui="project-row"]'), '登出后旧项目列表须清空').toHaveCount(0);

    // 重新登录验证工作台干净恢复
    await page.locator('input[type="password"]').first().fill(password);
    await page.locator('button[type="submit"]').first().or(page.getByRole('button', { name: /登录|Sign in|Log in/i }).first()).click();
    await expect(page.locator('[data-cgui="project-row"]').filter({ hasText: ws.name }).first(), '重新登录后须正常进入主工作台').toBeVisible({ timeout: 15_000 });
  } finally {
    await page.goto('about:blank', { timeout: 5_000 }).catch(() => {});
    await edge.close();
    await srv.api('POST', '/api/tunnel/stop').catch(() => {});
  }
});

// ===========================================================================
// T24 [BH-21] 远程历史 compact=1、主/子代理截断工具卡按需展开、缓存/推进更新、失败重试与本机对照
// ===========================================================================
test('T24 [BH-21] 远程历史带 compact=1、主/子代理工具卡按需拉取 tool-payload/缓存/推进更新/失败重试与本机零截断对照', async ({ page }) => {
  allowExpectedConsoleError(page, /500|tool-payload|Internal Server Error/i);
  const BASH_TAIL = 'R398_FULL_BASH_TAIL_991';
  const EDIT_TAIL = 'R398_FULL_EDIT_TAIL_992';
  const SUB_TAIL = 'R398_SUB_TAIL_993';
  const bashToolId = 'toolu_r398_ui_bash';
  const editToolId = 'toolu_r398_ui_edit';
  const subBashId = 'toolu_r398_ui_sub_bash';
  const subAgentId = `agent-${newUuid().slice(0, 8)}`;

  const editFilePath = path.join(ws.cwd, 'src', 'long-module.js');
  writeFileEnsure(editFilePath, `export const v = 1;\n${'// line\n'.repeat(250)}`);

  const sess = srv.seedSession(ws, {
    title: 'T24远程按需展开工具卡会话',
    turns: [
      {
        q: '执行超长命令、超长编辑并委派子代理',
        tools: [
          {
            id: bashToolId,
            name: 'Bash',
            input: { command: 'node run-long-report.js', description: '生成超长日志报告' },
            result: `BASH_HEAD_PREVIEW\n${'log-line-payload-'.repeat(260)}\n${BASH_TAIL}`,
          },
          {
            id: editToolId,
            name: 'Edit',
            input: {
              file_path: editFilePath,
              old_string: `// old header\n${'old-content-line;\n'.repeat(180)}`,
              new_string: `// new header\n${'new-content-line;\n'.repeat(180)}\n// ${EDIT_TAIL}`,
            },
            result: `Edited ${editFilePath}`,
          },
          {
            id: `toolu_${subAgentId}`,
            name: 'Agent',
            input: { description: 'T24远程子代理任务', prompt: '执行子代理日志采集', subagent_type: 'general' },
            result: '子代理任务完成',
          },
        ],
        a: 'T24_MAIN_TURN_READY',
      },
    ],
  });

  srv.writeSubagent(ws, sess.sid, subAgentId, {
    toolUseId: `toolu_${subAgentId}`,
    description: 'T24远程子代理任务',
    tools: [
      {
        id: subBashId,
        name: 'Bash',
        input: { command: 'echo sub-long-output', description: '子代理超长输出' },
        result: `SUB_HEAD_PREVIEW\n${'sub-log-row-'.repeat(220)}\n${SUB_TAIL}`,
      },
    ],
    finalText: 'T24_SUBAGENT_READY',
  });

  // ---- Part A: 远程公网受限模式 ----
  const tun = await srv.startTunnelAndLogin('standard', 'r398-t24-hist', 'R398!T24#2026', '203.0.113.124');
  const edge = await startTunnelEdgeProxy(srv.port, tun.hostname, { cfIp: tun.cfIp, injectCookie: tun.cookie });

  const msgUrls = [];
  const payloadReqs = [];
  let failBashPayload = true;

  const onReq = (req) => {
    const u = req.url();
    if (u.includes('/messages')) msgUrls.push(u);
    if (u.includes('/tool-payload/')) payloadReqs.push(u);
  };
  page.on('request', onReq);

  await page.route(`**/tool-payload/${bashToolId}*`, async (route) => {
    if (failBashPayload) {
      await route.fulfill({
        status: 500,
        contentType: 'application/json',
        headers: { 'cache-control': 'no-store' },
        body: JSON.stringify({ ok: false, error: 'injected failure' }),
      });
      return;
    }
    await route.continue();
  });

  try {
    await bootWorkbench(page, edge.base, { cleanStorage: true, mockVersionCheck: false });
    await openSessionByTitle(page, sess.title, { workspaceName: ws.name, waitText: 'T24_MAIN_TURN_READY' });

    // 1) 主会话远程历史请求必须携带 compact=1
    await expect
      .poll(() => msgUrls.some((u) => u.includes(sess.sid) && /[?&]compact=1(?:&|$)/.test(u)), {
        timeout: 10_000,
        message: '远程打开主会话历史必须携带 compact=1',
      })
      .toBe(true);

    // 若工具过程行默认折叠，先展开工具过程组以便看到各工具卡
    const workGroupToggle = page.locator('main button, main [role="button"]').filter({ hasText: /工具|步骤|调用|Bash|Edit|tool/i }).first();
    if (await workGroupToggle.isVisible().catch(() => false)) {
      const bashCardVisible = await page.locator('main').getByText(/run-long-report\.js|生成超长日志报告/).first().isVisible().catch(() => false);
      if (!bashCardVisible) {
        await workGroupToggle.click();
        await page.waitForTimeout(300);
      }
    }

    // 展开前 Edit 截断卡不得提前渲染完整尾部，且应含文件名/摘要提示
    await expect(page.locator('main'), '截断态展开前不应已加载 Edit 尾部全文').not.toContainText(EDIT_TAIL);
    await expect(page.locator('main'), '截断态展开前不应已加载 Bash 尾部全文').not.toContainText(BASH_TAIL);
    await expect(page.locator('main'), '输入被截断的 Edit 卡展开前应呈现文件名摘要').toContainText('long-module.js');

    // 2) 首次展开 Bash 卡遇 500 -> 保留预览并提供可点击「重试」按钮；恢复后点重试成功展示全文
    const bashCardBtn = page.locator('main button, main [role="button"]').filter({ hasText: /Bash|run-long-report\.js|生成超长日志报告/i }).first();
    await expect(bashCardBtn, '须可见 Bash 工具卡触发器').toBeVisible({ timeout: 10_000 });
    await bashCardBtn.click();

    const retryPayloadBtn = page.locator('main').getByRole('button', { name: /重试|Retry/i }).first();
    await expect(retryPayloadBtn, 'tool-payload 返 500 时须保留预览并展示可点击「重试」按钮').toBeVisible({ timeout: 10_000 });

    failBashPayload = false;
    await retryPayloadBtn.click();
    await expect(page.locator('main'), '点击重试后须原地呈现完整 Bash 输出含尾部标记').toContainText(BASH_TAIL, { timeout: 12_000 });
    const countAfterFirstLoad = payloadReqs.filter((u) => u.includes(bashToolId)).length;

    // 3) 收起再展开 Bash 卡 -> 直接复用页面内存缓存，不重发 tool-payload 请求
    await bashCardBtn.click();
    await page.waitForTimeout(200);
    await bashCardBtn.click();
    await expect(page.locator('main'), '收起再展开须保留完整内容').toContainText(BASH_TAIL, { timeout: 8_000 });
    expect(
      payloadReqs.filter((u) => u.includes(bashToolId)).length,
      '收起再展开已缓存的工具卡不得重发 tool-payload 请求',
    ).toBe(countAfterFirstLoad);

    // 4) 点击展开被截断的 Edit 卡 -> 精准命中组内 Edit 工具卡触发器（避开外层工作组折叠头），触发 1 次 tool-payload 并展示 EDIT_TAIL
    const editCardBtn = page.locator(
      'main [data-tool-card][data-tool-name="Edit"] [data-tool-card-head], main [data-tool-card][data-tool-name="Edit"] button',
    ).first();
    await expect(editCardBtn, '须可见 Edit 工具卡触发器').toBeVisible({ timeout: 10_000 });
    await editCardBtn.click();
    await expect(page.locator('main'), '点击展开 Edit 卡后须呈现完整编辑差异/全文含尾部标记').toContainText(EDIT_TAIL, { timeout: 12_000 });
    expect(payloadReqs.filter((u) => u.includes(editToolId)).length, '展开 Edit 卡须发 1 次 tool-payload').toBe(1);

    // 5) 打开子代理详情视图 -> 子代理历史带 compact=1，展开子代理工具卡发带子代理 ID 的 tool-payload
    const monitorToggle = page.getByTestId('session-monitor-toggle').first();
    if (await monitorToggle.isVisible().catch(() => false)) {
      await monitorToggle.click();
      const drawer = page.getByTestId('session-monitor-drawer').first();
      await expect(drawer).toBeVisible({ timeout: 8_000 });
      const subGroup = drawer.getByTestId('session-monitor-group-subagents').first();
      if ((await subGroup.getAttribute('aria-expanded')) !== 'true') await subGroup.click();
      const finishedToggle = drawer.getByTestId('session-monitor-subagents-finished-toggle').first();
      await finishedToggle.waitFor({ state: 'visible', timeout: 2_000 }).catch(() => {});
      if (
        (await finishedToggle.isVisible().catch(() => false))
        && (await finishedToggle.getAttribute('aria-expanded')) !== 'true'
      ) {
        await finishedToggle.click();
      }
      const detailBtn = drawer.getByRole('button', { name: '详情', exact: true }).first();
      await expect(detailBtn).toBeVisible({ timeout: 8_000 });
      await detailBtn.click();
      const subView = page.locator('[data-cgui="subagent-view"]').first();
      await expect(subView, '须进入子代理详情视图').toBeVisible({ timeout: 10_000 });
      await expect
        .poll(() => msgUrls.some((u) => u.includes(subAgentId) && /[?&]compact=1(?:&|$)/.test(u)), {
          timeout: 10_000,
          message: '远程打开子代理历史同样必须带 compact=1',
        })
        .toBe(true);

      await expect(subView, '子代理视图须渲染完成并呈现子代理正文').toContainText('T24_SUBAGENT_READY', { timeout: 10_000 });

      const subToolBtn = subView.locator(
        '[data-tool-card][data-tool-name="Bash"] [data-tool-card-head], [data-tool-card][data-tool-name="Bash"] button',
      ).first();
      if (!(await subToolBtn.isVisible().catch(() => false))) {
        const subWorkGroupHeads = subView.locator('[data-work-group-head]');
        const headCount = await subWorkGroupHeads.count();
        if (headCount > 0) {
          for (let i = 0; i < headCount; i += 1) {
            const h = subWorkGroupHeads.nth(i);
            if ((await h.getAttribute('aria-expanded')) !== 'true') {
              await h.click();
              await page.waitForTimeout(200);
            }
          }
        } else {
          const subGroupToggle = subView.locator('button, [role="button"]')
            .filter({ hasText: /工具|步骤|调用|Bash|执行|运行|命令|tool/i })
            .first();
          if (await subGroupToggle.isVisible().catch(() => false)) {
            await subGroupToggle.click();
            await page.waitForTimeout(300);
          }
        }
      }

      await expect(subToolBtn, '子代理视图展开工作组后须可见 Bash 工具卡触发器').toBeVisible({ timeout: 10_000 });
      await expect(subView, '子代理截断态展开前不应已加载完整尾部').not.toContainText(SUB_TAIL);
      await subToolBtn.click();
      await expect(subView, '展开子代理工具卡须呈现完整子代理尾部内容').toContainText(SUB_TAIL, { timeout: 12_000 });
      await expect
        .poll(
          () => payloadReqs.some((u) => u.includes(`/sessions/${subAgentId}/tool-payload/${subBashId}`)),
          { timeout: 10_000, message: '子代理展开须携带子代理实际会话 ID 请求 tool-payload' },
        )
        .toBe(true);
    }
  } finally {
    page.off('request', onReq);
    await page.unroute(`**/tool-payload/${bashToolId}*`).catch(() => {});
    await page.goto('about:blank', { timeout: 5_000 }).catch(() => {});
    await edge.close();
    await srv.api('POST', '/api/tunnel/stop').catch(() => {});
  }

  // ---- Part B: 本机直连对照 -> 不带 compact=1，零 tool-payload 请求 ----
  const localMsgUrls = [];
  const localPayloadReqs = [];
  const onLocalReq = (req) => {
    const u = req.url();
    if (u.includes('/messages')) localMsgUrls.push(u);
    if (u.includes('/tool-payload/')) localPayloadReqs.push(u);
  };
  page.on('request', onLocalReq);
  try {
    await bootWorkbench(page, srv.base, { cleanStorage: true });
    await openSessionByTitle(page, sess.title, { workspaceName: ws.name, waitText: 'T24_MAIN_TURN_READY' });
    await page.waitForTimeout(500);
    expect(localMsgUrls.some((u) => u.includes(sess.sid)), '本机应拉取会话历史').toBe(true);
    expect(localMsgUrls.some((u) => /[?&]compact=1(?:&|$)/.test(u)), '本机直连打开历史绝不得携带 compact=1').toBe(false);
    expect(localPayloadReqs, '本机直连零截断不应触发 tool-payload 请求').toEqual([]);
  } finally {
    page.off('request', onLocalReq);
  }
});

// ===========================================================================
// T25 [BH-28] 远程位图气泡请求 thumb=1&w=640、SVG 不带 thumb=1、灯箱加载原图与原图下载
// ===========================================================================
test('T25 [BH-28] 远程位图气泡请求 thumb=1&w=640、SVG 直通无 thumb、灯箱加载原图且下载字节与原图一致', async ({ page }) => {
  const bigPng = makeNoisyPng(1600, 1200, { alpha: false, seed: 0x252525 });
  const safeSvg = Buffer.from(makeSafeSvg('T25_REMOTE_SVG'), 'utf8');
  const pngPath = writeFileEnsure(path.join(ws.cwd, 't25-remote-big.png'), bigPng);
  const svgPath = writeFileEnsure(path.join(ws.cwd, 't25-remote-vec.svg'), safeSvg);

  const sess = srv.seedSession(ws, {
    title: 'T25远程缩略图与灯箱原图会话',
    turns: [
      {
        q: '交付大图 PNG 与矢量 SVG',
        tools: [
          { id: 'toolu_t25_png', name: 'Write', input: { file_path: pngPath, content: '(png)' }, result: `Wrote ${pngPath}` },
          { id: 'toolu_t25_svg', name: 'Write', input: { file_path: svgPath, content: '(svg)' }, result: `Wrote ${svgPath}` },
        ],
        a: 'T25_MEDIA_READY',
      },
    ],
  });

  const tun = await srv.startTunnelAndLogin('standard', 'r398-t25-thumb', 'R398!T25#2026', '203.0.113.125');
  const edge = await startTunnelEdgeProxy(srv.port, tun.hostname, { cfIp: tun.cfIp, injectCookie: tun.cookie });

  const mediaReqs = [];
  const mediaResps = [];
  const onReq = (req) => {
    if (req.url().includes('/api/files/inline-media')) mediaReqs.push(req.url());
  };
  const onResp = (res) => {
    if (res.url().includes('/api/files/inline-media')) {
      mediaResps.push({ url: res.url(), status: res.status() });
    }
  };
  page.on('request', onReq);
  page.on('response', onResp);

  const findGalleryCardByFileName = (galleryScope, fileName) => {
    const esc = fileName.replace(/["\\]/g, '\\$&');
    const cardScope = galleryScope.getByTestId('inline-media-image');
    return cardScope.filter({
      has: page.locator(
        `img[alt*="${esc}"], img[title*="${esc}"], img[aria-label*="${esc}"], img[src*="${esc}"], `
        + `[data-testid="inline-media-open-file"][title*="${esc}"], [data-testid="inline-media-open-file"][aria-label*="${esc}"]`,
      ),
    })
      .or(galleryScope.locator(
        `[data-testid="inline-media-image"][data-media-name*="${esc}"], `
        + `[data-testid="inline-media-image"][title*="${esc}"], `
        + `[data-testid="inline-media-image"][aria-label*="${esc}"]`,
      ))
      .or(cardScope.filter({ hasText: fileName }))
      .first();
  };

  try {
    await bootWorkbench(page, edge.base, { cleanStorage: true, mockVersionCheck: false });
    await openSessionByTitle(page, sess.title, { workspaceName: ws.name, waitText: 'T25_MEDIA_READY' });

    const gallery = page.getByTestId('chat-inline-media-gallery').first();
    await expect(gallery, '远程对话须渲染内联媒体画廊').toBeVisible({ timeout: 12_000 });
    const cards = gallery.getByTestId('inline-media-image');
    await expect(cards, '画廊应渲染 PNG 与 SVG 共 2 张图').toHaveCount(2, { timeout: 12_000 });
    await waitImgDecoded(cards.nth(0).locator('img').first(), 'T25画廊图1');
    await waitImgDecoded(cards.nth(1).locator('img').first(), 'T25画廊图2');

    // 检查气泡层发出的请求 URL：PNG 携带 thumb=1&w=640，SVG 不带 thumb=1
    const pngReqs = mediaReqs.filter((u) => decodeURIComponent(u).includes('t25-remote-big.png'));
    const svgReqs = mediaReqs.filter((u) => decodeURIComponent(u).includes('t25-remote-vec.svg'));
    expect(pngReqs.length, '须发出 PNG 气泡请求').toBeGreaterThanOrEqual(1);
    expect(
      pngReqs.some((u) => /[?&]thumb=1(?:&|$)/.test(u) && /[?&]w=640(?:&|$)/.test(u)),
      `远程位图气泡请求须包含 thumb=1&w=640，实际=${JSON.stringify(pngReqs)}`,
    ).toBe(true);
    expect(svgReqs.length, '须发出 SVG 气泡请求').toBeGreaterThanOrEqual(1);
    expect(
      svgReqs.some((u) => /[?&](thumb|w)=/.test(u)),
      `SVG 气泡请求绝不得携带 thumb 或 w 参数，实际=${JSON.stringify(svgReqs)}`,
    ).toBe(false);

    // 点击 PNG 卡片打开全屏灯箱 -> 兼容 blob: 渲染与灯箱渐进原图切换，等待主原图解码 (naturalWidth === 1600)
    const pngCard = findGalleryCardByFileName(gallery, 't25-remote-big.png');
    await expect(pngCard, '画廊须按可见语义定位到 t25-remote-big.png 卡片').toBeVisible({ timeout: 8_000 });
    const beforeLightboxReqCount = mediaReqs.length;
    const beforeLightboxRespCount = mediaResps.length;
    await pngCard.locator('img').first().click();

    const dialog = page.locator('[role="dialog"][aria-modal="true"]').first();
    await expect(dialog, '点击图片须打开全屏灯箱').toBeVisible({ timeout: 8_000 });

    // 等待灯箱内非缩略图占位层的可见主原图完成解码（兼容单 <img> 渐进替换与双层占位+原图 DOM）
    let fullImgInfo = null;
    await expect.poll(async () => {
      fullImgInfo = await dialog.evaluate((root) => {
        for (const img of root.querySelectorAll('img')) {
          const style = window.getComputedStyle(img);
          if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) continue;
          const rect = img.getBoundingClientRect();
          if (rect.width <= 0 || rect.height <= 0) continue;
          if (img.complete && img.naturalWidth === 1600) {
            return {
              src: img.getAttribute('src') || '',
              naturalWidth: img.naturalWidth,
              naturalHeight: img.naturalHeight,
            };
          }
        }
        return null;
      });
      return fullImgInfo;
    }, {
      timeout: 15_000,
      message: '灯箱须加载并解码可见主原图 (naturalWidth === 1600)',
    }).not.toBeNull();

    expect(fullImgInfo.naturalWidth, '灯箱解码后的主原图宽度须等于原始 1600 px').toBe(1600);
    expect(fullImgInfo.naturalHeight, '灯箱解码后的主原图高度须等于原始 1200 px').toBe(1200);
    expect(
      /[?&](thumb|w)=/.test(fullImgInfo.src),
      `灯箱主原图 src 不得包含 thumb/w 参数，实际=${fullImgInfo.src}`,
    ).toBe(false);

    await expect.poll(() => mediaReqs
      .slice(beforeLightboxReqCount)
      .some((u) => decodeURIComponent(u).includes('t25-remote-big.png') && !/[?&](thumb|w)=/.test(u)), {
      timeout: 10_000,
      message: '打开灯箱须发出不含 thumb/w 的原图网络请求',
    }).toBe(true);
    await expect.poll(() => mediaResps
      .slice(beforeLightboxRespCount)
      .some((r) => decodeURIComponent(r.url).includes('t25-remote-big.png')
        && !/[?&](thumb|w)=/.test(r.url)
        && (r.status === 200 || r.status === 304)), {
      timeout: 10_000,
      message: '打开灯箱发出的无 thumb/w 原图网络请求须成功返回 200/304',
    }).toBe(true);

    // 下载原图：字节与原始 PNG 逐字节一致
    const dlBtn = dialog.locator('[data-testid="lightbox-download-btn"]').first();
    await expect(dlBtn).toBeVisible({ timeout: 6_000 });
    const [download] = await Promise.all([
      page.waitForEvent('download', { timeout: 10_000 }),
      dlBtn.click(),
    ]);
    const dlPath = await download.path();
    expect(dlPath).toBeTruthy();
    expect(fs.readFileSync(dlPath).equals(bigPng), '灯箱下载文件必须与原始未降采样 PNG 逐字节一致').toBe(true);

    await page.keyboard.press('Escape');
  } finally {
    page.off('request', onReq);
    page.off('response', onResp);
    await page.goto('about:blank', { timeout: 5_000 }).catch(() => {});
    await edge.close();
    await srv.api('POST', '/api/tunnel/stop').catch(() => {});
  }
});

// ===========================================================================
// T26 [BH-32] 主 /ws 健康 60s 停用 25s 权限轮询、8s pong 超时快检、断线 25s 恢复与重连立即同步
// ===========================================================================
test('T26 [BH-32] 主 /ws 健康 60s 零 permissions/pending 轮询、8s pong 超时快检、断线 25s 恢复与重连补同步', async ({ page }) => {
  test.setTimeout(150_000);
  allowExpectedConsoleError(page, /WebSocket|503|ERR_CONNECTION|failed/i);

  const tun = await srv.startTunnelAndLogin('standard', 'r398-t26-ws', 'R398!T26#2026', '203.0.113.126');
  const pingTimes = [];
  const wsControl = {
    dropPong: false,
    rejectWs: false,
    onClientPing: (t) => pingTimes.push(t),
  };
  const edge = await startTunnelEdgeProxy(srv.port, tun.hostname, {
    cfIp: tun.cfIp,
    injectCookie: tun.cookie,
    wsControl,
  });

  const pendingReqTimes = [];
  let wsConnectCount = 0;
  const onReq = (req) => {
    if (urlMatchesPath(req.url(), '/api/permissions/pending')) pendingReqTimes.push(Date.now());
  };
  const onWs = (w) => {
    if (w.url().includes('/ws')) wsConnectCount += 1;
  };
  page.on('request', onReq);
  page.on('websocket', onWs);

  try {
    await bootWorkbench(page, edge.base, { cleanStorage: true, mockVersionCheck: false });
    await expect.poll(() => wsConnectCount, { timeout: 10_000, message: '首屏须建立主 /ws 连接' }).toBeGreaterThanOrEqual(1);
    // 等待首屏初始引导稳定（排除首屏初始化阶段可能触发的请求）
    await page.waitForTimeout(2_000);

    // 1) 主 /ws 健康维持 60 秒 -> 期间 GET /api/permissions/pending 请求数必须为 0
    const healthyStartCount = pendingReqTimes.length;
    await page.waitForTimeout(60_500);
    expect(
      pendingReqTimes.length - healthyStartCount,
      '主 /ws 健康连接 60 秒内严禁触发每 25 秒一次的 GET /api/permissions/pending 轮询',
    ).toBe(0);

    // 2) 静默丢弃服务端 pong 超过 8 秒 -> 在发出 ping 后 8–12 秒内立即触发 1 次兜底拉取
    const beforeDropCount = pendingReqTimes.length;
    const pingBaseline = pingTimes.length;
    wsControl.dropPong = true;

    // 等待客户端发出一次应用层 ping，再观测 8 秒快检兜底
    await expect
      .poll(() => pingTimes.length, { timeout: 35_000, message: '客户端须发出应用层心跳 ping' })
      .toBeGreaterThan(pingBaseline);
    const tPing = pingTimes[pingTimes.length - 1];

    await expect
      .poll(() => pendingReqTimes.length, { timeout: 13_000, message: '丢弃 pong 超过 8 秒后客户端须立即触发 permissions/pending 兜底' })
      .toBeGreaterThan(beforeDropCount);
    const firstFallbackAt = pendingReqTimes[beforeDropCount];
    expect(firstFallbackAt - tPing, '兜底拉取须在 ping 发出约 8 秒后触发（不早于 7s，不晚于 13s）').toBeGreaterThanOrEqual(7_000);

    // 3) 彻底断开 WS 并拒绝重连持续 30 秒 -> 25 秒兜底轮询恢复触发至少 1 次
    wsControl.rejectWs = true;
    edge.dropActiveWs();
    await page.waitForTimeout(1_500);
    const afterDisconnectCount = pendingReqTimes.length;
    await page.waitForTimeout(28_000);
    expect(
      pendingReqTimes.length - afterDisconnectCount,
      '彻底断线约 30 秒内 25 秒兜底轮询必须恢复触发至少 1 次 GET /api/permissions/pending',
    ).toBeGreaterThanOrEqual(1);

    // 4) 恢复 WS 重连 open -> 立即同步 1 次 GET /api/permissions/pending
    const beforeReconnectCount = pendingReqTimes.length;
    const wsBeforeReconnect = wsConnectCount;
    wsControl.dropPong = false;
    wsControl.rejectWs = false;

    await expect
      .poll(() => wsConnectCount, { timeout: 15_000, message: '放开代理后客户端须自动重连主 /ws' })
      .toBeGreaterThan(wsBeforeReconnect);
    await expect
      .poll(() => pendingReqTimes.length, { timeout: 8_000, message: '/ws 重连 open 后须立即同步 1 次 GET /api/permissions/pending' })
      .toBeGreaterThan(beforeReconnectCount);
  } finally {
    page.off('request', onReq);
    page.off('websocket', onWs);
    await page.goto('about:blank', { timeout: 5_000 }).catch(() => {});
    await edge.close();
    await srv.api('POST', '/api/tunnel/stop').catch(() => {});
  }
});
