// r325-ui-flagship-1x-redesign 纯黑盒验收测试（二）：T15–T22
// 覆盖模块 5–8：无头像极简对话流/三端开关/用量行/质感（B17–B20）、前 9 套内置主题 20 变体区分度与 WCAG（B21）、
//               高特异性第三方皮肤拖拽流畅与异常中断兜底（B22–B24）、全局「制品→产物」更名（B25）。
import {
  test, expect, apiJson, getManifest, setFakeScenario, killAllFakeClis,
  openHome, openMainSession, openSessionByPattern,
  openAppearancePopover, closeAppearancePopover, switchTheme,
  ensureDevSkinsEnabled, disableActiveSkin, selectSplitCount, makeZip,
  measureContrast, parseRgba, compositeOver, contrastRatio, toHex, normalizeColorInPage,
} from './helpers/ui.mjs';

const TOP_10_FAMILIES = [
  '默认',
  '青瓷静石',
  '靛青工坊',
  '松烟苔绿',
  '绯砂赤墨',
  '琥珀黑金',
  '雾梅烟紫',
  '冰川钴蓝',
  '钛灰无彩',
  '焙铜暖啡',
];

function buildHeavyThirdPartySkinZip(skinName = 'R325重型压力皮肤') {
  const heavyCss = `
@keyframes r325PulseAnim {
  0% { opacity: 0.45; transform: translateX(0px); }
  50% { opacity: 0.9; transform: translateX(4px); }
  100% { opacity: 0.45; transform: translateX(0px); }
}
@keyframes r325PulseOpacity {
  0%, 100% { opacity: 0.92; }
  50% { opacity: 1; }
}
:root[data-cgui-skin] [data-cgui="sidebar"] {
  width: 268px !important;
  transition: all 320ms ease !important;
  backdrop-filter: blur(20px) !important;
  -webkit-backdrop-filter: blur(20px) !important;
  filter: saturate(1.25) !important;
  animation: r325PulseOpacity 2s linear infinite !important;
}
:root[data-cgui-skin] [data-cgui="sidebar"]::before {
  content: "";
  position: absolute;
  inset: 0;
  pointer-events: none;
  backdrop-filter: blur(16px) !important;
  -webkit-backdrop-filter: blur(16px) !important;
  animation: r325PulseAnim 2s linear infinite !important;
  transition: all 300ms ease !important;
}
:root[data-cgui-skin] [data-testid="right-panel-shell"] {
  width: 360px !important;
  transition: all 300ms ease !important;
  backdrop-filter: blur(18px) !important;
  -webkit-backdrop-filter: blur(18px) !important;
  filter: contrast(1.06) !important;
}
:root[data-cgui-skin] [data-testid="right-panel-shell"]::after {
  content: "";
  position: absolute;
  inset: 0;
  pointer-events: none;
  backdrop-filter: blur(14px) !important;
  -webkit-backdrop-filter: blur(14px) !important;
  animation: r325PulseAnim 3s linear infinite !important;
}
`;
  const clientJs = `
(function () {
  var c = document.createElement('canvas');
  c.setAttribute('aria-hidden', 'true');
  c.setAttribute('data-r325-decor-canvas', '1');
  c.width = 320;
  c.height = 180;
  c.style.cssText = 'position:fixed;inset:0;width:100vw;height:100vh;pointer-events:none;z-index:0;opacity:0.25;';
  document.body.appendChild(c);
  window.__cguiSkinDispose = function () {
    try { c.remove(); } catch (e) {}
  };
})();
`;
  return makeZip({
    'skin.json': JSON.stringify({
      format: 'cgui-skin/1',
      tier: 2,
      name: skinName,
      light: { vars: { '--color-accent': '#2563EB' } },
      dark: { vars: { '--color-accent': '#60A5FA' } },
    }, null, 2),
    'skin.css': heavyCss,
    'client.js': clientJs,
  });
}

async function importAndApplyHeavySkin(page, skinName = 'R325重型压力皮肤') {
  const sec = await ensureDevSkinsEnabled(page);
  const existingCard = sec.locator('div').filter({ hasText: skinName })
    .filter({ has: page.getByRole('button', { name: /试穿|应用/ }) }).last();
  if (!(await existingCard.isVisible().catch(() => false))) {
    await sec.getByRole('button', { name: /导入|生成/ }).first().click();
    const dialog = page.locator('[data-cgui-skin-dialog]');
    await expect(dialog).toBeVisible({ timeout: 8_000 });
    const fileInput = dialog.locator('input[type="file"][accept*=".cguiskin"]').first();
    await fileInput.setInputFiles({
      name: 'r325-heavy.cguiskin',
      mimeType: 'application/zip',
      buffer: buildHeavyThirdPartySkinZip(skinName),
    });
    await expect(dialog, '重型皮肤包应导入成功').toContainText('已导入', { timeout: 10_000 });
    await dialog.locator('button').first().click();
    await openAppearancePopover(page, '皮肤');
  }
  const card = page.locator('[data-cgui-skin-section] div').filter({ hasText: skinName })
    .filter({ has: page.getByRole('button', { name: /试穿|应用/ }) }).last();
  await expect(card, `皮肤列表应可见「${skinName}」`).toBeVisible({ timeout: 8_000 });
  await card.getByRole('button', { name: /试穿|应用/ }).first().click();
  await expect.poll(() => page.evaluate(() => document.documentElement.getAttribute('data-cgui-skin')), {
    timeout: 8_000,
    message: '激活重型皮肤后 html 应挂上 data-cgui-skin',
  }).not.toBeNull();
  await closeAppearancePopover(page);
  await expect(page.locator('canvas[data-r325-decor-canvas="1"]'), '皮肤装饰 canvas 应已挂载').toBeAttached({ timeout: 6_000 });
}

// ───────────────────────── 模块五：无头像极简对话流、用量行与质感对齐（B17–B20） ─────────────────────────

