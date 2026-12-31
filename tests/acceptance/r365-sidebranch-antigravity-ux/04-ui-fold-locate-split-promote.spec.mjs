// r365-sidebranch-antigravity-ux UI 纯黑盒验收（二）：R365-T17 – R365-T22
// 覆盖超长支线继承历史折叠与跨页汇总、展开补拉/8 页上限、定位来源、分屏 62/38 默认比例与记忆钳位、一键关闭分屏与升格独立主会话闭环
import path from 'node:path';
import { test as base, expect } from '@playwright/test';
import {
  SUITE_DIR,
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

const PERM_FAKE_CLAUDE = path.join(SUITE_DIR, 'helpers', 'fake-claude-perm.mjs');

let srv;
let ws;

/** r389: 支线控制条选项收进「更多」菜单——打开指定窗格(或整页首个)的「更多」菜单并返回菜单定位器。 */
async function openBranchMore(page, paneIndex = null) {
  const btn = paneIndex == null
    ? page.locator('[data-testid="side-branch-more-btn"]').first()
    : page.locator('[data-testid="pane"]').nth(paneIndex).locator('[data-testid="side-branch-more-btn"]').first();
  await expect(btn, '支线控制条应有「更多」按钮').toBeVisible({ timeout: 8_000 });
  await btn.click();
  const menu = page.locator('[data-testid="side-branch-more-menu"]').first();
  await expect(menu, '「更多」菜单应弹出').toBeVisible({ timeout: 5_000 });
  return menu;
}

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
  srv = await startIsolatedServer({ tag: 'ui-fold-split-promote', fakeClaudeScript: PERM_FAKE_CLAUDE });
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
  const anchorBanner = page.locator('[data-testid="side-branch-inherit-bar"]').first();
  await expect(anchorBanner, '超长支线顶部来源锚点条须显示跨页总继承轮数并默认折叠').toContainText(/继承自「T17超长工具主会话」前 16 轮对话/, { timeout: 10_000 });
  await expect(page.locator('[data-testid="side-branch-toggle-inherited"]'), 'r389 已删除「展开继承历史」按钮').toHaveCount(0);
  await expect(page.getByRole('button', { name: /展开继承历史|收起继承历史/ }), '页面不应再出现展开/收起继承历史按钮').toHaveCount(0);
  await expect(page.locator('[data-testid="side-branch-inherit-boundary"]'), '不再有继承历史分界线').toHaveCount(0);
  // 默认折叠时不应直接渲染更早的继承问题正文
  await expect(page.getByText('T17超长工具主会话_Q1'), '折叠态不得直接展现更早的继承消息').toBeHidden();
});

test('R365-T18 [r389] 继承历史恒折叠：无展开按钮、无分界线、继承消息不渲染，支线自身新对话正常', async ({ page }) => {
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
  await expect(page.locator('[data-testid="side-branch-inherit-bar"]').first()).toContainText(/继承自「T18展开主会话」/);
  await expect(page.locator('[data-testid="side-branch-toggle-inherited"]')).toHaveCount(0);
  await expect(page.getByRole('button', { name: /展开继承历史|收起继承历史/ })).toHaveCount(0);
  await expect(page.locator('[data-testid="side-branch-inherit-boundary"]')).toHaveCount(0);
  const body = await page.locator('body').innerText();
  expect(body, '继承历史消息不得渲染').not.toContain('T18展开主会话_A14');
  expect(body, '继承历史消息不得渲染').not.toContain('T18展开主会话_Q14');
});

