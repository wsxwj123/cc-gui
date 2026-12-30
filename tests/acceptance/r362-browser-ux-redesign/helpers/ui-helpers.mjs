// r362-browser-ux-redesign Playwright UI 端到端纯黑盒辅助（零内部模块导入，仅经公开页面 DOM/ARIA/HTTP 驱动）
import fs from 'node:fs';
import path from 'node:path';
import { test as base, expect } from '@playwright/test';
import { WORKTREE, startIsolatedServer } from './harness.mjs';

export const DIST_INDEX = path.join(WORKTREE, 'client', 'dist', 'index.html');
export const MOD_KEY = process.platform === 'darwin' ? 'Meta' : 'Control';

export const OLD_BRAND_RE = /\bCC-GUI\b|\bcc-gui\b|\bccgui\b/i;
export const EMOJI_RE = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}]/u;

// r362 定稿居中悬浮设置中心 6 组 18 项（集成组新增「浏览器」，位于「扩展」与「电脑操控」之间）
export const ALL_18_SETTINGS_LABELS = [
  '常规', '外观', '通知', '快捷键',
  'Provider', '用量', '会话与记忆', '自定义 Agent',
  '扩展', '浏览器', '电脑操控', '自动化与远程',
  '权限', 'Hooks 与 Git', '环境与进程',
  '数据与归档', '项目配置',
  '关于',
];

const WEBKIT_NAV_ABORT_NOISE = /due to access control checks/i;
const expectedConsoleAllowMap = new WeakMap();

export function allowExpectedConsoleError(page, pattern) {
  let list = expectedConsoleAllowMap.get(page);
  if (!list) {
    list = [];
    expectedConsoleAllowMap.set(page, list);
  }
  list.push(pattern);
}

export function urlMatchesPath(url, pathname) {
  const escaped = pathname.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`${escaped}(?:\\?|$)`).test(String(url || ''));
}

export function ensureFrontendBuilt() {
  expect(
    fs.existsSync(DIST_INDEX),
    `缺少前端静态产物 (${DIST_INDEX})，请经 run.sh 或 cd client && npx vite build 构建`,
  ).toBe(true);
}

/** 统一扩展测试夹具：严格断言零 pageerror、零 unhandledrejection、零原生 alert/confirm/prompt、零 ResizeObserver 环路告警 */
export const test = base.extend({
  page: async ({ page }, use) => {
    const pageErrors = [];
    const unhandled = [];
    const nativeDialogs = [];
    const resizeLoopErrors = [];
    const consoleErrors = [];

    page.on('pageerror', (err) => {
      const msg = String(err?.message || err);
      if (WEBKIT_NAV_ABORT_NOISE.test(msg)) return;
      if (/ResizeObserver loop/i.test(msg)) resizeLoopErrors.push(msg);
      pageErrors.push(msg);
    });
    page.on('console', (msg) => {
      if (msg.type() !== 'error') return;
      const text = msg.text();
      if (WEBKIT_NAV_ABORT_NOISE.test(text)) return;
      if (/ResizeObserver loop/i.test(text)) {
        resizeLoopErrors.push(text);
        return;
      }
      const allowed = expectedConsoleAllowMap.get(page) || [];
      if (allowed.some((re) => re.test(text))) return;
      consoleErrors.push(text);
    });
    page.on('dialog', async (dlg) => {
      nativeDialogs.push(`${dlg.type()}: ${dlg.message()}`);
      await dlg.dismiss().catch(() => {});
    });

    await page.addInitScript(() => {
      window.__r362Unhandled = [];
      window.__r362ResizeLoop = [];
      window.addEventListener('unhandledrejection', (ev) => {
        const msg = String(ev?.reason?.message || ev?.reason || 'unhandledrejection');
        if (/due to access control checks/i.test(msg)) return;
        window.__r362Unhandled.push(msg);
      });
      window.addEventListener('error', (ev) => {
        const msg = String(ev?.message || '');
        if (/ResizeObserver loop/i.test(msg)) window.__r362ResizeLoop.push(msg);
      });
    });

    await use(page);

    try {
      const res = await page.evaluate(() => ({
        unhandled: window.__r362Unhandled || [],
        resizeLoop: window.__r362ResizeLoop || [],
      }));
      unhandled.push(...res.unhandled);
      resizeLoopErrors.push(...res.resizeLoop);
    } catch { /* 页面已关闭 */ }

    expect(nativeDialogs, '严禁弹出浏览器原生 alert/confirm/prompt').toEqual([]);
    expect(resizeLoopErrors, '严禁出现 ResizeObserver 环路告警').toEqual([]);
    expect(pageErrors, '页面运行期间不得出现未捕获异常 (pageerror)').toEqual([]);
    expect(unhandled, '页面运行期间不得出现未处理 Promise 拒绝').toEqual([]);
    expect(consoleErrors, '页面运行期间不得出现未预期 console.error').toEqual([]);
  },
});