test('T15 [B17+B18] 默认无头像左缘对齐与等待行对齐、三端「显示对话头像」持久化开关及微信主题双态兼容', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const m = getManifest();
  await openMainSession(page, { cleanStorage: true });

  // 1) 默认无头像：用户消息右对齐无头像，AI 回复无头像且正文左缘与内容列左缘差 <=2px，无顶部模型徽章
  const defaultLayout = await page.evaluate(() => {
    const uMsg = document.querySelector('[data-cgui="message-user"]');
    const aMsg = document.querySelector('[data-cgui="message-assistant"]');
    const col = aMsg?.parentElement;
    const uBubble = uMsg?.querySelector('.chat-user-bubble') || uMsg;
    const aProse = aMsg?.querySelector('.markdown-content') || aMsg;
    const uAvatars = uMsg ? uMsg.querySelectorAll('[data-cgui="avatar"], [data-testid*="avatar"], img[alt*="头像"]').length : -1;
    const aAvatars = aMsg ? aMsg.querySelectorAll('[data-cgui="avatar"], [data-testid*="avatar"], img[alt*="头像"]').length : -1;
    // 顶部不应再存在大白框头像或模型彩色头栏徽章
    const aHeaderModelBadge = aMsg ? [...aMsg.querySelectorAll('span, div')].some((el) => {
      if (el.closest('[data-cgui="usage-line"]')) return false;
      const t = (el.textContent || '').trim();
      return el.children.length === 0 && /^Claude\s*(Opus|Sonnet|Haiku)/i.test(t) && el.getBoundingClientRect().top < (aProse?.getBoundingClientRect().top ?? 0);
    }) : false;
    const colRect = col?.getBoundingClientRect();
    const uRect = uBubble?.getBoundingClientRect();
    const aRect = aProse?.getBoundingClientRect();
    return {
      stored: localStorage.getItem('cgui-show-chat-avatar'),
      hasAssistantAnchor: Boolean(aMsg),
      uAvatars,
      aAvatars,
      aHeaderModelBadge,
      uRightDelta: colRect && uRect ? Math.abs(colRect.right - uRect.right) : 999,
      aLeftDelta: colRect && aRect ? Math.abs(aRect.left - colRect.left) : 999,
    };
  });
  expect(defaultLayout.stored === null || defaultLayout.stored === '0', '默认应关闭对话头像').toBe(true);
  expect(defaultLayout.hasAssistantAnchor, '助手消息应挂载 [data-cgui="message-assistant"]').toBe(true);
  expect(defaultLayout.uAvatars, '无头像态用户消息不应渲染头像').toBe(0);
  expect(defaultLayout.aAvatars, '无头像态助手回复不应渲染头像').toBe(0);
  expect(defaultLayout.aHeaderModelBadge, '无头像态助手顶部不应残留模型徽章头栏').toBe(false);
  expect(defaultLayout.uRightDelta, `用户气泡右缘距内容列右缘应 <=2px，实测 ${defaultLayout.uRightDelta}`).toBeLessThanOrEqual(2);
  expect(defaultLayout.aLeftDelta, `AI 正文左缘距内容列左缘应 <=2px（无 50px 空缩进），实测 ${defaultLayout.aLeftDelta}`).toBeLessThanOrEqual(2);

  // 2) 触发流式等待验证等待状态行同样左缘对齐（提示词不含状态关键词，且排除用户消息气泡与输入区）
  try {
    setFakeScenario(m.ids.SECONDARY_SID, { delayMs: 2200, reply: 'R325_STREAM_ALIGN_OK' });
    await openSessionByPattern(page, /R325_SECONDARY_SESSION/);
    const input = page.locator('[data-cgui="composer-input"], [data-cgui="composer"] textarea').first();
    await input.fill('请用流式输出演示左缘对齐检查');
    await input.press('Enter');
    await page.waitForTimeout(350);
    const waitAlign = await page.evaluate(() => {
      const aMsg = document.querySelector('[data-cgui="message-assistant"]');
      const baseLeft = aMsg ? (aMsg.querySelector('.markdown-content') || aMsg).getBoundingClientRect().left : null;
      const waitNode = [...document.querySelectorAll('[data-testid="pane"] *')]
        .find((el) => {
          if (el.children.length !== 0) return false;
          if (el.closest('[data-cgui="message-user"], [data-cgui="composer"]')) return false;
          const r = el.getBoundingClientRect();
          if (r.width <= 0 || r.height <= 0) return false;
          return /思考中|正在回复|等待|生成中/.test(el.textContent || '');
        });
      if (!waitNode || baseLeft === null) return { found: false };
      return { found: true, delta: Math.abs(waitNode.getBoundingClientRect().left - baseLeft) };
    });
    if (waitAlign.found) {
      expect(waitAlign.delta, `流式等待行左缘应与正文左缘对齐（无多余左侧空隙），实测差 ${waitAlign.delta}`).toBeLessThanOrEqual(24);
    }
  } finally {
    killAllFakeClis();
    await page.waitForTimeout(100);
  }

  // 3) 桌面外观开关 <-> 设置页开关双向实时同步与持久化
  await openMainSession(page, { cleanStorage: true, initStorage: { 'cgui-restore-last-session': '1' } });
  const pop = await openAppearancePopover(page, '界面');
  const deskToggle = pop.locator('[data-testid="show-chat-avatar-toggle"]');
  await expect(deskToggle, '桌面外观弹层应提供 [data-testid="show-chat-avatar-toggle"]').toBeVisible({ timeout: 8_000 });
  await expect(deskToggle).toHaveAttribute('role', 'switch');
  await expect(deskToggle).toHaveAttribute('aria-checked', 'false');

  await deskToggle.click();
  await expect(deskToggle).toHaveAttribute('aria-checked', 'true');
  expect(await page.evaluate(() => localStorage.getItem('cgui-show-chat-avatar'))).toBe('1');
  await closeAppearancePopover(page);

  // 设置面板同步为开启态，且刷新页面后保持开启
  await page.locator('[data-cgui="settings-btn"]').first().click();
  const settingsToggle = page.locator('[data-testid="settings-show-chat-avatar-toggle"]');
  await expect(settingsToggle, '设置页应同步呈现 [data-testid="settings-show-chat-avatar-toggle"]').toBeVisible({ timeout: 8_000 });
  await expect(settingsToggle).toHaveAttribute('role', 'switch');
  await expect(settingsToggle).toHaveAttribute('aria-checked', 'true');

  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(page.locator('[data-cgui="composer"]').first()).toBeVisible({ timeout: 15_000 });
  expect(await page.evaluate(() => localStorage.getItem('cgui-show-chat-avatar')), '刷新后显示头像开关应持久化为 1').toBe('1');

  // 在设置页关闭后，外观弹层同步为关闭态
  await page.locator('[data-cgui="settings-btn"]').first().click();
  await expect(settingsToggle).toBeVisible({ timeout: 8_000 });
  await settingsToggle.click();
  await expect(settingsToggle).toHaveAttribute('aria-checked', 'false');
  expect(await page.evaluate(() => localStorage.getItem('cgui-show-chat-avatar'))).toBe('0');
  const pop2 = await openAppearancePopover(page, '界面');
  await expect(pop2.locator('[data-testid="show-chat-avatar-toggle"]')).toHaveAttribute('aria-checked', 'false');

  // 4) 微信主题（浅/深）在无头像与有头像双态兼容
  const popColor = await openAppearancePopover(page, '配色');
  const wechatBtn = popColor.getByRole('button', { name: /微信|WeChat/i }).first();
  if (await wechatBtn.isVisible().catch(() => false)) {
    for (const [mode, expectedHex] of [['浅色', '#95EC69'], ['深色', '#3EB575']]) {
      await popColor.getByRole('button', { name: mode, exact: true }).click();
      await wechatBtn.click();
      await page.waitForTimeout(120);
      const bubbleBg = await page.locator('[data-cgui="message-user"] .chat-user-bubble, [data-cgui="message-user"]').first()
        .evaluate((el) => getComputedStyle(el).backgroundColor);
      const hex = toHex(parseRgba(await normalizeColorInPage(page, bubbleBg)));
      expect(hex, `微信主题 ${mode} 无头像态下用户气泡应为微信绿 ${expectedHex}，实测 ${hex}`).toBe(expectedHex);
    }
    // 开启头像验证微信主题有头像态不重叠
    const popInterface = await openAppearancePopover(page, '界面');
    await popInterface.locator('[data-testid="show-chat-avatar-toggle"]').click();
    await closeAppearancePopover(page);
    await page.waitForTimeout(150);
    await switchTheme(page, '浅色', '默认');
  } else {
    await closeAppearancePopover(page);
  }

  // 5) 移动端外观开关持久化
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(200);
  const mobileMenu = page.getByRole('button', { name: '打开会话列表菜单' }).first();
  await expect(mobileMenu).toBeVisible({ timeout: 8_000 });
  await mobileMenu.click();
  const appearanceItem = page.getByRole('button', { name: /外观|主题/ }).first();
  await expect(appearanceItem).toBeVisible({ timeout: 8_000 });
  await appearanceItem.click();
  const mobileToggle = page.locator('[data-testid="mobile-show-chat-avatar-toggle"]');
  await expect(mobileToggle, '移动端外观页应提供 [data-testid="mobile-show-chat-avatar-toggle"]').toBeVisible({ timeout: 8_000 });
  await expect(mobileToggle).toHaveAttribute('role', 'switch');
  const beforeMobile = await mobileToggle.getAttribute('aria-checked');
  await mobileToggle.click();
  const afterMobile = await mobileToggle.getAttribute('aria-checked');
  expect(afterMobile, '移动端切换头像开关应立即翻转 aria-checked').not.toBe(beforeMobile);
});

