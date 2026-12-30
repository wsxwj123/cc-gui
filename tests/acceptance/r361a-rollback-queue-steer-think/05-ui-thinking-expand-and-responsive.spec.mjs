// r361a-rollback-queue-steer-think 纯黑盒 UI 验收（三）：T18–T22
// 覆盖 B18（首轮仅思考/工具无正文直接点击展开且无双份）、B19（并入后仅思考/工具含增量/整块/空白文本/无编号旧工具）、
// B20（无快照重接+跨轮同名短工具隔离+早到历史刷新+落盘去重）、B21（>5000条缓冲溢出降级重接+纯连接/纯聊天无空面板+切会话复位）、
// B22（跨平台修饰键、桌面小分屏/移动端双按钮零溢出、键盘 Enter/Space 展开无障碍）
import {
  isoAt,
  newUuid,
  startIsolatedServer,
  waitFor,
  WIN_SDK_FAKE_CLI_SKIP,
} from './helpers/r361a-harness.mjs';
import {
  bootApp,
  composerBox,
  expect,
  measureBox,
  messageList,
  MOD_KEY,
  openSessionByTitle,
  sendIdleMessage,
  stopBtn,
  test,
} from './helpers/ui-helpers.mjs';

let srv;

test.beforeAll(async () => {
  srv = await startIsolatedServer({ tag: 'ui-think-expand', enableFakeCloudflared: false });
});

test.afterEach(async () => {
  if (srv) {
    await srv.stopAllChats();
    await srv.api('PUT', '/api/prefs/busy-send-mode', { value: 'queue' }).catch(() => {});
  }
});

test.afterAll(async () => {
  if (srv) await srv.stop();
});

/** 定位当前对话流最底端运行态可点击展开的实时思考/过程入口（严格限定为实时态，不回落静态历史组）。 */
function liveExpandTrigger(page) {
  return page.locator('[data-testid="streaming-status-toggle"], [data-work-group-live="true"] [data-work-group-head]').last();
}