export { expect };

export async function startUiServer(opts = {}) {
  return startIsolatedServer({
    ...opts,
    extraEnv: {
      ANTHROPIC_API_KEY: 'sk-r362-ui-dummy-key',
      ...(opts.extraEnv || {}),
    },
  });
}

/** 在隔离目录注册工作区，使主区渲染真实聊天输入框 textarea */
export async function seedWorkspace(srv) {
  const wsPath = fs.realpathSync(srv.workDir);
  const wsHash = wsPath.replace(/[^a-zA-Z0-9]/g, '-');
  const projDir = path.join(srv.home, '.claude', 'projects', wsHash);
  fs.mkdirSync(projDir, { recursive: true });
  fs.writeFileSync(
    path.join(projDir, '.cgui-meta.json'),
    `${JSON.stringify({ cwd: wsPath, addedAt: new Date().toISOString() })}\n`,
  );
  await srv.api('POST', '/api/projects', { cwd: wsPath, path: wsPath }).catch(() => {});
}

/** 启动应用并经公开入口跳过首启向导与新手导览 */
export async function bootApp(page, baseURL, { seedStorage = {}, skipDismissApi = false, waitShell = true } = {}) {
  if (!skipDismissApi) {
    await fetch(`${baseURL}/api/onboarding/dismiss`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    }).catch(() => {});
  }

  await page.addInitScript((entries) => {
    try {
      localStorage.setItem('cgui-tour-seen', '1');
      localStorage.setItem('cgui-env-dismissed', '1');
      if (!sessionStorage.getItem('__r362_seed_applied')) {
        sessionStorage.setItem('__r362_seed_applied', '1');
        for (const [k, v] of Object.entries(entries || {})) {
          if (v === null) localStorage.removeItem(k);
          else localStorage.setItem(k, typeof v === 'string' ? v : JSON.stringify(v));
        }
      }
    } catch { /* ignore */ }
  }, seedStorage);

  for (const api of ['**/api/version-check', '**/api/claude-version-check']) {
    await page.route(api, (r) => r.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ hasUpdate: false, localBuild: true }),
    }));
  }

  await page.goto(baseURL, { waitUntil: 'domcontentloaded' });
  if (waitShell) {
    await expect(
      page.locator('[data-cgui="panel-dock"], [data-testid="sidebar-quick-panels"], [data-testid="collapsed-tools-btn"]').first(),
    ).toBeVisible({ timeout: 25_000 });
    await page.waitForTimeout(200);
  }
}

