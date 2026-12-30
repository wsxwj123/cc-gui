// r361a-rollback-queue-steer-think 纯黑盒 UI 验收（一）：T05, T06, T16, T17
// 覆盖 B05（SESSION_MESSAGE_STARTED_UNPERSISTED 6秒重试/精准文案/防队列撕裂）、
// B06（真实并发写入 SESSION_CHANGED 文案）+ B15-UI（未完成工具链并入回退界面零残留）、
// B16（实时并入气泡回滚 + 跨落盘编辑重发）、B17（工作区文件保护确认框 + 3 项禁用操作）
import fs from 'node:fs';
import {
  isoAt,
  newUuid,
  sleep,
  startIsolatedServer,
  waitFor,
  WIN_SDK_FAKE_CLI_SKIP,
} from './helpers/r361a-harness.mjs';
import {
  allowExpectedConsoleError,
  bootApp,
  composerBox,
  ensureQueueExpanded,
  expect,
  messageList,
  openRollbackMenu,
  openSessionByTitle,
  pickRollbackItem,
  sendIdleMessage,
  stopBtn,
  test,
  urlMatchesPath,
  userCards,
} from './helpers/ui-helpers.mjs';

let srv;

test.beforeAll(async () => {
  srv = await startIsolatedServer({ tag: 'ui-rollback-steer', enableFakeCloudflared: false });
});

test.afterEach(async () => {
  if (srv) await srv.stopAllChats();
});

test.afterAll(async () => {
  if (srv) await srv.stop();
});

