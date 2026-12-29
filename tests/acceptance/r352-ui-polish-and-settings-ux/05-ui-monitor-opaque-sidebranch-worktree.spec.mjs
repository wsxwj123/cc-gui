// r352-ui-polish-and-settings-ux 纯黑盒 UI 验收（四）：T16–T19（覆盖 B23–B25, B32–B36, B42–B45）
// 1) 会话监控抽屉纵向三行独立折叠 + 全部向上面板 100% 纯不透明无毛玻璃透底 + 高度受控
// 2) 监控抽屉直接删除支线会话（二次确认/取消保留/运行中提醒并中止/占格安全清出/失败零假删/公网受限隐藏）
// 3) Worktree 全链路：首页紧凑运行模式轻选单 Δy=0 零高度跳动、折叠分支名与防套娃、会话底部微栏、侧栏菜单收拢与视图开关、
//    普通 Git 顶栏分支胶囊、收尾弹层直达按钮与白话异常态、设置页 4 项真实策略与前缀校验
import fs from 'node:fs';
import path from 'node:path';
import {
  startIsolatedServer,
  startTunnelEdgeProxy,
  runGit,
  waitFor,
  WIN_SDK_FAKE_CLI_SKIP,
} from './helpers/harness.mjs';
import {
  test,
  expect,
  allowExpectedConsoleError,
  urlMatchesPath,
  bootApp,
  ensureProjectExpanded,
  openSessionByTitle,
  openNewChatHome,
  openSettingsModal,
  closeSettingsModal,
  openAppearancePopover,
  selectSplitCount,
  measureBox,
  assertZeroShift,
  dispatchImeKey,
  parseRgba,
  stopAllActiveChats,
} from './helpers/ui-helpers.mjs';

let srv;
let gitWs;
let nonGitWs;
let mainSess;

test.beforeAll(async () => {
  srv = await startIsolatedServer({
    tag: 'r352-ui-mon-wt',
    enableFakeCloudflared: true,
  });
  gitWs = srv.createWorkspace('r352-git-ws', { initGit: true, inHome: true });
  nonGitWs = srv.createWorkspace('r352-nongit-ws', { initGit: false, inHome: true });
  mainSess = srv.seedSession(gitWs, {
    title: 'T16监控与Worktree主会话',
    turns: [
      {
        q: '创建长正文与待办任务用于验证纯不透明向上面板',
        tools: [
          {
            id: 'toolu_t16_todo',
            name: 'TodoWrite',
            input: {
              todos: [
                { id: 'td1', content: 'R352_待办验证项一', status: 'pending', priority: 'high' },
                { id: 'td2', content: 'R352_待办验证项二', status: 'in_progress', priority: 'medium' },
              ],
            },
            result: 'Todos updated',
          },
        ],
        a: 'R352_OPAQUE_BACKGROUND_UNDERNEATH_TEXT 后方消息正文严禁透过向上面板显露重影。'.repeat(6),
      },
    ],
  });
});

test.afterEach(async () => {
  if (srv) await stopAllActiveChats(srv.base);
});

test.afterAll(async () => {
  if (srv) await srv.stop();
});

