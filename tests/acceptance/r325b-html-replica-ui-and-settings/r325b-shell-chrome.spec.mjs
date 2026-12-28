// r325b-html-replica-ui-and-settings 纯黑盒验收测试（一）：T01–T05
// 覆盖模块 A（B01–B05）：双纵列通顶骨架、单窗格融合顶栏、SubagentView/多分屏窗格头、
// 收起左栏释放 44px 轨与顶栏左端 5 控件（14 面板/独立设置/紧凑更新/GuideTour）、
// macOS Overlay 安全区与窗口拖动区、单线可拖分隔条 0 DOM 变异。
import {
  test, expect, ALL_14_PANEL_LABELS,
  openHome, openMainSession, selectSplitCount, assertNoHorizontalOverflow,
} from './helpers/ui.mjs';

test('T01 [B01+B02a] 双纵列通顶等高（44px 零台阶）、单窗格零双层头融合、拖动区保留与首页工作区下拉挂 body 不裁切', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await openMainSession(page, { cleanStorage: true });

  const layout = await page.evaluate(() => {
    const sb = document.querySelector('[data-cgui="sidebar"]');
    const sbHead = document.querySelector('[data-cgui="sidebar-header"]');
    const topbar = document.querySelector('header[data-cgui="topbar"]');
    const breadcrumb = document.querySelector('[data-testid="session-breadcrumb"]');
    const ctxBadge = document.querySelector('[data-cgui="badge-context"]');
    const sessionHeaders = document.querySelectorAll('.cgui-session-header').length;
    const wsTriggers = document.querySelectorAll('[data-testid="topbar-workspace-trigger"]').length;
    const sbDrag = sbHead?.querySelector('[data-tauri-drag-region]') || (sbHead?.hasAttribute('data-tauri-drag-region') ? sbHead : null);
    const tbDrag = topbar?.querySelector('[data-tauri-drag-region]') || null;
    const r = (el) => (el ? el.getBoundingClientRect() : null);
    return {
      vh: window.innerHeight,
      sb: r(sb),
      sbHead: r(sbHead),
      topbar: r(topbar),
      breadcrumb: r(breadcrumb),
      ctxBadge: r(ctxBadge),
      sessionHeaders,
      wsTriggers,
      hasSbDrag: Boolean(sbDrag),
      tbDragW: tbDrag ? tbDrag.getBoundingClientRect().width : 0,
      hasSessionSlot: Boolean(topbar?.querySelector('[data-testid="topbar-session-slot"]')),
      breadcrumbInTopbar: Boolean(topbar && breadcrumb && topbar.contains(breadcrumb)),
      badgeInTopbar: Boolean(topbar && ctxBadge && topbar.contains(ctxBadge)),
    };
  });

  expect(layout.sb, '左侧栏 [data-cgui="sidebar"] 应渲染').not.toBeNull();
  expect(layout.sbHead, '左栏顶区 [data-cgui="sidebar-header"] 应渲染').not.toBeNull();
  expect(layout.topbar, '主区融合顶栏 header[data-cgui="topbar"] 应渲染').not.toBeNull();

  // B01: 左栏通顶到底，左右顶区顶边对齐 0 且高度严格相等（43..45px）
  expect(layout.sb.top, `左栏顶边应为 0，实测 ${layout.sb.top}`).toBeLessThanOrEqual(0.5);
  expect(Math.abs(layout.sb.bottom - layout.vh), `左栏底边应贴齐视口底 (${layout.sb.bottom} vs ${layout.vh})`).toBeLessThanOrEqual(1);
  expect(layout.sbHead.top, `左栏顶区 top 应为 0，实测 ${layout.sbHead.top}`).toBeLessThanOrEqual(0.5);
  expect(layout.topbar.top, `主区顶栏 top 应为 0，实测 ${layout.topbar.top}`).toBeLessThanOrEqual(0.5);
  expect(layout.sbHead.height, `左栏顶区高应在 43..45px，实测 ${layout.sbHead.height}`).toBeGreaterThanOrEqual(43);
  expect(layout.sbHead.height, `左栏顶区高应在 43..45px，实测 ${layout.sbHead.height}`).toBeLessThanOrEqual(45);
  expect(layout.topbar.height, `主区顶栏高应在 43..45px，实测 ${layout.topbar.height}`).toBeGreaterThanOrEqual(43);
  expect(layout.topbar.height, `主区顶栏高应在 43..45px，实测 ${layout.topbar.height}`).toBeLessThanOrEqual(45);
  expect(Math.abs(layout.sbHead.height - layout.topbar.height), '左右顶区不得存在 1px 高度台阶').toBeLessThanOrEqual(0.5);
  expect(layout.topbar.left, `顶栏左缘应紧接左栏右缘 (${layout.topbar.left} vs ${layout.sb.right})`).toBeGreaterThanOrEqual(layout.sb.right - 1);

  // B02: 单窗格会话头融合进顶栏、零 .cgui-session-header、零双工作区选择器、保留拖动区
  expect(layout.sessionHeaders, '单窗格打开会话后不得再渲染独立 .cgui-session-header').toBe(0);
  expect(layout.hasSessionSlot, '顶栏内应包含 [data-testid="topbar-session-slot"]').toBe(true);
  expect(layout.breadcrumbInTopbar, '会话面包屑应位于融合顶栏内部').toBe(true);
  expect(layout.badgeInTopbar, '上下文胶囊应位于融合顶栏内部').toBe(true);
  expect(layout.breadcrumb.bottom, '会话面包屑不得溢出顶栏底部').toBeLessThanOrEqual(layout.topbar.bottom + 1);
  expect(layout.ctxBadge.bottom, '上下文胶囊不得溢出顶栏底部').toBeLessThanOrEqual(layout.topbar.bottom + 1);
  expect(layout.wsTriggers, '单窗格会话态顶栏不得同时渲染独立工作区选择器').toBe(0);
  expect(layout.hasSbDrag, '左栏顶区应包含 data-tauri-drag-region 拖动区').toBe(true);
  expect(layout.tbDragW, `顶栏中间空白拖动区宽应 >=24px，实测 ${layout.tbDragW}`).toBeGreaterThanOrEqual(24);

  // 切回无会话首页：顶栏左侧恢复工作区选择器，且下拉菜单挂 body 不被顶栏裁切
  await page.locator('[data-testid="sidebar-new-session"]').first().click();
  const wsTrigger = page.locator('header[data-cgui="topbar"] [data-testid="topbar-workspace-trigger"]').first();
  await expect(wsTrigger, '切回无会话首页后顶栏左侧应显示工作区选择器').toBeVisible({ timeout: 8_000 });
  await wsTrigger.click();
  const listbox = page.locator('[role="listbox"]').last();
  await expect(listbox, '点击工作区选择器应展开下拉菜单').toBeVisible({ timeout: 5_000 });
  const portalCheck = await page.evaluate(() => {
    const lb = [...document.querySelectorAll('[role="listbox"]')].pop();
    const tb = document.querySelector('header[data-cgui="topbar"]');
    return {
      outsideTopbar: Boolean(lb && tb && !tb.contains(lb)),
      lbBottom: lb ? lb.getBoundingClientRect().bottom : 0,
      tbBottom: tb ? tb.getBoundingClientRect().bottom : 0,
    };
  });
  expect(portalCheck.outsideTopbar, '顶栏下拉弹层应挂在 document.body（脱离顶栏容器）防裁切').toBe(true);
  expect(portalCheck.lbBottom, '下拉弹层底边应完整展开超过顶栏下沿').toBeGreaterThan(portalCheck.tbBottom + 10);
  await page.keyboard.press('Escape');
});

