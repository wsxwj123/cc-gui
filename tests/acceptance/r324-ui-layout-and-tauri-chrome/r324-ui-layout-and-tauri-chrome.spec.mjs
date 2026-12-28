// r324-ui-layout-and-tauri-chrome 纯黑盒验收测试（T01–T20）
// 依据：.devflow/r324-ui-layout-and-tauri-chrome-接口.md（B1–B20 与第 2 节错误契约/兼容约束）
// 原则：仅通过公开 DOM / role / data-cgui / data-testid / getComputedStyle / 几何边界与真实用户交互观测；
//       不导入源码、不 mock 内部层、不断言私有内部状态。
import { test as base, expect } from '@playwright/test';

const BASE = process.env.R324_BASE_URL || 'http://127.0.0.1:6711';
const MAIN_SID = '11111111-2222-4333-8444-555555550324';
const MAIN_SHORT_ID = MAIN_SID.slice(0, 8);
const ZERO_USAGE_SID = '44444444-5555-4666-8777-888888880324';
const ZERO_USAGE_SHORT_ID = ZERO_USAGE_SID.slice(0, 8);

const test = base.extend({
  page: async ({ page }, use) => {
    const errors = [];
    page.on('pageerror', (e) => errors.push(String((e && e.message) || e)));
    await use(page);
    expect(errors, '页面出现未捕获异常 (pageerror)').toEqual([]);
  },
});

// ───────── 独立颜色与对比度计算工具 ─────────
function parseRgba(str) {
  if (!str || typeof str !== 'string') return { r: 0, g: 0, b: 0, a: 0 };
  const m = str.match(/rgba?\(\s*([0-9.]+)\s*,\s*([0-9.]+)\s*,\s*([0-9.]+)(?:\s*,\s*([0-9.]+))?\s*\)/i);
  if (m) return { r: Number(m[1]), g: Number(m[2]), b: Number(m[3]), a: m[4] === undefined ? 1 : Number(m[4]) };
  const s = str.match(/color\(\s*srgb\s+([0-9.]+)\s+([0-9.]+)\s+([0-9.]+)(?:\s*\/\s*([0-9.]+))?\s*\)/i);
  if (s) return { r: Number(s[1]) * 255, g: Number(s[2]) * 255, b: Number(s[3]) * 255, a: s[4] === undefined ? 1 : Number(s[4]) };
  return { r: 0, g: 0, b: 0, a: 0 };
}

function compositeOver(fg, bg) {
  const a = fg.a + bg.a * (1 - fg.a);
  if (a <= 0) return { r: 255, g: 255, b: 255, a: 0 };
  return {
    r: (fg.r * fg.a + bg.r * bg.a * (1 - fg.a)) / a,
    g: (fg.g * fg.a + bg.g * bg.a * (1 - fg.a)) / a,
    b: (fg.b * fg.a + bg.b * bg.a * (1 - fg.a)) / a,
    a,
  };
}

function relLum(c) {
  const ch = (v) => {
    const x = Math.max(0, Math.min(1, v / 255));
    return x <= 0.03928 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * ch(c.r) + 0.7152 * ch(c.g) + 0.0722 * ch(c.b);
}

function contrastRatio(c1, c2) {
  const l1 = relLum(c1);
  const l2 = relLum(c2);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function toHex({ r, g, b }) {
  const h = (n) => Math.round(Math.max(0, Math.min(255, n))).toString(16).padStart(2, '0').toUpperCase();
  return `#${h(r)}${h(g)}${h(b)}`;
}

// ───────── 页面公共准备与公开交互助手 ─────────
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
        await page.waitForTimeout(120);
        clicked = true;
      }
    }
    if (!clicked) break;
  }
}

async function openHome(page, { initStorage = null } = {}) {
  await stubUpdateEndpoints(page);
  await page.addInitScript((init) => {
    try {
      localStorage.setItem('cgui-tour-seen', '1');
      localStorage.setItem('cgui-env-dismissed', '1');
      if (init) {
        for (const [k, v] of Object.entries(init)) {
          if (v === null) localStorage.removeItem(k);
          else localStorage.setItem(k, String(v));
        }
      }
    } catch { /* 容忍存储受限 */ }
  }, initStorage);

  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await expect(
    page.locator('[data-cgui="topbar"], button[aria-label="打开会话列表菜单"], [data-cgui="home-input"]').first(),
    '页面主入口应完成首屏挂载',
  ).toBeVisible({ timeout: 20_000 });
  await dismissOverlays(page);
}

async function openSessionByPattern(page, namePattern, opts = {}) {
  await openHome(page, opts);
  const isMobile = (page.viewportSize()?.width ?? 1280) < 768;
  if (isMobile) {
    const mobileMenu = page.getByRole('button', { name: '打开会话列表菜单' }).first();
    await expect(mobileMenu, '移动端顶栏应显示「打开会话列表菜单」按钮').toBeVisible({ timeout: 10_000 });
    await mobileMenu.click();
    await page.waitForTimeout(300);
    const wsEntry = page.getByRole('button', { name: '会话与工作区' }).first();
    if (await wsEntry.isVisible().catch(() => false)) {
      await wsEntry.click();
      await page.waitForTimeout(250);
    }
  }
  const projRow = page.locator('[data-cgui="project-row"]').first();
  await expect(projRow, '侧栏应列出隔离测试工作区').toBeVisible({ timeout: 15_000 });
  if ((await projRow.getAttribute('aria-expanded')) !== 'true') {
    await projRow.click();
    await page.waitForTimeout(150);
  }
  const sessBtn = page.locator('aside').getByRole('button', { name: namePattern }).first();
  await expect(sessBtn, `侧栏应出现匹配 ${namePattern} 的演示会话`).toBeVisible({ timeout: 15_000 });
  await sessBtn.click();
  await expect(page.locator('[data-cgui="composer"]').first(), '会话输入区应加载可见').toBeVisible({ timeout: 15_000 });
  await dismissOverlays(page);
}

async function openMainSession(page, opts = {}) {
  await openSessionByPattern(page, /R324_MAIN_SESSION/, opts);
  await expect(page.locator('.markdown-content').first(), '主会话助手内容应加载可见').toBeVisible({ timeout: 15_000 });
}

async function openThemePopover(page, tabName) {
  const pop = page.locator('[role="tablist"]', { hasText: '配色' }).locator('..');
  if (!(await pop.isVisible().catch(() => false))) {
    await page.locator('[data-cgui="theme-btn"]').first().click();
    await expect(pop, '主题弹层应可见').toBeVisible({ timeout: 8_000 });
  }
  if (tabName) {
    await pop.getByRole('tab', { name: tabName, exact: true }).click();
    await page.waitForTimeout(120);
  }
  return pop;
}

async function closeThemePopover(page) {
  const pop = page.locator('[role="tablist"]', { hasText: '配色' }).locator('..');
  if (await pop.isVisible().catch(() => false)) {
    await page.locator('[data-cgui="theme-btn"]').first().click();
    await page.waitForTimeout(100);
  }
}

async function switchTheme(page, modeLabel, familyLabel) {
  const pop = await openThemePopover(page, '配色');
  if (modeLabel) {
    await pop.getByRole('button', { name: modeLabel, exact: true }).click();
    await page.waitForTimeout(60);
  }
  if (familyLabel) {
    await pop.getByRole('button', { name: familyLabel, exact: true }).click();
    await page.waitForTimeout(80);
  }
  await closeThemePopover(page);
}

async function normalizeColorInPage(page, colorExpr) {
  return page.evaluate((c) => {
    const cvs = document.createElement('canvas');
    cvs.width = 1;
    cvs.height = 1;
    const ctx = cvs.getContext('2d', { willReadFrequently: true });
    ctx.clearRect(0, 0, 1, 1);
    ctx.fillStyle = '#000000';
    ctx.fillStyle = c;
    ctx.fillRect(0, 0, 1, 1);
    const d = ctx.getImageData(0, 0, 1, 1).data;
    return `rgba(${d[0]}, ${d[1]}, ${d[2]}, ${(d[3] / 255).toFixed(4)})`;
  }, colorExpr);
}

async function measureChatColumn(page) {
  return page.evaluate(() => {
    const zoom = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--ui-zoom')) || 1;
    const pane = document.querySelector('[data-testid="pane"]');
    const col = document.querySelector('.chat-user-bubble')?.closest('[class*="max-w-[var(--content-max)]"]')
      || document.querySelector('[class*="max-w-[var(--content-max)]"]');
    const composer = document.querySelector('[data-cgui="composer"]');
    const composerWrap = composer?.closest('[class*="max-w-[var(--content-max)]"]') || composer;
    const pr = pane ? pane.getBoundingClientRect() : null;
    const cr = col ? col.getBoundingClientRect() : null;
    const ir = composerWrap ? composerWrap.getBoundingClientRect() : null;
    return {
      zoom,
      paneRectW: pr ? Math.round(pr.width) : 0,
      paneLayoutW: pr ? Math.round(pr.width / zoom) : 0,
      paneCenterX: pr ? pr.left + pr.width / 2 : 0,
      colRectW: cr ? Math.round(cr.width) : 0,
      colLayoutW: cr ? Math.round(cr.width / zoom) : 0,
      colCenterX: cr ? cr.left + cr.width / 2 : 0,
      composerRectW: ir ? Math.round(ir.width) : 0,
      composerLayoutW: ir ? Math.round(ir.width / zoom) : 0,
      composerCenterX: ir ? ir.left + ir.width / 2 : 0,
    };
  });
}

async function openContextBadgePopover(page) {
  const badgeWrap = page.locator('[data-cgui="badge-context"]').first();
  await expect(badgeWrap, '会话标题栏应存在上下文徽章 [data-cgui="badge-context"]').toBeVisible({ timeout: 10_000 });
  const btn = badgeWrap.getByRole('button').first();
  const target = (await btn.count()) > 0 ? btn : badgeWrap;
  await target.click();
  await page.waitForTimeout(250);
  // 定位打开后的「会话信息」弹层容器（包含上下文统计/会话信息文案且不同于整页的独立弹层节点）
  const pop = page.evaluateHandle(() => {
    const badge = document.querySelector('[data-cgui="badge-context"]');
    const isPopCandidate = (el) => {
      if (!el || el === document.body || el === document.documentElement) return false;
      const r = el.getBoundingClientRect();
      if (r.width < 120 || r.height < 60 || r.width > 640) return false;
      const cs = getComputedStyle(el);
      if (cs.position !== 'fixed' && cs.position !== 'absolute') return false;
      const t = el.innerText || '';
      return /会话累计命中率|上下文|会话信息|最近API命中率|新会话/.test(t);
    };
    const all = [...document.querySelectorAll('div, section, aside')].filter(isPopCandidate);
    // 优先取最内层的独立浮层容器（不包含其他候选节点）
    const innermost = all.filter((el) => !all.some((other) => other !== el && el.contains(other)));
    return innermost[innermost.length - 1] || all[all.length - 1] || badge?.querySelector('[role="dialog"]') || null;
  });
  return pop;
}

// ───────────────────────── 一、单窗格阅读列宽与拖拽持久化（B1–B3） ─────────────────────────

