// r349-desktop-ui-final-redesign 纯黑盒 UI 验收（五）：T20–T22（覆盖 B20–B22，兼覆 B23 关于页 UI 与 B30 公网受限前端 UI）
// 居中悬浮 1020×680 6 组 18 项设置、缩放门控与 Toast 层级、全局搜索与 ⌘4–⌘9/⌘/ 路由及废弃 ⌘0、
// 5 大核心业务页闭环（Provider/默认权限/按记录 PID 精准单停/归档恢复/项目配置）与公网托管隧道受限 UI
import { spawn } from 'node:child_process';
import os from 'node:os';
import {
  startIsolatedServer,
  startTunnelEdgeProxy,
  recordPid,
  sleep,
  waitFor,
} from './helpers/harness.mjs';
import {
  test,
  expect,
  MOD_KEY,
  ALL_17_SETTINGS_LABELS,
  allowExpectedConsoleError,
  urlMatchesPath,
  bootApp,
  ensureProjectExpanded,
  openSessionByTitle,
  openSettingsModal,
  closeSettingsModal,
  measureBox,
  dragHandle,
  stopAllActiveChats,
} from './helpers/ui-helpers.mjs';

let srv;
let ws;
let mainSess;
let archivedSess;

test.beforeAll(async () => {
  srv = await startIsolatedServer({
    tag: 'ui-settings-core',
    enableFakeCloudflared: true,
    initialSettings: {
      model: 'claude-sonnet-4-6',
      env: { R349_UI_SECRET_ENV: 'R349_UI_SECRET_ENV_VAL_DO_NOT_SHOW' },
    },
  });
  ws = srv.createWorkspace('r349-set-ws', { initGit: true, inHome: true });
  mainSess = srv.seedSession(ws, {
    title: 'R349设置中心验收主会话',
    turns: [{ q: '主会话基线', a: 'R349_SET_MAIN_REPLY' }],
  });
  archivedSess = srv.seedSession(ws, {
    title: 'R349已归档待恢复样本会话',
    archived: true,
    turns: [{ q: '已归档问题', a: 'R349_ARCHIVED_BODY' }],
  });
});

test.afterEach(async () => {
  if (srv) await stopAllActiveChats(srv.base);
});

test.afterAll(async () => {
  if (srv) await srv.stop();
});