test('T18 [B18] 首轮仅思考/工具调用（无正文）实时点击展开与增量更新、思考块单行折叠再点全文、停止/压缩态无双份面板', async ({ page }) => {
  test.skip(Boolean(WIN_SDK_FAKE_CLI_SKIP), String(WIN_SDK_FAKE_CLI_SKIP || ''));

  const ws = srv.createWorkspace('ui-b18');
  const sess = srv.writeSession(ws, { title: 'B18首轮仅思考实时展开' });
  await bootApp(page, srv.base);
  await openSessionByTitle(page, sess.title, { workspaceName: ws.name, waitText: 'R361A_INIT_REPLY' });

  srv.setScenario(ws.name, { mode: 'only-thinking-tool' });
  await sendIdleMessage(page, 'B18 请仅输出思考与工具调用');
  // ① 先在纯思考（零正文、零工具调用）阶段断言实时状态行可直接点击展开
  await waitFor(() => srv.hasFlag(ws.name, 'b18-think-only-ready'), 15_000);
  await expect(stopBtn(page), '本轮尚未输出正文且仍在运行').toBeVisible();

  const trigger = liveExpandTrigger(page);
  await expect(trigger, '纯思考（无正文、无工具）阶段必须呈现可点击展开的实时过程入口').toBeVisible({ timeout: 10_000 });
  await expect(trigger, '状态行默认须保持折叠态 aria-expanded="false"').toHaveAttribute('aria-expanded', 'false');
  const arrowCount = await trigger.locator('svg[data-icon*="chevron"], .chevron, [data-chevron]').count();
  expect(arrowCount, '状态行默认保持零展开箭头图标').toBe(0);

  await trigger.click();
  await expect(trigger, '点击后须立即切换为展开态 aria-expanded="true"').toHaveAttribute('aria-expanded', 'true', { timeout: 6_000 });

  const timeline = page.locator('[data-testid="streaming-status-panel"] [data-work-timeline], [data-work-group-live="true"][data-work-group-state="open"] [data-work-timeline]').last();
  await expect(timeline, '展开后须呈现左细竖线时间线 [data-work-timeline]').toBeVisible({ timeout: 6_000 });
  await expect(timeline, '时间线内须实时显示当前思考首行').toContainText('B18_THINK_LINE_1');

  // 思考块默认单行折叠，再点击思考块或「展开全部」可看到完整第 3 行思考内容
  const expandThink = timeline.getByRole('button', { name: /展开全部|思考/ }).first()
    .or(timeline.getByText('B18_THINK_LINE_1').first());
  await expandThink.click();
  await expect(timeline, '点击思考文本/展开全部后须展示完整思考正文').toContainText('B18_THINK_LINE_3', { timeout: 6_000 });

  // 放行实时工具调用并确认实时更新进展开的时间线
  srv.touchGate(ws.name, 'b18-tool');
  await waitFor(() => srv.hasFlag(ws.name, 'b18-live-ready'), 15_000);
  await expect(timeline, '随后到达的实时工具调用须更新进时间线').toContainText(/Bash|B18实时工具调用|b18-probe/, { timeout: 8_000 });

  // 放行下一段实时增量思考 -> 展开的时间线实时更新
  srv.touchGate(ws.name, 'b18-more');
  await waitFor(() => srv.hasFlag(ws.name, 'b18-delta-sent'), 15_000);
  await expect(timeline, '流式思考增量须实时更新进已展开的时间线').toContainText('B18_THINK_DELTA_LIVE_2', { timeout: 10_000 });

  // 再点一次验证收起与重新展开正常
  await trigger.click();
  await expect(trigger, '再次点击须收起为 aria-expanded="false"').toHaveAttribute('aria-expanded', 'false', { timeout: 6_000 });
  await trigger.click();
  await expect(trigger, '重新点击须再次展开').toHaveAttribute('aria-expanded', 'true', { timeout: 6_000 });

  // ② 上方已渲染工作过程组后进入 compacting 状态：同屏绝不出现两份重复可展开面板
  srv.touchGate(ws.name, 'b18-compact');
  await waitFor(() => srv.hasFlag(ws.name, 'b18-compacting'), 10_000);
  await page.waitForTimeout(300);
  const openPanels = await page.locator('[data-testid="streaming-status-panel"]:visible, [data-work-group-state="open"] [data-work-timeline]:visible').count();
  expect(openPanels, '同屏绝不得在上方工作过程组之外再渲染第二份重复可展开面板').toBeLessThanOrEqual(1);
  await expect(page.getByTestId('streaming-status-toggle'), '上方已有可展开工作过程组时底部状态行不得重复提供第二份展开入口').toHaveCount(0);

  srv.touchGate(ws.name, 'finish');
});

