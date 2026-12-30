// r331 黑盒验收 · 第二段：右侧本地网页预览 + 悬停/划选加号 + 统一 1A 元素评论与安全对抗（T17–T28）
// 依据：.devflow/r331-embedded-web-preview-picker-接口.md（§3.1–§3.3, S5, S6, S9–S12, S15, S16）
// 支持 Chromium 与 WebKit（R331_BROWSER=webkit），零内部模块导入，仅经公开页面 DOM/ARIA/HTTP 驱动。
import fs from 'node:fs';
import path from 'node:path';
import { test as base, expect } from '@playwright/test';
import {
  WORKTREE,
  startIsolatedServer,
} from './helpers/harness.mjs';
import { startTargetSiteStub } from './helpers/target-site-stub.mjs';

const DIST_INDEX = path.join(WORKTREE, 'client', 'dist', 'index.html');
const MOD_KEY = process.platform === 'darwin' ? 'Meta' : 'Control';
const TINY_PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

let srv;
let target;

const test = base.extend({
  page: async ({ page }, use) => {
    const pageErrors = [];
    const nativeDialogs = [];
    const externalRequests = [];

    page.on('pageerror', (err) => pageErrors.push(String(err?.message || err)));
    page.on('dialog', async (dialog) => {
      nativeDialogs.push(`${dialog.type()}: ${dialog.message()}`);
      await dialog.dismiss().catch(() => {});
    });
    page.on('request', (req) => {
      const url = req.url();
      if (/^https?:\/\//i.test(url)) {
        if (!/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(\/|$)/i.test(url)) {
          externalRequests.push(`${req.method()} ${url}`);
        }
      }
    });

    await use(page);
    expect(nativeDialogs, '严禁触发浏览器原生 alert/confirm/prompt 弹窗').toEqual([]);
    expect(pageErrors, '页面运行期间不得出现未捕获异常 (pageerror)').toEqual([]);
    expect(externalRequests, '本地预览验收期间严禁发起任何外部公网 HTTP 请求').toEqual([]);
  },
});

test.beforeAll(async () => {
  expect(
    fs.existsSync(DIST_INDEX),
    `缺少前端产物 (${DIST_INDEX})，请先经 run.sh 或 cd client && npx vite build 构建`,
  ).toBe(true);
  srv = await startIsolatedServer({ tag: 'ui' });
  target = await startTargetSiteStub({ host: '127.0.0.1', appPort: srv.port });
});

test.afterAll(async () => {
  if (target) await target.close();
  if (srv) await srv.stop();
});

test.afterEach(async () => {
  if (srv) {
    await srv.api('DELETE', '/api/web-preview/session').catch(() => {});
  }
});

// ---------------------------------------------------------------------------
// 公开黑盒页面定位与交互辅助（仅依赖契约文案、ARIA 角色与既有公共 data-cgui）
// ---------------------------------------------------------------------------

async function bootApp(page) {
  await page.addInitScript(() => {
    try {
      localStorage.setItem('cgui-tour-seen', '1');
      localStorage.setItem('cgui-env-dismissed', '1');
    } catch { /* ignore */ }
  });
  for (const api of ['**/api/version-check', '**/api/claude-version-check']) {
    await page.route(api, (r) => r.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ hasUpdate: false, localBuild: true }),
    }));
  }
  await page.goto(srv.baseURL, { waitUntil: 'domcontentloaded' });
  await expect(page.locator('[data-cgui="panel-dock"]').first()).toBeVisible({ timeout: 25_000 });
  for (const label of ['稍后配置', '稍后', '以后再说', '关闭指引', '跳过', '知道了', '已知晓']) {
    const btn = page.getByRole('button', { name: label, exact: true }).first();
    if (await btn.isVisible().catch(() => false)) {
      await btn.click({ force: true }).catch(() => {});
      await page.waitForTimeout(100);
    }
  }
}

async function openSession(page, keyword = 'R331_SESSION_A') {
  await bootApp(page);
  const firstRow = page.locator('[data-cgui="session-row"]').first();
  if (!(await firstRow.isVisible().catch(() => false))) {
    const projRow = page.locator('[data-cgui="project-row"]').first();
    if (await projRow.isVisible().catch(() => false)) {
      await projRow.click();
      await page.waitForTimeout(150);
    }
  }
  const targetRow = page.locator('[data-cgui="session-row"]').filter({ hasText: keyword }).first();
  await expect(targetRow, `侧栏应展示预置演示会话 ${keyword}`).toBeVisible({ timeout: 15_000 });
  await targetRow.click();
  await expect(chatTextarea(page), '会话加载后主聊天输入框须可见').toBeVisible({ timeout: 15_000 });
}

function chatTextarea(page) {
  // 排除预览浮层内的评论输入框，取主聊天输入区 textarea
  return page.locator('textarea[placeholder*="发送"], textarea[placeholder*="输入"], textarea[data-cgui="chat-input"], main textarea').last();
}

async function openPreviewPanel(page) {
  const existingHeading = page.getByText('网页预览（本地开发服务）').first();
  if (!(await existingHeading.isVisible().catch(() => false))) {
    // 先查快捷面板直接按钮，否则展开「更多」菜单点击「预览」
    const directBtn = page.locator('[data-cgui="panel-dock"] button').filter({ hasText: /^预览$/ }).first();
    if (await directBtn.isVisible().catch(() => false)) {
      await directBtn.click();
    } else {
      const moreBtn = page.getByTestId('quick-panels-more')
        .or(page.getByRole('button', { name: /更多|展开其余工具/ }))
        .first();
      await expect(moreBtn, '左侧快捷面板应提供「更多」菜单入口').toBeVisible({ timeout: 10_000 });
      await moreBtn.click();
      const previewItem = page.getByRole('menuitem', { name: /预览/ })
        .or(page.getByRole('button', { name: /^预览|网页预览/ }))
        .first();
      await expect(previewItem, '「更多」菜单内须新增「预览」面板入口').toBeVisible({ timeout: 8_000 });
      await previewItem.click();
    }
  }
  await expect(
    page.getByText('网页预览（本地开发服务）').first(),
    '打开后须显示完整标题「网页预览（本地开发服务）」',
  ).toBeVisible({ timeout: 10_000 });
  return getPreviewPanel(page);
}

function getPreviewPanel(page) {
  return page
    .locator('aside, section, [role="region"], [data-cgui*="preview"], div')
    .filter({ hasText: '网页预览（本地开发服务）' })
    .filter({ has: page.locator('input') })
    .last();
}

function urlInputOf(panel) {
  return panel.locator('input[type="url"], input[type="text"], input:not([type])').first();
}

