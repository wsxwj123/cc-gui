// r324b-ui-html-parity 黑盒验收测试（T01–T05）
// 验证真实页面与 HTML 视觉稿 1:1 质感复刻、全站字体随外观联动与「主题」改名「外观」
import { test as base, expect } from '@playwright/test';

const test = base.extend({
  page: async ({ page }, use) => {
    const errors = [];
    page.on('pageerror', (e) => errors.push(String((e && e.message) || e)));
    await use(page);
    expect(errors, '页面出现未捕获异常 (pageerror)').toEqual([]);
  },
});

function parseRgba(str) {
  if (!str || typeof str !== 'string') return { r: 0, g: 0, b: 0, a: 0 };
  const m = str.match(/rgba?\(\s*([0-9.]+)\s*,\s*([0-9.]+)\s*,\s*([0-9.]+)(?:\s*,\s*([0-9.]+))?\s*\)/i);
  if (m) return { r: Number(m[1]), g: Number(m[2]), b: Number(m[3]), a: m[4] === undefined ? 1 : Number(m[4]) };
  const s = str.match(/color\(\s*srgb\s+([0-9.]+)\s+([0-9.]+)\s+([0-9.]+)(?:\s*\/\s*([0-9.]+))?\s*\)/i);
  if (s) return { r: Number(s[1]) * 255, g: Number(s[2]) * 255, b: Number(s[3]) * 255, a: s[4] === undefined ? 1 : Number(s[4]) };
  return { r: 0, g: 0, b: 0, a: 0 };
}

function toHex({ r, g, b }) {
  const h = (n) => Math.round(Math.max(0, Math.min(255, n))).toString(16).padStart(2, '0').toUpperCase();
  return `#${h(r)}${h(g)}${h(b)}`;
}

function relLum(c) {
  const ch = (v) => {
    const x = Math.max(0, Math.min(1, v / 255));
    return x <= 0.03928 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * ch(c.r) + 0.7152 * ch(c.g) + 0.722 * ch(c.b);
}

function contrastRatio(c1, c2) {
  const l1 = relLum(c1);
  const l2 = relLum(c2);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function expectThinSolidBorder(info, label) {
  const width = parseFloat(info.borderTopWidth);
  const zoom = Number.isFinite(info.zoom) && info.zoom > 0 ? info.zoom : 1;
  expect(info.borderTopStyle, `${label}应具备可见实线边框 (solid)，实测 ${info.borderTopStyle}`).toBe('solid');
  expect(width, `${label}应有 1px 细腻边框 (>=0.75px)，实测 width=${info.borderTopWidth}, zoom=${zoom}`).toBeGreaterThanOrEqual(0.75);
  expect(width, `${label}应有 1px 细腻边框 (<=1.25px)，实测 width=${info.borderTopWidth}, zoom=${zoom}`).toBeLessThanOrEqual(1.25);
  expect(Math.round(width * zoom), `${label}按根缩放倍率折算后应为 1px 物理像素边框，实测 width=${info.borderTopWidth}, zoom=${zoom}`).toBe(1);
}

async function stubUpdateEndpoints(page) {
  for (const api of ['**/api/version-check', '**/api/claude-version-check']) {
    await page.route(api, (r) => r.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ hasUpdate: false, localBuild: true }),
    }));
  }
}

async function dismissOverlays(page) {
  for (let round = 0; round < 3; round += 1) {
    let clicked = false;
    for (const label of ['已知晓', '关闭指引', '跳过', '稍后', '知道了']) {
      const btn = page.getByRole('button', { name: label, exact: true }).first();
      if (await btn.isVisible().catch(() => false)) {
        await btn.click().catch(() => {});
        await page.waitForTimeout(100);
        clicked = true;
      }
    }
    if (!clicked) break;
  }
}

async function openHome(page, { clearPrefs = false } = {}) {
  await stubUpdateEndpoints(page);
  await page.addInitScript(({ doClear }) => {
    try {
      localStorage.setItem('cgui-tour-seen', '1');
      localStorage.setItem('cgui-env-dismissed', '1');
      if (doClear) {
        localStorage.removeItem('cgui-pinned-panels');
        localStorage.removeItem('cgui-reading-font');
        localStorage.removeItem('cgui-theme');
        localStorage.removeItem('cgui-theme-family');
        localStorage.removeItem('cgui-theme-preset');
      }
    } catch { /* ignore */ }
  }, { doClear: clearPrefs });

  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await expect(page.locator('[data-cgui="panel-dock"]').first()).toBeVisible({ timeout: 20_000 });
  await dismissOverlays(page);
}

