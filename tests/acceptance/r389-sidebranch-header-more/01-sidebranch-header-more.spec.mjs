// r389-sidebranch-header-more 纯黑盒验收：
// 支线会话顶部控制条选项全部收进「更多」菜单；删除「展开继承历史」按钮与展开展示。
import path from 'node:path';
import { test as base, expect } from '@playwright/test';
import {
  SUITE_DIR,
  startIsolatedServer,
} from './helpers/harness.mjs';
import {
  bootApp,
  ensureProjectExpanded,
  openSessionRow,
  expandSideBranchesInSidebar,
  stopAllActiveChats,
} from './helpers/ui-helpers.mjs';

const PERM_FAKE_CLAUDE = path.join(SUITE_DIR, 'helpers', 'fake-claude-perm.mjs');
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
  srv = await startIsolatedServer({ tag: 'r389-header-more', fakeClaudeScript: PERM_FAKE_CLAUDE });
  ws = srv.createWorkspace('r389-ws');
});

test.afterEach(async () => {
  if (srv) await stopAllActiveChats(srv.base);
});

test.afterAll(async () => {
  if (srv) await srv.stop();
});

/** 创建一条正式支线并返回 { branch, parent }（母会话为种子多轮会话）。 */
async function createBranch(title, { parentTitle, turns = 3, upToUuid = null } = {}) {
  const parent = srv.seedSession(ws, {
    title: parentTitle,
    turns: Array.from({ length: turns }, (_, i) => ({ q: `${parentTitle}_Q${i + 1}`, a: `${parentTitle}_A${i + 1}` })),
  });
  const body = { parentSessionId: parent.sid, projectHash: ws.hash, title };
  if (upToUuid) body.upToUuid = parent.uuids[upToUuid].aId;
  const cRes = await srv.api('POST', '/api/side-branches', body);
  expect(cRes.status, `创建支线应成功，实际 ${cRes.status}: ${cRes.text}`).toBe(200);
  return { branch: { sid: cRes.json.sessionId, title }, parent };
}

/** 打开支线（从侧栏支线分组点开，单屏）。 */
async function openBranchSingle(page, parentTitle, branchTitle) {
  await ensureProjectExpanded(page, ws.name);
  const parentRow = page.locator('[data-cgui="session-row"]').filter({ hasText: parentTitle }).first();
  const sbGroup = await expandSideBranchesInSidebar(page, parentRow);
  await sbGroup.locator('[data-testid="sidebar-side-branch-row"]').filter({ hasText: branchTitle }).first().click();
  await expect(page.locator('[data-testid="side-branch-bar"]').first()).toBeVisible({ timeout: 10_000 });
}

const moreBtn = (page, paneIndex = null) => (paneIndex == null
  ? page.locator('[data-testid="side-branch-more-btn"]').first()
  : page.locator('[data-testid="pane"]').nth(paneIndex).locator('[data-testid="side-branch-more-btn"]').first());
const moreMenu = (page) => page.locator('[data-testid="side-branch-more-menu"]').first();

async function openMore(page, paneIndex = null) {
  await moreBtn(page, paneIndex).click();
  await expect(moreMenu(page), '点击「更多」应弹出菜单').toBeVisible({ timeout: 5_000 });
  return moreMenu(page);
}

test('T01 [行为1/7/8] 支线控制条只留标识/继承摘要/「更多」，其余选项不再常驻，展开继承历史入口不存在', async ({ page }) => {
  const { branch, parent } = await createBranch('R389_T01_收纳支线', { parentTitle: 'R389_T01_母会话' });
  await page.setViewportSize({ width: 1400, height: 900 });
  await bootApp(page, { baseURL: srv.base });
  await openBranchSingle(page, parent.title, branch.title);

  const bar = page.locator('[data-testid="side-branch-bar"]').first();
  await expect(bar).toContainText('支线会话');
  await expect(page.locator('[data-testid="side-branch-inherit-bar"]').first(), '来源单行文案应可见').toContainText(/继承自「R389_T01_母会话」前 3 轮对话/);
  await expect(moreBtn(page), '控制条应有「更多」按钮').toBeVisible();

  // 原常驻按钮不得再直接显示在页面上（菜单未打开）
  for (const id of ['side-branch-tools-toggle', 'side-branch-notify-toggle', 'side-branch-summarize-to-parent', 'side-branch-promote', 'side-branch-locate-source', 'side-branch-close-split']) {
    await expect(page.locator(`[data-testid="${id}"]`), `菜单未打开时 ${id} 不应直接可见`).toBeHidden();
  }
  for (const re of [/^完整工具$/, /仅对话（零工具）/, /完成后通知主会话/, /总结带回主输入框/, /升格为独立主会话/, /定位来源/]) {
    await expect(page.getByRole('button', { name: re }).first(), `菜单未打开时不应直接出现按钮 ${re}`).toBeHidden();
  }

  // 「展开继承历史」彻底删除
  await expect(page.locator('[data-testid="side-branch-toggle-inherited"]')).toHaveCount(0);
  await expect(page.locator('[data-testid="side-branch-inherit-boundary"]')).toHaveCount(0);
  await expect(page.getByRole('button', { name: /展开继承历史|收起继承历史/ })).toHaveCount(0);
  expect(await page.locator('body').innerText(), '页面文本不应再出现「展开继承历史」').not.toContain('展开继承历史');
});

