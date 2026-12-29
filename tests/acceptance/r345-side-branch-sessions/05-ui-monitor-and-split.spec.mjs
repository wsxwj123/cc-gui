// r345-side-branch-sessions 纯黑盒 UI 验收（二）：T12、T13、T14、T15
// 覆盖 B12(支线一键分屏与 6 窗格全忙保护)、B13(子智能体一键分屏与移动端适配)、
// B14(会话监控第 3 无图标折叠栏目「支线会话」状态机全规则)、B15(右侧全局监控面板与顶栏主会话面包屑同步)
import { test as base, expect } from '@playwright/test';
import { startIsolatedServer, uniq, waitFor } from './helpers/harness.mjs';
import {
  bootApp,
  ensureProjectExpanded,
  openSessionRow,
  composerInput,
  openSessionMonitorDrawer,
  openGlobalMonitorPanel,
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
  srv = await startIsolatedServer({ tag: 'ui-monitor-split' });
  ws = srv.createWorkspace('r345-ui-b');
});

test.afterEach(async () => {
  if (srv) await stopAllActiveChats(srv.base);
});

test.afterAll(async () => {
  if (srv) await srv.stop();
});

async function selectSplitPaneCount(page, n) {
  const trigger = page.locator('[data-testid="pane-count"]').first();
  try {
    await trigger.waitFor({ state: 'visible', timeout: 2_000 });
    await trigger.click();
    const opt = page.locator(`[data-testid="pane-count-${n}"]`).first();
    await opt.waitFor({ state: 'visible', timeout: 2_000 });
    await opt.click();
  } catch {
    const splitBtn = page.locator('[data-cgui="topbar"]').getByRole('button', { name: /分屏/ }).first();
    await splitBtn.click();
    const dlg = page.getByRole('dialog').filter({ hasText: '分屏数量' }).first();
    await expect(dlg).toBeVisible({ timeout: 5_000 });
    await dlg.getByRole('button', { name: String(n), exact: true }).click();
  }
  await expect(page.locator('[data-testid="pane"]')).toHaveCount(n, { timeout: 10_000 });
}