test('R365-T19 点击「定位来源」：双屏、单屏正式支线、草稿定位与历史老支线（无 forkedAtUuid）回推', async ({ page }) => {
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
  const bSid = cRes.json.sessionId;

  await page.setViewportSize({ width: 1400, height: 900 });
  await bootApp(page, { baseURL: srv.base });
  await openSessionRow(page, 'T19定位来源母会话', { workspaceName: ws.name, waitText: 'T19_SOURCE_TURN_3' });

  // 1) 双屏正式支线定位来源
  const parentRow = page.locator('[data-cgui="session-row"]').filter({ hasText: 'T19定位来源母会话' }).first();
  const sbGroup = await expandSideBranchesInSidebar(page, parentRow);
  const sbRow = sbGroup.locator('[data-testid="sidebar-side-branch-row"]').filter({ hasText: 'T19定点分叉支线' }).first();
  await sbRow.hover();
  await sbRow.locator('[data-testid="side-branch-open-split"]').first().click();
  await expect(page.locator('[data-testid="pane"]')).toHaveCount(2, { timeout: 10_000 });

  const locateMenu = await openBranchMore(page, 1);
  const locateBtn = locateMenu.locator('[data-testid="side-branch-locate-source"]').first();
  await expect(locateBtn, '支线「更多」菜单须提供「定位来源」').toBeVisible({ timeout: 8_000 });
  await locateBtn.click();
  await expect(page.locator('[data-testid="pane"]').first().getByText('T19_SOURCE_TURN_1').first(), '双屏点击定位来源后母会话须定位至第 1 轮').toBeVisible({ timeout: 8_000 });
  await expect(
    page.locator('[data-testid="pane"]').first().locator('[data-source-highlight="1"]').first(),
    '双屏点击定位来源后母会话目标节点须带 data-source-highlight="1" 高亮',
  ).toBeVisible({ timeout: 5_000 });

  // 2) 草稿定位：关闭支线分屏后，从第 1 轮回复底栏「从此开支线」打开草稿，点击「定位来源」
  const closeMenu = await openBranchMore(page, 1);
  await closeMenu.locator('[data-testid="side-branch-close-split"]').first().click();
  await expect(page.locator('[data-testid="pane"]')).toHaveCount(1, { timeout: 8_000 });

  const pane0 = page.locator('[data-testid="pane"]').first();
  await pane0.getByText('T19_SOURCE_TURN_1').first().hover();
  const turnFork1 = pane0.locator('[data-testid="turn-open-side-branch"]').first();
  await expect(turnFork1, '第 1 轮回复底栏须提供「从此开支线」').toBeVisible({ timeout: 8_000 });
  await turnFork1.click();
  await expect(page.locator('[data-testid="pane"]')).toHaveCount(2, { timeout: 10_000 });

  const draftLocateMenu = await openBranchMore(page, 1);
  const draftLocateBtn = draftLocateMenu.locator('[data-testid="side-branch-locate-source"]').first();
  await expect(draftLocateBtn, '草稿支线「更多」菜单须提供「定位来源」').toBeVisible({ timeout: 8_000 });
  await draftLocateBtn.click();
  await expect(pane0.getByText('T19_SOURCE_TURN_1').first(), '草稿点击定位来源须定位至对应来源轮次').toBeVisible({ timeout: 8_000 });
  await expect(pane0.getByText('T19_SOURCE_TURN_1').first(), '草稿定位来源后第 1 轮须滚入视口').toBeInViewport({ timeout: 4_000 });
  await expect(
    pane0.locator('[data-source-highlight="1"]').first(),
    '草稿点击定位来源后母会话目标节点须带 data-source-highlight="1" 高亮',
  ).toBeVisible({ timeout: 5_000 });

  // 3) 单屏定位：刷新后直接单屏点击正式支线行打开，点击「定位来源」切回母会话并定位第 1 轮
  await page.reload({ waitUntil: 'domcontentloaded' });
  await ensureProjectExpanded(page, ws.name);
  const singleParentRow = page.locator('[data-cgui="session-row"]').filter({ hasText: 'T19定位来源母会话' }).first();
  const singleSbGroup = await expandSideBranchesInSidebar(page, singleParentRow);
  await singleSbGroup.locator('[data-testid="sidebar-side-branch-row"]').filter({ hasText: 'T19定点分叉支线' }).first().click();
  await expect(page.locator('[data-testid="side-branch-bar"]').first()).toBeVisible({ timeout: 10_000 });
  const singleLocateMenu = await openBranchMore(page, 0);
  const singleLocateBtn = singleLocateMenu.locator('[data-testid="side-branch-locate-source"]').first();
  await expect(singleLocateBtn, '单屏正式支线「更多」菜单须提供「定位来源」').toBeVisible({ timeout: 8_000 });
  await singleLocateBtn.click();
  await expect(page.locator('[data-testid="side-branch-bar"]'), '单屏定位来源后须切回母会话（撤除支线控制条）').toHaveCount(0, { timeout: 8_000 });
  await expect(page.locator('[data-testid="pane"]').first().getByText('T19_SOURCE_TURN_1').first(), '单屏定位来源切回母会话后须可见第 1 轮').toBeVisible({ timeout: 8_000 });
  await expect(
    page.locator('[data-testid="pane"]').first().locator('[data-source-highlight="1"]').first(),
    '单屏点击定位来源后母会话目标节点须带 data-source-highlight="1" 高亮',
  ).toBeVisible({ timeout: 5_000 });

  // 4) 历史老支线回推（forkedAtUuid: null）：通过 route 模拟元数据缺少 forkedAtUuid，验证依靠继承消息 forkedFromUuid 仍可定位
  await page.route('**/api/side-branches', async (route) => {
    if (route.request().method() === 'GET') {
      const resp = await route.fetch();
      const json = await resp.json().catch(() => ({}));
      if (json?.branches?.[bSid]) {
        json.branches[bSid] = { ...json.branches[bSid], forkedAtUuid: null };
      }
      await route.fulfill({ status: resp.status(), contentType: 'application/json', body: JSON.stringify(json) });
      return;
    }
    await route.continue();
  });
  try {
    await page.reload({ waitUntil: 'domcontentloaded' });
    await openSessionRow(page, 'T19定位来源母会话', { workspaceName: ws.name, waitText: 'T19_SOURCE_TURN_3' });
    const legacyParentRow = page.locator('[data-cgui="session-row"]').filter({ hasText: 'T19定位来源母会话' }).first();
    const legacySbGroup = await expandSideBranchesInSidebar(page, legacyParentRow);
    const legacySbRow = legacySbGroup.locator('[data-testid="sidebar-side-branch-row"]').filter({ hasText: 'T19定点分叉支线' }).first();
    await legacySbRow.hover();
    await legacySbRow.locator('[data-testid="side-branch-open-split"]').first().click();
    await expect(page.locator('[data-testid="pane"]')).toHaveCount(2, { timeout: 10_000 });

    const legacyLocateMenu = await openBranchMore(page, 1);
    const legacyLocateBtn = legacyLocateMenu.locator('[data-testid="side-branch-locate-source"]').first();
    await expect(legacyLocateBtn, '历史老支线（forkedAtUuid: null）仍须在「更多」菜单展示「定位来源」').toBeVisible({ timeout: 8_000 });
    await legacyLocateBtn.click();
    await expect(page.locator('[data-testid="pane"]').first().getByText('T19_SOURCE_TURN_1').first(), '历史老支线须通过继承消息 forkedFromUuid 回推并定位第 1 轮').toBeVisible({ timeout: 8_000 });
    await expect(
      page.locator('[data-testid="pane"]').first().locator('[data-source-highlight="1"]').first(),
      '历史老支线点击定位来源后母会话目标节点须带 data-source-highlight="1" 高亮',
    ).toBeVisible({ timeout: 5_000 });
  } finally {
    await page.unroute('**/api/side-branches').catch(() => {});
  }
});