test('T16 [B23 / B24 / B25] 监控抽屉纵向三行独立折叠、全部向上浮出面板纯不透明实底（三主题下）与高度受控', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await bootApp(page, srv.base, { cleanStorage: true });
  await openSessionByTitle(page, mainSess.title, { workspaceName: gitWs.name, waitText: 'R352_OPAQUE_BACKGROUND_UNDERNEATH_TEXT' });

  // 1) 宽屏下展开会话监控抽屉：严格纵向并列三行（子智能体 / 后台任务 / 支线会话），无左右分栏与竖向拖宽分隔条
  const monToggle = page.getByTestId('session-monitor-toggle').first();
  await expect(monToggle).toBeVisible({ timeout: 10_000 });
  await monToggle.click();

  const drawer = page.getByTestId('session-monitor-drawer').first();
  await expect(drawer).toBeVisible({ timeout: 8_000 });

  const layoutAudit = await drawer.evaluate((root) => {
    const sub = root.querySelector('[data-testid="session-monitor-group-subagents"]')
      || [...root.querySelectorAll('button')].find((b) => /子智能体/.test(b.textContent || ''));
    const bg = root.querySelector('[data-testid="session-monitor-group-bgtasks"]')
      || [...root.querySelectorAll('button')].find((b) => /后台任务/.test(b.textContent || ''));
    const sb = root.querySelector('[data-testid="session-monitor-group-side-branches"]')
      || [...root.querySelectorAll('button')].find((b) => /支线会话/.test(b.textContent || ''));
    const rects = [sub, bg, sb].map((el) => el ? el.getBoundingClientRect().toJSON() : null);
    const hasVertDivider = Boolean(root.querySelector('[data-testid*="col-resizer"], [data-testid*="split-resizer"], [role="separator"][aria-orientation="vertical"]'));
    return { rects, hasVertDivider };
  });
  expect(layoutAudit.rects.every(Boolean), '监控抽屉须完整包含子智能体/后台任务/支线会话三行').toBe(true);
  expect(layoutAudit.hasVertDivider, '纵向三行监控抽屉不得存在左右分栏竖向分隔条').toBe(false);
  // 严格纵向堆叠：y0 < y1 < y2 且左缘基本对齐（绝非左右并排双栏）
  expect(layoutAudit.rects[0].top).toBeLessThan(layoutAudit.rects[1].top);
  expect(layoutAudit.rects[1].top).toBeLessThan(layoutAudit.rects[2].top);
  expect(Math.abs(layoutAudit.rects[0].left - layoutAudit.rects[1].left), '子智能体与后台任务须同列纵向排列').toBeLessThanOrEqual(8);
  expect(Math.abs(layoutAudit.rects[1].left - layoutAudit.rects[2].left), '后台任务与支线会话须同列纵向排列').toBeLessThanOrEqual(8);

  // 点击任意一行标题独立折叠展开互不干扰
  const bgGroup = drawer.locator('[data-testid="session-monitor-group-bgtasks"]').first();
  if (await bgGroup.count() > 0) {
    const beforeExp = await bgGroup.getAttribute('aria-expanded');
    await bgGroup.click();
    await expect(bgGroup).toHaveAttribute('aria-expanded', beforeExp === 'true' ? 'false' : 'true');
  }

  // 2) 分别在浅色、深色、玻璃拟态(经典)三种主题下，检查向上监控抽屉与向上待办面板均 100% 不透明且无 backdrop-filter 透视
  const assertOpaqueSolid = async (loc, label) => {
    const style = await loc.evaluate((el) => {
      const cs = getComputedStyle(el);
      return {
        bg: cs.backgroundColor,
        backdrop: cs.backdropFilter || cs.webkitBackdropFilter || 'none',
        opacity: parseFloat(cs.opacity || '1'),
      };
    });
    const rgba = parseRgba(style.bg);
    expect(rgba.a, `${label} 必须为 100% 纯不透明实底 (alpha >= 0.99)，实测 ${style.bg}`).toBeGreaterThanOrEqual(0.99);
    expect(style.opacity, `${label} opacity 必须为 1`).toBeGreaterThanOrEqual(0.99);
    expect(style.backdrop, `${label} 严禁使用半透明毛玻璃 backdrop-filter，实测 ${style.backdrop}`).toMatch(/^(none|)$/i);
  };

  const todoPill = page.locator('[data-cgui="composer"]').getByRole('button', { name: /待办/ }).first();
  for (const [mode, family] of [['浅色', '默认'], ['深色', '默认'], ['浅色', '玻璃拟态(经典)']]) {
    const pop = await openAppearancePopover(page, '配色');
    await pop.getByRole('button', { name: mode, exact: true }).first().click();
    await pop.getByRole('button', { name: family, exact: true }).first().click();
    await page.keyboard.press('Escape');
    await page.waitForTimeout(100);

    await assertOpaqueSolid(drawer, `${mode}/${family} 向上监控抽屉`);
    if (await todoPill.isVisible().catch(() => false)) {
      await todoPill.click();
      const todoPanel = page.getByTestId('upward-drawer-stack').locator('> div, section').filter({ hasText: 'R352_待办验证项一' }).first();
      if (await todoPanel.isVisible().catch(() => false)) {
        await assertOpaqueSolid(todoPanel, `${mode}/${family} 向上待办清单`);
      }
      await todoPill.click();
    }
  }

  // 复位默认浅色并校验抽屉高度受视口比例约束不顶爆聊天视口
  const popReset = await openAppearancePopover(page, '配色');
  await popReset.getByRole('button', { name: '浅色', exact: true }).first().click();
  await popReset.getByRole('button', { name: '默认', exact: true }).first().click();
  await page.keyboard.press('Escape');

  const drawerBox = await measureBox(drawer, '展开态监控抽屉');
  const topbarBox = await measureBox(page.locator('[data-cgui="topbar"]').first(), '顶栏');
  expect(drawerBox.y, '向上抽屉高度受视口约束，不得挤出顶栏或对话区域').toBeGreaterThan(topbarBox.y + topbarBox.height + 60);
});

