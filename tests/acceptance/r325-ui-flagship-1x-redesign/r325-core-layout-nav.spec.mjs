// r325-ui-flagship-1x-redesign 纯黑盒验收测试（一）：T01–T14
// 覆盖模块 1–4：原生 1× 字号阶梯与迁移（B01–B05）、左侧通栏「+ 新建对话」与明文直列导航（B06–B10 含 B06b）、
//               左侧项目/会话层级与去橙点（B11–B13）、顶栏/子代理面包屑与隐藏工作区过滤（B14–B16）。
import {
  test, expect, apiJson, getManifest, setFakeScenario, killAllFakeClis,
  openHome, openMainSession, openSessionByPattern, ensureProjectExpanded,
  openAppearancePopover, closeAppearancePopover, switchTheme,
  ensureDevSkinsEnabled, disableActiveSkin, selectSplitCount,
  measureContrast, parseRgba, relLum, contrastRatio, normalizeColorInPage,
} from './helpers/ui.mjs';

const EXPECTED_DEFAULT_PINNED = [
  { id: 'files', full: '文件浏览器' },
  { id: 'mcp', full: '工具 MCP' },
  { id: 'skills', full: '技能管理' },
  { id: 'market', full: '扩展市场' },
];

const ALL_14_PANELS = [
  { id: 'files', full: '文件浏览器', short: '文件' },
  { id: 'mcp', full: '工具 MCP', short: '工具' },
  { id: 'skills', full: '技能管理', short: '技能' },
  { id: 'market', full: '扩展市场', short: '市场' },
  { id: 'term', full: '内置终端', short: '终端' },
  { id: 'changes', full: '文件审查', short: '审查' },
  { id: 'usage', full: '用量统计', short: '用量' },
  { id: 'agents', full: '自定义 Agent', short: 'Agent' },
  { id: 'memory', full: '记忆指令', short: '记忆' },
  { id: 'monitor', full: '子代理监控', short: '监控' },
  { id: 'processes', full: '进程管理', short: '进程' },
  { id: 'image', full: '生图工具', short: '生图' },
  { id: 'automations', full: '定时自动化', short: '自动化' },
  { id: 'artifacts', full: '会话产物', short: '产物' },
];

// ───────────────────────── 模块一：原生 1× 字号阶梯与老用户迁移（B01–B05） ─────────────────────────

test('T01 [B01] 默认零 zoom 与原生 1× 唯一整数像素字号阶梯（14/13/12px，全站无 <=10.5px 碎字）', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await openMainSession(page, { cleanStorage: true });

  const metrics = await page.evaluate(() => {
    const htmlCs = getComputedStyle(document.documentElement);
    const px = (el) => (el ? parseFloat(getComputedStyle(el).fontSize) : null);
    const p = document.querySelector('[data-cgui="message-assistant"] .markdown-content p, [data-cgui="message-assistant"] p');
    const pCs = p ? getComputedStyle(p) : null;
    const projRow = document.querySelector('[data-cgui="project-row"]');
    const projTitle = projRow
      ? ([...projRow.querySelectorAll('span, div')].find((s) => (s.textContent || '').includes('r325-ws-') && s.children.length === 0) || projRow)
      : null;
    const navItem = document.querySelector('[data-testid="quick-panel-files"]');
    const sessRows = [...document.querySelectorAll('[data-cgui="session-row"]')];
    const inactiveSess = sessRows.find((r) => (r.textContent || '').includes('R325_SECONDARY_SESSION')) || sessRows[0];
    const sessTitle = inactiveSess
      ? ([...inactiveSess.querySelectorAll('span')].find((s) => (s.textContent || '').includes('R325_') && s.children.length === 0) || inactiveSess)
      : null;
    const code = document.querySelector('pre code');
    const timeEl = document.querySelector('[data-testid="session-row-time"]');
    const usageLine = document.querySelector('[data-cgui="usage-line"]');
    const ctxBadge = document.querySelector('[data-cgui="badge-context"]');

    // 扫描核心主舞台可见文本元素字号下限
    const roots = [
      document.querySelector('[data-cgui="topbar"]'),
      document.querySelector('[data-cgui="sidebar"]'),
      document.querySelector('[data-testid="pane"]'),
      document.querySelector('[data-cgui="composer"]'),
    ].filter(Boolean);
    const tiny = [];
    for (const root of roots) {
      const tw = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      let node;
      while ((node = tw.nextNode())) {
        if (!node.nodeValue || !node.nodeValue.trim()) continue;
        const el = node.parentElement;
        if (!el) continue;
        const rect = el.getBoundingClientRect();
        if (rect.width < 1 || rect.height < 1) continue;
        const cs = getComputedStyle(el);
        if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) === 0) continue;
        const fs = parseFloat(cs.fontSize);
        if (fs <= 10.5) {
          tiny.push({ text: node.nodeValue.trim().slice(0, 24), fs: Number(fs.toFixed(2)), tag: el.tagName });
        }
      }
    }

    return {
      zoom: htmlCs.zoom || '1',
      uiZoomVar: htmlCs.getPropertyValue('--ui-zoom').trim(),
      rootFontSize: htmlCs.fontSize,
      proseFs: px(p),
      proseLhRatio: pCs ? parseFloat(pCs.lineHeight) / parseFloat(pCs.fontSize) : null,
      projFs: px(projTitle),
      projWeight: projTitle ? Number(getComputedStyle(projTitle).fontWeight) || 400 : null,
      navFs: px(navItem),
      sessFs: px(sessTitle),
      codeFs: px(code),
      timeFs: px(timeEl),
      usageFs: px(usageLine),
      badgeFs: px(ctxBadge),
      tiny: tiny.slice(0, 12),
    };
  });

  expect(String(metrics.zoom), `根计算 zoom 应为 1，实测 ${metrics.zoom}`).toBe('1');
  expect(metrics.uiZoomVar, `--ui-zoom 应为 1，实测 ${metrics.uiZoomVar}`).toBe('1');
  expect(metrics.rootFontSize, `根 fontSize 应为 16px，实测 ${metrics.rootFontSize}`).toBe('16px');
  expect(metrics.proseFs, `聊天正文应为 14px，实测 ${metrics.proseFs}`).toBe(14);
  expect(metrics.proseLhRatio, `正文行高比应在 [1.55, 1.75]，实测 ${metrics.proseLhRatio}`).toBeGreaterThanOrEqual(1.55);
  expect(metrics.proseLhRatio, `正文行高比应在 [1.55, 1.75]，实测 ${metrics.proseLhRatio}`).toBeLessThanOrEqual(1.75);
  expect(metrics.projFs, `侧栏项目名应为 14px，实测 ${metrics.projFs}`).toBe(14);
  expect(metrics.projWeight, `侧栏项目名应加粗 (>=600)，实测 ${metrics.projWeight}`).toBeGreaterThanOrEqual(600);
  expect(metrics.navFs, `侧栏直列导航项按 r354 四级字阶契约应约 14px ([13.25, 14.25])，实测 ${metrics.navFs}`).toBeGreaterThanOrEqual(13.25);
  expect(metrics.navFs, `侧栏直列导航项按 r354 四级字阶契约应约 14px ([13.25, 14.25])，实测 ${metrics.navFs}`).toBeLessThanOrEqual(14.25);
  expect(metrics.sessFs, `侧栏会话名按 r354 四级字阶契约应在 [13.25, 14.25]，实测 ${metrics.sessFs}`).toBeGreaterThanOrEqual(13.25);
  expect(metrics.sessFs, `侧栏会话名按 r354 四级字阶契约应在 [13.25, 14.25]，实测 ${metrics.sessFs}`).toBeLessThanOrEqual(14.25);
  expect(metrics.codeFs, `代码块正文应为 13px，实测 ${metrics.codeFs}`).toBe(13);
  expect(metrics.timeFs, `会话相对时间应为 12px，实测 ${metrics.timeFs}`).toBe(12);
  expect(metrics.usageFs, `底部用量行应为 12px，实测 ${metrics.usageFs}`).toBe(12);
  expect(metrics.badgeFs, `上下文胶囊应为 12px，实测 ${metrics.badgeFs}`).toBe(12);
  expect(metrics.tiny, `核心主舞台不得出现 <=10.5px 碎字：${JSON.stringify(metrics.tiny)}`).toEqual([]);
});