test('T02 [B02b] 单窗格 SubagentView 覆层融合顶栏零双层头 + 2/3 分屏单层 32px 轻薄窗格头', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await openMainSession(page, { cleanStorage: true });

  // 打开主会话中的 SubagentView 覆层
  const groupHeads = page.locator('[data-work-group-head]');
  for (let i = 0; i < (await groupHeads.count()); i += 1) {
    const h = groupHeads.nth(i);
    if ((await h.getAttribute('aria-expanded')) !== 'true') await h.click().catch(() => {});
  }
  const openSubBtn = page.getByRole('button', { name: '在子代理会话窗口打开' }).first();
  await expect(openSubBtn, '主会话应有进入子代理视图的按钮').toBeVisible({ timeout: 8_000 });
  await openSubBtn.click();

  const subView = page.locator('[data-cgui="subagent-view"]').first();
  await expect(subView, '应打开 SubagentView 覆层').toBeVisible({ timeout: 10_000 });

  const subFusion = await page.evaluate(() => {
    const topbar = document.querySelector('header[data-cgui="topbar"]');
    const parents = [...document.querySelectorAll('[data-testid="subagent-breadcrumb-parent"]')];
    const sv = document.querySelector('[data-cgui="subagent-view"]');
    const firstParent = parents[0];
    const tbRect = topbar?.getBoundingClientRect();
    const pRect = firstParent?.getBoundingClientRect();
    return {
      parentCount: parents.length,
      parentInTopbar: Boolean(topbar && firstParent && topbar.contains(firstParent)),
      parentBottomOk: Boolean(tbRect && pRect && pRect.bottom <= tbRect.bottom + 1),
      svHasInternalHeader: Boolean(sv?.querySelector('.cgui-session-header, [data-testid="subagent-breadcrumb-parent"]')),
      sessionHeaders: document.querySelectorAll('.cgui-session-header').length,
    };
  });

  expect(subFusion.parentCount, 'SubagentView 覆层只应有唯一面包屑返回钮').toBe(1);
  expect(subFusion.parentInTopbar, 'SubagentView 面包屑应融合进 header[data-cgui="topbar"]').toBe(true);
  expect(subFusion.parentBottomOk, 'SubagentView 面包屑应完整落在顶栏高度内').toBe(true);
  expect(subFusion.svHasInternalHeader, 'SubagentView 覆层内部不得再渲染重复顶栏或第二套面包屑').toBe(false);
  expect(subFusion.sessionHeaders, '不得残留独立 .cgui-session-header').toBe(0);

  // 返回主会话，依次检验 2 分屏与 3 分屏轻薄窗格头
  await page.locator('[data-testid="subagent-breadcrumb-parent"]').first().click();
  await expect(subView).toBeHidden({ timeout: 8_000 });

  for (const n of [2, 3]) {
    await selectSplitCount(page, n);
    const splitAudit = await page.evaluate(() => {
      const panes = [...document.querySelectorAll('[data-testid="pane"]')];
      const sessionHeaders = document.querySelectorAll('.cgui-session-header').length;
      const headers = panes.map((pane) => {
        const firstChild = pane.firstElementChild;
        const rect = firstChild ? firstChild.getBoundingClientRect() : null;
        return { h: rect ? Math.round(rect.height) : 0 };
      });
      return { paneCount: panes.length, sessionHeaders, headers };
    });
    expect(splitAudit.paneCount, `分屏数量应为 ${n}`).toBe(n);
    expect(splitAudit.sessionHeaders, `${n} 分屏下不得叠压 .cgui-session-header`).toBe(0);
    for (const hd of splitAudit.headers) {
      expect(hd.h, `${n} 分屏窗格头应为单层约 32px 轻薄头，实测 ${hd.h}px`).toBeGreaterThanOrEqual(28);
      expect(hd.h, `${n} 分屏窗格头应为单层约 32px 轻薄头，实测 ${hd.h}px`).toBeLessThanOrEqual(38);
    }
  }
  await selectSplitCount(page, 1);
});

