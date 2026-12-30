// r363-sdk-thin-shell-sandbox-import Playwright 双引擎 UI 黑盒验收（二）：T09–T10
// 覆盖：§1.1 第 2 节及行为清单 B03（双分屏实时思考估算、节流防乱序、切会话不误清与隔离）与 B04（工具自然语言摘要无闪退持久化、子任务进度与 XSS 纯文本安全）
import {
  WIN_SDK_FAKE_CLI_SKIP,
  startIsolatedServer,
  waitFor,
} from './helpers/harness.mjs';
import {
  bootApp,
  ensureFrontendBuilt,
  ensureProjectExpanded,
  expect,
  openSessionByTitle,
  registerTeardown,
  selectSplitCount,
  sendMessageInScope,
  test,
} from './helpers/ui-helpers.mjs';

test('T09 [B03] 双分屏实时思考估算量：防乱序与非法值忽略、悬停提示、切会话不误清、新块/正文归零与多窗格强隔离', async ({ page }) => {
  test.skip(Boolean(WIN_SDK_FAKE_CLI_SKIP), String(WIN_SDK_FAKE_CLI_SKIP || ''));
  ensureFrontendBuilt();

  const srv = await startIsolatedServer({ tag: 'ui-t09-thinking-tokens' });
  registerTeardown(page, () => srv.stop());

  const ws = srv.createWorkspace('r363-t09-ws', { initGit: true });
  const sLeft = srv.seedSession(ws, { title: 'T09左屏思考估算会话', turns: [{ q: '初始化左屏', a: 'T09_LEFT_INIT' }] });
  const sOther = srv.seedSession(ws, { title: 'T09中途切换旁路会话', turns: [{ q: '初始化旁路', a: 'T09_OTHER_INIT' }] });
  const sRight = srv.seedSession(ws, { title: 'T09右屏正文对照会话', turns: [{ q: '初始化右屏', a: 'T09_RIGHT_INIT' }] });

  srv.writeScript('t09-left-think', {
    steps: [
      {
        streamSequence: [
          {
            type: 'thinking',
            actions: [
              { thinking: '阶段一：先发送非法与非正估算值，不应渲染占位。' },
              { estimated_tokens: null },
              { estimated_tokens: 'NaN' },
              { estimated_tokens: -5 },
              { estimated_tokens: 0 },
              { touchFile: 't09-invalid-sent.flag' },
              { waitFile: 't09-step-420.flag', timeoutMs: 25_000 },
              { thinking: '阶段二：上报正整数与乱序旧值。' },
              { estimated_tokens: 240, estimated_tokens_delta: 240 },
              { estimated_tokens: 420, estimated_tokens_delta: 180 },
              { estimated_tokens: 180 }, // 乱序旧值，不得回跳
              { touchFile: 't09-420-sent.flag' },
              { waitFile: 't09-step-1200.flag', timeoutMs: 25_000 },
              { estimated_tokens: 900, estimated_tokens_delta: 480 },
              { estimated_tokens: 1200, estimated_tokens_delta: 300 },
              { estimated_tokens: 550 }, // 乱序回跳，必须忽略
              { estimated_tokens: 'NaN' }, // 非法值，必须忽略
              { touchFile: 't09-1200-sent.flag' },
              { waitFile: 't09-step-block2.flag', timeoutMs: 25_000 },
            ],
          },
          {
            type: 'thinking',
            actions: [
              { thinking: '阶段三：开启第二个新思考块，未发估算值时必须归零隐藏。' },
              { touchFile: 't09-block2-started.flag' },
              { waitFile: 't09-step-text.flag', timeoutMs: 25_000 },
            ],
          },
          {
            type: 'text',
            chunks: [
              { text: 'T09_LEFT_STREAMING_TEXT_BODY ' },
              { touchFile: 't09-text-started.flag' },
              { waitFile: 't09-step-done.flag', timeoutMs: 25_000 },
              { text: 'T09_LEFT_FINAL_COMPLETE' },
            ],
          },
        ],
      },
    ],
  });

  srv.writeScript('t09-right-text', {
    steps: [
      {
        streamSequence: [
          {
            type: 'text',
            chunks: [
              { text: 'T09_RIGHT_TEXT_ONLY_STREAM ' },
              { touchFile: 't09-right-streaming.flag' },
              { waitFile: 't09-right-done.flag', timeoutMs: 30_000 },
              { text: 'T09_RIGHT_FINAL_DONE' },
            ],
          },
        ],
      },
    ],
  });

  await bootApp(page, srv.base, { cleanStorage: true });
  await openSessionByTitle(page, sLeft.title, { workspaceName: ws.name, waitText: 'T09_LEFT_INIT' });

  // 切换 2 分屏，将右屏切换至 sRight
  const panes = await selectSplitCount(page, 2);
  const leftPane = panes.nth(0);
  const rightPane = panes.nth(1);

  await rightPane.click();
  await openSessionByTitle(page, sRight.title, { workspaceName: ws.name, waitText: 'T09_RIGHT_INIT' });
  await expect(rightPane.getByText('T09_RIGHT_INIT').first()).toBeVisible({ timeout: 10_000 });

  // 两个窗格同时发起生成
  await leftPane.click();
  await sendMessageInScope(leftPane, '左屏思考 R363_SCRIPT:t09-left-think');
  await rightPane.click();
  await sendMessageInScope(rightPane, '右屏正文 R363_SCRIPT:t09-right-text');

  expect(await waitFor(() => srv.hasCtl('t09-invalid-sent.flag'), 15_000), '左屏假 CLI 须发出非法思考估算测试帧').toBeTruthy();
  expect(await waitFor(() => srv.hasCtl('t09-right-streaming.flag'), 15_000), '右屏假 CLI 须进入正文流式阶段').toBeTruthy();

  const leftLive = leftPane.locator('[data-live-line]').first();
  const rightLive = rightPane.locator('[data-live-line]').first();
  await expect(leftLive, '左屏须显示思考流式状态行').toBeVisible({ timeout: 12_000 });
  await expect(rightLive, '右屏须显示正文流式状态行').toBeVisible({ timeout: 12_000 });

  // ① 非法/非正值（null / "NaN" / -5 / 0）阶段：绝不渲染 token 占位或 NaN
  await page.waitForTimeout(250);
  const invalidText = (await leftLive.innerText()).trim();
  expect(invalidText, '非法或非正思考估算值不得渲染 tokens 占位').not.toMatch(/tokens|NaN|约\s*0/i);

  // ② 上报 240 -> 420 -> 180(乱序)：左屏展示「约 420 tokens」且不回跳，右屏零串扰
  srv.touchCtl('t09-step-420.flag');
  expect(await waitFor(() => srv.hasCtl('t09-420-sent.flag'), 10_000)).toBeTruthy();

  await expect(leftLive, '左屏思考阶段须展示约 420 tokens 估算标识').toContainText(/约\s*420\s*tokens/i, { timeout: 10_000 });
  await page.waitForTimeout(300);
  expect(await leftLive.innerText(), '乱序旧值 180 不得导致估算量回跳').toMatch(/约\s*420\s*tokens/i);
  expect(await leftLive.innerText(), '不得回跳显示乱序旧值 180').not.toMatch(/180\s*tokens/i);

  // 校验悬停提示文案说明为近似估算而非计费精确值
  const estimateHint = await leftLive.evaluate((el) => {
    const titled = [el, ...el.querySelectorAll('[title], [aria-label]')];
    return titled.map((n) => `${n.getAttribute('title') || ''} ${n.getAttribute('aria-label') || ''}`).join(' ');
  });
  expect(estimateHint, '思考估算标识须附带近似估算悬停说明').toMatch(/估算|近似|精确|计费|思考/i);

  // 右屏严禁串扰出现左屏的估算标识
  expect(await rightLive.innerText(), '右屏正文输出窗格严禁串扰显示左屏思考估算量').not.toMatch(/tokens/i);

  // ③ 上报 900 -> 1200 -> 550(乱序) -> NaN：平滑递增至「约 1.2k tokens」且不回跳
  srv.touchCtl('t09-step-1200.flag');
  expect(await waitFor(() => srv.hasCtl('t09-1200-sent.flag'), 10_000)).toBeTruthy();
  await expect(leftLive, '达到 1200 时须格式化展示为约 1.2k tokens').toContainText(/约\s*1\.2k\s*tokens/i, { timeout: 10_000 });
  await page.waitForTimeout(300);
  const textAt1200 = await leftLive.innerText();
  expect(textAt1200, '乱序 550 与非法 NaN 不得覆写约 1.2k tokens').toMatch(/约\s*1\.2k\s*tokens/i);
  expect(textAt1200, '不得泄露 NaN 文本').not.toMatch(/NaN|550\s*tokens/i);

  // ④ 中途在左屏切换到另一会话 sOther，再切回 sLeft -> 后台思考会话的估算进度绝不可被误清！
  await leftPane.click();
  await ensureProjectExpanded(page, ws.name);
  await page.locator('[data-cgui="session-row"]').filter({ hasText: sOther.title }).first().click();
  await expect(leftPane.getByText('T09_OTHER_INIT').first(), '左屏须切换到旁路会话').toBeVisible({ timeout: 10_000 });
  await page.waitForTimeout(250);

  await page.locator('[data-cgui="session-row"]').filter({ hasText: sLeft.title }).first().click();
  await expect(leftPane.locator('[data-live-line]').first(), '切回左屏后台思考会话后，约 1.2k tokens 估算进度必须完好保留不被误清')
    .toContainText(/约\s*1\.2k\s*tokens/i, { timeout: 10_000 });

  // ⑤ 开启新思考块 -> 上一块估算量立即归零隐藏
  srv.touchCtl('t09-step-block2.flag');
  expect(await waitFor(() => srv.hasCtl('t09-block2-started.flag'), 10_000)).toBeTruthy();
  await expect.poll(
    async () => (await leftPane.locator('[data-live-line]').first().innerText().catch(() => '')),
    { timeout: 10_000, message: '开启新思考块后须立即归零隐藏上一思考块估算量' },
  ).not.toMatch(/1\.2k\s*tokens|tokens/i);

  // ⑥ 进入正文输出并结束回合 -> 保持归零隐藏
  srv.touchCtl('t09-step-text.flag');
  expect(await waitFor(() => srv.hasCtl('t09-text-started.flag'), 10_000)).toBeTruthy();
  await expect(leftPane.getByText('T09_LEFT_STREAMING_TEXT_BODY').first()).toBeVisible({ timeout: 10_000 });
  expect(await leftPane.locator('[data-live-line]').first().innerText().catch(() => ''), '进入正文阶段不得残留思考 token 估算').not.toMatch(/tokens/i);

  srv.touchCtl('t09-step-done.flag');
  srv.touchCtl('t09-right-done.flag');
  await expect(leftPane.getByText('T09_LEFT_FINAL_COMPLETE').first()).toBeVisible({ timeout: 15_000 });
  await expect(rightPane.getByText('T09_RIGHT_FINAL_DONE').first()).toBeVisible({ timeout: 15_000 });
  await expect(leftPane.locator('[data-live-line]'), '回合结束后流式状态行须归零消失').toHaveCount(0, { timeout: 12_000 });
});

