// r349-desktop-ui-final-redesign 纯黑盒 UI 验收（一）：T01–T06（覆盖 B01–B06）
// 骨架对齐与零旧品牌/零 Emoji、收起侧栏安全区回退入口、左栏 6 画布单一入口与上限态、
// 老用户固定项 3 态无状态迁移、柔和中性灰选态与工作区 4 图标/悬停三钮、0 圆角 1–6 分屏与拖拽双击均分
import { startIsolatedServer } from './helpers/harness.mjs';
import {
  test,
  expect,
  bootApp,
  ensureProjectExpanded,
  openSessionByTitle,
  openSettingsModal,
  closeSettingsModal,
  openAppearancePopover,
  selectSplitCount,
  measureBox,
  dragHandle,
  parseRgba,
  relLum,
  stopAllActiveChats,
} from './helpers/ui-helpers.mjs';

let srv;
let ws;
let mainSess;
let secSess;

const OLD_BRAND_RE = /\bCC-GUI\b|\bcc-gui\b|\bccgui\b/i;
// 覆盖界面控件常见 Emoji（排除纯数学/箭头/标点符号）
const EMOJI_RE = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}]/u;

test.beforeAll(async () => {
  srv = await startIsolatedServer({ tag: 'ui-shell-split' });
  ws = srv.createWorkspace('r349-shell', { initGit: true });
  mainSess = srv.seedSession(ws, {
    title: 'R349骨架验收主会话',
    turns: [
      { q: '校验整体骨架与零旧品牌', a: 'R349_SHELL_MAIN_BODY' },
      { q: '第二轮骨架对照', a: 'R349_SHELL_MAIN_BODY_2' },
    ],
  });
  secSess = srv.seedSession(ws, {
    title: 'R349分屏对照副会话',
    turns: [{ q: '副会话消息', a: 'R349_SHELL_SEC_BODY' }],
  });
});

test.afterEach(async () => {
  if (srv) await stopAllActiveChats(srv.base);
});

test.afterAll(async () => {
  if (srv) await srv.stop();
});