async function expandFirstProject(page) {
  const projRow = page.locator('[data-cgui="project-row"]').first();
  await expect(projRow).toBeVisible({ timeout: 15_000 });
  if ((await projRow.getAttribute('aria-expanded')) !== 'true') {
    await projRow.click();
  }
}

async function openPrimaryDemoSession(page, opts = {}) {
  await openHome(page, opts);
  await expandFirstProject(page);
  const sessBtn = page.locator('[data-cgui="session-row"]', { hasText: 'R324B 主演示会话' }).first();
  await expect(sessBtn, '侧栏应显示 R324B 主演示会话').toBeVisible({ timeout: 15_000 });
  await sessBtn.click();
  await expect(page.locator('.markdown-content').first(), '会话助手正文应可见').toBeVisible({ timeout: 15_000 });
  await dismissOverlays(page);
  return sessBtn;
}

async function openAppearancePopover(page, tabName) {
  const pop = page.locator('[role="tablist"]', { hasText: '配色' }).locator('..');
  if (!(await pop.isVisible().catch(() => false))) {
    await page.locator('[data-cgui="theme-btn"]').first().click();
    await expect(pop, '外观弹层应可见').toBeVisible({ timeout: 8_000 });
  }
  if (tabName) {
    await pop.getByRole('tab', { name: tabName, exact: true }).click();
    await page.waitForTimeout(120);
  }
  return pop;
}

async function switchTheme(page, modeLabel, familyLabel) {
  const pop = await openAppearancePopover(page, '配色');
  await pop.getByRole('button', { name: modeLabel, exact: true }).click();
  await page.waitForTimeout(80);
  if (familyLabel) {
    await pop.getByRole('button', { name: familyLabel, exact: true }).click();
    await page.waitForTimeout(100);
  }
  await page.locator('[data-cgui="theme-btn"]').first().click();
  await page.waitForTimeout(100);
}

async function normalizeColor(page, cssColor) {
  return page.evaluate((c) => {
    const cvs = document.createElement('canvas');
    cvs.width = 1; cvs.height = 1;
    const ctx = cvs.getContext('2d', { willReadFrequently: true });
    ctx.clearRect(0, 0, 1, 1);
    ctx.fillStyle = '#000';
    ctx.fillStyle = c;
    ctx.fillRect(0, 0, 1, 1);
    const d = ctx.getImageData(0, 0, 1, 1).data;
    return `rgba(${d[0]}, ${d[1]}, ${d[2]}, ${(d[3] / 255).toFixed(4)})`;
  }, cssColor);
}

