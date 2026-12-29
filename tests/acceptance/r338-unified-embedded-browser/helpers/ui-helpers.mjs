// r338 Playwright UI 端到端纯黑盒辅助（零内部模块导入，仅经公开页面 DOM/ARIA/HTTP 驱动）
import fs from 'node:fs';
import path from 'node:path';
import { test as base, expect } from '@playwright/test';
import { WORKTREE, startIsolatedServer } from './harness.mjs';

export const DIST_INDEX = path.join(WORKTREE, 'client', 'dist', 'index.html');
export const MOD_KEY = process.platform === 'darwin' ? 'Meta' : 'Control';

export function ensureFrontendBuilt() {
  expect(
    fs.existsSync(DIST_INDEX),
    `缺少前端静态产物 (${DIST_INDEX})，请经 run.sh 或 cd client && npx vite build 构建`,
  ).toBe(true);
}

/** 统一扩展测试夹具：严格断言零 pageerror、零 unhandledrejection、零浏览器原生 alert/confirm/prompt */
export const test = base.extend({
  page: async ({ page }, use) => {
    const pageErrors = [];
    const unhandled = [];
    const nativeDialogs = [];

    page.on('pageerror', (err) => pageErrors.push(String(err?.message || err)));
    page.on('dialog', async (dlg) => {
      nativeDialogs.push(`${dlg.type()}: ${dlg.message()}`);
      await dlg.dismiss().catch(() => {});
    });

    await page.addInitScript(() => {
      window.__r338Unhandled = [];
      window.addEventListener('unhandledrejection', (ev) => {
        window.__r338Unhandled.push(String(ev.reason || 'unhandledrejection'));
      });
    });

    await use(page);

    try {
      const list = await page.evaluate(() => window.__r338Unhandled || []);
      unhandled.push(...list);
    } catch { /* ignore */ }
    expect(nativeDialogs, '严禁弹出浏览器原生 alert/confirm/prompt').toEqual([]);
    expect(pageErrors, '页面运行期间不得出现未捕获异常 (pageerror)').toEqual([]);
    expect(unhandled, '页面运行期间不得出现未处理 Promise 拒绝').toEqual([]);
  },
});

export { expect };

export async function startUiServer(opts = {}) {
  return startIsolatedServer({
    ...opts,
    extraEnv: {
      ANTHROPIC_API_KEY: 'sk-r338-ui-dummy-key',
      ...(opts.extraEnv || {}),
    },
  });
}

/** 在隔离目录注册工作区，使主区渲染真实聊天输入框 textarea（供单条/攒批回填验收） */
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

/** 启动应用并经公开 POST /api/onboarding/dismiss + localStorage 跳过向导与新手导览 */
export async function bootApp(page, srv, { seedStorage = {} } = {}) {
  await srv.api('POST', '/api/onboarding/dismiss', {}).catch(() => {});

  await page.addInitScript((entries) => {
    try {
      localStorage.setItem('cgui-tour-seen', '1');
      localStorage.setItem('cgui-env-dismissed', '1');
      if (!sessionStorage.getItem('__r338_seed_applied')) {
        sessionStorage.setItem('__r338_seed_applied', '1');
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

  await page.goto(srv.baseURL, { waitUntil: 'domcontentloaded' });
  await expect(
    page.locator('[data-cgui="panel-dock"], [data-testid="collapsed-tools-btn"]').first(),
  ).toBeVisible({ timeout: 25_000 });
  await page.waitForTimeout(200);
}

export async function expandExtraPanelsIfCollapsed(page) {
  const expandBtn = page.locator(
    '[data-cgui="panel-dock"] button[title*="展开或收起其余工具"], [data-cgui="panel-dock"] button:has-text("展开其余工具"), [data-testid="quick-panels-more"]',
  ).first();
  if (await expandBtn.isVisible().catch(() => false)) {
    const expanded = String((await expandBtn.getAttribute('aria-expanded')) || '');
    const text = String((await expandBtn.innerText().catch(() => '')) || '');
    if (expanded === 'false' || text.includes('展开其余工具') || text.includes('更多')) {
      await expandBtn.click();
      await page.waitForTimeout(150);
    }
  }
}

export async function openUnifiedBrowserPanel(page) {
  const existing = page.locator('[data-testid="managed-browser-panel"]').first();
  if (await existing.isVisible().catch(() => false)) {
    return existing;
  }

  const dock = page.locator('[data-cgui="panel-dock"]').first();
  if (await dock.isVisible().catch(() => false)) {
    const findBrowserBtn = () => dock.locator('button')
      .filter({ hasText: /浏览器/ })
      .filter({ hasNotText: /文件浏览器/ })
      .first();
    if (!(await findBrowserBtn().isVisible().catch(() => false))) {
      await expandExtraPanelsIfCollapsed(page);
    }
    const btn = findBrowserBtn();
    await expect(btn, '右侧面板坞应存在唯一的「浏览器」入口按钮（非「文件浏览器」）').toBeVisible({ timeout: 10_000 });
    await btn.click();
  } else {
    await page.locator('[data-testid="collapsed-tools-btn"]').first().click();
    const item = page.locator('[data-testid="collapsed-tools-menu"]')
      .locator('[role="menuitem"], button')
      .filter({ hasText: /浏览器/ })
      .filter({ hasNotText: /文件浏览器/ })
      .first();
    await expect(item, '工具菜单应包含「浏览器」入口').toBeVisible({ timeout: 8_000 });
    await item.click();
  }

  const panel = page.locator('[data-testid="managed-browser-panel"]').first();
  await expect(panel, '点击「浏览器」入口后须渲染 [data-testid="managed-browser-panel"]').toBeVisible({ timeout: 12_000 });
  return panel;
}

export async function ensureChatTextareaVisible(page) {
  const box = page.locator('[data-cgui="chat-input"] textarea, [data-cgui="home-input"] textarea, main textarea').last();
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

/** 等待实时画布 <canvas data-testid="mb-live-canvas"> 收到实际非空白绘制帧 */
export async function waitForCanvasRendered(page, panel, timeoutMs = 20_000) {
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