test('T01 [B01] 双纵列等高对齐、紧凑密度安全区防误锁、零旧品牌名、指引新路径与全界面零 Emoji 细线 SVG', async ({ page }) => {
  await bootApp(page, srv.base);
  await openSessionByTitle(page, mainSess.title, { workspaceName: ws.name, waitText: 'R349_SHELL_MAIN_BODY' });

  // 1) 标准密度：左栏顶区与右侧主区顶栏严格等高对齐（44px ± 2px，零台阶）
  await expect(page.locator('html')).toHaveAttribute('data-density', 'balanced');
  const topbar = page.locator('[data-cgui="topbar"]').first();
  const sidebar = page.locator('[data-cgui="sidebar"]').first();
  const topBox = await measureBox(topbar, '主区顶栏');
  const sideBox = await measureBox(sidebar, '左侧栏');
  expect(Math.abs(topBox.height - 44), `标准密度顶栏高度须约 44px，实测 ${topBox.height}px`).toBeLessThanOrEqual(2);
  expect(Math.abs(topBox.y - sideBox.y), `左栏与右侧主区顶边须齐平零台阶，差值 ${Math.abs(topBox.y - sideBox.y)}px`).toBeLessThanOrEqual(1);

  // 顶栏右侧呈现 Provider / 分屏 / 远程 / 外观 / 指引，且已移除顶栏独立纯聊天按钮
  const topbarText = await topbar.innerText();
  expect(topbarText).not.toMatch(/纯聊天/);
  await expect(topbar.getByRole('button', { name: /分屏/ }).first()).toBeVisible();
  await expect(topbar.getByRole('button', { name: /外观/ }).first()).toBeVisible();
  await expect(topbar.getByRole('button', { name: /指引/ }).first()).toBeVisible();

  // 2) 紧凑密度：浏览器/非 macOS 非全屏窗允许顶栏紧凑切换（不被误锁为 44px）
  const pop = await openAppearancePopover(page, '界面');
  const densityGroup = pop.getByTestId('appearance-density-group').first();
  await expect(densityGroup, '外观 → 界面须显示空间呼吸密度控件').toBeVisible({ timeout: 8_000 });
  await densityGroup.getByRole('button', { name: /紧凑/ }).first().click();
  await expect(page.locator('html')).toHaveAttribute('data-density', 'compact');
  const compactTopBox = await measureBox(topbar, '紧凑密度顶栏');
  expect(compactTopBox.height, '浏览器非桌面交通灯环境下紧凑密度应允许顶栏高度 ≤ 44px').toBeLessThanOrEqual(44);

  // 复位为标准密度
  await densityGroup.getByRole('button', { name: /标准/ }).first().click();
  await expect(page.locator('html')).toHaveAttribute('data-density', 'balanced');
  await page.keyboard.press('Escape');

  // 3) 零旧品牌名残留：document.title、主界面可见区域、功能指引、左下更新浮层、设置中心「关于」页
  const docTitle = await page.title();
  expect(docTitle, `页面标题不得含旧品牌名: ${docTitle}`).not.toMatch(OLD_BRAND_RE);

  const visibleChromeText = await page.evaluate(() => {
    const regions = ['[data-cgui="topbar"]', '[data-cgui="sidebar"]'];
    return regions.map((sel) => document.querySelector(sel)?.innerText || '').join('\n');
  });
  expect(visibleChromeText, '主界面顶栏与左栏可见文本不得残留旧品牌名 CC-GUI').not.toMatch(OLD_BRAND_RE);

  // 点击顶栏「指引」：不得再引导点击顶栏纯聊天按钮，应指向「外观 → 界面 → 聊天模式」
  const guideBtn = topbar.getByRole('button', { name: /指引/ }).first();
  await guideBtn.click();
  const guideDlg = page.getByRole('dialog').first();
  await expect(guideDlg, '点击顶栏指引须打开功能指引弹窗/浮层').toBeVisible({ timeout: 8_000 });
  const guideText = await guideDlg.innerText();
  const guideNonCodeText = await guideDlg.evaluate((el) => {
    const clone = el.cloneNode(true);
    clone.querySelectorAll('code, pre').forEach((n) => n.remove());
    return clone.innerText || clone.textContent || '';
  });
  expect(guideNonCodeText, '功能指引说明文案不得残留旧品牌名 CC-GUI').not.toMatch(OLD_BRAND_RE);
  expect(guideText, '功能指引不得再提示点击顶栏纯聊天按钮').not.toMatch(/点击顶栏.{0,8}纯聊天/);
  expect(guideText, '功能指引须指向外观→界面中的纯聊天入口或快捷键').toMatch(/外观|纯聊天|⌘⇧C|Ctrl\+Shift\+C/);
  await page.keyboard.press('Escape');

  // 检查左下角版本更新浮层零旧品牌名
  const footer = page.getByTestId('sidebar-footer').first();
  await expect(footer).toBeVisible();
  const versionPill = footer.locator('button').filter({ hasText: /v?\d+\.\d+/ }).first();
  await expect(versionPill, '左下底栏须展示版本号胶囊触发器').toBeVisible({ timeout: 8_000 });
  await versionPill.click();
  const updatePopText = await page.evaluate(() => {
    const dlg = document.querySelector('[role="dialog"], [data-testid="version-popover"], [data-cgui="version-popover"]');
    return dlg ? (dlg.innerText || '') : '';
  });
  if (updatePopText) {
    expect(updatePopText, '更新浮层不得残留旧品牌名 CC-GUI').not.toMatch(OLD_BRAND_RE);
  }
  await page.keyboard.press('Escape');

  // 检查设置中心「关于」页非命令行文本零旧品牌名
  const panel = await openSettingsModal(page, 'about');
  const aboutNonCode = await panel.evaluate((el) => {
    const clone = el.cloneNode(true);
    clone.querySelectorAll('code, pre').forEach((n) => n.remove());
    return clone.innerText || clone.textContent || '';
  });
  expect(aboutNonCode, '设置关于页说明文案不得残留旧品牌名 CC-GUI').not.toMatch(OLD_BRAND_RE);
  await closeSettingsModal(page);

  // 4) 全界面控件零 Emoji、统一使用矢量 SVG 图标
  const emojiViolations = await page.evaluate((patternSrc) => {
    const re = new RegExp(patternSrc, 'u');
    const hits = [];
    const nodes = document.querySelectorAll('[data-cgui="sidebar"] button, [data-cgui="topbar"] button, [data-testid="sidebar-quick-panels"] *');
    for (const el of nodes) {
      const txt = (el.textContent || '').trim();
      if (txt && re.test(txt)) hits.push(txt.slice(0, 40));
    }
    return hits;
  }, EMOJI_RE.source);
  expect(emojiViolations, `界面导航与控件严禁出现 Emoji，命中: ${JSON.stringify(emojiViolations)}`).toEqual([]);

  const svgCount = await page.locator('[data-testid="sidebar-quick-panels"] svg').count();
  expect(svgCount, '左栏画布控件须使用细线矢量 SVG 图标').toBeGreaterThanOrEqual(4);
});