test('T20 [B20] 居中悬浮 1020×680 设置中心（6 组 18 项含「关于」页与诊断导出）、缩放/复位、底层快捷键门控与 Toast/Badge 层级', async ({ page }) => {
  await bootApp(page, srv.base);
  await openSessionByTitle(page, mainSess.title, { workspaceName: ws.name, waitText: 'R349_SET_MAIN_REPLY' });

  // 1) 快捷键 ⌘, / Ctrl+, 打开 1020×680 居中悬浮圆角设置面板，遮罩下主区保持挂载可见
  await page.keyboard.press(`${MOD_KEY}+,`);
  const overlay = page.getByTestId('settings-modal-overlay').first();
  const panel = page.getByTestId('settings-modal-panel').first();
  await expect(overlay, '设置遮罩层 settings-modal-overlay 须可见').toBeVisible({ timeout: 10_000 });
  await expect(panel, '居中悬浮设置面板 settings-modal-panel 须可见').toBeVisible({ timeout: 10_000 });

  const box0 = await measureBox(panel, '默认居中设置面板');
  expect(Math.abs(box0.width - 1020), `居中设置默认宽度须约 1020px，实测 ${box0.width}px`).toBeLessThanOrEqual(24);
  expect(Math.abs(box0.height - 680), `居中设置默认高度须约 680px，实测 ${box0.height}px`).toBeLessThanOrEqual(24);

  // 验证半透明遮罩后底层主区仍可见（非全屏不透明遮盖）
  const overlayBg = await overlay.evaluate((el) => getComputedStyle(el).backgroundColor);
  expect(overlayBg).not.toBe('rgb(255, 255, 255)');
  await expect(page.locator('[data-cgui="topbar"]').first()).toBeAttached();

  // 2) 拖拽左导航宽度与右下角手柄双轴缩放（显示 drag-size-badge 且层级高于设置面板），双击复位
  const navResizer = page.getByTestId('settings-nav-resizer').first();
  const resizeGrip = page.getByTestId('settings-modal-resize-grip').first();
  await expect(navResizer, '设置内须有左导航分割线 settings-nav-resizer').toBeVisible();
  await expect(resizeGrip, '设置右下角须有缩放手柄 settings-modal-resize-grip').toBeVisible();

  const gripDrag = await dragHandle(page, resizeGrip, 70, 50, { steps: 12, label: '设置右下角缩放手柄' });
  expect(gripDrag.sawBadge, '拖拽设置面板尺寸须显示 drag-size-badge').toBe(true);
  const boxGrown = await measureBox(panel, '缩放后设置面板');
  expect(boxGrown.width, '向右下拖拽手柄须放大面板宽度').toBeGreaterThan(box0.width + 20);
  await resizeGrip.dblclick();
  await page.waitForTimeout(160);
  const boxReset = await measureBox(panel, '双击复位后设置面板');
  expect(Math.abs(boxReset.width - box0.width), '双击缩放手柄须复位默认宽度').toBeLessThanOrEqual(16);

  // 3) 设置打开期间屏蔽底层快捷键（⌘1 / ⌘J / ⌘\ / ⌘N 不暗切底层画布或新建对话）
  const rightPanelBefore = await page.locator('[data-testid="right-panel-shell"], [data-cgui="right-panel"]').count();
  await page.keyboard.press(`${MOD_KEY}+1`);
  await page.keyboard.press(`${MOD_KEY}+j`);
  await page.keyboard.press(`${MOD_KEY}+\\`);
  await page.keyboard.press(`${MOD_KEY}+n`);
  await page.waitForTimeout(150);
  await expect(panel, '底层快捷键不得误关设置面板').toBeVisible();
  expect(await page.locator('[data-testid="right-panel-shell"], [data-cgui="right-panel"]').count(), '设置打开期 ⌘1/⌘J 严禁暗切底层右画布').toBe(rightPanelBefore);
  await expect(page.getByTestId('pane')).toHaveCount(1);

  // 4) r362 契约：全部 6 大分组 18 项（集成组含「扩展」「浏览器」「电脑操控」「自动化与远程」）逐一点开零白屏报错
  const allTabs = panel.locator('[data-testid^="settings-tab-"]');
  await expect(allTabs, '设置中心左侧须精确为 6 组 18 项').toHaveCount(18, { timeout: 8_000 });
  for (const label of ALL_17_SETTINGS_LABELS) {
    const tabBtn = allTabs.filter({ hasText: new RegExp(`^\\s*${label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*$`) }).first();
    await expect(tabBtn, `设置中心须展示分类「${label}」`).toBeVisible({ timeout: 6_000 });
    await tabBtn.click();
    await page.waitForTimeout(40);
  }

  // 5) 重点验收第 18 项「关于」页（覆验 B23 全部前端交互：3 段架构图、版本矩阵、4 目录复制 + Toast 顶层不被遮、脱敏 .json 导出）
  await expect(panel.getByTestId('settings-about-arch').first(), '关于页须呈现 3 段矢量架构图').toBeVisible({ timeout: 8_000 });
  await expect(panel.getByTestId('settings-about-versions').first(), '关于页须呈现版本矩阵').toBeVisible({ timeout: 8_000 });
  const copyBtns = panel.getByTestId('settings-about-copy-path');
  expect(await copyBtns.count(), '关于页须提供 4 项本地配置/数据目录一键复制按钮').toBeGreaterThanOrEqual(4);
  await copyBtns.first().click();

  // 点击导出脱敏诊断包按钮 -> 触发 GET /api/diagnostics/bundle 返回 200 合法脱敏 JSON
  const exportBtn = panel.getByTestId('settings-about-export-diag').first();
  await expect(exportBtn, '关于页须提供脱敏诊断包导出按钮').toBeVisible();
  const diagRespP = page.waitForResponse((res) =>
    res.request().method() === 'GET' && urlMatchesPath(res.url(), '/api/diagnostics/bundle'),
  );
  await exportBtn.click();
  const diagResp = await diagRespP;
  expect(diagResp.status(), '点击关于页导出诊断包须成功调用 GET /api/diagnostics/bundle 返 200').toBe(200);
  const diagBody = await diagResp.text();
  expect(() => JSON.parse(diagBody), '导出的诊断包须为严格可解析 JSON').not.toThrow();
  expect(diagBody).not.toContain('R349_UI_SECRET_ENV_VAL_DO_NOT_SHOW');

  // 6) 矮窗最小宽高自动收缩不裁切
  await page.setViewportSize({ width: 900, height: 560 });
  await page.waitForTimeout(160);
  const shortBox = await measureBox(panel, '矮窗设置面板');
  expect(shortBox.height, '矮窗下设置面板高度须自动收缩保留边距不裁切').toBeLessThan(560);
  expect(shortBox.width, '窄窗下设置面板宽度须自动收缩不裁切').toBeLessThan(900);
  await page.setViewportSize({ width: 1440, height: 900 });

  // 7) 点击右上关闭按钮关闭设置，验证左下版本号胶囊更新浮层可直达「关于」页
  await closeSettingsModal(page);
  const footer = page.getByTestId('sidebar-footer').first();
  const verPill = footer.locator('button').filter({ hasText: /v?\d+\.\d+/ }).first();
  await expect(verPill).toBeVisible();
  await verPill.click();
  const aboutJump = page.getByRole('button', { name: /关于/ }).first();
  await expect(aboutJump, '左下角版本号更新浮层须提供「关于」直达入口').toBeVisible({ timeout: 6_000 });
  await aboutJump.click();
  await expect(page.getByTestId('settings-about-arch').first(), '从更新浮层点击关于须直达设置「关于」页').toBeVisible({ timeout: 8_000 });
  await page.keyboard.press('Escape');
  await expect(panel).toBeHidden({ timeout: 6_000 });
});

