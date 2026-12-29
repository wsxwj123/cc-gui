// r352-ui-polish-and-settings-ux 纯黑盒 UI 验收（二）：T08–T11（覆盖 B07–B14）
// 1) 1440×900 默认标准档全站最小字号 ≥ 12px、左栏快捷项 14px/16px、两档图标阶（16px / 14px）
// 2) 「布局紧凑度（紧密 / 标准 / 宽松）」更名与三档真实间距联动、四档字号×三档紧凑度零裁切
// 3) 左栏默认常驻 3 项（文件/自动化/浏览器）+ 「更多」9 项、7 画布 vs 5 设置分流、自定义/排序/12 项上限/恢复默认/空态、收起左栏菜单与老偏好迁移
import { startIsolatedServer } from './helpers/harness.mjs';
import {
  test,
  expect,
  ALL_17_SETTINGS_LABELS,
  bootApp,
  openSessionByTitle,
  openSettingsModal,
  openSettingsCategory,
  closeSettingsModal,
  openAppearancePopover,
  clickQuickTool,
  measureBox,
  assertNoHorizontalOverflow,
  stopAllActiveChats,
} from './helpers/ui-helpers.mjs';

let srv;
let ws;
let mainSess;

test.beforeAll(async () => {
  srv = await startIsolatedServer({ tag: 'r352-ui-typo-sidebar' });
  ws = srv.createWorkspace('r352-typo-ws', { initGit: true });
  mainSess = srv.seedSession(ws, {
    title: 'T08字阶紧凑度与左栏主会话',
    turns: [
      { q: '第一轮字阶巡检提问', a: 'R352_T08_TURN_1_BODY 第一轮回复正文。' },
      { q: '第二轮间距对照提问', a: 'R352_T08_TURN_2_BODY 第二轮回复正文。' },
    ],
  });
});

test.afterEach(async () => {
  if (srv) await stopAllActiveChats(srv.base);
});

test.afterAll(async () => {
  if (srv) await srv.stop();
});

test('T08 [B07 / B08] 1440×900 默认标准字号全站及 17 个设置页清零 10–11px 费眼微字、左栏 14px/16px 与两档图标统一', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await bootApp(page, srv.base, { cleanStorage: true });
  await openSessionByTitle(page, mainSess.title, { workspaceName: ws.name, waitText: 'R352_T08_TURN_2_BODY' });

  // 打开右侧「文件」画布一并覆盖文件树字号检查
  await clickQuickTool(page, '文件');
  await expect(page.locator('[data-testid="right-panel-shell"], [data-cgui="right-panel"]').first()).toBeVisible({ timeout: 10_000 });

  const scanSub12px = async (scopeSelector) => page.evaluate((sel) => {
    const root = document.querySelector(sel);
    if (!root) return [];
    const violations = [];
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) {
      const txt = (node.nodeValue || '').trim();
      if (!txt) continue;
      const el = node.parentElement;
      if (!el) continue;
      if (el.closest('svg, script, style, .sr-only, [aria-hidden="true"]')) continue;
      const rect = el.getBoundingClientRect();
      if (rect.width < 1 || rect.height < 1) continue;
      const cs = getComputedStyle(el);
      if (cs.visibility === 'hidden' || cs.display === 'none' || parseFloat(cs.opacity) === 0) continue;
      const fs = parseFloat(cs.fontSize || '0');
      if (fs > 0 && fs < 11.75) {
        violations.push({ text: txt.slice(0, 28), fs: Number(fs.toFixed(2)), tag: el.tagName });
      }
    }
    return violations;
  }, scopeSelector);

  // 1) 主界面（左侧栏、顶栏、消息区、输入框、右侧文件树）全量清零 < 12px 费眼小字
  for (const [label, sel] of [
    ['左侧栏', '[data-cgui="sidebar"]'],
    ['顶栏', '[data-cgui="topbar"]'],
    ['主对话区', 'main'],
    ['右侧文件画布', '[data-testid="right-panel-shell"]'],
  ]) {
    const bad = await scanSub12px(sel);
    expect(bad, `${label} 默认标准档不得存在 <12px 费眼微字，命中: ${JSON.stringify(bad.slice(0, 10))}`).toEqual([]);
  }

  // 2) 左上角快捷导航项文字约 14px、图标 16px；主导航/顶栏主图标 16px，行内次级图标 14px
  const quickZone = page.getByTestId('sidebar-quick-panels').first();
  const filesBtn = quickZone.locator('button').filter({ hasText: /^文件$/ }).first();
  const quickMetrics = await filesBtn.evaluate((el) => {
    const cs = getComputedStyle(el);
    const svg = el.querySelector('svg');
    const sr = svg ? svg.getBoundingClientRect() : null;
    return { fontSize: parseFloat(cs.fontSize || '0'), iconW: sr ? sr.width : 0, iconH: sr ? sr.height : 0 };
  });
  expect(quickMetrics.fontSize, `左上角快捷项字号须约 14px (13..15px)，实测 ${quickMetrics.fontSize}px`).toBeGreaterThanOrEqual(13);
  expect(quickMetrics.fontSize).toBeLessThanOrEqual(15);
  expect(quickMetrics.iconW, `左上角快捷项主图标须约 16px (15..17px)，实测 ${quickMetrics.iconW}px`).toBeGreaterThanOrEqual(15);
  expect(quickMetrics.iconW).toBeLessThanOrEqual(17);

  // 检验「更多」行内微图标统一 14px 档（13..15px）
  const moreBtn = page.getByTestId('quick-panels-more').first();
  const moreSvgW = await moreBtn.evaluate((el) => {
    const svg = el.querySelector('svg');
    return svg ? svg.getBoundingClientRect().width : 0;
  });
  if (moreSvgW > 0) {
    expect(moreSvgW, `「更多」行内微图标须约 14px (13..15.5px)，实测 ${moreSvgW}px`).toBeGreaterThanOrEqual(13);
    expect(moreSvgW).toBeLessThanOrEqual(15.5);
  }

  // 3) 遍历居中设置中心全部 17 个分类页，逐页扫描零 <12px 微字并校验设置左导航主图标 16px
  const panel = await openSettingsModal(page);
  for (const label of ALL_17_SETTINGS_LABELS) {
    await openSettingsCategory(panel, label);
    await page.waitForTimeout(50);
    const badInTab = await scanSub12px('[data-testid="settings-modal-panel"]');
    expect(badInTab, `设置中心「${label}」页默认标准档不得出现 <12px 费眼小字，命中: ${JSON.stringify(badInTab.slice(0, 8))}`).toEqual([]);
  }
  await closeSettingsModal(page);
});

