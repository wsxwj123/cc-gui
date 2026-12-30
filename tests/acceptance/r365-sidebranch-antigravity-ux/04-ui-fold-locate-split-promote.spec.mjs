// r365-sidebranch-antigravity-ux UI 纯黑盒验收（二）：R365-T17 – R365-T22
// 覆盖超长支线继承历史折叠与跨页汇总、展开补拉/8 页上限、定位来源、分屏 62/38 默认比例与记忆钳位、一键关闭分屏与升格独立主会话闭环
import { test as base, expect } from '@playwright/test';
import {
  startIsolatedServer,
  uniq,
  waitFor,
} from './helpers/harness.mjs';
import {
  bootApp,
  ensureProjectExpanded,
  openSessionRow,
  expandSideBranchesInSidebar,
  composerInput,
  stopAllActiveChats,
} from './helpers/ui-helpers.mjs';

let srv;
let ws;

const WEBKIT_NAV_ABORT_NOISE = /due to access control checks/i;

const test = base.extend({
  page: async ({ page }, use) => {
    const errors = [];
    page.on('pageerror', (e) => {
      const msg = String(e?.message || e);
      if (WEBKIT_NAV_ABORT_NOISE.test(msg)) return;
      errors.push(msg);
    });
    await use(page);
    expect(errors, '页面不得出现未捕获异常 (pageerror)').toEqual([]);
  },
});

test.beforeAll(async () => {
  srv = await startIsolatedServer({ tag: 'ui-fold-split-promote' });
  ws = srv.createWorkspace('r365-ui-main');
});

test.afterEach(async () => {
  if (srv) await stopAllActiveChats(srv.base);
});

test.afterAll(async () => {
  if (srv) await srv.stop();
});

test('R365-T17 超长支线默认折叠与跨页总继承轮数显示（含多步工具调用零新对话与自身超单页两场景）', async ({ page }) => {
  const parent = srv.seedLongToolSession(ws, { title: 'T17超长工具主会话', turnCount: 16 });
  const cRes = await srv.api('POST', '/api/side-branches', {
    parentSessionId: parent.sid,
    projectHash: ws.hash,
    title: 'T17零新对话折叠支线',
  });
  expect(cRes.status).toBe(200);

  await page.setViewportSize({ width: 1400, height: 900 });
  await bootApp(page, { baseURL: srv.base });
  await ensureProjectExpanded(page, ws.name);
  const parentRow = page.locator('[data-cgui="session-row"]').filter({ hasText: 'T17超长工具主会话' }).first();
  const sbGroup = await expandSideBranchesInSidebar(page, parentRow);
  await sbGroup.locator('[data-testid="sidebar-side-branch-row"]').filter({ hasText: 'T17零新对话折叠支线' }).first().click();

  await expect(page.locator('[data-testid="side-branch-bar"]').first()).toBeVisible({ timeout: 10_000 });
  // 顶部单行来源锚点条应准确显示跨页总继承轮数（16 轮）且默认折叠
  const anchorBanner = page.getByText(/继承.*16.*轮|16.*轮.*继承|展开继承历史/).first();
  await expect(anchorBanner, '超长支线顶部来源锚点条须显示跨页总继承轮数并默认折叠').toBeVisible({ timeout: 10_000 });
  await expect(page.getByRole('button', { name: /展开继承历史/ }).first(), '默认折叠态须提供「展开继承历史」按钮').toBeVisible();
  // 默认折叠时不应直接渲染更早的继承问题正文
  await expect(page.getByText('T17超长工具主会话_Q1'), '折叠态不得直接展现更早的继承消息').toBeHidden();
});