async function dragSplitResizer(page, resizer, dx, steps = 14) {
  const box = await resizer.boundingBox();
  expect(box, 'pane-split-resizer 须可测量 boundingBox').toBeTruthy();
  const startX = box.x + box.width / 2;
  const startY = box.y + box.height / 2;
  await page.mouse.move(startX, startY);
  await page.mouse.down();
  for (let i = 1; i <= steps; i += 1) {
    await page.mouse.move(startX + (dx * i) / steps, startY);
  }
  await page.mouse.up();
  await page.waitForTimeout(250);
}

test('R365-T20 分屏默认比例 62/38 vs 常规 50/50、手动拖拽记忆 20%–65% 钳位、双击均分不覆写、窄窗 320px 保底与全局重置', async ({ page }) => {
  const parent = srv.seedSession(ws, { title: 'T20比例主会话', turns: [{ q: 'T20问', a: 'T20答' }] });
  srv.seedSession(ws, { title: 'T20普通对照会话', turns: [{ q: '普通问', a: '普通答' }] });
  const cRes = await srv.api('POST', '/api/side-branches', { parentSessionId: parent.sid, projectHash: ws.hash, title: 'T20比例支线' });
  expect(cRes.status).toBe(200);

  await page.setViewportSize({ width: 1440, height: 900 });
  await bootApp(page, { baseURL: srv.base });
  await openSessionRow(page, 'T20比例主会话', { workspaceName: ws.name, waitText: 'T20答' });

  const panes = page.locator('[data-testid="pane"]');

  // 1) 常规双分屏 50/50 对照（打开两个普通主会话）
  await page.locator('[data-testid="pane-count"]').first().click();
  await page.locator('[data-testid="pane-count-2"]').first().click();
  await expect(panes).toHaveCount(2, { timeout: 10_000 });
  await panes.nth(1).click({ position: { x: 30, y: 30 } });
  await page.locator('[data-cgui="session-row"]').filter({ hasText: 'T20普通对照会话' }).first().click();
  await expect(panes.nth(1).getByText('普通答').first()).toBeVisible({ timeout: 10_000 });
  await page.waitForTimeout(200);
  const reg0 = await panes.nth(0).boundingBox();
  const reg1 = await panes.nth(1).boundingBox();
  const regRatio = reg1.width / (reg0.width + reg1.width);
  expect(Math.abs(regRatio - 0.5), `常规双分屏须保持约 50/50 (±3%)，实际 ${(regRatio * 100).toFixed(1)}%`).toBeLessThanOrEqual(0.03);

  // 切回单屏后从侧栏打开支线分屏
  await page.locator('[data-testid="pane-count"]').first().click();
  await page.locator('[data-testid="pane-count-1"]').first().click();
  await expect(panes).toHaveCount(1, { timeout: 8_000 });
  await openSessionRow(page, 'T20比例主会话', { workspaceName: ws.name, waitText: 'T20答' });

  // 2) 单屏新开支线分屏 -> 主约 62% / 支约 38%（误差 ±3%，支线宽 >= 320px）
  const parentRow = page.locator('[data-cgui="session-row"]').filter({ hasText: 'T20比例主会话' }).first();
  const sbGroup = await expandSideBranchesInSidebar(page, parentRow);
  const sbRow = sbGroup.locator('[data-testid="sidebar-side-branch-row"]').filter({ hasText: 'T20比例支线' }).first();
  await sbRow.hover();
  await sbRow.locator('[data-testid="side-branch-open-split"]').first().click();

  await expect(panes).toHaveCount(2, { timeout: 10_000 });
  await page.waitForTimeout(250);

  const box0 = await panes.nth(0).boundingBox();
  const box1 = await panes.nth(1).boundingBox();
  const totalW = box0.width + box1.width;
  const branchRatio = box1.width / totalW;
  expect(box1.width, '支线宽须 >= 320px 保底').toBeGreaterThanOrEqual(320);
  expect(Math.abs(branchRatio - 0.38), `支线默认占比应约 38% (±3%)，实际 ${(branchRatio * 100).toFixed(1)}%`).toBeLessThanOrEqual(0.03);

  // 3) 手动拖拽分隔条至支线约 45% -> cgui-side-branch-split-ratio 记忆落盘且重开保持
  const resizer = page.getByTestId('pane-split-resizer').first();
  await expect(resizer, '双分屏间须存在 pane-split-resizer').toBeVisible({ timeout: 6_000 });
  const dragLeftDx = -Math.round(totalW * 0.08);
  await dragSplitResizer(page, resizer, dragLeftDx);
  const savedAfterDrag = await page.evaluate(() => Number(localStorage.getItem('cgui-side-branch-split-ratio')));
  expect(Number.isFinite(savedAfterDrag), '手动拖拽后须写入 cgui-side-branch-split-ratio').toBe(true);
  expect(savedAfterDrag, '向左拖拽后支线记忆占比应增大至约 0.43–0.50').toBeGreaterThanOrEqual(0.42);
  expect(savedAfterDrag, '向左拖拽后支线记忆占比应不超过 0.55').toBeLessThanOrEqual(0.55);

  // 4) 极端拖拽钳位校验（超宽视口 2400px，使 320px 保底占比 < 0.20，可真实触发 0.20 下界与 0.65 上界钳位）
  await page.setViewportSize({ width: 2400, height: 900 });
  await page.waitForTimeout(250);
  const w0 = await panes.nth(0).boundingBox();
  const w1 = await panes.nth(1).boundingBox();
  const wideTotalW = w0.width + w1.width;
  // 拖至目标支线占比 0.17（宽 >= 320px 且 < 0.20）-> 记忆值严格钳位到 0.20
  const dxTo17 = Math.round(w1.width - wideTotalW * 0.17);
  await dragSplitResizer(page, resizer, dxTo17, 18);
  const clampedMin = await page.evaluate(() => Number(localStorage.getItem('cgui-side-branch-split-ratio')));
  expect(clampedMin, '极端过窄拖拽记忆值须钳位 >= 0.20').toBeGreaterThanOrEqual(0.20);
  expect(clampedMin, `超宽屏拖至 17% 后记忆值须钳位在 0.20 附近，实际 ${clampedMin}`).toBeLessThanOrEqual(0.21);

  // 拖至目标支线占比 0.78（> 0.65）-> 记忆值严格钳位到 0.65
  const w1AfterMin = (await panes.nth(1).boundingBox()).width;
  const dxTo78 = Math.round(w1AfterMin - wideTotalW * 0.78);
  await dragSplitResizer(page, resizer, dxTo78, 18);
  const clampedMax = await page.evaluate(() => Number(localStorage.getItem('cgui-side-branch-split-ratio')));
  expect(clampedMax, '极端过宽拖拽记忆值须钳位 <= 0.65').toBeLessThanOrEqual(0.65);
  expect(clampedMax, `超宽屏拖至 78% 后记忆值须钳位在 0.65 附近，实际 ${clampedMax}`).toBeGreaterThanOrEqual(0.64);

  // 切回 1440px，并手动调整到一个中间易辨识值（约 0.45）用于验证双击不覆写、窄窗不污染与重置
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.waitForTimeout(250);
  const m0 = await panes.nth(0).boundingBox();
  const m1 = await panes.nth(1).boundingBox();
  const midTotalW = m0.width + m1.width;
  await dragSplitResizer(page, resizer, Math.round(m1.width - midTotalW * 0.45), 16);
  const rememberedRatio = await page.evaluate(() => localStorage.getItem('cgui-side-branch-split-ratio'));
  expect(Number(rememberedRatio)).toBeGreaterThanOrEqual(0.40);
  expect(Number(rememberedRatio)).toBeLessThanOrEqual(0.50);

  // 5) 双击分隔条触发 50/50 均分但不覆写 cgui-side-branch-split-ratio
  await resizer.dblclick();
  await page.waitForTimeout(220);
  const dbl0 = await panes.nth(0).boundingBox();
  const dbl1 = await panes.nth(1).boundingBox();
  expect(Math.abs(dbl1.width / (dbl0.width + dbl1.width) - 0.5), '双击分隔条须触发 50/50 均分').toBeLessThanOrEqual(0.03);
  expect(await page.evaluate(() => localStorage.getItem('cgui-side-branch-split-ratio')), '双击均分不得覆写 cgui-side-branch-split-ratio').toBe(rememberedRatio);

  // 6) 缩窄至主区约 720px 触发 320px 保底且不污染记忆，扩回宽屏关闭重开仍沿用原记忆比例
  await page.setViewportSize({ width: 960, height: 900 });
  await page.waitForTimeout(250);
  const narrowBox1 = await panes.nth(1).boundingBox();
  expect(narrowBox1.width, '窄窗下支线仍须保底 >= 320px').toBeGreaterThanOrEqual(320);
  expect(await page.evaluate(() => localStorage.getItem('cgui-side-branch-split-ratio')), '窄窗保底不得污染记忆值').toBe(rememberedRatio);

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.waitForTimeout(250);
  await (await openBranchMore(page, 1)).locator('[data-testid="side-branch-close-split"]').first().click();
  await expect(panes).toHaveCount(1, { timeout: 8_000 });
  await sbRow.hover();
  await sbRow.locator('[data-testid="side-branch-open-split"]').first().click();
  await expect(panes).toHaveCount(2, { timeout: 10_000 });
  await page.waitForTimeout(250);
  const reopen0 = await panes.nth(0).boundingBox();
  const reopen1 = await panes.nth(1).boundingBox();
  const reopenRatio = reopen1.width / (reopen0.width + reopen1.width);
  expect(Math.abs(reopenRatio - Number(rememberedRatio)), `重开支线须沿用记忆比例 ${rememberedRatio} (±4%)，实际 ${reopenRatio.toFixed(3)}`).toBeLessThanOrEqual(0.04);

  // 7) 触发 UI 全局重置布局 -> 清除 cgui-side-branch-split-ratio 并恢复 62/38 默认比例
  const footer = page.getByTestId('sidebar-footer').first();
  await footer.getByRole('button', { name: /设置/ }).first().click();
  const modal = page.getByTestId('settings-modal-panel').first();
  await expect(modal).toBeVisible({ timeout: 10_000 });
  await modal.getByTestId('settings-tab-appearance').first().click();
  await modal.getByRole('tab', { name: '界面', exact: true }).first().click();
  const resetBtn = modal.getByTestId('appearance-reset-dims-btn').first();
  await expect(resetBtn, '外观 → 界面须提供全局重置列宽/布局按钮').toBeVisible({ timeout: 8_000 });
  await resetBtn.click();
  expect(await page.evaluate(() => localStorage.getItem('cgui-side-branch-split-ratio')), '全局重置后须清除 cgui-side-branch-split-ratio').toBeNull();
  await modal.getByTestId('settings-close-btn').first().click();
  await expect(modal).toBeHidden({ timeout: 8_000 });

  await page.waitForTimeout(250);
  const reset0 = await panes.nth(0).boundingBox();
  const reset1 = await panes.nth(1).boundingBox();
  const resetRatio = reset1.width / (reset0.width + reset1.width);
  expect(Math.abs(resetRatio - 0.38), `全局重置后在屏 1主+1支 须恢复默认 62/38 (±4%)，实际 ${(resetRatio * 100).toFixed(1)}%`).toBeLessThanOrEqual(0.04);
});

