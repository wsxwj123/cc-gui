// r384-empty-notice-wrap-archive-buttons 纯黑盒验收（T01–T06）
// 只通过页面观测（[data-cgui="message-list"] 文本、按钮文案/role、几何位置）与页面侧 HTTP 拦截（公开接口边界）观测，不导入内部模块、不断言内部状态。
import { test, expect } from '@playwright/test';
import { startIsolatedServer, bootApp } from './helpers/harness.mjs';

const EMPTY_NOTE = '没有返回任何内容';
const sse = (obj) => `data: ${JSON.stringify(obj)}\n\n`;

async function openSeededSession(page, base, wsName, title, expectText = '收到。') {
  await bootApp(page, base);
  const projRow = page.locator('[data-cgui="project-row"]').filter({ hasText: wsName }).first();
  await expect(projRow, `侧栏应有工作区 ${wsName}`).toBeVisible({ timeout: 20_000 });
  if ((await projRow.getAttribute('aria-expanded')) !== 'true') await projRow.click();
  const row = page.locator('[data-cgui="session-row"]').filter({ hasText: title }).first();
  await expect(row, `侧栏应有会话 ${title}`).toBeVisible({ timeout: 15_000 });
  await row.click();
  await expect(page.locator('[data-cgui="message-list"]').first()).toContainText(expectText, { timeout: 15_000 });
}

async function sendInComposer(page, text) {
  const box = page.locator('textarea').last();
  await expect(box).toBeVisible({ timeout: 15_000 });
  await box.fill(text);
  await box.press('Enter');
}

// 连续取样对话区文本：见到 EMPTY_NOTE 记 sawEmpty；until(text) 成立即提前结束。
async function watchMessageList(page, { until = null, timeoutMs = 12_000, stepMs = 80 } = {}) {
  const list = page.locator('[data-cgui="message-list"]').first();
  const end = Date.now() + timeoutMs;
  let sawEmpty = false;
  let hit = false;
  let text = '';
  while (Date.now() < end) {
    text = await list.innerText().catch(() => text);
    if (text.includes(EMPTY_NOTE)) sawEmpty = true;
    if (until && until(text)) { hit = true; break; }
    await page.waitForTimeout(stepMs);
  }
  text = await list.innerText().catch(() => text);
  if (text.includes(EMPTY_NOTE)) sawEmpty = true;
  if (until && until(text)) hit = true;
  return { sawEmpty, hit, text };
}

// 页面侧拦截聊天回合：POST /api/chat 返回指定 pid；GET /api/chat/<pid>/stream 由 streamBody 按第几次连接给出 SSE 文本。
async function mockChatTurn(page, { pid, sessionId, model = 'claude-sonnet-4-6', streamBody }) {
  await page.route(/\/api\/chat$/, (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ pid, sessionId, model }),
    });
  });
  await page.route(/\/api\/chat\/[^/?]+\/stream/, (route) => route.fulfill({
    status: 200,
    contentType: 'text/event-stream',
    body: streamBody(route),
  }));
}

// 打开第二会话为分屏窗格：悬停侧栏会话行 → 更多 → 分屏打开。
async function openInSplitPane(page, title) {
  const row = page.locator('[data-cgui="session-row"]').filter({ hasText: title }).first();
  await expect(row, `侧栏应有会话 ${title}`).toBeVisible({ timeout: 15_000 });
  await row.hover();
  const moreBtn = row.locator('[data-testid="session-actions-btn"], button[aria-label*="会话操作"], [data-testid="session-more-btn"], button[aria-label*="更多"]').first();
  await expect(moreBtn, '会话行悬停后应出现更多操作按钮').toBeVisible({ timeout: 8_000 });
  await moreBtn.click();
  const splitOpt = page.getByRole('button', { name: '分屏打开', exact: true }).or(page.getByText('分屏打开', { exact: true })).first();
  await expect(splitOpt, '更多菜单里应有「分屏打开」').toBeVisible({ timeout: 8_000 });
  await splitOpt.click();
  await expect(page.locator('[data-cgui="pane"]'), '分屏后应有两个窗格').toHaveCount(2, { timeout: 10_000 });
}