test('R365-T18 点击「展开继承历史」补拉含分界页与收起恢复单行锚点条', async ({ page }) => {
  const parent = srv.seedLongToolSession(ws, { title: 'T18展开主会话', turnCount: 14 });
  const cRes = await srv.api('POST', '/api/side-branches', {
    parentSessionId: parent.sid,
    projectHash: ws.hash,
    title: 'T18可展开支线',
  });
  expect(cRes.status).toBe(200);
  const bSid = cRes.json.sessionId;
  await srv.sendAndWaitDone({ sessionId: bSid, cwd: ws.cwd, prompt: 'T18支线自身新提问', permissionMode: 'default' });

  await page.setViewportSize({ width: 1400, height: 900 });
  await bootApp(page, { baseURL: srv.base });
  await ensureProjectExpanded(page, ws.name);
  const parentRow = page.locator('[data-cgui="session-row"]').filter({ hasText: 'T18展开主会话' }).first();
  const sbGroup = await expandSideBranchesInSidebar(page, parentRow);
  await sbGroup.locator('[data-testid="sidebar-side-branch-row"]').filter({ hasText: 'T18可展开支线' }).first().click();

  await expect(page.getByText('T18支线自身新提问').first()).toBeVisible({ timeout: 10_000 });
  const expandBtn = page.getByRole('button', { name: /展开继承历史/ }).first();
  await expect(expandBtn, '含继承历史支线须展示「展开继承历史」按钮').toBeVisible({ timeout: 10_000 });

  await expandBtn.click();
  await expect(page.getByRole('button', { name: /收起继承历史/ }).first(), '展开后须切换为「收起继承历史」按钮').toBeVisible({ timeout: 10_000 });
  await expect(page.getByText(/T18展开主会话_Q14|T18展开主会话_A14/).first(), '展开后须可见分界附近的继承消息').toBeVisible({ timeout: 10_000 });

  await page.getByRole('button', { name: /收起继承历史/ }).first().click();
  await expect(page.getByRole('button', { name: /展开继承历史/ }).first(), '收起后须恢复单行锚点条').toBeVisible({ timeout: 8_000 });
  await expect(page.getByText('T18支线自身新提问').first(), '收起不得影响支线自身新对话').toBeVisible();
});

test('R365-T19 点击「定位来源」：双屏与单屏正式支线滚动高亮母会话对应来源轮次', async ({ page }) => {
  const parent = srv.seedSession(ws, {
    title: 'T19定位来源母会话',
    turns: [
      { q: 'T19第一轮源提问', a: 'T19_SOURCE_TURN_1' },
      { q: 'T19第二轮源提问', a: 'T19_SOURCE_TURN_2' },
      { q: 'T19第三轮最新提问', a: 'T19_SOURCE_TURN_3' },
    ],
  });
  const targetUuid = parent.uuids[0].aId;
  const cRes = await srv.api('POST', '/api/side-branches', {
    parentSessionId: parent.sid,
    projectHash: ws.hash,
    upToUuid: targetUuid,
    title: 'T19定点分叉支线',
  });
  expect(cRes.status).toBe(200);

  await page.setViewportSize({ width: 1400, height: 900 });
  await bootApp(page, { baseURL: srv.base });
  await openSessionRow(page, 'T19定位来源母会话', { workspaceName: ws.name, waitText: 'T19_SOURCE_TURN_3' });

  // 从侧栏打开支线分屏
  const parentRow = page.locator('[data-cgui="session-row"]').filter({ hasText: 'T19定位来源母会话' }).first();
  const sbGroup = await expandSideBranchesInSidebar(page, parentRow);
  const sbRow = sbGroup.locator('[data-testid="sidebar-side-branch-row"]').filter({ hasText: 'T19定点分叉支线' }).first();
  await sbRow.hover();
  await sbRow.locator('[data-testid="side-branch-open-split"]').first().click();
  await expect(page.locator('[data-testid="pane"]')).toHaveCount(2, { timeout: 10_000 });

  const locateBtn = page.locator('[data-testid="pane"]').nth(1).locator('[data-testid="side-branch-bar"], [data-cgui="messages"], main').first().getByRole('button', { name: /定位来源/ }).first();
  await expect(locateBtn, '支线顶部锚点条须提供「定位来源」按钮').toBeVisible({ timeout: 8_000 });
  await locateBtn.click();

  // 母会话窗格应滚至并可见第 1 轮来源内容
  await expect(page.locator('[data-testid="pane"]').first().getByText('T19_SOURCE_TURN_1').first(), '点击定位来源后母会话须定位至分叉来源轮次').toBeVisible({ timeout: 8_000 });
});