test('T01 [新行为] 默认浅色侧栏加深至 #F3F3F6，快捷面板默认常驻「文件/工具/技能/插件」且激活态为纯白轻浮卡（非实心纯黑/纯白大块）', async ({ page }) => {
  await openHome(page, { clearPrefs: true });
  await switchTheme(page, '浅色', '默认');

  // 1) 侧栏底色加深至 #F3F3F6，与 #FAFAFB 主画布拉开明度台阶
  const bg = await page.evaluate(() => {
    const sidebar = document.querySelector('[data-cgui="sidebar"]');
    return {
      sidebarBg: sidebar ? getComputedStyle(sidebar).backgroundColor : '',
      bodyBg: getComputedStyle(document.body).backgroundColor,
    };
  });
  expect(toHex(parseRgba(await normalizeColor(page, bg.bodyBg))), '默认浅色主画布应为 #FAFAFB').toBe('#FAFAFB');
  expect(toHex(parseRgba(await normalizeColor(page, bg.sidebarBg))), `默认浅色侧栏底色应为 #F3F3F6，实测：${bg.sidebarBg}`).toBe('#F3F3F6');

  // 2) 全新用户默认常驻 4 个快捷面板按钮为「文件、工具、技能、插件」
  const tileLabels = await page.locator('[data-cgui="panel-dock"] .cgui-quick-panels-grid button').allTextContents();
  const cleaned = tileLabels.map((t) => t.trim()).filter(Boolean);
  expect(cleaned.slice(0, 4), `默认常驻 4 项应为 文件/工具/技能/插件，实测：${JSON.stringify(cleaned)}`).toEqual(['文件', '工具', '技能', '插件']);

  // 3) 浅色点击「文件」进入激活态：纯白轻浮卡片（非实心纯黑大块），深墨文字对比度 >= 4.5:1
  const filesTile = page.locator('[data-cgui="panel-dock"] .cgui-quick-panels-grid button', { hasText: '文件' }).first();
  await filesTile.click();
  await page.waitForTimeout(180);

  const lightActive = await filesTile.evaluate((el) => {
    const cs = getComputedStyle(el);
    return {
      bg: cs.backgroundColor,
      color: cs.color,
      borderTopStyle: cs.borderTopStyle,
      borderTopWidth: cs.borderTopWidth,
      borderTopColor: cs.borderTopColor,
      zoom: parseFloat(getComputedStyle(document.documentElement).zoom) || 1,
      boxShadow: cs.boxShadow,
    };
  });
  const lightBg = parseRgba(await normalizeColor(page, lightActive.bg));
  const lightFg = parseRgba(await normalizeColor(page, lightActive.color));
  expect(relLum(lightBg), `浅色快捷面板选中态应为纯白轻浮卡而非深黑大块，实测 bg=${lightActive.bg}`).toBeGreaterThan(0.92);
  expect(relLum(lightFg), `浅色快捷面板选中态文字应为深墨色，实测 color=${lightActive.color}`).toBeLessThan(0.15);
  expect(contrastRatio(lightFg, lightBg), '浅色快捷面板选中态对比度应 >= 4.5').toBeGreaterThanOrEqual(4.5);
  expectThinSolidBorder(lightActive, '快捷面板选中态');

  // 4) 深色模式下激活态应为抬升深灰卡片（非刺眼纯白大块），亮色文字对比度 >= 4.5:1
  await switchTheme(page, '深色', '默认');
  await page.waitForTimeout(180);
  const darkActive = await filesTile.evaluate((el) => {
    const cs = getComputedStyle(el);
    return { bg: cs.backgroundColor, color: cs.color };
  });
  const darkBg = parseRgba(await normalizeColor(page, darkActive.bg));
  const darkFg = parseRgba(await normalizeColor(page, darkActive.color));
  expect(relLum(darkBg), `深色快捷面板选中态应为柔和抬升深灰卡而非刺眼纯白大块，实测 bg=${darkActive.bg}`).toBeLessThan(0.08);
  expect(relLum(darkFg), `深色快捷面板选中态文字应为浅色，实测 color=${darkActive.color}`).toBeGreaterThan(0.6);
  expect(contrastRatio(darkFg, darkBg), '深色快捷面板选中态对比度应 >= 4.5').toBeGreaterThanOrEqual(4.5);
});