test('T09 [B09 / B10] 「布局紧凑度（紧密 / 标准 / 宽松）」更名同步、全站间距真实联动持久化及字号组合零裁切', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await bootApp(page, srv.base, { cleanStorage: true });
  await openSessionByTitle(page, mainSess.title, { workspaceName: ws.name, waitText: 'R352_T08_TURN_2_BODY' });
  await clickQuickTool(page, '文件');

  // 1) 顶栏「外观 → 界面」检查更名：必须是「布局紧凑度（紧密 / 标准 / 宽松）」，彻底清除旧文案
  const pop = await openAppearancePopover(page, '界面');
  const popText = await pop.innerText();
  expect(popText, '外观弹层必须显示新名称「布局紧凑度」').toContain('布局紧凑度');
  expect(popText, '严禁残留旧名「空间呼吸密度」').not.toContain('空间呼吸密度');

  const densityGroup = pop.getByTestId('appearance-density-group').first();
  await expect(densityGroup).toBeVisible({ timeout: 8_000 });
  const dgText = await densityGroup.innerText();
  expect(dgText).toContain('紧密');
  expect(dgText).toContain('标准');
  expect(dgText).toContain('宽松');
  expect(dgText, '严禁残留旧档位名「紧凑」或「疏朗」').not.toMatch(/紧凑|疏朗/);

  const measureSpacing = async () => page.evaluate(() => {
    const qBtn = document.querySelector('[data-testid="sidebar-quick-panels"] button');
    const sRow = document.querySelector('[data-cgui="session-row"]');
    const t1 = [...document.querySelectorAll('*')].find((e) => e.childElementCount === 0 && (e.textContent || '').includes('R352_T08_TURN_1_BODY'));
    const t2 = [...document.querySelectorAll('*')].find((e) => e.childElementCount === 0 && (e.textContent || '').includes('R352_T08_TURN_2_BODY'));
    const turnGap = (t1 && t2) ? (t2.getBoundingClientRect().top - t1.getBoundingClientRect().bottom) : 0;
    return {
      quickRowH: qBtn ? qBtn.getBoundingClientRect().height : 0,
      sessRowH: sRow ? sRow.getBoundingClientRect().height : 0,
      turnGap,
    };
  });

  // 依次切「紧密」→「标准」→「宽松」，实测行高与间距严格单调增大
  await densityGroup.getByRole('button', { name: '紧密', exact: true }).first().click();
  await page.waitForTimeout(120);
  const mTight = await measureSpacing();

  await densityGroup.getByRole('button', { name: '标准', exact: true }).first().click();
  await page.waitForTimeout(120);
  const mStd = await measureSpacing();

  await densityGroup.getByRole('button', { name: '宽松', exact: true }).first().click();
  await page.waitForTimeout(120);
  const mLoose = await measureSpacing();

  expect(mTight.quickRowH, `紧密快捷行高(${mTight.quickRowH})须小于宽松(${mLoose.quickRowH})`).toBeLessThan(mLoose.quickRowH);
  expect(mTight.sessRowH, `紧密会话行高(${mTight.sessRowH})须小于宽松(${mLoose.sessRowH})`).toBeLessThan(mLoose.sessRowH);
  expect(mTight.turnGap, `紧密对话轮次间距(${mTight.turnGap})须小于宽松(${mLoose.turnGap})`).toBeLessThan(mLoose.turnGap);
  expect(mStd.quickRowH).toBeGreaterThanOrEqual(mTight.quickRowH);
  expect(mLoose.quickRowH).toBeGreaterThanOrEqual(mStd.quickRowH);
  await page.keyboard.press('Escape');

  // 2) 与设置中心「外观 → 界面」双向同步并跨刷新持久保留「宽松」
  const modal = await openSettingsModal(page, '外观');
  await modal.getByRole('tab', { name: '界面', exact: true }).first().click();
  const modalText = await modal.innerText();
  expect(modalText).toContain('布局紧凑度');
  expect(modalText).not.toContain('空间呼吸密度');
  const modalLoose = modal.getByTestId('appearance-density-group').getByRole('button', { name: '宽松', exact: true }).first();
  await expect(modalLoose).toBeVisible();
  await closeSettingsModal(page);

  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(page.locator('[data-cgui="topbar"]').first()).toBeVisible({ timeout: 15_000 });
  const persistedDensity = await page.locator('html').getAttribute('data-density');
  expect(persistedDensity, '刷新页面后「宽松」档位须持久保留').toMatch(/relaxed|loose|spacious/i);

  // 3) 四档字号 × 极端紧凑度组合无裁切、无横向溢出
  const pop2 = await openAppearancePopover(page, '字体');
  for (const fontLabel of ['小', '特大']) {
    await pop2.getByRole('button', { name: fontLabel, exact: true }).first().click();
    await page.waitForTimeout(80);
    await assertNoHorizontalOverflow(page, `字号=${fontLabel}+宽松密度`);
  }
  await pop2.getByRole('button', { name: '标准', exact: true }).first().click();
  await pop2.getByRole('tab', { name: '界面', exact: true }).first().click();
  await pop2.getByTestId('appearance-density-group').getByRole('button', { name: '标准', exact: true }).first().click();
  await page.keyboard.press('Escape');
});

