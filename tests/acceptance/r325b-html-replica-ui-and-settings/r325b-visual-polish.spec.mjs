// r325b-html-replica-ui-and-settings 纯黑盒验收测试（二）：T06–T10
// 覆盖模块 B（B06–B09）：默认浅/深画布与侧栏色值及对比度、无边框柔和灰选中会话块、柔和圆角与玻璃拟态正交、跨平台抗锯齿隔离；
// 覆盖模块 C 部分（B10–B12, B15, B17）：监控抽屉去小图标、用量行去模型名、项目名常规字重 400、AI 皮肤提示词双通顶与新建按钮规范、全域非代码字体切换。
import {
  test, expect,
  openHome, openMainSession, switchTheme, openAppearancePopover, closeAppearancePopover,
  ensureDevSkinsEnabled, selectSplitCount,
  measureContrast, parseRgba, compositeOver, contrastRatio, relLum, toHex, normalizeColorInPage,
} from './helpers/ui.mjs';

test('T06 [B06+B07+B08] 默认浅/深画布与侧栏精准色值 + WCAG 对比度 + 无边框柔和灰选中块 + 16px/8px 圆角与玻璃拟态正交', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await openMainSession(page, { cleanStorage: true });

  const expectations = [
    { mode: '浅色', canvas: '#FFFFFF', sidebar: '#F6F6F7', ink: '#1A1A1A' },
    { mode: '深色', canvas: '#18181A', sidebar: '#1F1F23', ink: '#F4F4F5' },
  ];

  for (const spec of expectations) {
    await switchTheme(page, spec.mode, '默认');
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
      const prose = document.querySelector('[data-cgui="message-assistant"] p') || document.body;
      const muted = document.querySelector('[data-testid="breadcrumb-parent"]') || document.querySelector('[data-cgui="usage-line"]');
      const activeRow = [...document.querySelectorAll('[data-cgui="session-row"]')].find((r) => (r.textContent || '').includes('R325B_MAIN_SESSION'));
      const composer = document.querySelector('[data-cgui="composer"]');
      const userBubble = document.querySelector('[data-cgui="message-user"] .chat-user-bubble');
      const newBtn = document.querySelector('[data-testid="sidebar-new-session"]');
      const aRowCs = activeRow ? getComputedStyle(activeRow) : null;
      return {
        canvasBg: norm(getComputedStyle(document.body).backgroundColor),
        sidebarBg: sidebar ? norm(getComputedStyle(sidebar).backgroundColor) : null,
        inkColor: norm(getComputedStyle(prose).color),
        mutedColor: muted ? norm(getComputedStyle(muted).color) : null,
        activeBorderTopW: aRowCs?.borderTopWidth ?? null,
        activeRadius: aRowCs?.borderTopLeftRadius ?? null,
        activeBg: aRowCs ? norm(aRowCs.backgroundColor) : null,
        composerRadius: composer ? getComputedStyle(composer).borderTopLeftRadius : null,
        bubbleRadius: userBubble ? getComputedStyle(userBubble).borderTopLeftRadius : null,
        newBtnRadius: newBtn ? getComputedStyle(newBtn).borderTopLeftRadius : null,
      };
    });

    const canvasRgba = parseRgba(probe.canvasBg);
    const sidebarRgba = compositeOver(parseRgba(probe.sidebarBg), canvasRgba);
    const inkRgba = parseRgba(probe.inkColor);
    const mutedRgba = parseRgba(probe.mutedColor);

    expect(toHex(canvasRgba), `${spec.mode} 主画布应为 ${spec.canvas}`).toBe(spec.canvas);
    expect(toHex(sidebarRgba), `${spec.mode} 左侧栏应为 ${spec.sidebar}`).toBe(spec.sidebar);
    expect(toHex(inkRgba), `${spec.mode} 主墨应为 ${spec.ink}`).toBe(spec.ink);

    expect(contrastRatio(mutedRgba, canvasRgba), `${spec.mode} 次字对画布对比度应 >=4.5:1`).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(mutedRgba, sidebarRgba), `${spec.mode} 次字对侧栏对比度应 >=4.5:1`).toBeGreaterThanOrEqual(4.5);

    const sendC = await measureContrast(page.locator('[data-cgui="send-btn"]').first());
    expect(sendC.ratio, `${spec.mode} 主发送按钮对比度应 >=4.5:1，实测 ${sendC.ratio.toFixed(2)}`).toBeGreaterThanOrEqual(4.5);

    // B07: 无边框柔和浅灰选中会话块
    expect(probe.activeBorderTopW, `${spec.mode} 选中会话行必须无边框 (borderTopWidth === '0px')`).toBe('0px');
    expect(probe.activeRadius, `${spec.mode} 选中会话行圆角应为 8px`).toBe('8px');
    const activeEffectiveBg = compositeOver(parseRgba(probe.activeBg), sidebarRgba);
    expect(Math.abs(relLum(activeEffectiveBg) - relLum(sidebarRgba)), `${spec.mode} 选中会话灰块应与侧栏存在清晰明度差`).toBeGreaterThan(0.015);
    if (spec.mode === '浅色') {
      expect(toHex(activeEffectiveBg), '浅色选中会话不应再是纯白卡片 #FFFFFF').not.toBe('#FFFFFF');
    }

    // B08: 柔和圆角（输入框与用户气泡 16px，按钮/列表项 8px）
    expect(probe.composerRadius, `${spec.mode} 默认主题输入区圆角应为 16px`).toBe('16px');
    expect(probe.bubbleRadius, `${spec.mode} 默认主题用户消息气泡圆角应为 16px`).toBe('16px');
    expect(probe.newBtnRadius, `${spec.mode} 默认主题常规按钮圆角应为 8px`).toBe('8px');
  }

  // B08: 玻璃拟态(经典) 浅/深双态正交恢复大胶囊圆角 >=20px 与磨砂透底
  for (const mode of ['浅色', '深色']) {
    await switchTheme(page, mode, '玻璃拟态(经典)');
    await page.waitForTimeout(120);
    const glass = await page.evaluate(() => {
      const composer = document.querySelector('[data-cgui="composer"]');
      const sb = document.querySelector('[data-cgui="sidebar"]');
      const cCs = composer ? getComputedStyle(composer) : null;
      const sCs = sb ? getComputedStyle(sb) : null;
      return {
        composerRadius: cCs ? parseFloat(cCs.borderTopLeftRadius) : 0,
        composerBlur: cCs ? (cCs.backdropFilter || cCs.webkitBackdropFilter || '') : '',
        sbBlur: sCs ? (sCs.backdropFilter || sCs.webkitBackdropFilter || '') : '',
      };
    });
    expect(glass.composerRadius, `玻璃拟态 ${mode} 输入区圆角应 >=20px，实测 ${glass.composerRadius}`).toBeGreaterThanOrEqual(20);
    expect(`${glass.composerBlur} ${glass.sbBlur}`, `玻璃拟态 ${mode} 应恢复磨砂 backdrop-filter blur`).toContain('blur(');
  }
});