export async function openUnifiedBrowserPanel(page) {
  const existing = page.locator('[data-testid="managed-browser-panel"]').first();
  if (await existing.isVisible().catch(() => false)) return existing;

  const quick = page.locator('[data-testid="sidebar-quick-panels"], [data-cgui="panel-dock"]').first();
  if (await quick.isVisible().catch(() => false)) {
    const findBrowserBtn = () => quick.locator('button')
      .filter({ hasText: /浏览器/ })
      .filter({ hasNotText: /文件浏览器/ })
      .first();
    if (!(await findBrowserBtn().isVisible().catch(() => false))) {
      const moreBtn = page.locator('[data-testid="quick-panels-more"], [data-cgui="panel-dock"] button:has-text("更多"), [data-cgui="panel-dock"] button:has-text("展开其余工具")').first();
      if (await moreBtn.isVisible().catch(() => false)) {
        await moreBtn.click();
        await page.waitForTimeout(150);
      }
    }
    const btn = findBrowserBtn();
    await expect(btn, '左栏/面板坞应存在唯一的「浏览器」入口按钮').toBeVisible({ timeout: 10_000 });
    await btn.click();
  } else {
    await page.locator('[data-testid="collapsed-tools-btn"]').first().click();
    const item = page.locator('[data-testid="collapsed-tools-menu"]')
      .locator('[role="menuitem"], button')
      .filter({ hasText: /浏览器/ })
      .filter({ hasNotText: /文件浏览器/ })
      .first();
    await expect(item, '收起工具菜单应包含「浏览器」入口').toBeVisible({ timeout: 8_000 });
    await item.click();
  }

  const panel = page.locator('[data-testid="managed-browser-panel"]').first();
  await expect(panel, '点击「浏览器」入口后须渲染 [data-testid="managed-browser-panel"]').toBeVisible({ timeout: 12_000 });
  return panel;
}

export async function closeUnifiedBrowserPanel(page) {
  const panel = page.locator('[data-testid="managed-browser-panel"]').first();
  if (!(await panel.isVisible().catch(() => false))) return;
  const closeBtn = page.locator('[data-testid="right-panel-shell"]').getByRole('button', { name: /关闭面板|关闭/ }).first();
  if (await closeBtn.isVisible().catch(() => false)) {
    await closeBtn.click();
  } else {
    // 再次点击左栏浏览器切换关闭
    const btn = page.locator('[data-testid="sidebar-quick-panels"], [data-cgui="panel-dock"]').first()
      .locator('button').filter({ hasText: /浏览器/ }).filter({ hasNotText: /文件浏览器/ }).first();
    if (await btn.isVisible().catch(() => false)) await btn.click();
  }
  await expect(panel).toBeHidden({ timeout: 8_000 });
}

export async function openBrowserMoreMenu(page, panel) {
  const menu = page.locator('[data-testid="browser-more-menu"]').first();
  if (await menu.isVisible().catch(() => false)) return menu;
  const btn = panel.locator('[data-testid="browser-more-menu-btn"]').first();
  await expect(btn, '顶栏须存在「更多」溢出菜单按钮 [data-testid="browser-more-menu-btn"]').toBeVisible({ timeout: 8_000 });
  await btn.click();
  await expect(menu, '点击「更多」须展开 [data-testid="browser-more-menu"]').toBeVisible({ timeout: 6_000 });
  return menu;
}

export async function openSettingsModal(page, tabIdOrLabel = null) {
  let modal = page.locator('[data-testid="settings-modal-panel"]').first();
  if (!(await modal.isVisible().catch(() => false))) {
    await page.keyboard.press(`${MOD_KEY}+,`);
    if (!(await modal.isVisible().catch(() => false))) {
      const btn = page.getByRole('button', { name: /^设置$|打开设置/ }).first();
      if (await btn.isVisible().catch(() => false)) await btn.click();
    }
    await expect(modal, '居中悬浮设置中心 [data-testid="settings-modal-panel"] 须可见').toBeVisible({ timeout: 10_000 });
  }
  if (tabIdOrLabel) {
    await openSettingsCategory(modal, tabIdOrLabel);
  }
  return modal;
}

export async function openSettingsCategory(modal, tabIdOrLabel) {
  const byTestId = modal.locator(`[data-testid="settings-tab-${tabIdOrLabel}"]`).first();
  if (await byTestId.isVisible().catch(() => false)) {
    await byTestId.click();
    await modal.page().waitForTimeout(80);
    return;
  }
  const byExact = modal.locator('[data-testid^="settings-tab-"]')
    .filter({ hasText: new RegExp(`^\\s*${tabIdOrLabel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*$`) })
    .first();
  await expect(byExact, `设置中心左侧导航须包含「${tabIdOrLabel}」`).toBeVisible({ timeout: 8_000 });
  await byExact.click();
  await modal.page().waitForTimeout(80);
}