test('R365-T21 支线控制条「一键关闭分屏」：无待决授权直关、焦点回母会话、后台不断流与待决授权二次确认', async ({ page }) => {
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

  // 1) 在支线启动流式任务，无待决授权时点击顶栏「一键关闭分屏」免确认直关
  const branchPane = page.locator('[data-testid="pane"]').nth(1);
  await composerInput(branchPane).fill(`T21后台任务 R345_SCRIPT:t21_bg_${run}`);
  await composerInput(branchPane).press('Enter');
  expect(await waitFor(() => srv.hasCtl(startFlag), 15_000), '支线须已进入流式运行态').toBeTruthy();

  const closeSplitMenu = await openBranchMore(page, 1);
  const closeSplitBtn = closeSplitMenu.locator('[data-testid="side-branch-close-split"]').first();
  await expect(closeSplitBtn, '支线分屏「更多」菜单须提供「一键关闭分屏」').toBeVisible({ timeout: 8_000 });
  await closeSplitBtn.click();

  await expect(page.locator('[data-testid="pane"]'), '无待决授权须免确认直关分屏').toHaveCount(1, { timeout: 8_000 });
  // 断言焦点/激活窗格回到母会话，母会话输入框可用
  const remainingPane = page.locator('[data-testid="pane"]').first();
  await expect(remainingPane.getByText('T21答').first(), '关闭分屏后须保留母会话视图').toBeVisible({ timeout: 6_000 });
  await expect(remainingPane, '关闭分屏后激活窗格须回到母会话（data-pane-focused=1）').toHaveAttribute('data-pane-focused', '1', { timeout: 6_000 });
  await expect(remainingPane, '关闭分屏后窗格归属须为母会话').toHaveAttribute('data-owner-key', parent.sid, { timeout: 6_000 });
  await expect(parentRow, '关闭分屏后侧栏母会话行须保持激活选中态').toHaveAttribute('data-active', 'true', { timeout: 6_000 });
  await expect(composerInput(remainingPane), '关闭分屏后母会话输入框须可用').toBeEnabled({ timeout: 6_000 });

  const interrupted = srv.readCliLogs().some((l) => l.kind === 'control_req' && l.sid === bSid && l.subtype === 'interrupt');
  expect(interrupted, '一键关闭分屏不得中断后台运行中的支线流').toBe(false);

  srv.touchCtl(goFlag);
  expect(await waitFor(() => srv.readCliLogs().some((l) => l.kind === 'turn_done' && l.sid === bSid && l.interrupted === false), 15_000), '放行后后台支线须完整收尾').toBeTruthy();

  // 2) 支线存在待决授权卡时，点击「一键关闭分屏」须弹出二次确认弹窗（取消保留、确认关闭）
  srv.writeScript(`t21_perm_${run}`, [
    {
      canUseTool: {
        tool_name: 'Bash',
        tool_use_id: `toolu_t21_${run}`,
        input: { command: `echo t21_perm_${run}` },
      },
      timeoutMs: 30_000,
    },
    { say: `T21_PERM_DONE_${run}` },
  ]);

  await sbRow.hover();
  await sbRow.locator('[data-testid="side-branch-open-split"]').first().click();
  await expect(page.locator('[data-testid="pane"]')).toHaveCount(2, { timeout: 10_000 });

  const permBranchPane = page.locator('[data-testid="pane"]').nth(1);
  await composerInput(permBranchPane).fill(`T21授权确认 R345_SCRIPT:t21_perm_${run}`);
  await composerInput(permBranchPane).press('Enter');
  const permCard = permBranchPane.getByText(`echo t21_perm_${run}`).first();
  await expect(permCard, '支线须真实弹出待决授权卡').toBeVisible({ timeout: 15_000 });
  await expect(permBranchPane.getByRole('button', { name: /允许/ }).first(), '待决授权卡须含允许按钮').toBeVisible({ timeout: 6_000 });

  const permCloseMenu = await openBranchMore(page, 1);
  await permCloseMenu.locator('[data-testid="side-branch-close-split"]').first().click();

  const permConfirmDlg = page.getByRole('dialog').filter({ hasText: /授权|待决|关闭|确认/ }).first();
  await expect(permConfirmDlg, '支线存在待决授权卡时一键关闭分屏须弹出二次确认弹窗').toBeVisible({ timeout: 6_000 });

  // 点击取消 -> 保留双分屏与授权卡
  await permConfirmDlg.getByRole('button', { name: /取消|保留/ }).first().click();
  await expect(page.locator('[data-testid="pane"]'), '取消二次确认后须保留支线分屏').toHaveCount(2, { timeout: 6_000 });
  await expect(permCard, '取消后待决授权卡须仍在').toBeVisible();

  // 再次点击并确认 -> 关闭分屏回到母会话
  await (await openBranchMore(page, 1)).locator('[data-testid="side-branch-close-split"]').first().click();
  await expect(permConfirmDlg).toBeVisible({ timeout: 6_000 });
  await permConfirmDlg.getByRole('button', { name: /确认|关闭|仍要关闭/ }).last().click();
  await expect(page.locator('[data-testid="pane"]'), '确认二次确认后须关闭支线分屏').toHaveCount(1, { timeout: 8_000 });
  await expect(page.locator('[data-testid="pane"]').first().getByText('T21答').first(), '确认关闭后须回到母会话').toBeVisible();
});

test('R365-T22 支线控制条「升格为独立主会话」闭环：二次确认、升格后无控制条（不断流由 API T02 覆盖）、双标签页实时同步与刷新全量展开', async ({ browser }) => {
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
    const promoteMenu = await openBranchMore(pageA, 0);
    const promoteBtn = promoteMenu.locator('[data-testid="side-branch-promote"]').first();
    await expect(promoteBtn, '本机模式支线「更多」菜单须可见「升格为独立主会话」').toBeVisible({ timeout: 8_000 });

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