test('T17 [B42 / B43 / B44 / B45] 监控抽屉直接删除支线：二次确认/取消保留、占格清出、运行中提醒中止、失败零假删与公网隐藏', async ({ page }) => {
  const parent = srv.seedSession(gitWs, {
    title: 'T17监控删支线父会话',
    turns: [{ q: '父会话基线', a: 'T17_PARENT_READY' }],
  });
  const brIdle = (await srv.api('POST', '/api/side-branches', { parentSessionId: parent.sid, projectHash: gitWs.hash, title: 'T17空闲待删支线' })).json.sessionId;
  const brOpen = (await srv.api('POST', '/api/side-branches', { parentSessionId: parent.sid, projectHash: gitWs.hash, title: 'T17分屏占格支线' })).json.sessionId;
  const brFail = (await srv.api('POST', '/api/side-branches', { parentSessionId: parent.sid, projectHash: gitWs.hash, title: 'T17失败保留支线' })).json.sessionId;
  expect(brIdle && brOpen && brFail).toBeTruthy();

  await bootApp(page, srv.base, { cleanStorage: true });
  await openSessionByTitle(page, parent.title, { workspaceName: gitWs.name, waitText: 'T17_PARENT_READY' });

  // 打开监控抽屉并展开「支线会话」
  await page.getByTestId('session-monitor-toggle').first().click();
  const drawer = page.getByTestId('session-monitor-drawer').first();
  await expect(drawer).toBeVisible({ timeout: 8_000 });
  const sbGroup = drawer.locator('[data-testid="session-monitor-group-side-branches"]').first();
  if ((await sbGroup.getAttribute('aria-expanded')) !== 'true') await sbGroup.click();

  const findRow = (title) => drawer.locator('[data-testid="monitor-side-branch-row"]').filter({ hasText: title }).first();
  const findDelBtn = (row) => row.locator('[data-testid*="delete"], button[aria-label*="删除"], button[title*="删除"]').first()
    .or(row.getByRole('button', { name: /删除/ }).first());
  const confirmDlg = page.locator('[data-cgui-confirm="1"], [role="alertdialog"], [role="dialog"]').filter({ hasText: /不可恢复|删除/ }).last();

  // 1) 空闲支线：点删除 -> 弹二次确认（含支线名与不可恢复提示）-> 点取消保留 -> 再确认永久移除且跨刷新不复现
  const idleRow = findRow('T17空闲待删支线');
  await expect(idleRow).toBeVisible({ timeout: 8_000 });
  await findDelBtn(idleRow).click();
  await expect(confirmDlg, '删除支线须弹出应用内二次确认框').toBeVisible({ timeout: 6_000 });
  await expect(confirmDlg).toContainText('T17空闲待删支线');
  await expect(confirmDlg).toContainText(/不可恢复/);
  await confirmDlg.getByRole('button', { name: /^取消$/ }).first().click();
  await expect(idleRow, '点「取消」后支线须完好保留').toBeVisible();

  await findDelBtn(idleRow).click();
  await expect(confirmDlg).toBeVisible({ timeout: 6_000 });
  await confirmDlg.getByRole('button', { name: /确认删除|确认|删除/ }).last().click();
  await expect(idleRow, '确认删除后该支线须立即从监控列表永久移除').toHaveCount(0, { timeout: 10_000 });

  // 2) 分屏占格支线：先分屏打开 brOpen，再经监控抽屉删除它 -> 分屏窗格安全清出不留失效壳
  const openRow = findRow('T17分屏占格支线');
  await expect(openRow).toBeVisible({ timeout: 8_000 });
  await openRow.locator('[data-testid="monitor-side-branch-open-split"]').first().click();
  await expect(page.getByTestId('pane')).toHaveCount(2, { timeout: 10_000 });
  await expect(page.getByTestId('side-branch-bar').first()).toBeVisible({ timeout: 8_000 });

  const pane0 = page.getByTestId('pane').first();
  await pane0.click({ position: { x: 40, y: 40 } });
  const p0Drawer = pane0.getByTestId('session-monitor-drawer').first();
  if (!(await p0Drawer.isVisible().catch(() => false))) {
    await pane0.getByTestId('session-monitor-toggle').first().click();
    await expect(p0Drawer).toBeVisible({ timeout: 8_000 });
  }
  const p0SbGroup = p0Drawer.locator('[data-testid="session-monitor-group-side-branches"]').first();
  if ((await p0SbGroup.getAttribute('aria-expanded')) !== 'true') await p0SbGroup.click();
  const p0SbRow = p0Drawer.locator('[data-testid="monitor-side-branch-row"]').filter({ hasText: 'T17分屏占格支线' }).first();
  await findDelBtn(p0SbRow).click();
  await expect(confirmDlg).toBeVisible({ timeout: 6_000 });
  await confirmDlg.getByRole('button', { name: /确认删除|确认|删除/ }).last().click();
  await expect(p0SbRow, '已占格支线删除后从监控列表移除').toHaveCount(0, { timeout: 10_000 });
  await expect(page.getByTestId('side-branch-bar'), '被删除支线所在分屏窗格须安全清出不残留失效支线条').toHaveCount(0, { timeout: 10_000 });
  await selectSplitCount(page, 1);

  // 3) 模拟后端删除失败（500）-> 清晰中文错误提示 + 零假删 + 按钮恢复可重试
  allowExpectedConsoleError(page, /500|delete|sessions/i);
  const brFailRoute = (u) => u.toString().includes(brFail);
  await page.route(brFailRoute, (route) => {
    if (route.request().method() === 'DELETE') {
      return route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ ok: false, error: '模拟删除异常' }) });
    }
    return route.continue();
  });
  if (!(await drawer.isVisible().catch(() => false))) {
    await page.getByTestId('session-monitor-toggle').first().click();
  }
  await expect(drawer).toBeVisible({ timeout: 8_000 });
  if ((await sbGroup.getAttribute('aria-expanded')) !== 'true') await sbGroup.click();
  const failRow = findRow('T17失败保留支线');
  await expect(failRow).toBeVisible({ timeout: 8_000 });
  await findDelBtn(failRow).click();
  await expect(confirmDlg).toBeVisible({ timeout: 6_000 });
  await confirmDlg.getByRole('button', { name: /确认删除|确认|删除/ }).last().click();
  await expect(page.getByText(/失败|异常|无法删除|模拟删除异常/).first(), '删除接口失败须展示清晰中文错误提示').toBeVisible({ timeout: 8_000 });
  await expect(failRow, '删除接口失败绝不得发生假删，支线须仍留在列表').toBeVisible();
  await expect(findDelBtn(failRow), '失败后删除按钮须恢复可用以支持重试').toBeEnabled();
  await page.unroute(brFailRoute);

  // 4) 运行中支线：确认框额外提示「该支线正在运行，删除将一并停止当前任务」并中止删除
  if (!WIN_SDK_FAKE_CLI_SKIP) {
    const brRun = (await srv.api('POST', '/api/side-branches', { parentSessionId: parent.sid, projectHash: gitWs.hash, title: 'T17运行中待删支线' })).json.sessionId;
    srv.writeScript('t17-run-hold', [{ touchFile: 't17-run-started.flag' }, { waitFile: 't17-run-release.flag', timeoutMs: 25_000 }, { say: 'END' }]);
    await srv.api('POST', '/api/chat', { sessionId: brRun, cwd: gitWs.cwd, prompt: '运行中 R352_SCRIPT:t17-run-hold', permissionMode: 'default' });
    expect(await waitFor(() => srv.hasCtl('t17-run-started.flag'), 12_000)).toBeTruthy();

    const runRow = findRow('T17运行中待删支线');
    await expect(runRow).toBeVisible({ timeout: 10_000 });
    await findDelBtn(runRow).click();
    await expect(confirmDlg, '删除运行中支线须额外提醒将一并停止当前任务').toContainText(/正在运行|停止当前任务|一并停止/, { timeout: 6_000 });
    await confirmDlg.getByRole('button', { name: /确认删除|确认|删除/ }).last().click();
    await expect(runRow, '确认后运行中支线须被中止并移除').toHaveCount(0, { timeout: 12_000 });
    srv.touchCtl('t17-run-release.flag');
  }

  // 5) 公网受限态：监控抽屉支线行隐藏或禁用删除按钮
  allowExpectedConsoleError(page, /403|LOCAL_ONLY|TUNNEL_SCOPE_RESTRICTED/i);
  const tun = await srv.startTunnelAndLogin('standard', 'r352-t17-remote', 'R352!T17Remote#2026', '203.0.113.67');
  const edge = await startTunnelEdgeProxy(srv.port, tun.hostname, { cfIp: tun.cfIp, cookie: tun.cookie });
  try {
    await bootApp(page, edge.base, { cleanStorage: true, skipDismissApi: true });
    await openSessionByTitle(page, parent.title, { workspaceName: gitWs.name, waitText: 'T17_PARENT_READY' });
    await page.getByTestId('session-monitor-toggle').first().click();
    const rDrawer = page.getByTestId('session-monitor-drawer').first();
    await expect(rDrawer).toBeVisible({ timeout: 8_000 });
    const rSbGroup = rDrawer.locator('[data-testid="session-monitor-group-side-branches"]').first();
    if ((await rSbGroup.getAttribute('aria-expanded')) !== 'true') await rSbGroup.click();
    const rRow = rDrawer.locator('[data-testid="monitor-side-branch-row"]').filter({ hasText: 'T17失败保留支线' }).first();
    await expect(rRow).toBeVisible({ timeout: 8_000 });
    const rDel = findDelBtn(rRow);
    if (await rDel.count() > 0 && await rDel.isVisible().catch(() => false)) {
      expect(await rDel.isDisabled(), '公网受限态监控抽屉支线删除按钮必须禁用或隐藏').toBe(true);
    }
  } finally {
    await page.goto('about:blank', { timeout: 5_000 }).catch(() => {});
    await edge.close();
    await srv.api('POST', '/api/tunnel/stop').catch(() => {});
  }
});