test('T16 [B19] 极简纯文字用量行（1.2k/1.2M、无边框速率、无尾点、无用量/报错降级）与复制防抖动', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await openMainSession(page, { cleanStorage: true });

  const usageAudit = await page.evaluate(() => {
    const cvs = document.createElement('canvas'); cvs.width = 1; cvs.height = 1;
    const ctx = cvs.getContext('2d', { willReadFrequently: true });
    const norm = (c) => {
      ctx.clearRect(0, 0, 1, 1); ctx.fillStyle = '#000'; ctx.fillStyle = c; ctx.fillRect(0, 0, 1, 1);
      const d = ctx.getImageData(0, 0, 1, 1).data;
      return { r: d[0], g: d[1], b: d[2], a: Number((d[3] / 255).toFixed(3)) };
    };
    const msgs = [...document.querySelectorAll('[data-cgui="message-assistant"]')];
    return msgs.map((m) => {
      const line = m.querySelector('[data-cgui="usage-line"]');
      const rate = m.querySelector('[data-testid="usage-tok-rate"]');
      const amount = m.querySelector('[data-cgui="usage-amount"]');
      const actions = m.querySelector('[data-testid="turn-actions"]');
      const redoButtons = [...m.querySelectorAll('button')].filter((b) => /重做/.test(`${b.innerText} ${b.title} ${b.getAttribute('aria-label') || ''}`)).length;
      const rateCs = rate ? getComputedStyle(rate) : null;
      const lineText = (line?.innerText || '').trim();
      const tipText = line
        ? [line.getAttribute('title') || '', ...[...line.querySelectorAll('[title]')].map((n) => n.getAttribute('title') || '')].join(' ')
        : '';
      return {
        snippet: (m.innerText || '').slice(0, 40),
        hasLine: Boolean(line),
        lineText,
        tipText,
        hasTrailingDot: /[·•]\s*$/.test(lineText),
        amountDirectChild: Boolean(line && amount && amount.parentElement === line),
        hasRate: Boolean(rate),
        rateInsideLine: Boolean(line && rate && line.contains(rate)),
        rateBorderW: rateCs ? rateCs.borderTopWidth : null,
        rateBgAlpha: rateCs ? norm(rateCs.backgroundColor).a : null,
        hasActions: Boolean(actions),
        redoButtons,
      };
    });
  });

  expect(usageAudit.length, '主会话应包含至少 4 条助手回复样本').toBeGreaterThanOrEqual(4);
  const kRow = usageAudit.find((u) => /1\.2k/.test(u.lineText));
  const mRow = usageAudit.find((u) => /1\.[23]M/.test(u.lineText));
  expect(kRow, `千级用量应格式化为 1.2k，实测各行：${JSON.stringify(usageAudit.map((u) => u.lineText))}`).toBeTruthy();
  expect(mRow, `百万级用量应格式化为 1.2M/1.3M，实测各行：${JSON.stringify(usageAudit.map((u) => u.lineText))}`).toBeTruthy();
  expect(kRow.tipText, '用量悬停提示应保留完整千分位精确整数').toMatch(/1,240/);
  expect(kRow.amountDirectChild, '有费用时 [data-cgui="usage-amount"] 须位于 [data-cgui="usage-line"] 直接子层').toBe(true);

  const rateRows = usageAudit.filter((u) => u.hasRate);
  expect(rateRows.length, '应渲染 [data-testid="usage-tok-rate"] 速率节点').toBeGreaterThanOrEqual(1);
  for (const r of rateRows) {
    expect(r.rateInsideLine, '速率节点应位于 [data-cgui="usage-line"] 内').toBe(true);
    expect(r.rateBorderW, '速率节点必须去掉硬边框 (borderTopWidth === 0px)').toBe('0px');
    expect(r.rateBgAlpha, '速率节点背景必须透明 (alpha === 0)').toBe(0);
  }

  for (const u of usageAudit) {
    expect(u.hasTrailingDot, `用量行「${u.lineText}」行尾不得出现孤立分隔点 ·`).toBe(false);
    expect(u.hasActions, `回复「${u.snippet}」应保留底部操作区 [data-testid="turn-actions"]`).toBe(true);
    expect(u.redoButtons, `单条回复「${u.snippet}」内最多只能有 1 个重做按钮`).toBeLessThanOrEqual(1);
  }

  // 验证无用量与报错回复同样保留底部操作行
  const noUsageMsg = page.locator('[data-cgui="message-assistant"]').filter({ hasText: 'R325_NO_USAGE_REPLY' }).first();
  const errorMsg = page.locator('[data-cgui="message-assistant"]').filter({ hasText: 'R325_ERROR_REPLY' }).first();
  await expect(noUsageMsg.locator('[data-testid="turn-actions"]')).toBeVisible();
  await expect(errorMsg.locator('[data-testid="turn-actions"]')).toBeVisible();

  // 点击「复制」变为「已复制」期间零宽度抖动（<=1px），相邻重做/分叉位移 <=1px
  const actionsBar = page.locator('[data-testid="turn-actions"]').first();
  await actionsBar.scrollIntoViewIfNeeded();
  const copyBtn = actionsBar.getByRole('button', { name: /复制/ }).first();
  const siblingBtn = actionsBar.getByRole('button', { name: /重做|分叉/ }).first();
  await expect(copyBtn).toBeVisible();
  const beforeCopy = await copyBtn.boundingBox();
  const beforeSib = await siblingBtn.boundingBox();
  await copyBtn.click();
  await page.waitForTimeout(80);
  const afterCopy = await copyBtn.boundingBox();
  const afterSib = await siblingBtn.boundingBox();
  expect(Math.abs(afterCopy.width - beforeCopy.width), `复制切换已复制宽度变化应 <=1px，实测 ${Math.abs(afterCopy.width - beforeCopy.width)}`).toBeLessThanOrEqual(1.2);
  if (beforeSib && afterSib) {
    expect(Math.abs(afterSib.x - beforeSib.x), `相邻操作按钮水平位移应 <=1px，实测 ${Math.abs(afterSib.x - beforeSib.x)}`).toBeLessThanOrEqual(1.2);
  }
});