test('T01 [B1 主路径+反向] 桌面宽屏单窗格列宽与输入区居中收敛至 720-820px，双窗格/子代理/首页不套用单窗格收窄上限', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await openMainSession(page);

  const m = await measureChatColumn(page);
  expect(m.colLayoutW, `单窗格消息列布局宽度应在 720–820px 区间，实测：${JSON.stringify(m)}`).toBeGreaterThanOrEqual(720);
  expect(m.colLayoutW, `单窗格消息列布局宽度应在 720–820px 区间，实测：${JSON.stringify(m)}`).toBeLessThanOrEqual(820);
  expect(m.composerLayoutW, `单窗格输入区宽度应在 720–820px 区间，实测：${JSON.stringify(m)}`).toBeGreaterThanOrEqual(720);
  expect(m.composerLayoutW, `单窗格输入区宽度应在 720–820px 区间，实测：${JSON.stringify(m)}`).toBeLessThanOrEqual(820);
  expect(Math.abs(m.colCenterX - m.composerCenterX), `消息列与输入区应居中对齐，实测中心差 ${Math.abs(m.colCenterX - m.composerCenterX)}`).toBeLessThanOrEqual(4);
  expect(Math.abs(m.colCenterX - m.paneCenterX), `消息列应在单窗格内居中，实测偏差 ${Math.abs(m.colCenterX - m.paneCenterX)}`).toBeLessThanOrEqual(16);

  // 反向 1：打开子代理视图，不套用单窗格收窄拖柄与上限
  const groupHeads = page.locator('[data-work-group-head]');
  for (let i = 0; i < (await groupHeads.count()); i += 1) {
    const h = groupHeads.nth(i);
    if ((await h.getAttribute('aria-expanded')) !== 'true') await h.click().catch(() => {});
  }
  const openSubBtn = page.getByRole('button', { name: '在子代理会话窗口打开' }).first();
  await expect(openSubBtn, '演示会话应提供进入子代理视图的公开入口').toBeVisible({ timeout: 8_000 });
  await openSubBtn.click();
  const subView = page.locator('[data-cgui="subagent-view"]').first();
  await expect(subView, '子代理视图应打开').toBeVisible({ timeout: 10_000 });
  await expect(subView).toContainText('R324_SUBAGENT_VIEW_BODY', { timeout: 10_000 });
  expect(await subView.locator('[data-testid="chat-width-handle-right"]').count(), '子代理视图不应挂载单窗格收窄拖柄').toBe(0);
  // 退出子代理视图返回主会话
  const backBtn = subView.getByRole('button', { name: /返回|关闭/ }).first();
  if (await backBtn.isVisible().catch(() => false)) {
    await backBtn.click();
    await page.waitForTimeout(150);
  }

  // 反向 2：切换双窗格，不出现单窗格收窄外挂拖柄
  const splitBtn = page.locator('[data-cgui="topbar"]').getByRole('button', { name: /分屏/ }).first();
  await splitBtn.click();
  const splitDlg = page.getByRole('dialog').filter({ hasText: '分屏数量' }).first();
  await expect(splitDlg).toBeVisible({ timeout: 5_000 });
  await splitDlg.getByRole('button', { name: '2', exact: true }).click();
  await page.waitForTimeout(200);
  expect(await page.locator('[data-testid="pane"]').count(), '应切换到 2 分屏').toBe(2);
  expect(await page.locator('[data-testid="chat-width-handle-right"]').count(), '双窗格不应挂载单窗格列宽外挂拖柄').toBe(0);

  // 切回 1 分屏并访问首页验证首页不挂载单窗格列宽拖柄
  await splitBtn.click();
  await expect(splitDlg).toBeVisible({ timeout: 5_000 });
  await splitDlg.getByRole('button', { name: '1', exact: true }).click();
  await page.waitForTimeout(150);
  await openHome(page);
  await expect(page.locator('[data-cgui="home-input"]').first()).toBeVisible({ timeout: 10_000 });
  expect(await page.locator('[data-testid="chat-width-handle-right"]').count(), '首页不应套用单窗格消息列拖柄').toBe(0);
});

test('T02 [B2 边界] 侧栏与右面板展开使单窗格可用宽度 < 720px 时聊天列自动收缩且零横向溢出', async ({ page }) => {
  await page.setViewportSize({ width: 1120, height: 840 });
  await openMainSession(page);

  // 打开右侧「文件」面板压缩主会话可用宽度至 < 720px
  await page.locator('aside').getByRole('button', { name: '文件', exact: true }).first().click();
  await expect(page.locator('[data-testid="right-panel-shell"]')).toBeVisible({ timeout: 8_000 });
  await page.waitForTimeout(200);

  const probe = await page.evaluate(() => {
    const zoom = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--ui-zoom')) || 1;
    const pane = document.querySelector('[data-testid="pane"]');
    const scroller = pane?.querySelector('[data-chat-scroll]') || pane;
    const col = pane?.querySelector('.chat-user-bubble')?.closest('[class*="max-w-[var(--content-max)]"]')
      || pane?.querySelector('[class*="max-w-[var(--content-max)]"]');
    const pr = pane ? pane.getBoundingClientRect() : null;
    const cr = col ? col.getBoundingClientRect() : null;
    return {
      paneLayoutW: pr ? Math.round(pr.width / zoom) : 0,
      colLayoutW: cr ? Math.round(cr.width / zoom) : 0,
      colRight: cr ? Math.round(cr.right) : 0,
      paneRight: pr ? Math.round(pr.right) : 0,
      scrollerOverflow: scroller ? scroller.scrollWidth - scroller.clientWidth : 0,
      docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    };
  });

  expect(probe.paneLayoutW, `压缩后单窗格可用布局宽应小于 720px，实测：${JSON.stringify(probe)}`).toBeLessThan(720);
  expect(probe.colLayoutW, `聊天列应随可用宽度自然收缩不超过窗格宽，实测：${JSON.stringify(probe)}`).toBeLessThanOrEqual(probe.paneLayoutW + 1);
  expect(probe.colRight, '聊天列右缘不得超出窗格右缘').toBeLessThanOrEqual(probe.paneRight + 2);
  expect(probe.scrollerOverflow, '消息流容器不得产生横向溢出滚动').toBeLessThanOrEqual(2);
  expect(probe.docOverflow, '页面文档不得产生横向溢出滚动').toBeLessThanOrEqual(2);
});

test('T03 [B3 持久化+边界] 拖拽右拖柄拉宽超过 820px 并刷新页面保持自定义宽度，双击恢复默认区间', async ({ page }) => {
  await page.setViewportSize({ width: 1720, height: 900 });
  await openMainSession(page);

  const rightHandle = page.locator('[data-testid="chat-width-handle-right"]').first();
  await expect(rightHandle, '单窗格应存在右侧列宽外挂拖柄').toBeVisible({ timeout: 8_000 });

  const before = await measureChatColumn(page);
  expect(before.colLayoutW, `初始默认宽度应在 720–820px，实测 ${before.colLayoutW}`).toBeGreaterThanOrEqual(720);
  expect(before.colLayoutW, `初始默认宽度应在 720–820px，实测 ${before.colLayoutW}`).toBeLessThanOrEqual(820);

  const box = await rightHandle.boundingBox();
  const sx = box.x + box.width / 2;
  const sy = box.y + Math.min(200, box.height / 2);
  await page.mouse.move(sx, sy);
  await page.mouse.down();
  await page.mouse.move(sx + 140, sy, { steps: 10 });
  await page.mouse.up();
  await page.waitForTimeout(200);

  const widened = await measureChatColumn(page);
  expect(widened.colLayoutW, `向右拖拽后列宽应明显突破 820px 默认上限（实测 ${widened.colLayoutW}px）`).toBeGreaterThan(860);
  expect(widened.colLayoutW, '拖拽宽度不得超过 1600px 上限').toBeLessThanOrEqual(1600);

  // 刷新后重开同一会话，验证用户自定义宽度持久化且不被新默认值覆盖
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(page.locator('[data-cgui="project-row"]').first()).toBeVisible({ timeout: 20_000 });
  await dismissOverlays(page);
  const projRow = page.locator('[data-cgui="project-row"]').first();
  if ((await projRow.getAttribute('aria-expanded')) !== 'true') await projRow.click();
  await page.locator('aside').getByRole('button', { name: /R324_MAIN_SESSION/ }).first().click();
  await expect(page.locator('.chat-user-bubble').first()).toBeVisible({ timeout: 15_000 });
  await page.waitForTimeout(150);

  const afterReload = await measureChatColumn(page);
  expect(afterReload.colLayoutW, '刷新后应保持用户拖宽后的宽度，不被 820px 默认值覆盖').toBeGreaterThan(860);
  expect(Math.abs(afterReload.colLayoutW - widened.colLayoutW), `刷新前后宽度偏差应 ≤ 6px（${widened.colLayoutW} vs ${afterReload.colLayoutW}）`).toBeLessThanOrEqual(6);

  // 双击拖柄恢复默认区间
  await page.locator('[data-testid="chat-width-handle-right"]').first().dblclick();
  await page.waitForTimeout(150);
  const reset = await measureChatColumn(page);
  expect(reset.colLayoutW, `双击复位后应回到 720–820px 区间，实测 ${reset.colLayoutW}`).toBeGreaterThanOrEqual(720);
  expect(reset.colLayoutW, `双击复位后应回到 720–820px 区间，实测 ${reset.colLayoutW}`).toBeLessThanOrEqual(820);
});

// ───────────────────────── 二、用户消息操作入口悬停显露（B4–B7） ─────────────────────────

async function readUserActionState(page) {
  return page.evaluate(() => {
    const bubble = document.querySelector('[data-cgui="message-user"], .chat-user-bubble');
    if (!bubble) return null;
    const readBtn = (sel) => {
      const btn = bubble.querySelector(sel);
      if (!btn) return null;
      // 检查自身与沿途至 bubble 之间的祖先 opacity 与 pointer-events（有效渲染态）
      let effOpacity = 1;
      let effPointer = 'auto';
      for (let el = btn; el && el !== bubble.parentElement; el = el.parentElement) {
        const cs = getComputedStyle(el);
        effOpacity *= parseFloat(cs.opacity);
        if (cs.pointerEvents === 'none') effPointer = 'none';
      }
      return {
        exists: true,
        opacity: Number(effOpacity.toFixed(3)),
        pointerEvents: effPointer,
      };
    };
    const metaNodes = [...bubble.querySelectorAll('span, div')].filter((el) => {
      if (el.children.length > 0) return false;
      const t = (el.textContent || '').trim();
      return t === '你' || /^\d{1,2}:\d{2}$/.test(t);
    }).map((el) => ({
      text: el.textContent.trim(),
      opacity: Number(parseFloat(getComputedStyle(el).opacity).toFixed(3)),
    }));
    return {
      metaNodes,
      rollback: readBtn('button[title="回滚 / 重新编辑"]'),
      fork: readBtn('button[title^="从这条消息分叉"]'),
      copy: readBtn('button[title="复制"]'),
    };
  });
}