test('T05 [B05] 前端遇 409 SESSION_MESSAGE_STARTED_UNPERSISTED 自动重试约6秒不误撤后方排队、耗尽精确文案；重试成功触发补撤与核对态防撕裂', async ({ page }) => {
  test.skip(Boolean(WIN_SDK_FAKE_CLI_SKIP), String(WIN_SDK_FAKE_CLI_SKIP || ''));
  allowExpectedConsoleError(page, /409|Conflict|SESSION_MESSAGE_STARTED_UNPERSISTED/i);

  const ws = srv.createWorkspace('ui-b05');
  const sess = srv.writeSession(ws, { title: 'B05错误码拆分与队列防撕裂' });
  await bootApp(page, srv.base);
  await openSessionByTitle(page, sess.title, { workspaceName: ws.name, waitText: 'R361A_INIT_REPLY' });

  // ── 场景 ①：命令行已开始处理但超过重试窗仍未落盘 -> 重试约 6 秒、不误撤后方排队、精准展示新错误文案 ──
  srv.setScenario(ws.name, { mode: 'fast', rowDelayMs: 12_000, chunkCount: 2, chunkIntervalMs: 50 });
  const trimCommits = [];
  const withdrawCalls = [];
  await page.route((u) => urlMatchesPath(u.toString(), `/api/sessions/${sess.sid}/trim`), async (route) => {
    const body = route.request().postDataJSON?.() || {};
    if (!body.dryRun) trimCommits.push({ at: Date.now(), body });
    await route.continue();
  });
  await page.route((u) => urlMatchesPath(u.toString(), '/api/chat/queue/withdraw'), async (route) => {
    withdrawCalls.push(route.request().postDataJSON?.() || {});
    await route.continue();
  });

  await sendIdleMessage(page, 'B05_STARTED_UNPERSISTED_Q1');
  await expect(stopBtn(page)).toBeVisible({ timeout: 15_000 });
  await waitFor(() => srv.hasFlag(ws.name, 'row-delayed'), 10_000);

  // 在后方排入一条正常排队消息
  const box = composerBox(page);
  await box.fill('B05_TRAILING_QUEUED_Q2');
  await box.press('Enter');
  const qItems = await ensureQueueExpanded(page);
  await expect(qItems.filter({ hasText: 'B05_TRAILING_QUEUED_Q2' }), '后方排队消息须进入排队栏').toHaveCount(1, { timeout: 10_000 });

  // 点击第 1 条消息「仅回退消息」
  await pickRollbackItem(page, 'B05_STARTED_UNPERSISTED_Q1', /仅回退消息/);

  // 等待重试窗口（最长约 6 秒）耗尽并展示精确拆分文案
  const expectedNotice = '原因：命令行已开始处理这条消息，但会话记录中尚未落盘。请稍等几秒或刷新会话后再试。';
  await expect(page.locator('body'), `重试耗尽后须精准展示新错误文案「${expectedNotice}」`).toContainText(expectedNotice, { timeout: 15_000 });
  expect(await page.locator('body').innerText(), '不得误报 SESSION_CHANGED 的「还在写入新内容」文案').not.toContain('还在写入新内容');
  expect(trimCommits.length, '收到 SESSION_MESSAGE_STARTED_UNPERSISTED 后前端须执行多次短时自动重试').toBeGreaterThanOrEqual(2);
  // 后方正常排队消息不得被误撤
  await expect(qItems.filter({ hasText: 'B05_TRAILING_QUEUED_Q2' }), '回退失败时后方正常排队消息须保留不被误撤').toHaveCount(1);
  expect(withdrawCalls.length, '提交 409 失败时不得误调 /api/chat/queue/withdraw 撤回后方排队').toBe(0);

  srv.abortWs(ws.name);
  await srv.stopAllChats();

  // ── 场景 ②：在途未落盘目标提交成功且后方既有已交付排队项又有本地待发项 -> 补撤已交付项并同步清除本地待发项；撤回未确认转核对态 ──
  const ws2 = srv.createWorkspace('ui-b05b');
  const sess2 = srv.writeSession(ws2, { title: 'B05B在途补撤与核对态' });
  await srv.api('PUT', '/api/prefs/busy-send-mode', { value: 'queue' });
  srv.setScenario(ws2.name, { mode: 'slow', chunkCount: 40, chunkIntervalMs: 300 });
  await bootApp(page, srv.base);
  await openSessionByTitle(page, sess2.title, { workspaceName: ws2.name, waitText: 'R361A_INIT_REPLY' });

  const withdraws2 = [];
  let forceUnknownOnce = true;
  await page.route((u) => urlMatchesPath(u.toString(), '/api/chat/queue/withdraw'), async (route) => {
    const body = route.request().postDataJSON?.() || {};
    withdraws2.push(body);
    if (forceUnknownOnce && Array.isArray(body.uuids) && body.uuids.length > 0) {
      forceUnknownOnce = false;
      // 模拟撤回返回未确认（unknown），验证前端转入核对态而非静默丢弃
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ ok: true, beforeHandoff: [], cancelled: [], started: [], unknown: body.uuids }),
      });
    }
    return route.continue();
  });

  await sendIdleMessage(page, 'B05B_MAIN_TURN');
  await expect(stopBtn(page)).toBeVisible({ timeout: 15_000 });

  // 并入一条在途未落盘目标（无工具边界，留在命令行队列中）
  const box2 = composerBox(page);
  await box2.fill('B05B_INFLIGHT_TARGET');
  await box2.press('ControlOrMeta+Enter');
  await waitFor(() => srv.stdinLog(ws2.name).some((e) => e.text === 'B05B_INFLIGHT_TARGET'), 15_000);

  // 后方再排一条已交付排队项
  await box2.fill('B05B_AFTER_DELIVERED');
  await box2.press('Enter');
  const qItems2 = await ensureQueueExpanded(page);
  await expect(qItems2.filter({ hasText: 'B05B_AFTER_DELIVERED' })).toHaveCount(1, { timeout: 10_000 });
  await waitFor(() => srv.stdinLog(ws2.name).some((e) => e.text === 'B05B_AFTER_DELIVERED'), 15_000);

  // 回滚在途目标 -> 提交成功后对后方已交付项触发 /api/chat/queue/withdraw 补撤；因返回 unknown 须保留在排队栏核对态而非静默丢失
  srv.setScenario(ws2.name, { mode: 'fast', chunkCount: 2, chunkIntervalMs: 40 });
  await pickRollbackItem(page, 'B05B_INFLIGHT_TARGET', /仅回退消息/);
  await expect.poll(() => withdraws2.length, { message: '在途未落盘回退成功后须调用 POST /api/chat/queue/withdraw 补撤后续已交付排队项', timeout: 15_000 }).toBeGreaterThanOrEqual(1);
  // 确认未静默丢弃（未确认项进入核对态留在界面提示或待核对）
  await expect(page.locator('body')).toContainText(/核对|未确认|仍在|排队/, { timeout: 8_000 });
  srv.abortWs(ws2.name);
});

