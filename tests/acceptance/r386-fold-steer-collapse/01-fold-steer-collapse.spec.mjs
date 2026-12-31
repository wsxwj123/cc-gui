// r386-fold-steer-collapse 纯黑盒验收：思考/工具折叠条在「并入消息」与「回复完成」时的展开状态
// 只看页面可见状态：[data-work-group] 的 data-work-group-state / 头行 aria-expanded / 头行文案。
// 夹具：r361a 隔离后端 + 假命令行（fold-multi 等模式按闸门逐块流式输出思考、Read 工具、正文，并支持并入在工具边界吸收）。
import {
  isoAt,
  newUuid,
  startIsolatedServer,
  waitFor,
} from './helpers/r386-harness.mjs';
import {
  bootApp,
  composerBox,
  expect,
  messageList,
  openSessionByTitle,
  sendIdleMessage,
  stopBtn,
  test,
} from './helpers/ui-helpers.mjs';

let srv;

test.beforeAll(async () => {
  srv = await startIsolatedServer({ tag: 'fold-state', enableFakeCloudflared: false });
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

/** 页面上所有「思考和工具调用」折叠条（文档顺序）：状态、live 标记、头行 aria-expanded 与头行文案。 */
const snap = (page) => page.evaluate(() => [...document.querySelectorAll('[data-work-group]')].map((g) => {
  const h = g.querySelector('[data-work-group-head]');
  return {
    state: g.getAttribute('data-work-group-state'),
    live: g.getAttribute('data-work-group-live'),
    aria: h ? h.getAttribute('aria-expanded') : null,
    text: (h?.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 60),
  };
}));

/** 某组（按组内唯一文件名定位）当前状态；找不到返回 'missing'。 */
const stateOf = async (page, needle) => {
  const g = page.locator('[data-work-group]').filter({ hasText: needle }).first();
  if ((await g.count()) === 0) return 'missing';
  return await g.getAttribute('data-work-group-state');
};

/** 点击该组头行。 */
const clickHead = async (page, needle) => {
  const g = page.locator('[data-work-group]').filter({ hasText: needle }).first();
  await g.locator('[data-work-group-head]').first().click();
};

/** 断言该组处于指定状态（轮询到稳定）。 */
const expectState = async (page, needle, state, label) => {
  await expect.poll(async () => {
    const s = await stateOf(page, needle);
    if (s === 'open' || s === 'closed') {
      const aria = await page.locator('[data-work-group]').filter({ hasText: needle }).first()
        .locator('[data-work-group-head]').first().getAttribute('aria-expanded');
      return `${s}|${aria}`;
    }
    return s;
  }, { timeout: 10_000, message: label }).toBe(state === 'open' ? 'open|true' : 'closed|false');
};

/** 断言页面上全部折叠条都是折叠态（closed + aria-expanded=false）。 */
const expectAllClosed = async (page, label, { expectCount = null } = {}) => {
  await expect.poll(async () => {
    const list = await snap(page);
    if (expectCount != null && list.length !== expectCount) return `count=${list.length}`;
    const bad = list.map((g, i) => `${i}:${g.state}|${g.aria}|${g.text}`).filter((s) => !s.includes(':closed|false|'));
    return bad.length ? bad.join(' ; ') : 'all-closed';
  }, { timeout: 10_000, message: label }).toBe('all-closed');
};

/** 等页面上的折叠条数量至少为 n。 */
const waitGroups = async (page, n, label) => {
  await expect.poll(async () => (await snap(page)).length, { timeout: 20_000, message: label }).toBeGreaterThanOrEqual(n);
};

/** 在输入框输入并回车发送（运行中且 busy-send-mode=steer ⇒ 走并入）。 */
const steerViaEnter = async (page, text) => {
  const box = composerBox(page);
  await box.fill(text);
  await box.press('Enter');
};

/** 等假命令行写出某个标志文件；超时直接失败并带说明。 */
const expectFlag = async (ws, flag, timeoutMs, label) => {
  const ok = await waitFor(() => srv.hasFlag(ws.name, flag), timeoutMs);
  expect(ok, label).toBe(true);
};

/** 让本次测试里的运行中回车发送走「并入」。 */
const useSteerMode = async () => {
  const r = await srv.api('PUT', '/api/prefs/busy-send-mode', { value: 'steer' });
  expect(r.status, `设置 busy-send-mode=steer 应成功，实际 ${r.status}: ${r.text}`).toBe(200);
};

/** 准备一个正在流式输出多组思考/工具的会话并等到「并入前内容已就绪」。 */
async function startFoldRound(page, { tag, title, scenario, waitFlag = 'fold-pre-ready', minGroups = 2 } = {}) {
  const ws = srv.createWorkspace(`ws-${tag}`);
  const sess = srv.writeSession(ws, { title });
  await bootApp(page, srv.base);
  await openSessionByTitle(page, sess.title, { workspaceName: ws.name, waitText: 'R386_INIT_REPLY' });
  srv.setScenario(ws.name, scenario || { mode: 'fold-multi' });
  await sendIdleMessage(page, `R386_${tag}_START`);
  await expectFlag(ws, waitFlag, 20_000, '并入前内容应就绪（假命令行写出 fold-pre-ready 标志）');
  await waitGroups(page, minGroups, '并入前应已出现两组折叠条');
  return { ws, sess };
}

// ───────────────────────── 一、并入不改变折叠条的展开 / 折叠状态 ─────────────────────────

test('T01 [行为1] 并入过程中无人点开：原本折叠的组保持折叠，并入后新出现的组默认折叠', async ({ page }) => {
  await useSteerMode();
  const { ws } = await startFoldRound(page, { tag: 't01', title: 'R386_T01_并入保持折叠' });
  await expectAllClosed(page, '并入前两组都应折叠', { expectCount: 2 });

  await steerViaEnter(page, 'R386_T01_STEER');
  await expectFlag(ws, 'fold-post-ready', 25_000, '并入应被命令行吸收并继续输出（fold-post-ready）');
  await waitGroups(page, 3, '并入吸收后应出现并入后的新组');
  await page.waitForTimeout(500);
  await expectAllClosed(page, '并入后所有折叠条（原折叠的与并入后新出现的）都应保持折叠', { expectCount: 3 });
});

test('T02 [行为2/3] 并入前手动点开的组保持展开、手动折叠的保持折叠，并入后新出现的组默认折叠', async ({ page }) => {
  await useSteerMode();
  const { ws } = await startFoldRound(page, { tag: 't02', title: 'R386_T02_并入保留手动状态' });

  await clickHead(page, 'FOLD_PRE_READ_1.txt');
  await expectState(page, 'FOLD_PRE_READ_1.txt', 'open', '用户点开第一组后应展开');
  await clickHead(page, 'FOLD_PRE_READ_2.txt');
  await expectState(page, 'FOLD_PRE_READ_2.txt', 'open', '用户点开第二组后应展开');
  await clickHead(page, 'FOLD_PRE_READ_2.txt');
  await expectState(page, 'FOLD_PRE_READ_2.txt', 'closed', '用户再次点击第二组后应折叠');

  await steerViaEnter(page, 'R386_T02_STEER');
  await expectFlag(ws, 'fold-post-ready', 25_000, '并入应被命令行吸收并继续输出（fold-post-ready）');
  await waitGroups(page, 3, '并入吸收后应有并入后的新组');
  await page.waitForTimeout(500);

  await expectState(page, 'FOLD_PRE_READ_1.txt', 'open', '并入前由用户点开的第一组，并入后应保持展开');
  await expectState(page, 'FOLD_PRE_READ_2.txt', 'closed', '并入前被用户折叠的第二组，并入后应保持折叠');
  await expectState(page, 'FOLD_POST_READ_1.txt', 'closed', '并入后新出现的组应默认折叠，不得继承别的组的展开状态');
});

test('T04 [行为1/2/3] 并入待吸收期间继续输出与吸收后新出现的组都默认折叠，用户点开的组全程保持展开', async ({ page }) => {
  await useSteerMode();
  const { ws } = await startFoldRound(page, {
    tag: 't04',
    title: 'R386_T04_待吸收续流',
    scenario: { mode: 'fold-multi', foldPendingBlocks: true, foldPendingAutoAbsorb: false },
  });

  await clickHead(page, 'FOLD_PRE_READ_1.txt');
  await expectState(page, 'FOLD_PRE_READ_1.txt', 'open', '用户点开第一组后应展开');

  await steerViaEnter(page, 'R386_T04_STEER');
  await expectFlag(ws, 'fold-pending-ready', 25_000, '并入待吸收期间命令行应继续输出新块（fold-pending-ready）');
  await waitGroups(page, 3, '并入待吸收期间应出现新输出组');
  await page.waitForTimeout(400);
  await expectState(page, 'FOLD_PRE_READ_1.txt', 'open', '待吸收期间用户点开的第一组应保持展开');
  await expectState(page, 'FOLD_PRE_READ_2.txt', 'closed', '待吸收期间原本折叠的第二组应保持折叠');
  await expectState(page, 'FOLD_PENDING_READ.txt', 'closed', '待吸收期间新输出的组应默认折叠');

  srv.touchGate(ws.name, 'fold-absorb');
  await expectFlag(ws, 'fold-post-ready', 25_000, '放开吸收闸门后命令行应吸收并入并继续输出（fold-post-ready）');
  await page.waitForTimeout(500);
  const after = await snap(page);
  expect(after.length, `并入吸收后应仍为 3 个折叠条（待吸收输出并入第二组），实际：${JSON.stringify(after)}`).toBe(3);
  expect(after[0].state, `第 1 组（用户点开）并入吸收后应保持展开：${JSON.stringify(after)}`).toBe('open');
  expect(after[1].state, `第 2 组（含待吸收期间的输出）应保持折叠：${JSON.stringify(after)}`).toBe('closed');
  expect(after[2].state, `并入吸收后新出现的组应默认折叠：${JSON.stringify(after)}`).toBe('closed');
});

// ───────────────────────── 二、回复完成后所有折叠条自动折叠 ─────────────────────────

test('T03 [行为5] 经过并入的回合完成后，之前点开过的组与并入后的新组都自动折叠', async ({ page }) => {
  await useSteerMode();
  const { ws } = await startFoldRound(page, { tag: 't03', title: 'R386_T03_并入后完成折叠' });
  await clickHead(page, 'FOLD_PRE_READ_1.txt');
  await expectState(page, 'FOLD_PRE_READ_1.txt', 'open', '用户点开第一组后应展开');
  await steerViaEnter(page, 'R386_T03_STEER');
  await expectFlag(ws, 'fold-post-ready', 25_000, '并入应被命令行吸收并继续输出（fold-post-ready）');
  await waitGroups(page, 3, '并入吸收后应出现新组');

  srv.touchGate(ws.name, 'finish');
  await expect(messageList(page)).toContainText('FOLD_POST_FINAL_TEXT', { timeout: 20_000 });
  await expect(stopBtn(page)).toHaveCount(0, { timeout: 15_000 });
  await page.waitForTimeout(900);
  await expectAllClosed(page, '回复完成后所有折叠条都应自动折叠（含并入前点开过的第一组与并入后的新组）', { expectCount: 3 });
});

test('T05 [行为5] 流式中点开过折叠条，回复完成后自动折叠', async ({ page }) => {
  const { ws } = await startFoldRound(page, { tag: 't05', title: 'R386_T05_完成后折叠' });
  await clickHead(page, 'FOLD_PRE_READ_1.txt');
  await expectState(page, 'FOLD_PRE_READ_1.txt', 'open', '用户点开第一组后应展开');
  await expectState(page, 'FOLD_PRE_READ_2.txt', 'closed', '第二组未点过应折叠');

  srv.touchGate(ws.name, 'finish');
  await expect(messageList(page)).toContainText('FOLD_NO_STEER_FINAL_TEXT', { timeout: 20_000 });
  await expect(stopBtn(page)).toHaveCount(0, { timeout: 15_000 });
  await page.waitForTimeout(900);
  await expectAllClosed(page, '回复完成后所有折叠条都应自动折叠（流式中点开过的第一组也要折叠）', { expectCount: 2 });
});

test('T06 [行为5] 流式中点开又折叠、以及从未动过的组，回复完成后同样全部折叠', async ({ page }) => {
  const { ws } = await startFoldRound(page, { tag: 't06', title: 'R386_T06_点开又折叠' });
  await clickHead(page, 'FOLD_PRE_READ_1.txt');
  await expectState(page, 'FOLD_PRE_READ_1.txt', 'open', '用户点开第一组后应展开');
  await clickHead(page, 'FOLD_PRE_READ_1.txt');
  await expectState(page, 'FOLD_PRE_READ_1.txt', 'closed', '用户再次点击第一组后应折叠');

  srv.touchGate(ws.name, 'finish');
  await expect(messageList(page)).toContainText('FOLD_NO_STEER_FINAL_TEXT', { timeout: 20_000 });
  await expect(stopBtn(page)).toHaveCount(0, { timeout: 15_000 });
  await page.waitForTimeout(900);
  await expectAllClosed(page, '回复完成后所有折叠条都应自动折叠', { expectCount: 2 });
});

test('T07 [行为6] 回复完成后手动点开的折叠条切走会话再切回仍展开，再折叠后切回仍折叠', async ({ page }) => {
  const ws = srv.createWorkspace('ws-t07');
  const main = srv.writeSession(ws, { title: 'R386_T07_主会话' });
  const other = srv.writeSession(ws, { title: 'R386_T07_另一会话', buildLines: ({ mk, u0 }) => [
    mk.user(u0, null, '另一会话提问', isoAt(1, 0)),
    mk.asst(newUuid(), u0, 'R386_T07_OTHER_REPLY 另一会话回复。', isoAt(1, 5)),
  ] });
  await bootApp(page, srv.base);
  await openSessionByTitle(page, main.title, { workspaceName: ws.name, waitText: 'R386_INIT_REPLY' });
  srv.setScenario(ws.name, { mode: 'fold-multi' });
  await sendIdleMessage(page, 'R386_T07_START');
  await expectFlag(ws, 'fold-pre-ready', 20_000, '并入前内容应就绪（fold-pre-ready）');
  await waitGroups(page, 2, '应已出现两组折叠条');
  srv.touchGate(ws.name, 'finish');
  await expect(messageList(page)).toContainText('FOLD_NO_STEER_FINAL_TEXT', { timeout: 20_000 });
  await expect(stopBtn(page)).toHaveCount(0, { timeout: 15_000 });
  await page.waitForTimeout(900);
  await expectAllClosed(page, '完成后两组都应折叠', { expectCount: 2 });

  // 完成后手动点开第一组
  await clickHead(page, 'FOLD_PRE_READ_1.txt');
  await expectState(page, 'FOLD_PRE_READ_1.txt', 'open', '完成后手动点开第一组应展开');

  const openRow = async (title) => {
    const row = page.locator('[data-cgui="session-row"]').filter({ hasText: title }).first();
    await expect(row, `侧栏应有会话「${title}」`).toBeVisible({ timeout: 10_000 });
    await row.click();
  };
  await openRow(other.title);
  await expect(messageList(page)).toContainText('R386_T07_OTHER_REPLY', { timeout: 15_000 });
  await openRow(main.title);
  await expect(messageList(page)).toContainText('FOLD_NO_STEER_FINAL_TEXT', { timeout: 15_000 });
  await expectState(page, 'FOLD_PRE_READ_1.txt', 'open', '切走会话再切回后，手动点开的折叠条应仍保持展开');

  // 再手动折叠 → 切走切回仍折叠
  await clickHead(page, 'FOLD_PRE_READ_1.txt');
  await expectState(page, 'FOLD_PRE_READ_1.txt', 'closed', '再点一次应折叠');
  await openRow(other.title);
  await expect(messageList(page)).toContainText('R386_T07_OTHER_REPLY', { timeout: 15_000 });
  await openRow(main.title);
  await expect(messageList(page)).toContainText('FOLD_NO_STEER_FINAL_TEXT', { timeout: 15_000 });
  await expectState(page, 'FOLD_PRE_READ_1.txt', 'closed', '切走会话再切回后，手动折叠的折叠条应保持折叠');
});

test('T08 [行为7] 中途点「停止」保留的半截回复收尾后所有折叠条都折叠，之后手动点开可展开', async ({ page }) => {
  const { ws } = await startFoldRound(page, { tag: 't08', title: 'R386_T08_停止后折叠' });
  await clickHead(page, 'FOLD_PRE_READ_1.txt');
  await expectState(page, 'FOLD_PRE_READ_1.txt', 'open', '停止前用户点开第一组应展开');

  await stopBtn(page).first().click();
  await expect(stopBtn(page)).toHaveCount(0, { timeout: 15_000 });
  await page.waitForTimeout(1200);
  await expectAllClosed(page, '停止收尾后的半截回复里所有折叠条都应折叠', { expectCount: 2 });

  await clickHead(page, 'FOLD_PRE_READ_1.txt');
  await expectState(page, 'FOLD_PRE_READ_1.txt', 'open', '停止收尾后手动点开折叠条应可展开');
});

test('T09 [行为8] 重新打开已完成的旧会话（历史回合）折叠条默认折叠，手动点开有效', async ({ page }) => {
  const ws = srv.createWorkspace('ws-t09');
  const sess = srv.writeSession(ws, {
    title: 'R386_T09_历史回合',
    buildLines: ({ mk, u0 }) => {
      const a1 = newUuid();
      const tr = newUuid();
      const a2 = newUuid();
      return [
        mk.user(u0, null, '历史提问', isoAt(1, 0)),
        mk.toolUse(a1, u0, 'toolu_r386_hist_1', isoAt(1, 5), {
          name: 'Read',
          input: { file_path: 'R386_HIST_READ_1.txt' },
          preBlocks: [{ type: 'thinking', thinking: 'R386_HIST_THINK 历史思考内容。', signature: 'sig_hist' }],
        }),
        mk.toolResult(tr, a1, 'toolu_r386_hist_1', isoAt(1, 6), { content: 'hist read ok' }),
        mk.asst(a2, tr, 'R386_T09_HISTORY_REPLY 历史回复。', isoAt(1, 7)),
      ];
    },
  });
  await bootApp(page, srv.base);
  await openSessionByTitle(page, sess.title, { workspaceName: ws.name, waitText: 'R386_T09_HISTORY_REPLY' });
  await waitGroups(page, 1, '历史回合应显示折叠条');
  await expectState(page, 'R386_HIST_READ_1.txt', 'closed', '历史回合的折叠条默认折叠');
  await clickHead(page, 'R386_HIST_READ_1.txt');
  await expectState(page, 'R386_HIST_READ_1.txt', 'open', '历史回合折叠条手动点开有效');
});