test('T10 [B04] 工具自然语言摘要（无闪退且刷新持久保留）+ 运行中子任务进度/用量（含缺 tool_use_id）+ XSS 纯文本转义', async ({ page }) => {
  test.skip(Boolean(WIN_SDK_FAKE_CLI_SKIP), String(WIN_SDK_FAKE_CLI_SKIP || ''));
  ensureFrontendBuilt();

  const srv = await startIsolatedServer({ tag: 'ui-t10-summary-subagent' });
  registerTeardown(page, () => srv.stop());

  const ws = srv.createWorkspace('r363-t10-ws', { initGit: true });

  // 对照会话：连续工具调用但无 tool_use_summary -> 保持既有动作化汇总文案
  const sControl = srv.seedSession(ws, {
    title: 'T10无摘要对照会话',
    turns: [
      {
        q: '读取配置并核对',
        tools: [
          { id: 'toolu_t10_ctrl_1', name: 'Read', input: { file_path: `${ws.cwd}/README.md` }, result: 'readme ok' },
          { id: 'toolu_t10_ctrl_2', name: 'Bash', input: { command: 'echo ok', description: '检查构建产物' }, result: 'ok' },
        ],
        a: 'T10_CONTROL_DONE',
      },
    ],
  });

  // 主测会话：实时工具摘要 + 运行中子代理进度/用量（含无 tool_use_id 变体）+ 恶意 HTML/控制符 XSS 载荷
  const sMain = srv.seedSession(ws, {
    title: 'T10工具摘要与子任务进度主会话',
    turns: [{ q: '初始化主测会话', a: 'T10_MAIN_INIT' }],
  });

  const SUMMARY_CLEAN = '已核查认证链路并比对权限边界';
  const SUMMARY_PAYLOAD = `${SUMMARY_CLEAN} <img src=x onerror="window.__r363Xss=1"><script>window.__r363Xss=2</script>\u202e\u0007安全尾注`;
  const SUB_PROGRESS_CLEAN = '正在扫描核心模块依赖并生成报告';
  const SUB_PROGRESS_PAYLOAD = `${SUB_PROGRESS_CLEAN} <img src=x onerror="window.__r363Xss=3">\u202e`;

  srv.writeScript('t10-summary-and-subagent', {
    steps: [
      {
        toolCall: {
          id: 'toolu_t10_read_1',
          name: 'Read',
          input: { file_path: `${ws.cwd}/README.md` },
          requireApproval: false,
          result: '# r363-t10-ws',
        },
      },
      {
        toolCall: {
          id: 'toolu_t10_bash_2',
          name: 'Bash',
          input: { command: 'ls -la', description: '列出工作区源码目录' },
          requireApproval: false,
          result: 'README.md\nsrc/',
        },
      },
      {
        toolUseSummary: {
          summary: SUMMARY_PAYLOAD,
          preceding_tool_use_ids: ['toolu_t10_read_1', 'toolu_t10_bash_2'],
        },
      },
      {
        startSubagent: {
          agentId: 'sub_r363_t10',
          toolUseId: 'toolu_t10_agent_1',
          description: '子代理初始调研任务',
          prompt: '核查模块依赖',
          subagentType: 'Explore',
          writeTranscript: true,
          runInBackground: false,
          emitLaunchedResult: false,
        },
      },
      {
        taskProgress: {
          taskId: 'sub_r363_t10',
          toolUseId: 'toolu_t10_agent_1',
          description: '子代理初始阶段',
          summary: '已启动第一轮目录扫描',
          usage: { total_tokens: 600, tool_uses: 1, duration_ms: 4000 },
        },
      },
      { touchFile: 't10-sub-step1.flag' },
      { waitFile: 't10-trigger-notoolid.flag', timeoutMs: 25_000 },
      // 刻意省略 tool_use_id，仅通过 task_id 关联更新最新进度与用量（3 次工具 · 12s）
      {
        taskProgress: {
          taskId: 'sub_r363_t10',
          description: '子代理核心扫描阶段',
          summary: SUB_PROGRESS_PAYLOAD,
          lastToolName: 'Read',
          usage: { total_tokens: 2400, tool_uses: 3, duration_ms: 12000 },
        },
      },
      { touchFile: 't10-sub-step2.flag' },
      { waitFile: 't10-finish-turn.flag', timeoutMs: 25_000 },
      {
        completeSubagent: {
          taskId: 'sub_r363_t10',
          toolUseId: 'toolu_t10_agent_1',
          status: 'completed',
          summary: '子代理扫描完成',
        },
      },
      { say: 'T10_FINAL_ANSWER_OK' },
    ],
  });

  await bootApp(page, srv.base, { cleanStorage: true });

  // 1) 无摘要对照组：保持既有动作化汇总文案
  await openSessionByTitle(page, sControl.title, { workspaceName: ws.name, waitText: 'T10_CONTROL_DONE' });
  const ctrlHead = page.locator('[data-work-group-head]').first();
  await expect(ctrlHead, '无摘要对照组须展示工作过程折叠头').toBeVisible({ timeout: 10_000 });
  await expect(ctrlHead, '未上报摘要时须严格保持既有动作化汇总文案').toContainText(/读取\s*1\s*个文件.*运行\s*1\s*条命令|检查构建产物|2\s*次工具调用/);

  // 2) 主测会话：发起含工具摘要 + 子任务进度与 XSS 载荷的实时回合
  await openSessionByTitle(page, sMain.title, { workspaceName: ws.name, waitText: 'T10_MAIN_INIT' });
  await sendMessageInScope(page, '开始扫描 R363_SCRIPT:t10-summary-and-subagent');

  expect(await waitFor(() => srv.hasCtl('t10-sub-step1.flag'), 18_000), '假 CLI 须执行工具并进入子代理运行态').toBeTruthy();

  // 放行仅带 task_id（无 tool_use_id）的进度与用量更新
  srv.touchCtl('t10-trigger-notoolid.flag');
  expect(await waitFor(() => srv.hasCtl('t10-sub-step2.flag'), 12_000), '假 CLI 须发出无 tool_use_id 进度事件').toBeTruthy();

  // 验证流式状态行、对话内子代理卡片与监控面板子代理卡片均同步更新最新进度与用量（3 次工具 · 12s）
  const liveLine = page.locator('[data-live-line]').first();
  await expect(liveLine, '流式状态行须同步更新为子代理最新进度摘要').toContainText(SUB_PROGRESS_CLEAN, { timeout: 10_000 });
  await expect(liveLine, '流式状态行须同步展示子代理工具次数与耗时（3 次工具 / 12s）').toContainText(/3\s*次工具.*12s|12s.*3\s*次工具/, { timeout: 10_000 });

  // 展开工作过程折叠组，核验对话内子代理卡片本体同样同步最新进度与用量
  const liveWorkHead = page.locator('[data-work-group-head]').first();
  await liveWorkHead.click();
  const mainArea = page.locator('main').first();
  await expect(mainArea, '展开工作组后须展示子代理卡片类型标识').toContainText(/explore/i, { timeout: 10_000 });
  await expect(mainArea, '对话区子代理卡片须同步更新最新进度描述').toContainText(SUB_PROGRESS_CLEAN, { timeout: 10_000 });
  await expect(mainArea, '对话区子代理卡片元信息须展示已执行工具次数与耗时（3 次工具 / 12s）').toContainText(/3\s*次工具.*12s|12s.*3\s*次工具/, { timeout: 10_000 });
  await liveWorkHead.click();

  // 打开会话监控面板抽屉验证监控面板子代理卡片同样同步进度与用量
  const monToggle = page.getByTestId('session-monitor-toggle').first();
  await expect(monToggle, '会话监控胶囊须可见').toBeVisible({ timeout: 8_000 });
  await monToggle.click();
  const monDrawer = page.getByTestId('session-monitor-drawer').first();
  await expect(monDrawer, '会话监控抽屉须展开').toBeVisible({ timeout: 8_000 });
  const subGroup = monDrawer.getByTestId('session-monitor-group-subagents').first();
  if ((await subGroup.getAttribute('aria-expanded').catch(() => '')) !== 'true') {
    await subGroup.click();
  }
  await expect(monDrawer, '监控面板子代理卡片须同步展示最新进度摘要').toContainText(SUB_PROGRESS_CLEAN, { timeout: 10_000 });
  await expect(monDrawer, '监控面板子代理卡片须展示工具次数与耗时').toContainText(/3\s*次工具|12s/, { timeout: 10_000 });
  await monToggle.click();

  // 3) 安装页面观察器监控定稿过渡期：绝不可闪退回原动作汇总（如「列出工作区源码目录 · 2 次工具调用」）
  await page.evaluate((cleanSummary) => {
    window.__r363SummaryTrace = [];
    const sample = () => {
      const heads = [...document.querySelectorAll('[data-work-group-head]')].map((el) => (el.textContent || '').trim());
      if (heads.length) window.__r363SummaryTrace.push({ t: Date.now(), heads });
    };
    sample();
    window.__r363SummaryObs = new MutationObserver(sample);
    window.__r363SummaryObs.observe(document.body, { childList: true, subtree: true, characterData: true });
    window.__r363ExpectedSummary = cleanSummary;
  }, SUMMARY_CLEAN);

  // 放行完成回合
  srv.touchCtl('t10-finish-turn.flag');
  await expect(page.getByText('T10_FINAL_ANSWER_OK').first(), '最终正文回复须完整呈现').toBeVisible({ timeout: 20_000 });
  await expect(page.locator('[data-live-line]'), '回合定稿后流式状态行须消失').toHaveCount(0, { timeout: 12_000 });
  await page.waitForTimeout(400);

  const transitionCheck = await page.evaluate(() => {
    window.__r363SummaryObs?.disconnect();
    const trace = window.__r363SummaryTrace || [];
    const expected = window.__r363ExpectedSummary;
    const headsNow = [...document.querySelectorAll('[data-work-group-head]')].map((el) => (el.textContent || '').trim());
    const hadFlashback = trace.some((snap) => snap.heads.some((h) => /列出工作区源码目录/.test(h) && !h.includes(expected)));
    return { headsNow, hadFlashback, traceCount: trace.length };
  });
  expect(transitionCheck.headsNow.some((h) => h.includes(SUMMARY_CLEAN)), `定稿后折叠工作组头行须优先展示自然语言摘要，实际: ${JSON.stringify(transitionCheck.headsNow)}`).toBe(true);
  expect(transitionCheck.hadFlashback, '回合定稿至历史接管过渡期间，折叠工作组头行绝不得闪退回原动作汇总').toBe(false);

  // 4) XSS 与控制符/双向字符安全检查（流式与定稿阶段）
  const securityBeforeReload = await page.evaluate(() => {
    const bodyText = document.body.textContent || '';
    return {
      xssFlag: window.__r363Xss || null,
      injectedImgs: document.querySelectorAll('img[src="x"]').length,
      hasBidiRlo: bodyText.includes('\u202e'),
      hasBelCtrl: bodyText.includes('\u0007'),
    };
  });
  expect(securityBeforeReload.xssFlag, '摘要中的 HTML/script 载荷严禁执行').toBeNull();
  expect(securityBeforeReload.injectedImgs, '摘要中的 <img> 必须按纯文本转义，严禁生成真实 img DOM').toBe(0);
  expect(securityBeforeReload.hasBidiRlo, '摘要展示前须剥离双向控制字符 U+202E').toBe(false);
  expect(securityBeforeReload.hasBelCtrl, '摘要展示前须剥离不可见控制字符 U+0007').toBe(false);

  // 5) 刷新页面重看历史会话：工具自然语言摘要必须完整还原，且历史态同样无 XSS/控制符残留
  await page.reload({ waitUntil: 'domcontentloaded' });
  await openSessionByTitle(page, sMain.title, { workspaceName: ws.name, waitText: 'T10_FINAL_ANSWER_OK' });

  const reloadedHead = page.locator('[data-work-group-head]').first();
  await expect(reloadedHead, '刷新页面重看历史会话后，折叠工作组头行须完整还原自然语言摘要').toContainText(SUMMARY_CLEAN, { timeout: 12_000 });
  const securityAfterReload = await page.evaluate(() => ({
    xssFlag: window.__r363Xss || null,
    injectedImgs: document.querySelectorAll('img[src="x"]').length,
    hasBidiRlo: (document.body.textContent || '').includes('\u202e'),
  }));
  expect(securityAfterReload.xssFlag, '刷新历史渲染严禁触发 XSS').toBeNull();
  expect(securityAfterReload.injectedImgs, '刷新历史渲染严禁注入 <img> DOM').toBe(0);
  expect(securityAfterReload.hasBidiRlo, '历史摘要展示同样须剥离双向控制字符').toBe(false);
});