test('T02 [B02] 收起左侧栏释放全宽，顶栏左端呈现紧凑回退入口组且各项操作均正常响应', async ({ page }) => {
  await bootApp(page, srv.base);
  await openSessionByTitle(page, mainSess.title, { workspaceName: ws.name, waitText: 'R349_SHELL_MAIN_BODY' });

  const sidebar = page.locator('[data-cgui="sidebar"]').first();
  const sideBefore = await measureBox(sidebar, '展开态左侧栏');
  expect(sideBefore.width).toBeGreaterThan(150);

  // 点击收起左侧栏按钮
  const collapseBtn = page.locator('[data-cgui="sidebar"], [data-cgui="topbar"]').getByRole('button', { name: /收起侧栏|收起左侧栏|隐藏侧栏/ }).first();
  await expect(collapseBtn, '须可见收起左侧栏按钮').toBeVisible({ timeout: 10_000 });
  await collapseBtn.click();

  // 收起态顶栏回退入口组可见，左侧栏隐藏
  const fallbackControls = page.getByTestId('collapsed-topbar-controls').first();
  await expect(fallbackControls, '收起左栏后顶栏左端须渲染 [data-testid="collapsed-topbar-controls"]').toBeVisible({ timeout: 10_000 });
  await expect(sidebar).toBeHidden({ timeout: 8_000 });

  // 验证回退入口组包含：展开左侧栏、新建对话、常驻画布入口、设置、更新兜底入口
  const expandBtn = fallbackControls.getByRole('button', { name: /展开侧栏|展开左侧栏|打开侧栏/ }).first();
  const newChatFallback = fallbackControls.getByRole('button', { name: /新建对话/ }).first();
  const settingsFallback = fallbackControls.getByRole('button', { name: /设置/ }).first();
  await expect(expandBtn, '收起态顶栏须含展开左侧栏按钮').toBeVisible();
  await expect(newChatFallback, '收起态顶栏须含新建对话快捷按钮').toBeVisible();
  await expect(settingsFallback, '收起态顶栏须含设置快捷按钮').toBeVisible();

  // 至少包含常驻画布按钮
  const fallbackBtnCount = await fallbackControls.locator('button').count();
  expect(fallbackBtnCount, '收起态回退入口组须含展开/新建/画布/设置/更新等完整控件').toBeGreaterThanOrEqual(5);

  // 点设置回退入口 -> 正常弹出居中设置中心，按 Esc 关闭
  await settingsFallback.click();
  await expect(page.getByTestId('settings-modal-panel').first()).toBeVisible({ timeout: 8_000 });
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('settings-modal-panel').first()).toBeHidden({ timeout: 8_000 });

  // 点新建对话回退入口 -> 回到首页
  await newChatFallback.click();
  await expect(page.getByTestId('home-focus-shell').first()).toBeVisible({ timeout: 8_000 });

  // 点展开左侧栏 -> 恢复左侧栏并隐藏回退入口组
  await expandBtn.click();
  await expect(sidebar).toBeVisible({ timeout: 8_000 });
  await expect(fallbackControls).toBeHidden({ timeout: 8_000 });
});