test('T07 [B09] 跨平台抗锯齿隔离：macOS 1× 启用 antialiased，非 macOS 1× 保护 ClearType 不启用 antialiased', async ({ browser }) => {
  // 1) 模拟 macOS 1× 屏
  const macCtx = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    deviceScaleFactor: 1,
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
  });
  try {
    const macPage = await macCtx.newPage();
    await macPage.addInitScript(() => {
      Object.defineProperty(navigator, 'platform', { get: () => 'MacIntel', configurable: true });
    });
    await openHome(macPage, { cleanStorage: true });
    const macInfo = await macPage.evaluate(() => ({
      platformAttr: document.documentElement.getAttribute('data-cgui-platform'),
      smoothing: getComputedStyle(document.documentElement).getPropertyValue('-webkit-font-smoothing').trim(),
    }));
    expect(macInfo.platformAttr, 'macOS 环境下 html 应挂 data-cgui-platform="macos"').toBe('macos');
    expect(macInfo.smoothing, 'macOS 1× 屏下应启用 -webkit-font-smoothing: antialiased').toBe('antialiased');
  } finally {
    await macCtx.close();
  }

  // 2) 模拟 Windows 1× 屏（非 macOS）
  const winCtx = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    deviceScaleFactor: 1,
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
  });
  try {
    const winPage = await winCtx.newPage();
    await winPage.addInitScript(() => {
      Object.defineProperty(navigator, 'platform', { get: () => 'Win32', configurable: true });
    });
    await openHome(winPage, { cleanStorage: true });
    const winInfo = await winPage.evaluate(() => ({
      platformAttr: document.documentElement.getAttribute('data-cgui-platform'),
      smoothing: getComputedStyle(document.documentElement).getPropertyValue('-webkit-font-smoothing').trim(),
    }));
    expect(winInfo.platformAttr, '非 macOS 环境不得挂 data-cgui-platform="macos"').not.toBe('macos');
    expect(winInfo.smoothing, '非 macOS 1× 屏严禁启用 -webkit-font-smoothing: antialiased（保护 ClearType）').not.toBe('antialiased');
  } finally {
    await winCtx.close();
  }
});