export async function closeSettingsModal(page) {
  const modal = page.locator('[data-testid="settings-modal-panel"]').first();
  if (!(await modal.isVisible().catch(() => false))) return;
  const closeBtn = modal.getByRole('button', { name: /关闭/ }).first();
  if (await closeBtn.isVisible().catch(() => false)) {
    await closeBtn.click();
  } else {
    await page.keyboard.press('Escape');
  }
  await expect(modal).toBeHidden({ timeout: 6_000 });
}

export async function ensureChatTextareaVisible(page) {
  const box = page.locator('[data-cgui="chat-input"] textarea, [data-cgui="home-input"] textarea, [data-cgui="composer-input"], main textarea').last();
  if (!(await box.isVisible().catch(() => false))) {
    const newBtn = page.locator('[data-testid="sidebar-new-session"]').first();
    if (await newBtn.isVisible().catch(() => false)) {
      await newBtn.click();
      await page.waitForTimeout(200);
    }
  }
  await expect(box, '主对话输入框 textarea 须可见').toBeVisible({ timeout: 12_000 });
  return box;
}

/** 派发 IME 组字态键盘事件（含 isComposing: true / keyCode: 229 及 key: "Process"） */
export async function dispatchImeKey(locator, key = 'Enter') {
  await locator.evaluate((el, k) => {
    const ev1 = new KeyboardEvent('keydown', { key: k, isComposing: true, bubbles: true, cancelable: true });
    Object.defineProperty(ev1, 'keyCode', { value: 229 });
    el.dispatchEvent(ev1);
    const ev2 = new KeyboardEvent('keydown', { key: 'Process', isComposing: true, bubbles: true, cancelable: true });
    Object.defineProperty(ev2, 'keyCode', { value: 229 });
    el.dispatchEvent(ev2);
  }, key);
}

/** 等待实时画布 <canvas data-testid="mb-live-canvas"> 收到实际非空白绘制帧 */
export async function waitForCanvasRendered(page, panel, timeoutMs = 25_000) {
  const canvas = panel.locator('[data-testid="mb-live-canvas"]').first();
  await expect(canvas, '受管内嵌画布须渲染 [data-testid="mb-live-canvas"]').toBeVisible({ timeout: timeoutMs });
  await expect.poll(async () => {
    return canvas.evaluate((el) => {
      if (!el || el.width < 100 || el.height < 100) return false;
      const ctx = el.getContext('2d');
      if (!ctx) return el.width >= 100 && el.height >= 100;
      const sample = ctx.getImageData(0, 0, Math.min(el.width, 200), Math.min(el.height, 200)).data;
      let nonZeroAlpha = 0;
      for (let i = 3; i < sample.length; i += 4) {
        if (sample[i] > 0) nonZeroAlpha += 1;
      }
      return nonZeroAlpha > 100;
    });
  }, { timeout: timeoutMs, message: '实时画布须收到非空白绘制画面帧' }).toBe(true);
  return canvas;
}

/** 视觉规范巡检：零 UI Emoji、零 <12px 费眼微字、零原生 <select>、零旧品牌硬编码 */
export async function scanVisualHygiene(page, rootSelector) {
  return page.evaluate((sel) => {
    const root = document.querySelector(sel);
    if (!root) return { found: false, sub12: [], emojis: [], selects: 0, oldBrands: [] };
    const emojiRe = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}]/u;
    const oldBrandRe = /\bCC-GUI\b|\bcc-gui\b|\bccgui\b/i;

    const sub12 = [];
    const emojis = [];
    const oldBrands = [];
    const selects = [...root.querySelectorAll('select')].filter((el) => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    }).length;

    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) {
      const txt = (node.nodeValue || '').trim();
      if (!txt) continue;
      const el = node.parentElement;
      if (!el) continue;
      const cs = getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity || '1') === 0) continue;
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) continue;

      const fsPx = parseFloat(cs.fontSize || '14');
      if (fsPx > 0 && fsPx < 11.9) {
        sub12.push({ text: txt.slice(0, 30), fontSize: fsPx });
      }
      if (emojiRe.test(txt)) {
        emojis.push(txt.slice(0, 40));
      }
      if (oldBrandRe.test(txt)) {
        oldBrands.push(txt.slice(0, 40));
      }
    }
    return { found: true, sub12, emojis, selects, oldBrands };
  }, rootSelector);
}