test('T12 [B12] 左侧栏与会话监控双支持一键「分屏打开」支线、重复点击聚焦既有窗格，以及 6 窗格全忙保护拒绝覆盖', async ({ page }) => {
  const run = uniq('t12');
  const parent = srv.seedSession(ws, { title: 'T12分屏主会话' });
  const b1 = (await srv.api('POST', '/api/side-branches', { parentSessionId: parent.sid, projectHash: ws.hash, title: 'T12支线一' })).json.sessionId;
  const b2 = (await srv.api('POST', '/api/side-branches', { parentSessionId: parent.sid, projectHash: ws.hash, title: 'T12支线二' })).json.sessionId;

  const mainStart = `t12-mstart-${run}.flag`;
  const mainGo = `t12-mgo-${run}.flag`;
  srv.writeScript(`t12_main_${run}`, [
    { touchFile: mainStart },
    { waitFile: mainGo, timeoutMs: 30_000 },
    { say: `T12_MAIN_FINISH_${run}` },
  ]);

  await page.setViewportSize({ width: 1440, height: 900 });
  await bootApp(page, { baseURL: srv.base });
  await openSessionRow(page, 'T12分屏主会话', { workspaceName: ws.name });

  // 1) 主会话进入流式运行态
  const input = composerInput(page);
  await input.fill(`T12流式主任务 R345_SCRIPT:t12_main_${run}`);
  await input.press('Enter');
  expect(await waitFor(() => srv.hasCtl(mainStart), 15_000), '前置：主会话进入运行态').toBeTruthy();

  // 2) 从左侧栏支线行点击「分屏打开」（[data-testid="side-branch-open-split"]）-> 单窗格自动切双分屏，主会话稳留原格不中断
  const parentRow = page.locator('[data-cgui="session-row"]').filter({ hasText: 'T12分屏主会话' }).first();
  const sbRow1 = page.locator('[data-testid="sidebar-side-branch-row"]').filter({ hasText: 'T12支线一' }).first();
  try {
    await sbRow1.waitFor({ state: 'visible', timeout: 1_500 });
  } catch {
    await parentRow.locator('button[aria-expanded], [aria-label*="展开"], [title*="展开"]').first().click();
    await expect(sbRow1).toBeVisible({ timeout: 8_000 });
  }
  await sbRow1.hover();
  const sbSplitBtn = sbRow1.locator('[data-testid="side-branch-open-split"]').first();
  await expect(sbSplitBtn, '左侧栏支线行须提供 [data-testid="side-branch-open-split"]').toBeVisible({ timeout: 6_000 });
  await sbSplitBtn.click();

  await expect(page.locator('[data-testid="pane"]'), '单窗格点击分屏打开支线后须自动切为双分屏').toHaveCount(2, { timeout: 10_000 });
  await expect(page.locator('[data-testid="side-branch-bar"]').first(), '新分屏窗格须打开支线一').toBeVisible({ timeout: 10_000 });

  // 重复点击同一支线的「分屏打开」-> 直接聚焦既有窗格，绝不新开第 3 屏
  await sbRow1.hover();
  await sbSplitBtn.click();
  await page.waitForTimeout(250);
  await expect(page.locator('[data-testid="pane"]'), '对已打开支线重复点分屏不得新建第 3 窗格').toHaveCount(2);

  // 3) 从主窗格的「会话监控」抽屉对支线二点击 [data-testid="monitor-side-branch-open-split"] -> 扩至 3 窗格
  const pane0 = page.locator('[data-testid="pane"]').first();
  await pane0.click({ position: { x: 40, y: 40 } });
  const { drawer } = await openSessionMonitorDrawer(pane0);
  const monGroup = drawer.locator('[data-testid="session-monitor-group-side-branches"]').first();
  if ((await monGroup.getAttribute('aria-expanded')) !== 'true') await monGroup.click();
  const monRow2 = drawer.locator('[data-testid="monitor-side-branch-row"]').filter({ hasText: 'T12支线二' }).first();
  await expect(monRow2).toBeVisible({ timeout: 8_000 });
  await monRow2.locator('[data-testid="monitor-side-branch-open-split"]').first().click();
  await expect(page.locator('[data-testid="pane"]'), '从会话监控分屏打开第 2 条支线须新增至 3 窗格').toHaveCount(3, { timeout: 10_000 });

  // 确认主会话全程未被中断
  expect(srv.readCliLogs().some((l) => l.kind === 'control_req' && l.sid === parent.sid && l.subtype === 'interrupt')).toBe(false);
  srv.touchCtl(mainGo);
  await expect(page.getByText(`T12_MAIN_FINISH_${run}`).first()).toBeVisible({ timeout: 20_000 });

  // 4) 验证 6 窗格全部运行中时点击第 7 条支线的「分屏打开」-> 弹非阻塞提示并拒绝覆盖任何运行中窗格
  const busySessions = [parent.sid, b1, b2];
  for (let i = 3; i <= 6; i += 1) {
    const r = await srv.api('POST', '/api/side-branches', { parentSessionId: parent.sid, projectHash: ws.hash, title: `T12满窗支线${i}` });
    expect(r.status).toBe(200);
    busySessions.push(r.json.sessionId);
  }
  const extraSeventh = (await srv.api('POST', '/api/side-branches', { parentSessionId: parent.sid, projectHash: ws.hash, title: 'T12第七条受拒支线' })).json.sessionId;
  expect(extraSeventh).toBeTruthy();

  const busyGoAll = `t12-all6-${run}.flag`;
  srv.writeScript(`t12_busy6_${run}`, [{ waitFile: busyGoAll, timeoutMs: 30_000 }, { say: 'BUSY6_END' }]);

  try {
    await selectSplitPaneCount(page, 6);
    const panes = page.locator('[data-testid="pane"]');
    // 在 6 个窗格分别打开前 6 个会话并使其全部进入运行态
    for (let i = 0; i < 6; i += 1) {
      await srv.api('POST', '/api/chat', {
        sessionId: busySessions[i],
        cwd: ws.cwd,
        prompt: `满窗占位${i} R345_SCRIPT:t12_busy6_${run}`,
        permissionMode: 'default',
      });
    }
    // 将前 6 个会话对应装入 6 个窗格（通过侧栏先确保 6 窗格各自有运行中会话）
    const targetTitles = ['T12分屏主会话', 'T12支线一', 'T12支线二', 'T12满窗支线3', 'T12满窗支线4', 'T12满窗支线5'];
    for (let i = 0; i < 6; i += 1) {
      await panes.nth(i).click({ position: { x: 25, y: 25 } });
      const rowLoc = i === 0
        ? page.locator('[data-cgui="session-row"]').filter({ hasText: targetTitles[0] }).first()
        : page.locator('[data-testid="sidebar-side-branch-row"]').filter({ hasText: targetTitles[i] }).first();
      await expect(rowLoc).toBeVisible({ timeout: 8_000 });
      await rowLoc.click();
    }

    // 尝试对第 7 条支线点「分屏打开」-> 仍保持 6 窗格、弹出非阻塞提示、且未覆盖任何运行中窗格
    const row7 = page.locator('[data-testid="sidebar-side-branch-row"]').filter({ hasText: 'T12第七条受拒支线' }).first();
    await expect(row7).toBeVisible({ timeout: 8_000 });
    await row7.hover();
    await row7.locator('[data-testid="side-branch-open-split"]').first().click();

    await expect(page.locator('[data-testid="pane"]'), '6 窗格全忙时窗格总数仍为 6').toHaveCount(6);
    await expect(page.getByText(/全部.*运行中|窗格.*运行中|无法.*覆盖|已达.*上限/).first(), '6 窗格全忙时须弹出非阻塞提示').toBeVisible({ timeout: 8_000 });
    await expect(page.locator('[data-testid="pane"]').filter({ hasText: 'T12第七条受拒支线' }), '严禁覆盖任何运行中窗格打开第 7 条支线').toHaveCount(0);
  } finally {
    srv.touchCtl(busyGoAll);
  }
});