test('T19 [B19] 并入消息后仅思考/工具调用（增量/整块快照/空白文本/无编号旧工具）直接点击展开、位处并入气泡最底端且零旧内容抄录', async ({ page }) => {
  test.skip(Boolean(WIN_SDK_FAKE_CLI_SKIP), String(WIN_SDK_FAKE_CLI_SKIP || ''));

  const variants = [
    { postFoldMode: 'think-only', expectThink: 'B19_POST_FOLD_THINK_think-only', expectTool: 'B19_POST_TOOL_think-only.txt' },
    { postFoldMode: 'whole-block', expectThink: 'B19_WHOLE_BLOCK_THINK', expectTool: 'B19_WHOLE_TOOL.txt' },
    { postFoldMode: 'whitespace-text', expectThink: 'B19_POST_FOLD_THINK_whitespace-text', expectTool: 'B19_POST_TOOL_whitespace-text.txt' },
    { postFoldMode: 'no-id-prev-tool', expectThink: 'B19_POST_FOLD_THINK_no-id-prev-tool', expectTool: 'B19_POST_TOOL_no-id-prev-tool.txt', forbidOld: 'B19_PRE_OLD_THINK_DO_NOT_DUP' },
  ];

  for (const v of variants) {
    const ws = srv.createWorkspace(`ui-b19-${v.postFoldMode.slice(0, 5)}`);
    const sess = srv.writeSession(ws, { title: `B19_${v.postFoldMode}` });
    await bootApp(page, srv.base);
    await openSessionByTitle(page, sess.title, { workspaceName: ws.name, waitText: 'R361A_INIT_REPLY' });

    srv.setScenario(ws.name, { mode: 'tool-hold', postFoldMode: v.postFoldMode, afterSteerMs: 200 });
    await sendIdleMessage(page, `B19 主提问 ${v.postFoldMode}`);
    await waitFor(() => srv.hasFlag(ws.name, 'tool-holding'), 15_000);

    const steerText = `B19_STEER_MSG_${v.postFoldMode}`;
    const box = composerBox(page);
    await box.fill(steerText);
    await box.press('ControlOrMeta+Enter');
    await waitFor(() => srv.hasFlag(ws.name, 'post-fold-live'), 15_000);

    // 验证实时过程状态行位于并入气泡下方（页面内容流最底端），且无同屏双状态行
    let posCheck = null;
    await expect.poll(async () => {
      posCheck = await page.evaluate((marker) => {
        const list = document.querySelector('[data-cgui="message-list"]');
        if (!list) return { ok: false, reason: 'no message-list' };
        const allLive = [...list.querySelectorAll('[data-testid="streaming-status-toggle"], [data-work-group-live="true"] [data-work-group-head], [data-live-line]')];
        const steerNode = [...list.querySelectorAll('[data-cgui="message-user"]')].find((n) => (n.textContent || '').includes(marker));
        if (!steerNode) return { ok: false, reason: 'no steer bubble' };
        const trigger = list.querySelector('[data-testid="streaming-status-toggle"]')
          || [...list.querySelectorAll('[data-work-group-live="true"] [data-work-group-head], [data-work-group-head]')].at(-1);
        if (!trigger) return { ok: false, reason: 'no live trigger' };
        const afterSteer = Boolean(steerNode.compareDocumentPosition(trigger) & Node.DOCUMENT_POSITION_FOLLOWING);
        const liveLines = list.querySelectorAll('[data-live-line]').length;
        const toggles = list.querySelectorAll('[data-testid="streaming-status-toggle"]').length;
        return { ok: afterSteer, afterSteer, liveLines, toggles, allLiveCount: allLive.length };
      }, steerText);
      return posCheck;
    }, {
      message: `[${v.postFoldMode}] 实时状态行必须位于并入气泡之后`,
      timeout: 8_000,
    }).toMatchObject({ ok: true, afterSteer: true });
    expect(posCheck.afterSteer, `[${v.postFoldMode}] 实时状态行必须位于并入气泡之后: ${JSON.stringify(posCheck)}`).toBe(true);
    expect(posCheck.toggles, `[${v.postFoldMode}] 不得出现重复的 streaming-status-toggle: ${JSON.stringify(posCheck)}`).toBeLessThanOrEqual(1);

    const trigger = liveExpandTrigger(page);
    await expect(trigger, `[${v.postFoldMode}] 并入后无正文阶段须直接可点展开`).toBeVisible({ timeout: 8_000 });
    await trigger.click();
    await expect(trigger).toHaveAttribute('aria-expanded', 'true', { timeout: 6_000 });

    const panel = page.locator('[data-testid="streaming-status-panel"], [data-work-group-state="open"] [data-work-timeline], [data-work-timeline]').last();
    await expect(panel, `[${v.postFoldMode}] 展开后须显示并入后新增思考`).toContainText(v.expectThink, { timeout: 8_000 });
    await expect(panel, `[${v.postFoldMode}] 展开后须显示并入后新增工具`).toContainText(v.expectTool, { timeout: 8_000 });
    if (v.forbidOld) {
      const txt = await panel.innerText();
      expect(txt, `[${v.postFoldMode}] 不得重复抄录并入前段旧思考或无编号旧工具`).not.toContain(v.forbidOld);
      expect(txt).not.toContain('old-noid');
    }

    srv.touchGate(ws.name, 'finish');
    await srv.stopAllChats();
  }
});