async function loadUrlInPreview(page, panel, targetUrl) {
  const input = urlInputOf(panel);
  await expect(input, '预览面板须提供地址输入框').toBeVisible({ timeout: 8_000 });
  await input.fill(targetUrl);
  await input.press('Enter');
  const iframe = panel.locator('iframe').first();
  await expect(iframe, `加载 ${targetUrl} 后须渲染预览 iframe`).toBeVisible({ timeout: 15_000 });
  await expect
    .poll(async () => (await iframe.getAttribute('src')) || '', { timeout: 15_000 })
    .toMatch(/^http:\/\/(\[::1\]|127\.0\.0\.1|localhost):\d+\//);
  const iframeSrc = await iframe.getAttribute('src');
  expect(new URL(iframeSrc).origin, 'iframe 必须运行在与父页面不同的隔离 proxyOrigin').not.toBe(srv.baseURL);
  return { iframe, frame: panel.frameLocator('iframe').first(), iframeSrc };
}

function pickerToggleBtn(panel) {
  return panel.getByRole('button', { name: /点选|标注/ }).first();
}

async function setPickerMode(panel, enable) {
  const btn = pickerToggleBtn(panel);
  await expect(btn, '工具栏须提供「点选/标注」开关按钮').toBeVisible({ timeout: 8_000 });
  const pressed = await btn.getAttribute('aria-pressed');
  const isOn = pressed === 'true';
  if (isOn !== enable) {
    await btn.click();
    await expect(btn).toHaveAttribute('aria-pressed', enable ? 'true' : 'false', { timeout: 5_000 });
  }
  return btn;
}

function inlinePopover(page) {
  return page
    .locator('[role="dialog"], form, div')
    .filter({ has: page.getByRole('button', { name: /直接填入输入框/ }) })
    .filter({ has: page.locator('textarea') })
    .last();
}

function inlinePopoverTextarea(page) {
  return inlinePopover(page).locator('textarea').first();
}

async function hoverAndOpenComment(page, panel, frame, elementSelector) {
  const el = frame.locator(elementSelector).first();
  await expect(el, `预览页内元素 ${elementSelector} 须可见`).toBeVisible({ timeout: 10_000 });
  await el.scrollIntoViewIfNeeded();
  await el.hover();
  await page.waitForTimeout(150);

  // 优先点击页面内浮现的 + 按钮，若未暴露为独立可点击角色则按契约直接点击被框选元素
  const plusInFrame = frame.getByRole('button', { name: /^\+|添加评论|评论/ }).first();
  const plusInHost = panel.getByRole('button', { name: /^\+|添加评论/ }).first();
  if (await plusInFrame.isVisible().catch(() => false)) {
    await plusInFrame.click();
  } else if (await plusInHost.isVisible().catch(() => false)) {
    await plusInHost.click();
  } else {
    await el.click();
  }
  const pop = inlinePopover(page);
  await expect(pop, `点击 ${elementSelector} 的 + 或元素后须就地弹出 1A 评论浮层`).toBeVisible({ timeout: 8_000 });
  return pop;
}

async function selectTextRangeInFrame(page, frame, selector) {
  const el = frame.locator(selector).first();
  await expect(el).toBeVisible({ timeout: 10_000 });
  await el.scrollIntoViewIfNeeded();

  const box = await el.boundingBox();
  expect(box && box.width > 0 && box.height > 0, `元素 ${selector} 须具备有效可视区域`).toBe(true);

  // 仅用 Range 做只读几何测量（不操作 Selection、不派发合成事件），精准定位首行可见文字坐标
  const rel = await el.evaluate((node) => {
    const elRect = node.getBoundingClientRect();
    const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
    let textRect = null;
    while (walker.nextNode()) {
      const tn = walker.currentNode;
      if (!tn.nodeValue || !tn.nodeValue.trim()) continue;
      const r = document.createRange();
      r.selectNodeContents(tn);
      for (const cr of r.getClientRects()) {
        if (cr.width > 2 && cr.height > 2) {
          textRect = { left: cr.left, top: cr.top, width: cr.width, height: cr.height };
          break;
        }
      }
      if (textRect) break;
    }
    const targetRect = textRect || {
      left: elRect.left,
      top: elRect.top,
      width: elRect.width,
      height: elRect.height,
    };
    return {
      elWidth: elRect.width,
      elHeight: elRect.height,
      dx: targetRect.left - elRect.left,
      dy: targetRect.top - elRect.top,
      width: targetRect.width,
      height: targetRect.height,
    };
  });

  const scaleX = rel.elWidth > 0 ? box.width / rel.elWidth : 1;
  const scaleY = rel.elHeight > 0 ? box.height / rel.elHeight : 1;
  const textLeft = box.x + rel.dx * scaleX;
  const textTop = box.y + rel.dy * scaleY;
  const textW = Math.max(24, rel.width * scaleX);
  const textH = Math.max(8, rel.height * scaleY);

  // 起点与终点控制在首行文字内部中前段，避免拖出右侧边界或误触元素右上角悬停「+」按钮
  const dragSpan1 = Math.min(Math.max(48, textW * 0.45), Math.max(16, textW - 24));
  const dragSpan2 = Math.min(Math.max(36, textW * 0.35), Math.max(14, textW - 32));
  const attempts = [
    {
      startX: textLeft + Math.min(8, textW * 0.08),
      endX: textLeft + Math.min(8, textW * 0.08) + dragSpan1,
      midY: textTop + textH * 0.5,
    },
    {
      startX: textLeft + Math.min(14, textW * 0.12),
      endX: textLeft + Math.min(14, textW * 0.12) + dragSpan2,
      midY: textTop + textH * 0.45,
    },
  ];

  let selected = '';
  for (const { startX, endX, midY } of attempts) {
    await page.mouse.move(startX, midY);
    await page.mouse.down();
    await page.mouse.move(endX, midY, { steps: 8 });
    await page.mouse.up();
    await page.waitForTimeout(80);
    selected = await frame.locator('body').evaluate(() => (window.getSelection()?.toString() || '').trim());
    if (selected.length > 0) break;
  }

  expect(selected.length, `真实鼠标拖拽须在 ${selector} 内划中非空文字`).toBeGreaterThan(0);
  return selected;
}

function assertAllCodeFencesClosed(text) {
  const lines = String(text || '').split('\n');
  let openFenceLen = 0;
  for (const line of lines) {
    const m = line.match(/^\s*(`{3,})/);
    if (!m) continue;
    const len = m[1].length;
    if (openFenceLen === 0) {
      openFenceLen = len;
    } else if (len >= openFenceLen && line.trim() === '`'.repeat(len)) {
      openFenceLen = 0;
    }
  }
  expect(openFenceLen, '回填文本中全部 Markdown 代码围栏必须成对完整闭合').toBe(0);
}

function hasEmojiChar(str) {
  return /\p{Extended_Pictographic}/u.test(String(str || ''));
}

// ---------------------------------------------------------------------------
// 测试用例 T17–T28
// ---------------------------------------------------------------------------

test('T17 [§3.1, §3.2] 左侧「更多」预览入口、空态/历史、非法与受保护端口前端拦截、IME 与 Esc 保护', async ({ page }) => {
  await openSession(page, 'R331_SESSION_A');
  const panel = await openPreviewPanel(page);

  // 1. 空态安全说明、常见本地端口快捷填入项，且未自动加载 iframe
  await expect(panel).toContainText(/localhost|127\.0\.0\.1|本机|本地/);
  expect(await panel.locator('iframe').count(), '空态未点击前不得主动加载 iframe').toBe(0);
  expect(hasEmojiChar(await panel.innerText()), '预览面板界面严禁使用 emoji 图标').toBe(false);

  // 2. 非法地址与受保护端口在前端直接拦截提示，不建活跃会话
  const input = urlInputOf(panel);
  await input.fill('https://example.com');
  await input.press('Enter');
  await expect(panel).toContainText(/仅允许|不支持|受限|禁止|非法|http/i, { timeout: 6_000 });
  expect((await srv.api('GET', '/api/web-preview/status')).json.active, '非法地址不得建立后端代理会话').toBe(false);

  await input.fill('http://localhost:6677/');
  await input.press('Enter');
  await expect(panel).toContainText(/受保护|禁止|端口|拦截/i, { timeout: 6_000 });
  expect((await srv.api('GET', '/api/web-preview/status')).json.active, '受保护端口不得建立后端代理会话').toBe(false);

  // 3. 输入法组字 keyCode=229 按 Enter 不得提前触发加载
  await input.fill(target.localhostOrigin);
  await input.evaluate((el) => {
    const ev = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
    Object.defineProperty(ev, 'keyCode', { value: 229 });
    el.dispatchEvent(ev);
  });
  await page.waitForTimeout(250);
  expect((await srv.api('GET', '/api/web-preview/status')).json.active, 'IME 组字 Enter 不得触发建连').toBe(false);

  // 4. 正常按 Enter 加载目标站点并渲染页面正文
  const { frame } = await loadUrlInPreview(page, panel, target.localhostOrigin);
  await expect(frame.locator('#hero-title')).toContainText('R331_TARGET_HOME', { timeout: 10_000 });

  // 5. 修改地址栏草稿后按 Esc 还原为已加载地址（不触发主会话异常）
  const loadedVal = await input.inputValue();
  await input.fill('http://localhost:9999/unsaved');
  await input.press('Escape');
  await expect(input).toHaveValue(loadedVal);
});

test('T18 [§3.2] SPA 路由同步、历史栈后退/前进不重复压栈、四档视口等比缩放与重置销毁', async ({ page }) => {
  await openSession(page, 'R331_SESSION_A');
  const panel = await openPreviewPanel(page);
  const { frame } = await loadUrlInPreview(page, panel, target.localhostOrigin);
  const input = urlInputOf(panel);

  // 1. 页面内 SPA pushState -> 地址栏同步含查询串与 #hash
  await frame.locator('#spa-push-btn').click();
  await expect(input).toHaveValue(/\/dashboard\?tab=2#metrics/, { timeout: 8_000 });

  // 2. 页面内 SPA replaceState -> 地址栏同步更新
  await frame.locator('#spa-replace-btn').click();
  await expect(input).toHaveValue(/\/settings#profile/, { timeout: 8_000 });

  // 3. 面板后退与前进：后退回首页，前进回 /settings#profile（不重复压栈、不误清前进栈）
  const backBtn = panel.getByRole('button', { name: /后退|返回/ }).first();
  const fwdBtn = panel.getByRole('button', { name: /前进/ }).first();
  await expect(backBtn).toBeEnabled({ timeout: 5_000 });
  await backBtn.click();
  await expect(input).toHaveValue(new RegExp(`localhost:${target.port}/?$`), { timeout: 8_000 });

  await expect(fwdBtn).toBeEnabled({ timeout: 5_000 });
  await fwdBtn.click();
  await expect(input).toHaveValue(/\/settings#profile/, { timeout: 8_000 });

  const openMoreIfNeeded = async (locatorInPanel, locatorInMenu) => {
    if (await locatorInPanel.isVisible().catch(() => false)) return locatorInPanel;
    const moreBtn = panel.locator('[data-testid="browser-more-menu-btn"]').first();
    await expect(moreBtn, '须提供 ⋯ 溢出菜单按钮 browser-more-menu-btn').toBeVisible({ timeout: 6_000 });
    await moreBtn.click();
    const menu = page.locator('[data-testid="browser-more-menu"]').first();
    await expect(menu).toBeVisible({ timeout: 6_000 });
    return locatorInMenu(menu);
  };

  // 4. 「浏览器打开」按钮对合法已加载地址可用（r362 收纳进 ⋯ 溢出菜单）
  const openExtBtn = await openMoreIfNeeded(
    panel.getByRole('button', { name: /浏览器打开|外部打开|系统.*浏览器/ })
      .or(panel.getByRole('link', { name: /浏览器打开|外部打开/ })).first(),
    (menu) => menu.locator('button, a, [role="menuitem"]').filter({ hasText: /浏览器打开|外部打开|系统默认浏览器/ }).first(),
  );
  await expect(openExtBtn).toBeVisible();
  if (await page.locator('[data-testid="browser-more-menu"]').first().isVisible().catch(() => false)) {
    await page.keyboard.press('Escape');
  }

  // 5. 四档视口切换：自适应 / 桌面 1280 / 平板 / 手机，面板无多余横向溢出（r362 收纳进 ⋯ 溢出菜单）
  for (const [testId, label] of [
    ['browser-viewport-desktop', /桌面\s*1280|1280/],
    ['browser-viewport-tablet', /平板|768/],
    ['browser-viewport-mobile', /手机|375/],
    ['browser-viewport-auto', /自适应/],
  ]) {
    const vpBtn = await openMoreIfNeeded(
      panel.locator(`[data-testid="${testId}"]`).or(panel.getByRole('button', { name: label })).first(),
      (menu) => menu.locator(`[data-testid="${testId}"]`).or(menu.getByRole('button', { name: label })).first(),
    );
    await expect(vpBtn, `须提供视口档位按钮 ${label}`).toBeVisible();
    await vpBtn.click();
    await page.waitForTimeout(150);
    const overflow = await panel.evaluate((el) => el.scrollWidth - el.clientWidth);
    expect(overflow, `切换至视口 ${label} 后预览面板不得产生横向溢出`).toBeLessThanOrEqual(2);
  }

  // 6. 点击「重置」销毁代理并回到空态（r362 收纳进 ⋯ 溢出菜单）
  const resetBtn = await openMoreIfNeeded(
    panel.getByRole('button', { name: /重置/ }).first(),
    (menu) => menu.locator('[data-testid="mb-close-btn"]').or(menu.locator('button, [role="menuitem"]').filter({ hasText: /重置|关闭/ })).first(),
  );
  await expect(resetBtn).toBeVisible();
  await resetBtn.click();
  await expect.poll(async () => (await srv.api('GET', '/api/web-preview/status')).json.active, { timeout: 8_000 }).toBe(false);
  expect(await panel.locator('iframe').count()).toBe(0);
});

test('T19 [§3.3, S16-①] 点选/标注悬停浮标与 + 按钮、统一 1A 评论浮层（IME/Shift+Enter/同元素多标记错开）与单条直填', async ({ page }) => {
  await openSession(page, 'R331_SESSION_A');
  const ta = chatTextarea(page);
  await ta.fill('既有草稿内容：');

  const panel = await openPreviewPanel(page);
  const { frame } = await loadUrlInPreview(page, panel, target.localhostOrigin);
  await setPickerMode(panel, true);

  // 1. 悬停带恶意 data-xss 属性的标题，验证零 XSS 执行且面板底部状态条/页面浮标出现
  const hero = frame.locator('#hero-title');
  await hero.hover();
  await page.waitForTimeout(150);
  const xssTriggered = await frame.locator('body').evaluate(() => Boolean(window.__r331Xss));
  expect(xssTriggered, '纯文本标签尺寸浮标严禁触发 HTML/XSS 执行').toBe(false);
  await expect(panel).toContainText(/h1|#hero-title|×|x/i);

  // 2. 点击打开就地评论浮层：测 Shift+Enter 换行、IME Enter 不提交、普通 Enter 加入评论单（不退出标注模式）
  const pop1 = await hoverAndOpenComment(page, panel, frame, '#hero-title');
  const popTa = inlinePopoverTextarea(page);
  await popTa.fill('第一行标题修改建议');
  await popTa.press('Shift+Enter');
  await popTa.type('第二行补充说明');
  await expect(popTa).toHaveValue(/第一行标题修改建议\n第二行补充说明/);

  // 输入法组字 keyCode=229 Enter 不得提前提交
  await popTa.evaluate((el) => {
    const ev = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
    Object.defineProperty(ev, 'keyCode', { value: 229 });
    el.dispatchEvent(ev);
  });
  await expect(pop1).toBeVisible();

  await popTa.press('Enter');
  await expect(pop1).toBeHidden({ timeout: 6_000 });
  await expect(pickerToggleBtn(panel), '加入评论单后须保持标注模式不打断').toHaveAttribute('aria-pressed', 'true');
  await expect(panel).toContainText(/#?1/);

  // 3. 同一元素添加第 2 条评论：验证 #1 / #2 标记水平错开不重叠
  const pop2 = await hoverAndOpenComment(page, panel, frame, '#hero-title');
  await inlinePopoverTextarea(page).fill('同元素第二条批注');
  await pop2.getByRole('button', { name: /加入评论单/ }).first().click();
  await expect(pop2).toBeHidden({ timeout: 6_000 });

  const badge1 = frame.getByText('#1', { exact: true }).first();
  const badge2 = frame.getByText('#2', { exact: true }).first();
  if ((await badge1.isVisible().catch(() => false)) && (await badge2.isVisible().catch(() => false))) {
    const b1 = await badge1.boundingBox();
    const b2 = await badge2.boundingBox();
    expect(b1 && b2 && Math.abs(b1.x - b2.x) >= 6, '同一元素多条 #N 标记须水平错开不重叠').toBe(true);
  }

  // 4. 另一元素点击「直接填入输入框」：追加至主聊天输入框、保留既有草稿、绝不自动发送、且不清空评论单
  const pop3 = await hoverAndOpenComment(page, panel, frame, '#hero-subtitle');
  await inlinePopoverTextarea(page).fill('副标题行高建议改为 1.8');
  await pop3.getByRole('button', { name: /直接填入输入框/ }).first().click();
  await expect(pop3).toBeHidden({ timeout: 6_000 });

  const chatVal = await ta.inputValue();
  expect(chatVal, '单条直填须保留聊天输入框既有草稿').toContain('既有草稿内容：');
  expect(chatVal, '单条直填须包含用户批注').toContain('副标题行高建议改为 1.8');
  expect(chatVal, '单条直填须包含元素定位选择器').toMatch(/#hero-subtitle|hero-subtitle/);
  await expect(panel, '单条直填不得清空已有 2 条评论单').toContainText(/2\s*条|共\s*2/);
});

test('T20 [§3.3, S16-①] 文字划选出 +（抑制容器点击）、滚动夹紧保草稿、Esc 与焦点精准回归', async ({ page }) => {
  await openSession(page, 'R331_SESSION_A');
  const panel = await openPreviewPanel(page);
  const { frame } = await loadUrlInPreview(page, panel, target.localhostOrigin);
  await setPickerMode(panel, true);

  // 1. 段落划选文字：释放鼠标时不得误触发容器点击弹出评论框，且出现划选 + 按钮
  await selectTextRangeInFrame(page, frame, '#select-para');
  await page.waitForTimeout(200);
  expect(await inlinePopover(page).isVisible().catch(() => false), '划选后须抑制后续容器点击，未点 + 不得直接弹窗').toBe(false);

  const selPlus = frame.getByRole('button', { name: /^\+|添加评论|评论/ }).first()
    .or(panel.getByRole('button', { name: /^\+|添加评论/ }).first())
    .first();
  await expect(selPlus, '划选文本后须浮出 + 按钮').toBeVisible({ timeout: 6_000 });
  await selPlus.click();

  const pop = inlinePopover(page);
  await expect(pop).toBeVisible({ timeout: 6_000 });
  const popTa = inlinePopoverTextarea(page);
  await popTa.fill('划选草稿保留校验_DRAFT_KEEP');

  // 2. 滚动预览页并切换视口期间：草稿不丢，浮层仍四边夹紧在可视视口内
  await frame.locator('body').evaluate(() => window.scrollTo(0, 320));
  await page.waitForTimeout(200);
  await expect(popTa).toHaveValue('划选草稿保留校验_DRAFT_KEEP');
  const popBox = await pop.boundingBox();
  const vp = page.viewportSize();
  expect(popBox, '滚动后就地评论浮层仍须保持可见与有效几何尺寸').not.toBeNull();
  expect(popBox.x >= 0 && popBox.y >= 0 && popBox.x + popBox.width <= vp.width + 2 && popBox.y + popBox.height <= vp.height + 2, '浮层须四边夹紧在可视容器内不越界').toBe(true);

  // 3. 按 Esc 取消关闭浮层：焦点回归「点选/标注」按钮，且标注模式保持开启
  await popTa.press('Escape');
  await expect(pop).toBeHidden({ timeout: 5_000 });
  await expect(pickerToggleBtn(panel)).toHaveAttribute('aria-pressed', 'true');
  await expect(pickerToggleBtn(panel), '从预览页打开的评论框关闭后焦点须回归「点选/标注」按钮').toBeFocused({ timeout: 5_000 });

  // 4. 加入一条评论，再从底部评论单列表打开编辑并按 Esc 关闭 -> 焦点回归列表项按钮
  const popAdd = await hoverAndOpenComment(page, panel, frame, '#select-heading');
  await inlinePopoverTextarea(page).fill('待从列表编辑的评论条目');
  await inlinePopoverTextarea(page).press('Enter');
  await expect(popAdd).toBeHidden();

  const listTrigger = panel.getByRole('button', { name: /待从列表编辑的评论条目|#1/ }).first();
  if (!(await listTrigger.isVisible().catch(() => false))) {
    const expandBtn = panel.getByRole('button', { name: /展开|评论单|1\s*条/ }).first();
    if (await expandBtn.isVisible().catch(() => false)) await expandBtn.click();
  }
  await expect(listTrigger).toBeVisible({ timeout: 6_000 });
  await listTrigger.click();
  await expect(inlinePopover(page)).toBeVisible({ timeout: 6_000 });
  await inlinePopoverTextarea(page).press('Escape');
  await expect(inlinePopover(page)).toBeHidden({ timeout: 5_000 });
  await expect(listTrigger, '从评论列表打开的编辑框关闭后焦点须回归对应列表项按钮').toBeFocused({ timeout: 5_000 });

  // 5. 预览页内按 Esc 退出标注模式并同步父页状态
  await frame.locator('#select-heading').click({ force: true }).catch(() => {});
  await page.keyboard.press('Escape');
  await expect(pickerToggleBtn(panel), '预览页内按 Esc 须退出标注模式并同步按钮状态').toHaveAttribute('aria-pressed', 'false', { timeout: 6_000 });
});

test('T21 [§3.3, S16-②③] 退出标注恢复原生点击、#N 就地编辑/删除重排、20 条上限与打包填入原子清空', async ({ page }) => {
  await openSession(page, 'R331_SESSION_A');
  const panel = await openPreviewPanel(page);
  const { frame } = await loadUrlInPreview(page, panel, target.localhostOrigin);
  await setPickerMode(panel, true);

  // 1. 先加 2 条评论
  for (const [sel, note] of [['#bulk-item-1', '首条待编辑批注'], ['#bulk-item-2', '次条待重排批注']]) {
    const p = await hoverAndOpenComment(page, panel, frame, sel);
    await inlinePopoverTextarea(page).fill(note);
    await inlinePopoverTextarea(page).press('Enter');
    await expect(p).toBeHidden();
  }

  // 2. 退出标注模式后：原生计数按钮恢复可点击
  await setPickerMode(panel, false);
  await frame.locator('#native-counter-btn').click();
  await expect(frame.locator('#native-count')).toHaveText('1', { timeout: 5_000 });

  // 3. 退出标注态直接点击页面上 #1 编号标记 -> 打开编辑/删除浮层 -> 编辑保存生效
  const badge1 = frame.getByText('#1', { exact: true }).first();
  await expect(badge1, '退出标注模式后页面仍须显示 #1 编号标记').toBeVisible({ timeout: 6_000 });
  await badge1.click();
  const editPop = inlinePopover(page);
  await expect(editPop, '退出标注态点击 #1 须能打开编辑浮层').toBeVisible({ timeout: 6_000 });
  await inlinePopoverTextarea(page).fill('首条已更新文案');
  await editPop.getByRole('button', { name: /保存/ }).first().click();
  await expect(editPop).toBeHidden();
  await expect(panel).toContainText('首条已更新文案');

  // 4. 再次点 #1 删除 -> 原 #2 自动重排为 #1
  await frame.getByText('#1', { exact: true }).first().click();
  await expect(editPop).toBeVisible();
  await editPop.getByRole('button', { name: /删除/ }).first().click();
  await expect(editPop).toBeHidden();
  await expect(panel).not.toContainText('首条已更新文案');
  await expect(panel).toContainText('次条待重排批注');
  await expect(frame.getByText('#2', { exact: true })).toHaveCount(0);
  await expect(frame.getByText('#1', { exact: true })).toHaveCount(1);

  // 5. 继续补齐至 20 条满载，第 21 条拦截提示不覆写已有条目（单条直填仍可用）
  await setPickerMode(panel, true);
  for (let i = 3; i <= 21; i += 1) {
    const p = await hoverAndOpenComment(page, panel, frame, `#bulk-item-${i}`);
    await inlinePopoverTextarea(page).fill(`容量测试评论第 ${i} 条`);
    await p.getByRole('button', { name: /加入评论单/ }).first().click();
    await expect(p).toBeHidden();
  }
  await expect(panel).toContainText(/20\s*条|20\s*\/\s*20/);

  // 尝试第 21 条加入评论单 -> 拦截并提示上限
  const p21 = await hoverAndOpenComment(page, panel, frame, '#bulk-item-22');
  await inlinePopoverTextarea(page).fill('超出上限的第21条');
  await p21.getByRole('button', { name: /加入评论单/ }).first().click();
  const limitRe = /上限|最多\s*20|已满/i;
  await expect(
    panel.filter({ hasText: limitRe })
      .or(p21.filter({ hasText: limitRe }))
      .first(),
  ).toBeVisible({ timeout: 6_000 });
  // 单条「直接填入输入框」仍可用
  await p21.getByRole('button', { name: /直接填入输入框/ }).first().click();
  await expect(chatTextarea(page)).toHaveValue(/超出上限的第21条/);

  // 6. 清空聊天框后点击汇总条「打包填入输入框」-> 全部填入、原子清空评论单与页面全部 #N 标记
  await chatTextarea(page).fill('');
  await panel.getByRole('button', { name: /打包填入输入框/ }).first().click();
  const packed = await chatTextarea(page).inputValue();
  expect(packed).toContain('次条待重排批注');
  expect(packed).toContain('容量测试评论第 21 条');
  expect(packed.length, '打包填入总长不得超过 12000 字符').toBeLessThanOrEqual(12_000);
  assertAllCodeFencesClosed(packed);
  await expect(frame.getByText('#1', { exact: true })).toHaveCount(0);
});

test('T22 [§3.3, S5, S6, S9, S10, S11] 跨源凭证隔离、CSP 内联脚本兼容、<base> 免疫、反伪造与上下行口令零泄露', async ({ page, context }) => {
  // 在主应用源预置可读 Cookie，验证预览 iframe 内绝不可读
  await context.addCookies([{
    name: 'r331_parent_cookie',
    value: 'topsecret_parent_val',
    url: srv.baseURL,
  }]);

  await openSession(page, 'R331_SESSION_A');
  const panel = await openPreviewPanel(page);
  const { frame } = await loadUrlInPreview(page, panel, `${target.localhostOrigin}/security-probe`);
  await expect(frame.locator('#probe-heading')).toContainText('R331_SECURITY_PROBE', { timeout: 10_000 });

  // 1. 执行页面内安全探针：验证内联脚本在 script-src 'self' 'unsafe-inline' 下正常执行、跨源/Cookie/fetch/ws/HMR 全达标
  await frame.locator('#probe-run-checks').click();
  await expect(frame.locator('#probe-output')).not.toHaveText('pending', { timeout: 10_000 });
  const probe = JSON.parse(await frame.locator('#probe-output').innerText());
  expect(probe.inlineScriptExecuted, 'CSP 含 self + unsafe-inline 时页面内联脚本须正常执行').toBe(true);
  expect(probe.parentDocBlocked, '预览页读取 parent.document 必须抛跨源安全错').toBe(true);
  expect(probe.documentCookie, '预览页 document.cookie 不得泄露主应用源 Cookie').not.toContain('r331_parent_cookie');
  expect(probe.fetchStatusBlocked, '预览页跨源 fetch 主应用受保护接口必须被拦截').toBe(true);
  expect(probe.wsBlocked, '预览页跨源连接主应用 /ws 必须被拦截').toBe(true);
  expect(probe.hmrStatus, 'HMR 探活须返 503 且不造成无限刷新').toBe(503);

  // 2. 嵌套同源子 iframe 改写自身路径后，不得污染主预览地址栏
  await expect(urlInputOf(panel)).toHaveValue(/\/security-probe/);

  // 3. 未开启标注模式时，页面脚本主动发伪造消息 -> 父页静默丢弃不弹评论浮层、不更新悬停状态
  await frame.locator('#probe-forge-select').click();
  await page.waitForTimeout(300);
  expect(await inlinePopover(page).isVisible().catch(() => false), '未开标注时伪造选中消息须静默丢弃').toBe(false);
  await expect(panel).not.toContainText('FORGED_HOVER_LABEL');

  // 4. 开启标注模式后再次发伪造消息（错口令 / 超 32KiB / 伪造 #99 编辑）-> 同样静默丢弃
  await setPickerMode(panel, true);
  await frame.locator('#probe-forge-select').evaluate((el) => { window.__r331SendForgedMessages(); });
  await page.waitForTimeout(300);
  expect(await inlinePopover(page).isVisible().catch(() => false), '标注态错口令/超 32KiB 伪造消息须静默丢弃').toBe(false);

  // 5. 正常点击页面元素可弹出浮层（验证 <base href> 免疫且选区脚本已生效），同时核对页面监听零截获上行口令与控制载荷
  const pop = await hoverAndOpenComment(page, panel, frame, '#probe-target-btn');
  await inlinePopoverTextarea(page).fill('正常评论校验口令隔离');
  await inlinePopoverTextarea(page).press('Enter');
  await expect(pop).toBeHidden();

  const captured = await frame.locator('body').evaluate(() => window.__r331Probe.capturedMessages);
  const joined = captured.join('\n');
  expect(joined, '页面全局 message 监听严禁截获任何用户评论正文或内部控制编号').not.toContain('正常评论校验口令隔离');
  expect(joined, '页面全局监听严禁截获上行 pickerNonce').not.toMatch(/pickerNonce/i);
});

test('T23 [§3.3, S12] 属性白名单、中英文表单/划选脱敏、200 字符字段截断、信任边界分块与 3500/12000 裁剪阶梯', async ({ page }) => {
  await openSession(page, 'R331_SESSION_A');
  const ta = chatTextarea(page);
  const panel = await openPreviewPanel(page);

  // 加载超 200 字符长路径测试页
  const longPath = `/long-path/${'seg-'.repeat(60)}end`;
  const { frame } = await loadUrlInPreview(page, panel, `${target.localhostOrigin}${longPath}`);
  await setPickerMode(panel, true);

  // 1. 点选包含密码框、中文敏感 placeholder、敏感 textarea、onclick、srcdoc、长 data: URI 的表单容器
  const pop1 = await hoverAndOpenComment(page, panel, frame, '#sensitive-form');
  await inlinePopoverTextarea(page).fill('请核查该表单样式与间距');
  await pop1.getByRole('button', { name: /直接填入输入框/ }).first().click();
  await expect(pop1).toBeHidden();

  const out1 = await ta.inputValue();
  // 严禁泄露任何明文密码/密钥/令牌或危险属性
  expect(out1).not.toContain('my-secret-pw-9981');
  expect(out1).not.toContain('cn-secret-key-7742');
  expect(out1).not.toContain('tok-live-secret-5566');
  expect(out1).not.toContain('window.__r331EvilClick');
  expect(out1).not.toContain('inline-secret');
  expect(out1).not.toMatch(/data:image\/png;base64,A{130,}/);
  expect(out1, '敏感输入须替换为精确占位符 [已隐藏敏感输入]').toContain('[已隐藏敏感输入]');
  // 信任边界显式分块：分离用户批注（可信）与页面参考数据（不可信）
  expect(out1).toMatch(/用户批注|可信/);
  expect(out1).toMatch(/页面参考数据|不可信/);
  // 超 200 字符页面路径必须截断至 ≤ 200 字符且尾部带 …
  expect(out1).not.toContain(longPath);
  expect(out1).toContain('…');
  expect(out1.length).toBeLessThanOrEqual(3500);
  assertAllCodeFencesClosed(out1);

  // 2. 点选含伪造「用户批注」结构前缀、三重反引号与双向覆写字符 \u202e 的段落 + 注入超长 950 字符用户评论，校验转义与 3500 上限
  await ta.fill('');
  const pop2 = await hoverAndOpenComment(page, panel, frame, '#fence-attack-para');
  await inlinePopoverTextarea(page).fill(`单条超长评论测试：${'测'.repeat(900)}`);
  await pop2.getByRole('button', { name: /直接填入输入框/ }).first().click();
  const out2 = await ta.inputValue();
  expect(out2, '不可信页面字段必须清除双向覆写字符 U+202E').not.toContain('\u202e');
  expect(out2.length, '单条直填总长硬上限 3500 字符').toBeLessThanOrEqual(3500);
  assertAllCodeFencesClosed(out2);

  // 3. 点选超 200 字符深层嵌套选择器节点，校验选择器截断 ≤ 200 字符
  await ta.fill('');
  const pop3 = await hoverAndOpenComment(page, panel, frame, '#deep-selector-target-node-for-r331-truncation-verification');
  await inlinePopoverTextarea(page).fill('深层节点选择器长度检查');
  await pop3.getByRole('button', { name: /直接填入输入框/ }).first().click();
  const out3 = await ta.inputValue();
  for (const line of out3.split('\n')) {
    if (/选择器|selector/i.test(line)) {
      const val = line.replace(/^.*?[:：]\s*/, '').replace(/^`|`$/g, '');
      expect(val.length, `CSS 选择器字段硬上限 200 字符，实际 ${val.length}`).toBeLessThanOrEqual(201);
    }
  }

  // 4. 划选敏感表单区域内文字 -> 同样脱敏为 [已隐藏敏感输入]
  await ta.fill('');
  await selectTextRangeInFrame(page, frame, '#sensitive-hint-text');
  await page.waitForTimeout(150);
  const selPlus = frame.getByRole('button', { name: /^\+|添加评论|评论/ }).first()
    .or(panel.getByRole('button', { name: /^\+|添加评论/ }).first())
    .first();
  await expect(selPlus).toBeVisible({ timeout: 6_000 });
  await selPlus.click();
  await inlinePopoverTextarea(page).fill('核查划选脱敏');
  await inlinePopover(page).getByRole('button', { name: /直接填入输入框/ }).first().click();
  const out4 = await ta.inputValue();
  expect(out4).not.toContain('my-secret-pw-9981');
  expect(out4).toContain('[已隐藏敏感输入]');

  // 5. 20 条满载超长评论打包 -> 严格 ≤ 12000 字符且所有围栏完整闭合
  await ta.fill('');
  for (let i = 1; i <= 20; i += 1) {
    const p = await hoverAndOpenComment(page, panel, frame, `#bulk-item-${i}`);
    await inlinePopoverTextarea(page).fill(`第${i}条满载超长评注_${'评'.repeat(650)}`);
    await p.getByRole('button', { name: /加入评论单/ }).first().click();
    await expect(p).toBeHidden();
  }
  await panel.getByRole('button', { name: /打包填入输入框/ }).first().click();
  const packed = await ta.inputValue();
  expect(packed.length, '20 条满载打包总长严禁超过 12000 字符').toBeLessThanOrEqual(12_000);
  assertAllCodeFencesClosed(packed);
});

test('T24 [§3.1, §3.3, S16-④⑤] 全入口关闭应用内确认、非法地址不弹窗、被动跳转降级/重载自愈与刷新主窗口纯内存清零', async ({ page }) => {
  await openSession(page, 'R331_SESSION_A');
  const panel = await openPreviewPanel(page);
  const { frame } = await loadUrlInPreview(page, panel, target.localhostOrigin);
  await setPickerMode(panel, true);

  // 先在首页加入 1 条未填评论
  const p1 = await hoverAndOpenComment(page, panel, frame, '#hero-title');
  await inlinePopoverTextarea(page).fill('首页未填评论条目');
  await inlinePopoverTextarea(page).press('Enter');
  await expect(p1).toBeHidden();

  // 1. 输入非法地址按 Enter -> 直接拦截提示，严禁弹出清空确认对话框
  const input = urlInputOf(panel);
  await input.fill('https://not-allowed.example');
  await input.press('Enter');
  expect(await page.getByRole('dialog').filter({ hasText: /清空|未填|评论/ }).count(), '非法地址拦截不得弹出清空确认框').toBe(0);
  await expect(panel).toContainText('首页未填评论条目');

  // 2. 点击工具栏「刷新」触发应用内确认框，点击「取消」留驻并保留评论单
  await panel.getByRole('button', { name: /刷新/ }).first().click();
  const dlg = page.getByRole('dialog').last();
  await expect(dlg, '有未填评论时刷新须弹出应用内确认对话框').toBeVisible({ timeout: 6_000 });
  await dlg.getByRole('button', { name: /取消/ }).first().click();
  await expect(dlg).toBeHidden();
  await expect(panel).toContainText('首页未填评论条目');

  // 3. 先切至其他右侧面板（如文件）保活，再通过标题栏关闭整个右侧栏 -> 仍须弹出应用内确认框，取消后保留面板与评论
  const filesBtn = page.locator('[data-cgui="panel-dock"] button').filter({ hasText: /^文件$/ }).first();
  if (await filesBtn.isVisible().catch(() => false)) {
    await filesBtn.click();
    await page.waitForTimeout(200);
    const closeRightBtn = page.getByRole('button', { name: /关闭面板|关闭侧栏|关闭/ }).last();
    if (await closeRightBtn.isVisible().catch(() => false)) {
      await closeRightBtn.click();
      const closeDlg = page.getByRole('dialog').last();
      await expect(closeDlg, '切面板保活期间关闭整个右侧栏须弹应用内确认框').toBeVisible({ timeout: 6_000 });
      await closeDlg.getByRole('button', { name: /取消/ }).first().click();
      await expect(closeDlg).toBeHidden();
    }
    await openPreviewPanel(page);
    await expect(panel).toContainText('首页未填评论条目');
  }

  // 4. 页面内同页 #hash 锚点跳转 -> 保留当前页 #1 标记，不触发跨页降级
  await setPickerMode(panel, false);
  await frame.locator('#hash-anchor-link').click();
  await expect(input).toHaveValue(/#section2/, { timeout: 6_000 });
  await expect(panel).not.toContainText('来自先前页面');
  await expect(frame.getByText('#1', { exact: true })).toHaveCount(1);

  // 5. 页面内被动点击链接跳离至 /page2 -> 清除旧页 #1，底部保留旧评论并标注「来自先前页面」，顶栏出现非阻断提示条
  await frame.locator('#goto-page2-link').click();
  await expect(frame.locator('#page2-title')).toContainText('R331_TARGET_PAGE2', { timeout: 10_000 });
  await expect(input).toHaveValue(/\/page2/, { timeout: 6_000 });
  await expect(panel).toContainText('来自先前页面');
  await expect(frame.getByText('#1', { exact: true })).toHaveCount(0);

  // 6. 在 /page2 重新开启标注（验证多页重载后控制通道自愈）并添加新页评论 -> 新页渲染标记，旧页条目不串挂
  await setPickerMode(panel, true);
  const p2 = await hoverAndOpenComment(page, panel, frame, '#page2-title');
  await inlinePopoverTextarea(page).fill('第二页新增评论');
  await inlinePopoverTextarea(page).press('Enter');
  await expect(p2).toBeHidden();
  await expect(panel).toContainText('第二页新增评论');
  await expect(panel).toContainText('来自先前页面');

  // 7. 刷新浏览器主窗口 -> 纯内存评论单清空，验证未写入 localStorage
  const lsDump = await page.evaluate(() => JSON.stringify(localStorage));
  expect(lsDump, '评论单严禁写入 localStorage').not.toContain('第二页新增评论');
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(page.locator('[data-cgui="panel-dock"]').first()).toBeVisible({ timeout: 20_000 });
  const panelAfterReload = await openPreviewPanel(page);
  await expect(panelAfterReload).not.toContainText('第二页新增评论');
});

test('T25 [§3.1, §3.3, S15] 切面板保活、被外部替换失效重连提示、只读子代理覆盖拦截与扩大到主区还原查看', async ({ page }) => {
  await openSession(page, 'R331_SESSION_A');
  const panel = await openPreviewPanel(page);
  const { frame } = await loadUrlInPreview(page, panel, target.localhostOrigin);
  await setPickerMode(panel, true);

  const p1 = await hoverAndOpenComment(page, panel, frame, '#hero-title');
  await inlinePopoverTextarea(page).fill('切面板保活验证评论');
  await inlinePopoverTextarea(page).press('Enter');
  await expect(p1).toBeHidden();

  // 1. 切至「监控」面板再切回「预览」：会话与未填评论单完整保留
  const openMonitor = async () => {
    const mBtn = page.getByTestId('quick-panel-monitor')
      .or(page.locator('[data-cgui="panel-dock"] button').filter({ hasText: /^监控$/ }))
      .first();
    if (await mBtn.isVisible().catch(() => false)) {
      await mBtn.click();
    } else {
      await page.getByTestId('quick-panels-more').or(page.getByRole('button', { name: /更多/ })).first().click();
      await page.getByRole('button', { name: /监控/ }).first().click();
    }
    await expect(page.locator('[data-cgui="agent-monitor"]').first()).toBeVisible({ timeout: 8_000 });
  };

  await openMonitor();
  await openPreviewPanel(page);
  await expect(panel).toContainText('切面板保活验证评论');
  await expect(frame.locator('#hero-title')).toBeVisible();

  // 2. 打开只读子代理详情视图覆盖主聊天区 -> 点「打包填入输入框」须拦截提示、不伪报成功且完整保留评论单
  await openMonitor();
  const viewSubBtn = page.locator('[data-cgui="agent-monitor"]').getByRole('button', { name: /查看|只读页面复查/ }).first();
  await expect(viewSubBtn).toBeVisible({ timeout: 8_000 });
  await viewSubBtn.click();
  await expect(page.getByText('R331_SUBAGENT_READONLY_VIEW_OK')).toBeVisible({ timeout: 8_000 });

  await openPreviewPanel(page);
  await panel.getByRole('button', { name: /打包填入输入框/ }).first().click();
  await expect(panel).toContainText(/不可编辑|只读|子代理|无法填入|拦截/i, { timeout: 6_000 });
  await expect(panel, '只读子代理拦截后须完整保留评论单').toContainText('切面板保活验证评论');

  // 退出子代理只读视图回到主会话
  const backMainBtn = page.getByRole('button', { name: /返回主会话|返回母会话|返回对话|关闭详情|返回/ })
    .or(page.locator('button[title*="返回母会话"], button[title*="返回主会话"]'))
    .first();
  await expect(backMainBtn, '子代理只读视图须提供返回母会话按钮').toBeVisible({ timeout: 6_000 });
  await backMainBtn.click();
  await expect(page.getByText('R331_SUBAGENT_READONLY_VIEW_OK')).toBeHidden({ timeout: 8_000 });
  await expect(chatTextarea(page)).toBeVisible({ timeout: 8_000 });

  // 3. 外部另一标签通过 API 替换活跃预览会话 -> 切面板再切回「预览」检测到失效并展示一键「重新连接」
  await openMonitor();
  const replaced = await srv.api('POST', '/api/web-preview/session', {
    json: { url: `${target.localhostOrigin}/page2` },
  });
  assertExternalSession(replaced);
  await openPreviewPanel(page);
  const reconnectBtn = panel.getByRole('button', { name: /重新连接/ }).first();
  await expect(reconnectBtn, '旧会话被替换后切回须展示「重新连接」按钮').toBeVisible({ timeout: 10_000 });
  await reconnectBtn.click();
  await expect(frame.locator('#hero-title')).toBeVisible({ timeout: 10_000 });

  // 4. 扩大到主区态下成功填入 -> 明确提示目标会话并附「还原侧栏查看」按钮
  const expandBtn = panel.getByRole('button', { name: /扩大到主区|全屏|展开主区/ }).first();
  await expect(expandBtn, '标题栏须提供「扩大到主区」按钮').toBeVisible({ timeout: 6_000 });
  await expandBtn.click();
  await panel.getByRole('button', { name: /打包填入输入框/ }).first().click();
  const restoreBtn = panel.getByRole('button', { name: /还原侧栏查看/ })
    .or(page.getByRole('button', { name: /还原侧栏查看/ }))
    .first();
  await expect(restoreBtn, '扩大态成功填入后须提示目标会话并提供「还原侧栏查看」按钮').toBeVisible({ timeout: 8_000 });
  await restoreBtn.click();
  await expect(chatTextarea(page)).toHaveValue(/切面板保活验证评论/);
});

function assertExternalSession(res) {
  expect(res.status).toBe(200);
  expect(res.json.ok).toBe(true);
}

test('T26 [§3.3, S16-⑥] Cmd/Ctrl+Enter 快捷键严格作用域（零串扰主聊天框）与异步区域截图跨会话拦截保护', async ({ page }) => {
  await openSession(page, 'R331_SESSION_A');
  const ta = chatTextarea(page);
  const panel = await openPreviewPanel(page);
  const { frame } = await loadUrlInPreview(page, panel, target.localhostOrigin);
  await setPickerMode(panel, true);

  // 1. 焦点位于就地评论框内按 Cmd/Ctrl+Enter -> 触发当前条「直接填入输入框」，不触发主聊天发送
  const pop = await hoverAndOpenComment(page, panel, frame, '#hero-title');
  const popTa = inlinePopoverTextarea(page);
  await popTa.fill('快捷键单条直填验证');
  await popTa.press(`${MOD_KEY}+Enter`);
  await expect(pop).toBeHidden({ timeout: 6_000 });
  await expect(ta).toHaveValue(/快捷键单条直填验证/);

  // 2. 先加入 1 条到评论单，焦点位于地址栏按 Cmd/Ctrl+Enter -> 不得触发打包填入
  await ta.fill('');
  const pop2 = await hoverAndOpenComment(page, panel, frame, '#hero-subtitle');
  await inlinePopoverTextarea(page).fill('快捷键打包作用域验证');
  await inlinePopoverTextarea(page).press('Enter');
  await expect(pop2).toBeHidden();

  const urlInput = urlInputOf(panel);
  await urlInput.focus();
  await urlInput.press(`${MOD_KEY}+Enter`);
  await page.waitForTimeout(250);
  await expect(ta, '焦点位于地址栏按 Cmd/Ctrl+Enter 不得触发打包').toHaveValue('');

  // 3. 焦点位于评论单汇总区按 Cmd/Ctrl+Enter -> 触发「打包填入输入框」且绝不自动发送主消息
  const summaryArea = panel.getByRole('button', { name: /打包填入输入框/ }).first();
  await summaryArea.focus();
  await page.keyboard.press(`${MOD_KEY}+Enter`);
  await expect(ta).toHaveValue(/快捷键打包作用域验证/, { timeout: 6_000 });

  // 4. 附带区域截图（macOS/Windows 可见）：挂起截图响应期间切换至会话 B -> 返回后拦截跨会话误写入并提示
  if (process.platform === 'darwin' || process.platform === 'win32') {
    let releaseCapture;
    let captureHits = 0;
    await page.route(/\/api\/.*(screenshot|capture|region)/i, async (route) => {
      captureHits += 1;
      await new Promise((r) => { releaseCapture = r; });
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          ok: true,
          dataUrl: `data:image/png;base64,${TINY_PNG_BASE64}`,
          mediaType: 'image/png',
          data: TINY_PNG_BASE64,
        }),
      });
    });

    const popCap = await hoverAndOpenComment(page, panel, frame, '#hero-title');
    const capBtn = popCap.getByRole('button', { name: /附带区域截图|区域截图/ }).first();
    await expect(capBtn, 'macOS/Windows 下就地浮层须展示「附带区域截图」按钮').toBeVisible({ timeout: 6_000 });
    await capBtn.click();
    await page.waitForTimeout(200);

    if (captureHits > 0 && releaseCapture) {
      // 在截图返回前切换至会话 B，再释放截图响应
      await page.locator('[data-cgui="session-row"]').filter({ hasText: 'R331_SESSION_B' }).first().click();
      await page.waitForTimeout(200);
      releaseCapture();
      await page.waitForTimeout(300);
      // 严禁把会话 A 发起的截图错误回填进会话 B
      const captureGuardRe = /切换|已变更|会话|拦截|保留/i;
      await expect(
        panel.filter({ hasText: captureGuardRe })
          .or(popCap.filter({ hasText: captureGuardRe }))
          .or(page.locator('[role="alert"], [role="status"], [data-cgui-toast]').filter({ hasText: captureGuardRe }))
          .first(),
      ).toBeVisible({ timeout: 6_000 });
    }
  }
});

test('T27 [§3.1, §3.3] 280px 窄面板零横向溢出、明暗主题联动无硬编码与 520px 窄窗浮动覆盖层', async ({ page }) => {
  await openSession(page, 'R331_SESSION_A');
  const panel = await openPreviewPanel(page);
  const { frame } = await loadUrlInPreview(page, panel, target.localhostOrigin);
  await setPickerMode(panel, true);

  // 先加一条评论让底部汇总条、悬停状态条与工具栏全量展现
  const pop = await hoverAndOpenComment(page, panel, frame, '#hero-title');
  await inlinePopoverTextarea(page).fill('280px 窄宽适配验收');
  await inlinePopoverTextarea(page).press('Enter');
  await expect(pop).toBeHidden();

  // 1. 将预览面板压至 280px 宽 -> 验证无横向溢出
  await panel.evaluate((el) => {
    el.style.width = '280px';
    el.style.maxWidth = '280px';
    if (el.parentElement) {
      el.parentElement.style.width = '280px';
      el.parentElement.style.maxWidth = '280px';
    }
  });
  await page.waitForTimeout(200);
  const overflow280 = await panel.evaluate((el) => el.scrollWidth - el.clientWidth);
  expect(overflow280, '280px 窄面板下不得产生横向溢出或按钮裁切').toBeLessThanOrEqual(2);
  expect(hasEmojiChar(await panel.innerText()), '预览面板任何状态均不得出现 emoji').toBe(false);

  // 2. 切换明暗主题（通过页面根元素 class/data-theme 与系统偏好），验证面板背景与前景色联动且具备清晰对比度
  const sampleColors = async () => panel.evaluate((el) => {
    const cs = getComputedStyle(el);
    return { bg: cs.backgroundColor, fg: cs.color };
  });
  const lightSample = await sampleColors();
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.evaluate(() => {
    document.documentElement.classList.add('dark');
    document.documentElement.setAttribute('data-theme', 'dark');
  });
  await page.waitForTimeout(200);
  const darkSample = await sampleColors();
  expect(
    lightSample.bg !== darkSample.bg || lightSample.fg !== darkSample.fg,
    `明暗主题切换后面板配色须随主题联动，light=${JSON.stringify(lightSample)}, dark=${JSON.stringify(darkSample)}`,
  ).toBe(true);

  // 3. 缩窄浏览器视口至 520px 窄窗 -> 面板自动转为浮动覆盖层且可正常关闭
  await page.setViewportSize({ width: 520, height: 800 });
  await page.waitForTimeout(200);
  await expect(panel).toBeVisible();
  const panelBox = await panel.boundingBox();
  expect(panelBox && panelBox.width <= 520, '520px 窄窗下面板不得超出窗口宽').toBe(true);
});

test('T28 [§3.1 相邻回归] 既有快捷面板默认布局与快捷键零破坏，关闭预览面板后代理会话彻底销毁', async ({ page }) => {
  await openSession(page, 'R331_SESSION_A');

  // 1. 默认固定快捷面板未因新增「预览」而破坏（文件、终端等既有入口仍可正常打开）
  const filesBtn = page.locator('[data-cgui="panel-dock"] button').filter({ hasText: /^文件$/ }).first();
  if (await filesBtn.isVisible().catch(() => false)) {
    await filesBtn.click();
    await expect(page.getByText('src').first()).toBeVisible({ timeout: 8_000 });
  }

  // 2. 打开预览面板并加载站点，随后点击面板标题栏关闭按钮 -> 后端代理按当前 sessionId 彻底销毁
  const panel = await openPreviewPanel(page);
  await loadUrlInPreview(page, panel, target.localhostOrigin);
  expect((await srv.api('GET', '/api/web-preview/status')).json.active).toBe(true);

  const closeBtn = panel.getByRole('button', { name: /关闭/ }).first();
  await expect(closeBtn).toBeVisible();
  await closeBtn.click();

  await expect.poll(
    async () => (await srv.api('GET', '/api/web-preview/status')).json.active,
    { timeout: 8_000 },
  ).toBe(false);

  // 3. 主聊天输入框仍可正常编辑草稿，零回归
  const ta = chatTextarea(page);
  await ta.fill('相邻回归草稿正常输入');
  await expect(ta).toHaveValue('相邻回归草稿正常输入');
});