test('T13 [B13] 左侧栏与会话监控双支持一键「分屏打开」子智能体，重复点击聚焦既有窗格，移动端单窗格切换不写隐藏槽', async ({ page }) => {
  const parent = srv.seedSession(ws, { title: 'T13子智能体分屏主会话' });
  srv.seedSubagents(ws, parent.sid);

  await page.setViewportSize({ width: 1440, height: 900 });
  await bootApp(page, { baseURL: srv.base });
  await openSessionRow(page, 'T13子智能体分屏主会话', { workspaceName: ws.name });

  // 1) 从左侧栏子智能体行点击 [data-testid="subagent-open-split"] -> 自动双分屏展示子智能体 1 详情
  const parentRow = page.locator('[data-cgui="session-row"]').filter({ hasText: 'T13子智能体分屏主会话' }).first();
  const subRow1 = page.locator('[data-testid="sidebar-subagent-row"]').filter({ hasText: /R345代码安全复查|code-reviewer/ }).first();
  try {
    await subRow1.waitFor({ state: 'visible', timeout: 1_500 });
  } catch {
    await parentRow.locator('button[aria-expanded], [aria-label*="展开"], [title*="展开"]').first().click();
    await expect(subRow1).toBeVisible({ timeout: 8_000 });
  }
  await subRow1.hover();
  const subSplitBtn = subRow1.locator('[data-testid="subagent-open-split"]').first();
  await expect(subSplitBtn, '左侧栏子智能体行须提供 [data-testid="subagent-open-split"]').toBeVisible({ timeout: 6_000 });
  await subSplitBtn.click();

  await expect(page.locator('[data-testid="pane"]'), '分屏打开子智能体后须自动进入双分屏').toHaveCount(2, { timeout: 10_000 });
  await expect(page.getByText('R345_SUB1_REPORT_OK').first(), '新分屏窗格须渲染子智能体 1 详情内容').toBeVisible({ timeout: 12_000 });

  // 重复点击同一子智能体分屏打开 -> 聚焦既有窗格，不增至 3 窗格
  await subRow1.hover();
  await subSplitBtn.click();
  await page.waitForTimeout(250);
  await expect(page.locator('[data-testid="pane"]'), '重复点击同一子智能体分屏打开不得重复开第 3 窗格').toHaveCount(2);

  // 2) 从主窗格「会话监控」抽屉点击子智能体 2 的 [data-testid="monitor-subagent-open-split"] -> 在第 3 窗格打开
  const pane0 = page.locator('[data-testid="pane"]').first();
  await pane0.click({ position: { x: 40, y: 40 } });
  const { drawer } = await openSessionMonitorDrawer(pane0);
  const subGroupBtn = drawer.locator('[data-testid="session-monitor-group-subagents"]').first();
  if ((await subGroupBtn.getAttribute('aria-expanded')) !== 'true') await subGroupBtn.click();
  const monSubSplit2 = drawer.locator('[data-testid="monitor-subagent-open-split"]').nth(1);
  await expect(monSubSplit2, '会话监控子智能体条目须提供 [data-testid="monitor-subagent-open-split"]').toBeVisible({ timeout: 8_000 });
  await monSubSplit2.click();

  await expect(page.locator('[data-testid="pane"]'), '从会话监控分屏打开第 2 个子智能体须打开第 3 窗格').toHaveCount(3, { timeout: 10_000 });
  await expect(page.getByText('R345_SUB2_REPORT_OK').first(), '新分屏窗格须渲染子智能体 2 详情内容').toBeVisible({ timeout: 12_000 });

  // 3) 移动端窄屏（< 768px）：点击子智能体打开直接单窗格切换且不写入隐藏分屏槽
  await page.setViewportSize({ width: 390, height: 844 });
  await bootApp(page, { baseURL: srv.base, cleanStorage: true });
  const openDrawerBtn = page.getByRole('button', { name: /打开会话列表菜单|会话列表|打开侧栏/ }).first();
  try {
    await openDrawerBtn.waitFor({ state: 'visible', timeout: 4_000 });
    await openDrawerBtn.click();
    const wsNav = page.getByRole('button', { name: '会话与工作区' }).first();
    try { await wsNav.waitFor({ state: 'visible', timeout: 2_000 }); await wsNav.click(); } catch { /* 已在列表 */ }
  } catch { /* 已展开 */ }
  await openSessionRow(page, 'T13子智能体分屏主会话', { workspaceName: ws.name });

  const { drawer: mobDrawer } = await openSessionMonitorDrawer(page);
  const mobSubGroup = mobDrawer.locator('[data-testid="session-monitor-group-subagents"]').first();
  if ((await mobSubGroup.getAttribute('aria-expanded')) !== 'true') await mobSubGroup.click();
  const mobOpenTarget = mobDrawer.locator('[data-testid="monitor-subagent-open-split"], button').filter({ hasText: /查看|打开|分屏|R345代码安全复查/ }).first();
  await mobOpenTarget.click();
  await expect(page.getByText('R345_SUB1_REPORT_OK').first(), '移动端须直接单窗格切换展示子智能体详情').toBeVisible({ timeout: 12_000 });
  // 校验未写入隐藏多分屏槽（单窗格 ≤ 1）
  expect(await page.locator('[data-testid="pane"]').count(), '移动端窄屏不得开启多窗格分屏').toBeLessThanOrEqual(1);
});