test('T20 [B20] 无快照重接态下仅思考/工具调用实时点击展开、跨轮同名短工具隔离、早到历史刷新不隐藏及落盘同帧去重', async ({ page }) => {
  test.skip(Boolean(WIN_SDK_FAKE_CLI_SKIP), String(WIN_SDK_FAKE_CLI_SKIP || ''));

  const ws = srv.createWorkspace('ui-b20');
  const shortId = 'toolu_short_1';
  // 会话 A 历史轮次已包含相同短工具编号 toolu_short_1
  const sessA = srv.writeSession(ws, {
    title: 'B20重接主会话A',
    buildLines: ({ mk, u0 }) => {
      const tu = newUuid();
      const tr = newUuid();
      const a1 = newUuid();
      return {
        recs: [
          mk.user(u0, null, 'B20 历史第一问', isoAt(1, 0)),
          mk.toolUse(tu, u0, shortId, isoAt(1, 1), {
            preBlocks: [{ type: 'thinking', thinking: 'B20_HIST_THINK_1', signature: 's1' }],
            input: { command: 'echo hist-short', description: 'B20_HIST_SHORT_TOOL' },
          }),
          mk.toolResult(tr, tu, shortId, isoAt(1, 2), { content: 'hist-ok' }),
          mk.asst(a1, tr, 'B20_HIST_REPLY_A', isoAt(1, 3)),
        ],
      };
    },
  });
  const sessB = srv.writeSession(ws, { title: 'B20切换辅助会话B' });

  await bootApp(page, srv.base);
  await openSessionByTitle(page, sessA.title, { workspaceName: ws.name, waitText: 'B20_HIST_REPLY_A' });

  srv.setScenario(ws.name, { mode: 'reattach-short-tool', shortToolId: shortId });
  await sendIdleMessage(page, 'B20 启动重接流式回合');
  await waitFor(() => srv.hasFlag(ws.name, 'reattach-ready'), 15_000);

  // 切走至会话 B，期间放行假 CLI 先推送仅思考（无工具、无正文）
  await openSessionByTitle(page, sessB.title, { workspaceName: ws.name, waitText: 'R361A_INIT_REPLY' });
  srv.touchGate(ws.name, 'start-stream');
  await waitFor(() => srv.hasFlag(ws.name, 'reattach-think-sent'), 15_000);

  // 切回会话 A 触发无快照重接（此时仅思考、无工具、无正文）
  await openSessionByTitle(page, sessA.title, { workspaceName: ws.name, waitText: 'B20_HIST_REPLY_A' });
  await expect(stopBtn(page), '切回运行中会话须恢复运行态停止键').toBeVisible({ timeout: 15_000 });

  // 断言底部唯一可点击实时状态行，零双状态行
  const trigger = liveExpandTrigger(page);
  await expect(trigger, '无快照重接仅思考阶段须呈现唯一可点击实时入口').toBeVisible({ timeout: 10_000 });
  const liveRowCount = await page.locator('[data-testid="streaming-status-toggle"], [data-work-group-live="true"] [data-work-group-head]').count();
  expect(liveRowCount, '同屏绝不得同时出现两条实时状态行').toBe(1);

  // 点击展开 -> 必须看到尚未落盘的新思考块
  await trigger.click();
  await expect(trigger).toHaveAttribute('aria-expanded', 'true', { timeout: 6_000 });
  const panel = page.locator('[data-testid="streaming-status-panel"], [data-work-group-live="true"][data-work-group-state="open"] [data-work-timeline]').last();
  await expect(panel, '重接展开须显示尚未落盘的新思考块').toContainText('B20_REATTACH_THINK_ONLY', { timeout: 8_000 });

  // 放行与历史同名的短工具编号 toolu_short_1（未落盘），期间穿插一次早到历史刷新，验证同名短工具不被历史误杀也不被提前隐藏
  srv.touchGate(ws.name, 'reattach-tool');
  await waitFor(() => srv.hasFlag(ws.name, 'reattach-stream-sent'), 15_000);
  await expect(panel, '历史同名短工具编号不得误杀本轮执行中工具').toContainText('B20_CURRENT_ROUND_TOOL', { timeout: 8_000 });

  // 放行落盘 -> 落盘后按工具编号与思考内容双重去重，零双份渲染
  srv.touchGate(ws.name, 'persist');
  await waitFor(() => srv.hasFlag(ws.name, 'reattach-persisted'), 15_000);
  await page.waitForTimeout(600);
  const fullText = await messageList(page).innerText();
  const thinkMatches = fullText.match(/B20_REATTACH_THINK_ONLY/g) || [];
  const toolMatches = fullText.match(/B20_CURRENT_ROUND_TOOL/g) || [];
  expect(thinkMatches.length, `落盘交接后思考内容须去重不双份（出现 ${thinkMatches.length} 次）`).toBeLessThanOrEqual(1);
  expect(toolMatches.length, `落盘交接后工具调用须去重不双份（出现 ${toolMatches.length} 次）`).toBeLessThanOrEqual(1);

  srv.touchGate(ws.name, 'finish');
});