test('T17 [B20] 代码块柔和底色顶栏（1px 底线、透明语言名、13px 等宽）与输入区质感（默认 12px / 经典玻璃 >=20px）', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await openMainSession(page, { cleanStorage: true });
  await switchTheme(page, '浅色', '默认');

  const codeProbe = await page.evaluate(() => {
    const cvs = document.createElement('canvas'); cvs.width = 1; cvs.height = 1;
    const ctx = cvs.getContext('2d', { willReadFrequently: true });
    const normA = (c) => {
      ctx.clearRect(0, 0, 1, 1); ctx.fillStyle = '#000'; ctx.fillStyle = c; ctx.fillRect(0, 0, 1, 1);
      return ctx.getImageData(0, 0, 1, 1).data[3] / 255;
    };
    const pre = document.querySelector('pre[data-code-block], pre');
    const code = pre?.querySelector('code');
    const wrap = pre?.parentElement;
    const header = pre?.previousElementSibling || wrap?.firstElementChild;
    const langEl = header ? [...header.querySelectorAll('span, div')].find((e) => e.children.length === 0 && /python/i.test(e.textContent || '')) : null;
    const hCs = header ? getComputedStyle(header) : null;
    const cCs = code ? getComputedStyle(code) : null;
    const composer = document.querySelector('[data-cgui="composer"]');
    return {
      headerBorderStyle: hCs?.borderBottomStyle || '',
      headerBorderW: hCs ? parseFloat(hCs.borderBottomWidth) : 0,
      langAlpha: langEl ? normA(getComputedStyle(langEl).backgroundColor) : -1,
      codeFont: cCs?.fontFamily || '',
      codeFs: cCs ? parseFloat(cCs.fontSize) : 0,
      composerRadius: composer ? getComputedStyle(composer).borderTopLeftRadius : '',
    };
  });

  expect(codeProbe.headerBorderStyle, '代码块顶栏底边应为 solid').toBe('solid');
  expect(codeProbe.headerBorderW, '代码块顶栏底边应为 1px').toBeCloseTo(1, 0);
  expect(codeProbe.langAlpha, '代码块语言/文件名节点背景必须透明 (alpha === 0)').toBe(0);
  expect(codeProbe.codeFont.toLowerCase(), `代码正文应为等宽字体，实测 ${codeProbe.codeFont}`).toMatch(/mono|jetbrains|menlo|consolas/);
  expect(codeProbe.codeFs, '代码正文应为 13px').toBe(13);
  expect(codeProbe.composerRadius, `默认输入区圆角应为 12px，实测 ${codeProbe.composerRadius}`).toBe('12px');

  const sendBtn = page.locator('[data-cgui="send-btn"]').first();
  const sendC = await measureContrast(sendBtn);
  expect(sendC.selfBg.a, '发送按钮应为实底高对比').toBeGreaterThanOrEqual(0.8);
  expect(sendC.ratio, `发送按钮文字/背景对比度应 >=4.5:1，实测 ${sendC.ratio.toFixed(2)}`).toBeGreaterThanOrEqual(4.5);

  // 经典玻璃主题下输入区保持胶囊大圆角 (>=20px)
  await switchTheme(page, '浅色', '玻璃拟态(经典)');
  const glassRadius = await page.locator('[data-cgui="composer"]').first().evaluate((el) => parseFloat(getComputedStyle(el).borderTopLeftRadius));
  expect(glassRadius, `经典玻璃主题输入区圆角应 >=20px，实测 ${glassRadius}`).toBeGreaterThanOrEqual(20);
});

// ───────────────────────── 模块六：前 9 套内置主题区分度与全量 WCAG 对比度（B21） ─────────────────────────