test('T08 [B10+B11+B12] 监控折叠按钮去装饰小图标 + 用量行去模型名直接「输入 」开头 + 项目文件夹名常规字重 400', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await openMainSession(page, { cleanStorage: true });

  // B10: 会话监控抽屉两个折叠按钮各自仅含 1 个折叠箭头 <svg>（无 Bot/Terminal 装饰图标）
  const monToggle = page.locator('[data-testid="session-monitor-toggle"]').first();
  await expect(monToggle, '输入框上方应存在会话监控入口').toBeVisible({ timeout: 10_000 });
  await monToggle.click();
  const drawer = page.locator('[data-testid="session-monitor-drawer"]');
  await expect(drawer, '应展开会话监控抽屉').toBeVisible({ timeout: 8_000 });

  const monAudit = await drawer.evaluate((root) => {
    const subBtn = root.querySelector('[data-testid="session-monitor-group-subagents"]');
    const bgBtn = root.querySelector('[data-testid="session-monitor-group-bgtasks"]');
    const inspect = (btn) => {
      if (!btn) return null;
      return {
        tag: btn.tagName,
        svgCount: btn.querySelectorAll('svg').length,
        text: (btn.innerText || '').trim(),
      };
    };
    return { sub: inspect(subBtn), bg: inspect(bgBtn) };
  });
  expect(monAudit.sub, '应存在子智能体折叠按钮').not.toBeNull();
  expect(monAudit.bg, '应存在后台任务折叠按钮').not.toBeNull();
  expect(monAudit.sub.svgCount, `子智能体折叠按钮应仅含 1 个折叠箭头 svg（去除 Bot 图标），实测 ${monAudit.sub.svgCount}`).toBe(1);
  expect(monAudit.bg.svgCount, `后台任务折叠按钮应仅含 1 个折叠箭头 svg（去除 Terminal 图标），实测 ${monAudit.bg.svgCount}`).toBe(1);
  expect(monAudit.sub.text).toContain('子智能体');
  expect(monAudit.bg.text).toContain('后台任务');
  await monToggle.click();

  // B11: 消息底部用量行去模型名，直接以「输入 」开头、无前导/尾随孤立点、保留悬停明细与直接子元素 usage-amount
  const usageAudit = await page.evaluate(() => {
    const lines = [...document.querySelectorAll('[data-cgui="usage-line"]')];
    return lines.map((line) => {
      const text = (line.innerText || '').trim();
      const tip = [line.getAttribute('title') || '', ...[...line.querySelectorAll('[title]')].map((n) => n.getAttribute('title') || '')].join(' ');
      const amount = line.querySelector('[data-cgui="usage-amount"]');
      return {
        text,
        tip,
        startsWithInput: text.startsWith('输入 '),
        hasModelName: /\b(claude|opus|sonnet|haiku)\b/i.test(text),
        hasEdgeDot: /^[·•]|[·•]\s*$/.test(text),
        hasAmount: Boolean(amount),
        amountDirectChild: Boolean(!amount || amount.parentElement === line),
      };
    });
  });
  expect(usageAudit.length, '主会话应有至少 4 条带 usage 的消息用量行').toBeGreaterThanOrEqual(4);
  for (const row of usageAudit) {
    expect(row.startsWithInput, `用量行可见文本必须直接以「输入 」开头，实测：「${row.text}」`).toBe(true);
    expect(row.hasModelName, `用量行不得包含模型名称文本，实测：「${row.text}」`).toBe(false);
    expect(row.hasEdgeDot, `用量行不得有前导或尾随孤立分隔点，实测：「${row.text}」`).toBe(false);
    expect(row.amountDirectChild, '[data-cgui="usage-amount"] 必须为 [data-cgui="usage-line"] 直接子元素').toBe(true);
  }
  expect(usageAudit.some((r) => r.tip.length > 0 && /缓存|输入|tok|速率/i.test(r.tip)), '用量行悬停 title 应保留完整缓存与速率明细').toBe(true);

  // B12: 项目文件夹名常规字重 400、14px、高对比主墨色（常规区 + 置顶区）
  const checkProjectWeight = async (scopeLabel) => {
    const res = await page.evaluate(() => {
      const cvs = document.createElement('canvas');
      cvs.width = 1; cvs.height = 1;
      const ctx = cvs.getContext('2d', { willReadFrequently: true });
      const norm = (c) => {
        ctx.clearRect(0, 0, 1, 1); ctx.fillStyle = '#000'; ctx.fillStyle = c; ctx.fillRect(0, 0, 1, 1);
        const d = ctx.getImageData(0, 0, 1, 1).data;
        return `rgba(${d[0]}, ${d[1]}, ${d[2]}, ${(d[3] / 255).toFixed(4)})`;
      };
      const inkRef = norm(getComputedStyle(document.documentElement).getPropertyValue('--color-ink').trim() || getComputedStyle(document.body).color);
      const rows = [...document.querySelectorAll('[data-cgui="project-row"]')];
      return {
        inkRef,
        items: rows.map((row) => {
          const title = [...row.querySelectorAll('span, div')].find((el) => el.children.length === 0 && /r325b-ws-/.test(el.textContent || '')) || row;
          const cs = getComputedStyle(title);
          return {
            name: (title.textContent || '').trim(),
            fw: String(cs.fontWeight),
            fs: parseFloat(cs.fontSize),
            color: norm(cs.color),
          };
        }),
      };
    });
    expect(res.items.length, `${scopeLabel} 应至少显示 1 个工作区项目行`).toBeGreaterThanOrEqual(1);
    for (const item of res.items) {
      expect(item.fw, `${scopeLabel} 项目名「${item.name}」计算 fontWeight 应为 400，实测 ${item.fw}`).toBe('400');
      expect(item.fs, `${scopeLabel} 项目名「${item.name}」字号应为 14px，实测 ${item.fs}`).toBe(14);
      expect(toHex(parseRgba(item.color)), `${scopeLabel} 项目名「${item.name}」应使用主墨色`).toBe(toHex(parseRgba(res.inkRef)));
    }
  };
  await checkProjectWeight('常规区');

  // 若存在置顶项目按钮，置顶一个项目后复核置顶区字重同样为 400
  const betaRow = page.locator('[data-cgui="project-row"]').filter({ hasText: 'r325b-ws-beta' }).first();
  await betaRow.hover();
  const pinBtn = betaRow.getByRole('button', { name: /置顶/ }).first();
  if (await pinBtn.isVisible().catch(() => false)) {
    await pinBtn.click();
    await page.waitForTimeout(150);
    await checkProjectWeight('含置顶区');
    // 取消置顶还原
    const unpinRow = page.locator('[data-cgui="project-row"]').filter({ hasText: 'r325b-ws-beta' }).first();
    await unpinRow.hover();
    const unpinBtn = unpinRow.getByRole('button', { name: /取消置顶|置顶/ }).first();
    if (await unpinBtn.isVisible().catch(() => false)) await unpinBtn.click();
  }
});