test('T02 [行为2/3/4] 「更多」菜单含各选项且开关可用，点击外部/Esc 收起', async ({ page }) => {
  const { branch, parent } = await createBranch('R389_T02_菜单支线', { parentTitle: 'R389_T02_母会话' });
  await page.setViewportSize({ width: 1400, height: 900 });
  await bootApp(page, { baseURL: srv.base });
  await openBranchSingle(page, parent.title, branch.title);

  let menu = await openMore(page);
  for (const id of ['side-branch-tools-toggle', 'side-branch-notify-toggle', 'side-branch-summarize-to-parent', 'side-branch-promote', 'side-branch-locate-source']) {
    await expect(menu.locator(`[data-testid="${id}"]`).first(), `「更多」菜单应包含 ${id}`).toBeVisible({ timeout: 5_000 });
  }
  await expect(menu.getByText(/完整工具|仅对话/).first(), '菜单应显示工具模式当前状态').toBeVisible();
  await expect(menu.getByText('完成后通知主会话').first()).toBeVisible();

  // 工具模式开关：点一下翻转，菜单收起；再打开再点切回
  const tools0 = await menu.locator('[data-testid="side-branch-tools-toggle"]').first().getAttribute('aria-pressed');
  await menu.locator('[data-testid="side-branch-tools-toggle"]').first().click();
  await expect(menu, '点击菜单项生效后菜单应收起').toBeHidden({ timeout: 5_000 });
  menu = await openMore(page);
  const tools1 = await menu.locator('[data-testid="side-branch-tools-toggle"]').first().getAttribute('aria-pressed');
  expect(tools1, '点工具模式项后 aria-pressed 应翻转').not.toBe(tools0);
  await menu.locator('[data-testid="side-branch-tools-toggle"]').first().click();
  await expect(menu).toBeHidden({ timeout: 5_000 });
  menu = await openMore(page);
  expect(await menu.locator('[data-testid="side-branch-tools-toggle"]').first().getAttribute('aria-pressed'), '再点应切回原状态').toBe(tools0);

  // 通知开关
  const notify0 = await menu.locator('[data-testid="side-branch-notify-toggle"]').first().getAttribute('aria-pressed');
  await menu.locator('[data-testid="side-branch-notify-toggle"]').first().click();
  await expect(menu).toBeHidden({ timeout: 5_000 });
  menu = await openMore(page);
  const notify1 = await menu.locator('[data-testid="side-branch-notify-toggle"]').first().getAttribute('aria-pressed');
  expect(notify1, '点通知项后 aria-pressed 应翻转').not.toBe(notify0);

  // Esc 关闭且不触发操作
  await page.keyboard.press('Escape');
  await expect(menu, '按 Esc 应关闭「更多」菜单').toBeHidden({ timeout: 5_000 });

  // 点击菜单外关闭
  menu = await openMore(page);
  await page.locator('[data-testid="side-branch-inherit-bar"]').first().click({ position: { x: 20, y: 8 } });
  await expect(menu, '点击菜单外区域应关闭「更多」菜单').toBeHidden({ timeout: 5_000 });
  await expect(page.locator('[data-testid="side-branch-bar"]').first()).toBeVisible();
});

test('T03 [行为3] 分屏支线：「更多」菜单里点「定位来源」定位母会话轮次，点「关闭分屏」关掉支线分屏', async ({ page }) => {
  const parentTitle = 'R389_T03_母会话';
  const { branch, parent } = await createBranch('R389_T03_分屏支线', { parentTitle, upToUuid: 0 });
  void branch;
  await page.setViewportSize({ width: 1400, height: 900 });
  await bootApp(page, { baseURL: srv.base });
  await openSessionRow(page, parentTitle, { workspaceName: ws.name, waitText: 'R389_T03_母会话_A3' });

  const parentRow = page.locator('[data-cgui="session-row"]').filter({ hasText: parentTitle }).first();
  const sbGroup = await expandSideBranchesInSidebar(page, parentRow);
  const sbRow = sbGroup.locator('[data-testid="sidebar-side-branch-row"]').filter({ hasText: 'R389_T03_分屏支线' }).first();
  await sbRow.hover();
  await sbRow.locator('[data-testid="side-branch-open-split"]').first().click();
  await expect(page.locator('[data-testid="pane"]')).toHaveCount(2, { timeout: 10_000 });
  const pane1 = page.locator('[data-testid="pane"]').nth(1);
  await expect(pane1.locator('[data-testid="side-branch-bar"]').first()).toBeVisible({ timeout: 8_000 });

  let menu = await openMore(page, 1);
  await expect(menu.locator('[data-testid="side-branch-close-split"]').first(), '分屏时「更多」菜单应包含关闭分屏').toBeVisible({ timeout: 5_000 });
  await menu.locator('[data-testid="side-branch-locate-source"]').first().click();
  await expect(menu).toBeHidden({ timeout: 5_000 });
  await expect(page.locator('[data-testid="pane"]').first().locator('[data-source-highlight="1"]').first(), '点「定位来源」后母会话目标节点应高亮').toBeVisible({ timeout: 8_000 });

  menu = await openMore(page, 1);
  await menu.locator('[data-testid="side-branch-close-split"]').first().click();
  await expect(page.locator('[data-testid="pane"]'), '点「关闭分屏」后应回到单窗格').toHaveCount(1, { timeout: 8_000 });
  await expect(page.locator('[data-testid="side-branch-bar"]'), '关闭支线分屏后支线控制条不再显示').toHaveCount(0, { timeout: 5_000 });
});