test('T02 [新行为] 选中会话行 1:1 复刻纯白卡片、细腻边框、标题加粗主墨色与右侧暖陶品牌橙点', async ({ page }) => {
  const activeRow = await openPrimaryDemoSession(page, { clearPrefs: true });
  await switchTheme(page, '浅色', '默认');
  await page.waitForTimeout(150);

  const inactiveRow = page.locator('[data-cgui="session-row"]', { hasText: 'R324B 对比未选会话' }).first();
  await expect(inactiveRow).toBeVisible();

  const inspectRow = async (loc) => loc.evaluate((el) => {
    const cs = getComputedStyle(el);
    const titleSpan = [...el.querySelectorAll('span')].find((s) => /R324B/.test(s.textContent || ''));
    const tcs = titleSpan ? getComputedStyle(titleSpan) : cs;
    const dot = el.querySelector('[data-cgui="session-active-dot"]');
    const dotCs = dot ? getComputedStyle(dot) : null;
    const dotRect = dot ? dot.getBoundingClientRect() : null;
    return {
      bg: cs.backgroundColor,
      borderTopStyle: cs.borderTopStyle,
      borderTopWidth: cs.borderTopWidth,
      borderTopColor: cs.borderTopColor,
      zoom: parseFloat(getComputedStyle(document.documentElement).zoom) || 1,
      boxShadow: cs.boxShadow,
      fontWeight: Number(tcs.fontWeight) || 400,
      titleColor: tcs.color,
      hasDot: !!dot,
      dotBg: dotCs ? dotCs.backgroundColor : '',
      dotW: dotRect ? dotRect.width : 0,
      dotH: dotRect ? dotRect.height : 0,
      dotRadius: dotCs ? dotCs.borderRadius : '',
    };
  });

  const activeInfo = await inspectRow(activeRow);
  const inactiveInfo = await inspectRow(inactiveRow);

  const activeBg = parseRgba(await normalizeColor(page, activeInfo.bg));
  const activeFg = parseRgba(await normalizeColor(page, activeInfo.titleColor));
  expect(toHex(activeBg), `选中会话行应为纯白抬升卡 #FFFFFF，实测 ${activeInfo.bg}`).toBe('#FFFFFF');
  expectThinSolidBorder(activeInfo, '选中会话行');
  expect(activeInfo.fontWeight, `选中会话标题应加粗 (>=500)，实测 ${activeInfo.fontWeight}`).toBeGreaterThanOrEqual(500);
  expect(relLum(activeFg), `选中会话标题应为深墨主色，实测 ${activeInfo.titleColor}`).toBeLessThan(0.05);
  expect(activeInfo.hasDot, '选中会话行右侧应呈现品牌橙点标记').toBe(true);
  expect(activeInfo.dotW, '选中品牌圆点直径应在 4–10px 之间').toBeGreaterThanOrEqual(4);
  expect(activeInfo.dotW, '选中品牌圆点直径应在 4–10px 之间').toBeLessThanOrEqual(10);
  const dotColor = parseRgba(await normalizeColor(page, activeInfo.dotBg));
  expect(dotColor.r, `品牌圆点应偏暖陶橙色系，实测 ${activeInfo.dotBg}`).toBeGreaterThan(dotColor.b + 40);

  expect(inactiveInfo.hasDot, '未选中会话行不应显示选中品牌圆点').toBe(false);
});