test('T03 [B03a] 收起左栏释放 44px 轨 + 顶栏左端 5 控件（14 面板下拉/键盘导航/独立设置/紧凑更新）+ 1024×768 零挤压 + GuideTour 适配', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await openMainSession(page, { cleanStorage: true });

  // 点击收起左栏
  await page.locator('[data-testid="sidebar-toggle"]').first().click();
  await page.waitForTimeout(180);

  const collapsedState = await page.evaluate(() => {
    const html = document.documentElement;
    const topbar = document.querySelector('header[data-cgui="topbar"]');
    const railCount = document.querySelectorAll('[data-testid="sidebar-collapsed-rail"]').length;
    const sb = document.querySelector('[data-cgui="sidebar"]');
    const sbW = sb ? sb.getBoundingClientRect().width : 0;
    const toggle = topbar?.querySelector('[data-testid="sidebar-toggle"]');
    const newBtn = topbar?.querySelector('[data-testid="sidebar-new-session"]');
    const toolsBtn = topbar?.querySelector('[data-testid="collapsed-tools-btn"]');
    const settingsBtn = topbar?.querySelector('[data-testid="collapsed-settings-btn"]');
    const updateBtn = topbar?.querySelector('[data-testid="version-update-btn"]');
    const btns = [toggle, newBtn, toolsBtn, settingsBtn, updateBtn].map((el) => (el ? el.getBoundingClientRect() : null));
    const leftEdge = btns[0]?.left ?? 0;
    const rightEdge = btns[4]?.right ?? 0;
    return {
      attr: html.getAttribute('data-cgui-sidebar-collapsed'),
      stored: localStorage.getItem('cgui-sidebar-collapsed'),
      railCount,
      sbW,
      topbarLeft: topbar ? topbar.getBoundingClientRect().left : -1,
      newChatCount: document.querySelectorAll('[data-testid="sidebar-new-session"]').length,
      newBtnAnchor: newBtn?.getAttribute('data-cgui') || '',
      toolsAnchor: toolsBtn?.getAttribute('data-cgui') || '',
      toolsPopup: toolsBtn?.getAttribute('aria-haspopup') || '',
      settingsAnchor: settingsBtn?.getAttribute('data-cgui') || '',
      settingsHasPressed: settingsBtn?.hasAttribute('aria-pressed') ?? false,
      toggleTag: toggle?.tagName || '',
      settingsTag: settingsBtn?.tagName || '',
      toggleHasUpdateDot: Boolean(toggle?.querySelector('[data-testid*="update"], .bg-red-500, .bg-amber-500')),
      xs: btns.map((b) => (b ? b.left : -1)),
      groupWidth: rightEdge - leftEdge,
    };
  });

  expect(collapsedState.attr, '收起左栏应挂 html[data-cgui-sidebar-collapsed="1"]').toBe('1');
  expect(collapsedState.stored, '收起左栏应持久化 localStorage[cgui-sidebar-collapsed]="1"').toBe('1');
  expect(collapsedState.railCount, '收起态彻底释放 44px 竖轨，sidebar-collapsed-rail 必须为 0').toBe(0);
  expect(collapsedState.sbW, '收起态左栏宽度应为 0').toBeLessThanOrEqual(0.5);
  expect(collapsedState.topbarLeft, '收起态主区顶栏左缘应贴齐窗口左缘 0').toBeLessThanOrEqual(1);
  expect(collapsedState.newChatCount, '桌面端新建对话按钮任意时刻数量恒为 1').toBe(1);
  expect(collapsedState.newBtnAnchor, '收起态新建钮应同步挂 data-cgui="sidebar-new-chat"').toBe('sidebar-new-chat');
  expect(collapsedState.toolsAnchor, '工具钮应同步挂 data-cgui="panel-dock"').toBe('panel-dock');
  expect(collapsedState.toolsPopup, '工具钮应带 aria-haspopup="menu"').toBe('menu');
  expect(collapsedState.settingsAnchor, '独立设置钮应同步挂 data-cgui="settings-btn"').toBe('settings-btn');
  expect(collapsedState.settingsHasPressed, '独立设置钮应带 aria-pressed 属性').toBe(true);
  expect(collapsedState.toggleTag).toBe('BUTTON');
  expect(collapsedState.settingsTag).toBe('BUTTON');
  expect(collapsedState.toggleHasUpdateDot, '收起态展开按钮不得叠挂重复更新红点').toBe(false);
  for (let i = 0; i < 5; i += 1) {
    expect(collapsedState.xs[i], `左端第 ${i + 1} 个控件必须存在且可见`).toBeGreaterThanOrEqual(0);
    if (i > 0) expect(collapsedState.xs[i], `左端 5 控件必须按序从左向右排列`).toBeGreaterThan(collapsedState.xs[i - 1]);
  }
  expect(collapsedState.groupWidth, `顶栏左端 5 控件自身宽度应 <=230px，实测 ${collapsedState.groupWidth}`).toBeLessThanOrEqual(230);

  // 点击「工具」下拉菜单：校验 14 项完整、焦点移入、键盘 ↑/↓/Esc 焦点归还，再键盘 Enter 选定 1 项
  const toolsBtn = page.locator('[data-testid="collapsed-tools-btn"]');
  await toolsBtn.click();
  await expect(toolsBtn).toHaveAttribute('aria-expanded', 'true');
  const menu = page.locator('[data-testid="collapsed-tools-menu"]');
  await expect(menu, '点击工具按钮应弹出 [data-testid="collapsed-tools-menu"]').toBeVisible({ timeout: 5_000 });
  await expect(menu).toHaveAttribute('role', 'menu');

  const menuText = await menu.innerText();
  for (const label of ALL_14_PANEL_LABELS) {
    expect(menuText, `工具下拉菜单应完整包含全部 14 个面板之「${label}」`).toContain(label);
  }
  const focusInMenu = await page.evaluate(() => {
    const m = document.querySelector('[data-testid="collapsed-tools-menu"]');
    return Boolean(m && document.activeElement && m.contains(document.activeElement));
  });
  expect(focusInMenu, '工具菜单弹出后焦点应自动移入菜单内').toBe(true);

  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowUp');
  await page.keyboard.press('Escape');
  await expect(menu).toBeHidden({ timeout: 5_000 });
  const focusReturned = await page.evaluate(() => document.activeElement?.getAttribute('data-testid') === 'collapsed-tools-btn');
  expect(focusReturned, '关闭工具菜单后焦点应归还 [data-testid="collapsed-tools-btn"]').toBe(true);

  // 键盘重新打开并按 Enter 切换面板
  await toolsBtn.click();
  await expect(menu).toBeVisible();
  await page.keyboard.press('Enter');
  await expect(menu).toBeHidden({ timeout: 5_000 });
  await expect(page.locator('[data-testid="right-panel-shell"]').first(), '从工具下拉选定面板应 1 步打开右面板').toBeVisible({ timeout: 8_000 });

  // 点击独立设置按钮直接打开设置面板
  const settingsBtn = page.locator('[data-testid="collapsed-settings-btn"]');
  await settingsBtn.click();
  await expect(settingsBtn).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('[data-testid="settings-search"]').first(), '点击独立设置按钮应直接打开设置面板').toBeVisible({ timeout: 8_000 });
  await settingsBtn.click();

  // 1024×768 视口零挤压溢出
  await page.setViewportSize({ width: 1024, height: 768 });
  await page.waitForTimeout(180);
  await assertNoHorizontalOverflow(page, '收起态 1024×768');
  const clippedIn1024 = await page.evaluate(() => {
    const tb = document.querySelector('header[data-cgui="topbar"]');
    const tr = tb.getBoundingClientRect();
    return [...tb.querySelectorAll('button')].filter((b) => {
      const r = b.getBoundingClientRect();
      return r.width > 0 && (r.right > tr.right + 2 || r.left < tr.left - 2);
    }).length;
  });
  expect(clippedIn1024, '1024×768 收起态顶栏按钮不得发生挤压裁切').toBe(0);

  // 收起态启动使用指引（GuideTour）不锁死界面：清除 tour 标记重新加载
  await page.setViewportSize({ width: 1440, height: 900 });
  await openHome(page, {
    cleanStorage: true,
    keepTour: true,
    initStorage: { 'cgui-sidebar-collapsed': '1', 'cgui-tour-seen': null },
  });
  await page.waitForTimeout(300);
  const nextOrDone = page.getByRole('button', { name: /下一步|开始使用|完成|关闭指引|跳过/ }).first();
  if (await nextOrDone.isVisible().catch(() => false)) {
    for (let step = 0; step < 12; step += 1) {
      const finishBtn = page.getByRole('button', { name: /完成|开始使用|关闭指引/ }).first();
      const nextBtn = page.getByRole('button', { name: /下一步/ }).first();
      if (await nextBtn.isVisible().catch(() => false)) {
        await nextBtn.click();
        await page.waitForTimeout(120);
      } else if (await finishBtn.isVisible().catch(() => false)) {
        await finishBtn.click();
        await page.waitForTimeout(120);
        break;
      } else {
        break;
      }
    }
  }
  // 确认指引推进或结束后顶栏仍可正常交互不锁死
  await expect(page.locator('[data-testid="collapsed-tools-btn"]')).toBeEnabled();
});