test('T04 [B4+B5 主路径+无障碍] 桌面精细指针下用户消息静止隐藏操作钮且不拦指针，悬停与键盘聚焦显露可点，元信息常驻', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await openMainSession(page);

  // 将鼠标移到左上角远离用户消息的静止位置
  await page.mouse.move(10, 10);
  await page.waitForTimeout(250);

  const idle = await readUserActionState(page);
  expect(idle, '应定位到用户消息卡片').not.toBeNull();
  expect(idle.metaNodes.some((n) => n.text === '你' && n.opacity >= 0.9), `「你」应常驻可见：${JSON.stringify(idle.metaNodes)}`).toBe(true);
  expect(idle.metaNodes.some((n) => /^\d{1,2}:\d{2}$/.test(n.text) && n.opacity > 0.3), `发送时间应常驻可见：${JSON.stringify(idle.metaNodes)}`).toBe(true);

  for (const [k, btn] of [['回滚', idle.rollback], ['分叉', idle.fork], ['复制', idle.copy]]) {
    expect(btn, `用户消息应存在「${k}」按钮`).not.toBeNull();
    expect(btn.opacity, `静止态「${k}」按钮透明度应为 0，实测 ${btn.opacity}`).toBe(0);
    expect(btn.pointerEvents, `静止态「${k}」按钮不应拦截指针事件`).toBe('none');
  }

  // 悬停该用户消息卡片 → 三个操作按钮恢复清晰可见且可点击
  const bubble = page.locator('[data-cgui="message-user"], .chat-user-bubble').first();
  await bubble.hover();
  await page.waitForTimeout(250);
  const hovered = await readUserActionState(page);
  for (const [k, btn] of [['回滚', hovered.rollback], ['分叉', hovered.fork], ['复制', hovered.copy]]) {
    expect(btn.opacity, `悬停态「${k}」按钮应清晰显现，实测 ${btn.opacity}`).toBeGreaterThanOrEqual(0.55);
    expect(btn.pointerEvents, `悬停态「${k}」按钮应恢复可点击`).not.toBe('none');
  }
  // 悬停具体按钮达到完全不透明（opacity = 1）
  await bubble.locator('button[title="复制"]').first().hover();
  await page.waitForTimeout(150);
  const hoveredCopy = await readUserActionState(page);
  expect(hoveredCopy.copy.opacity, `悬停复制按钮本身时透明度应为 1，实测 ${hoveredCopy.copy.opacity}`).toBeGreaterThanOrEqual(0.95);

  // 鼠标移出后恢复隐藏，再用键盘焦点聚焦按钮 → 按钮显现可点
  await page.mouse.move(10, 10);
  await page.waitForTimeout(250);
  const afterLeave = await readUserActionState(page);
  expect(afterLeave.copy.opacity, '鼠标移出后操作按钮应恢复隐藏').toBe(0);

  await bubble.locator('button[title="复制"]').first().focus();
  await page.waitForTimeout(200);
  const focused = await readUserActionState(page);
  for (const [k, btn] of [['回滚', focused.rollback], ['分叉', focused.fork], ['复制', focused.copy]]) {
    expect(btn.opacity, `键盘聚焦操作组时「${k}」按钮应清晰显现，实测 ${btn.opacity}`).toBeGreaterThanOrEqual(0.55);
    expect(btn.pointerEvents, `键盘聚焦操作组时「${k}」按钮应可交互`).not.toBe('none');
  }
});

test('T05 [B6 状态保持+恢复] 回滚弹层展开且鼠标移入弹层期间按钮保持可见，按 Escape 与点外部关闭后恢复隐藏', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await openMainSession(page);

  const bubble = page.locator('[data-cgui="message-user"], .chat-user-bubble').first();
  await bubble.hover();
  await page.waitForTimeout(200);

  const rollbackBtn = bubble.locator('button[title="回滚 / 重新编辑"]').first();
  await rollbackBtn.click();
  const menuOption = page.getByRole('button', { name: /仅回退消息|编辑后重发|同时回退代码/ }).first();
  await expect(menuOption, '点击「回滚 / 重新编辑」应展开回滚弹层').toBeVisible({ timeout: 5_000 });

  // 将鼠标移入弹层选项内（离开消息操作组本身），触发按钮仍须维持可见
  const optBox = await menuOption.boundingBox();
  await page.mouse.move(optBox.x + optBox.width / 2, optBox.y + optBox.height / 2);
  await page.waitForTimeout(200);
  const duringMenu = await readUserActionState(page);
  expect(duringMenu.rollback.opacity, '回滚弹层展开期间触发按钮应维持可见').toBeGreaterThanOrEqual(0.55);
  expect(duringMenu.rollback.pointerEvents, '回滚弹层展开期间触发按钮应保持可交互').not.toBe('none');

  // 按 Escape 关闭弹层并移出鼠标 → 操作组恢复隐藏且不拦截指针
  await page.keyboard.press('Escape');
  await expect(menuOption).toBeHidden({ timeout: 5_000 });
  await page.mouse.move(10, 10);
  await page.evaluate(() => { if (document.activeElement instanceof HTMLElement) document.activeElement.blur(); });
  await page.waitForTimeout(250);
  const afterEsc = await readUserActionState(page);
  expect(afterEsc.rollback.opacity, 'Escape 关闭弹层并移出后操作组应恢复隐藏').toBe(0);
  expect(afterEsc.rollback.pointerEvents, 'Escape 关闭弹层并移出后应恢复不拦截指针').toBe('none');

  // 再次展开并通过点击外部空白关闭
  await bubble.hover();
  await page.waitForTimeout(200);
  await rollbackBtn.click();
  await expect(menuOption).toBeVisible({ timeout: 5_000 });
  await page.mouse.click(20, 20);
  await expect(menuOption).toBeHidden({ timeout: 5_000 });
  await page.evaluate(() => { if (document.activeElement instanceof HTMLElement) document.activeElement.blur(); });
  await page.waitForTimeout(250);
  const afterOutside = await readUserActionState(page);
  expect(afterOutside.rollback.opacity, '点击外部关闭弹层并移出后操作组应恢复隐藏').toBe(0);
  expect(afterOutside.rollback.pointerEvents, '点击外部关闭弹层并移出后应恢复不拦截指针').toBe('none');
});