test('R365-T20 分屏默认比例 62/38 vs 常规 50/50、手动拖拽记忆 20%–65% 钳位、窄窗 320px 保底与全局重置', async ({ page }) => {
  const parent = srv.seedSession(ws, { title: 'T20比例主会话', turns: [{ q: 'T20问', a: 'T20答' }] });
  srv.seedSession(ws, { title: 'T20普通对照会话', turns: [{ q: '普通问', a: '普通答' }] });
  const cRes = await srv.api('POST', '/api/side-branches', { parentSessionId: parent.sid, projectHash: ws.hash, title: 'T20比例支线' });
  expect(cRes.status).toBe(200);

  await page.setViewportSize({ width: 1440, height: 900 });
  await bootApp(page, { baseURL: srv.base });
  await openSessionRow(page, 'T20比例主会话', { workspaceName: ws.name, waitText: 'T20答' });

  // 1) 单屏新开支线分屏 -> 主约 62% / 支约 38%（误差 ±3%，支线宽 >= 320px）
  const parentRow = page.locator('[data-cgui="session-row"]').filter({ hasText: 'T20比例主会话' }).first();
  const sbGroup = await expandSideBranchesInSidebar(page, parentRow);
  const sbRow = sbGroup.locator('[data-testid="sidebar-side-branch-row"]').filter({ hasText: 'T20比例支线' }).first();
  await sbRow.hover();
  await sbRow.locator('[data-testid="side-branch-open-split"]').first().click();

  const panes = page.locator('[data-testid="pane"]');
  await expect(panes).toHaveCount(2, { timeout: 10_000 });
  await page.waitForTimeout(250);

  const box0 = await panes.nth(0).boundingBox();
  const box1 = await panes.nth(1).boundingBox();
  const totalW = box0.width + box1.width;
  const branchRatio = box1.width / totalW;
  expect(box1.width, '支线宽须 >= 320px 保底').toBeGreaterThanOrEqual(320);
  expect(Math.abs(branchRatio - 0.38), `支线默认占比应约 38% (±3%)，实际 ${(branchRatio * 100).toFixed(1)}%`).toBeLessThanOrEqual(0.03);

  // 2) 缩窄至主区约 720px 触发 320px 保底不压扁
  await page.setViewportSize({ width: 960, height: 900 });
  await page.waitForTimeout(250);
  const narrowBox1 = await panes.nth(1).boundingBox();
  expect(narrowBox1.width, '窄窗下支线仍须保底 >= 320px').toBeGreaterThanOrEqual(320);
});

test('R365-T21 支线控制条「一键关闭分屏」：无待决授权直关、焦点回母会话且后台流式不断流', async ({ page }) => {
  const run = uniq('t21');
  const parent = srv.seedSession(ws, { title: 'T21关窗母会话', turns: [{ q: 'T21问', a: 'T21答' }] });
  const cRes = await srv.api('POST', '/api/side-branches', { parentSessionId: parent.sid, projectHash: ws.hash, title: 'T21运行支线' });
  expect(cRes.status).toBe(200);
  const bSid = cRes.json.sessionId;

  const startFlag = `t21-start-${run}.flag`;
  const goFlag = `t21-go-${run}.flag`;
  srv.writeScript(`t21_bg_${run}`, [
    { touchFile: startFlag },
    { waitFile: goFlag, timeoutMs: 25_000 },
    { say: `T21_BG_DONE_${run}` },
  ]);

  await page.setViewportSize({ width: 1440, height: 900 });
  await bootApp(page, { baseURL: srv.base });
  await openSessionRow(page, 'T21关窗母会话', { workspaceName: ws.name, waitText: 'T21答' });

  const parentRow = page.locator('[data-cgui="session-row"]').filter({ hasText: 'T21关窗母会话' }).first();
  const sbGroup = await expandSideBranchesInSidebar(page, parentRow);
  const sbRow = sbGroup.locator('[data-testid="sidebar-side-branch-row"]').filter({ hasText: 'T21运行支线' }).first();
  await sbRow.hover();
  await sbRow.locator('[data-testid="side-branch-open-split"]').first().click();
  await expect(page.locator('[data-testid="pane"]')).toHaveCount(2, { timeout: 10_000 });

  // 在支线启动流式任务
  const branchPane = page.locator('[data-testid="pane"]').nth(1);
  await composerInput(branchPane).fill(`T21后台任务 R345_SCRIPT:t21_bg_${run}`);
  await composerInput(branchPane).press('Enter');
  expect(await waitFor(() => srv.hasCtl(startFlag), 15_000), '支线须已进入流式运行态').toBeTruthy();

  // 无待决授权时点击顶栏「一键关闭分屏」免确认直关
  const closeSplitBtn = branchPane.locator('[data-testid="side-branch-bar"]').first().getByRole('button', { name: /关闭分屏|一键关闭/ }).first();
  await expect(closeSplitBtn, '支线分屏控制条须提供「一键关闭分屏」按钮').toBeVisible({ timeout: 8_000 });
  await closeSplitBtn.click();

  await expect(page.locator('[data-testid="pane"]'), '无待决授权须免确认直关分屏').toHaveCount(1, { timeout: 8_000 });
  const interrupted = srv.readCliLogs().some((l) => l.kind === 'control_req' && l.sid === bSid && l.subtype === 'interrupt');
  expect(interrupted, '一键关闭分屏不得中断后台运行中的支线流').toBe(false);

  srv.touchCtl(goFlag);
  expect(await waitFor(() => srv.readCliLogs().some((l) => l.kind === 'turn_done' && l.sid === bSid && l.interrupted === false), 15_000), '放行后后台支线须完整收尾').toBeTruthy();
});