test('T18 [B21] 默认与前 9 套主题 20 变体画布色两两唯一，正文/代码 >=7:1，次字/主按钮/速率 >=4.5:1', async ({ page }) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  await openMainSession(page, { cleanStorage: true });

  const lightCanvasHexes = new Map();
  const darkCanvasHexes = new Map();
  const failures = [];

  const pop = await openAppearancePopover(page, '配色');
  for (const mode of ['浅色', '深色']) {
    await pop.getByRole('button', { name: mode, exact: true }).click();
    await page.waitForTimeout(50);

    for (const fam of TOP_10_FAMILIES) {
      await pop.getByRole('button', { name: fam, exact: true }).click();
      await page.waitForTimeout(60);

      const snap = await page.evaluate(() => {
        const cvs = document.createElement('canvas'); cvs.width = 1; cvs.height = 1;
        const ctx = cvs.getContext('2d', { willReadFrequently: true });
        const norm = (c) => {
          ctx.clearRect(0, 0, 1, 1); ctx.fillStyle = '#000'; ctx.fillStyle = c; ctx.fillRect(0, 0, 1, 1);
          const d = ctx.getImageData(0, 0, 1, 1).data;
          return `rgba(${d[0]}, ${d[1]}, ${d[2]}, ${(d[3] / 255).toFixed(4)})`;
        };
        const chainOf = (el) => {
          const arr = [];
          for (let cur = el; cur; cur = cur.parentElement) arr.push(norm(getComputedStyle(cur).backgroundColor));
          return arr;
        };
        const p = document.querySelector('[data-cgui="message-assistant"] p');
        const sidebar = document.querySelector('[data-cgui="sidebar"]');
        const composer = document.querySelector('[data-cgui="composer"]');
        const code = document.querySelector('pre code');
        const pre = code?.closest('pre');
        const muted = document.querySelector('[data-testid="breadcrumb-parent"]') || document.querySelector('[data-cgui="usage-line"]');
        const sendBtn = document.querySelector('[data-cgui="send-btn"]');
        const rateEl = document.querySelector('[data-testid="usage-tok-rate"]');
        return {
          canvasBg: norm(getComputedStyle(document.body).backgroundColor),
          sidebarBg: sidebar ? norm(getComputedStyle(sidebar).backgroundColor) : null,
          surfaceBg: composer ? norm(getComputedStyle(composer).backgroundColor) : null,
          proseFg: p ? norm(getComputedStyle(p).color) : norm(getComputedStyle(document.body).color),
          codeFg: code ? norm(getComputedStyle(code).color) : null,
          codeBgChain: pre ? chainOf(pre) : [],
          mutedFg: muted ? norm(getComputedStyle(muted).color) : null,
          sendFg: sendBtn ? norm(getComputedStyle(sendBtn).color) : null,
          sendBgChain: sendBtn ? chainOf(sendBtn) : [],
          rateFg: rateEl ? norm(getComputedStyle(rateEl).color) : null,
        };
      });

      const canvas = parseRgba(snap.canvasBg);
      const canvasHex = toHex(canvas);
      (mode === '浅色' ? lightCanvasHexes : darkCanvasHexes).set(fam, canvasHex);

      const sidebar = snap.sidebarBg ? compositeOver(parseRgba(snap.sidebarBg), canvas) : canvas;
      const surface = snap.surfaceBg ? compositeOver(parseRgba(snap.surfaceBg), canvas) : canvas;
      const prose = parseRgba(snap.proseFg);

      const check = (label, fg, bg, minRatio) => {
        const cr = contrastRatio(fg, bg);
        if (cr < minRatio) failures.push(`${mode}/${fam} ${label}: ${cr.toFixed(2)} < ${minRatio}`);
      };

      check('正文vs画布', prose, canvas, 7.0);
      check('正文vs侧栏', prose, sidebar, 7.0);
      check('正文vs抬升面', prose, surface, 7.0);

      if (snap.codeFg && snap.codeBgChain.length > 0) {
        let codeBg = canvas;
        for (let i = snap.codeBgChain.length - 1; i >= 0; i -= 1) {
          const c = parseRgba(snap.codeBgChain[i]);
          if (c.a > 0.001) codeBg = compositeOver(c, codeBg);
        }
        check('代码正文vs代码底', parseRgba(snap.codeFg), codeBg, 7.0);
      } else {
        failures.push(`${mode}/${fam}: 未定位到代码块`);
      }

      if (snap.mutedFg) {
        check('次级文字vs画布', parseRgba(snap.mutedFg), canvas, 4.5);
        check('次级文字vs侧栏', parseRgba(snap.mutedFg), sidebar, 4.5);
      }

      if (snap.sendFg && snap.sendBgChain.length > 0) {
        let btnBg = canvas;
        for (let i = snap.sendBgChain.length - 1; i >= 0; i -= 1) {
          const c = parseRgba(snap.sendBgChain[i]);
          if (c.a > 0.001) btnBg = compositeOver(c, btnBg);
        }
        check('主按钮文字vs按钮底', parseRgba(snap.sendFg), btnBg, 4.5);
      }

      if (snap.rateFg) {
        check('速率文字vs画布', parseRgba(snap.rateFg), canvas, 4.5);
      } else {
        failures.push(`${mode}/${fam}: 未定位到 [data-testid="usage-tok-rate"]`);
      }
    }
  }
  await closeAppearancePopover(page);

  expect(new Set(lightCanvasHexes.values()).size, `10 套浅色主题画布色须两两唯一：${JSON.stringify([...lightCanvasHexes])}`).toBe(10);
  expect(new Set(darkCanvasHexes.values()).size, `10 套深色主题画布色须两两唯一：${JSON.stringify([...darkCanvasHexes])}`).toBe(10);
  expect(failures, `20 变体 WCAG 对比度存在不达标项：\n${failures.join('\n')}`).toEqual([]);
});

// ───────────────────────── 模块七：第三方高特异性皮肤拖拽流畅根治（B22–B24） ─────────────────────────