test('T21 [B21] 异常降级重接（>5000帧 early_overflow 后新思考/工具可点展开且零历史重复）、纯连接与纯聊天无空面板及切会话复位', async ({ page }) => {
  test.skip(Boolean(WIN_SDK_FAKE_CLI_SKIP), String(WIN_SDK_FAKE_CLI_SKIP || ''));

  const ws = srv.createWorkspace('ui-b21');
  const sessA = srv.writeSession(ws, {
    title: 'B21缓冲溢出降级会话A',
    buildLines: ({ mk, u0 }) => {
      const a1 = newUuid();
      return {
        recs: [
          mk.user(u0, null, 'B21 历史第一问', isoAt(1, 0)),
          mk.asst(a1, u0, 'B21_HIST_ANSWER_A', isoAt(1, 5), null, [
            { type: 'thinking', thinking: 'B21_HIST_THINK_OLD_NEVER_REPEAT', signature: 's_old' },
          ]),
        ],
      };
    },
  });
  const sessB = srv.writeSession(ws, { title: 'B21切换辅助会话B' });

  await bootApp(page, srv.base);
  await openSessionByTitle(page, sessA.title, { workspaceName: ws.name, waitText: 'B21_HIST_ANSWER_A' });

  // ① 异常降级重接：切走断开 SSE 期间假 CLI 推送 5050 条流事件触发 5000 条上限 early_overflow
  srv.setScenario(ws.name, { mode: 'overflow-5050', overflowCount: 5050 });
  await sendIdleMessage(page, 'B21 触发缓冲溢出降级');
  await waitFor(() => srv.hasFlag(ws.name, 'overflow-ready'), 15_000);

  // 切到会话 B 断开 A 的 SSE，触发 5050 帧溢出
  await openSessionByTitle(page, sessB.title, { workspaceName: ws.name, waitText: 'R361A_INIT_REPLY' });
  srv.touchGate(ws.name, 'overflow-go');
  await waitFor(() => srv.hasFlag(ws.name, 'overflow-done'), 25_000);

  // 切回会话 A 触发降级重接（服务端发送 early_overflow），随后放行新思考与工具到达
  await openSessionByTitle(page, sessA.title, { workspaceName: ws.name, waitText: 'B21_HIST_ANSWER_A' });
  await expect(stopBtn(page)).toBeVisible({ timeout: 15_000 });
  srv.touchGate(ws.name, 'overflow-after');
  await waitFor(() => srv.hasFlag(ws.name, 'overflow-post-sent'), 15_000);

  // 验证降级重接下可点击展开查看后续思考与工具，且不重复历史已有思考
  const toggle = page.getByTestId('streaming-status-toggle').first()
    .or(page.locator('[data-work-group-live="true"] [data-work-group-head]').last());
  await expect(toggle, '降级重接后收到新思考/工具须提供可点击展开入口').toBeVisible({ timeout: 10_000 });
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true', { timeout: 6_000 });

  const panel = page.getByTestId('streaming-status-panel').first()
    .or(page.locator('[data-work-group-state="open"] [data-work-timeline]').last());
  await expect(panel, '展开面板须呈现降级后新到达的思考与工具').toBeVisible({ timeout: 6_000 });
  await expect(panel).toContainText('B21_AFTER_OVERFLOW_THINK', { timeout: 8_000 });
  await expect(panel).toContainText('B21_OVERFLOW_FILE.md', { timeout: 8_000 });
  expect(await panel.innerText(), '展开面板不得重复抄录历史已有思考').not.toContain('B21_HIST_THINK_OLD_NEVER_REPEAT');

  // 切换到会话 B：展开态自动复位，不把 A 的过程内容串入 B
  await openSessionByTitle(page, sessB.title, { workspaceName: ws.name, waitText: 'R361A_INIT_REPLY' });
  await expect(page.getByTestId('streaming-status-panel'), '切换会话后不得串入上一会话的展开面板').toHaveCount(0);
  expect(await messageList(page).innerText()).not.toContain('B21_AFTER_OVERFLOW_THINK');

  srv.touchGate(ws.name, 'finish');
  await srv.stopAllChats();

  // ② 纯连接中（零思考零工具）：不提供空展开面板
  const wsConn = srv.createWorkspace('ui-b21-conn');
  const sessConn = srv.writeSession(wsConn, { title: 'B21纯连接中边界' });
  await bootApp(page, srv.base);
  await openSessionByTitle(page, sessConn.title, { workspaceName: wsConn.name, waitText: 'R361A_INIT_REPLY' });
  srv.setScenario(wsConn.name, { mode: 'connect-only' });
  await sendIdleMessage(page, 'B21 纯连接中零思考零工具');
  await waitFor(() => srv.hasFlag(wsConn.name, 'connect-only-ready'), 15_000);
  await page.waitForTimeout(400);
  await expect(page.getByTestId('streaming-status-toggle'), '纯连接中零思考零工具时不得提供空展开按钮').toHaveCount(0);
  await expect(page.getByTestId('streaming-status-panel'), '纯连接中不得渲染空展开面板').toHaveCount(0);
  srv.touchGate(wsConn.name, 'finish');
  await srv.stopAllChats();

  // ③ 纯聊天模式：不提供空展开面板或工作组展开
  const wsPure = srv.createWorkspace('ui-b21-pure');
  const sessPure = srv.writeSession(wsPure, { title: 'B21纯聊天模式边界' });
  await bootApp(page, srv.base);
  await openSessionByTitle(page, sessPure.title, { workspaceName: wsPure.name, waitText: 'R361A_INIT_REPLY' });
  await page.keyboard.press(`${MOD_KEY}+Shift+C`);
  await expect(page.locator('html'), '须切换到纯聊天模式').toHaveAttribute('data-chat-mode', 'pure', { timeout: 6_000 });
  srv.setScenario(wsPure.name, { mode: 'only-thinking-tool' });
  await sendIdleMessage(page, 'B21 纯聊天不展开思考');
  await waitFor(() => srv.hasFlag(wsPure.name, 'b18-think-only-ready'), 15_000);
  srv.touchGate(wsPure.name, 'b18-tool');
  await waitFor(() => srv.hasFlag(wsPure.name, 'b18-live-ready'), 15_000);
  await page.waitForTimeout(400);
  await expect(page.getByTestId('streaming-status-toggle'), '纯聊天模式下不得呈现可展开状态行按钮').toHaveCount(0);
  await expect(page.locator('[data-work-group-head]'), '纯聊天模式下不得呈现工作组展开头行').toHaveCount(0);
  srv.touchGate(wsPure.name, 'finish');
});