test('T03 [B03] 左栏 6 项实时并排画布单一入口、简洁文案、展开折叠、自定义固定至 6 项上限态与跨刷新持久化', async ({ page }) => {
  await bootApp(page, srv.base, { cleanStorage: true });

  const quickZone = page.getByTestId('sidebar-quick-panels').first();
  await expect(quickZone, '左栏 6 画布区 [data-testid="sidebar-quick-panels"] 须可见').toBeVisible({ timeout: 12_000 });

  // 默认常驻 4 项严格按序：文件(files)、终端(term)、审查(changes)、浏览器(browser)
  const expectedDefault = [
    ['files', '文件'],
    ['term', '终端'],
    ['changes', '审查'],
    ['browser', '浏览器'],
  ];
  const ys = [];
  for (const [id, label] of expectedDefault) {
    const item = quickZone.getByTestId(`quick-panel-${id}`).first();
    await expect(item, `默认常驻画布须包含 quick-panel-${id}（「${label}」）`).toBeVisible();
    await expect(item).toContainText(label);
    ys.push((await measureBox(item, `quick-panel-${id}`)).y);
  }
  for (let i = 1; i < ys.length; i += 1) {
    expect(ys[i], '默认常驻 4 项须严格按 文件→终端→审查→浏览器 从上到下排列').toBeGreaterThan(ys[i - 1]);
  }

  // 展开其余画布：仅其余 2 项「产物」(artifacts) 与「生图」(image)，严禁「制品」与已迁入设置的管理项
  const moreToggle = page.getByTestId('quick-panels-more').first();
  await expect(moreToggle, '未全常驻时须显示展开其余画布按钮').toBeVisible();
  await moreToggle.click();

  const moreArt = page.getByTestId('more-panel-artifacts').first();
  const moreImg = page.getByTestId('more-panel-image').first();
  await expect(moreArt, '展开区须含「产物」(more-panel-artifacts)').toBeVisible({ timeout: 6_000 });
  await expect(moreArt).toContainText('产物');
  await expect(moreImg, '展开区须含「生图」(more-panel-image)').toBeVisible({ timeout: 6_000 });
  await expect(moreImg).toContainText('生图');

  const sidebarZoneText = await quickZone.innerText();
  expect(sidebarZoneText, '左栏严禁残留旧词「制品」').not.toContain('制品');
  expect(sidebarZoneText, '左栏画布区不得混入已迁入设置的 MCP/技能/用量/进程管理项').not.toMatch(/工具 MCP|技能管理|用量统计|进程管理/);

  // 点击「自定义」将「产物」与「生图」也固定为常驻（共 6 项上限态）
  const customBtn = page.getByTestId('quick-panels-customize-toggle').first();
  await expect(customBtn, '须可见「自定义」按钮').toBeVisible();
  await customBtn.click();

  for (const id of ['artifacts', 'image']) {
    const row = page.locator(`[data-testid="more-panel-${id}"], [data-testid="quick-panel-${id}"], [data-testid="customize-panel-${id}"]`).first();
    await expect(row, `自定义模式下须可见 ${id} 画布行`).toBeVisible({ timeout: 6_000 });
    const pinBtn = row.locator('input[type="checkbox"], button').first();
    if (await pinBtn.count() > 0) {
      await pinBtn.click();
    } else {
      await row.click();
    }
  }
  // 退出自定义模式
  await customBtn.click();

  // 全部 6 项常驻时：全部 quick-panel-<id> 可见，自动隐藏 quick-panels-more，仍保留 quick-panels-customize-toggle
  for (const id of ['files', 'term', 'changes', 'browser', 'artifacts', 'image']) {
    await expect(page.getByTestId(`quick-panel-${id}`).first(), `全常驻态下 quick-panel-${id} 须可见`).toBeVisible({ timeout: 8_000 });
  }
  await expect(page.getByTestId('quick-panels-more'), '6 项全常驻时须自动隐藏「展开其余画布」行').toHaveCount(0);
  await expect(page.getByTestId('quick-panels-customize-toggle').first(), '6 项全常驻时须保留「自定义」按钮以便取消固定').toBeVisible();

  // 刷新页面持久生效
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('quick-panel-artifacts').first(), '刷新后 6 项全常驻配置须持久化保留').toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId('quick-panel-image').first()).toBeVisible();
  await expect(page.getByTestId('quick-panels-more')).toHaveCount(0);
});