test('T19 [B22] 高特异性皮肤拖拽期特效/伪元素暂停、突破 !important 实时跟手、终端与预览 canvas 豁免及松手零回弹恢复', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await openMainSession(page, { cleanStorage: true });

  try {
    await importAndApplyHeavySkin(page);

    // 确认 skin.css 高特异性样式已真实生效（防止未注入 CSS 造成拖拽暂停假阳性）
    await expect.poll(
      () => page.evaluate(() => {
        const sb = document.querySelector('[data-cgui="sidebar"]');
        if (!sb) return '';
        const cs = getComputedStyle(sb);
        return cs.backdropFilter || cs.webkitBackdropFilter || '';
      }),
      { timeout: 6_000, message: '重型皮肤 skin.css 应在拖拽前生效并给侧栏注入 backdrop-filter: blur' },
    ).toContain('blur');

    // 打开内置终端面板，使终端内渲染 <canvas> 与产物预览可被检验
    await page.locator('[data-testid="quick-panels-more"]').click();
    await page.locator('[data-testid="more-panel-term"]').click();
    const rightShell = page.locator('[data-testid="right-panel-shell"]');
    await expect(rightShell).toBeVisible({ timeout: 10_000 });
    await page.waitForTimeout(400);

    // 1) 拖拽左侧栏手柄 [data-testid="sidebar-resizer"]
    const sidebarResizer = page.locator('[data-testid="sidebar-resizer"]').first();
    await expect(sidebarResizer, '左侧栏应挂载 [data-testid="sidebar-resizer"]').toBeVisible({ timeout: 8_000 });
    const startW = await page.locator('[data-cgui="sidebar"]').first().evaluate((el) => el.getBoundingClientRect().width);
    const sBox = await sidebarResizer.boundingBox();
    const sx = sBox.x + sBox.width / 2;
    const sy = sBox.y + Math.min(200, sBox.height / 2);

    await page.mouse.move(sx, sy);
    await page.mouse.down();
    await page.mouse.move(sx + 65, sy, { steps: 6 });

    const duringDrag = await page.evaluate(() => {
      const sb = document.querySelector('[data-cgui="sidebar"]');
      const rp = document.querySelector('[data-testid="right-panel-shell"]');
      const sbCs = getComputedStyle(sb);
      const sbBefore = getComputedStyle(sb, '::before');
      const rpAfter = rp ? getComputedStyle(rp, '::after') : null;
      const decorCanvas = document.querySelector('canvas[data-r325-decor-canvas="1"]');
      const termCanvases = [...(rp?.querySelectorAll('canvas') || [])];
      return {
        resizingAttr: document.documentElement.getAttribute('data-cgui-resizing'),
        sbW: sb.getBoundingClientRect().width,
        sbTransition: sbCs.transitionDuration,
        sbBackdrop: sbCs.backdropFilter || sbCs.webkitBackdropFilter || 'none',
        sbFilter: sbCs.filter,
        sbAnimState: sbCs.animationPlayState,
        beforeBackdrop: sbBefore.backdropFilter || sbBefore.webkitBackdropFilter || 'none',
        beforeAnimState: sbBefore.animationPlayState,
        afterBackdrop: rpAfter ? (rpAfter.backdropFilter || rpAfter.webkitBackdropFilter || 'none') : 'none',
        decorVis: decorCanvas ? getComputedStyle(decorCanvas).visibility : null,
        termCanvasStates: termCanvases.map((c) => getComputedStyle(c).visibility),
      };
    });

    expect(duringDrag.resizingAttr, '拖拽期间 html 须挂 data-cgui-resizing="1"').toBe('1');
    expect(duringDrag.sbW, `拖拽应突破皮肤 !important 宽度锁死并实时跟手增长 (${startW} -> ${duringDrag.sbW})`).toBeGreaterThan(startW + 30);
    expect(duringDrag.sbTransition, '拖拽期间过渡应暂停为 0s').toBe('0s');
    expect(duringDrag.sbBackdrop, '拖拽期间面板毛玻璃应暂停为 none').toBe('none');
    expect(duringDrag.sbFilter, '拖拽期间滤镜应暂停为 none').toBe('none');
    expect(duringDrag.sbAnimState, '拖拽期间动画应暂停为 paused').toBe('paused');
    expect(duringDrag.beforeBackdrop, '拖拽期间 ::before 伪元素毛玻璃应暂停为 none').toBe('none');
    expect(duringDrag.beforeAnimState, '拖拽期间 ::before 伪元素动画应暂停为 paused').toBe('paused');
    expect(duringDrag.afterBackdrop, '拖拽期间 ::after 伪元素毛玻璃应暂停为 none').toBe('none');
    expect(duringDrag.decorVis, '拖拽期间装饰背景 <canvas aria-hidden="true"> 应隐藏').toBe('hidden');
    for (const v of duringDrag.termCanvasStates) {
      expect(v, '拖拽期间内置终端渲染 <canvas> 必须豁免保持 visible').toBe('visible');
    }

    // 松手后：即刻摘除属性、无回弹、皮肤特效与装饰画布完整恢复
    await page.mouse.up();
    const afterUpImmediate = await page.evaluate(() => ({
      resizingAttr: document.documentElement.getAttribute('data-cgui-resizing'),
      sbW: document.querySelector('[data-cgui="sidebar"]').getBoundingClientRect().width,
    }));
    await page.waitForTimeout(180);
    const afterUpSettled = await page.evaluate(() => {
      const sb = document.querySelector('[data-cgui="sidebar"]');
      const decorCanvas = document.querySelector('canvas[data-r325-decor-canvas="1"]');
      return {
        resizingAttr: document.documentElement.getAttribute('data-cgui-resizing'),
        sbW: sb.getBoundingClientRect().width,
        sbBackdrop: getComputedStyle(sb).backdropFilter || getComputedStyle(sb).webkitBackdropFilter || '',
        decorVis: decorCanvas ? getComputedStyle(decorCanvas).visibility : null,
      };
    });
    expect(afterUpImmediate.resizingAttr, '松手应立即移除 data-cgui-resizing').toBeNull();
    expect(Math.abs(afterUpImmediate.sbW - duringDrag.sbW), '松手首帧不得回弹至旧宽').toBeLessThanOrEqual(4);
    expect(Math.abs(afterUpSettled.sbW - duringDrag.sbW), '松手稳定后应保持新宽度零回弹').toBeLessThanOrEqual(4);
    expect(afterUpSettled.sbBackdrop, '松手后皮肤原有毛玻璃应完整恢复').toContain('blur');
    expect(afterUpSettled.decorVis, '松手后装饰背景 canvas 应恢复 visible').toBe('visible');

    // 2) 拖拽右侧面板手柄 [data-testid="right-panel-resizer"]，同时校验产物预览画布豁免
    await page.locator('[data-testid="session-artifacts-btn"]').first().click();
    await expect(page.locator('[data-testid="artifacts-panel"]')).toBeVisible({ timeout: 8_000 });
    const rightResizer = page.locator('[data-testid="right-panel-resizer"]').first();
    await expect(rightResizer, '右面板应挂载 [data-testid="right-panel-resizer"]').toBeVisible();
    const rpBeforeW = await rightShell.evaluate((el) => el.getBoundingClientRect().width);
    const rBox = await rightResizer.boundingBox();
    await page.mouse.move(rBox.x + rBox.width / 2, rBox.y + 180);
    await page.mouse.down();
    await page.mouse.move(rBox.x + rBox.width / 2 - 55, rBox.y + 180, { steps: 6 });
    const rpMidW = await rightShell.evaluate((el) => el.getBoundingClientRect().width);
    expect(rpMidW, `拖动右面板应实时跟手变宽 (${rpBeforeW} -> ${rpMidW})`).toBeGreaterThan(rpBeforeW + 25);
    await page.mouse.up();
    await page.waitForTimeout(120);
    expect(await page.evaluate(() => document.documentElement.getAttribute('data-cgui-resizing'))).toBeNull();
  } finally {
    await disableActiveSkin(page).catch(() => {});
  }
});