test('T22 [B22] 跨平台快捷键修饰键、桌面小分屏与移动端双按钮折叠零横向溢出、键盘 Enter/Space 展开状态行无障碍', async ({ page }) => {
  test.skip(Boolean(WIN_SDK_FAKE_CLI_SKIP), String(WIN_SDK_FAKE_CLI_SKIP || ''));
  await srv.api('PUT', '/api/prefs/busy-send-mode', { value: 'queue' });

  const ws = srv.createWorkspace('ui-b22');
  const sess = srv.writeSession(ws, { title: 'B22跨视口与键盘无障碍' });
  await bootApp(page, srv.base);
  await openSessionByTitle(page, sess.title, { workspaceName: ws.name, waitText: 'R361A_INIT_REPLY' });

  srv.setScenario(ws.name, { mode: 'only-thinking-tool' });
  await sendIdleMessage(page, 'B22 跨视口与键盘展开');
  await waitFor(() => srv.hasFlag(ws.name, 'b18-think-only-ready'), 15_000);

  // ① 宽屏（1440px）下主次双按钮可见且含完整文字与 aria-label
  const primary = page.getByTestId('composer-busy-primary-btn').first();
  const secondary = page.getByTestId('composer-busy-secondary-btn').first();
  await expect(primary).toBeVisible({ timeout: 8_000 });
  await expect(secondary).toBeVisible({ timeout: 8_000 });

  // ② 桌面小分屏（440px）与移动端（390px）：主次双按钮自动折叠文字、具备完整 aria-label 且零横向溢出
  for (const vp of [{ width: 440, height: 820, name: '桌面小分屏 440px' }, { width: 390, height: 844, name: '移动端 390px' }]) {
    await page.setViewportSize({ width: vp.width, height: vp.height });
    await page.waitForTimeout(200);
    await expect(primary, `${vp.name} 主按钮须保持可见`).toBeVisible();
    await expect(secondary, `${vp.name} 次按钮须保持可见`).toBeVisible();
    const pAria = ((await primary.getAttribute('aria-label')) || (await primary.getAttribute('title')) || '').trim();
    const sAria = ((await secondary.getAttribute('aria-label')) || (await secondary.getAttribute('title')) || '').trim();
    expect(pAria.length, `${vp.name} 主按钮须带完整 aria-label/title`).toBeGreaterThan(0);
    expect(sAria.length, `${vp.name} 次按钮须带完整 aria-label/title`).toBeGreaterThan(0);

    const pBox = await measureBox(primary, `${vp.name} 主按钮`);
    const sBox = await measureBox(secondary, `${vp.name} 次按钮`);
    expect(pBox.x + pBox.width, `${vp.name} 主按钮不得超出视口右边界`).toBeLessThanOrEqual(vp.width + 2);
    expect(sBox.x + sBox.width, `${vp.name} 次按钮不得超出视口右边界`).toBeLessThanOrEqual(vp.width + 2);

    const overflow = await page.evaluate(() => {
      const comp = document.querySelector('[data-cgui="composer"]');
      return {
        docOverflow: document.documentElement.scrollWidth - window.innerWidth,
        compOverflow: comp ? (comp.scrollWidth - comp.clientWidth) : 0,
      };
    });
    expect(overflow.docOverflow, `${vp.name} 整页须零横向溢出: ${JSON.stringify(overflow)}`).toBeLessThanOrEqual(2);
    expect(overflow.compOverflow, `${vp.name} 输入区须零横向溢出: ${JSON.stringify(overflow)}`).toBeLessThanOrEqual(2);
  }

  // 恢复宽屏
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.waitForTimeout(150);

  // ③ 键盘无障碍：聚焦实时状态行入口，Enter 展开、Space 收起
  const trigger = liveExpandTrigger(page);
  await expect(trigger).toBeVisible({ timeout: 8_000 });
  await trigger.focus();
  await expect(trigger).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(trigger, '键盘 Enter 须展开实时过程状态行').toHaveAttribute('aria-expanded', 'true', { timeout: 6_000 });
  await page.keyboard.press('Space');
  await expect(trigger, '键盘 Space 须收起实时过程状态行').toHaveAttribute('aria-expanded', 'false', { timeout: 6_000 });

  // ④ 兼容 Ctrl+Enter 与 Meta+Enter 备选快捷键（跨 Windows / macOS 习惯）
  const box = composerBox(page);
  await box.fill('B22_CTRL_ENTER_TEST');
  await box.press('Control+Enter');
  await box.fill('B22_META_ENTER_TEST');
  await box.press('Meta+Enter');
  await expect.poll(() => srv.stdinLog(ws.name).some((e) => e.text === 'B22_CTRL_ENTER_TEST' || e.text === 'B22_META_ENTER_TEST'), {
    message: 'Ctrl+Enter / Meta+Enter 须可正常触发运行中备选并入/发送动作',
    timeout: 10_000,
  }).toBe(true);

  srv.touchGate(ws.name, 'finish');
});