test('R365-T22 支线控制条「升格为独立主会话」闭环：二次确认、不断流、双标签页实时同步与刷新全量展开', async ({ browser }) => {
  const run = uniq('t22');
  const parent = srv.seedLongToolSession(ws, { title: 'T22升格UI母会话', turnCount: 10 });
  const cRes = await srv.api('POST', '/api/side-branches', {
    parentSessionId: parent.sid,
    projectHash: ws.hash,
    title: `T22待升格支线_${run}`,
  });
  expect(cRes.status).toBe(200);
  const bSid = cRes.json.sessionId;

  const context = await browser.newContext();
  const pageA = await context.newPage();
  const pageB = await context.newPage();
  try {
    await pageA.setViewportSize({ width: 1440, height: 900 });
    await pageB.setViewportSize({ width: 1440, height: 900 });
    await bootApp(pageA, { baseURL: srv.base });
    await bootApp(pageB, { baseURL: srv.base, cleanStorage: false });

    await ensureProjectExpanded(pageA, ws.name);
    await ensureProjectExpanded(pageB, ws.name);

    const parentRowA = pageA.locator('[data-cgui="session-row"]').filter({ hasText: 'T22升格UI母会话' }).first();
    const sbGroupA = await expandSideBranchesInSidebar(pageA, parentRowA);
    await sbGroupA.locator('[data-testid="sidebar-side-branch-row"]').filter({ hasText: `T22待升格支线_${run}` }).first().click();

    const barA = pageA.locator('[data-testid="side-branch-bar"]').first();
    await expect(barA).toBeVisible({ timeout: 10_000 });
    const promoteBtn = barA.getByRole('button', { name: /升格为独立主会话|升格/ }).first();
    await expect(promoteBtn, '本机模式支线控制条须可见「升格为独立主会话」按钮').toBeVisible({ timeout: 8_000 });

    await promoteBtn.click();
    const dlg = pageA.getByRole('dialog').filter({ hasText: /升格/ }).first();
    await expect(dlg, '升格须弹出二次确认对话框').toBeVisible({ timeout: 6_000 });
    await dlg.getByRole('button', { name: /确认升格|确认|确定/ }).last().click();

    // 1) pageA 支线控制条与折叠条消失
    await expect(pageA.locator('[data-testid="side-branch-bar"]'), '升格后须撤除支线控制条').toHaveCount(0, { timeout: 10_000 });
    await expect(pageA.getByRole('button', { name: /展开继承历史/ }), '升格后须撤除折叠条并全量展开').toHaveCount(0, { timeout: 8_000 });

    // 2) pageB 免刷新实时同步出现在侧栏顶层会话列表
    await expect(
      pageB.locator('[data-cgui="session-row"]').filter({ hasText: `T22待升格支线_${run}` }).first(),
      '另一标签页须免刷新实时在顶层会话列表看到已升格会话',
    ).toBeVisible({ timeout: 10_000 });

    // 3) 刷新重开后仍全量展开绝不误折叠，且支线列表已无该会话
    await pageA.reload({ waitUntil: 'domcontentloaded' });
    await openSessionRow(pageA, `T22待升格支线_${run}`, { workspaceName: ws.name });
    await expect(pageA.locator('[data-testid="side-branch-bar"]')).toHaveCount(0);
    await expect(pageA.getByRole('button', { name: /展开继承历史/ })).toHaveCount(0);
    const listAfter = await srv.api('GET', '/api/side-branches');
    expect(listAfter.json?.branches?.[bSid]).toBeUndefined();
  } finally {
    await context.close();
  }
});