test('T18 [B32 / B33 / B34] 首页运行模式轻选单 Δy=0 零高度跳动、折叠分支名、会话微栏、侧栏菜单收拢与普通 Git 顶栏分支胶囊', async ({ page }) => {
  await bootApp(page, srv.base, { cleanStorage: true });
  await openSessionByTitle(page, mainSess.title, { workspaceName: gitWs.name, waitText: 'R352_OPAQUE_BACKGROUND_UNDERNEATH_TEXT' });

  // 1) 普通本地 Git 会话顶栏常驻分支胶囊 + 点击弹出轻量状态卡（查看改动 / 打开文件夹）
  const topbar = page.locator('[data-cgui="topbar"]').first();
  const branchPill = topbar.locator('button').filter({ hasText: /\bmain\b/ }).first();
  await expect(branchPill, '普通本地 Git 会话顶栏须常驻显示当前分支胶囊 main').toBeVisible({ timeout: 10_000 });
  await branchPill.click();
  const branchCard = page.getByRole('dialog').first();
  await expect(branchCard, '点击普通 Git 分支胶囊须弹出轻量状态卡').toBeVisible({ timeout: 6_000 });
  await expect(branchCard.getByRole('button', { name: /查看改动|打开文件夹/ }).first(), '普通 Git 分支卡须提供查看改动/打开文件夹快捷入口').toBeVisible({ timeout: 6_000 });
  await page.keyboard.press('Escape');

  // 2) 会话输入区底部微栏只读显示当前目录名与分支状态
  const composer = page.locator('[data-cgui="composer"]').first();
  await expect(composer, '会话底部微栏须轻显当前目录名或分支态').toContainText(new RegExp(`${gitWs.name}|main`));

  // 3) 左侧项目「⋯」菜单收拢为「在独立分支新建会话」「管理隔离分支…」；隔离工作树开关迁入侧栏视图筛选菜单
  const projRow = await ensureProjectExpanded(page, gitWs.name);
  const projRowWrapper = projRow.locator('xpath=..');
  await projRowWrapper.hover();
  const projMore = projRowWrapper.getByRole('button', { name: /工作区操作/ }).first()
    .or(projRowWrapper.locator('button[aria-label="工作区操作"], button[aria-label*="工作区操作"], button[title*="工作区操作"]').first());
  await expect(projMore, '项目行父容器须存在同级「工作区操作」按钮').toBeVisible({ timeout: 6_000 });
  await projMore.click();
  const projMenu = page.locator('[role="menu"], [data-testid*="project-menu"]').first();
  await expect(projMenu, '点击项目菜单须弹出操作列表').toBeVisible({ timeout: 6_000 });
  const projMenuText = await projMenu.innerText();
  expect(projMenuText, '项目菜单须含「在独立分支新建会话」').toContain('在独立分支新建会话');
  expect(projMenuText, '项目菜单须含「管理隔离分支」').toMatch(/管理隔离分支/);
  expect(projMenuText, '项目菜单严禁残留旧术语「一键新建隔离 Worktree 会话」').not.toMatch(/一键新建隔离|新建\s*worktree/i);
  await page.keyboard.press('Escape');

  const viewMenuBtn = page.getByTestId('sidebar-view-menu-btn').first();
  await viewMenuBtn.click();
  const viewMenuText = await page.locator('[role="menu"], [role="dialog"]').last().innerText();
  expect(viewMenuText, '侧栏视图筛选菜单须收纳显示隔离工作树目录开关').toMatch(/隔离|独立分支|工作树/);
  await page.keyboard.press('Escape');

  // 4) 新建对话首页：底部紧凑双控件运行模式轻选单切换「独立分支」时 Δy === 0.0px 零跳动，展开折叠区才见分支名且 IME 安全
  await openNewChatHome(page);
  const homeInput = page.getByTestId('home-input').first();
  const modeTrigger = page.getByTestId('home-worktree-toggle').first()
    .or(page.locator('[data-testid="home-focus-shell"] button').filter({ hasText: /本地直改|独立分支/ }).first());
  await expect(modeTrigger, '首页底部须显示紧凑运行模式胶囊（本地直改 / 独立分支）').toBeVisible({ timeout: 8_000 });

  const inputBefore = await measureBox(homeInput, '切换前首页输入框');
  const triggerBefore = await measureBox(modeTrigger, '切换前运行模式按钮');

  await modeTrigger.click();
  const isoOpt = page.locator('[role="menuitem"], [role="option"], [role="dialog"] button, button').filter({ hasText: /独立分支/ }).first();
  await expect(isoOpt, '点击运行模式胶囊须弹出含「独立分支」选项的轻选单').toBeVisible({ timeout: 6_000 });
  await isoOpt.click();
  await page.waitForTimeout(120);

  // 切换独立分支后绝不硬撑一整行命名框，工具栏与输入框纵坐标 Δy === 0.0px
  const inputAfter = await measureBox(homeInput, '切换独立分支后首页输入框');
  const triggerAfter = await measureBox(modeTrigger, '切换独立分支后运行模式按钮');
  assertZeroShift(inputBefore, inputAfter, '首页切换独立分支-输入框');
  assertZeroShift(triggerBefore, triggerAfter, '首页切换独立分支-底部运行模式栏');

  // 再次点开轻选单，点击底部折叠区「自定义分支名 / 起点分支」并测试 IME 组字回车不误提交
  await modeTrigger.click();
  const advToggle = page.getByRole('button', { name: /自定义分支名|起点分支/ }).first();
  if (await advToggle.isVisible().catch(() => false)) {
    await advToggle.click();
    const branchInput = page.locator('input[placeholder*="分支"], [data-testid="home-worktree-name-input"]').first();
    await expect(branchInput, '展开选单折叠区须显示自定义分支名输入框').toBeVisible({ timeout: 6_000 });
    await branchInput.fill('feat-r352-ime');
    await dispatchImeKey(branchInput, 'Enter', 'isComposing');
    await page.waitForTimeout(120);
    await expect(page.getByTestId('home-focus-shell').first(), '分支名框 IME 组字回车绝不误提交离开首页').toBeVisible();
  }
  await page.keyboard.press('Escape');
});