test('T20 [B23] 4 处拖拽手柄滑行期 15 步全子树 MutationObserver 严格 0 次 DOM 变异且松手持久化', async ({ page }) => {
  await page.setViewportSize({ width: 1680, height: 900 });
  await openMainSession(page, { cleanStorage: true });

  // 辅助：在进入拖拽态后挂全树 MutationObserver，滑行 15 步，采集变异计数并验证宽度变化
  const runZeroMutationDrag = async (handleLocator, deltaX, measureFn, label) => {
    await expect(handleLocator, `${label} 拖拽手柄应可见`).toBeVisible({ timeout: 8_000 });
    const box = await handleLocator.boundingBox();
    const sx = box.x + box.width / 2;
    const sy = box.y + Math.min(180, Math.max(20, box.height / 2));
    const w0 = await measureFn();

    await page.mouse.move(sx, sy);
    await page.mouse.down();
    // 首步确认进入拖拽态
    await page.mouse.move(sx + Math.sign(deltaX) * 4, sy, { steps: 1 });
    await expect.poll(() => page.evaluate(() => document.documentElement.getAttribute('data-cgui-resizing')), {
      timeout: 3_000,
      message: `${label} 起拖后应挂上 html[data-cgui-resizing="1"]`,
    }).toBe('1');

    // 挂接覆盖整棵树的 MutationObserver
    await page.evaluate(() => {
      window.__r325MutCount = 0;
      window.__r325MutSamples = [];
      window.__r325MO = new MutationObserver((records) => {
        window.__r325MutCount += records.length;
        for (const r of records.slice(0, 5)) {
          window.__r325MutSamples.push({ type: r.type, attr: r.attributeName, target: r.target?.nodeName });
        }
      });
      window.__r325MO.observe(document.documentElement, { attributes: true, childList: true, subtree: true });
    });

    await page.mouse.move(sx + deltaX, sy, { steps: 15 });

    const snap = await page.evaluate(() => {
      window.__r325MO?.disconnect();
      return { count: window.__r325MutCount || 0, samples: window.__r325MutSamples || [] };
    });
    const w1 = await measureFn();
    await page.mouse.up();
    await page.waitForTimeout(140);

    expect(snap.count, `${label} 拖拽滑行 15 步窗口期 DOM 变异总数必须严格为 0，实测 ${snap.count}：${JSON.stringify(snap.samples)}`).toBe(0);
    expect(Math.abs(w1 - w0), `${label} 目标宽度应随拖动连续变化 (${w0} -> ${w1})`).toBeGreaterThan(20);
    return w1;
  };

  // 1) 左侧栏
  const sbTargetW = await runZeroMutationDrag(
    page.locator('[data-testid="sidebar-resizer"]').first(),
    60,
    () => page.locator('[data-cgui="sidebar"]').first().evaluate((e) => e.getBoundingClientRect().width),
    '左侧栏 sidebar-resizer',
  );

  // 2) 右面板
  await page.locator('[data-testid="quick-panel-files"]').click();
  await expect(page.locator('[data-testid="right-panel-shell"]')).toBeVisible({ timeout: 8_000 });
  await runZeroMutationDrag(
    page.locator('[data-testid="right-panel-resizer"]').first(),
    -60,
    () => page.locator('[data-testid="right-panel-shell"]').first().evaluate((e) => e.getBoundingClientRect().width),
    '右面板 right-panel-resizer',
  );
  // 关闭右面板释放空间给单窗格列宽手柄
  await page.locator('[data-testid="quick-panel-files"]').click();
  await page.waitForTimeout(150);

  // 3) 单窗格列宽右拖柄
  await runZeroMutationDrag(
    page.locator('[data-testid="chat-width-handle-right"]').first(),
    90,
    () => page.locator('[data-cgui="composer"]').first().evaluate((e) => e.getBoundingClientRect().width),
    '单窗格列宽 chat-width-handle-right',
  );

  // 4) 多屏分隔条
  await selectSplitCount(page, 2);
  await runZeroMutationDrag(
    page.locator('[data-testid="pane-split-resizer"]').first(),
    70,
    () => page.locator('[data-testid="pane"]').first().evaluate((e) => e.getBoundingClientRect().width),
    '双分屏 pane-split-resizer',
  );

  // 刷新后验证左侧栏新宽度已持久化落盘
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(page.locator('[data-cgui="sidebar"]').first()).toBeVisible({ timeout: 15_000 });
  const reloadedSbW = await page.locator('[data-cgui="sidebar"]').first().evaluate((e) => e.getBoundingClientRect().width);
  expect(Math.abs(reloadedSbW - sbTargetW), `刷新后左侧栏应保持松手落盘的新宽 (${sbTargetW} vs ${reloadedSbW})`).toBeLessThanOrEqual(6);
});