test('T06 [B7 移动+触控边界] 移动端视口 (<768px) 与触控大屏 (hasTouch) 用户消息操作按钮默认常驻可见且可直接点触', async ({ browser }) => {
  // 1) 移动端视口 < 768px
  const mCtx = await browser.newContext({ baseURL: BASE, viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  try {
    const mPage = await mCtx.newPage();
    await openMainSession(mPage);
    await mPage.waitForTimeout(200);
    const mobileState = await readUserActionState(mPage);
    for (const [k, btn] of [['回滚', mobileState.rollback], ['分叉', mobileState.fork], ['复制', mobileState.copy]]) {
      expect(btn, `移动端应存在「${k}」按钮`).not.toBeNull();
      expect(btn.opacity, `移动端「${k}」按钮应默认常驻可见，实测 ${btn.opacity}`).toBeGreaterThanOrEqual(0.55);
      expect(btn.pointerEvents, `移动端「${k}」按钮应可直接点触`).not.toBe('none');
    }
    // 真实点击触发回滚菜单验证可点触
    await mPage.locator('[data-cgui="message-user"], .chat-user-bubble').first().locator('button[title="回滚 / 重新编辑"]').first().click();
    await expect(mPage.getByRole('button', { name: /仅回退消息|编辑后重发|同时回退代码/ }).first(), '移动端直接点击应能打开回滚菜单').toBeVisible({ timeout: 5_000 });
  } finally {
    await mCtx.close();
  }

  // 2) 触控大屏（宽视口 >= 768px + 粗指针/无悬停，如 iPad）
  const tCtx = await browser.newContext({ baseURL: BASE, viewport: { width: 1024, height: 768 }, hasTouch: true, isMobile: true });
  try {
    const tPage = await tCtx.newPage();
    await openMainSession(tPage);
    await tPage.waitForTimeout(200);
    const matchesCoarseOrNoHover = await tPage.evaluate(() =>
      window.matchMedia('(hover: none)').matches || window.matchMedia('(pointer: coarse)').matches);
    expect(matchesCoarseOrNoHover, '测试上下文应正确模拟触控大屏 (hover: none / pointer: coarse)').toBe(true);
    const tabletState = await readUserActionState(tPage);
    for (const [k, btn] of [['回滚', tabletState.rollback], ['分叉', tabletState.fork], ['复制', tabletState.copy]]) {
      expect(btn.opacity, `触控大屏「${k}」按钮应默认常驻可见，实测 ${btn.opacity}`).toBeGreaterThanOrEqual(0.55);
      expect(btn.pointerEvents, `触控大屏「${k}」按钮应可直接点触`).not.toBe('none');
    }
  } finally {
    await tCtx.close();
  }
});

// ───────────────────────── 三、用量行去线弱化（B8） ─────────────────────────

test('T07 [B8 主路径+悬停恢复] 单条助手回复与回合气泡底部用量行去顶线、静止弱化对比度、悬停恢复清晰，统计与悬停明细完整', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await openMainSession(page);
  await switchTheme(page, '浅色', '默认');

  const usageLines = page.locator('[data-cgui="usage-line"]');
  const count = await usageLines.count();
  expect(count, '演示会话应同时渲染回合气泡与单条助手回复两处 [data-cgui="usage-line"]').toBeGreaterThanOrEqual(2);

  await page.mouse.move(10, 10);
  await page.waitForTimeout(200);

  for (let i = 0; i < count; i += 1) {
    const line = usageLines.nth(i);
    await line.scrollIntoViewIfNeeded();
    await page.mouse.move(10, 10);
    await page.waitForTimeout(200);

    const idle = await line.evaluate((el) => {
      const cvs = document.createElement('canvas');
      cvs.width = 1; cvs.height = 1;
      const ctx = cvs.getContext('2d', { willReadFrequently: true });
      const norm = (c) => {
        ctx.clearRect(0, 0, 1, 1); ctx.fillStyle = '#000'; ctx.fillStyle = c; ctx.fillRect(0, 0, 1, 1);
        const d = ctx.getImageData(0, 0, 1, 1).data;
        return `rgba(${d[0]}, ${d[1]}, ${d[2]}, ${(d[3] / 255).toFixed(4)})`;
      };
      const cs = getComputedStyle(el);
      const mdP = document.querySelector('.markdown-content p');
      const tipParts = [el.getAttribute('title') || '', ...[...el.querySelectorAll('[title]')].map((n) => n.getAttribute('title') || '')];
      return {
        borderTopWidth: cs.borderTopWidth,
        opacity: parseFloat(cs.opacity),
        color: norm(cs.color),
        bodyBg: norm(getComputedStyle(document.body).backgroundColor),
        bodyTextColor: norm(mdP ? getComputedStyle(mdP).color : getComputedStyle(document.body).color),
        text: (el.innerText || '').trim(),
        hasAmount: Boolean(el.querySelector('[data-cgui="usage-amount"]')),
        amountText: (el.querySelector('[data-cgui="usage-amount"]')?.textContent || '').trim(),
        tips: tipParts.filter(Boolean).join('\n'),
      };
    });

    expect(parseFloat(idle.borderTopWidth), `第 ${i + 1} 条用量行不应有顶部分割横线，实际 borderTopWidth=${idle.borderTopWidth}`).toBe(0);
    expect(idle.text, `第 ${i + 1} 条用量行应保留「输入」计数`).toMatch(/输入\s*[\d,]+/);
    expect(idle.text, `第 ${i + 1} 条用量行应保留「输出」计数`).toMatch(/输出\s*[\d,]+/);
    expect(idle.hasAmount, `第 ${i + 1} 条用量行应保留金额节点 [data-cgui="usage-amount"]`).toBe(true);
    expect(idle.amountText, `第 ${i + 1} 条用量行金额文本应可读`).toMatch(/[¥￥$]\s*\d|未知|估算|—/);
    expect(idle.tips, `第 ${i + 1} 条用量行悬停提示应包含缓存明细与整轮命中率`).toMatch(/缓存命中/);
    expect(idle.tips, `第 ${i + 1} 条用量行悬停提示应包含整轮命中率`).toMatch(/整轮命中率/);

    const bodyBg = parseRgba(idle.bodyBg);
    const bodyTextCr = contrastRatio(parseRgba(idle.bodyTextColor), bodyBg);
    const idleFg = parseRgba(idle.color);
    const idleComp = compositeOver({ ...idleFg, a: idleFg.a * idle.opacity }, bodyBg);
    const idleCr = contrastRatio(idleComp, bodyBg);
    expect(idleCr, `第 ${i + 1} 条用量行静止态对比度(${idleCr.toFixed(2)})应低于正文对比度(${bodyTextCr.toFixed(2)})`).toBeLessThan(bodyTextCr * 0.75);

    // 悬停恢复正常对比度
    await line.hover();
    await page.waitForTimeout(250);
    const hovered = await line.evaluate((el) => {
      const cvs = document.createElement('canvas');
      cvs.width = 1; cvs.height = 1;
      const ctx = cvs.getContext('2d', { willReadFrequently: true });
      const norm = (c) => {
        ctx.clearRect(0, 0, 1, 1); ctx.fillStyle = '#000'; ctx.fillStyle = c; ctx.fillRect(0, 0, 1, 1);
        const d = ctx.getImageData(0, 0, 1, 1).data;
        return `rgba(${d[0]}, ${d[1]}, ${d[2]}, ${(d[3] / 255).toFixed(4)})`;
      };
      const cs = getComputedStyle(el);
      return { opacity: parseFloat(cs.opacity), color: norm(cs.color) };
    });
    const hoverFg = parseRgba(hovered.color);
    const hoverComp = compositeOver({ ...hoverFg, a: hoverFg.a * hovered.opacity }, bodyBg);
    const hoverCr = contrastRatio(hoverComp, bodyBg);
    expect(hoverCr, `第 ${i + 1} 条用量行悬停态对比度(${hoverCr.toFixed(2)})应高于静止态(${idleCr.toFixed(2)})`).toBeGreaterThan(idleCr + 0.3);
  }
});

// ───────────────────────── 四、三档圆角规范与玻璃/移动/皮肤兼容（B9–B10） ─────────────────────────

test('T08 [B9 主路径] 默认主题桌面端三档圆角精确统一：控件 6px、面板与卡片 8px、浮层下拉与会话/首页主输入区 12px', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await openMainSession(page);
  await switchTheme(page, '浅色', '默认');

  // 展开折叠组以露出工具卡片
  const groupHeads = page.locator('[data-work-group-head]');
  for (let i = 0; i < (await groupHeads.count()); i += 1) {
    const h = groupHeads.nth(i);
    if ((await h.getAttribute('aria-expanded')) !== 'true') await h.click().catch(() => {});
  }
  await page.waitForTimeout(150);

  const sessionRadii = await page.evaluate(() => {
    const rOf = (el) => (el ? parseFloat(getComputedStyle(el).borderTopLeftRadius) : null);
    const topBtn = document.querySelector('[data-cgui="topbar"] button');
    const modelSel = document.querySelector('[data-cgui="model-selector"] > button') || document.querySelector('[data-cgui="model-selector"]');
    const quickTile = [...document.querySelectorAll('aside button')].find((b) => (b.textContent || '').trim() === '文件');
    const toolCardHead = document.querySelector('[data-tool-card-head]');
    const toolCard = toolCardHead ? (toolCardHead.closest('[class*="rounded"]') || toolCardHead.parentElement) : null;
    const codeBlock = document.querySelector('pre[data-code-block]') || document.querySelector('pre');
    const composer = document.querySelector('[data-cgui="composer"]');
    return {
      topBtn: rOf(topBtn),
      modelSel: rOf(modelSel),
      quickTile: rOf(quickTile),
      toolCard: rOf(toolCard),
      codeBlock: rOf(codeBlock),
      composer: rOf(composer),
    };
  });

  expect(sessionRadii.topBtn, `顶栏交互按钮圆角应为 6px，实测 ${sessionRadii.topBtn}`).toBeCloseTo(6, 0);
  expect(sessionRadii.modelSel, `模型选择器圆角应为 6px，实测 ${sessionRadii.modelSel}`).toBeCloseTo(6, 0);
  expect(sessionRadii.quickTile, `快捷宫格瓷砖圆角应为 8px，实测 ${sessionRadii.quickTile}`).toBeCloseTo(8, 0);
  expect(sessionRadii.toolCard, `工具卡片圆角应为 8px，实测 ${sessionRadii.toolCard}`).toBeCloseTo(8, 0);
  expect(sessionRadii.codeBlock, `代码块圆角应为 8px，实测 ${sessionRadii.codeBlock}`).toBeCloseTo(8, 0);
  expect(sessionRadii.composer, `桌面会话主输入容器圆角应为 12px（非旧 26px/14px），实测 ${sessionRadii.composer}`).toBeCloseTo(12, 0);

  // 打开主题浮层下拉量取浮层圆角（12px）
  const themePop = await openThemePopover(page, '配色');
  const popRadius = await themePop.evaluate((el) => parseFloat(getComputedStyle(el).borderTopLeftRadius));
  expect(popRadius, `浮层下拉菜单圆角应为 12px，实测 ${popRadius}`).toBeCloseTo(12, 0);
  await closeThemePopover(page);

  // 切至首页量取首页主输入容器圆角（12px）
  // [data-cgui="home-input"] 挂在内层透明 <textarea> 上，向上定位包裹该输入控件的首个外框/背景卡片容器量取圆角
  await openHome(page);
  await switchTheme(page, '浅色', '默认');
  const homeInputBox = await page.locator('[data-cgui="home-input"]').first().evaluate((el) => {
    const hasVisibleBox = (node) => {
      const cs = getComputedStyle(node);
      const hasBorder = cs.borderTopStyle !== 'none' && parseFloat(cs.borderTopWidth) > 0
        && cs.borderTopColor !== 'rgba(0, 0, 0, 0)' && cs.borderTopColor !== 'transparent';
      const hasBg = cs.backgroundColor !== 'rgba(0, 0, 0, 0)' && cs.backgroundColor !== 'transparent';
      return hasBorder || hasBg;
    };
    let target = el;
    if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') {
      let cur = el.parentElement;
      for (let depth = 0; cur && cur !== document.body && depth < 6; depth += 1, cur = cur.parentElement) {
        if (hasVisibleBox(cur)) {
          target = cur;
          break;
        }
      }
    }
    const cs = getComputedStyle(target);
    return {
      tag: target.tagName,
      radius: parseFloat(cs.borderTopLeftRadius),
      borderTopWidth: cs.borderTopWidth,
      bg: cs.backgroundColor,
    };
  });
  expect(homeInputBox.radius, `桌面首页主输入容器圆角应为 12px（非旧 26px/14px），实测：${JSON.stringify(homeInputBox)}`).toBeCloseTo(12, 0);
});

test('T09 [B10 反向+兼容] 玻璃拟态（经典）浅/深保留原有圆角体系且浮层不透底，移动端输入区保持 22px 圆角', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await openMainSession(page);

  const groupHeads = page.locator('[data-work-group-head]');
  for (let i = 0; i < (await groupHeads.count()); i += 1) {
    const h = groupHeads.nth(i);
    if ((await h.getAttribute('aria-expanded')) !== 'true') await h.click().catch(() => {});
  }
  await page.waitForTimeout(150);

  for (const mode of ['浅色', '深色']) {
    await switchTheme(page, mode, '玻璃拟态(经典)');
    const glassRadii = await page.evaluate(() => {
      const rOf = (el) => (el ? parseFloat(getComputedStyle(el).borderTopLeftRadius) : null);
      const toolCardHead = document.querySelector('[data-tool-card-head]');
      const toolCard = toolCardHead ? (toolCardHead.closest('[class*="rounded"]') || toolCardHead.parentElement) : null;
      const codeBlock = document.querySelector('pre[data-code-block]') || document.querySelector('pre');
      const composer = document.querySelector('[data-cgui="composer"]');
      return {
        composer: rOf(composer),
        toolCard: rOf(toolCard),
        codeBlock: rOf(codeBlock),
      };
    });
    expect(glassRadii.composer, `玻璃拟态(经典) ${mode} 输入区应保留既有胶囊圆角（> 16px），实测 ${glassRadii.composer}`).toBeGreaterThan(16);
    expect(glassRadii.toolCard, `玻璃拟态(经典) ${mode} 工具卡圆角应保持 10px，实测 ${glassRadii.toolCard}`).toBeCloseTo(10, 0);
    expect(glassRadii.codeBlock, `玻璃拟态(经典) ${mode} 代码块圆角应保持 11px，实测 ${glassRadii.codeBlock}`).toBeCloseTo(11, 0);

    // 浮层下拉保持不透底
    const pop = await openThemePopover(page, '配色');
    const popBg = await normalizeColorInPage(page, await pop.evaluate((el) => getComputedStyle(el).backgroundColor));
    expect(parseRgba(popBg).a, `玻璃拟态(经典) ${mode} 浮层下拉背景不得透底，实测 ${popBg}`).toBeGreaterThanOrEqual(0.75);
    await closeThemePopover(page);
  }

  // 切回默认主题后缩至移动端视口 < 768px，验证移动端输入区保持 22px 圆角
  await switchTheme(page, '浅色', '默认');
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(200);
  const mobileComposerRadius = await page.locator('[data-cgui="composer"]').first().evaluate((el) => parseFloat(getComputedStyle(el).borderTopLeftRadius));
  expect(mobileComposerRadius, `移动端输入区圆角应保持 22px，实测 ${mobileComposerRadius}`).toBeCloseTo(22, 0);
});