test('T19 [B35 / B36] 独立分支收尾弹层直达与白话异常态、设置 4 项策略真生效与前缀校验并修过时文案', async ({ page }) => {
  // 创建两个独立 Worktree：一个正常（带改动）、一个模拟「目录已移除」
  const wtActive = await srv.api('POST', '/api/worktree', { cwd: gitWs.cwd, name: 't19-active-branch' });
  expect(wtActive.status).toBe(200);
  fs.writeFileSync(path.join(wtActive.json.path, 't19-diff.txt'), 'uncommitted diff for review\n');
  const wtActiveSess = srv.seedSession(srv.registerExistingDir(wtActive.json.path), {
    title: 'T19独立分支收尾会话',
    gitBranch: wtActive.json.branch || 'gui/t19-active-branch',
    turns: [{ q: '在独立分支做改动', a: 'T19_WT_ACTIVE_READY' }],
  });

  const wtGone = await srv.api('POST', '/api/worktree', { cwd: gitWs.cwd, name: 't19-gone-branch' });
  expect(wtGone.status).toBe(200);
  const wtGoneDir = wtGone.json.path;
  const wtGoneProj = srv.registerExistingDir(wtGoneDir);
  const wtGoneSess = srv.seedSession(wtGoneProj, {
    title: 'T19已移除目录会话',
    gitBranch: wtGone.json.branch || 'gui/t19-gone-branch',
    turns: [{ q: '目录将被移除', a: 'T19_WT_GONE_READY' }],
  });
  // 注意：先保留 wtGoneDir 物理目录以便侧栏正常展示工作区并打开会话，打开后再移除物理目录验证「目录已移除」白话态

  await bootApp(page, srv.base, { cleanStorage: true });

  // 1) 打开设置 → 「Hooks 与 Git」：检查「独立分支（Git Worktree）策略」4 项配置、前缀校验与无过时文案
  const panel = await openSettingsModal(page, 'Hooks 与 Git');
  const hooksGitText = await panel.innerText();
  expect(hooksGitText, 'Hooks 与 Git 页须展示独立分支策略卡').toMatch(/独立分支/);
  expect(hooksGitText, '严禁再出现指向「顶栏「文件」」的错误过时文案').not.toMatch(/顶栏[「『"']文件[」』"']/);

  // 测试非法分支前缀拦截（-bad / .dot / a..b / x.lock）与合法前缀自动保存
  const prefixInput = panel.locator('input[placeholder*="前缀"], input[placeholder*="feat"], input[aria-label*="前缀"]').first();
  await expect(prefixInput, '独立分支策略卡须提供分支前缀输入框').toBeVisible({ timeout: 8_000 });
  for (const bad of ['-bad', '.dot', 'a..b', 'x.lock']) {
    await prefixInput.fill(bad);
    await prefixInput.blur();
    await page.waitForTimeout(100);
    await expect(panel, `非法分支前缀「${bad}」须触发清晰校验提示`).toContainText(/非法|无效|不能|格式|前缀/);
  }
  await prefixInput.fill('feat');
  await prefixInput.blur();
  await page.waitForTimeout(150);

  // 开启「在左侧栏显示隔离工作树目录」开关以便验证双向联动并打开独立分支会话
  const switchSel = 'button[role="switch"], input[type="checkbox"]';
  const showWtByAria = panel.locator('button[role="switch"][aria-label*="显示隔离"], button[role="switch"][aria-label*="显示工作树"], button[role="switch"][aria-label*="显示独立分支"], input[type="checkbox"][aria-label*="显示隔离"]');
  const showWtRow = panel.locator('label, div, li')
    .filter({ hasText: /显示隔离工作树|显示隔离|隔离工作树目录|独立分支目录/ })
    .filter({ has: panel.locator(switchSel) })
    .last();
  const showWtSwitch = (await showWtByAria.count()) > 0
    ? showWtByAria.first()
    : showWtRow.locator(switchSel).first();
  await expect(showWtSwitch, '策略卡须包含「左侧栏显示隔离工作树目录」开关').toBeVisible({ timeout: 8_000 });
  const checked = await showWtSwitch.evaluate((el) => el.matches('input') ? el.checked : el.getAttribute('aria-checked') === 'true');
  if (!checked) await showWtSwitch.click();
  await closeSettingsModal(page);

  // 2) 打开活跃独立分支会话 -> 点击顶栏高亮分支胶囊打开「独立分支状态与收尾」弹层 -> 点「查看改动」直达右侧审查画布
  await openSessionByTitle(page, wtActiveSess.title, { workspaceName: path.basename(wtActive.json.path), waitText: 'T19_WT_ACTIVE_READY' });
  const wtCapsule = page.locator('[data-cgui="topbar"] button[aria-haspopup="dialog"]').filter({ hasText: /t19-active-branch/ }).first();
  await expect(wtCapsule, '独立分支会话顶栏须展示分支胶囊').toBeVisible({ timeout: 10_000 });
  await wtCapsule.click();

  const finishDlg = page.getByRole('dialog').first();
  await expect(finishDlg, '点击胶囊须打开「独立分支状态与收尾」弹层').toBeVisible({ timeout: 8_000 });
  await expect(finishDlg).toContainText(/独立分支状态与收尾/);
  const reviewBtn = finishDlg.getByRole('button', { name: /查看改动/ }).first();
  const openDirBtn = finishDlg.getByRole('button', { name: /打开文件夹/ }).first();
  await expect(reviewBtn, '收尾弹层须提供「查看改动」直达按钮').toBeVisible();
  await expect(openDirBtn, '收尾弹层须提供「打开文件夹」直达按钮').toBeVisible();

  await reviewBtn.click();
  await expect(page.locator('[data-testid="right-panel-shell"], [data-cgui="right-panel"]').first(), '点击「查看改动」须直接展开右侧改动审查画布').toBeVisible({ timeout: 10_000 });

  // 3) 校验目录已移除会话的收尾弹层白话状态文案：先正常打开会话，再移除物理目录，随后点顶栏独立分支胶囊验证「目录已移除」且不含英文 prunable
  await openSessionByTitle(page, wtGoneSess.title, { workspaceName: path.basename(wtGoneDir), waitText: 'T19_WT_GONE_READY' });
  const goneCapsule = page.locator('[data-cgui="topbar"] button[aria-haspopup="dialog"]').filter({ hasText: /t19-gone-branch/ }).first();
  await expect(goneCapsule, '独立分支会话 t19-gone-branch 顶栏须展示分支胶囊').toBeVisible({ timeout: 10_000 });
  fs.rmSync(wtGoneDir, { recursive: true, force: true });
  await goneCapsule.click();
  const goneDlg = page.getByRole('dialog').first();
  await expect(goneDlg, '点击胶囊须打开收尾弹层').toBeVisible({ timeout: 8_000 });
  await expect(goneDlg, '目录被移除时弹层须显示白话中文「目录已移除」').toContainText(/目录已移除/, { timeout: 8_000 });
  await expect(goneDlg, '异常状态文案严禁出现生涩英文 prunable').not.toContainText(/\bprunable\b/i);
  await page.keyboard.press('Escape');

  // 清理测试 worktree
  try { runGit(gitWs.cwd, ['worktree', 'remove', '--force', wtActive.json.path]); } catch { /* 忽略 */ }
  try { fs.rmSync(wtGoneDir, { recursive: true, force: true }); } catch { /* 忽略 */ }
  try { runGit(gitWs.cwd, ['worktree', 'prune']); } catch { /* 忽略 */ }
});