test('T02 [B02] 四档字号自然递增、持久化、44px 顶栏/收起轨物理锁定与 xl 档双视口零横向溢出', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await openMainSession(page, { cleanStorage: true });

  // 打开设置面板作为次级面板联动样本
  await page.locator('[data-cgui="settings-btn"]').first().click();
  await expect(page.locator('[data-testid="right-panel-shell"]')).toBeVisible({ timeout: 8_000 });

  const pop = await openAppearancePopover(page, '字体');
  for (const label of ['小', '标准', '大', '特大']) {
    await expect(pop.getByRole('button', { name: label, exact: true }), `字体区应提供「${label}」档`).toBeVisible({ timeout: 5_000 });
  }
  await closeAppearancePopover(page);

  const tiers = [
    { label: '小', scale: '0.9' },
    { label: '标准', scale: '1' },
    { label: '大', scale: '1.125' },
    { label: '特大', scale: '1.25' },
  ];
  const samples = [];

  for (const tier of tiers) {
    const p = await openAppearancePopover(page, '字体');
    await p.getByRole('button', { name: tier.label, exact: true }).click();
    await page.waitForTimeout(120);
    await closeAppearancePopover(page);

    const expandedSnap = await page.evaluate(() => {
      const px = (el) => (el ? parseFloat(getComputedStyle(el).fontSize) : 0);
      const topbar = document.querySelector('[data-cgui="topbar"]');
      const nav = document.querySelector('[data-testid="quick-panel-files"]');
      const sess = document.querySelector('[data-cgui="session-row"] span');
      const title = document.querySelector('[data-testid="session-breadcrumb"]')?.lastElementChild || document.querySelector('[data-testid="session-breadcrumb"]');
      const prose = document.querySelector('[data-cgui="message-assistant"] p');
      const settingsText = document.querySelector('[data-testid="right-panel-shell"] p, [data-testid="right-panel-shell"] label, [data-testid="right-panel-shell"] span');
      return {
        zoom: getComputedStyle(document.documentElement).zoom || '1',
        rootFs: parseFloat(getComputedStyle(document.documentElement).fontSize),
        stored: localStorage.getItem('cgui-ui-font-scale'),
        topbarH: topbar ? topbar.getBoundingClientRect().height : 0,
        navFs: px(nav),
        sessFs: px(sess),
        titleFs: px(title),
        proseFs: px(prose),
        settingsFs: px(settingsText),
      };
    });

    // 收起左侧栏量取 44px 工具轨物理宽度后再展开
    const toggleBtn = page.locator('[data-testid="sidebar-toggle"]').first();
    await toggleBtn.click();
    await page.waitForTimeout(150);
    const railW = await page.locator('[data-cgui="sidebar"]').first().evaluate((el) => el.getBoundingClientRect().width);
    await toggleBtn.click();
    await page.waitForTimeout(150);

    expect(String(expandedSnap.zoom), `${tier.label} 档下 zoom 必须恒为 1`).toBe('1');
    expect(expandedSnap.stored, `${tier.label} 档写入的 cgui-ui-font-scale 应为 ${tier.scale}`).toBe(tier.scale);
    expect(expandedSnap.topbarH, `${tier.label} 档下顶栏物理高度应恒为 43–45px，实测 ${expandedSnap.topbarH}`).toBeGreaterThanOrEqual(43);
    expect(expandedSnap.topbarH, `${tier.label} 档下顶栏物理高度应恒为 43–45px，实测 ${expandedSnap.topbarH}`).toBeLessThanOrEqual(45);
    expect(railW, `${tier.label} 档下收起工具轨宽度应恒为 43–45px，实测 ${railW}`).toBeGreaterThanOrEqual(43);
    expect(railW, `${tier.label} 档下收起工具轨宽度应恒为 43–45px，实测 ${railW}`).toBeLessThanOrEqual(45);
    samples.push({ tier: tier.label, ...expandedSnap });
  }

  for (let i = 1; i < samples.length; i += 1) {
    const prev = samples[i - 1];
    const cur = samples[i];
    for (const key of ['rootFs', 'navFs', 'sessFs', 'titleFs', 'proseFs', 'settingsFs']) {
      expect(cur[key], `${key} 应严格单调递增：${prev.tier}(${prev[key]}) < ${cur.tier}(${cur[key]})`).toBeGreaterThan(prev[key]);
    }
  }

  // 刷新后验证「特大」档持久化
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(page.locator('[data-cgui="topbar"]').first()).toBeVisible({ timeout: 15_000 });
  const afterReload = await page.evaluate(() => ({
    stored: localStorage.getItem('cgui-ui-font-scale'),
    rootFs: parseFloat(getComputedStyle(document.documentElement).fontSize),
  }));
  expect(afterReload.stored, '刷新后应保持特大档 1.25').toBe('1.25');
  expect(afterReload.rootFs, '刷新后特大档根字号应为 20px').toBeCloseTo(20, 1);

  // xl (1.25×) 档下在 1024×768 与 390×844 两个视口零横向溢出
  for (const vp of [{ width: 1024, height: 768 }, { width: 390, height: 844 }]) {
    await page.setViewportSize(vp);
    await page.waitForTimeout(200);
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(overflow, `xl 档在 ${vp.width}×${vp.height} 视口下不得横向溢出，实测 ${overflow}px`).toBeLessThanOrEqual(2);
  }
});

test('T03 [B03+B04] 老用户一次性无感迁移（幂等）与无哨兵/有哨兵双态非法及超界值安全回落', async ({ page }) => {
  const probeScale = async (initStorage) => {
    await openHome(page, { cleanStorage: true, initStorage });
    return page.evaluate(() => ({
      scale: localStorage.getItem('cgui-ui-font-scale'),
      schema: localStorage.getItem('cgui-font-scale-schema'),
      rootFs: parseFloat(getComputedStyle(document.documentElement).fontSize),
      zoom: getComputedStyle(document.documentElement).zoom || '1',
    }));
  };

  // 1) 无哨兵一次性迁移区间校验
  const migCases = [
    { oldVal: '1.2', expectScale: '1', expectFs: 16 },
    { oldVal: '1', expectScale: '0.9', expectFs: 14.4 },
    { oldVal: '0.8', expectScale: '0.9', expectFs: 14.4 },
    { oldVal: '1.45', expectScale: '1.25', expectFs: 20 },
  ];
  for (const c of migCases) {
    const res = await probeScale({ 'cgui-ui-font-scale': c.oldVal, 'cgui-font-scale-schema': null });
    expect(res.scale, `旧值 ${c.oldVal} 应迁移为 ${c.expectScale}`).toBe(c.expectScale);
    expect(res.schema, `旧值 ${c.oldVal} 迁移后应写入哨兵 v2-1x`).toBe('v2-1x');
    expect(res.rootFs, `旧值 ${c.oldVal} 迁移后根字号应为 ${c.expectFs}px`).toBeCloseTo(c.expectFs, 1);
    expect(String(res.zoom), '迁移后 zoom 应为 1').toBe('1');
  }

  // 2) 幂等性：已写入 v2-1x 后再设 1.125 并刷新，保持大档 18px 不被二次迁移
  await page.evaluate(() => {
    localStorage.setItem('cgui-font-scale-schema', 'v2-1x');
    localStorage.setItem('cgui-ui-font-scale', '1.125');
  });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(page.locator('[data-cgui="topbar"]').first()).toBeVisible({ timeout: 15_000 });
  const idem = await page.evaluate(() => ({
    scale: localStorage.getItem('cgui-ui-font-scale'),
    rootFs: parseFloat(getComputedStyle(document.documentElement).fontSize),
  }));
  expect(idem.scale, '已有 v2-1x 哨兵时 1.125 不得被二次迁移覆盖').toBe('1.125');
  expect(idem.rootFs, '大档根字号应保持 18px').toBeCloseTo(18, 1);

  // 3) 非法/超界值在「无哨兵」与「有哨兵」双态下全部安全自愈回落至 1（16px）
  for (const schema of [null, 'v2-1x']) {
    for (const bad of ['abc', '-3', '0', '99', '']) {
      const res = await probeScale({ 'cgui-ui-font-scale': bad, 'cgui-font-scale-schema': schema });
      expect(res.scale, `哨兵=${schema} 非法值=${JSON.stringify(bad)} 应自愈回落为 1`).toBe('1');
      expect(res.rootFs, `哨兵=${schema} 非法值=${JSON.stringify(bad)} 根字号应回落 16px`).toBeCloseTo(16, 1);
    }
  }
});