test('T10 [皮肤兼容+错误契约] 自定义皮肤合法圆角变量覆写生效、非法长度被拒绝，浮层不透底且卸载后完全恢复', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await openMainSession(page);
  await switchTheme(page, '浅色', '默认');

  const importAndApplySkin = async (name, vars) => {
    const pop = await openThemePopover(page, '皮肤');
    await pop.getByRole('button', { name: /导入|生成/ }).first().click();
    const dialog = page.locator('[data-cgui-skin-dialog]');
    await expect(dialog).toBeVisible({ timeout: 8_000 });
    await dialog.getByRole('button', { name: /配置|JSON|粘贴皮肤/ }).first().click();
    await dialog.locator('input[maxlength="40"]').fill(name);
    const json = JSON.stringify({
      format: 'cgui-skin/1',
      name,
      light: { vars },
      dark: { vars },
    }, null, 2);
    await dialog.locator('textarea').first().fill(json);
    await dialog.getByRole('button', { name: '保存为皮肤' }).click();
    await expect(dialog).toContainText('已导入', { timeout: 10_000 });
    await dialog.locator('button').first().click();
    const sec = page.locator('[data-cgui-skin-section]');
    const card = sec.locator('div').filter({ hasText: name }).first();
    await expect(card).toBeVisible({ timeout: 8_000 });
    const applyBtn = card.getByRole('button', { name: '应用', exact: true }).first();
    await applyBtn.click();
    await page.waitForTimeout(200);
  };

  // 1) 合法皮肤变量覆写生效（强调色与圆角/背景）且浮层不透底
  await importAndApplySkin('R324合法皮肤', {
    '--color-accent': '#1D4ED8',
    '--radius-popover': '18px',
    '--radius-control': '9px',
  });
  const afterValid = await page.evaluate(() => ({
    accent: getComputedStyle(document.documentElement).getPropertyValue('--color-accent').trim().toUpperCase(),
    composerR: parseFloat(getComputedStyle(document.querySelector('[data-cgui="composer"]')).borderTopLeftRadius),
  }));
  expect(afterValid.accent, '合法自定义皮肤应覆写 --color-accent').toBe('#1D4ED8');
  expect(afterValid.composerR, '合法自定义皮肤对圆角变量的覆写应生效').toBeGreaterThanOrEqual(16);

  const popValid = await openThemePopover(page, '配色');
  const popValidBg = await normalizeColorInPage(page, await popValid.evaluate((el) => getComputedStyle(el).backgroundColor));
  expect(parseRgba(popValidBg).a, '自定义皮肤下浮层下拉背景不得透底').toBeGreaterThanOrEqual(0.75);
  await closeThemePopover(page);

  // 2) 非法长度/超范围值应被拒绝，不得破坏页面布局或注入样式
  await importAndApplySkin('R324非法皮肤', {
    '--radius-popover': '9999px; background: url(https://evil.example/x)',
    '--radius-control': '-50px',
    '--color-accent': '#059669',
  });
  const afterBad = await page.evaluate(() => ({
    composerR: parseFloat(getComputedStyle(document.querySelector('[data-cgui="composer"]')).borderTopLeftRadius),
    topBtnR: parseFloat(getComputedStyle(document.querySelector('[data-cgui="topbar"] button')).borderTopLeftRadius),
    styleAttr: document.documentElement.getAttribute('style') || '',
  }));
  expect(afterBad.composerR, `非法超范围圆角应被拒绝回退合理值，实测 ${afterBad.composerR}`).toBeLessThan(100);
  expect(afterBad.topBtnR, `非法负圆角应被拒绝，实测 ${afterBad.topBtnR}`).toBeGreaterThanOrEqual(0);
  expect(afterBad.styleAttr, '非法变量中的外部 url 不得写入 style 属性').not.toContain('evil.example');

  // 3) 卸载/取消皮肤后恢复默认且锚点完整
  const skinPop = await openThemePopover(page, '皮肤');
  const resetBtn = skinPop.getByRole('button', { name: /取消应用|卸载|恢复默认|停用/ }).first();
  if (await resetBtn.isVisible().catch(() => false)) {
    await resetBtn.click();
    await page.waitForTimeout(200);
  }
  await closeThemePopover(page);
  const anchorsOk = await page.evaluate(() =>
    ['topbar', 'theme-btn', 'sidebar', 'panel-dock', 'settings-btn', 'composer', 'badge-context']
      .every((k) => Boolean(document.querySelector(`[data-cgui="${k}"]`))));
  expect(anchorsOk, '全部核心 [data-cgui] 公共锚点应完好保留').toBe(true);
});

// ───────────────────────── 五、会话头瘦身、诊断收纳、剪贴板与告警（B11–B13） ─────────────────────────

test('T11 [B11 主路径+窄窗反向] 会话标题栏压缩为紧凑单行且不常驻 8 位号/消息数/命中率，超宽标题截断且多窗格极窄列不裁切右侧按钮', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await openMainSession(page);

  const headerInfo = await page.evaluate((shortId) => {
    const pane = document.querySelector('[data-testid="pane"]');
    const badge = pane?.querySelector('[data-cgui="badge-context"]');
    // 找到包含 badge-context 的会话标题栏容器（紧邻窗格顶部）
    let header = badge?.parentElement;
    while (header && header !== pane && header.getBoundingClientRect().width < pane.getBoundingClientRect().width * 0.6) {
      header = header.parentElement;
    }
    const text = (header?.innerText || '').trim();
    const hr = header ? header.getBoundingClientRect() : null;
    const zoom = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--ui-zoom')) || 1;
    const titleEl = [...(header?.querySelectorAll('span, h1, h2, h3, div, p') || [])]
      .find((el) => (el.textContent || '').includes('R324_MAIN_SESSION') && el.children.length === 0);
    const titleCs = titleEl ? getComputedStyle(titleEl) : null;
    const tr = titleEl ? titleEl.getBoundingClientRect() : null;
    return {
      text,
      hasShortId: text.includes(shortId),
      hasMsgCountText: /\d+\s*条消息/.test(text),
      hasMsgCountNode: Boolean(header?.querySelector('[data-cgui="message-count"]')),
      hasRecentHitRate: text.includes('最近API命中率'),
      headerLayoutH: hr ? Math.round(hr.height / zoom) : 0,
      titleFound: Boolean(titleEl),
      titleEllipsis: titleCs?.textOverflow === 'ellipsis' && titleCs?.overflow === 'hidden',
      titleLayoutH: tr ? Math.round(tr.height / zoom) : 0,
    };
  }, MAIN_SHORT_ID);

  expect(headerInfo.hasShortId, `会话标题栏不应常驻 8 位会话编号 (${MAIN_SHORT_ID})，实际标题栏文本：${headerInfo.text}`).toBe(false);
  expect(headerInfo.hasMsgCountText || headerInfo.hasMsgCountNode, `会话标题栏不应常驻消息总数，实际标题栏文本：${headerInfo.text}`).toBe(false);
  expect(headerInfo.hasRecentHitRate, `会话标题栏不应常驻「最近API命中率」，实际标题栏文本：${headerInfo.text}`).toBe(false);
  expect(headerInfo.headerLayoutH, `紧凑单行会话标题栏布局高度应 ≤ 52px，实测 ${headerInfo.headerLayoutH}px`).toBeLessThanOrEqual(52);
  expect(headerInfo.titleFound, '会话标题栏应显示会话标题').toBe(true);
  expect(headerInfo.titleLayoutH, `超宽标题应单行截断不折成多行，实测标题高度 ${headerInfo.titleLayoutH}px`).toBeLessThanOrEqual(32);

  // 切至 4 分屏极窄列：验证标题栏右侧操作按钮不被窗格右缘裁切
  const splitBtn = page.locator('[data-cgui="topbar"]').getByRole('button', { name: /分屏/ }).first();
  await splitBtn.click();
  const dlg = page.getByRole('dialog').filter({ hasText: '分屏数量' }).first();
  await expect(dlg).toBeVisible({ timeout: 5_000 });
  await dlg.getByRole('button', { name: '4', exact: true }).click();
  await page.waitForTimeout(250);

  const clipped = await page.evaluate(() => {
    const pane = document.querySelector('[data-testid="pane"][data-pane-index="0"]');
    if (!pane) return ['missing pane'];
    const pr = pane.getBoundingClientRect();
    const badge = pane.querySelector('[data-cgui="badge-context"]');
    let header = badge?.parentElement;
    while (header && header !== pane && header.getBoundingClientRect().width < pr.width * 0.6) {
      header = header.parentElement;
    }
    if (!header) return ['missing header'];
    const bad = [];
    for (const btn of header.querySelectorAll('button')) {
      const br = btn.getBoundingClientRect();
      if (br.width < 1 || br.height < 1) continue;
      if (br.right > pr.right + 2 || br.left < pr.left - 2) {
        bad.push({ label: (btn.innerText || btn.title || btn.getAttribute('aria-label') || '').trim(), brRight: Math.round(br.right), paneRight: Math.round(pr.right) });
      }
    }
    return bad;
  });
  expect(clipped, `多窗格极窄列下会话标题栏右侧按钮不得被裁切：${JSON.stringify(clipped)}`).toEqual([]);
});

test('T12 [B12 主路径+长会话+零用量态] 点开上下文徽章弹层完整展示 8 位编号、消息计数（含长会话悬停提示）、累计与最近命中率及无历史调用空态', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });

  // 1) 主演示会话：严格在弹层容器内部校验（杜绝被未迁走的标题栏文本蒙混过关）
  await openMainSession(page);
  const mainPopHandle = await openContextBadgePopover(page);
  const mainPopInfo = await page.evaluate((pop) => {
    if (!pop) return null;
    const mc = pop.querySelector('[data-cgui="message-count"]');
    return {
      text: (pop.innerText || '').trim(),
      hasMsgCount: Boolean(mc),
      msgCountText: (mc?.innerText || '').trim(),
    };
  }, mainPopHandle);
  expect(mainPopInfo, '点击 [data-cgui="badge-context"] 应展开「会话信息」弹层').not.toBeNull();
  expect(mainPopInfo.text, `「会话信息」弹层内部应包含 8 位会话编号 ${MAIN_SHORT_ID}，实际弹层文本：${mainPopInfo.text}`).toContain(MAIN_SHORT_ID);
  expect(mainPopInfo.hasMsgCount, `「会话信息」弹层内部应包含 [data-cgui="message-count"]，实际弹层文本：${mainPopInfo.text}`).toBe(true);
  expect(mainPopInfo.msgCountText, '弹层内消息计数应包含数字与「条」').toMatch(/\d+\s*条/);
  expect(mainPopInfo.text, '弹层内应包含「会话累计命中率」').toMatch(/会话累计命中率[^\d%—]{0,20}\d+(?:\.\d+)?\s*%/);
  expect(mainPopInfo.text, '弹层内应包含「最近API命中率」').toMatch(/最近API命中率[^\d%—]{0,20}\d+(?:\.\d+)?\s*%/);
  await page.keyboard.press('Escape');

  // 2) 长会话（260 条消息）：弹层内消息计数悬停提示应包含「已加载 N 条，共 260 条」
  await openSessionByPattern(page, /R324_LONG_SESSION/);
  const longPopHandle = await openContextBadgePopover(page);
  const longCountMeta = await page.evaluate((pop) => {
    if (!pop) return null;
    const mc = pop.querySelector('[data-cgui="message-count"]');
    return {
      hasMsgCount: Boolean(mc),
      text: (mc?.innerText || '').trim(),
      title: [mc?.getAttribute('title') || '', mc?.parentElement?.getAttribute('title') || ''].filter(Boolean).join(' '),
      popText: (pop.innerText || '').trim(),
    };
  }, longPopHandle);
  expect(longCountMeta && longCountMeta.hasMsgCount, `长会话弹层内应可见 [data-cgui="message-count"]，实测 ${JSON.stringify(longCountMeta)}`).toBe(true);
  expect(longCountMeta.text, `长会话消息计数应含总数 260，实测 ${JSON.stringify(longCountMeta)}`).toContain('260');
  expect(longCountMeta.title, `长会话消息计数悬停提示应为「已加载 N 条，共 260 条」，实测 ${JSON.stringify(longCountMeta)}`).toMatch(/已加载\s*\d+\s*条.*共\s*260\s*条/);
  await page.keyboard.press('Escape');

  // 3) 零用量/无历史 API 调用记录的种子会话：打开真实会话详情页，点开上下文徽章弹层校验 8 位编号、消息计数与「最近API命中率 —」
  await openSessionByPattern(page, /R324_ZERO_USAGE_SESSION/);
  await expect(page.locator('[data-cgui="badge-context"]').first(), '零用量会话详情页应提供上下文徽章入口').toBeVisible({ timeout: 10_000 });
  const zeroPopHandle = await openContextBadgePopover(page);
  const zeroPopInfo = await page.evaluate((pop) => {
    if (!pop) return null;
    const mc = pop.querySelector('[data-cgui="message-count"]');
    return {
      text: (pop.innerText || '').trim(),
      hasMsgCount: Boolean(mc),
      msgCountText: (mc?.innerText || '').trim(),
    };
  }, zeroPopHandle);
  expect(zeroPopInfo, '零用量会话点击上下文徽章应展开「会话信息」弹层').not.toBeNull();
  expect(zeroPopInfo.text, `零用量会话弹层顶部应显示 8 位编号 ${ZERO_USAGE_SHORT_ID}，实际：${zeroPopInfo.text}`).toContain(ZERO_USAGE_SHORT_ID);
  expect(zeroPopInfo.hasMsgCount, '零用量会话弹层内应显示消息计数 [data-cgui="message-count"]').toBe(true);
  expect(zeroPopInfo.msgCountText, '零用量会话弹层内消息计数应包含数字与「条」').toMatch(/\d+\s*条/);
  expect(zeroPopInfo.text, `无历史调用时「最近API命中率」应显示「—」，实际：${zeroPopInfo.text}`).toMatch(/最近API命中率\s*—/);
  expect(zeroPopInfo.text, '零用量会话弹层不得出现 NaN 或 Infinity').not.toMatch(/NaN|Infinity/);
});