test.describe('r384 空回复误报、分屏正文溢出与侧栏归档按钮', () => {
  test('T01 [行为1] 流在首个内容到达前被掐断并自动重连：不得出现空回复提示，重连后正文照常显示', async ({ page }) => {
    const srv = await startIsolatedServer({ tag: 't01' });
    try {
      const ws = srv.createWorkspace('ws-r384-t01');
      const sess = srv.writeSession(ws, { title: 'R384_T01_断流会话', userText: '你好', assistantText: '收到。' });
      let streamCalls = 0;
      await mockChatTurn(page, {
        pid: 'r384-pid-t01',
        sessionId: sess.sid,
        streamBody: () => {
          streamCalls += 1;
          if (streamCalls === 1) return ': cut-before-any-content\n\n';
          const turnStartedAt = Date.now() - 500;
          return [
            sse({ type: 'replay_complete', turnStartedAt }),
            sse({ type: 'assistant', uuid: 'r384-a-t01', message: { id: 'msg_r384_t01', role: 'assistant', model: 'claude-sonnet-4-6', content: [{ type: 'text', text: 'R384_REPLY_AFTER_REATTACH' }] } }),
            sse({ type: 'result', subtype: 'success', is_error: false, result: 'R384_REPLY_AFTER_REATTACH', usage: { input_tokens: 80, output_tokens: 12 } }),
            sse({ type: 'done', exitCode: 0, procExited: false, keepAlive: true, turnEpoch: 1 }),
          ].join('');
        },
      });

      await openSeededSession(page, srv.base, ws.name, sess.title);
      await sendInComposer(page, 'R384_T01 提问：流断开会怎样');

      const res = await watchMessageList(page, { until: (t) => t.includes('R384_REPLY_AFTER_REATTACH'), timeoutMs: 15_000 });
      expect(streamCalls, '第一次流被掐断后客户端应自动重连（至少两次接流）').toBeGreaterThanOrEqual(2);
      expect(res.hit, `重连后正文应显示；当前对话区文本=${res.text.slice(0, 240)}`).toBe(true);
      expect(res.sawEmpty, '流被掐断并自动重连期间不得出现「provider 没有返回任何内容」提示').toBe(false);
    } finally {
      await srv.cleanup();
    }
  });

  test('T02 [行为2] 连接被另一连接接管前未收到任何内容：不得出现空回复提示', async ({ page }) => {
    const srv = await startIsolatedServer({ tag: 't02' });
    try {
      const ws = srv.createWorkspace('ws-r384-t02');
      const sess = srv.writeSession(ws, { title: 'R384_T02_接管会话', userText: '你好', assistantText: '收到。' });
      await mockChatTurn(page, {
        pid: 'r384-pid-t02',
        sessionId: sess.sid,
        streamBody: () => sse({ type: 'detached', reason: 'takeover' }),
      });

      await openSeededSession(page, srv.base, ws.name, sess.title);
      await sendInComposer(page, 'R384_T02 提问：被接管会怎样');

      const res = await watchMessageList(page, { until: null, timeoutMs: 3_500 });
      expect(res.sawEmpty, `连接被接管且接管前无任何内容时不得出现「provider 没有返回任何内容」提示；当前对话区文本=${res.text.slice(0, 240)}`).toBe(false);
    } finally {
      await srv.cleanup();
    }
  });

  test('T03 [行为3·回归] 正常结束且没有任何输出的回合：仍显示「provider 没有返回任何内容」提示', async ({ page }) => {
    const srv = await startIsolatedServer({ tag: 't03' });
    try {
      const ws = srv.createWorkspace('ws-r384-t03');
      const sess = srv.writeSession(ws, { title: 'R384_T03_空回复会话', userText: '你好', assistantText: '收到。' });
      await mockChatTurn(page, {
        pid: 'r384-pid-t03',
        sessionId: sess.sid,
        streamBody: () => [
          sse({ type: 'result', subtype: 'success', is_error: false, result: '', usage: { input_tokens: 50, output_tokens: 0 } }),
          sse({ type: 'done', exitCode: 0, procExited: false, keepAlive: true, turnEpoch: 1 }),
        ].join(''),
      });

      await openSeededSession(page, srv.base, ws.name, sess.title);
      await sendInComposer(page, 'R384_T03 提问：空回复');

      const res = await watchMessageList(page, { until: (t) => t.includes(EMPTY_NOTE) && t.includes('常见原因'), timeoutMs: 10_000 });
      expect(res.hit, `正常结束且零输出的回合应显示空回复提示；当前对话区文本=${res.text.slice(0, 240)}`).toBe(true);
      expect(res.text).toContain('会话上下文已满');
      expect(res.text).toContain('认证失败 401 或模型不存在');
    } finally {
      await srv.cleanup();
    }
  });

  test('T04 [行为4] 分屏后窗格内正文的长行内代码在窗格宽度内折行，消息区无横向溢出', async ({ page }) => {
    const srv = await startIsolatedServer({ tag: 't04' });
    try {
      await page.setViewportSize({ width: 1440, height: 900 });
      const ws = srv.createWorkspace('ws-r384-t04');
      const LONG_A = 'R384_assert_no_forbidden_calls_and_secret_leak_and_updates_and_zero_xss_continue';
      const LONG_B = 'R384_assert_no_secret_leak_and_zero_xss_and_continue_audit_check_two';
      const doc = [
        '检查结果如下，均为界面类改动：',
        '',
        `- 违规项 \`${LONG_A}\` 属于界面类改动。`,
        `- 另一项 \`${LONG_B}\` 同样需要处理。`,
        '',
        '以上是全部内容。',
      ].join('\n');
      const sessA = srv.writeSession(ws, { title: 'R384_T04_长串正文', userText: '检查一下', assistantText: doc });
      const sessB = srv.writeSession(ws, { title: 'R384_T04_分屏第二会话', userText: '你好', assistantText: '收到。' });

      await openSeededSession(page, srv.base, ws.name, sessA.title, '检查结果如下');
      await openInSplitPane(page, sessB.title);

      const panes = page.locator('[data-cgui="pane"]');
      const pane = panes.filter({ hasText: '检查结果如下' }).first();
      await expect(pane, '应有含长串正文的窗格').toBeVisible({ timeout: 10_000 });

      const m = await pane.evaluate((paneEl) => {
        const list = paneEl.querySelector('[data-cgui="message-list"]');
        const codes = Array.from(paneEl.querySelectorAll('.markdown-content code'));
        const paneRect = paneEl.getBoundingClientRect();
        const rects = codes.map((c) => c.getBoundingClientRect());
        return {
          paneWidth: paneRect.width,
          paneRight: paneRect.right,
          codeCount: codes.length,
          codeMaxRight: rects.length ? Math.max(...rects.map((r) => r.right)) : -1,
          listScrollWidth: list ? list.scrollWidth : -1,
          listClientWidth: list ? list.clientWidth : -1,
        };
      });
      expect(m.paneWidth, '分屏窗格应已变窄（小于 760px）').toBeLessThan(760);
      expect(m.codeCount, '夹具正文中的行内代码应已渲染').toBeGreaterThanOrEqual(2);
      expect(m.listScrollWidth, '分屏窗格内消息区不得出现横向溢出（scrollWidth ≤ clientWidth）').toBeLessThanOrEqual(m.listClientWidth + 1);
      expect(m.codeMaxRight, '行内代码片段的右缘不得越过窗格右边界').toBeLessThanOrEqual(m.paneRight + 0.5);
    } finally {
      await srv.cleanup();
    }
  });

  test('T05 [行为5·回归] 分屏后围栏代码块的超长行保持块内横向滚动、不折行，容器不撑破窗格', async ({ page }) => {
    const srv = await startIsolatedServer({ tag: 't05' });
    try {
      await page.setViewportSize({ width: 1440, height: 900 });
      const ws = srv.createWorkspace('ws-r384-t05');
      const LONG_LINE = `const R384_FENCED_LONG = "${'R384_fenced_block_no_space_'.repeat(10)}";`;
      const doc = ['代码如下：', '', '```js', LONG_LINE, '```', '', '结束。'].join('\n');
      const sessA = srv.writeSession(ws, { title: 'R384_T05_围栏代码', userText: '看代码', assistantText: doc });
      const sessB = srv.writeSession(ws, { title: 'R384_T05_分屏第二会话', userText: '你好', assistantText: '收到。' });

      await openSeededSession(page, srv.base, ws.name, sessA.title, '代码如下');
      await openInSplitPane(page, sessB.title);

      const pane = page.locator('[data-cgui="pane"]').filter({ hasText: '代码如下' }).first();
      await expect(pane, '应有含围栏代码块的窗格').toBeVisible({ timeout: 10_000 });

      const m = await pane.evaluate((paneEl) => {
        const list = paneEl.querySelector('[data-cgui="message-list"]');
        const body = paneEl.querySelector('.tc-code-body') || paneEl.querySelector('pre');
        const paneRect = paneEl.getBoundingClientRect();
        const bodyRect = body ? body.getBoundingClientRect() : null;
        return {
          paneWidth: paneRect.width,
          paneRight: paneRect.right,
          hasBody: Boolean(body),
          bodyRight: bodyRect ? bodyRect.right : -1,
          bodyScrollWidth: body ? body.scrollWidth : -1,
          bodyClientWidth: body ? body.clientWidth : -1,
          bodyWhiteSpace: body ? getComputedStyle(body).whiteSpace : '',
          listScrollWidth: list ? list.scrollWidth : -1,
          listClientWidth: list ? list.clientWidth : -1,
        };
      });
      expect(m.paneWidth, '分屏窗格应已变窄（小于 760px）').toBeLessThan(760);
      expect(m.hasBody, '围栏代码块应已渲染').toBe(true);
      expect(m.bodyWhiteSpace, '围栏代码块保持不折行（white-space: pre）').toBe('pre');
      expect(m.bodyScrollWidth, '超长行应在代码块内部横向滚动（scrollWidth > clientWidth）').toBeGreaterThan(m.bodyClientWidth);
      expect(m.bodyRight, '代码块容器右缘不得超过窗格右边界').toBeLessThanOrEqual(m.paneRight + 0.5);
      expect(m.listScrollWidth, '消息区不得因代码块出现横向溢出').toBeLessThanOrEqual(m.listClientWidth + 1);
    } finally {
      await srv.cleanup();
    }
  });

  test('T06 [行为6/7] 工作区分组下不显示「已归档 (N)」「返回活跃会话」按钮；顶栏视图菜单「仅看已归档」仍可切换', async ({ page }) => {
    const srv = await startIsolatedServer({ tag: 't06' });
    try {
      await page.setViewportSize({ width: 1440, height: 900 });
      const ws = srv.createWorkspace('ws-r384-t06');
      const active = srv.writeSession(ws, { title: 'R384_T06_活跃会话甲', userText: '你好', assistantText: '收到。' });
      const archived = srv.writeSession(ws, { title: 'R384_T06_已归档会话乙', userText: '你好', assistantText: '收到。' });
      const arc = await srv.api('POST', `/api/sessions/${archived.sid}/archive`, { projectHash: ws.hash, archived: true });
      expect(arc.status, `归档种子会话应成功，实际 ${arc.status}: ${arc.text}`).toBe(200);

      await bootApp(page, srv.base);
      const sidebar = page.locator('[data-cgui="sidebar"]').first();
      const projRow = page.locator('[data-cgui="project-row"]').filter({ hasText: ws.name }).first();
      await expect(projRow, `侧栏应有工作区 ${ws.name}`).toBeVisible({ timeout: 20_000 });
      if ((await projRow.getAttribute('aria-expanded')) !== 'true') await projRow.click();
      await expect(page.locator('[data-cgui="session-row"]').filter({ hasText: active.title }).first(), '活跃会话应列出').toBeVisible({ timeout: 15_000 });

      // 行为 6：工作区分组下不再出现两个归档按钮
      const archBtnCount = await sidebar.getByRole('button', { name: /^\s*已归档\s*[（(]\s*\d+\s*[)）]\s*$/ }).count();
      expect(archBtnCount, '侧栏工作区分组下不应再有「已归档 (N)」按钮').toBe(0);
      const backBtnCount = await sidebar.getByRole('button', { name: /^\s*(返回|回到)活跃会话\s*$/ }).count();
      expect(backBtnCount, '侧栏工作区分组下不应再有「返回活跃会话」按钮').toBe(0);

      // 行为 7：顶栏视图菜单的「仅看已归档」仍可切换归档视图
      const viewMenuBtn = page.locator('[data-testid="sidebar-view-menu-btn"]').first();
      const viewMenu = page.locator('[data-testid="sidebar-view-menu-popover"]');
      const onlyArchived = viewMenu.getByRole('button', { name: '仅看已归档', exact: true });
      await expect(viewMenuBtn, '侧栏顶栏应有视图菜单入口').toBeVisible({ timeout: 8_000 });
      await viewMenuBtn.click();
      await expect(onlyArchived, '视图菜单里应有「仅看已归档」').toBeVisible({ timeout: 8_000 });
      await onlyArchived.click();
      await page.keyboard.press('Escape');
      const archivedRow = page.locator('[data-cgui="session-row"]').filter({ hasText: archived.title }).first();
      await expect(archivedRow, '开启「仅看已归档」后应出现已归档会话行').toBeVisible({ timeout: 10_000 });

      await viewMenuBtn.click();
      await expect(onlyArchived, '再次打开视图菜单应能点「仅看已归档」').toBeVisible({ timeout: 8_000 });
      await onlyArchived.click();
      await page.keyboard.press('Escape');
      await expect(archivedRow, '关闭「仅看已归档」后已归档会话行应隐藏').toBeHidden({ timeout: 10_000 });
      await expect(page.locator('[data-cgui="session-row"]').filter({ hasText: active.title }).first(), '关闭后活跃会话行恢复显示').toBeVisible({ timeout: 10_000 });
    } finally {
      await srv.cleanup();
    }
  });
});