test('T04 [B05] 移动端 390×844 下小/标准档输入框 >=16px 防自动放大，特大档正常放大 >16px', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openSessionByPattern(page, /R325_MAIN_SESSION/, {
    cleanStorage: true,
    initStorage: {
      'cgui-font-scale-schema': 'v2-1x',
      'cgui-ui-font-scale': '0.9',
      'cgui-restore-last-session': '1',
    },
  });

  const readInputFs = () => page.evaluate(() => {
    const ta = document.querySelector('[data-cgui="composer-input"], [data-cgui="composer"] textarea');
    return ta ? parseFloat(getComputedStyle(ta).fontSize) : 0;
  });

  const smFs = await readInputFs();
  expect(smFs, `移动端「小」档输入框应 >=16px 防自动放大，实测 ${smFs}`).toBeGreaterThanOrEqual(16);

  // 切至标准档
  await page.evaluate(() => localStorage.setItem('cgui-ui-font-scale', '1'));
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(page.locator('[data-cgui="composer"]').first()).toBeVisible({ timeout: 15_000 });
  const mdFs = await readInputFs();
  expect(mdFs, `移动端「标准」档输入框应 >=16px，实测 ${mdFs}`).toBeGreaterThanOrEqual(16);

  // 切至特大档 (1.25×)
  await page.evaluate(() => localStorage.setItem('cgui-ui-font-scale', '1.25'));
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(page.locator('[data-cgui="composer"]').first()).toBeVisible({ timeout: 15_000 });
  const xlFs = await readInputFs();
  expect(xlFs, `移动端「特大」档输入框应随大字号放大 (>16px)，实测 ${xlFs}`).toBeGreaterThan(16);
});

// ───────────────────────── 模块二：左侧通栏 + 新建对话与明文直列导航（B06–B10，含 B06b） ─────────────────────────

test('T05 [B06] 左侧明文直列默认 4 项、老用户自定义与损坏数据容错及 panel-dock 零嵌套按钮', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await openHome(page, { cleanStorage: true });

  const nav = page.locator('[data-testid="quick-panels-nav"]');
  await expect(nav, '展开态左栏应挂载明文直列导航 [data-testid="quick-panels-nav"]').toBeVisible({ timeout: 10_000 });

  // 旧 4 格宫格与「快捷面板」标题栏不再存在
  expect(await page.locator('[data-cgui="panel-dock"] .cgui-quick-panels-grid').count(), '不应残留旧 4 格宫格').toBe(0);
  const dockText = await page.locator('[data-cgui="panel-dock"]').innerText();
  expect(dockText, '不应残留旧「快捷面板」标题栏').not.toContain('快捷面板');

  // 默认 4 项严格按序
  const rows = nav.locator('[data-testid^="quick-panel-row-"]');
  await expect(rows).toHaveCount(4);
  for (let i = 0; i < EXPECTED_DEFAULT_PINNED.length; i += 1) {
    const item = EXPECTED_DEFAULT_PINNED[i];
    const row = rows.nth(i);
    await expect(row).toHaveAttribute('data-testid', `quick-panel-row-${item.id}`);
    const mainBtn = row.locator(`[data-testid="quick-panel-${item.id}"]`);
    await expect(mainBtn).toBeVisible();
    await expect(mainBtn).toContainText(item.full);
  }

  // 严禁任何 <button> 嵌套 <button>
  const nestedCount = await page.locator('[data-cgui="panel-dock"] button button').count();
  expect(nestedCount, 'panel-dock 内严禁存在嵌套 <button>').toBe(0);

  // 老用户已自定义列表与顺序 100% 无损保留，同时剔除 settings/重复/未知项
  await openHome(page, {
    cleanStorage: true,
    initStorage: { 'cgui-pinned-panels': JSON.stringify(['usage', 'settings', 'unknown_x', 'term', 'usage']) },
  });
  const customRows = page.locator('[data-testid="quick-panels-nav"] [data-testid^="quick-panel-row-"]');
  await expect(customRows).toHaveCount(2);
  await expect(customRows.nth(0)).toHaveAttribute('data-testid', 'quick-panel-row-usage');
  await expect(customRows.nth(1)).toHaveAttribute('data-testid', 'quick-panel-row-term');

  // 损坏 JSON 安全回落默认 4 项
  await openHome(page, { cleanStorage: true, initStorage: { 'cgui-pinned-panels': '{bad-json' } });
  await expect(page.locator('[data-testid="quick-panels-nav"] [data-testid^="quick-panel-row-"]')).toHaveCount(4);
});

test('T06 [B06b] 左侧最顶部通栏「+ 新建对话」展开/收起唯一实例、桌面顶栏去重、点击进入新对话与工作区行入口保留', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await openMainSession(page, { cleanStorage: true });

  // 1) 桌面展开态位置、尺寸、描边圆角与顶栏去重
  const newBtn = page.locator('[data-testid="sidebar-new-session"]');
  await expect(newBtn, '桌面展开态应存在唯一 [data-testid="sidebar-new-session"]').toHaveCount(1);
  await expect(newBtn).toBeVisible();
  await expect(newBtn).toContainText('新建对话');
  expect(await newBtn.getAttribute('title'), 'title 应以「新建对话」开头').toMatch(/^新建对话/);
  expect(await page.locator('[data-testid="topbar-new-session"]').count(), '桌面顶栏不应存在重复新建对话按钮').toBe(0);

  const geom = await page.evaluate(() => {
    const btn = document.querySelector('[data-testid="sidebar-new-session"]');
    const nav = document.querySelector('[data-testid="quick-panels-nav"]');
    const sidebar = document.querySelector('[data-cgui="sidebar"]');
    const cs = btn ? getComputedStyle(btn) : null;
    const br = btn?.getBoundingClientRect();
    const nr = nav?.getBoundingClientRect();
    const sr = sidebar?.getBoundingClientRect();
    return {
      tag: btn?.tagName,
      btnBottom: br?.bottom ?? 9999,
      navTop: nr?.top ?? 0,
      btnWidth: br?.width ?? 0,
      sidebarWidth: sr?.width ?? 9999,
      borderW: cs ? parseFloat(cs.borderTopWidth) : 0,
      borderStyle: cs?.borderTopStyle || '',
      radius: cs ? parseFloat(cs.borderTopLeftRadius) : 0,
    };
  });
  expect(geom.tag, '新建对话入口须为原生 <button>').toBe('BUTTON');
  expect(geom.btnBottom, '通栏按钮必须严格位于快捷导航正上方').toBeLessThanOrEqual(geom.navTop + 1);
  expect(geom.btnWidth, `通栏按钮宽度应占满侧栏内容列 (${geom.btnWidth} vs ${geom.sidebarWidth})`).toBeGreaterThanOrEqual(geom.sidebarWidth - 28);
  expect(geom.borderStyle).toBe('solid');
  expect(geom.borderW).toBeGreaterThanOrEqual(0.75);
  expect(geom.radius, `通栏按钮圆角应 >=8px，实测 ${geom.radius}`).toBeGreaterThanOrEqual(8);

  // 2) 从已有会话点击进入新对话首页草稿
  await newBtn.click();
  await expect(page.locator('[data-cgui="home-input"]').first(), '点击左侧通栏新建应进入新对话首页草稿').toBeVisible({ timeout: 10_000 });

  // 3) 展开内置终端后再点新建，确保能回到新对话（若有扩大主区态一并测试退出）
  await openMainSession(page);
  const moreBtn = page.locator('[data-testid="quick-panels-more"]');
  await moreBtn.click();
  await page.locator('[data-testid="more-panel-term"]').click();
  await page.waitForTimeout(250);
  const expandBtn = page.locator('[data-testid="right-panel-shell"]').getByRole('button', { name: /扩大|全屏|主区/ }).first();
  if (await expandBtn.isVisible().catch(() => false)) {
    await expandBtn.click();
    await page.waitForTimeout(150);
  }
  await newBtn.click();
  await expect(page.locator('[data-cgui="home-input"]').first(), '从扩大/会话态点击新建应回到新对话首页').toBeVisible({ timeout: 10_000 });

  // 4) 收起左侧栏进入 44px 工具轨：唯一实例且位于第一个功能面板图标正上方
  await openMainSession(page);
  await page.locator('[data-testid="sidebar-toggle"]').first().click();
  await page.waitForTimeout(180);
  await expect(page.locator('[data-testid="sidebar-new-session"]'), '收起态工具轨应仍保留唯一 [data-testid="sidebar-new-session"]').toHaveCount(1);
  const railNew = page.locator('[data-testid="sidebar-new-session"]').first();
  await expect(railNew).toHaveAttribute('aria-label', '新建对话');
  expect(await railNew.getAttribute('title')).toMatch(/^新建对话/);
  const railOrder = await page.evaluate(() => {
    const nb = document.querySelector('[data-testid="sidebar-new-session"]')?.getBoundingClientRect();
    const firstPanel = document.querySelector('[data-cgui="panel-dock"] button[aria-pressed]')?.getBoundingClientRect();
    return { nbBottom: nb?.bottom ?? 9999, firstPanelTop: firstPanel?.top ?? 0 };
  });
  expect(railOrder.nbBottom, '收起轨新建图标应位于首个面板图标正上方').toBeLessThanOrEqual(railOrder.firstPanelTop + 1);
  await railNew.click();
  await expect(page.locator('[data-cgui="home-input"]').first(), '点击收起轨 + 按钮应进入新对话首页').toBeVisible({ timeout: 10_000 });

  // 5) 恢复展开态并验证工作区项目行悬停新建入口仍可用
  await page.locator('[data-testid="sidebar-toggle"]').first().click();
  await page.waitForTimeout(150);
  const projRow = await ensureProjectExpanded(page, 'r325-ws-alpha');
  await projRow.hover();
  await expect(page.locator('[data-cgui="new-session-btn"]').first(), '工作区项目行快捷新建入口应保留可用').toBeVisible({ timeout: 5_000 });
});