test('T09 [B17] AI 皮肤提示词包含 sidebar-new-chat 与 sidebar-header 双通顶锚点及新建对话按钮对比度规范', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await openHome(page, { cleanStorage: true });

  const skinSection = await ensureDevSkinsEnabled(page);
  await skinSection.getByRole('button', { name: /导入|生成/ }).first().click();
  const dialog = page.locator('[data-cgui-skin-dialog]');
  await expect(dialog, '皮肤导入与 AI 提示词对话框应可见').toBeVisible({ timeout: 8_000 });

  await dialog.getByRole('button', { name: /提示词/ }).first().click();
  const promptPre = dialog.locator('pre').first();
  await expect(promptPre, 'AI 皮肤提示词预览应可见').toBeVisible({ timeout: 5_000 });
  const text = await promptPre.innerText();

  expect(text, '皮肤提示词必须包含 [data-cgui="sidebar-new-chat"] 锚点').toContain('sidebar-new-chat');
  expect(text, '皮肤提示词必须包含 [data-cgui="sidebar-header"] 双通顶锚点').toContain('sidebar-header');
  expect(text, '皮肤提示词应明确新建对话按钮成对设置背景、文字与边框色').toMatch(/新建对话[\s\S]{0,160}(背景|文字|边框)|(背景[\s\S]{0,80}文字[\s\S]{0,80}边框)[\s\S]{0,160}sidebar-new-chat/);
  expect(text, '皮肤提示词应明确对比度 >= 4.5:1 要求').toMatch(/4\.5\s*:\s*1|4\.5/);
});