test('T13 [B12 剪贴板兼容+失败错误契约] 弹层内复制完整会话编号成功显短暂勾选；复制失败不勾选、不关弹层且零异常', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });

  // 1) 正常复制（兼容非安全 HTTP 127.0.0.1：观测 clipboard.writeText 或 execCommand 捕获复制内容）
  await page.addInitScript(() => {
    window.__r324Copied = [];
    window.__r324ForceCopyFail = false;
    const origExec = document.execCommand?.bind(document);
    document.execCommand = function (cmd, ...rest) {
      if (cmd === 'copy') {
        if (window.__r324ForceCopyFail) return false;
        const active = document.activeElement;
        const text = (active && 'value' in active ? active.value : window.getSelection()?.toString()) || '';
        window.__r324Copied.push(text);
        return true;
      }
      return origExec ? origExec(cmd, ...rest) : false;
    };
    const fakeClipboard = {
      writeText: async (text) => {
        if (window.__r324ForceCopyFail) throw new DOMException('Denied', 'NotAllowedError');
        window.__r324Copied.push(String(text));
      },
    };
    try {
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: fakeClipboard });
    } catch { /* 忽略不可重定义环境，由 execCommand 分支观测 */ }
  });

  await openMainSession(page);
  const popHandle = await openContextBadgePopover(page);

  // 在「会话信息」弹层容器内定位 8 位编号所在的一键复制按钮（无论编号在按钮内还是紧邻复制图标按钮）
  const copyBtnHandle = await page.evaluateHandle(({ pop, shortId }) => {
    if (!pop) return null;
    const btns = [...pop.querySelectorAll('button')];
    const direct = btns.find((b) => (b.innerText || '').includes(shortId) || /复制.*(编号|ID|id|完整)|session/i.test(`${b.title || ''} ${b.getAttribute('aria-label') || ''}`));
    if (direct) return direct;
    const idNode = [...pop.querySelectorAll('*')].find((el) => el.children.length === 0 && (el.textContent || '').includes(shortId));
    if (idNode) {
      for (let p = idNode.parentElement; p && p !== pop; p = p.parentElement) {
        const b = p.querySelector('button');
        if (b) return b;
      }
    }
    return null;
  }, { pop: popHandle, shortId: MAIN_SHORT_ID });

  const copyBtnEl = copyBtnHandle.asElement();
  expect(copyBtnEl, `「会话信息」弹层内 ${MAIN_SHORT_ID} 处应存在一键复制完整会话编号按钮`).not.toBeNull();
  const beforeSnap = await copyBtnEl.evaluate((el) => ({ html: el.innerHTML, text: el.innerText.trim(), title: el.getAttribute('title') || '' }));

  await copyBtnEl.click();
  await page.waitForTimeout(150);
  const copied = await page.evaluate(() => window.__r324Copied);
  expect(copied, `点击复制应写入完整 36 位会话编号 ${MAIN_SID}，实际：${JSON.stringify(copied)}`).toContain(MAIN_SID);

  const afterSuccessSnap = await copyBtnEl.evaluate((el) => ({ html: el.innerHTML, text: el.innerText.trim(), title: el.getAttribute('title') || '' }));
  expect(
    afterSuccessSnap.html !== beforeSnap.html || /已复制/.test(afterSuccessSnap.text + afterSuccessSnap.title),
    `复制成功后按钮应显示勾选或已复制视觉反馈，前后：${JSON.stringify({ before: beforeSnap.text, after: afterSuccessSnap.text })}`,
  ).toBe(true);

  // 等待短暂勾选复位，再测复制失败错误路径
  await page.waitForTimeout(2200);
  await page.evaluate(() => {
    window.__r324Copied = [];
    window.__r324ForceCopyFail = true;
  });
  const preFailHtml = await copyBtnEl.evaluate((el) => el.innerHTML);
  await copyBtnEl.click();
  await page.waitForTimeout(200);

  const popStillConnected = await page.evaluate((pop) => Boolean(pop && pop.isConnected && pop.getBoundingClientRect().height > 40), popHandle);
  expect(popStillConnected, '复制失败时不得关闭「会话信息」弹层').toBe(true);
  const afterFailSnap = await copyBtnEl.evaluate((el) => ({ html: el.innerHTML, text: el.innerText.trim() }));
  expect(afterFailSnap.html, '复制失败时不得显示勾选成功反馈').toBe(preFailHtml);
  expect(afterFailSnap.text, '复制失败时不得显示「已复制」').not.toContain('已复制');
});

test('T14 [B13 告警直显] 存在用量字段异常时会话标题栏行内直接可见对应告警（未收进弹层）', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await openSessionByPattern(page, /R324_BAD_USAGE_SESSION/);

  // 未点击上下文徽章弹层，直接检查会话标题栏文本
  const headerText = await page.evaluate(() => {
    const pane = document.querySelector('[data-testid="pane"]');
    const badge = pane?.querySelector('[data-cgui="badge-context"]');
    let header = badge?.parentElement;
    while (header && header !== pane && header.getBoundingClientRect().width < pane.getBoundingClientRect().width * 0.6) {
      header = header.parentElement;
    }
    return (header?.innerText || '').trim();
  });
  expect(headerText, `未展开弹层时，会话标题栏应直接可见「用量字段异常」告警，实际标题栏：${headerText}`).toContain('用量字段异常');
});

// ───────────────────────── 六、核心交互控件两档高度统一（B14） ─────────────────────────

test('T15 [B14 主路径+移动端反向] 桌面核心控件统一 28px 高、输入区底部主操作钮统一 32px 高；移动端触控靶区不被缩窄', async ({ page }) => {
  await page.setViewportSize({ width: 1366, height: 900 });
  await openMainSession(page);

  // 打开右侧「文件」面板以量取右侧面板标题栏按钮
  await page.locator('aside').getByRole('button', { name: '文件', exact: true }).first().click();
  await expect(page.locator('[data-testid="right-panel-shell"]')).toBeVisible({ timeout: 8_000 });
  await page.waitForTimeout(150);

  const heights = await page.evaluate(() => {
    const zoom = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--ui-zoom')) || 1;
    const hOf = (el) => {
      if (!el) return null;
      const r = el.getBoundingClientRect();
      if (r.width < 1 || r.height < 1) return null;
      return Number((r.height / zoom).toFixed(1));
    };
    const labelOf = (el) => (el.innerText || el.getAttribute('aria-label') || el.getAttribute('title') || el.getAttribute('data-cgui') || el.getAttribute('data-testid') || '').replace(/\s+/g, ' ').trim().slice(0, 24);

    // 1) 顶栏控件按钮
    const topbarBtns = [...document.querySelectorAll('[data-cgui="topbar"] button')]
      .map((b) => ({ grp: 'topbar', label: labelOf(b), h: hOf(b) })).filter((x) => x.h !== null);

    // 2) 会话头右侧按钮（关闭此窗格 / 会话制品 / 更多会话操作）
    const pane = document.querySelector('[data-testid="pane"]');
    const moreChatBtn = pane?.querySelector('[data-testid="chat-header-more"]')
      || [...(pane?.querySelectorAll('button') || [])].find((b) => /更多会话操作/.test(b.getAttribute('title') || b.getAttribute('aria-label') || ''));
    const chatHeaderRightGroup = moreChatBtn?.parentElement;
    const chatHeaderBtns = [...(chatHeaderRightGroup?.querySelectorAll('button') || [])]
      .filter((b) => !b.closest('[role="dialog"]') && b.getBoundingClientRect().height > 10)
      .map((b) => ({ grp: 'chat-header-right', label: labelOf(b), h: hOf(b) })).filter((x) => x.h !== null);

    // 3) 侧栏「工作区」行 4 枚工具按钮 + 「更多」与「设置」
    const batchBtn = document.querySelector('[data-testid="sidebar-batch-delete-toggle"]');
    const wsToolbar = batchBtn?.parentElement;
    const wsBtns = [...(wsToolbar?.querySelectorAll('button') || [])]
      .map((b) => ({ grp: 'sidebar-ws', label: labelOf(b), h: hOf(b) })).filter((x) => x.h !== null);
    const settingsBtn = document.querySelector('[data-cgui="settings-btn"]');
    const moreBtn = [...document.querySelectorAll('aside button')].find((b) => /^更多$/.test((b.innerText || '').trim()) || /更多面板/.test(b.getAttribute('title') || ''));
    const sidebarAux = [settingsBtn, moreBtn].filter(Boolean)
      .map((b) => ({ grp: 'sidebar-aux', label: labelOf(b), h: hOf(b) })).filter((x) => x.h !== null);

    // 4) 右侧面板标题栏按钮（仅标题栏行内按钮：如「锁定当前项目」「收起面板」，不误采内容区列表行按钮）
    const rpShell = document.querySelector('[data-testid="right-panel-shell"]');
    const closePanelBtn = [...(rpShell?.querySelectorAll('button') || [])].find((b) => /收起面板/.test(`${b.title || ''} ${b.getAttribute('aria-label') || ''}`));
    const rpHeaderBtns = [...(closePanelBtn?.parentElement?.querySelectorAll('button') || [])]
      .map((b) => ({ grp: 'right-panel-header', label: labelOf(b), h: hOf(b) })).filter((x) => x.h !== null);

    // 5) 输入区上方状态药丸按钮（如「会话监控」等）及输入框内选择器
    const composer = document.querySelector('[data-cgui="composer"]');
    const pillRowBtns = [...(composer?.parentElement?.querySelectorAll('button') || [])]
      .filter((b) => !composer.contains(b) && b.getBoundingClientRect().width > 0 && b.getBoundingClientRect().top < composer.getBoundingClientRect().top)
      .map((b) => ({ grp: 'composer-pill', label: labelOf(b), h: hOf(b) })).filter((x) => x.h !== null);
    const composerSelectors = [
      document.querySelector('[data-cgui="model-selector"]'),
      document.querySelector('[data-cgui="effort-selector"]'),
      document.querySelector('[data-testid="permission-mode-selector"]'),
    ].filter(Boolean).map((b) => ({ grp: 'composer-selector', label: labelOf(b), h: hOf(b) })).filter((x) => x.h !== null);

    // 6) 输入区底部主操作钮（附件、旁问、发送等，32px 档）
    const primaryActionBtns = [...(composer?.querySelectorAll('button') || [])].filter((b) => {
      const t = `${b.getAttribute('data-cgui') || ''} ${b.getAttribute('aria-label') || ''} ${b.getAttribute('title') || ''} ${b.innerText || ''}`;
      return /aside-btn|queue-btn|move-to-bg-btn|stop-btn|附件|旁问|发送|入队|后台/.test(t)
        && !b.closest('[data-cgui="model-selector"], [data-cgui="effort-selector"], [data-testid="permission-mode-selector"]');
    }).map((b) => ({ grp: 'composer-primary', label: labelOf(b), h: hOf(b) })).filter((x) => x.h !== null);

    return {
      tier28: [...topbarBtns, ...chatHeaderBtns, ...wsBtns, ...sidebarAux, ...rpHeaderBtns, ...pillRowBtns, ...composerSelectors],
      tier32: primaryActionBtns,
      wsBtnCount: wsBtns.length,
      rpHeaderBtnCount: rpHeaderBtns.length,
    };
  });

  expect(heights.wsBtnCount, '侧栏「工作区」工具行应采集到 4 枚按钮').toBe(4);
  expect(heights.rpHeaderBtnCount, '右侧面板标题栏应采集到按钮').toBeGreaterThanOrEqual(2);
  expect(heights.tier28.length, '应采集到足够数量的 28px 档核心交互控件').toBeGreaterThanOrEqual(12);
  expect(heights.tier32.length, '应采集到输入区底部 32px 档主操作按钮').toBeGreaterThanOrEqual(2);

  const bad28 = heights.tier28.filter((x) => Math.abs(x.h - 28) > 1.2);
  expect(bad28, `桌面 28px 档核心交互控件高度应为 28px (±1px)，不达标：${JSON.stringify(bad28)}`).toEqual([]);

  const bad32 = heights.tier32.filter((x) => Math.abs(x.h - 32) > 1.2);
  expect(bad32, `桌面输入区底部主操作钮高度应为 32px (±1px)，不达标：${JSON.stringify(bad32)}`).toEqual([]);

  // 反向：切至移动端视口 < 768px，验证移动端输入区发送/附件等触控靶区不被缩窄至 < 32px
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(200);
  const mobileHeights = await page.evaluate(() => {
    const zoom = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--ui-zoom')) || 1;
    const composer = document.querySelector('[data-cgui="composer"]');
    return [...(composer?.querySelectorAll('button') || [])].filter((b) => {
      const t = `${b.getAttribute('aria-label') || ''} ${b.getAttribute('title') || ''} ${b.innerText || ''}`;
      return /发送|附件/.test(t) && b.getBoundingClientRect().width > 0;
    }).map((b) => ({
      label: (b.innerText || b.getAttribute('aria-label') || b.title || '').trim(),
      h: Number((b.getBoundingClientRect().height / zoom).toFixed(1)),
    }));
  });
  expect(mobileHeights.length, '移动端输入区应采集到主操作触控按钮').toBeGreaterThanOrEqual(1);
  for (const item of mobileHeights) {
    expect(item.h, `移动端触控按钮「${item.label}」高度不被缩窄（应 ≥ 32px），实测 ${item.h}px`).toBeGreaterThanOrEqual(31.5);
  }
});