test('T07 [B07+B08] 直列导航高对比选中态、展开/收起双列其余工具胶囊（宽/窄自适配）与提醒圆点', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await openMainSession(page, { cleanStorage: true });

  // 1) 直列项点击高亮 + 浅/深对比度 >= 4.5:1
  const filesBtn = page.locator('[data-testid="quick-panel-files"]');
  await filesBtn.click();
  await expect(filesBtn).toHaveAttribute('aria-pressed', 'true');
  for (const mode of ['浅色', '深色']) {
    await switchTheme(page, mode, '默认');
    const c = await measureContrast(filesBtn);
    expect(c.ratio, `${mode} 下直列导航选中项前景/背景对比度应 >= 4.5:1，实测 ${c.ratio.toFixed(2)}`).toBeGreaterThanOrEqual(4.5);
  }
  await switchTheme(page, '浅色', '默认');

  // 2) 展开/收起其余工具按钮语义与双列胶囊布局
  const moreBtn = page.locator('[data-testid="quick-panels-more"]');
  await expect(moreBtn).toBeVisible();
  expect(await moreBtn.getAttribute('aria-pressed'), '折叠控制钮严禁挂 aria-pressed').toBeNull();
  await expect(moreBtn).toHaveAttribute('aria-expanded', 'false');
  await expect(moreBtn).toContainText('展开其余工具');

  await moreBtn.click();
  await expect(moreBtn).toHaveAttribute('aria-expanded', 'true');
  await expect(moreBtn).toContainText('收起其余工具');

  const grid = page.locator('[data-testid="quick-panels-more-grid"]');
  await expect(grid).toBeVisible();
  const moreItems = grid.locator('[data-testid^="more-panel-item-"]');
  await expect(moreItems, '默认其余工具区应包含其余 10 项').toHaveCount(10);
  await expect(grid.locator('[data-testid="more-panel-usage"]')).toContainText('用量');
  await expect(grid.locator('[data-testid="more-panel-term"]')).toContainText('终端');
  await expect(grid.locator('[data-testid="more-panel-artifacts"]')).toContainText('产物');

  // 宽侧栏下同行相邻两项 top 差 <= 2px（2 列网格）
  const twoCol = await page.evaluate(() => {
    const items = [...document.querySelectorAll('[data-testid^="more-panel-item-"]')];
    if (items.length < 2) return null;
    const r0 = items[0].getBoundingClientRect();
    const r1 = items[1].getBoundingClientRect();
    return { topDiff: Math.abs(r0.top - r1.top), leftDiff: r1.left - r0.left };
  });
  expect(twoCol && twoCol.topDiff, `宽侧栏其余工具应 2 列并排，实测 topDiff=${twoCol?.topDiff}`).toBeLessThanOrEqual(2);
  expect(twoCol && twoCol.leftDiff, '第 2 项应位于第 1 项右侧').toBeGreaterThan(20);

  // 切特大字号并拖窄侧栏，确认其余工具网格不产生横向溢出
  await page.evaluate(() => {
    localStorage.setItem('cgui-ui-font-scale', '1.25');
    localStorage.setItem('cgui-sidebar-width', '200');
  });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(page.locator('[data-testid="quick-panels-more"]')).toBeVisible({ timeout: 15_000 });
  await page.locator('[data-testid="quick-panels-more"]').click();
  const gridOverflow = await page.locator('[data-testid="quick-panels-more-grid"]').evaluate((el) => el.scrollWidth - el.clientWidth);
  expect(gridOverflow, `窄侧栏+特大字号下其余工具网格应自动适配不横向溢出，实测 ${gridOverflow}px`).toBeLessThanOrEqual(2);
});