test('T10 [B15] 全域非代码文本随外观字体实时切换，代码块/版本号/token 保持等宽字体', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await openMainSession(page, { cleanStorage: true });

  // 采样函数：分别读取多处非代码元素与等宽元素计算 fontFamily
  const sampleSessionFonts = async () => page.evaluate(() => {
    const ff = (el) => (el ? getComputedStyle(el).fontFamily : null);
    const code = document.querySelector('pre code');
    const verBtn = document.querySelector('[data-testid="version-update-btn"]');
    const usageNum = document.querySelector('[data-cgui="usage-line"]');
    // 输入框上方功能药丸文字（如会话监控按钮或模型选择钮）
    const pill = document.querySelector('[data-testid="session-monitor-toggle"]')
      || document.querySelector('[data-cgui="composer"] button');
    // 侧栏 Worktree 中文徽标（如有）
    const wtBadge = [...document.querySelectorAll('[data-cgui="sidebar"] span, [data-cgui="sidebar"] div')]
      .find((el) => el.children.length === 0 && /工作树|worktree|分支/i.test((el.textContent || '').trim()));
    return {
      pill: ff(pill),
      wtBadge: ff(wtBadge),
      code: ff(code),
      verBtn: ff(verBtn),
      usage: ff(usageNum),
    };
  });

  // 1) 在默认字体下采集首页工作区选择器与下拉项、双分屏窗格头、会话内药丸与代码字体
  const beforeSess = await sampleSessionFonts();
  await selectSplitCount(page, 2);
  const beforeSplitTitle = await page.evaluate(() => {
    const paneHead = document.querySelector('[data-testid="pane"]')?.firstElementChild;
    return paneHead ? getComputedStyle(paneHead).fontFamily : null;
  });
  await selectSplitCount(page, 1);

  await page.locator('[data-testid="sidebar-new-session"]').first().click();
  const wsTrigger = page.locator('[data-testid="topbar-workspace-trigger"]').first();
  await expect(wsTrigger).toBeVisible({ timeout: 8_000 });
  const beforeWsTrigger = await wsTrigger.evaluate((e) => getComputedStyle(e).fontFamily);
  await wsTrigger.click();
  const beforeWsOpt = await page.locator('[role="listbox"] [role="option"]').first().evaluate((e) => getComputedStyle(e).fontFamily);
  await page.keyboard.press('Escape');

  // 2) 在「外观 → 字体」中选择一个与当前字体明显不同的外观字体家族（例如衬线/思源宋体/霞鹜文楷/非默认按钮）
  const pop = await openAppearancePopover(page, '字体');
  const fontCandidates = await pop.evaluate((root) => {
    const sizeLabels = new Set(['小', '标准', '大', '特大']);
    return [...root.querySelectorAll('button')]
      .filter((b) => {
        const t = (b.innerText || '').trim();
        return t && !sizeLabels.has(t) && !/配色|字体|界面|皮肤|恢复|重置/.test(t);
      })
      .map((b, idx) => ({
        idx,
        text: (b.innerText || '').trim(),
        pressed: b.getAttribute('aria-pressed') === 'true',
      }));
  });
  const targetFont = fontCandidates.find((c) => !c.pressed && /衬线|宋体|楷|Noto|Serif|PingFang|Inter|圆体|霞鹜|方正|思源|雅黑|系统/i.test(c.text))
    || fontCandidates.find((c) => !c.pressed);
  expect(targetFont, `外观→字体区应提供可切换的外观字体选项，当前按钮：${JSON.stringify(fontCandidates)}`).toBeTruthy();
  await pop.getByRole('button', { name: targetFont.text, exact: false }).first().click();
  await page.waitForTimeout(150);
  await closeAppearancePopover(page);

  // 3) 校验首页工作区选择器与下拉项字体实时跟随变化
  const afterWsTrigger = await wsTrigger.evaluate((e) => getComputedStyle(e).fontFamily);
  await wsTrigger.click();
  const afterWsOpt = await page.locator('[role="listbox"] [role="option"]').first().evaluate((e) => getComputedStyle(e).fontFamily);
  await page.keyboard.press('Escape');

  expect(afterWsTrigger, `切换字体为「${targetFont.text}」后顶栏工作区选择器 fontFamily 应实时变化`).not.toBe(beforeWsTrigger);
  expect(afterWsOpt, `切换字体后下拉工作区列表项 fontFamily 应实时变化`).not.toBe(beforeWsOpt);

  // 4) 切回主会话与双分屏，校验非代码区域跟随变化且代码/版本号保持等宽
  await page.locator('[data-cgui="session-row"]').filter({ hasText: 'R325B_MAIN_SESSION' }).first().click();
  await expect(page.locator('pre code').first()).toBeVisible({ timeout: 10_000 });
  const afterSess = await sampleSessionFonts();

  await selectSplitCount(page, 2);
  const afterSplitTitle = await page.evaluate(() => {
    const paneHead = document.querySelector('[data-testid="pane"]')?.firstElementChild;
    return paneHead ? getComputedStyle(paneHead).fontFamily : null;
  });
  await selectSplitCount(page, 1);

  expect(afterSplitTitle, '切换字体后多分屏窗格头标题 fontFamily 应实时变化').not.toBe(beforeSplitTitle);
  expect(afterSess.pill, '切换字体后输入框上方功能药丸文字 fontFamily 应实时变化').not.toBe(beforeSess.pill);
  if (beforeSess.wtBadge && afterSess.wtBadge) {
    expect(afterSess.wtBadge, '切换字体后侧栏 Worktree 中文徽标 fontFamily 应实时变化').not.toBe(beforeSess.wtBadge);
  }

  // 等宽豁免区保持等宽字体
  const monoRe = /mono|jetbrains|menlo|consolas|courier|fira code|sf mono/i;
  expect(afterSess.code, `代码块必须保持等宽字体，实测 ${afterSess.code}`).toMatch(monoRe);
  if (afterSess.verBtn) {
    expect(afterSess.verBtn, `版本号按钮应保持等宽字体，实测 ${afterSess.verBtn}`).toMatch(monoRe);
  }
});