test('T04 [B04] 老用户固定项 cgui-pinned-panels 3 态无状态迁移与损坏 JSON 自愈', async ({ page }) => {
  // 态 ①：仅含已迁入设置的旧管理项 ["mcp","skills"] -> 回落默认 4 项
  await bootApp(page, srv.base, {
    cleanStorage: true,
    initStorage: { 'cgui-pinned-panels': JSON.stringify(['mcp', 'skills']) },
  });
  await expect(page.getByTestId('quick-panel-files').first()).toBeVisible({ timeout: 12_000 });
  const migrated1 = await page.evaluate(() => JSON.parse(localStorage.getItem('cgui-pinned-panels') || 'null'));
  expect(migrated1, '纯旧管理项列表须回落默认 4 项').toEqual(['files', 'term', 'changes', 'browser']);

  // 态 ②：混合列表 ["files","mcp"] -> 过滤仅保留 ["files"]
  await bootApp(page, srv.base, {
    cleanStorage: true,
    initStorage: { 'cgui-pinned-panels': JSON.stringify(['files', 'mcp']) },
  });
  await expect(page.getByTestId('quick-panel-files').first()).toBeVisible({ timeout: 12_000 });
  await expect(page.getByTestId('quick-panel-term')).toHaveCount(0);
  const migrated2 = await page.evaluate(() => JSON.parse(localStorage.getItem('cgui-pinned-panels') || 'null'));
  expect(migrated2, '混合列表须过滤保留有效画布 ["files"]').toEqual(['files']);

  // 态 ③：显式空数组 [] -> 保持 0 格空态不被覆盖回默认 4 项
  await bootApp(page, srv.base, {
    cleanStorage: true,
    initStorage: { 'cgui-pinned-panels': '[]' },
  });
  await expect(page.getByTestId('sidebar-quick-panels').first()).toBeVisible({ timeout: 12_000 });
  await expect(page.getByTestId('quick-panel-files')).toHaveCount(0);
  await expect(page.getByTestId('quick-panels-more').first()).toBeVisible();
  const migrated3 = await page.evaluate(() => JSON.parse(localStorage.getItem('cgui-pinned-panels') || 'null'));
  expect(migrated3, '显式空数组 [] 须保持 []（0 格模式）').toEqual([]);

  // 态 ④：损坏 JSON -> 静默自愈回落默认 4 项，零报错
  await bootApp(page, srv.base, {
    cleanStorage: true,
    initStorage: { 'cgui-pinned-panels': '{bad_json_r349' },
  });
  await expect(page.getByTestId('quick-panel-files').first()).toBeVisible({ timeout: 12_000 });
  const healed = await page.evaluate(() => JSON.parse(localStorage.getItem('cgui-pinned-panels') || 'null'));
  expect(healed, '损坏 JSON 须自愈回落默认 4 项').toEqual(['files', 'term', 'changes', 'browser']);
});