test('T04 [B03b+B05] macOS Overlay 78px 安全区在展开/收起/全屏/皮肤下推间无跳动切换 + 4 档字号锁定 44px 拖动区', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await openMainSession(page, { cleanStorage: true });

  // 1) 模拟 macOS 非全屏（data-cgui-mac-overlay="1"）
  await page.evaluate(() => {
    document.documentElement.setAttribute('data-cgui-platform', 'macos');
    document.documentElement.setAttribute('data-cgui-mac-overlay', '1');
  });
  await page.waitForTimeout(120);

  const expandedPad = await page.evaluate(() => {
    const sbHead = document.querySelector('[data-cgui="sidebar-header"]');
    const topbar = document.querySelector('header[data-cgui="topbar"]');
    return {
      sbPadL: sbHead ? parseFloat(getComputedStyle(sbHead).paddingLeft) : -1,
      tbPadL: topbar ? parseFloat(getComputedStyle(topbar).paddingLeft) : -1,
    };
  });
  expect(expandedPad.sbPadL, `macOS 非全屏展开态左栏顶区 paddingLeft 应 ≈78px，实测 ${expandedPad.sbPadL}`).toBeGreaterThanOrEqual(74);
  expect(expandedPad.sbPadL, `macOS 非全屏展开态左栏顶区 paddingLeft 应 ≈78px，实测 ${expandedPad.sbPadL}`).toBeLessThanOrEqual(84);
  expect(expandedPad.tbPadL, `macOS 非全屏展开态主区顶栏 paddingLeft 应 <=16px，实测 ${expandedPad.tbPadL}`).toBeLessThanOrEqual(16);

  // 2) 收起左栏：主区顶栏接管 78px 安全区，左端 5 控件总右缘 <= 308px
  await page.locator('[data-testid="sidebar-toggle"]').first().click();
  await page.waitForTimeout(150);

  const collapsedPad = await page.evaluate(() => {
    const topbar = document.querySelector('header[data-cgui="topbar"]');
    const updBtn = topbar?.querySelector('[data-testid="version-update-btn"]');
    return {
      tbPadL: topbar ? parseFloat(getComputedStyle(topbar).paddingLeft) : -1,
      updRight: updBtn ? updBtn.getBoundingClientRect().right : 999,
    };
  });
  expect(collapsedPad.tbPadL, `macOS 非全屏收起态顶栏 paddingLeft 应 ≈78px，实测 ${collapsedPad.tbPadL}`).toBeGreaterThanOrEqual(74);
  expect(collapsedPad.tbPadL, `macOS 非全屏收起态顶栏 paddingLeft 应 ≈78px，实测 ${collapsedPad.tbPadL}`).toBeLessThanOrEqual(84);
  expect(collapsedPad.updRight, `含 78px 安全区左端 5 控件总计应 <=308px，实测 ${collapsedPad.updRight}`).toBeLessThanOrEqual(308);

  // 3) 模拟原生全屏移除 data-cgui-mac-overlay：收起态与展开态均无多余 78px 留白
  await page.evaluate(() => document.documentElement.removeAttribute('data-cgui-mac-overlay'));
  await page.waitForTimeout(120);
  const fullCollapsedPadL = await page.locator('header[data-cgui="topbar"]').evaluate((el) => parseFloat(getComputedStyle(el).paddingLeft));
  expect(fullCollapsedPadL, `全屏收起态顶栏不应残留 78px 左留白，实测 ${fullCollapsedPadL}`).toBeLessThanOrEqual(24);

  await page.locator('[data-testid="sidebar-toggle"]').first().click();
  await page.waitForTimeout(150);
  const fullExpandedPad = await page.evaluate(() => ({
    sbPadL: parseFloat(getComputedStyle(document.querySelector('[data-cgui="sidebar-header"]')).paddingLeft),
    tbPadL: parseFloat(getComputedStyle(document.querySelector('header[data-cgui="topbar"]')).paddingLeft),
  }));
  expect(fullExpandedPad.sbPadL, `全屏展开态左栏顶区不应残留 78px 左留白，实测 ${fullExpandedPad.sbPadL}`).toBeLessThanOrEqual(24);
  expect(fullExpandedPad.tbPadL, `全屏展开态主区顶栏不应残留 78px 左留白，实测 ${fullExpandedPad.tbPadL}`).toBeLessThanOrEqual(24);

  // 4) 模拟第三方皮肤把顶区下推 top >= 18px 时自动消除双重 78px 左留白
  await page.evaluate(() => {
    document.documentElement.setAttribute('data-cgui-mac-overlay', '1');
    const st = document.createElement('style');
    st.id = 'r325b-pushdown-test';
    st.textContent = '[data-cgui="sidebar-header"] { margin-top: 24px !important; }';
    document.head.appendChild(st);
  });
  await expect.poll(
    () => page.evaluate(() => {
      const h = document.querySelector('[data-cgui="sidebar-header"]');
      return h ? parseFloat(getComputedStyle(h).paddingLeft) : 999;
    }),
    { timeout: 5_000, message: '第三方皮肤将顶区推下 top>=18px 时应自动消除 78px 左留白' },
  ).toBeLessThanOrEqual(24);
  await page.evaluate(() => document.getElementById('r325b-pushdown-test')?.remove());

  // 5) 4 档字号下顶栏物理高度恒锁 43..45px，拖动区保持有效高度
  for (const scale of ['0.9', '1', '1.125', '1.25']) {
    await page.evaluate((s) => {
      localStorage.setItem('cgui-font-scale-schema', 'v2-1x');
      localStorage.setItem('cgui-ui-font-scale', s);
    }, scale);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(page.locator('header[data-cgui="topbar"]').first()).toBeVisible({ timeout: 15_000 });
    const h = await page.evaluate(() => ({
      tbH: document.querySelector('header[data-cgui="topbar"]').getBoundingClientRect().height,
      sbH: document.querySelector('[data-cgui="sidebar-header"]').getBoundingClientRect().height,
    }));
    expect(h.tbH, `字号 ${scale} 下顶栏高应锁定 43..45px，实测 ${h.tbH}`).toBeGreaterThanOrEqual(43);
    expect(h.tbH, `字号 ${scale} 下顶栏高应锁定 43..45px，实测 ${h.tbH}`).toBeLessThanOrEqual(45);
    expect(Math.abs(h.tbH - h.sbH), `字号 ${scale} 下左右顶区高度差应 <=0.5px`).toBeLessThanOrEqual(0.5);
  }
});