test('T06 [B06 / B15-UI] 真正并发写入冲突仍精准提示 SESSION_CHANGED；未完成工具链并入回退后界面零残留未完成回复', async ({ page }) => {
  test.skip(Boolean(WIN_SDK_FAKE_CLI_SKIP), String(WIN_SDK_FAKE_CLI_SKIP || ''));
  allowExpectedConsoleError(page, /409|Conflict|SESSION_CHANGED/i);

  // ① B06：提交阶段校验进程退出期间出现新带编号记录（writeUuidLineOnExit）-> 真实后端持续返回 409 SESSION_CHANGED，重试耗尽精准展示文案
  const ws = srv.createWorkspace('ui-b06');
  const sess = srv.writeSession(ws, {
    title: 'B06并发冲突文案验证',
    buildLines: ({ mk, u0, a0 }) => {
      const u2 = newUuid();
      const a2 = newUuid();
      return {
        u2, a2,
        recs: [
          mk.user(u0, null, 'B06 第一轮问', isoAt(1, 0)),
          mk.asst(a0, u0, 'B06 第一轮答', isoAt(1, 5)),
          mk.user(u2, a0, 'B06 第二轮目标问', isoAt(2, 0)),
          mk.asst(a2, u2, 'B06 第二轮目标答', isoAt(2, 5)),
        ],
      };
    },
  });

  await bootApp(page, srv.base);
  await openSessionByTitle(page, sess.title, { workspaceName: ws.name, waitText: 'B06 第二轮目标答' });

  srv.setScenario(ws.name, { mode: 'fast', chunkCount: 2, chunkIntervalMs: 30, writeUuidLineOnExit: true });
  let saw409Changed = false;
  page.on('response', async (resp) => {
    if (resp.request().method() === 'POST' && urlMatchesPath(resp.url(), `/api/sessions/${sess.sid}/trim`) && resp.status() === 409) {
      const j = await resp.json().catch(() => null);
      if (j?.code === 'SESSION_CHANGED') saw409Changed = true;
    }
  });

  await pickRollbackItem(page, 'B06 第二轮目标问', /仅回退消息/);
  const changedMsg = '原因：裁剪时会话记录还在写入新内容。稍等几秒再点一次回滚。';
  await expect(page.locator('body'), `真实并发冲突耗尽重试后须精准展示「${changedMsg}」`).toContainText(changedMsg, { timeout: 15_000 });
  expect(saw409Changed, '后端须真实返回 409 SESSION_CHANGED').toBe(true);

  // ② B15-UI：并入消息前存在连续未回答工具调用回复，界面点「仅回退消息」提交成功后零残留被裁掉的未完成回复
  const ws15 = srv.createWorkspace('ui-b15');
  const steerSrc = newUuid();
  const sess15 = srv.writeSession(ws15, {
    title: 'B15未完成工具链界面零残留',
    buildLines: ({ mk, u0 }) => {
      const tu1 = newUuid();
      const tr1 = newUuid();
      const un1 = newUuid();
      const un2 = newUuid();
      const att = newUuid();
      const aFinal = newUuid();
      return {
        tu1, tr1, un1, un2, att, aFinal,
        recs: [
          mk.user(u0, null, 'B15UI 主提问', isoAt(1, 0)),
          mk.toolUse(tu1, u0, 'toolu_b15ui_ok', isoAt(1, 1), { input: { command: 'echo B15UI_KEPT_TOOL' } }),
          mk.toolResult(tr1, tu1, 'toolu_b15ui_ok', isoAt(1, 2)),
          mk.toolUse(un1, tr1, 'toolu_b15ui_drop1', isoAt(1, 3), { preBlocks: [{ type: 'text', text: 'B15UI_UNFINISHED_REPLY_1_MUST_VANISH' }], input: { command: 'echo drop1' } }),
          mk.toolUse(un2, un1, 'toolu_b15ui_drop2', isoAt(1, 4), { preBlocks: [{ type: 'text', text: 'B15UI_UNFINISHED_REPLY_2_MUST_VANISH' }], input: { command: 'echo drop2' } }),
          mk.queued(att, un2, steerSrc, 'B15UI 已并入目标消息', isoAt(1, 5)),
          mk.asst(aFinal, att, 'B15UI_OLD_FINAL_REPLY_MUST_VANISH', isoAt(1, 6)),
        ],
      };
    },
  });

  srv.setScenario(ws15.name, { mode: 'fast', chunkCount: 2, chunkIntervalMs: 40, textPrefix: 'B15UI_RESENT_OK_' });
  await bootApp(page, srv.base);
  await openSessionByTitle(page, sess15.title, { workspaceName: ws15.name, waitText: 'B15UI_OLD_FINAL_REPLY_MUST_VANISH' });

  await pickRollbackItem(page, 'B15UI 已并入目标消息', /仅回退消息/);
  await expect(messageList(page), '回退并重发后须出现新回复').toContainText('B15UI_RESENT_OK_', { timeout: 25_000 });
  const listText = await messageList(page).innerText();
  expect(listText, '界面不得残留第1条已被裁掉的未完成工具调用回复').not.toContain('B15UI_UNFINISHED_REPLY_1_MUST_VANISH');
  expect(listText, '界面不得残留第2条已被裁掉的未完成工具调用回复').not.toContain('B15UI_UNFINISHED_REPLY_2_MUST_VANISH');
  expect(listText, '界面不得残留旧并入后的最终回复').not.toContain('B15UI_OLD_FINAL_REPLY_MUST_VANISH');
});

