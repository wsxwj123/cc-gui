// r355-ui-split-and-preview-polish 纯黑盒 UI 验收（二）：T05–T07（覆盖 R355-08..R355-14）
// 5) 内联图片「引用到输入框」：内存回退图 (uploadFiles) 与工作区图 (path) 均可真实挂入输入框（R355-08）
// 6) 分屏打开新会话默认均分（R355-09）+ 关同工作区空闲窗格零误弹授权（R355-11）+ 子智能体分屏一键彻底关闭（R355-10）
// 7) 时间线思考默认单行折叠可点展收（R355-12）+ 向上浮层阴影不被硬裁切出灰直角（R355-13）+ 后台任务点击整行展开详情与日志（R355-14）
import fs from 'node:fs';
import path from 'node:path';
import {
  startIsolatedServer,
  makeSolidPng,
  waitFor,
  WIN_SDK_FAKE_CLI_SKIP,
} from './helpers/harness.mjs';
import {
  test,
  expect,
  allowExpectedConsoleError,
  bootApp,
  openSessionByTitle,
  ensureProjectExpanded,
  measureBox,
  stopAllActiveChats,
} from './helpers/ui-helpers.mjs';

let srv;
let ws;

test.beforeAll(async () => {
  srv = await startIsolatedServer({ tag: 'r355-part2' });
  ws = srv.createWorkspace('r355-p2', { initGit: true });

  // 在工作区内准备一张真实合法 PNG（供 T05 工作区图路径验证）
  fs.mkdirSync(path.join(ws.cwd, 'assets'), { recursive: true });
  fs.writeFileSync(path.join(ws.cwd, 'assets', 'ws-card.png'), makeSolidPng(96, 64, [0x10, 0xb9, 0x81, 255]));
});

test.afterEach(async () => {
  if (srv) await stopAllActiveChats(srv.base);
});

test.afterAll(async () => {
  if (srv) await srv.stop();
});

test('T05 [R355-08] 内存回退内联图片与工作区内联图片点击「引用到输入框」均可真实挂入输入框', async ({ page }) => {
  // 内存回退图指向工作区外不可直读或不存在路径，后端 inline-media 返回 403/404 后前端优雅回退到 Read 内存 base64 预览
  allowExpectedConsoleError(page, /403|404|Forbidden|inline-media/i);
  const pngBase64 = makeSolidPng(80, 60, [0xef, 0x44, 0x44, 255]).toString('base64');
  const wsPngPath = path.join(ws.cwd, 'assets', 'ws-card.png');

  // 构造两类内联图片（对齐 r361b 交付优先分层契约，分两轮确保纯 Read 内存回退图直接呈现在画廊中）：
  // 1) 第 1 轮：无交付图，Read 返回内存 base64 图片（走 fallbackSrc -> path='' -> uploadFiles 分支）
  // 2) 第 2 轮：Markdown 引用工作区内磁盘图片（走 path -> draftContextChips 分支）
  const sess = srv.seedSession(ws, {
    title: 'T05内联图片引用到输入框',
    turns: [
      {
        q: '第 1 轮：读取外部内存预览图',
        tools: [
          {
            id: 'toolu_r355_read_mem_img',
            name: 'Read',
            input: { file_path: path.join(srv.home, 'private', 'r355-nonexistent-mem-img', 'anime_masthead.png') },
            result: [
              {
                type: 'image',
                source: {
                  type: 'base64',
                  media_type: 'image/png',
                  data: pngBase64,
                },
              },
            ],
          },
        ],
        a: '第 1 轮已读取内存回退图。',
      },
      {
        q: '第 2 轮：展示工作区磁盘图片',
        a: `图片已生成，磁盘副本位于 ![工作区图](${wsPngPath.replace(/\\/g, '/')})。`,
      },
    ],
  });

  await bootApp(page, srv.base, { cleanStorage: true });
  await openSessionByTitle(page, sess.title, { workspaceName: ws.name, waitText: '图片已生成' });

  // 等待两个内联图片「引用到输入框」按钮均出现且可用
  const quoteBtns = page.getByTestId('inline-media-quote-btn');
  await expect(quoteBtns.first(), '内联图片卡片须显示「引用到输入框」按钮').toBeVisible({ timeout: 12_000 });
  await expect.poll(async () => quoteBtns.count(), { timeout: 10_000, message: '须同时渲染内存回退图与工作区图的引用按钮' }).toBeGreaterThanOrEqual(2);

  // 定位带有 anime_masthead.png 的内存回退图卡片并点击「引用到输入框」
  const animeCard = page.locator('div, span').filter({ hasText: 'anime_masthead.png' }).filter({ has: page.getByTestId('inline-media-quote-btn') }).last();
  await expect(animeCard, '须渲染内存回退图卡片 anime_masthead.png').toBeVisible({ timeout: 10_000 });
  const memQuoteBtn = animeCard.getByTestId('inline-media-quote-btn').first();
  await expect(memQuoteBtn, '内存回退图「引用到输入框」按钮须可点击').toBeEnabled({ timeout: 8_000 });
  await memQuoteBtn.click();

  // 核心断言（R355-08）：点击内存回退图引用后，输入框上方附件区真实挂出 [data-testid="attachment-item"]
  const attItems = page.getByTestId('attachment-item');
  await expect(attItems.first(), '点击内存回退图「引用到输入框」后输入框须真实挂出图片附件卡片').toBeVisible({ timeout: 10_000 });
  await expect(attItems.first(), '挂出的附件卡片应携带图片文件名').toContainText(/anime_masthead/i);

  // 再点击工作区内联图（ws-card.png 所属卡片）的「引用到输入框」，直接断言上下文引用芯片挂载并含文件名
  const wsCard = page.locator('div, span').filter({ hasText: 'ws-card.png' }).filter({ has: page.getByTestId('inline-media-quote-btn') }).last();
  await expect(wsCard, '须渲染工作区图卡片 ws-card.png').toBeVisible({ timeout: 10_000 });
  const wsQuoteBtn = wsCard.getByTestId('inline-media-quote-btn').first();
  await expect(wsQuoteBtn, '工作区图「引用到输入框」按钮须可见且可用').toBeEnabled({ timeout: 8_000 });
  await wsQuoteBtn.click();
  const ctxChip = page.getByTestId('composer-context-chip').filter({ hasText: /ws-card\.png/i }).first();
  await expect(ctxChip, '点击工作区图「引用到输入框」后输入框须挂载含 ws-card.png 的上下文引用芯片').toBeVisible({ timeout: 8_000 });
});