test('T08 [B09] 常驻「自定义」入口、固定/取消固定、0/14 项边界、拖拽与键盘重排焦点安全及收起轨同步', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await openHome(page, { cleanStorage: true });

  // 1) 未展开其余工具时「自定义」始终可见且不带 aria-pressed
  const customToggle = page.locator('[data-testid="quick-panels-customize-toggle"]');
  await expect(customToggle).toBeVisible();
  expect(await customToggle.getAttribute('aria-pressed'), '自定义按钮严禁挂 aria-pressed').toBeNull();
  await expect(customToggle).toHaveAttribute('aria-expanded', 'false');
  await expect(customToggle).toContainText('自定义');

  await customToggle.click();
  await expect(customToggle).toHaveAttribute('aria-expanded', 'true');
  await expect(customToggle).toContainText('完成');

  // 2) 展开其余工具后固定「内置终端」，取消固定「扩展市场」
  await page.locator('[data-testid="quick-panels-more"]').click();
  await page.locator('[data-testid="pin-panel-term"]').click();
  await expect(page.locator('[data-testid="quick-panel-row-term"]')).toBeVisible();
  await page.locator('[data-testid="unpin-panel-market"]').click();
  await expect(page.locator('[data-testid="quick-panel-row-market"]')).toHaveCount(0);

  // 3) Pointer 拖拽排序：将底部 term 拖至首行上方
  const dragHandle = page.locator('[data-testid="drag-handle-panel-term"]');
  const firstRow = page.locator('[data-testid="quick-panels-nav"] [data-testid^="quick-panel-row-"]').first();
  await expect(dragHandle).toBeVisible();
  const hBox = await dragHandle.boundingBox();
  const fBox = await firstRow.boundingBox();
  await page.mouse.move(hBox.x + hBox.width / 2, hBox.y + hBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(fBox.x + fBox.width / 2, fBox.y + 4, { steps: 10 });
  await page.mouse.up();
  await page.waitForTimeout(150);

  const orderAfterDrag = await page.locator('[data-testid="quick-panels-nav"] [data-testid^="quick-panel-row-"]').evaluateAll(
    (els) => els.map((e) => e.getAttribute('data-testid')),
  );
  expect(orderAfterDrag[0], `拖拽后 term 应移至首行，实际顺序：${JSON.stringify(orderAfterDrag)}`).toBe('quick-panel-row-term');

  // 4) 键盘无障碍上移至首行（原按钮变 disabled）后焦点安全留在导航区合法控件内
  const secondId = orderAfterDrag[1].replace('quick-panel-row-', '');
  const moveUpBtn = page.locator(`[data-testid="move-up-panel-${secondId}"]`);
  await moveUpBtn.focus();
  await page.keyboard.press('Enter');
  await page.waitForTimeout(120);
  const focusCheck = await page.evaluate(() => {
    const ae = document.activeElement;
    const nav = document.querySelector('[data-testid="quick-panels-nav"]');
    return {
      isBody: ae === document.body || !ae,
      insideNav: Boolean(nav && ae && nav.contains(ae)),
      tag: ae?.tagName || '',
      disabled: Boolean(ae && 'disabled' in ae && ae.disabled),
    };
  });
  expect(focusCheck.isBody, '键盘移至首行后焦点不得掉回 document.body').toBe(false);
  expect(focusCheck.insideNav, `键盘移至首行后焦点应留在导航区有效交互控件内：${JSON.stringify(focusCheck)}`).toBe(true);
  expect(focusCheck.disabled, '迁移后的焦点目标不应是禁用按钮').toBe(false);

  // 5) 刷新后顺序持久化，且收起左栏 44px 工具轨保持同序
  const savedOrder = await page.evaluate(() => JSON.parse(localStorage.getItem('cgui-pinned-panels') || '[]'));
  expect(savedOrder[0], '键盘上移后第二项应成为首项并持久化').toBe(secondId);

  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(page.locator('[data-testid="quick-panels-nav"]')).toBeVisible({ timeout: 15_000 });
  const reloadedOrder = await page.locator('[data-testid="quick-panels-nav"] [data-testid^="quick-panel-row-"]').evaluateAll(
    (els) => els.map((e) => e.getAttribute('data-testid').replace('quick-panel-row-', '')),
  );
  expect(reloadedOrder, '刷新后常驻集合与顺序应完整保留').toEqual(savedOrder);

  await page.locator('[data-testid="sidebar-toggle"]').first().click();
  await page.waitForTimeout(150);
  await expect(page.locator('[data-cgui="panel-dock"]')).toBeVisible();
  await expect(page.locator('[data-cgui="settings-btn"]')).toBeVisible();
  await page.locator('[data-testid="sidebar-toggle"]').first().click();

  // 6) 边界：0 项固定与 14 项全固定 + 一键恢复默认
  await openHome(page, { cleanStorage: true, initStorage: { 'cgui-pinned-panels': '[]' } });
  await expect(page.locator('[data-testid="quick-panels-empty"]'), '0 项常驻时应显示空态提示').toBeVisible();

  await openHome(page, { cleanStorage: true, initStorage: { 'cgui-pinned-panels': JSON.stringify(ALL_14_PANELS.map((p) => p.id)) } });
  await expect(page.locator('[data-testid="quick-panels-customize-toggle"]'), '14 项全固定时「自定义」按钮仍须常驻可见').toBeVisible();
  await page.locator('[data-testid="quick-panels-more"]').click();
  await expect(page.locator('[data-testid="quick-panels-all-pinned"]'), '14 项全固定时展开其余工具应显示全部已固定提示').toBeVisible();

  await page.locator('[data-testid="quick-panels-customize-toggle"]').click();
  await page.locator('[data-testid="quick-panels-reset"]').click();
  await expect(page.locator('[data-testid="quick-panels-nav"] [data-testid^="quick-panel-row-"]')).toHaveCount(4);
});

test('T09 [B10] 全部 5 套内置皮肤下折叠/自定义控制钮零误染隔离，直列导航与收起轨对比度 >=4.5:1', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await openHome(page, { cleanStorage: true });

  const skinSec = await ensureDevSkinsEnabled(page);
  // 通过公开 UI 皮肤区枚举全部 5 套独立内置皮肤（优先取每卡唯一的「试穿」按钮，不足则回退「应用」按钮）
  const tryOnCount = await skinSec.getByRole('button', { name: '试穿', exact: true }).count();
  const applyCount = await skinSec.getByRole('button', { name: '应用', exact: true }).count();
  const btnName = tryOnCount >= 5 ? '试穿' : '应用';
  const skinActionCount = btnName === '试穿' ? tryOnCount : applyCount;
  expect(skinActionCount, `外观→皮肤区开启开发者皮肤后应列出 5 套独立内置皮肤（${btnName} 按钮数=${skinActionCount}）`).toBeGreaterThanOrEqual(5);
  const targetIndices = Array.from({ length: 5 }, (_, i) => i);
  await closeAppearancePopover(page);

  // 先打开文件面板以获取激活态主钮背景做对比参照
  await page.locator('[data-testid="quick-panel-files"]').click();
  await page.waitForTimeout(120);

  try {
    for (const idx of targetIndices) {
      await openAppearancePopover(page, '皮肤');
      const sec = page.locator('[data-cgui-skin-section]');
      const applyBtns = sec.getByRole('button', { name: btnName, exact: true });
      const btn = applyBtns.nth(idx);
      await expect(btn, `第 ${idx + 1} 套内置皮肤应提供「${btnName}」按钮`).toBeVisible({ timeout: 8_000 });
      await btn.click();
      await page.waitForTimeout(200);
      await closeAppearancePopover(page);

      const skinName = (await page.evaluate(() => document.documentElement.getAttribute('data-cgui-skin') || '')) || `skin#${idx + 1}`;
      const moreBtn = page.locator('[data-testid="quick-panels-more"]');
      const customBtn = page.locator('[data-testid="quick-panels-customize-toggle"]');
      expect(await moreBtn.getAttribute('aria-pressed'), `${skinName} 下折叠钮不应带 aria-pressed`).toBeNull();
      expect(await customBtn.getAttribute('aria-pressed'), `${skinName} 下自定义钮不应带 aria-pressed`).toBeNull();

      const activeBtn = page.locator('[data-testid="quick-panel-files"]');
      const idleBtn = page.locator('[data-testid="quick-panel-mcp"]');
      const activeC = await measureContrast(activeBtn);
      const idleC = await measureContrast(idleBtn);
      const moreC = await measureContrast(moreBtn);
      const customC = await measureContrast(customBtn);

      expect(activeC.ratio, `${skinName} 直列激活主钮对比度应 >=4.5:1，实测 ${activeC.ratio.toFixed(2)}`).toBeGreaterThanOrEqual(4.5);
      expect(idleC.ratio, `${skinName} 直列常规主钮对比度应 >=4.5:1，实测 ${idleC.ratio.toFixed(2)}`).toBeGreaterThanOrEqual(4.5);
      // 控制按钮不得呈现激活面板实底误染
      if (activeC.selfBg.a > 0.5) {
        expect(moreC.bgHex === activeC.bgHex && moreC.selfBg.a > 0.5, `${skinName} 折叠控制钮不得被误染为激活面板底色`).toBe(false);
        expect(customC.bgHex === activeC.bgHex && customC.selfBg.a > 0.5, `${skinName} 自定义控制钮不得被误染为激活面板底色`).toBe(false);
      }

      // 核对 44px 收起轨图标对比度
      await page.locator('[data-testid="sidebar-toggle"]').first().click();
      await page.waitForTimeout(120);
      const railBtn = page.locator('[data-cgui="panel-dock"] button[aria-pressed]').first();
      const railC = await measureContrast(railBtn);
      expect(railC.ratio, `${skinName} 收起轨面板按钮对比度应 >=4.5:1，实测 ${railC.ratio.toFixed(2)}`).toBeGreaterThanOrEqual(4.5);
      await page.locator('[data-testid="sidebar-toggle"]').first().click();
      await page.waitForTimeout(100);
    }
  } finally {
    await disableActiveSkin(page).catch(() => {});
  }
});

// ───────────────────────── 模块三：项目/会话层级 & 移除右侧选中橙点（B11–B13） ─────────────────────────