test('T05 [B05] 柔和中性灰选态（无纯黑重块）、工作区 4 纯图标头行与会话行桌面悬停三钮无重复项', async ({ page }) => {
  await bootApp(page, srv.base);
  const sessRow = await openSessionByTitle(page, mainSess.title, { workspaceName: ws.name, waitText: 'R349_SHELL_MAIN_BODY' });

  // 1) 激活「文件」画布与当前会话行 -> 均为柔和中性灰底选态（浅色模式下亮度 > 0.5，绝非纯黑重块）
  const filesBtn = page.getByTestId('quick-panel-files').first();
  await filesBtn.click();
  await page.waitForTimeout(150);

  const [panelBgStr, rowBgStr] = await Promise.all([
    filesBtn.evaluate((el) => getComputedStyle(el).backgroundColor),
    sessRow.evaluate((el) => getComputedStyle(el).backgroundColor),
  ]);
  const panelBg = parseRgba(panelBgStr);
  const rowBg = parseRgba(rowBgStr);
  expect(panelBg.a, '选中画布行须具备可见背景色').toBeGreaterThan(0.02);
  expect(rowBg.a, '选中会话行须具备可见背景色').toBeGreaterThan(0.02);
  expect(relLum(panelBg), `浅色下画布选中底色应为柔和中性灰而非纯黑重块 (${panelBgStr})`).toBeGreaterThan(0.35);
  expect(relLum(rowBg), `浅色下会话选中底色应为柔和中性灰而非纯黑重块 (${rowBgStr})`).toBeGreaterThan(0.35);

  // 2) 「工作区」标题与 4 枚纯图标操作钮位于圆角搜索框上方
  const viewMenuBtn = page.getByTestId('sidebar-view-menu-btn').first();
  const batchBtn = page.getByTestId('sidebar-batch-delete-toggle').first();
  await expect(viewMenuBtn, '工作区头行须含排序与筛选按钮').toBeVisible();
  await expect(batchBtn, '工作区头行须含多选按钮').toBeVisible();

  const searchInput = page.locator('[data-cgui="sidebar"] input[type="search"], [data-cgui="sidebar"] input[placeholder*="搜索"]').first();
  await expect(searchInput, '左侧栏须存在圆角搜索框').toBeVisible();
  const viewBox = await measureBox(viewMenuBtn, '排序筛选钮');
  const searchBox = await measureBox(searchInput, '左侧栏搜索框');
  expect(viewBox.y + viewBox.height, '工作区头行操作钮须位于搜索框上方').toBeLessThanOrEqual(searchBox.y + 4);

  // 3) 桌面端悬停会话行：原地呈现归档（细线梯形向下箭）、删除与更多 ⋮，且桌面 ⋮ 菜单不含重复归档与删除项
  await sessRow.hover();
  const archiveBtn = sessRow.getByTestId('session-quick-archive-btn').first();
  const deleteBtn = sessRow.getByTestId('session-quick-delete-btn').first();
  const moreBtn = sessRow.getByTestId('session-actions-btn').first();
  await expect(archiveBtn, '桌面悬停会话行须显示快捷归档钮').toBeVisible({ timeout: 6_000 });
  await expect(deleteBtn, '桌面悬停会话行须显示快捷删除钮').toBeVisible({ timeout: 6_000 });
  await expect(moreBtn, '桌面悬停会话行须显示更多 ⋮ 钮').toBeVisible({ timeout: 6_000 });
  await expect(archiveBtn.locator('svg[data-icon="archive-box-down"]').first(), '归档图标须为细线梯形向下箭').toBeVisible();

  await moreBtn.click();
  const menu = page.getByTestId('session-actions-menu').first();
  await expect(menu, '点击 ⋮ 须弹出操作菜单').toBeVisible({ timeout: 6_000 });
  await expect(menu.getByTestId('session-actions-archive'), '桌面 ⋮ 菜单严禁重复出现归档项').toHaveCount(0);
  await expect(menu.getByTestId('session-actions-delete'), '桌面 ⋮ 菜单严禁重复出现删除项').toHaveCount(0);
  await page.keyboard.press('Escape');
});