test('T04 [行为5] 草稿支线同样收进「更多」菜单，菜单内「定位来源」可用，无展开继承历史入口', async ({ page }) => {
  const parentTitle = 'R389_T04_草稿母会话';
  const parent = srv.seedSession(ws, {
    title: parentTitle,
    turns: [
      { q: 'R389_T04_源提问1', a: 'R389_T04_源回复1' },
      { q: 'R389_T04_源提问2', a: 'R389_T04_源回复2' },
    ],
  });
  void parent;
  await page.setViewportSize({ width: 1400, height: 900 });
  await bootApp(page, { baseURL: srv.base });
  await openSessionRow(page, parentTitle, { workspaceName: ws.name, waitText: 'R389_T04_源回复2' });

  const pane0 = page.locator('[data-testid="pane"]').first();
  await pane0.getByText('R389_T04_源回复1').first().hover();
  await pane0.locator('[data-testid="turn-open-side-branch"]').first().click();
  await expect(page.locator('[data-testid="pane"]')).toHaveCount(2, { timeout: 10_000 });
  const pane1 = page.locator('[data-testid="pane"]').nth(1);
  await expect(pane1.locator('[data-testid="side-branch-bar"]').first()).toBeVisible({ timeout: 8_000 });
  await expect(pane1.locator('[data-testid="side-branch-bar"]').first()).toContainText('支线草稿');
  await expect(pane1.locator('[data-testid="side-branch-locate-source"]'), '草稿条上不应再常驻定位来源按钮').toBeHidden();
  await expect(pane1.locator('[data-testid="side-branch-toggle-inherited"]')).toHaveCount(0);

  const menu = await openMore(page, 1);
  for (const id of ['side-branch-tools-toggle', 'side-branch-notify-toggle', 'side-branch-locate-source']) {
    await expect(menu.locator(`[data-testid="${id}"]`).first(), `草稿「更多」菜单应包含 ${id}`).toBeVisible({ timeout: 5_000 });
  }
  await menu.locator('[data-testid="side-branch-locate-source"]').first().click();
  await expect(pane0.locator('[data-source-highlight="1"]').first(), '草稿点「定位来源」后母会话目标节点应高亮').toBeVisible({ timeout: 8_000 });
  await expect(pane0.getByText('R389_T04_源回复1').first()).toBeInViewport({ timeout: 4_000 });
});

test('T05 [行为8/9] 长支线继承历史默认折叠且不再有展开入口：无按钮无分界，空态不再提示展开，仍显示继承轮数', async ({ page }) => {
  const parent = srv.seedLongToolSession(ws, { title: 'R389_T05_超长主会话', turnCount: 16 });
  const cRes = await srv.api('POST', '/api/side-branches', {
    parentSessionId: parent.sid,
    projectHash: ws.hash,
    title: 'R389_T05_超长支线',
  });
  expect(cRes.status).toBe(200);

  await page.setViewportSize({ width: 1400, height: 900 });
  await bootApp(page, { baseURL: srv.base });
  await openBranchSingle(page, 'R389_T05_超长主会话', 'R389_T05_超长支线');

  await expect(page.locator('[data-testid="side-branch-inherit-bar"]').first(), '来源锚点条应显示跨页总继承轮数').toContainText(/继承自「R389_T05_超长主会话」前 16 轮对话/);
  await expect(page.locator('[data-testid="side-branch-toggle-inherited"]')).toHaveCount(0);
  await expect(page.locator('[data-testid="side-branch-inherit-boundary"]')).toHaveCount(0);
  await expect(page.getByRole('button', { name: /展开继承历史|收起继承历史/ })).toHaveCount(0);

  const bodyText = await page.locator('body').innerText();
  expect(bodyText, '折叠空态应说明已折叠的继承历史轮数').toContain('已折叠来自主会话的 16 轮继承历史');
  expect(bodyText, '空态提示不应再引导去展开继承历史').not.toContain('展开继承历史');
  expect(bodyText, '继承的母会话历史消息正文不得显示').not.toContain('R389_T05_超长主会话_A1');
  expect(bodyText, '继承的母会话历史消息正文不得显示').not.toContain('R389_T05_超长主会话_Q1');

  // 「更多」菜单里也没有展开继承历史的入口
  const menu = await openMore(page);
  const menuText = await menu.innerText();
  expect(menuText, '「更多」菜单不应包含展开继承历史').not.toContain('继承历史');
  await page.keyboard.press('Escape');
});