test('T03 [新行为] 桌面首页与聊天发送按钮为圆角矩形带「发送」文字与图标（移动端自动折文字），用户气泡与输入区呈纯白轻浮卡', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await openHome(page, { clearPrefs: true });
  await switchTheme(page, '浅色', '默认');

  // 1) 桌面首页发送按钮
  const homeSend = page.locator('[data-testid="home-send"]').first();
  await expect(homeSend).toBeVisible();
  const homeBtnInfo = await homeSend.evaluate((el) => {
    const cs = getComputedStyle(el);
    const rect = el.getBoundingClientRect();
    return {
      text: el.innerText.trim(),
      width: rect.width,
      height: rect.height,
      radius: parseFloat(cs.borderTopLeftRadius),
      hasSvg: !!el.querySelector('svg'),
    };
  });
  expect(homeBtnInfo.text, `桌面首页发送按钮应显示「发送」文字，实测：「${homeBtnInfo.text}」`).toContain('发送');
  expect(homeBtnInfo.hasSvg, '发送按钮应含纸飞机图标').toBe(true);
  expect(homeBtnInfo.width, `桌面带文字发送按钮宽度应 >= 60px，实测 ${homeBtnInfo.width}`).toBeGreaterThanOrEqual(60);
  expect(homeBtnInfo.radius, `发送按钮应为圆角矩形 (<=10px) 而非圆球，实测 ${homeBtnInfo.radius}`).toBeLessThanOrEqual(10);

  // 2) 进入演示会话，验证聊天发送按钮 + 用户气泡 + 输入区质感
  await expandFirstProject(page);
  await page.locator('[data-cgui="session-row"]', { hasText: 'R324B 主演示会话' }).first().click();
  await expect(page.locator('.markdown-content').first()).toBeVisible({ timeout: 15_000 });

  const chatSend = page.locator('[data-cgui="send-btn"]').first();
  await expect(chatSend).toBeVisible();
  const chatBtnInfo = await chatSend.evaluate((el) => {
    const cs = getComputedStyle(el);
    const rect = el.getBoundingClientRect();
    return {
      text: el.innerText.trim(),
      width: rect.width,
      radius: parseFloat(cs.borderTopLeftRadius),
      hasSvg: !!el.querySelector('svg'),
    };
  });
  expect(chatBtnInfo.text, `桌面聊天发送按钮应显示「发送」文字，实测：「${chatBtnInfo.text}」`).toContain('发送');
  expect(chatBtnInfo.hasSvg, '聊天发送按钮应含图标').toBe(true);
  expect(chatBtnInfo.width, `桌面聊天发送按钮宽度应 >= 60px，实测 ${chatBtnInfo.width}`).toBeGreaterThanOrEqual(60);
  expect(chatBtnInfo.radius, `聊天发送按钮应为圆角矩形 (<=10px)，实测 ${chatBtnInfo.radius}`).toBeLessThanOrEqual(10);

  const bubbleInfo = await page.locator('.chat-user-bubble').first().evaluate((el) => {
    const cs = getComputedStyle(el);
    return {
      bg: cs.backgroundColor,
      tl: parseFloat(cs.borderTopLeftRadius),
      tr: parseFloat(cs.borderTopRightRadius),
      br: parseFloat(cs.borderBottomRightRadius),
      bl: parseFloat(cs.borderBottomLeftRadius),
    };
  });
  expect(toHex(parseRgba(await normalizeColor(page, bubbleInfo.bg))), `用户气泡浅色默认应为纯白抬升卡 #FFFFFF，实测 ${bubbleInfo.bg}`).toBe('#FFFFFF');
  expect(bubbleInfo.tl, '用户气泡左上圆角应 >= 10px').toBeGreaterThanOrEqual(10);
  expect(bubbleInfo.br, `用户气泡右下角应为精致小角 (<= 6px)，实测 ${bubbleInfo.br}`).toBeLessThanOrEqual(6);

  // 3) 移动端 390×844 下发送按钮文字自动折叠为紧凑图标钮，零溢出不挤压
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(180);
  const mobileBtnInfo = await chatSend.evaluate((el) => {
    const rect = el.getBoundingClientRect();
    const label = el.querySelector('.cgui-action-label');
    return {
      width: rect.width,
      labelHidden: label ? getComputedStyle(label).display === 'none' : true,
      overflowRight: rect.right > window.innerWidth + 1,
    };
  });
  expect(mobileBtnInfo.labelHidden, '移动端发送按钮文字应自动折叠隐藏').toBe(true);
  expect(mobileBtnInfo.width, `移动端发送按钮应收敛为紧凑宽度 (<= 44px)，实测 ${mobileBtnInfo.width}`).toBeLessThanOrEqual(44);
  expect(mobileBtnInfo.overflowRight, '移动端发送按钮不得超出屏幕右缘').toBe(false);
});