test('T10 [B11] 浅/深双态下项目文件夹名 14px/bold 层级高于未选中会话 13px/regular，选中卡片具备明度台阶与 1px 实线边', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await openMainSession(page, { cleanStorage: true });

  for (const mode of ['浅色', '深色']) {
    await switchTheme(page, mode, '默认');
    await page.waitForTimeout(120);

    const probe = await page.evaluate(() => {
      const cvs = document.createElement('canvas');
      cvs.width = 1; cvs.height = 1;
      const ctx = cvs.getContext('2d', { willReadFrequently: true });
      const norm = (c) => {
        ctx.clearRect(0, 0, 1, 1); ctx.fillStyle = '#000'; ctx.fillStyle = c; ctx.fillRect(0, 0, 1, 1);
        const d = ctx.getImageData(0, 0, 1, 1).data;
        return `rgba(${d[0]}, ${d[1]}, ${d[2]}, ${(d[3] / 255).toFixed(4)})`;
      };
      const sidebar = document.querySelector('[data-cgui="sidebar"]');
      const sidebarBg = norm(getComputedStyle(sidebar).backgroundColor);
      const projRow = document.querySelector('[data-cgui="project-row"]');
      const projTitle = [...projRow.querySelectorAll('span, div')].find((e) => (e.textContent || '').includes('r325-ws-') && e.children.length === 0) || projRow;
      const rows = [...document.querySelectorAll('[data-cgui="session-row"]')];
      const activeRow = rows.find((r) => (r.textContent || '').includes('R325_MAIN_SESSION'));
      const inactiveRow = rows.find((r) => (r.textContent || '').includes('R325_SECONDARY_SESSION'));
      const titleOf = (row) => [...row.querySelectorAll('span')].find((s) => (s.textContent || '').includes('R325_') && s.children.length === 0) || row;

      const pcs = getComputedStyle(projTitle);
      const ics = getComputedStyle(titleOf(inactiveRow));
      const acs = getComputedStyle(titleOf(activeRow));
      const aRowCs = getComputedStyle(activeRow);
      return {
        sidebarBg,
        proj: { fs: parseFloat(pcs.fontSize), fw: Number(pcs.fontWeight) || 400, color: norm(pcs.color) },
        inactive: { fs: parseFloat(ics.fontSize), fw: Number(ics.fontWeight) || 400, color: norm(ics.color) },
        active: {
          fs: parseFloat(acs.fontSize),
          fw: Number(acs.fontWeight) || 400,
          color: norm(acs.color),
          bg: norm(aRowCs.backgroundColor),
          borderStyle: aRowCs.borderTopStyle,
          borderW: parseFloat(aRowCs.borderTopWidth),
        },
      };
    });

    const sbBg = parseRgba(probe.sidebarBg);
    const projCr = contrastRatio(parseRgba(probe.proj.color), sbBg);
    const inactCr = contrastRatio(parseRgba(probe.inactive.color), sbBg);
    const actBg = parseRgba(probe.active.bg);
    const actCr = contrastRatio(parseRgba(probe.active.color), actBg.a > 0.1 ? actBg : sbBg);

    expect(probe.proj.fs, `${mode} 项目名字号应为 14px`).toBe(14);
    expect(probe.inactive.fs, `${mode} 未选中会话名字号应为 13px`).toBe(13);
    expect(probe.proj.fs).toBeGreaterThan(probe.inactive.fs);
    expect(probe.proj.fw, `${mode} 项目名应 >=600`).toBeGreaterThanOrEqual(600);
    expect(probe.proj.fw, `${mode} 项目名应比未选中会话更粗`).toBeGreaterThan(probe.inactive.fw);
    expect(projCr, `${mode} 项目名对比度 (${projCr.toFixed(2)}) 应 >=4.5:1`).toBeGreaterThanOrEqual(4.5);
    expect(inactCr, `${mode} 未选中会话对比度 (${inactCr.toFixed(2)}) 应 >=4.5:1`).toBeGreaterThanOrEqual(4.5);
    expect(projCr, `${mode} 项目名对比度 (${projCr.toFixed(2)}) 应高于未选中会话 (${inactCr.toFixed(2)})`).toBeGreaterThan(inactCr);
    expect(probe.active.fw, `${mode} 选中会话标题字重应 >=500`).toBeGreaterThanOrEqual(500);
    expect(actCr, `${mode} 选中会话标题应高对比 (>=7:1)，实测 ${actCr.toFixed(2)}`).toBeGreaterThanOrEqual(7.0);
    expect(Math.abs(relLum(actBg) - relLum(sbBg)), `${mode} 选中会话背景应与侧栏存在明度台阶`).toBeGreaterThan(0.01);
    expect(probe.active.borderStyle, `${mode} 选中会话应具备 1px solid 边框`).toBe('solid');
    expect(probe.active.borderW).toBeGreaterThanOrEqual(0.75);
    expect(probe.active.borderW).toBeLessThanOrEqual(1.25);
  }
});

test('T11 [B12+B13] 彻底移除右侧选中橙点、运行/未读状态点归位左侧，相对时间 12px 悬停/聚焦/开菜单平滑让位', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const m = getManifest();
  await openMainSession(page, { cleanStorage: true });

  // 1) 选中已读空闲会话：session-active-dot 彻底退役，标题右侧无任何圆形装饰点
  expect(await page.locator('[data-cgui="session-active-dot"]').count(), 'session-active-dot 必须从 DOM 彻底移除').toBe(0);
  const activeRow = page.locator('[data-cgui="session-row"]').filter({ hasText: 'R325_MAIN_SESSION' }).first();
  const rightDotCount = await activeRow.evaluate((row) => {
    const titleSpan = [...row.querySelectorAll('span')].find((s) => (s.textContent || '').includes('R325_MAIN_SESSION') && s.children.length === 0);
    const tr = titleSpan ? titleSpan.getBoundingClientRect() : row.getBoundingClientRect();
    return [...row.querySelectorAll('span, div, i')].filter((el) => {
      if (el.textContent && el.textContent.trim().length > 0) return false;
      const r = el.getBoundingClientRect();
      const cs = getComputedStyle(el);
      const isRound = parseFloat(cs.borderTopLeftRadius) >= r.width * 0.4;
      const hasFill = cs.backgroundColor && cs.backgroundColor !== 'rgba(0, 0, 0, 0)' && cs.backgroundColor !== 'transparent';
      return r.width >= 3 && r.width <= 12 && r.height >= 3 && r.height <= 12 && isRound && hasFill && r.left >= tr.right - 2;
    }).length;
  });
  expect(rightDotCount, '选中会话标题右侧不得渲染任何圆形状态点').toBe(0);

  // 2) 相对时间静止可见 (12px)，悬停/聚焦/开菜单时 opacity===0 让位给 session-actions-btn
  const secRow = page.locator('[data-cgui="session-row"]').filter({ hasText: 'R325_SECONDARY_SESSION' }).first();
  const timeNode = secRow.locator('[data-testid="session-row-time"]');
  const actionsBtn = secRow.locator('[data-testid="session-actions-btn"]');

  await page.mouse.move(700, 10);
  await page.waitForTimeout(200);
  await expect(timeNode, '常规未悬停态下应可见相对时间 [data-testid="session-row-time"]').toBeVisible();
  const idleTime = await timeNode.evaluate((el) => ({
    fs: parseFloat(getComputedStyle(el).fontSize),
    opacity: parseFloat(getComputedStyle(el).opacity),
  }));
  expect(idleTime.fs, '相对时间字号应为 12px').toBe(12);
  expect(idleTime.opacity, '静止态相对时间应可见').toBeGreaterThan(0.5);

  // 悬停会话行 → 相对时间隐退 (opacity === 0)，操作钮显现
  await secRow.hover();
  await page.waitForTimeout(220);
  const hoverTimeOp = await timeNode.evaluate((el) => getComputedStyle(el).opacity);
  expect(hoverTimeOp, '悬停会话行时相对时间 opacity 应为 0 让位').toBe('0');
  await expect(actionsBtn, '悬停会话行时操作钮应可见').toBeVisible();

  // 打开操作菜单并移开鼠标 → 相对时间仍保持让位
  await actionsBtn.click();
  await page.mouse.move(700, 10);
  await page.waitForTimeout(180);
  expect(await timeNode.evaluate((el) => getComputedStyle(el).opacity), '操作菜单打开期间相对时间应持续让位').toBe('0');
  await page.keyboard.press('Escape');
  await page.waitForTimeout(150);

  // 键盘聚焦会话行 → 相对时间同样让位
  await secRow.focus();
  await page.waitForTimeout(180);
  expect(await timeNode.evaluate((el) => getComputedStyle(el).opacity), '键盘聚焦会话行时相对时间应让位').toBe('0');
  await page.evaluate(() => { if (document.activeElement instanceof HTMLElement) document.activeElement.blur(); });

  // 3) 触发一个慢速后台回复并在切走会话后检查运行中/未读完成状态圆点严格位于标题左侧
  try {
    await secRow.click();
    await expect(page.locator('[data-cgui="composer"]').first()).toBeVisible({ timeout: 10_000 });
    setFakeScenario(m.ids.SECONDARY_SID, { delayMs: 2500, reply: 'R325_UNREAD_DOT_CHECK' });
    const box = page.locator('[data-cgui="composer-input"], [data-cgui="composer"] textarea').first();
    await box.fill('触发运行中与未读状态圆点检查');
    await box.press('Enter');
    // 立刻切回主会话，使 SECONDARY_SID 呈现运行中/未读完成状态点
    await activeRow.click();
    await page.waitForTimeout(350);

    const leftDotPos = await secRow.evaluate((row) => {
      const titleSpan = [...row.querySelectorAll('span')].find((s) => (s.textContent || '').includes('R325_SECONDARY_SESSION') && s.children.length === 0);
      if (!titleSpan) return null;
      const tr = titleSpan.getBoundingClientRect();
      const dots = [...row.querySelectorAll('span, div, svg')].filter((el) => {
        if (el === titleSpan || el.contains(titleSpan)) return false;
        const r = el.getBoundingClientRect();
        if (r.width < 3 || r.width > 16 || r.height < 3 || r.height > 16) return false;
        const cs = getComputedStyle(el);
        const visible = cs.display !== 'none' && cs.visibility !== 'hidden' && parseFloat(cs.opacity) > 0.1;
        const isIndicator = el.tagName === 'svg' || parseFloat(cs.borderTopLeftRadius) >= r.width * 0.4;
        return visible && isIndicator;
      }).map((el) => {
        const r = el.getBoundingClientRect();
        return { cx: r.left + r.width / 2, titleLeft: tr.left };
      });
      return dots;
    });
    expect(leftDotPos && leftDotPos.length, '运行中/未读会话行应呈现左侧状态指示器').toBeGreaterThanOrEqual(1);
    expect(leftDotPos[0].cx, `状态指示中心 x(${leftDotPos[0].cx}) 必须严格小于标题左缘 x(${leftDotPos[0].titleLeft})`).toBeLessThan(leftDotPos[0].titleLeft);
  } finally {
    killAllFakeClis();
    await page.waitForTimeout(100);
  }
});