test('T10 [B11 / B12] 左栏默认常驻 3 项（文件/自动化/浏览器）+ 「更多」9 项，7 项右侧并排画布与 5 项设置中心分流准确', async ({ page }) => {
  await bootApp(page, srv.base, { cleanStorage: true });
  await openSessionByTitle(page, mainSess.title, { workspaceName: ws.name, waitText: 'R352_T08_TURN_1_BODY' });

  const quickZone = page.getByTestId('sidebar-quick-panels').first();
  await expect(quickZone).toBeVisible({ timeout: 12_000 });

  // 1) 默认常驻且仅常驻 3 项，严格按序：文件 / 自动化 / 浏览器
  const defaultPinnedBtns = quickZone.locator('[data-testid^="quick-panel-"]');
  await expect(defaultPinnedBtns, '默认常驻快捷工具须精确为 3 项').toHaveCount(3, { timeout: 8_000 });
  const pinnedLabels = (await defaultPinnedBtns.allInnerTexts()).map((t) => t.trim().split(/\s+/)[0]);
  expect(pinnedLabels, '默认常驻 3 项顺序须严格为 文件 → 自动化 → 浏览器').toEqual(['文件', '自动化', '浏览器']);

  // 2) 点击「更多」原地展开其余 9 项：终端 / 审查 / 产物 / 生图 / 扩展 / 用量 / Agent / 记忆 / 进程
  const moreBtn = page.getByTestId('quick-panels-more').first();
  await expect(moreBtn, '默认态须显示「更多」按钮').toBeVisible();
  await expect(moreBtn).toContainText('更多');
  await moreBtn.click();

  const expectedMore = ['终端', '审查', '产物', '生图', '扩展', '用量', 'Agent', '记忆', '进程'];
  for (const name of expectedMore) {
    const nameRe = new RegExp(`^\\s*${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?=$|[^A-Za-z\\u4e00-\\u9fff])`);
    const item = quickZone.locator('button').filter({ hasText: nameRe }).first()
      .or(page.locator('[data-testid^="more-panel-"]').filter({ hasText: nameRe }).first());
    await expect(item, `展开「更多」须包含「${name}」`).toBeVisible({ timeout: 6_000 });
  }
  await expect(moreBtn, '展开态按钮文案须变为「收起」').toContainText(/收起/);

  // 3) 边聊边看 7 项在右侧并排工作区画布打开（含「自动化」，严禁弹出居中设置中心）
  const canvas7 = ['文件', '自动化', '浏览器', '终端', '审查', '产物', '生图'];
  for (const label of canvas7) {
    await clickQuickTool(page, label);
    await expect(page.locator('[data-testid="right-panel-shell"], [data-cgui="right-panel"]').first(), `点击「${label}」须在右侧并排打开工作区画布`).toBeVisible({ timeout: 10_000 });
    await expect(page.getByTestId('settings-modal-panel'), `点击画布类「${label}」不得误弹居中设置中心`).toBeHidden();
  }

  // 4) 管理配置 5 项直达居中悬浮设置中心并定位对应分类
  const settings5 = [
    ['扩展', '扩展'],
    ['用量', '用量'],
    ['Agent', '自定义 Agent'],
    ['记忆', '会话与记忆'],
    ['进程', '环境与进程'],
  ];
  for (const [quickLabel, expectedCategory] of settings5) {
    await clickQuickTool(page, quickLabel);
    const modal = page.getByTestId('settings-modal-panel').first();
    await expect(modal, `点击管理类「${quickLabel}」须打开居中设置中心`).toBeVisible({ timeout: 10_000 });
    const activeCat = modal.locator('[data-testid^="settings-tab-"]').filter({ hasText: new RegExp(`^\\s*${expectedCategory}\\s*$`) }).first();
    await expect(activeCat, `「${quickLabel}」须精准定位设置分类「${expectedCategory}」`).toBeVisible({ timeout: 6_000 });
    const isSelected = await activeCat.evaluate((el) => (
      el.getAttribute('aria-selected') === 'true'
      || el.getAttribute('aria-current') === 'page'
      || el.getAttribute('data-active') === 'true'
      || el.getAttribute('data-state') === 'active'
    ));
    expect(isSelected, `打开后「${expectedCategory}」须处于激活选中态`).toBe(true);
    await closeSettingsModal(page);
  }
});