test('T14 [B14] 会话监控 0/0/0 空态可见，第 3 无图标折叠栏目「支线会话」顺序、智能默认、手动记忆、>=2s 刷新稳态、0->1 自展与会话隔离', async ({ page }) => {
  const emptyA = srv.seedSession(ws, { title: 'T14空态主会话A' });
  const emptyB = srv.seedSession(ws, { title: 'T14对照主会话B' });

  await page.setViewportSize({ width: 1440, height: 900 });
  await bootApp(page, { baseURL: srv.base });
  await openSessionRow(page, 'T14空态主会话A', { workspaceName: ws.name });

  // 1) 0 子智能体 / 0 后台任务 / 0 支线空态下，会话监控胶囊仍可见
  const { drawer } = await openSessionMonitorDrawer(page);

  const subBtn = drawer.locator('[data-testid="session-monitor-group-subagents"]').first();
  const bgBtn = drawer.locator('[data-testid="session-monitor-group-bgtasks"]').first();
  const sbBtn = drawer.locator('[data-testid="session-monitor-group-side-branches"]').first();
  await expect(subBtn).toBeVisible();
  await expect(bgBtn).toBeVisible();
  await expect(sbBtn, '会话监控须新增第 3 折叠栏目 [data-testid="session-monitor-group-side-branches"]').toBeVisible();

  // 校验第 3 栏目位置排在「子智能体」「后台任务」之后且无前置小图标（仅 1 个折叠箭头 svg）
  const audit = await drawer.evaluate((root) => {
    const sub = root.querySelector('[data-testid="session-monitor-group-subagents"]');
    const bg = root.querySelector('[data-testid="session-monitor-group-bgtasks"]');
    const sb = root.querySelector('[data-testid="session-monitor-group-side-branches"]');
    const order = [sub, bg, sb].map((el) => el ? el.getBoundingClientRect().top : -1);
    return {
      order,
      sbTag: sb?.tagName,
      sbSvgCount: sb ? sb.querySelectorAll('svg').length : -1,
      sbText: (sb?.innerText || '').trim(),
    };
  });
  expect(audit.sbTag, '支线会话折叠头须为原生 <button>').toBe('BUTTON');
  expect(audit.sbText).toContain('支线会话');
  expect(audit.sbSvgCount, `第 3 栏目「支线会话」须为无前置小图标风格（仅 1 个折叠箭头 svg），实际 ${audit.sbSvgCount}`).toBe(1);
  expect(audit.order[0] < audit.order[1] && audit.order[1] < audit.order[2], `「支线会话」须排在「子智能体」「后台任务」之后，实际纵坐标 ${JSON.stringify(audit.order)}`).toBe(true);

  // 2) 0 条时默认折叠且计数为 0
  const sbCount = drawer.locator('[data-testid="session-monitor-side-branches-count"]').first();
  await expect(sbCount).toHaveText('0');
  await expect(sbBtn, '0 条支线时首次打开须默认折叠').toHaveAttribute('aria-expanded', 'false');

  // 3) 抽屉打开状态下通过 API 创建首条支线（0 -> 1）-> 未手动操作过的「支线会话」须自动展开
  const firstSb = await srv.api('POST', '/api/side-branches', { parentSessionId: emptyA.sid, projectHash: ws.hash, title: 'T14首条支线' });
  expect(firstSb.status).toBe(200);
  await expect(sbCount, '创建首条支线后计数须实时更新为 1').toHaveText('1', { timeout: 10_000 });
  await expect(sbBtn, '未手动折展时计数 0 -> 1 须自动展开').toHaveAttribute('aria-expanded', 'true', { timeout: 10_000 });
  const sbList = drawer.locator('[data-testid="session-monitor-side-branches-list"]').first();
  await expect(sbList).toBeVisible();
  await expect(sbList.locator('[data-testid="monitor-side-branch-row"]').first()).toContainText('T14首条支线');
  await expect(drawer.locator('[data-testid="monitor-new-side-branch"]').first(), '栏目内须提供 [data-testid="monitor-new-side-branch"]').toBeVisible();

  // 4) 手动折叠「支线会话」-> 历经 >= 2 秒周期刷新及再新增支线均保持折叠不弹开；三组折展互不干扰
  await sbBtn.click();
  await expect(sbBtn).toHaveAttribute('aria-expanded', 'false');
  await bgBtn.click(); // 展开后台任务以验证三组独立
  await expect(bgBtn).toHaveAttribute('aria-expanded', 'true');
  await expect(sbBtn, '操作「后台任务」不得影响「支线会话」手动折叠态').toHaveAttribute('aria-expanded', 'false');

  await page.waitForTimeout(2_300);
  await expect(sbBtn, '等待 >= 2 秒周期刷新后不得重置用户手动折叠态').toHaveAttribute('aria-expanded', 'false');

  const secondSb = await srv.api('POST', '/api/side-branches', { parentSessionId: emptyA.sid, projectHash: ws.hash, title: 'T14第二条支线' });
  expect(secondSb.status).toBe(200);
  await expect(sbCount).toHaveText('2', { timeout: 10_000 });
  await expect(sbBtn, '用户手动折叠后再新增支线须保持折叠不强行弹开').toHaveAttribute('aria-expanded', 'false');

  // 5) 切换至对照主会话 B（先给 B 建 1 条支线）-> 各自折展状态独立隔离不串用，B 首次打开应按 >0 默认展开
  expect((await srv.api('POST', '/api/side-branches', { parentSessionId: emptyB.sid, projectHash: ws.hash, title: 'T14主会话B之支线' })).status).toBe(200);
  await openSessionRow(page, 'T14对照主会话B', { workspaceName: ws.name });
  const { drawer: drawerB } = await openSessionMonitorDrawer(page);
  await expect(drawerB.locator('[data-testid="session-monitor-group-side-branches"]').first(), '切换至主会话 B 后折展状态须独立隔离，有支线默认展开').toHaveAttribute('aria-expanded', 'true', { timeout: 8_000 });
  await expect(drawerB.locator('[data-testid="session-monitor-side-branches-count"]').first()).toHaveText('1');

  // 6) 点击「快速切换」([data-testid="monitor-side-branch-open"]) 进入支线后，抽屉仍展示所属主会话同族支线并标注「当前」
  await drawerB.locator('[data-testid="monitor-side-branch-open"]').first().click();
  await expect(page.locator('[data-testid="side-branch-bar"]').first()).toBeVisible({ timeout: 10_000 });
  const { drawer: drawerInBranch } = await openSessionMonitorDrawer(page);
  const groupInBranch = drawerInBranch.locator('[data-testid="session-monitor-group-side-branches"]').first();
  if ((await groupInBranch.getAttribute('aria-expanded')) !== 'true') await groupInBranch.click();
  await expect(drawerInBranch.locator('[data-testid="monitor-side-branch-row"]').first(), '在支线会话内打开会话监控须展示同族支线并标注「当前」').toContainText('当前');
});