// ───────────────────────── 模块四：顶栏/子代理面包屑 & 隐藏工作区过滤（B14–B16） ─────────────────────────

test('T12 [B14] 桌面顶栏去重标题、会话头浅/深面包屑与紧凑胶囊，窄屏按「简写胶囊→藏父级→保标题」优雅退让', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const m = getManifest();
  const shortId = m.ids.MAIN_SID.slice(0, 8);
  await openMainSession(page, { cleanStorage: true });

  // 1) 桌面顶栏不再重复渲染会话标题
  const topbarText = await page.locator('[data-cgui="topbar"]').innerText();
  expect(topbarText, '桌面顶栏不应重复渲染主会话标题').not.toContain('R325_MAIN_SESSION');

  // 2) 主会话浅/深面包屑与圆角胶囊
  const crumb = page.locator('[data-testid="session-breadcrumb"]');
  const parent = page.locator('[data-testid="breadcrumb-parent"]');
  await expect(crumb).toBeVisible();
  await expect(parent).toBeVisible();
  await expect(parent).toContainText('r325-ws-alpha');
  await expect(crumb).toContainText('/');
  await expect(crumb).toContainText('R325_MAIN_SESSION');

  const parentC = await measureContrast(parent);
  const titleEl = crumb.locator('*').filter({ hasText: 'R325_MAIN_SESSION' }).last();
  const titleC = await measureContrast(titleEl);
  const crumbMetrics = await page.evaluate(() => {
    const p = document.querySelector('[data-testid="breadcrumb-parent"]');
    const c = document.querySelector('[data-testid="session-breadcrumb"]');
    const t = [...(c?.querySelectorAll('*') || [])].filter((e) => e.children.length === 0 && (e.textContent || '').includes('R325_MAIN_SESSION')).pop();
    const badge = document.querySelector('[data-cgui="badge-context"]');
    const badgeInner = badge?.querySelector('button') || badge;
    return {
      parentFs: p ? parseFloat(getComputedStyle(p).fontSize) : 0,
      titleFs: t ? parseFloat(getComputedStyle(t).fontSize) : 0,
      titleFw: t ? Number(getComputedStyle(t).fontWeight) || 400 : 0,
      badgeText: (badge?.innerText || '').trim(),
      badgeRadius: badgeInner ? parseFloat(getComputedStyle(badgeInner).borderTopLeftRadius) : 0,
    };
  });
  expect(crumbMetrics.parentFs, '面包屑父级字号应为 13px').toBe(13);
  expect(crumbMetrics.titleFs, '面包屑当前标题应为 14px').toBe(14);
  expect(crumbMetrics.titleFw, '面包屑当前标题应加粗 (>=600)').toBeGreaterThanOrEqual(600);
  expect(parentC.ratio, '面包屑父级对比度应 >=4.5:1').toBeGreaterThanOrEqual(4.5);
  expect(parentC.ratio, '面包屑父级对比度应低于主标题').toBeLessThan(titleC.ratio);
  expect(crumbMetrics.badgeRadius, `上下文胶囊圆角应 >=12px，实测 ${crumbMetrics.badgeRadius}`).toBeGreaterThanOrEqual(12);
  expect(crumbMetrics.badgeText, `上下文胶囊应呈现「命中 XX% · …」，实测：${crumbMetrics.badgeText}`).toMatch(/命中\s+\d+%.*·.*\d/);

  // 3) 点击胶囊弹层仍完整展示 8 位号、[data-cgui="message-count"] 及上下文明细
  await page.locator('[data-cgui="badge-context"]').first().click();
  await page.waitForTimeout(200);
  await expect(page.getByText(shortId).first(), '胶囊弹层应展示 8 位会话编号').toBeVisible({ timeout: 5_000 });
  await expect(page.locator('[data-cgui="message-count"]').first(), '胶囊弹层应保留 [data-cgui="message-count"]').toBeVisible({ timeout: 5_000 });
  await page.keyboard.press('Escape');

  // 4) 窄屏压测（1024×768 + 展开左右两栏 + 2 分屏）：优先简写胶囊、次隐藏父级，当前标题始终可见 >=80px 且右侧零裁切
  await page.setViewportSize({ width: 1024, height: 768 });
  await page.locator('[data-testid="quick-panel-files"]').click();
  await page.waitForTimeout(200);
  const narrowAudit = await page.evaluate(() => {
    const pane = document.querySelector('[data-testid="pane"]');
    const pr = pane.getBoundingClientRect();
    const crumbEl = pane.querySelector('[data-testid="session-breadcrumb"]');
    const titleNode = [...(crumbEl?.querySelectorAll('*') || [])].filter((e) => e.children.length === 0 && (e.textContent || '').includes('R325_MAIN_SESSION')).pop();
    const tr = titleNode?.getBoundingClientRect();
    const header = crumbEl?.closest('header, div');
    const clipped = [...(header?.querySelectorAll('button') || [])].filter((b) => {
      const r = b.getBoundingClientRect();
      return r.width > 0 && (r.right > pr.right + 2 || r.left < pr.left - 2);
    }).length;
    return { titleW: tr ? tr.width : 0, clipped };
  });
  expect(narrowAudit.titleW, `窄窗下当前会话标题保底宽度应 >=80px，实测 ${narrowAudit.titleW}`).toBeGreaterThanOrEqual(80);
  expect(narrowAudit.clipped, '窄窗下会话头右侧按钮不得被裁切').toBe(0);

  // 5) 移动端顶栏标题完整保留
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(200);
  const mobileTopbarHasTitle = await page.evaluate(() => (document.querySelector('header, [data-cgui="topbar"]')?.innerText || '').includes('R325_MAIN_SESSION'));
  expect(mobileTopbarHasTitle, '移动端顶栏应保留会话标题').toBe(true);
});