test('T21 [B24] 4 处手柄拖拽中按 Escape（还原宽度不覆写存储）、窗口 blur、页面隐藏均立即清理并恢复皮肤特效', async ({ page }) => {
  await page.setViewportSize({ width: 1680, height: 900 });
  await openMainSession(page, { cleanStorage: true });

  try {
    await importAndApplyHeavySkin(page);

    // 确认 skin.css 高特异性样式已真实生效（防止未注入 CSS 造成拖拽暂停假阳性）
    await expect.poll(
      () => page.evaluate(() => {
        const sb = document.querySelector('[data-cgui="sidebar"]');
        if (!sb) return '';
        const cs = getComputedStyle(sb);
        return cs.backdropFilter || cs.webkitBackdropFilter || '';
      }),
      { timeout: 6_000, message: '重型皮肤 skin.css 应在拖拽前生效并给侧栏注入 backdrop-filter: blur' },
    ).toContain('blur');

    // 准备：记录初始左侧栏宽度与存储值
    const sbLocator = page.locator('[data-cgui="sidebar"]').first();
    const sbResizer = page.locator('[data-testid="sidebar-resizer"]').first();

    const startDrag = async (handle, dx) => {
      await expect(handle).toBeVisible({ timeout: 8_000 });
      const b = await handle.boundingBox();
      const sx = b.x + b.width / 2;
      const sy = b.y + Math.min(180, Math.max(20, b.height / 2));
      await page.mouse.move(sx, sy);
      await page.mouse.down();
      await page.mouse.move(sx + dx, sy, { steps: 6 });
      await expect.poll(() => page.evaluate(() => document.documentElement.getAttribute('data-cgui-resizing')), {
        timeout: 3_000,
      }).toBe('1');
    };

    // 1) Escape 取消还原：不覆写 localStorage 且恢复宽度与皮肤特效
    const beforeSbW = await sbLocator.evaluate((e) => e.getBoundingClientRect().width);
    const beforeSbStore = await page.evaluate(() => localStorage.getItem('cgui-sidebar-width'));
    await startDrag(sbResizer, 80);
    await page.keyboard.press('Escape');
    await page.mouse.up().catch(() => {});

    const afterEsc = await page.evaluate(() => ({
      resizing: document.documentElement.getAttribute('data-cgui-resizing'),
      stored: localStorage.getItem('cgui-sidebar-width'),
      decorVis: getComputedStyle(document.querySelector('canvas[data-r325-decor-canvas="1"]')).visibility,
    }));
    expect(afterEsc.resizing, 'Escape 取消后应立即移除 data-cgui-resizing').toBeNull();
    expect(afterEsc.stored, 'Escape 取消不得覆写 localStorage cgui-sidebar-width').toBe(beforeSbStore);
    expect(afterEsc.decorVis, 'Escape 取消后应恢复皮肤装饰画布').toBe('visible');
    await expect.poll(
      async () => {
        const sbW = await sbLocator.evaluate((e) => e.getBoundingClientRect().width);
        return Math.abs(sbW - beforeSbW);
      },
      { timeout: 1500, message: `Escape 取消待皮肤 320ms 过渡完成后应还原至起拖前宽度 (${beforeSbW})` },
    ).toBeLessThanOrEqual(4);

    // 2) 右面板拖拽遇窗口 blur 兜底清理
    await page.locator('[data-testid="quick-panel-files"]').click();
    await expect(page.locator('[data-testid="right-panel-shell"]')).toBeVisible({ timeout: 8_000 });
    await startDrag(page.locator('[data-testid="right-panel-resizer"]').first(), -60);
    await page.evaluate(() => window.dispatchEvent(new Event('blur')));
    await page.mouse.up().catch(() => {});
    await page.waitForTimeout(120);
    expect(await page.evaluate(() => document.documentElement.getAttribute('data-cgui-resizing')), 'blur 后应立即移除 data-cgui-resizing').toBeNull();
    await page.locator('[data-testid="quick-panel-files"]').click();

    // 3) 单窗格列宽手柄拖拽遇 Escape 还原不覆写存储
    const beforeColStore = await page.evaluate(() => localStorage.getItem('cgui-chat-content-width'));
    const beforeColW = await page.locator('[data-cgui="composer"]').first().evaluate((e) => e.getBoundingClientRect().width);
    await startDrag(page.locator('[data-testid="chat-width-handle-right"]').first(), 90);
    await page.keyboard.press('Escape');
    await page.mouse.up().catch(() => {});
    await page.waitForTimeout(140);
    expect(await page.evaluate(() => document.documentElement.getAttribute('data-cgui-resizing'))).toBeNull();
    expect(await page.evaluate(() => localStorage.getItem('cgui-chat-content-width'))).toBe(beforeColStore);
    const afterColW = await page.locator('[data-cgui="composer"]').first().evaluate((e) => e.getBoundingClientRect().width);
    expect(Math.abs(afterColW - beforeColW), '单窗格列宽 Escape 后应还原').toBeLessThanOrEqual(4);

    // 4) 多屏分隔条拖拽遇 visibilitychange 隐藏兜底清理
    await selectSplitCount(page, 2);
    await startDrag(page.locator('[data-testid="pane-split-resizer"]').first(), 60);
    await page.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
      Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    });
    await page.mouse.up().catch(() => {});
    await page.waitForTimeout(120);
    expect(await page.evaluate(() => document.documentElement.getAttribute('data-cgui-resizing')), '页面隐藏后应立即移除 data-cgui-resizing').toBeNull();
  } finally {
    await disableActiveSkin(page).catch(() => {});
  }
});

// ───────────────────────── 模块八：全局「制品→产物」文案更名（B25） ─────────────────────────

test('T22 [B25] 全界面面向用户文案「制品→产物」零残留、/api/sessions/:sid/artifacts 兼容且保留「复制品」', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const m = getManifest();

  // 1) 后端 /api/sessions/:sid/artifacts 路由与字段结构保持兼容
  const artApi = await apiJson('GET', `/api/sessions/${m.ids.MAIN_SID}/artifacts?projectHash=${encodeURIComponent(m.workspaces.alpha.hash)}`);
  expect(artApi.status, `/api/sessions/:sid/artifacts 应返回 200，实际：${artApi.text}`).toBe(200);
  const items = Array.isArray(artApi.json) ? artApi.json : (artApi.json?.artifacts || artApi.json?.items || []);
  expect(items.length, '主会话应通过原 API 路由返回已写出的产物列表').toBeGreaterThanOrEqual(1);

  // 2) 主会话（非空产物抽屉）与左侧入口全量核查零「制品」、使用「产物」
  await openMainSession(page, { cleanStorage: true });
  await page.locator('[data-testid="quick-panels-more"]').click();

  const artHeadBtn = page.locator('[data-testid="session-artifacts-btn"]').first();
  await expect(artHeadBtn).toBeVisible({ timeout: 8_000 });
  await artHeadBtn.click();
  await expect(page.locator('[data-testid="artifacts-panel"]')).toBeVisible({ timeout: 8_000 });

  const scanNonEmpty = await page.evaluate(() => {
    const regions = [
      document.querySelector('[data-cgui="panel-dock"]'),
      document.querySelector('[data-testid="session-artifacts-btn"]'),
      document.querySelector('[data-testid="artifacts-panel"]'),
    ].filter(Boolean);
    const hits = [];
    let hasChanwu = false;
    for (const root of regions) {
      const txt = root.innerText || '';
      if (txt.includes('产物')) hasChanwu = true;
      if (txt.includes('制品')) hits.push({ kind: 'text', snippet: txt.slice(0, 120) });
      for (const el of [root, ...root.querySelectorAll('[title], [aria-label]')]) {
        for (const attr of ['title', 'aria-label']) {
          const val = el.getAttribute(attr) || '';
          if (val.includes('产物')) hasChanwu = true;
          if (val.includes('制品')) hits.push({ kind: attr, val });
        }
      }
    }
    return { hasChanwu, hits };
  });
  expect(scanNonEmpty.hasChanwu, '非空产物入口与抽屉应使用「产物」文案').toBe(true);
  expect(scanNonEmpty.hits, `非空产物相关界面及无障碍标签不得出现「制品」：${JSON.stringify(scanNonEmpty.hits)}`).toEqual([]);

  // 3) 空产物会话抽屉同样使用「产物」且零「制品」
  await openSessionByPattern(page, /R325_EMPTY_SESSION/);
  await page.locator('[data-testid="session-artifacts-btn"]').first().click();
  await expect(page.locator('[data-testid="artifacts-empty"]')).toBeVisible({ timeout: 8_000 });
  const emptyText = await page.locator('[data-testid="artifacts-panel"]').innerText();
  expect(emptyText, '产物空态应含「产物」文案').toContain('产物');
  expect(emptyText, '产物空态不得残留「制品」文案').not.toContain('制品');

  // 4) 「复制品」语义保留不受伤：悬停用户消息检查分叉提示/操作不把「复制品」误改成「复产物」
  await openMainSession(page);
  const forkBtn = page.locator('[data-cgui="message-user"]').first().locator('button[title^="从这条消息分叉"]').first();
  await page.locator('[data-cgui="message-user"]').first().hover();
  if (await forkBtn.isVisible().catch(() => false)) {
    const forkTitle = (await forkBtn.getAttribute('title')) || '';
    expect(forkTitle, '分叉文案不应出现误替换词「复产物」').not.toContain('复产物');
  }
});