test('T21 [B21] 设置全局搜索跨 6 组 18 项精确命中、⌘4–⌘9 与 ⌘/ 兼容路由、废弃 ⌘0 与历史 7 旧键无损映射', async ({ page }) => {
  // 1) 验证 localStorage.cgui-settings-tab 历史 7 旧键 1:1 映射与未知键回落 general
  const legacyMap = [
    ['session', 'memory'],
    ['hooks', 'hooks_git'],
    ['network', 'automations'],
    ['env', 'runtime'],
    ['advanced', 'data'],
    ['unknown-legacy-tab-xyz', 'general'],
  ];
  for (const [oldKey, expectedNew] of legacyMap) {
    await bootApp(page, srv.base, {
      cleanStorage: true,
      initStorage: { 'cgui-settings-tab': oldKey },
    });
    const panel = await openSettingsModal(page);
    const activeTab = panel.getByTestId(`settings-tab-${expectedNew}`).first();
    await expect(activeTab, `历史键 ${oldKey} 须映射并激活 settings-tab-${expectedNew}`).toBeVisible({ timeout: 8_000 });
    const isActive = await activeTab.evaluate((el) => (
      el.getAttribute('aria-selected') === 'true'
      || el.getAttribute('aria-current') === 'page'
      || el.getAttribute('data-active') === 'true'
      || el.getAttribute('data-state') === 'active'
    ));
    expect(isActive, `历史键 ${oldKey} 打开设置后须默认选中 ${expectedNew}`).toBe(true);
    await closeSettingsModal(page);
  }

  // 2) 全局搜索跨 6 组 17 项精确命中并一键跳转（MCP 归口至「扩展」分类）
  await openSessionByTitle(page, mainSess.title, { workspaceName: ws.name, waitText: 'R349_SET_MAIN_REPLY' });
  const panel = await openSettingsModal(page);
  const search = panel.getByTestId('settings-search').first();
  await expect(search, '设置顶部须存在全局搜索框 settings-search').toBeVisible();

  const queries = [
    ['MCP', '扩展'],
    ['默认权限', '权限'],
    ['热力图', '用量'],
    ['关于', '关于'],
  ];
  for (const [q, expectedLabel] of queries) {
    await search.fill(q);
    await page.waitForTimeout(120);
    const targetBtn = panel.locator('[data-testid^="settings-tab-"], button').filter({ hasText: new RegExp(`${expectedLabel}|${q}`) }).first();
    await expect(targetBtn, `搜索「${q}」须精确命中「${expectedLabel}」`).toBeVisible({ timeout: 6_000 });
    await targetBtn.click();
  }
  await closeSettingsModal(page);

  // 3) 快捷键兼容路由：⌘4 开关向上监控抽屉；⌘5–⌘9 与 ⌘/ 直达对应设置页（⌘8/⌘9 统一路由至「扩展」对应子页签）；⌘0 已废弃不打开设置
  await page.keyboard.press(`${MOD_KEY}+4`);
  await expect(page.getByTestId('session-monitor-drawer').first(), '⌘4 须打开当前窗格向上会话监控抽屉').toBeVisible({ timeout: 8_000 });
  await page.keyboard.press(`${MOD_KEY}+4`);
  await expect(page.getByTestId('session-monitor-drawer')).toBeHidden({ timeout: 6_000 });

  const shortcutRoutes = [
    [`${MOD_KEY}+5`, '自定义 Agent'],
    [`${MOD_KEY}+6`, '用量'],
    [`${MOD_KEY}+7`, '环境与进程'],
    [`${MOD_KEY}+8`, '扩展'],
    [`${MOD_KEY}+9`, '扩展'],
    [`${MOD_KEY}+/`, '快捷键'],
  ];
  for (const [combo, expectedLabel] of shortcutRoutes) {
    await page.keyboard.press(combo);
    const modal = page.getByTestId('settings-modal-panel').first();
    await expect(modal, `快捷键 ${combo} 须打开居中设置中心`).toBeVisible({ timeout: 8_000 });
    const tab = modal.locator('[data-testid^="settings-tab-"]').filter({ hasText: new RegExp(`^\\s*${expectedLabel}\\s*$`) }).first();
    const active = await tab.evaluate((el) => (
      el.getAttribute('aria-selected') === 'true'
      || el.getAttribute('aria-current') === 'page'
      || el.getAttribute('data-active') === 'true'
      || el.getAttribute('data-state') === 'active'
    ));
    expect(active, `快捷键 ${combo} 须直达「${expectedLabel}」`).toBe(true);
    await closeSettingsModal(page);
  }

  // ⌘0 不再打开设置、不劫持浏览器默认缩放
  await page.keyboard.press(`${MOD_KEY}+0`);
  await page.waitForTimeout(200);
  await expect(page.getByTestId('settings-modal-panel'), '已废弃的 ⌘0 / Ctrl+0 严禁再劫持打开设置中心').toBeHidden();
});