test('T16 [B16] 运行中实时并入气泡回滚（不报 SESSION_VIEW_STALE、截断界面并重发）+ 跨落盘「编辑后重发」精准命中无残留', async ({ page }) => {
  test.skip(Boolean(WIN_SDK_FAKE_CLI_SKIP), String(WIN_SDK_FAKE_CLI_SKIP || ''));

  const ws = srv.createWorkspace('ui-b16');
  const sess = srv.writeSession(ws, { title: 'B16实时并入回滚与跨落盘编辑' });
  await srv.api('PUT', '/api/prefs/busy-send-mode', { value: 'queue' });
  await bootApp(page, srv.base);
  await openSessionByTitle(page, sess.title, { workspaceName: ws.name, waitText: 'R361A_INIT_REPLY' });

  // ── ① 回合运行中并入消息 S1，消息刚落盘但本轮未结束，点击实时并入气泡「仅回退消息」 ──
  srv.setScenario(ws.name, { mode: 'tool-hold', postFoldMode: 'hold-after-fold', afterSteerMs: 250 });
  await sendIdleMessage(page, 'B16 主提问第一轮');
  await waitFor(() => srv.hasFlag(ws.name, 'tool-holding'), 15_000);

  const box = composerBox(page);
  await box.fill('B16_LIVE_STEER_ROLLBACK');
  await box.press('ControlOrMeta+Enter');
  await waitFor(() => srv.hasFlag(ws.name, 'post-fold-holding'), 15_000);
  await expect(userCards(page).filter({ hasText: 'B16_LIVE_STEER_ROLLBACK' }), '实时并入气泡须可见').toHaveCount(1, { timeout: 10_000 });
  await expect(stopBtn(page), '本轮此时仍在运行中').toBeVisible();

  // 切快模式供自动重发使用，然后点击实时并入气泡「仅回退消息」
  srv.setScenario(ws.name, { mode: 'fast', chunkCount: 2, chunkIntervalMs: 40, textPrefix: 'B16_RESENT_LIVE_' });
  await pickRollbackItem(page, 'B16_LIVE_STEER_ROLLBACK', /仅回退消息/);

  await expect(messageList(page), '实时并入气泡回退后须自动重发并完成回复').toContainText('B16_RESENT_LIVE_', { timeout: 30_000 });
  const bodyAfter1 = await page.locator('body').innerText();
  expect(bodyAfter1, '不得报 SESSION_VIEW_STALE 或「会话里有页面还没显示的新内容」').not.toMatch(/SESSION_VIEW_STALE|页面还没显示的新内容|会话记录裁剪失败/);
  await expect(page.locator('[data-testid="queue-item"]'), '排队栏须零残留').toHaveCount(0);
  await expect(userCards(page).filter({ hasText: 'B16_LIVE_STEER_ROLLBACK' }), '界面上并入消息仅剩重发后的 1 个气泡').toHaveCount(1);

  // ── ② 跨落盘「编辑后重发」：在途并入气泡点击「重新编辑」，待其落盘后再修改提交 ──
  const ws2 = srv.createWorkspace('ui-b16b');
  const sess2 = srv.writeSession(ws2, { title: 'B16B跨落盘编辑重发' });
  await bootApp(page, srv.base);
  await openSessionByTitle(page, sess2.title, { workspaceName: ws2.name, waitText: 'R361A_INIT_REPLY' });

  // 先让 tool-hold 挂起在手动 gate 上，使得并入消息先以在途气泡渲染、点击重新编辑后再放行落盘
  srv.setScenario(ws2.name, { mode: 'tool-hold', postFoldMode: 'hold-after-fold', afterSteerMs: 60_000 });
  await sendIdleMessage(page, 'B16B 主提问');
  await waitFor(() => srv.hasFlag(ws2.name, 'tool-holding'), 15_000);

  const box2 = composerBox(page);
  await box2.fill('B16B_STEER_BEFORE_EDIT');
  await box2.press('ControlOrMeta+Enter');
  await expect(userCards(page).filter({ hasText: 'B16B_STEER_BEFORE_EDIT' }), '在途并入气泡须立即可见').toHaveCount(1, { timeout: 10_000 });

  // 趁它还在途未落盘，点「编辑后重发」把原文回填进输入框
  await pickRollbackItem(page, 'B16B_STEER_BEFORE_EDIT', /编辑后重发/);
  await expect(box2, '「编辑后重发」须回填并入消息原文').toHaveValue('B16B_STEER_BEFORE_EDIT', { timeout: 10_000 });

  // 此时放行工具边界并让该条消息落盘为历史 queued_command（模拟编辑期间落盘）
  srv.touchGate(ws2.name, 'tool');
  await waitFor(() => srv.hasFlag(ws2.name, 'folded'), 15_000);
  srv.touchGate(ws2.name, 'finish');
  await expect(stopBtn(page), '等待原回合落盘结束').toHaveCount(0, { timeout: 20_000 });

  // 修改文本并按 Enter 提交 -> 须精准命中已落盘孪生记录完成回退与新文本发送
  srv.setScenario(ws2.name, { mode: 'fast', chunkCount: 2, chunkIntervalMs: 40, textPrefix: 'B16B_EDITED_OK_' });
  await box2.fill('B16B_STEER_AFTER_EDIT');
  await box2.press('Enter');

  // 若弹出无文件备份确认框则确认仅回退对话
  const confirmBtn = page.locator('[role="dialog"], [role="alertdialog"], dialog[open]')
    .getByRole('button', { name: /只回退对话|确认|继续|发送/ })
    .first();
  if (await confirmBtn.isVisible({ timeout: 2500 }).catch(() => false)) {
    await confirmBtn.click();
  }

  await expect(messageList(page), '编辑重发后须收到新回复').toContainText('B16B_EDITED_OK_', { timeout: 25_000 });
  await expect(userCards(page).filter({ hasText: 'B16B_STEER_BEFORE_EDIT' }), '原并入气泡须被彻底移除零残留').toHaveCount(0);
  await expect(userCards(page).filter({ hasText: 'B16B_STEER_AFTER_EDIT' }), '修改后的新气泡恰好 1 个').toHaveCount(1);
});