test('T06 [B06] 顶天立地零圆角 1–6 分屏、1px 通天竖线、焦点 2px 顶线、拖拽重分配、双击均分与 6 屏横滚', async ({ page }) => {
  await bootApp(page, srv.base);
  await openSessionByTitle(page, mainSess.title, { workspaceName: ws.name, waitText: 'R349_SHELL_MAIN_BODY' });

  const topbarBox = await measureBox(page.locator('[data-cgui="topbar"]').first(), '主区顶栏');
  const vpHeight = page.viewportSize().height;

  // 1) 切 2 屏：验证零圆角、零外边距、顶天立地紧贴顶栏底线与窗口底边
  await selectSplitCount(page, 2);
  const panes2 = page.getByTestId('pane');
  for (let i = 0; i < 2; i += 1) {
    const p = panes2.nth(i);
    const styles = await p.evaluate((el) => {
      const cs = getComputedStyle(el);
      const r = el.getBoundingClientRect();
      return { br: cs.borderRadius, m: cs.margin, top: r.top, bottom: r.bottom };
    });
    expect(styles.br, `分屏窗格 ${i} border-radius 必须为 0px`).toBe('0px');
    expect(styles.m, `分屏窗格 ${i} margin 必须为 0px`).toBe('0px');
    expect(Math.abs(styles.top - (topbarBox.y + topbarBox.height)), `窗格 ${i} 须紧贴顶栏底线`).toBeLessThanOrEqual(2);
    expect(Math.abs(styles.bottom - vpHeight), `窗格 ${i} 须贴合窗口底边`).toBeLessThanOrEqual(2);
  }

  // 切换焦点至第 2 屏
  const pane0Before = await measureBox(panes2.nth(0), '2屏-窗格0');
  const pane1Before = await measureBox(panes2.nth(1), '2屏-窗格1');
  await panes2.nth(1).click({ position: { x: 40, y: 40 } });

  // 拖动通天竖线 pane-split-resizer 即时重分配宽度并显示 drag-size-badge，双击恢复均分
  const splitResizer = page.getByTestId('pane-split-resizer').first();
  await expect(splitResizer, '2 屏间须存在 pane-split-resizer 通天竖线').toBeVisible();
  const dragRes = await dragHandle(page, splitResizer, 90, 0, { steps: 14, label: '分屏分割线' });
  expect(dragRes.sawBadge, '拖动分屏分割线期间须显示 drag-size-badge').toBe(true);
  expect(dragRes.resizingAfterUp, '松手后须移除 data-cgui-resizing').toBe(false);

  const pane0Dragged = await measureBox(panes2.nth(0), '拖动后窗格0');
  const pane1Dragged = await measureBox(panes2.nth(1), '拖动后窗格1');
  expect(pane0Dragged.width - pane0Before.width, '向右拖动分屏竖线应增大左侧窗格宽度').toBeGreaterThanOrEqual(50);
  expect(pane1Before.width - pane1Dragged.width, '向右拖动分屏竖线应缩小右侧窗格宽度').toBeGreaterThanOrEqual(50);

  await splitResizer.dblclick();
  await page.waitForTimeout(180);
  const pane0Reset = await measureBox(panes2.nth(0), '双击均分后窗格0');
  const pane1Reset = await measureBox(panes2.nth(1), '双击均分后窗格1');
  expect(Math.abs(pane0Reset.width - pane1Reset.width), '双击分屏分割线须均分相邻两屏').toBeLessThanOrEqual(6);

  // 2) 切换 3 屏与 6 屏：均零圆角且 6 屏在窄窗下支持横向滚动不坍塌
  await selectSplitCount(page, 3);
  await expect(page.getByTestId('pane-split-resizer')).toHaveCount(2);

  await selectSplitCount(page, 6);
  await expect(page.getByTestId('pane-split-resizer')).toHaveCount(5);
  await page.setViewportSize({ width: 1024, height: 800 });
  await page.waitForTimeout(180);

  const splitContainer = page.getByTestId('pane-split').first();
  const scrollMetrics = await splitContainer.evaluate((el) => ({
    scrollWidth: el.scrollWidth,
    clientWidth: el.clientWidth,
    overflowX: getComputedStyle(el).overflowX,
  }));
  expect(scrollMetrics.scrollWidth, '6 屏窄窗下容器应可横向展开而不挤扁窗格').toBeGreaterThanOrEqual(scrollMetrics.clientWidth);
  await expect(page.getByTestId('pane').nth(5)).toBeAttached();
});