test('T06 [R355-09 / R355-10 / R355-11] 分屏打开默认均分、关同工作区空闲分屏零误弹授权、子智能体分屏一键彻底关闭', async ({ page }) => {
  test.skip(Boolean(WIN_SDK_FAKE_CLI_SKIP), String(WIN_SDK_FAKE_CLI_SKIP || ''));

  const sBusy = srv.seedSession(ws, {
    title: 'T06运行中主会话',
    turns: [{ q: '初始化运行会话', a: 'T06_BUSY_READY' }],
  });
  const sIdle = srv.seedSession(ws, {
    title: 'T06同工作区空闲会话',
    turns: [{ q: '初始化空闲会话', a: 'T06_IDLE_READY' }],
  });
  const sSub = srv.seedSession(ws, {
    title: 'T06含子智能体母会话',
    turns: [{ q: '派发调研子代理', a: 'T06_SUB_PARENT_READY' }],
  });

  // 为 sSub 写入一个真实历史子代理 transcript + meta，使会话监控「子智能体」列出真实条目
  const subDir = path.join(ws.pDir, sSub.sid, 'subagents');
  fs.mkdirSync(subDir, { recursive: true });
  const subTs = new Date(Date.now() - 20_000).toISOString();
  fs.writeFileSync(
    path.join(subDir, 'agent-r355sub1.jsonl'),
    [
      JSON.stringify({
        type: 'user',
        uuid: 'u-sub-1',
        sessionId: 'agent-r355sub1',
        cwd: ws.cwd,
        timestamp: subTs,
        message: { role: 'user', content: 'R355 子代理任务：检查组件样式' },
      }),
      JSON.stringify({
        type: 'assistant',
        uuid: 'a-sub-1',
        parentUuid: 'u-sub-1',
        sessionId: 'agent-r355sub1',
        cwd: ws.cwd,
        timestamp: subTs,
        message: {
          id: 'msg_sub_1',
          type: 'message',
          role: 'assistant',
          model: 'claude-sonnet-4-6',
          stop_reason: 'end_turn',
          content: [{ type: 'text', text: 'R355_SUBAGENT_RESULT_OK' }],
          usage: { input_tokens: 300, output_tokens: 80, cache_read_input_tokens: 0 },
        },
      }),
    ].join('\n') + '\n',
    'utf8',
  );
  fs.writeFileSync(
    path.join(subDir, 'agent-r355sub1.meta.json'),
    JSON.stringify({
      toolUseId: 'toolu_r355_sub1',
      agentType: 'research',
      description: 'R355样式调研子代理',
    }),
    'utf8',
  );

  // 预置长任务脚本：保持 sBusy 处于运行态直到释放
  srv.writeScript('t06-busy', [
    { touchFile: 't06-busy-started.flag' },
    { waitFile: 't06-busy-release.flag', timeoutMs: 25_000 },
    { say: 'T06_BUSY_DONE' },
  ]);

  // 预置极端偏斜的 2 分屏历史权重 [0.2, 0.8]，验证 R355-09 扩屏打开时默认均分而非继承偏斜权重
  await bootApp(page, srv.base, {
    cleanStorage: true,
    initStorage: {
      'cgui-layout-dims-v1': JSON.stringify({ paneWeights: { '2': [0.2, 0.8] } }),
      'cgui-pane-weights': JSON.stringify({ '2': [0.4, 1.6] }),
    },
  });

  await openSessionByTitle(page, sBusy.title, { workspaceName: ws.name, waitText: 'T06_BUSY_READY' });

  // 1) R355-09：从侧栏悬停 sIdle → 点「更多」→「分屏打开」→ 2 分屏宽度须均分
  await ensureProjectExpanded(page, ws.name);
  const idleRow = page.locator('[data-cgui="session-row"]').filter({ hasText: sIdle.title }).first();
  await expect(idleRow).toBeVisible({ timeout: 10_000 });
  await idleRow.hover();
  const moreBtn = idleRow.locator('[data-cgui="session-actions"] button').last();
  await expect(moreBtn).toBeVisible({ timeout: 6_000 });
  await moreBtn.click();
  const splitOpt = page.getByRole('button', { name: '分屏打开', exact: true }).first()
    .or(page.getByText('分屏打开', { exact: true }).first());
  await expect(splitOpt, '会话菜单须提供「分屏打开」选项').toBeVisible({ timeout: 6_000 });
  await splitOpt.click();

  const panes = page.getByTestId('pane');
  await expect(panes, '分屏打开后窗格数须变为 2').toHaveCount(2, { timeout: 10_000 });
  await page.waitForTimeout(250);

  const b0 = await measureBox(panes.nth(0), '分屏 #1');
  const b1 = await measureBox(panes.nth(1), '分屏 #2');
  expect(
    Math.abs(b0.width - b1.width),
    `分屏打开新会话默认须均分（实测 #1=${b0.width.toFixed(1)}px, #2=${b1.width.toFixed(1)}px）`,
  ).toBeLessThanOrEqual(24);

  // 2) R355-11：让 #1 (sBusy) 处于真实运行态，点击 #2 (sIdle 空闲) 的「关闭此窗格」→ 直接关掉，绝不弹授权警告弹窗
  const pane0Input = panes.nth(0).locator('[data-cgui="composer-input"], [data-cgui="composer"] textarea').first();
  await pane0Input.click();
  await pane0Input.fill('运行长任务 R355_SCRIPT:t06-busy');
  await pane0Input.press('Enter');
  expect(await waitFor(() => srv.hasCtl('t06-busy-started.flag'), 15_000), '假 CLI 须进入运行态').toBeTruthy();

  const closePane2Btn = panes.nth(1).locator('button[aria-label="关闭此窗格"]').first();
  await expect(closePane2Btn, '#2 窗格头须显示「关闭此窗格」按钮').toBeVisible({ timeout: 8_000 });
  await closePane2Btn.click();
  await page.waitForTimeout(250);

  await expect(page.locator('[data-cgui-confirm]'), '关闭同工作区空闲分屏绝不得误弹授权警告确认框').toHaveCount(0);
  await expect(panes, '关闭空闲 #2 窗格后须直接回到单屏').toHaveCount(1, { timeout: 6_000 });

  // 释放 #1 运行中任务
  srv.touchCtl('t06-busy-release.flag');
  await expect(page.getByText('T06_BUSY_DONE').first()).toBeVisible({ timeout: 15_000 });

  // 3) R355-10：打开带子智能体的 sSub → 会话监控点子智能体「分屏」→ 点子智能体关闭钮须一次性关掉整个分屏
  await openSessionByTitle(page, sSub.title, { workspaceName: ws.name, waitText: 'T06_SUB_PARENT_READY' });
  await page.getByTestId('session-monitor-toggle').first().click();
  const drawer = page.getByTestId('session-monitor-drawer').first();
  await expect(drawer).toBeVisible({ timeout: 8_000 });
  const subGroup = drawer.getByTestId('session-monitor-group-subagents').first();
  if ((await subGroup.getAttribute('aria-expanded')) !== 'true') await subGroup.click();

  const openSplitSubBtn = drawer.getByTestId('monitor-subagent-open-split').first();
  await expect(openSplitSubBtn, '子智能体条目须提供「分屏」按钮').toBeVisible({ timeout: 8_000 });
  await openSplitSubBtn.click();

  await expect(panes, '点击子智能体「分屏」后须变为 2 分屏').toHaveCount(2, { timeout: 10_000 });
  const subView = panes.nth(1).locator('[data-cgui="subagent-view"]').first();
  await expect(subView, '#2 分屏须渲染子智能体视图').toBeVisible({ timeout: 10_000 });

  // 同样检查均分
  const sb0 = await measureBox(panes.nth(0), '子智能体分屏 #1');
  const sb1 = await measureBox(panes.nth(1), '子智能体分屏 #2');
  expect(
    Math.abs(sb0.width - sb1.width),
    `子智能体分屏打开后同样须均分（实测 #1=${sb0.width.toFixed(1)}px, #2=${sb1.width.toFixed(1)}px）`,
  ).toBeLessThanOrEqual(24);

  // 点击子智能体关闭钮（×）→ 一次性关闭整个分屏，paneCount 直接回到 1，绝不遗留底层母会话
  const subCloseBtn = panes.nth(1).getByTestId('subagent-close-btn').first();
  await expect(subCloseBtn, '子智能体分屏须展示关闭按钮').toBeVisible({ timeout: 8_000 });
  await subCloseBtn.click();

  await expect(page.locator('[data-cgui-confirm]'), '关闭专开子智能体分屏不得误弹确认框').toHaveCount(0);
  await expect(panes, '关闭专开子智能体分屏须一次性彻底关掉该分屏，窗格数直接回到 1').toHaveCount(1, { timeout: 8_000 });

  // 对照：单屏下点「详情」进入子智能体视图，点关闭仍回到母会话
  const monitorToggle = page.getByTestId('session-monitor-toggle').first();
  if (!(await drawer.isVisible().catch(() => false))) {
    await monitorToggle.click();
    await expect(drawer).toBeVisible({ timeout: 8_000 });
  }
  const detailBtn = drawer.getByRole('button', { name: '详情', exact: true }).first();
  await expect(detailBtn, '子智能体条目须提供「详情」按钮').toBeVisible({ timeout: 6_000 });
  await detailBtn.click();
  await expect(page.locator('[data-cgui="subagent-view"]').first()).toBeVisible({ timeout: 10_000 });
  const singleCloseBtn = page.getByTestId('subagent-close-btn').first();
  await expect(singleCloseBtn).toBeVisible({ timeout: 8_000 });
  await singleCloseBtn.click();
  await expect(page.locator('[data-cgui="subagent-view"]')).toHaveCount(0, { timeout: 8_000 });
  await expect(page.getByText('T06_SUB_PARENT_READY').first(), '单屏退出子智能体「详情」须返回母会话').toBeVisible({ timeout: 8_000 });
});