test('T15 [B15] 右侧全局「监控」面板同步展示「支线会话」区块，切入支线点击顶栏主会话面包屑准确切回主会话', async ({ page }) => {
  const parent = srv.seedSession(ws, {
    title: 'T15全局监控主会话',
    turns: [
      { q: 'T15主会话问题', a: 'T15_PARENT_UNIQUE_BODY' },
      { q: 'T15主会话追问', a: 'T15_PARENT_BODY_2' },
    ],
  });
  const bRes = await srv.api('POST', '/api/side-branches', { parentSessionId: parent.sid, projectHash: ws.hash, title: 'T15监控联动支线' });
  expect(bRes.status).toBe(200);

  await page.setViewportSize({ width: 1440, height: 900 });
  await bootApp(page, { baseURL: srv.base });
  await openSessionRow(page, 'T15全局监控主会话', { workspaceName: ws.name, waitText: 'T15_PARENT_UNIQUE_BODY' });

  // 1) 打开右侧全局「监控」面板，确认同步包含可折叠的「支线会话」区块并展示该支线
  const globalMonitor = await openGlobalMonitorPanel(page);
  await expect(globalMonitor, '右侧全局监控面板须包含「支线会话」区块').toContainText('支线会话', { timeout: 8_000 });
  await expect(globalMonitor, '右侧全局监控面板须同步展示该支线标题').toContainText('T15监控联动支线', { timeout: 8_000 });

  // 从全局监控面板点击切入支线会话
  await globalMonitor.getByText('T15监控联动支线').first().click();

  // 2) 校验支线顶部控制条及全部公开开关锚点可见
  const bar = page.locator('[data-testid="side-branch-bar"]').first();
  await expect(bar, '进入支线会话须渲染 [data-testid="side-branch-bar"]').toBeVisible({ timeout: 10_000 });
  await expect(page.locator('[data-testid="side-branch-tools-toggle"]').first(), '控制条须提供工具模式开关').toBeVisible();
  const notifyToggle = page.locator('[data-testid="side-branch-notify-toggle"]').first();
  await expect(notifyToggle, '控制条须提供完成后通知主会话开关').toBeVisible();

  // 点击通知开关验证状态提示锚点（[data-testid="side-branch-notify-status"]）出现（当前跨会话默认关闭）
  await notifyToggle.click();
  await expect(page.locator('[data-testid="side-branch-notify-status"]').first(), '开启通知开关后须呈现通知状态提示 [data-testid="side-branch-notify-status"]').toBeVisible({ timeout: 8_000 });

  // 3) 点击支线顶栏所属主会话面包屑（[data-testid="side-branch-parent-breadcrumb"]）准确切回主会话
  const breadcrumb = page.locator('[data-testid="side-branch-parent-breadcrumb"]').first();
  await expect(breadcrumb, '支线顶栏须显示所属主会话可点击面包屑 [data-testid="side-branch-parent-breadcrumb"]').toBeVisible({ timeout: 8_000 });
  await expect(breadcrumb).toContainText('T15全局监控主会话');
  await breadcrumb.click();

  await expect(page.locator('[data-testid="side-branch-bar"]'), '点击面包屑切回主会话后支线控制条应消失').toHaveCount(0, { timeout: 8_000 });
  await expect(page.getByText('T15_PARENT_UNIQUE_BODY').first(), '切回主会话后须展现主会话正文').toBeVisible({ timeout: 10_000 });
});