test('T13 [B15] 子代理视图同构浅/深面包屑与原生 <button> 一键返回母会话', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await openMainSession(page, { cleanStorage: true });

  // 展开工作组并进入子代理视图
  const groupHeads = page.locator('[data-work-group-head]');
  for (let i = 0; i < (await groupHeads.count()); i += 1) {
    const h = groupHeads.nth(i);
    if ((await h.getAttribute('aria-expanded')) !== 'true') await h.click().catch(() => {});
  }
  const openSubBtn = page.getByRole('button', { name: '在子代理会话窗口打开' }).first();
  await expect(openSubBtn, '主会话应提供进入子代理视图入口').toBeVisible({ timeout: 8_000 });
  await openSubBtn.click();

  const subView = page.locator('[data-cgui="subagent-view"]').first();
  await expect(subView).toBeVisible({ timeout: 10_000 });
  await expect(subView).toContainText('R325_SUB_MAIN_BODY');

  const backParent = subView.locator('[data-testid="subagent-breadcrumb-parent"]');
  await expect(backParent, '子代理视图顶部应存在母会话面包屑返回按钮').toBeVisible();
  const meta = await backParent.evaluate((el) => ({
    tag: el.tagName,
    type: el.getAttribute('type'),
    text: (el.innerText || '').trim(),
  }));
  expect(meta.tag, '母会话返回入口须为原生 <button>').toBe('BUTTON');
  expect(meta.type, '母会话返回按钮须带 type="button"').toBe('button');
  expect(meta.text, '母会话面包屑应含母会话标题').toContain('R325_MAIN_SESSION');

  // 子代理标题 14px 加粗
  const subTitleStyle = await subView.evaluate((root) => {
    const t = [...root.querySelectorAll('span, h1, h2, h3, div')]
      .find((e) => e.children.length === 0 && (e.textContent || '').includes('R325 主会话子代理检查'));
    if (!t) return null;
    const cs = getComputedStyle(t);
    return { fs: parseFloat(cs.fontSize), fw: Number(cs.fontWeight) || 400 };
  });
  expect(subTitleStyle && subTitleStyle.fs, '子代理标题应为 14px').toBe(14);
  expect(subTitleStyle && subTitleStyle.fw, '子代理标题应加粗 (>=600)').toBeGreaterThanOrEqual(600);

  // 点击返回母会话
  await backParent.click();
  await expect(subView, '点击母会话面包屑按钮应平滑返回母会话').toBeHidden({ timeout: 8_000 });
  await expect(
    page.locator('[data-cgui="message-assistant"] .markdown-content').filter({ hasText: '第一轮已完成产物生成' }).first(),
    '返回母会话后应可见母会话正文内容',
  ).toBeVisible({ timeout: 8_000 });
});

test('T14 [B16] 顶栏工作区下拉同步过滤 hiddenProjects（含收起态防闪现、500 错误重试与当前隐藏项豁免）', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const m = getManifest();
  const hashB = m.workspaces.beta.hash;
  const hashC = m.workspaces.gamma.hash;

  try {
    // 1) 隐藏工作区 B：打开顶栏下拉仅含 A、C，绝不含 B
    const put1 = await apiJson('PUT', '/api/prefs/hidden-projects', { hidden: [hashB] });
    expect(put1.status).toBe(200);

    await openHome(page, { cleanStorage: true });
    const trigger = page.locator('[data-testid="topbar-workspace-trigger"]');
    await expect(trigger, '桌面顶栏应存在 [data-testid="topbar-workspace-trigger"]').toBeVisible({ timeout: 10_000 });
    await expect(trigger).toHaveAttribute('aria-haspopup', 'listbox');
    await trigger.click();
    await expect(trigger).toHaveAttribute('aria-expanded', 'true');
    const listbox = page.locator('[role="listbox"]').last();
    await expect(listbox).toBeVisible();
    const opts1 = await listbox.locator('[role="option"]').allInnerTexts();
    const joined1 = opts1.join(' | ');
    expect(joined1, `下拉应包含工作区 A，实测：${joined1}`).toContain('r325-ws-alpha');
    expect(joined1, `下拉应包含工作区 C，实测：${joined1}`).toContain('r325-ws-gamma');
    expect(joined1, `下拉绝不得出现已隐藏的工作区 B，实测：${joined1}`).not.toContain('r325-ws-beta');
    await page.keyboard.press('Escape');

    // 2) 收起左侧栏 + 延迟 /api/prefs/hidden-projects 500ms：刷新后首屏打开下拉全程不闪现 B
    await page.locator('[data-testid="sidebar-toggle"]').first().click();
    await page.waitForTimeout(150);

    await page.route('**/api/prefs/hidden-projects', async (route) => {
      await new Promise((r) => setTimeout(r, 500));
      await route.continue();
    });
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(trigger).toBeVisible({ timeout: 15_000 });
    await trigger.click();

    let flashedBeta = false;
    for (let i = 0; i < 12; i += 1) {
      const txt = await page.locator('[role="listbox"]').last().innerText().catch(() => '');
      if (txt.includes('r325-ws-beta')) { flashedBeta = true; break; }
      await page.waitForTimeout(55);
    }
    expect(flashedBeta, '收起态延迟加载 hidden-projects 期间全程不得闪现隐藏工作区 B').toBe(false);
    await expect(page.locator('[role="listbox"]').last()).toContainText('r325-ws-alpha', { timeout: 5_000 });
    expect(await page.locator('[role="listbox"]').last().innerText()).not.toContain('r325-ws-beta');
    await page.unroute('**/api/prefs/hidden-projects');

    // 3) 接口返回 500：呈现清晰错误提示与可点击「重试」，解除 500 后重试恢复正常列表
    let failHidden = true;
    await page.route('**/api/prefs/hidden-projects', (route) => {
      if (failHidden) {
        return route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'simulated failure' }) });
      }
      return route.continue();
    });
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(trigger).toBeVisible({ timeout: 15_000 });
    await trigger.click();
    const retryBtn = page.getByRole('button', { name: /重试/ }).first();
    await expect(retryBtn, 'hidden-projects 500 失败时下拉区应提供可点击的「重试」入口，绝不死锁加载态').toBeVisible({ timeout: 8_000 });
    failHidden = false;
    await retryBtn.click();
    await expect(page.locator('[role="listbox"]').last(), '点重试后应恢复工作区列表').toContainText('r325-ws-alpha', { timeout: 8_000 });
    expect(await page.locator('[role="listbox"]').last().innerText()).not.toContain('r325-ws-beta');
    await page.unroute('**/api/prefs/hidden-projects');

    // 4) 当前正停留在隐藏工作区 B 且同时隐藏 C：下拉仅豁免保留当前项 B，严禁泄露 C
    await apiJson('PUT', '/api/prefs/hidden-projects', { hidden: [] });
    await openSessionByPattern(page, /R325_BETA_SESSION/, {
      workspaceName: 'r325-ws-beta',
      cleanStorage: true,
      initStorage: { 'cgui-restore-last-session': '1' },
    });
    await apiJson('PUT', '/api/prefs/hidden-projects', { hidden: [hashB, hashC] });
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(trigger).toBeVisible({ timeout: 15_000 });
    await trigger.click();
    const exemptText = await page.locator('[role="listbox"]').last().innerText();
    expect(exemptText, '当前停留在隐藏工作区 B 时应豁免保留 B 本身').toContain('r325-ws-beta');
    expect(exemptText, '豁免当前项 B 时严禁泄露其他隐藏项 C').not.toContain('r325-ws-gamma');
  } finally {
    await page.unroute('**/api/prefs/hidden-projects').catch(() => {});
    await apiJson('PUT', '/api/prefs/hidden-projects', { hidden: [] }).catch(() => {});
  }
});