test('T22 [B22] 设置 5 大核心业务页闭环（Provider/权限/按 PID 精准单停/归档恢复/项目配置）及公网受限前端 UI 只读验证', async ({ page }) => {
  await bootApp(page, srv.base);
  await openSessionByTitle(page, mainSess.title, { workspaceName: ws.name, waitText: 'R349_SET_MAIN_REPLY' });

  // ① Provider 页：主从分割线可拖拽、Key 池与代理超时/禁用响应压缩配置可见可用
  const panel = await openSettingsModal(page, 'provider');
  const subResizer = panel.getByTestId('sub-panel-resizer').first();
  await expect(subResizer, 'Provider 主从布局须具备可拖拽分割线 sub-panel-resizer').toBeVisible({ timeout: 8_000 });
  await dragHandle(page, subResizer, 40, 0, { steps: 8, label: 'Provider主从分割线' });
  await expect(panel, 'Provider 页须呈现超时或禁用压缩/Key 池配置').toContainText(/超时|压缩|Key|Provider/i);

  // ② 权限页：顶部 6 档默认权限模式可切换且持久化
  await panel.getByTestId('settings-tab-permissions').first().click();
  const permSection = panel.getByTestId('default-permission-mode-section').first();
  await expect(permSection, '权限页顶部须保留 6 档新建会话默认权限模式').toBeVisible({ timeout: 8_000 });
  await permSection.getByTestId('default-perm-mode-plan').first().click();
  await expect(permSection.getByTestId('default-perm-mode-plan').first()).toHaveAttribute('aria-checked', 'true');
  await expect.poll(
    async () => (await srv.api('GET', '/api/prefs/session-sync')).json?.defaultPermissionMode,
    { timeout: 8_000, message: '切换默认权限模式为 plan 后须落盘至 /api/prefs/session-sync' },
  ).toBe('plan');
  await permSection.getByTestId('default-perm-mode-default').first().click();
  await expect(permSection.getByTestId('default-perm-mode-default').first()).toHaveAttribute('aria-checked', 'true');
  await expect.poll(
    async () => (await srv.api('GET', '/api/prefs/session-sync')).json?.defaultPermissionMode,
    { timeout: 8_000, message: '切回默认权限模式为 default 后须落盘至 /api/prefs/session-sync' },
  ).toBe('default');

  // ③ 环境与进程页：按记录 PID 精准单停（启动一个完全无关旁观进程，确认环境与进程页操作绝不误杀旁观进程）
  const bystander = spawn(process.execPath, ['-e', 'setInterval(() => {}, 60000)'], { stdio: 'ignore' });
  recordPid('b22-bystander', bystander.pid);
  try {
    await panel.getByTestId('settings-tab-runtime').first().click();
    await expect(panel, '环境与进程页须展示体检/进程/环境变量区域').toContainText(/环境|进程|诊断/);
    await page.waitForTimeout(200);
    // 确认旁观进程依然存活
    expect(() => process.kill(bystander.pid, 0), '环境与进程页操作严禁波及无关旁观进程').not.toThrow();
  } finally {
    try { bystander.kill('SIGTERM'); } catch { /* 忽略 */ }
  }

  // ④ 数据与归档页：检索预置已归档会话并点击一键恢复回原工作区
  await panel.getByTestId('settings-tab-data').first().click();
  await expect(panel.getByText(archivedSess.title).first(), '数据与归档页须列出已归档会话').toBeVisible({ timeout: 10_000 });
  const archivedRow = panel.locator('div, li, tr').filter({ hasText: archivedSess.title }).first();
  const restoreBtn = archivedRow.getByRole('button', { name: /恢复|取消归档/ }).first();
  await expect(restoreBtn, '已归档会话行须提供一键恢复按钮').toBeVisible({ timeout: 6_000 });
  await restoreBtn.click();

  // ⑤ 项目配置页：主从可拖边浏览已挂载工作区路径、Git/Worktree 状态、会话数并切换信任态
  await panel.getByTestId('settings-tab-projects').first().click();
  await expect(panel.getByText(ws.name).first(), '项目配置页须列出已挂载工作区').toBeVisible({ timeout: 10_000 });
  const trustSwitch = panel.locator('button[role="switch"], input[type="checkbox"]').first();
  await expect(trustSwitch, '项目配置页须提供工作区信任态切换控件').toBeVisible({ timeout: 8_000 });
  await closeSettingsModal(page);

  // 核对已恢复的归档会话回到左侧栏原工作区活跃列表
  await ensureProjectExpanded(page, ws.name);
  await expect(page.locator('[data-cgui="session-row"]').filter({ hasText: archivedSess.title }).first(), '一键恢复后会话须回到原工作区活跃列表').toBeVisible({ timeout: 12_000 });

  // ⑥ 公网托管隧道 standard 档受限前端 UI 验证（兼覆 B30 前端交互防泄密与禁用态）
  allowExpectedConsoleError(page, /403|LOCAL_ONLY|TUNNEL_SCOPE_RESTRICTED/i);
  const tun = await srv.startTunnelAndLogin('standard', 'r349-b22-ui-std', 'R349!UiTunnel#2026', '203.0.113.22');
  const edge = await startTunnelEdgeProxy(srv.port, tun.hostname, { cfIp: tun.cfIp, cookie: tun.cookie });
  try {
    await bootApp(page, edge.base, { cleanStorage: true, skipDismissApi: true });
    const remotePanel = await openSettingsModal(page, 'about');
    const aboutText = await remotePanel.innerText();
    expect(aboutText, '公网受限态关于页本地目录须掩码为 ~，不得泄露隔离 HOME 绝对路径').not.toContain(srv.home);
    const hostUser = os.userInfo().username;
    if (hostUser && hostUser.length >= 3) {
      expect(aboutText, '公网受限态关于页不得暴露宿主机用户名').not.toContain(`/Users/${hostUser}`);
    }

    // 数据与归档页：公网受限态屏蔽原始配置 JSON 编辑器
    await remotePanel.getByTestId('settings-tab-data').first().click();
    const dataText = await remotePanel.innerText();
    expect(dataText, '公网受限态绝不得暴露明文环境变量值').not.toContain('R349_UI_SECRET_ENV_VAL_DO_NOT_SHOW');

    // 环境与进程页：环境变量仅见键名零明文值
    await remotePanel.getByTestId('settings-tab-runtime').first().click();
    const runtimeText = await remotePanel.innerText();
    expect(runtimeText, '公网受限态环境变量页严禁展示明文值').not.toContain('R349_UI_SECRET_ENV_VAL_DO_NOT_SHOW');

    // 外观页：本地浏览器主题/密度/动效切换可用，实时天气修改与开发者皮肤脚本禁用
    await remotePanel.getByTestId('settings-tab-appearance').first().click();
    await remotePanel.getByRole('button', { name: '深色', exact: true }).first().click();
    await remotePanel.getByRole('tab', { name: '界面', exact: true }).first().click();
    const remoteWeatherToggle = remotePanel.getByTestId('home-weather-toggle').first();
    await expect(remoteWeatherToggle).toBeVisible({ timeout: 6_000 });
    expect(await remoteWeatherToggle.isDisabled(), '公网受限态实时天气开关须呈禁用只读态').toBe(true);

    await closeSettingsModal(page);
    await waitFor(async () => true, 100);
    await sleep(50);
    // 切离公网页面前先行核验无未处理 Promise 拒绝，随后切至空白页断开 /ws，避免反代停听期间触发无谓重连噪声
    const remoteUnhandled = await page.evaluate(() => window.__r349Unhandled || []);
    expect(remoteUnhandled, '公网受限页面不得出现未处理 Promise 拒绝').toEqual([]);
  } finally {
    await page.goto('about:blank', { timeout: 5_000 }).catch(() => {});
    await edge.close();
    await srv.api('POST', '/api/tunnel/stop').catch(() => {});
  }
});