// ───────────────────────── 七、侧栏与设置/右侧面板减线增白与 280px 窄宽（B15–B16） ─────────────────────────

test('T16 [B15 交互三态] 侧栏工作区 4 钮与左侧快捷宫格默认无硬外框/投影，悬停显柔和底色，激活显强调底色且保留无障碍与快捷键提示', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await openMainSession(page);
  await switchTheme(page, '浅色', '默认');
  await page.mouse.move(600, 10);
  await page.waitForTimeout(200);

  const readSurface = (locator) => locator.evaluate((el) => {
    const cvs = document.createElement('canvas');
    cvs.width = 1; cvs.height = 1;
    const ctx = cvs.getContext('2d', { willReadFrequently: true });
    const norm = (c) => {
      ctx.clearRect(0, 0, 1, 1); ctx.fillStyle = '#000'; ctx.fillStyle = c; ctx.fillRect(0, 0, 1, 1);
      const d = ctx.getImageData(0, 0, 1, 1).data;
      return { r: d[0], g: d[1], b: d[2], a: Number((d[3] / 255).toFixed(3)) };
    };
    const cs = getComputedStyle(el);
    return {
      bg: norm(cs.backgroundColor),
      borderW: parseFloat(cs.borderTopWidth),
      borderColor: norm(cs.borderTopColor),
      shadow: cs.boxShadow,
      title: el.getAttribute('title') || '',
      ariaPressed: el.getAttribute('aria-pressed'),
      ariaExpanded: el.getAttribute('aria-expanded'),
    };
  });

  // 1) 侧栏「工作区」多选按钮三态：默认无硬框无底色 → 悬停显柔和底色 → 点击激活显强调底色
  const batchBtn = page.locator('[data-testid="sidebar-batch-delete-toggle"]').first();
  await expect(batchBtn).toBeVisible();
  const wsIdle = await readSurface(batchBtn);
  expect(wsIdle.bg.a, `工作区工具按钮默认态背景应透明，实测 ${JSON.stringify(wsIdle.bg)}`).toBeLessThanOrEqual(0.02);
  expect(wsIdle.borderW === 0 || wsIdle.borderColor.a <= 0.02, `工作区工具按钮默认态不应有可见硬外框，实测 ${JSON.stringify(wsIdle)}`).toBe(true);

  await batchBtn.hover();
  await page.waitForTimeout(200);
  const wsHover = await readSurface(batchBtn);
  expect(wsHover.bg.a, `工作区工具按钮悬停应显现柔和底色，实测 ${JSON.stringify(wsHover.bg)}`).toBeGreaterThan(0.02);

  await batchBtn.click();
  await page.mouse.move(600, 10);
  await page.waitForTimeout(200);
  const wsActive = await readSurface(batchBtn);
  expect(wsActive.bg.a, `工作区工具按钮激活态应保留强调浅底，实测 ${JSON.stringify(wsActive.bg)}`).toBeGreaterThan(0.04);
  expect(wsActive.ariaPressed === 'true' || wsActive.title.length > 0, '激活态应保留无障碍状态或提示').toBe(true);
  // 退出多选模式恢复干净状态
  await batchBtn.click();
  await page.waitForTimeout(150);

  // 2) 左侧快捷宫格「文件」瓷砖三态：默认无硬边无投影 → 悬停显柔和边与底色 → 点击激活显强调色且保留快捷键提示
  const fileTile = page.locator('aside').getByRole('button', { name: '文件', exact: true }).first();
  await expect(fileTile).toBeVisible();
  await page.mouse.move(600, 10);
  await page.waitForTimeout(200);
  const tileIdle = await readSurface(fileTile);
  expect(tileIdle.shadow === 'none' || tileIdle.shadow === '', `快捷宫格默认态不应有阴影投影，实测 ${tileIdle.shadow}`).toBe(true);
  expect(tileIdle.borderW === 0 || tileIdle.borderColor.a <= 0.03, `快捷宫格默认态应隐去硬外描边，实测 ${JSON.stringify(tileIdle)}`).toBe(true);
  expect(tileIdle.title, '快捷宫格应保留快捷键提示').toMatch(/⌘|Ctrl|Alt|文件/);

  await fileTile.hover();
  await page.waitForTimeout(200);
  const tileHover = await readSurface(fileTile);
  expect(tileHover.bg.a > tileIdle.bg.a || tileHover.borderColor.a > tileIdle.borderColor.a, `快捷宫格悬停应显现柔和边界或底色，默认=${JSON.stringify(tileIdle)} 悬停=${JSON.stringify(tileHover)}`).toBe(true);

  await fileTile.click();
  await page.mouse.move(600, 10);
  await page.waitForTimeout(200);
  const tileActive = await readSurface(fileTile);
  expect(tileActive.bg.a, `快捷宫格激活态应呈强调底色，实测 ${JSON.stringify(tileActive.bg)}`).toBeGreaterThan(0.04);
});

test('T17 [B16 多主题+280px窄宽] 浅/深/经典玻璃主题下设置页分组卡片化与右面板减线，280px 窄宽零横向溢出零按钮挤压', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await openMainSession(page);

  for (const [mode, fam] of [['浅色', '默认'], ['深色', '默认'], ['浅色', '玻璃拟态(经典)']]) {
    await switchTheme(page, mode, fam);

    // 打开设置面板验证分组卡片化且拖窄至约 280px 无横向溢出
    await page.locator('[data-cgui="settings-btn"]').first().click();
    const shell = page.locator('[data-testid="right-panel-shell"]');
    await expect(shell, `${mode}/${fam} 打开设置后右侧面板应可见`).toBeVisible({ timeout: 8_000 });
    await expect(page.getByPlaceholder(/搜索设置/).first()).toBeVisible({ timeout: 8_000 });

    // 把右侧面板拖窄到接近 280px（若当前宽于 290px）
    const resizer = page.locator('[title*="拖动调节功能面板宽度"]').first();
    if (await resizer.isVisible().catch(() => false)) {
      const curW = await shell.evaluate((el) => parseFloat(getComputedStyle(el).width));
      const delta = Math.round(curW - 280);
      if (delta > 10) {
        const box = await resizer.boundingBox();
        const sx = box.x + box.width / 2;
        const sy = box.y + Math.min(180, box.height / 2);
        await page.mouse.move(sx, sy);
        await page.mouse.down();
        await page.mouse.move(sx + delta, sy, { steps: 8 });
        await page.mouse.up();
        await page.waitForTimeout(150);
      }
    }

    // 检查设置面板各 tab（常规/环境）在 ~280px 窄宽下的布局、卡片分组与零溢出
    const settingsAudit = await shell.evaluate((root) => {
      const rr = root.getBoundingClientRect();
      const header = root.firstElementChild;
      const headerBtns = [...(header?.querySelectorAll('button') || [])].filter((b) => b.getBoundingClientRect().width > 0);
      const clippedBtns = headerBtns.filter((b) => {
        const br = b.getBoundingClientRect();
        return br.right > rr.right + 2 || br.left < rr.left - 2 || br.width < 16 || br.height < 16;
      }).map((b) => (b.innerText || b.title || b.getAttribute('aria-label') || '').trim());

      const scrollContainers = [root, ...root.querySelectorAll('div, section')].filter((el) => {
        const cs = getComputedStyle(el);
        return (cs.overflowY === 'auto' || cs.overflowY === 'scroll') && el.clientHeight > 100;
      });
      const maxXOverflow = scrollContainers.reduce((mx, el) => Math.max(mx, el.scrollWidth - el.clientWidth), root.scrollWidth - root.clientWidth);

      // 分组卡片检查（非玻璃拟态下主要分区使用带圆角浅底卡片而非密集顶横线）
      const cardCount = [...root.querySelectorAll('section, div')].filter((el) => {
        const cs = getComputedStyle(el);
        const r = parseFloat(cs.borderTopLeftRadius);
        const bg = cs.backgroundColor;
        const rect = el.getBoundingClientRect();
        return rect.width > 180 && rect.height > 40 && r >= 7 && bg && bg !== 'rgba(0, 0, 0, 0)' && bg !== 'transparent';
      }).length;

      return {
        panelW: Math.round(parseFloat(getComputedStyle(root).width)),
        clippedBtns,
        maxXOverflow,
        cardCount,
      };
    });

    expect(settingsAudit.clippedBtns, `${mode}/${fam} 在 ${settingsAudit.panelW}px 窄宽下设置面板头按钮不得被挤压裁切`).toEqual([]);
    expect(settingsAudit.maxXOverflow, `${mode}/${fam} 在 ${settingsAudit.panelW}px 窄宽下设置面板不得出现横向溢出滚动，实测溢出 ${settingsAudit.maxXOverflow}px`).toBeLessThanOrEqual(4);
    expect(settingsAudit.cardCount, `${mode}/${fam} 设置页主要分区应以分组卡片呈现`).toBeGreaterThanOrEqual(1);

    // 切到右侧「文件」面板复核 280px 窄宽零溢出与标题栏按钮无挤压
    await page.locator('aside').getByRole('button', { name: '文件', exact: true }).first().click();
    await page.waitForTimeout(150);
    const fileAudit = await shell.evaluate((root) => {
      const rr = root.getBoundingClientRect();
      const header = root.firstElementChild;
      const clippedBtns = [...(header?.querySelectorAll('button') || [])].filter((b) => {
        const br = b.getBoundingClientRect();
        return br.width > 0 && (br.right > rr.right + 2 || br.left < rr.left - 2 || br.width < 16);
      }).length;
      return {
        xOverflow: root.scrollWidth - root.clientWidth,
        clippedBtns,
      };
    });
    expect(fileAudit.clippedBtns, `${mode}/${fam} 窄宽下右侧文件面板标题栏按钮不得挤压裁切`).toBe(0);
    expect(fileAudit.xOverflow, `${mode}/${fam} 窄宽下右侧文件面板不得横向溢出`).toBeLessThanOrEqual(4);
  }
});