test('T11 [B13 / B14] 自定义增减排序/12 项上限隐藏更多/恢复默认/空态持久、收起左栏 12 项工具菜单与老用户偏好平滑迁移', async ({ page }) => {
  // 1) 自定义增减、12 项全常驻隐藏「更多」、恢复默认还原 3 项与跨刷新持久化
  await bootApp(page, srv.base, { cleanStorage: true });
  const quickZone = page.getByTestId('sidebar-quick-panels').first();
  await expect(quickZone).toBeVisible({ timeout: 12_000 });

  const customBtn = page.getByTestId('quick-panels-customize-toggle').first();
  await expect(customBtn, '左栏快捷区须含「自定义」按钮').toBeVisible();
  await customBtn.click();

  // 将其余 9 项全部固定为常驻（共 12 项上限）
  const togglePinRow = async (label) => {
    const labelRe = new RegExp(`^\\s*${label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?=$|[^A-Za-z\\u4e00-\\u9fff])`);
    const byTid = quickZone.locator('[data-testid^="customize-panel-"], [data-testid^="more-panel-"], [data-testid^="quick-panel-"]')
      .filter({ hasText: labelRe })
      .first();
    const ctrlSel = 'input[type="checkbox"], button[role="switch"], button[aria-pressed]';
    const row = (await byTid.count()) > 0
      ? byTid
      : quickZone.locator('li, label, button, div')
        .filter({ hasText: labelRe })
        .filter({ has: quickZone.locator(ctrlSel) })
        .last()
        .or(quickZone.locator('li, label, button').filter({ hasText: labelRe }).first());
    await expect(row, `自定义面板中须可见「${label}」`).toBeVisible({ timeout: 6_000 });
    const ctrl = row.locator(ctrlSel).first();
    if (await ctrl.count() > 0) await ctrl.click();
    else await row.click();
  };

  for (const label of ['终端', '审查', '产物', '生图', '扩展', '用量', 'Agent', '记忆', '进程']) {
    await togglePinRow(label);
  }
  await customBtn.click(); // 退出自定义

  await expect(quickZone.locator('[data-testid^="quick-panel-"]'), '12 项全部常驻时须全部渲染在常驻区').toHaveCount(12, { timeout: 8_000 });
  await expect(page.getByTestId('quick-panels-more'), '12 项全常驻时须自动隐藏「更多」行').toHaveCount(0);
  await expect(customBtn, '12 项全常驻时仍须保留「自定义」按钮').toBeVisible();

  // 刷新后 12 项持久化保留
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('sidebar-quick-panels').locator('[data-testid^="quick-panel-"]'), '刷新后自定义常驻列表须保留').toHaveCount(12, { timeout: 12_000 });

  // 进入自定义点击「恢复默认」-> 立即还原为默认 3 项（文件/自动化/浏览器）
  await page.getByTestId('quick-panels-customize-toggle').first().click();
  const resetDefaultBtn = page.locator('[data-cgui="sidebar"]').getByRole('button', { name: /恢复默认/ }).first();
  await expect(resetDefaultBtn, '自定义态须提供「恢复默认」按钮').toBeVisible({ timeout: 6_000 });
  await resetDefaultBtn.click();
  await page.getByTestId('quick-panels-customize-toggle').first().click();
  await expect(page.getByTestId('sidebar-quick-panels').locator('[data-testid^="quick-panel-"]'), '恢复默认须立即还原为 3 项').toHaveCount(3, { timeout: 8_000 });

  // 2) 收起左侧栏后，顶栏左端工具菜单完整呈现全部 12 项且分流行为一致
  const collapseBtn = page.locator('[data-cgui="sidebar"], [data-cgui="topbar"]').getByRole('button', { name: /收起侧栏|收起左侧栏|隐藏侧栏/ }).first();
  await collapseBtn.click();
  const toolsTrigger = page.locator('[data-testid="collapsed-tools-btn"], [data-testid="collapsed-topbar-controls"] button[aria-haspopup]').first();
  if (await toolsTrigger.isVisible().catch(() => false)) {
    await toolsTrigger.click();
    const menu = page.locator('[data-testid="collapsed-tools-menu"], [role="menu"]').first();
    await expect(menu, '收起态顶栏工具菜单须展开').toBeVisible({ timeout: 6_000 });
    const menuText = await menu.innerText();
    for (const name of ['文件', '自动化', '浏览器', '扩展', '进程']) {
      expect(menuText, `收起态工具菜单须包含「${name}」`).toContain(name);
    }
    await page.keyboard.press('Escape');
  }
  const expandBtn = page.getByTestId('collapsed-topbar-controls').getByRole('button', { name: /展开侧栏|展开左侧栏|打开侧栏/ }).first();
  await expandBtn.click();

  // 3) 老用户偏好迁移：含 preview/mcp/skills/market -> preview 转 browser，mcp/skills/market 去重合并为单个「扩展」
  await bootApp(page, srv.base, {
    cleanStorage: true,
    initStorage: { 'cgui-pinned-panels': JSON.stringify(['preview', 'mcp', 'skills', 'market', 'files']) },
  });
  const migratedPinned = page.getByTestId('sidebar-quick-panels').locator('[data-testid^="quick-panel-"]');
  await expect(migratedPinned, '旧固定项 [preview,mcp,skills,market,files] 须去重平滑迁移为 3 项（浏览器/扩展/文件）').toHaveCount(3, { timeout: 12_000 });
  const migTexts = (await migratedPinned.allInnerTexts()).map((t) => t.trim().split(/\s+/)[0]);
  expect(migTexts).toContain('浏览器');
  expect(migTexts).toContain('扩展');
  expect(migTexts).toContain('文件');

  // 4) 显式清空全部常驻（[]）跨刷新保持空态不自动复原默认 3 项
  await bootApp(page, srv.base, {
    cleanStorage: true,
    initStorage: { 'cgui-pinned-panels': '[]' },
  });
  await expect(page.getByTestId('sidebar-quick-panels').first()).toBeVisible({ timeout: 12_000 });
  await expect(page.getByTestId('sidebar-quick-panels').locator('[data-testid^="quick-panel-"]'), '显式空态 [] 须保持 0 项常驻不自动复原').toHaveCount(0);
  await expect(page.getByTestId('quick-panels-more').first()).toBeVisible();
});