test('T04 [新行为] 顶栏「主题」更名为「外观」，切换字体后首页/侧栏/会话列表/顶栏与聊天正文全站联动变化且代码块保持等宽', async ({ page }) => {
  await openHome(page, { clearPrefs: true });
  await expandFirstProject(page);

  // 1) 顶栏按钮显示「外观」而非「主题」
  const themeBtn = page.locator('[data-cgui="theme-btn"]').first();
  await expect(themeBtn).toBeVisible();
  const btnText = (await themeBtn.innerText()).trim();
  expect(btnText, `顶栏外观按钮文案应为「外观」，实测：「${btnText}」`).toContain('外观');
  expect(btnText, '顶栏按钮不应再显示旧文案「主题」').not.toContain('主题');

  // 2) 打开外观 → 字体页，确认标签不再局限为「对话正文字体」，并选择「衬线 (Newsreader)」
  const pop = await openAppearancePopover(page, '字体');
  const popText = await pop.innerText();
  expect(popText, '字体设置标签不应再局限于「对话正文字体」').not.toContain('对话正文字体');
  await pop.getByRole('button', { name: /Newsreader/i }).first().click();
  await page.waitForTimeout(160);
  await themeBtn.click();
  await page.waitForTimeout(100);

  // 3) 校验首页与固定 UI（首页标题、首页输入框、快捷面板、会话列表、顶栏按钮）全部同步切换为 Newsreader
  const homeFonts = await page.evaluate(() => {
    const pickFont = (sel) => {
      const el = document.querySelector(sel);
      return el ? getComputedStyle(el).fontFamily : '';
    };
    return {
      fontUiVar: getComputedStyle(document.documentElement).getPropertyValue('--font-ui').trim(),
      fontReadingVar: getComputedStyle(document.documentElement).getPropertyValue('--font-reading').trim(),
      homeGreeting: pickFont('[data-cgui="home-greeting"]'),
      homeInput: pickFont('[data-cgui="home-input"]'),
      quickTile: pickFont('[data-cgui="panel-dock"] .cgui-quick-panels-grid button'),
      sessionRow: pickFont('[data-cgui="session-row"] span'),
      topbarBtn: pickFont('[data-cgui="theme-btn"]'),
    };
  });
  for (const [key, val] of Object.entries(homeFonts)) {
    expect(val.toLowerCase(), `切至 Newsreader 后 ${key} 应同步切换为 Newsreader，实测：${val}`).toContain('newsreader');
  }

  // 4) 进入会话，验证聊天正文/用户气泡/聊天输入框跟随 Newsreader，但代码块严格保持等宽
  await page.locator('[data-cgui="session-row"]', { hasText: 'R324B 主演示会话' }).first().click();
  await expect(page.locator('.markdown-content pre code').first()).toBeVisible({ timeout: 15_000 });
  const chatFonts = await page.evaluate(() => {
    const pickFont = (sel) => {
      const el = document.querySelector(sel);
      return el ? getComputedStyle(el).fontFamily : '';
    };
    return {
      prose: pickFont('.markdown-content p'),
      userBubble: pickFont('.chat-user-bubble'),
      chatInput: pickFont('.chat-composer textarea'),
      codeBlock: pickFont('.markdown-content pre code'),
    };
  });
  expect(chatFonts.prose.toLowerCase(), `助手正文应跟随 Newsreader，实测：${chatFonts.prose}`).toContain('newsreader');
  expect(chatFonts.userBubble.toLowerCase(), `用户气泡应跟随 Newsreader，实测：${chatFonts.userBubble}`).toContain('newsreader');
  expect(chatFonts.chatInput.toLowerCase(), `聊天输入框应跟随 Newsreader，实测：${chatFonts.chatInput}`).toContain('newsreader');
  expect(chatFonts.codeBlock.toLowerCase(), `代码块必须保持等宽字体而非 Newsreader，实测：${chatFonts.codeBlock}`).toMatch(/jetbrains mono|monospace/);
  expect(chatFonts.codeBlock.toLowerCase(), '代码块不得混入 Newsreader').not.toContain('newsreader');

  // 5) 切回默认无衬线 (DM Sans)，全站同步恢复 DM Sans
  const pop2 = await openAppearancePopover(page, '字体');
  await pop2.getByRole('button', { name: /DM Sans/i }).first().click();
  await page.waitForTimeout(140);
  const backUi = await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--font-ui').trim());
  expect(backUi.toLowerCase(), `切回默认无衬线后 --font-ui 应恢复 DM Sans，实测：${backUi}`).toContain('dm sans');
});

test('T05 [相邻回归] 经典玻璃主题保留专属胶囊圆角与磨砂风格，深浅与命名主题切换零报错', async ({ page }) => {
  await openPrimaryDemoSession(page, { clearPrefs: true });
  await switchTheme(page, '浅色', '玻璃拟态(经典)');
  await page.waitForTimeout(150);

  const glassComposerRadius = await page.locator('.chat-composer').first().evaluate((el) => parseFloat(getComputedStyle(el).borderTopLeftRadius));
  expect(glassComposerRadius, `经典玻璃桌面输入区应保留胶囊大圆角 (>= 20px)，实测 ${glassComposerRadius}`).toBeGreaterThanOrEqual(20);

  await switchTheme(page, '深色', '玻璃拟态(经典)');
  await switchTheme(page, '浅色', '默认');
  await switchTheme(page, '深色', '默认');
  await expect(page.locator('.markdown-content').first()).toBeVisible();
});