test('T07 [R355-12 / R355-13 / R355-14] 时间线思考默认单行折叠、向上浮层阴影不被硬裁出灰角、后台任务点击整行展开详情与日志', async ({ page }) => {
  test.skip(Boolean(WIN_SDK_FAKE_CLI_SKIP), String(WIN_SDK_FAKE_CLI_SKIP || ''));

  const longThinking = Array.from({ length: 16 }, (_, idx) => (
    `第 ${idx + 1} 行思考步骤：分析当前布局与滚动裁剪问题，确认需要精简呈现并允许点击整行展开完整过程。`
  )).join('\n');

  const sess = srv.seedSession(ws, {
    title: 'T07思考单行与抽屉圆角与后台任务展开',
    turns: [
      {
        q: '请执行多步思考并分析',
        thinking: longThinking,
        tools: [
          {
            id: 'toolu_r355_read_1',
            name: 'Read',
            input: { file_path: path.join(ws.cwd, 'README.md') },
            result: '# r355-p2\nInitial readme',
          },
        ],
        a: 'T07_THINKING_READY',
      },
    ],
  });

  // 准备后台任务脚本：1 条无 output_file 的任务 + 1 条带真实 output_file 日志文件的运行中任务
  const uidNum = typeof process.getuid === 'function' ? process.getuid() : 0;
  const logFile = path.join(srv.runDir, 'tmp', `claude-${uidNum}`, ws.hash, sess.sid, 'tasks', 'bg_r355_withlog.output');
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  fs.writeFileSync(logFile, 'R355_BG_LOG_LINE_42\nR355_BG_LOG_SECOND_LINE\n', 'utf8');

  srv.writeScript('t07-bgtasks', [
    {
      systemEvent: {
        subtype: 'task_started',
        task_id: 'bg_r355_nolog',
        description: 'R355无日志路径后台命令',
        task_type: 'local_bash',
        command: 'echo R355_FULL_CMD_NO_LOG_PATH_TOKEN',
      },
    },
    {
      systemEvent: {
        subtype: 'task_started',
        task_id: 'bg_r355_withlog',
        description: 'R355带日志路径后台命令',
        task_type: 'local_bash',
        command: 'tail -f build.log',
        output_file: logFile,
      },
    },
    { touchFile: 't07-bg-ready.flag' },
    { waitFile: 't07-bg-release.flag', timeoutMs: 25_000 },
    { say: 'T07_BG_TURN_DONE' },
  ]);

  await bootApp(page, srv.base, { cleanStorage: true });
  await openSessionByTitle(page, sess.title, { workspaceName: ws.name, waitText: 'T07_THINKING_READY' });

  // 1) R355-12：展开时间线工作组 -> 思考块默认严格单行截断 -> 点击整行文本展开全部 -> 再点收起回单行
  const wgHead = page.locator('[data-work-group-head]').first();
  await expect(wgHead, '须渲染折叠工作组头').toBeVisible({ timeout: 10_000 });
  await wgHead.click();

  const thinkingEl = page.locator('.thinking-block').first();
  await expect(thinkingEl, '展开工作组后须渲染 .thinking-block').toBeVisible({ timeout: 8_000 });
  const collapsedMetrics = await thinkingEl.evaluate((el) => {
    const cs = getComputedStyle(el);
    const lh = parseFloat(cs.lineHeight) || (parseFloat(cs.fontSize) * 1.65) || 24;
    return { height: el.getBoundingClientRect().height, lineHeight: lh, clamp: cs.webkitLineClamp || cs.lineClamp };
  });
  expect(
    collapsedMetrics.height,
    `时间线内思考块默认须单行折叠（实测高度 ${collapsedMetrics.height.toFixed(1)}px，行高 ${collapsedMetrics.lineHeight.toFixed(1)}px）`,
  ).toBeLessThanOrEqual(collapsedMetrics.lineHeight * 1.75);

  // 点击思考块本身（无需找小按钮）即可展开全部
  await thinkingEl.click();
  await page.waitForTimeout(120);
  const expandedHeight = await thinkingEl.evaluate((el) => el.getBoundingClientRect().height);
  expect(
    expandedHeight,
    `点击思考块后须展开完整内容（折叠 ${collapsedMetrics.height.toFixed(1)}px -> 展开 ${expandedHeight.toFixed(1)}px）`,
  ).toBeGreaterThan(collapsedMetrics.height * 3);

  // 强制断言「收起」按钮可见并点击恢复单行
  const collapseBtn = page.getByRole('button', { name: '收起', exact: true }).first();
  await expect(collapseBtn, '展开思考块后须显示「收起」按钮').toBeVisible({ timeout: 6_000 });
  await collapseBtn.click();
  await page.waitForTimeout(120);
  const reCollapsedHeight = await thinkingEl.evaluate((el) => el.getBoundingClientRect().height);
  expect(reCollapsedHeight, '再次收起后须恢复单行高度').toBeLessThanOrEqual(collapsedMetrics.lineHeight * 1.75);

  // 2) R355-13：打开「当前会话监控」抽屉，校验向上浮层栈留出透明阴影缓冲区不硬裁卡片阴影圆角
  const input = page.locator('[data-cgui="composer-input"], [data-cgui="composer"] textarea').first();
  await input.fill('启动后台任务展开测试 R355_SCRIPT:t07-bgtasks');
  await input.press('Enter');
  expect(await waitFor(() => srv.hasCtl('t07-bg-ready.flag'), 15_000), '假 CLI 须推送两条后台任务').toBeTruthy();

  await page.getByTestId('session-monitor-toggle').first().click();
  const drawer = page.getByTestId('session-monitor-drawer').first();
  await expect(drawer, '当前会话监控抽屉须可见').toBeVisible({ timeout: 8_000 });

  const stack = page.getByTestId('upward-drawer-stack').first();
  const shadowGuard = await stack.evaluate((stackEl) => {
    const card = stackEl.querySelector('[data-testid="session-monitor-drawer"]');
    if (!card) return null;
    const sr = stackEl.getBoundingClientRect();
    const cr = card.getBoundingClientRect();
    const scs = getComputedStyle(stackEl);
    const ccs = getComputedStyle(card);
    return {
      padLeft: cr.left - sr.left,
      padRight: sr.right - cr.right,
      padTop: cr.top - sr.top,
      stackPointerEvents: scs.pointerEvents,
      cardPointerEvents: ccs.pointerEvents,
      cardRadius: parseFloat(ccs.borderTopLeftRadius) || 0,
    };
  });
  expect(shadowGuard, 'upward-drawer-stack 内须包含 session-monitor-drawer').toBeTruthy();
  expect(
    shadowGuard.padTop,
    `向上浮层栈顶部须预留阴影缓冲区防圆角外阴影被 overflow 硬裁成直角（实测 padTop=${shadowGuard.padTop}px）`,
  ).toBeGreaterThanOrEqual(8);
  expect(
    shadowGuard.padLeft,
    `向上浮层栈左侧须预留阴影缓冲区（实测 padLeft=${shadowGuard.padLeft}px）`,
  ).toBeGreaterThanOrEqual(8);
  expect(
    shadowGuard.padRight,
    `向上浮层栈右侧须预留阴影缓冲区（实测 padRight=${shadowGuard.padRight}px）`,
  ).toBeGreaterThanOrEqual(8);
  expect(shadowGuard.stackPointerEvents, '向上浮层栈外扩透明缓冲区须 pointer-events: none 不阻挡背景点击').toBe('none');
  expect(shadowGuard.cardPointerEvents, '抽屉卡片自身须 pointer-events: auto 正常交互').toBe('auto');

  // 3) R355-14：展开「后台任务」分组，直接点击任务行头部文字即可展开/收起详情与日志
  const bgGroup = drawer.getByTestId('session-monitor-group-bgtasks').first();
  if ((await bgGroup.getAttribute('aria-expanded')) !== 'true') await bgGroup.click();

  const noLogRow = drawer.locator('[data-testid="monitor-bgtask-row"]').filter({ hasText: 'R355无日志路径后台命令' }).first();
  const withLogRow = drawer.locator('[data-testid="monitor-bgtask-row"]').filter({ hasText: 'R355带日志路径后台命令' }).first();
  await expect(noLogRow, '须列出无日志路径的后台任务行').toBeVisible({ timeout: 8_000 });
  await expect(withLogRow, '须列出带日志路径的后台任务行').toBeVisible({ timeout: 8_000 });

  // 3a) 点击无日志路径任务的行标题区域 -> 展开详情面板并展示任务信息，再点收起
  const noLogHeightBefore = (await measureBox(noLogRow, '无日志任务行(折叠)')).height;
  await noLogRow.getByText('R355无日志路径后台命令').first().click();
  await page.waitForTimeout(150);
  const noLogHeightAfter = (await measureBox(noLogRow, '无日志任务行(展开)')).height;
  expect(
    noLogHeightAfter,
    `点击无日志路径后台任务行须可展开详情（折叠 ${noLogHeightBefore}px -> 展开 ${noLogHeightAfter}px）`,
  ).toBeGreaterThan(noLogHeightBefore + 24);
  await noLogRow.getByText('R355无日志路径后台命令').first().click();
  await page.waitForTimeout(150);
  const noLogHeightCollapsed = (await measureBox(noLogRow, '无日志任务行(再次收起)')).height;
  expect(noLogHeightCollapsed, '再次点击任务行头须收起详情').toBeLessThanOrEqual(noLogHeightBefore + 6);

  // 3b) 点击带日志路径任务的行标题区域 -> 展开并加载展示日志文本 R355_BG_LOG_LINE_42
  await withLogRow.getByText('R355带日志路径后台命令').first().click();
  await expect(withLogRow, '点击带日志路径后台任务行须展开并显示输出日志内容').toContainText('R355_BG_LOG_LINE_42', { timeout: 8_000 });

  // 释放假 CLI
  srv.touchCtl('t07-bg-release.flag');
  await expect(page.getByText('T07_BG_TURN_DONE').first()).toBeVisible({ timeout: 15_000 });
});