test('T17 [B17] 已并入消息回滚菜单边界：3 项禁用操作灰显带说明、「回退消息和文件」确认仅回退对话且保护主提问修改的工作区文件', async ({ page }) => {
  test.skip(Boolean(WIN_SDK_FAKE_CLI_SKIP), String(WIN_SDK_FAKE_CLI_SKIP || ''));
  allowExpectedConsoleError(page, /404|MESSAGE_NOT_FOUND/i);

  const ws = srv.createWorkspace('ui-b17', { initGit: true });
  const steerSrc = newUuid();
  // 模拟主提问在并入之前正常修改了工作区文件 note.txt
  const modifiedNote = 'v0\nMAIN_TURN_IMPORTANT_WORK_MUST_STAY\n';
  fs.writeFileSync(ws.note, modifiedNote, 'utf8');

  const sess = srv.writeSession(ws, {
    title: 'B17已并入文件保护与禁用菜单',
    buildLines: ({ mk, u0 }) => {
      const tu = newUuid();
      const tr = newUuid();
      const att = newUuid();
      const a2 = newUuid();
      return {
        att, a2,
        recs: [
          mk.user(u0, null, 'B17 主提问修改了文件', isoAt(1, 0)),
          mk.toolUse(tu, u0, 'toolu_b17_edit', isoAt(1, 2), { name: 'Edit', input: { file_path: ws.note } }),
          mk.toolResult(tr, tu, 'toolu_b17_edit', isoAt(1, 4), { content: 'updated note.txt' }),
          mk.queued(att, tr, steerSrc, 'B17 已并入的补充消息', isoAt(1, 5)),
          mk.asst(a2, att, 'B17_OLD_STEER_REPLY', isoAt(1, 6)),
        ],
      };
    },
  });

  await bootApp(page, srv.base);
  await openSessionByTitle(page, sess.title, { workspaceName: ws.name, waitText: 'B17_OLD_STEER_REPLY' });

  // 确认该气泡带「已并入」徽标
  const steerCard = userCards(page).filter({ hasText: 'B17 已并入的补充消息' }).last();
  await expect(steerCard.getByText('已并入', { exact: true }), '已并入气泡须带「已并入」徽标').toBeVisible({ timeout: 8_000 });

  // 打开回滚菜单，检验 3 项禁用操作与「回退消息和文件」副文案
  await openRollbackMenu(page, 'B17 已并入的补充消息');

  for (const disabledName of [/只还原文件/, /压缩此前对话/, /总结后回退到此处/]) {
    const item = page.getByRole('button', { name: disabledName }).and(page.locator('button')).first();
    await expect(item, `已并入消息菜单须渲染禁用项 ${disabledName}`).toBeVisible({ timeout: 5_000 });
    await expect(item, `${disabledName} 对已并入消息须处于禁用态`).toBeDisabled();
    const titleOrText = `${(await item.getAttribute('title')) || ''} ${await item.innerText()}`;
    expect(titleOrText.length, `${disabledName} 禁用态须附原因提示`).toBeGreaterThan(6);
  }

  const bothBtn = page.getByRole('button', { name: /回退消息和文件/ }).and(page.locator('button')).first();
  await expect(bothBtn).toBeVisible();
  await expect(bothBtn, '「回退消息和文件」菜单副文案须标明仅回退此条并入后的对话，不回退工作区文件').toContainText(/仅回退此条并入后的对话|不回退工作区文件/);

  // 点击「回退消息和文件」-> 弹出无单独文件备份确认提示 -> 点「只回退对话」
  srv.setScenario(ws.name, { mode: 'fast', chunkCount: 2, chunkIntervalMs: 40, textPrefix: 'B17_DIALOG_ONLY_OK_' });
  await bothBtn.click();

  const dlg = page.locator('[role="dialog"], [role="alertdialog"], dialog[open]').last();
  await expect(dlg, '点击「回退消息和文件」须弹出无文件备份确认框').toBeVisible({ timeout: 8_000 });
  const dlgText = await dlg.innerText();
  expect(dlgText, '确认框须说明无单独文件备份、只能回退对话且工作区文件不会改动').toContain('这条消息没有单独的文件备份');
  expect(dlgText).toContain('工作区文件不会改动');

  await dlg.getByRole('button', { name: '只回退对话', exact: true }).click();
  await expect(messageList(page), '确认「只回退对话」后须完成回退并自动重发').toContainText('B17_DIALOG_ONLY_OK_', { timeout: 25_000 });
  expect(fs.readFileSync(ws.note, 'utf8'), '主提问在并入之前修改的工作区文件必须原样保留，绝不可误删或还原').toBe(modifiedNote);
});