// ───────────────────────── 八、窗口融合 Web 契约、冷启动底色与纯浏览器静默降级（B17–B20） ─────────────────────────

test('T18 [B17/B18 Web 可观测底限] 缩放 0.85/1.0/1.2/1.45 下顶栏保持 >= 36px 布局底限且 28px 控件无上下裁切可点击', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await openHome(page);

  for (const zoomVal of ['0.85', '1', '1.2', '1.45']) {
    await page.evaluate((z) => {
      document.documentElement.style.setProperty('--ui-zoom', z);
    }, zoomVal);
    await page.waitForTimeout(120);

    const check = await page.evaluate(() => {
      const zoom = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--ui-zoom')) || 1;
      const bar = document.querySelector('[data-cgui="topbar"]');
      if (!bar) return null;
      const br = bar.getBoundingClientRect();
      const barLayoutH = br.height / zoom;
      const clipped = [];
      for (const btn of bar.querySelectorAll('button')) {
        const r = btn.getBoundingClientRect();
        if (r.width < 1 || r.height < 1) continue;
        if (r.top < br.top - 1.5 || r.bottom > br.bottom + 1.5) {
          clipped.push({
            label: (btn.innerText || btn.getAttribute('aria-label') || btn.title || '').trim(),
            btnTop: Math.round(r.top),
            btnBottom: Math.round(r.bottom),
            barTop: Math.round(br.top),
            barBottom: Math.round(br.bottom),
          });
        }
      }
      // 纯浏览器环境左侧不应残留 78px macOS 交通灯留白
      const firstBtn = bar.querySelector('button');
      const leftGapLayout = firstBtn ? (firstBtn.getBoundingClientRect().left - br.left) / zoom : 0;
      return {
        barLayoutH: Number(barLayoutH.toFixed(1)),
        clipped,
        leftGapLayout: Number(leftGapLayout.toFixed(1)),
      };
    });

    expect(check, `缩放 ${zoomVal} 下顶栏应存在`).not.toBeNull();
    expect(check.barLayoutH, `缩放 ${zoomVal} 下顶栏布局高度应 ≥ 36px，实测 ${check.barLayoutH}px`).toBeGreaterThanOrEqual(35.5);
    expect(check.clipped, `缩放 ${zoomVal} 下顶栏内 28px 按钮不得发生上下裁切：${JSON.stringify(check.clipped)}`).toEqual([]);
    expect(check.leftGapLayout, `纯浏览器下顶栏左侧不应残留 78px 交通灯留白，实测 ${check.leftGapLayout}px`).toBeLessThan(48);
  }

  // 在 1.45 大字号下真实点击顶栏主题按钮验证可交互
  await page.locator('[data-cgui="theme-btn"]').first().click();
  await expect(page.locator('[role="tablist"]', { hasText: '配色' })).toBeVisible({ timeout: 5_000 });
});

test('T19 [B19 冷启动底色契约] 初始文档不含旧暖米 #FAF9F5，冷启动按系统明暗同步冷白 #FAFAFB / 深黑 #161619，反色已存主题挂载后即时同步', async ({ browser }) => {
  // 1) 静态入口 HTML 不含旧暖米底 #faf9f5
  const resp = await fetch(`${BASE}/`);
  expect(resp.status).toBe(200);
  const html = await resp.text();
  expect(html.toLowerCase(), '首页入口 HTML 不得包含旧暖米底 #faf9f5').not.toContain('#faf9f5');

  // 2) 系统浅色冷启动 → #FAFAFB；系统深色冷启动 → #161619
  for (const [scheme, expectedHex] of [['light', '#FAFAFB'], ['dark', '#161619']]) {
    const ctx = await browser.newContext({ baseURL: BASE, viewport: { width: 1280, height: 900 }, colorScheme: scheme });
    try {
      const page = await ctx.newPage();
      await stubUpdateEndpoints(page);
      await page.addInitScript(() => {
        localStorage.setItem('cgui-tour-seen', '1');
        localStorage.setItem('cgui-env-dismissed', '1');
      });
      await page.goto('/', { waitUntil: 'domcontentloaded' });
      await expect(page.locator('[data-cgui="topbar"]').first()).toBeVisible({ timeout: 15_000 });
      const bg = await normalizeColorInPage(page, await page.evaluate(() => getComputedStyle(document.body).backgroundColor));
      const hex = toHex(parseRgba(bg));
      expect(hex, `系统 ${scheme} 冷启动背景应为 ${expectedHex}，实测 ${hex}`).toBe(expectedHex);
      expect(hex, '冷启动绝不得出现旧暖米底 #FAF9F5').not.toBe('#FAF9F5');
    } finally {
      await ctx.close();
    }
  }

  // 3) 系统明暗与用户已保存主题明暗相反（系统深+已存浅 / 系统浅+已存深）：重载挂载后立即同步为应用已保存主题
  for (const [sysScheme, savedMode, expectedHex] of [['dark', '浅色', '#FAFAFB'], ['light', '深色', '#161619']]) {
    const revCtx = await browser.newContext({ baseURL: BASE, viewport: { width: 1280, height: 900 }, colorScheme: sysScheme });
    try {
      const page = await revCtx.newPage();
      await openHome(page);
      await switchTheme(page, savedMode, '默认');
      await page.reload({ waitUntil: 'domcontentloaded' });
      await expect(page.locator('[data-cgui="topbar"]').first()).toBeVisible({ timeout: 15_000 });
      const bgAfter = await normalizeColorInPage(page, await page.evaluate(() => getComputedStyle(document.body).backgroundColor));
      expect(toHex(parseRgba(bgAfter)), `系统 ${sysScheme} 下已存「${savedMode}」主题重载后应立即同步为 ${expectedHex}，实测 ${bgAfter}`).toBe(expectedHex);
    } finally {
      await revCtx.close();
    }
  }
});

test('T20 [B20 快切+静默降级] 纯浏览器快速切换明暗/跟随系统/命名主题并验证「深色→跟随系统」二次响应系统明暗变化，零报错零弹窗', async ({ browser }) => {
  const ctx = await browser.newContext({ baseURL: BASE, viewport: { width: 1280, height: 900 }, colorScheme: 'light' });
  try {
    const page = await ctx.newPage();
    const consoleErrors = [];
    const pageErrors = [];
    const dialogs = [];
    page.on('console', (msg) => { if (msg.type() === 'error') consoleErrors.push(msg.text()); });
    page.on('pageerror', (e) => pageErrors.push(String(e)));
    page.on('dialog', (d) => { dialogs.push(d.message()); d.dismiss().catch(() => {}); });

    await openHome(page);

    // 连续快速切换多种模式与深/浅命名主题
    const pop = await openThemePopover(page, '配色');
    const clicks = [
      ['深色', '默认'],
      ['浅色', '晴空'],
      ['深色', '靛青工坊'],
      ['跟随系统', '默认'],
      ['深色', '松烟苔绿'],
      ['跟随系统', '默认'],
    ];
    for (const [mode, fam] of clicks) {
      await pop.getByRole('button', { name: mode, exact: true }).click();
      await pop.getByRole('button', { name: fam, exact: true }).click();
    }
    await closeThemePopover(page);
    await page.waitForTimeout(200);

    // 验证当前处于「跟随系统」且跟随初始 light 系统外观
    const lumLight = relLum(parseRgba(await normalizeColorInPage(page, await page.evaluate(() => getComputedStyle(document.body).backgroundColor))));
    expect(lumLight, `切回「跟随系统」(当前系统浅色)后画布应为浅色，亮度=${lumLight.toFixed(3)}`).toBeGreaterThan(0.75);

    // 二次切换系统明暗为 dark，确认跟随系统重新响应系统变化
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.waitForTimeout(200);
    const lumDark = relLum(parseRgba(await normalizeColorInPage(page, await page.evaluate(() => getComputedStyle(document.body).backgroundColor))));
    expect(lumDark, `「深色 → 跟随系统」后系统切暗，画布应实时变暗，亮度=${lumDark.toFixed(3)}`).toBeLessThan(0.25);

    // 再切回系统浅色，确认双向响应
    await page.emulateMedia({ colorScheme: 'light' });
    await page.waitForTimeout(200);
    const lumLightAgain = relLum(parseRgba(await normalizeColorInPage(page, await page.evaluate(() => getComputedStyle(document.body).backgroundColor))));
    expect(lumLightAgain, `系统再次切亮，画布应实时恢复浅色，亮度=${lumLightAgain.toFixed(3)}`).toBeGreaterThan(0.75);

    expect(consoleErrors, `纯浏览器主题切换不得产生 console.error：${JSON.stringify(consoleErrors)}`).toEqual([]);
    expect(pageErrors, `纯浏览器主题切换不得产生 pageerror：${JSON.stringify(pageErrors)}`).toEqual([]);
    expect(dialogs, `纯浏览器主题切换不得弹出错误框：${JSON.stringify(dialogs)}`).toEqual([]);
  } finally {
    await ctx.close();
  }
});