test('T05 [B04] 单线可拖分隔条（1px 视觉线 + 7px 命中热区）、拖拽滑行期 0 DOM 变异与松手持久化零回弹', async ({ page }) => {
  await page.setViewportSize({ width: 1680, height: 900 });
  await openMainSession(page, { cleanStorage: true });

  const auditResizerGeometry = async (selector, label) => {
    const loc = page.locator(selector).first();
    await expect(loc, `${label} 分隔条应可见`).toBeVisible({ timeout: 8_000 });
    const geom = await loc.evaluate((el) => {
      const r = el.getBoundingClientRect();
      const cs = getComputedStyle(el);
      const afterCs = getComputedStyle(el, '::after');
      const beforeCs = getComputedStyle(el, '::before');
      const childLine = [...el.querySelectorAll('*')].find((c) => {
        const cr = c.getBoundingClientRect();
        return cr.width >= 0.5 && cr.width <= 1.5 && cr.height >= r.height * 0.5;
      });
      const candidateLineW = [
        childLine ? childLine.getBoundingClientRect().width : null,
        afterCs.content !== 'none' ? parseFloat(afterCs.width) : null,
        beforeCs.content !== 'none' ? parseFloat(beforeCs.width) : null,
        parseFloat(cs.borderLeftWidth) || parseFloat(cs.borderRightWidth) || null,
      ].filter((v) => Number.isFinite(v) && v > 0);
      return { hitWidth: r.width, visualLineWs: candidateLineW };
    });
    expect(geom.hitWidth, `${label} 命中热区宽度应约 7px（5..9px），实测 ${geom.hitWidth}`).toBeGreaterThanOrEqual(5);
    expect(geom.hitWidth, `${label} 命中热区宽度应约 7px（5..9px），实测 ${geom.hitWidth}`).toBeLessThanOrEqual(9);
    const has1px = geom.visualLineWs.some((w) => w >= 0.5 && w <= 1.5);
    expect(has1px, `${label} 视觉线宽应为 1px，实测候选宽度：${JSON.stringify(geom.visualLineWs)}`).toBe(true);
  };

  const runZeroMutationDrag = async (selector, deltaX, measureFn, label) => {
    const loc = page.locator(selector).first();
    await expect(loc, `${label} 拖拽手柄应可见`).toBeVisible({ timeout: 8_000 });
    const box = await loc.boundingBox();
    const sx = box.x + box.width / 2;
    const sy = box.y + Math.min(200, Math.max(30, box.height / 2));
    const w0 = await measureFn();

    await page.mouse.move(sx, sy);
    await page.mouse.down();
    await page.mouse.move(sx + Math.sign(deltaX) * 4, sy, { steps: 1 });
    await expect.poll(() => page.evaluate(() => document.documentElement.getAttribute('data-cgui-resizing')), {
      timeout: 3_000,
      message: `${label} 起拖应挂 html[data-cgui-resizing="1"]`,
    }).toBe('1');

    await page.evaluate(() => {
      window.__r325bMutCount = 0;
      window.__r325bMutSamples = [];
      window.__r325bMO = new MutationObserver((records) => {
        window.__r325bMutCount += records.length;
        for (const rec of records.slice(0, 5)) {
          window.__r325bMutSamples.push({ type: rec.type, attr: rec.attributeName, node: rec.target?.nodeName });
        }
      });
      window.__r325bMO.observe(document.documentElement, { attributes: true, childList: true, subtree: true });
    });

    await page.mouse.move(sx + deltaX, sy, { steps: 15 });

    const snap = await page.evaluate(() => {
      window.__r325bMO?.disconnect();
      return { count: window.__r325bMutCount || 0, samples: window.__r325bMutSamples || [] };
    });
    const w1 = await measureFn();
    await page.mouse.up();
    await page.waitForTimeout(150);
    const wAfterUp = await measureFn();

    expect(snap.count, `${label} 滑行 15 步期间 DOM 变异必须严格为 0，实测 ${snap.count}：${JSON.stringify(snap.samples)}`).toBe(0);
    expect(Math.abs(w1 - w0), `${label} 宽度应实时跟随变化 (${w0} -> ${w1})`).toBeGreaterThan(20);
    expect(Math.abs(wAfterUp - w1), `${label} 松手后不得回弹 (${w1} vs ${wAfterUp})`).toBeLessThanOrEqual(4);
    return wAfterUp;
  };

  // 1) 左侧栏分隔条
  await auditResizerGeometry('[data-testid="sidebar-resizer"]', '左侧栏');
  const sbNewW = await runZeroMutationDrag(
    '[data-testid="sidebar-resizer"]',
    60,
    () => page.locator('[data-cgui="sidebar"]').first().evaluate((e) => e.getBoundingClientRect().width),
    '左侧栏',
  );

  // 2) 右侧面板分隔条
  await page.locator('[data-testid="quick-panel-files"]').first().click();
  await expect(page.locator('[data-testid="right-panel-shell"]').first()).toBeVisible({ timeout: 8_000 });
  await auditResizerGeometry('[data-testid="right-panel-resizer"]', '右面板');
  await runZeroMutationDrag(
    '[data-testid="right-panel-resizer"]',
    -60,
    () => page.locator('[data-testid="right-panel-shell"]').first().evaluate((e) => e.getBoundingClientRect().width),
    '右面板',
  );
  await page.locator('[data-testid="quick-panel-files"]').first().click();

  // 3) 分屏分隔条
  await selectSplitCount(page, 2);
  await auditResizerGeometry('[data-testid="pane-split-resizer"]', '双分屏');
  await runZeroMutationDrag(
    '[data-testid="pane-split-resizer"]',
    70,
    () => page.locator('[data-testid="pane"]').first().evaluate((e) => e.getBoundingClientRect().width),
    '双分屏',
  );

  // 刷新后验证左侧栏宽度持久化无回弹
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(page.locator('[data-cgui="sidebar"]').first()).toBeVisible({ timeout: 15_000 });
  const reloadedW = await page.locator('[data-cgui="sidebar"]').first().evaluate((e) => e.getBoundingClientRect().width);
  expect(Math.abs(reloadedW - sbNewW), `刷新后左侧栏应保持持久化宽度 (${sbNewW} vs ${reloadedW})`).toBeLessThanOrEqual(6);
});
